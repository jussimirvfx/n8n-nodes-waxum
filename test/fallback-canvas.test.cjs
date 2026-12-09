const assert = require('node:assert/strict');
const {test} = require('node:test');
const {NodeHelpers} = require('n8n-workflow');
const {Waxum} = require('../dist/nodes/Waxum/Waxum.node');
const {WaxumFallback} = require('../dist/nodes/Waxum/WaxumFallback.node');

const group = '120363000000000@g.us';
const upstream = {id:'upstream', name:'Waxum principal', type:'demo.waxum', typeVersion:7, onError:'continueErrorOutput'};
const downstream = {id:'downstream', name:'Waxum fallback', type:'demo.waxumFallback', typeVersion:1};

function harness({online = false, uncertain = false, send = {}, items, token = 'test-only-token'} = {}) {
  const instances = new Waxum();
  const node = instances.getNodeType(7);
  const fallback = new WaxumFallback().getNodeType(1);
  const calls = [], flow = {};
  const credentials = {baseUrl:'https://waxum.example',apiToken:token};
  const top = {
    getWorkflow:()=>({id:'workflow'}),
    getExecutionId:()=> 'test-execution',
    getCredentials: async()=>credentials,
    getContext:()=>flow,
    helpers:{
      assertBinaryData:()=>({fileName:'arquivo.png',mimeType:'image/png'}),
      getBinaryDataBuffer:async()=>Buffer.from('fixture image'),
      httpRequestWithAuthentication:async(_credential,request)=>{
        const path=new URL(request.url).pathname;
        calls.push({...request,path});
        if (request.method==='GET') {
          const id=path.split('/').at(-1);
          const connected=id === 'reserva' || online;
          return {id,provider:'whatsapp_web',is_logged_in:connected,status:connected?'logged_in':'disconnected'};
        }
        assert.equal(request.method,'POST');
        return {status:uncertain?'unconfirmed':'sent',message_id:'fixture',server_ack:!uncertain,to:request.body.to};
      },
    },
  };
  const params={resource:'web:send',operation:'send/text',sessionId:'principal',arg_to:group,arg_text:'Mensagem original',...send};
  const primary={
    ...top,
    getNode:()=>upstream,
    getInputData:()=>items ?? [{json:{}}],
    continueOnFail:()=>true,
    getExecutionCancelSignal:()=>undefined,
    getNodeParameter:(name,index,defaultValue)=>{
      const value=params[name];
      return (Array.isArray(value) ? value[index] : value) ?? defaultValue;
    },
  };
  const backup=(input,overrides={})=>fallback.execute.call({
    ...top, getNode:()=>downstream,getInputData:()=>input,continueOnFail:()=>false,
    getInputSourceData:()=>({previousNode:upstream.name,previousNodeOutput:1}),
    getParentNodes:()=>[upstream],
    getNodeParameter:(name,_index,defaultValue)=>name==='sessionId' ? {__rl:true,mode:'list',value:'reserva'} : defaultValue,
    ...overrides,
  });
  return {node,primary,backup,calls};
}

test('o n8n exibe a saída nativa de erro e a versão nova esconde a lista interna', () => {
  const type = new Waxum();
  assert.ok(type.getNodeType(6).description.properties.some(field=>field.name==='fallbackSessions'));
  const version7 = type.getNodeType(7).description;
  assert.ok(!version7.properties.some(field=>field.name==='fallbackSessions'));
  const outputs = NodeHelpers.getNodeOutputs({},upstream,version7);
  assert.deepEqual(outputs.map(out=>out.displayName),['Success','Error']);
  const fallback = new WaxumFallback().getNodeType(1);
  assert.ok(fallback.description.properties.some(field=>field.name==='sessionId'&&field.type==='resourceLocator'));
});

test('ter o erro conectado encaminha texto e grupo originais, sem enviar pela principal', async t => {
  t.mock.method(require('node:timers/promises'),'setTimeout',async()=>{});
  const f=harness();
  const [[error]]=await f.node.execute.call(f.primary);
  assert.ok(error.error);
  assert.equal(error.json.code,'SESSION_DISCONNECTED');
  assert.ok(error.json.waxumFallback.signature);
  assert.ok(!JSON.stringify(error.json.waxumFallback).includes('test-only-token'));
  assert.equal(f.calls.filter(call=>call.method==='POST').length,0);

  const [[output]]=await f.backup([error]);
  assert.equal(output.json.sendStatus,'sent');
  assert.equal(output.json.waxum.sessionId,'reserva');
  assert.equal(output.json.waxum.fallbackFromSessionId,'principal');
  const sends=f.calls.filter(call=>call.method==='POST');
  assert.equal(sends.length,1);
  assert.equal(sends[0].path,'/api/v1/sessions/reserva/messages/text');
  assert.equal(sends[0].body.to,group);
  assert.equal(sends[0].body.text,'Mensagem original');
  await assert.rejects(f.backup([error]));
  assert.equal(f.calls.filter(call=>call.method==='POST').length,1);
});

test('a saída não permite modificar a mensagem, mudar credencial ou reutilizar item de outra execução', async t => {
  t.mock.method(require('node:timers/promises'),'setTimeout',async()=>{});
  const f=harness();
  const [[error]]=await f.node.execute.call(f.primary);
  const altered={json:{waxumFallback:{...error.json.waxumFallback,
    payload:error.json.waxumFallback.payload.replace('Mensagem original','Mensagem adulterada')}}};
  await assert.rejects(f.backup([altered]));
  await assert.rejects(f.backup([error],{getCredentials:async()=>({baseUrl:'https://waxum.example',apiToken:'different'})}));
  await assert.rejects(f.backup([error],{getExecutionId:()=> 'another-execution'}));
  await assert.rejects(f.backup([error],{getInputSourceData:()=>({previousNode:upstream.name,previousNodeOutput:0})}));
  assert.equal(f.calls.filter(call=>call.method==='POST').length,0);
});

test('um envio sem confirmação nunca libera a reserva', async () => {
  const f=harness({online:true,uncertain:true});
  const [[error]]=await f.node.execute.call(f.primary);
  assert.equal(error.json.code,'SEND_UNCONFIRMED');
  assert.equal(error.json.waxumFallback,null);
  await assert.rejects(f.backup([error]));
  assert.equal(f.calls.filter(call=>call.method==='POST').length,1);
});

test('um arquivo binário passa pela conexão sem reescrever o conteúdo ou o grupo', async t => {
  t.mock.method(require('node:timers/promises'),'setTimeout',async()=>{});
  const binary={data:{id:'fixture',fileName:'arquivo.png',mimeType:'image/png'}};
  const f=harness({items:[{json:{},binary}],
    send:{resource:'web:validated',operation:'image',to:group,mediaSource:'binary',binaryProperty:'data',caption:'Legenda original'}});
  const [[error]]=await f.node.execute.call(f.primary);
  assert.deepEqual(error.binary,binary);
  assert.ok(error.json.waxumFallback);
  await f.backup([error]);
  const sends=f.calls.filter(call=>call.method==='POST');
  assert.equal(sends.length,1);
  assert.equal(sends[0].path,'/api/v1/sessions/reserva/messages/image');
  assert.equal(sends[0].body.to,group);
  assert.equal(sends[0].body.caption,'Legenda original');
  assert.deepEqual(sends[0].body.image,{data:Buffer.from('fixture image').toString('base64'),mimetype:'image/png'});
});
