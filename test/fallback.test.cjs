const assert = require('node:assert/strict');
const {test} = require('node:test');
const {sendText} = require('../dist/nodes/Waxum/transport');
const {runAction} = require('../dist/nodes/Waxum/actions');
const {WaxumV5} = require('../dist/nodes/Waxum/WaxumV5');
const {searchFallbackSessions} = require('../dist/nodes/Waxum/sessionOptions');

const group = '120363000000000@g.us';
const to = '12025550103';
const reserve = (id, phone) => ({sessionId:{__rl:true,mode:'list',value:id}, expectedSenderPhone:phone});
const base = {sessionId:'principal', to, text:'Mensagem de teste',
  fallbackSessions:{sessions:[reserve('reserva1'),reserve('reserva2','12025550102')]}};
const sendRoutes = calls => calls.filter(call => call.method === 'POST' && call.path.includes('/messages/'));

function fixture({principalOnline = false, reserve1Online = false, refuse = false, backupProvider = 'whatsapp_web'} = {}) {
  const calls = [];
  return {calls, request:async(method,path,body) => {
    calls.push({method,path,body});
    const id = path.split('/')[2];
    if (/^\/sessions\/[^/]+$/.test(path)) {
      const online = {principal:principalOnline,reserva1:reserve1Online,reserva2:true}[id];
      return {id, provider:id === 'reserva2' ? backupProvider : 'whatsapp_web',
        status:online ? 'logged_in' : 'disconnected', is_logged_in:online, phone_number:'12025550102'};
    }
    if (path.endsWith('/contacts/check')) return {results:[{is_registered:true,jid:to+'@s.whatsapp.net'}]};
    if (refuse === 'timeout') throw new Error('timeout after POST');
    return {message_id:'TEST', to:body.to, ...(refuse
      ? {status:'unconfirmed',server_ack:false} : {status:'sent',server_ack:true})};
  }};
}

test('a primeira reserva disponível envia uma vez ao mesmo contato', async () => {
  const f = fixture();
  const output = await sendText(base,f.request,async()=>{});
  assert.equal(output.sendStatus,'sent');
  assert.equal(output.waxum.sessionId,'reserva2');
  assert.equal(output.waxum.fallbackFromSessionId,'principal');
  assert.deepEqual(sendRoutes(f.calls),[{method:'POST',path:'/sessions/reserva2/messages/text',
    body:{to,text:base.text,link_preview:false}}]);
  assert.ok(f.calls.some(call => call.path === '/sessions/reserva2/contacts/check'));
});

test('uma principal conectada dispensa consultar reservas', async () => {
  const f = fixture({principalOnline:true});
  const output = await sendText(base,f.request);
  assert.equal(output.waxum.sessionId,'principal');
  assert.ok(!f.calls.some(call => call.path.includes('/reserva')));
});

test('envio incerto na principal encerra sem tentar a reserva', async () => {
  for (const refuse of [true,'timeout']) {
    const f = fixture({principalOnline:true,refuse});
    await assert.rejects(sendText(base,f.request), error => error.uncertain === true);
    assert.equal(sendRoutes(f.calls).length,1);
    assert.ok(!f.calls.some(call => call.path.includes('/reserva')));
  }
});

test('documento mantém arquivo, legenda e destino de grupo ao usar a reserva', async () => {
  const f = fixture();
  const output = await runAction({...base,operation:'document',to:group,
    fields:{media:'https://files.example/doc.pdf',fileName:'doc.pdf',caption:'Legenda'},options:{}},f.request,async()=>{});
  assert.equal(output.waxum.fallbackFromSessionId,'principal');
  const [send] = sendRoutes(f.calls);
  assert.equal(send.path,'/sessions/reserva2/messages/document');
  assert.equal(send.body.to,group);
  assert.equal(send.body.caption,'Legenda');
  assert.deepEqual(send.body.document,{url:'https://files.example/doc.pdf'});
});

test('número esperado da reserva e o canal são verificados antes do envio', async () => {
  const wrongNumber=fixture();
  await assert.rejects(sendText({...base,fallbackSessions:{sessions:[reserve('reserva2','12025550199')]}},
    wrongNumber.request),{code:'SENDER_MISMATCH'});
  assert.equal(sendRoutes(wrongNumber.calls).length,0);
  const wrongChannel=fixture({backupProvider:'whatsapp_cloud'});
  await assert.rejects(sendText(base,wrongChannel.request),{code:'CHANNEL_MISMATCH'});
  assert.equal(sendRoutes(wrongChannel.calls).length,0);
});

test('o catálogo troca apenas a sessão de envio e registra a reserva usada', async () => {
  const f = fixture();
  const node = new WaxumV5(6);
  const params = {resource:'web:send',operation:'send/text',sessionId:'principal',arg_to:group,arg_text:base.text,fallbackSessions:base.fallbackSessions};
  const [[out]] = await node.execute.call({
    getInputData:()=>[{json:{}}],getNode:()=>({id:'N',typeVersion:6}),getWorkflow:()=>({id:'W'}),getExecutionId:()=>'E',
    getCredentials:async()=>({baseUrl:'https://waxum.example'}),continueOnFail:()=>false,
    getNodeParameter:(name,_index,value)=>params[name]??value,
    helpers:{httpRequestWithAuthentication:async(_credential,request)=>f.request(request.method,
      new URL(request.url).pathname.replace(/^\/api\/v1/,''),request.body)},
  });
  assert.equal(out.json.sendStatus,'sent');
  assert.equal(out.json.waxum.fallbackFromSessionId,'principal');
  assert.deepEqual(sendRoutes(f.calls),[{method:'POST',path:'/sessions/reserva2/messages/text',body:{to:group,text:base.text,link_preview:false}}]);
});

test('a lista usa a credencial selecionada e mostra apenas reservas do canal', async () => {
  const result = await searchFallbackSessions.call({
    getCurrentNodeParameters:()=>({resource:'web:send'}),
    getCredentials:async name=>{assert.equal(name,'waxumApi');return {baseUrl:'https://waxum.example'};},
    helpers:{httpRequestWithAuthentication:async (name,request)=>{
      assert.equal(name,'waxumApi');assert.equal(request.url,'https://waxum.example/api/v1/sessions');
      return {sessions:[{id:'reserva1',name:'Leads 2',provider:'whatsapp_web'},{id:'outra',provider:'whatsapp_cloud'}]};
    }},
  },'Leads');
  assert.deepEqual(result.results.map(session=>session.value),['reserva1']);
});
