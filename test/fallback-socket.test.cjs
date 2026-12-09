const assert = require('node:assert/strict');
const {test} = require('node:test');
const {NodeHelpers,Workflow} = require('n8n-workflow');
const {Waxum} = require('../dist/nodes/Waxum/Waxum.node');
const {WaxumFallback} = require('../dist/nodes/Waxum/WaxumFallback.node');

const mainType = '@agenciavfx/n8n-nodes-waxum.waxum';
const reserveType = '@agenciavfx/n8n-nodes-waxum.waxumFallback';
const reserveId = 'reserva';
const group = '120363000000000@g.us';
const mainId = 'principal';
const packageNodes = {[mainType]:new Waxum(), [reserveType]:new WaxumFallback()};
const nodeTypes = {
  getByNameAndVersion(type, version) {
    return packageNodes[type].getNodeType(version);
  },
};

function makeMain(parameters) {
  return {id:'1',name:'Waxum',type:mainType,typeVersion:8,position:[0,0],
    credentials:{waxumApi:{id:'credential-1',name:'test'}},
    parameters:{resource:'web:send',operation:'send/text',sessionId:mainId,arg_to:group,
      arg_text:'Texto original', ...parameters}};
}

const reserve = {id:'2',name:'Waxum Fallback',type:reserveType,typeVersion:2,position:[0,160],
  credentials:{waxumApi:{id:'credential-1',name:'test'}},parameters:{sessionId:reserveId}};

function fallbackPort(parameters) {
  const main = makeMain(parameters);
  const workflow = new Workflow({id:'01',name:'Canvas simulado',nodes:[main,reserve],connections:{},active:false,nodeTypes});
  const type = nodeTypes.getByNameAndVersion(main.type,main.typeVersion);
  return NodeHelpers.getNodeInputs(workflow,main,type.description);
}

test('a chave nos parâmetros controla o encaixe inferior nativo', () => {
  assert.deepEqual(fallbackPort({enableFallback:false}),['main']);
  const [main, port] = fallbackPort({enableFallback:true});
  assert.equal(main,'main');
  assert.equal(port.type,'ai_tool');
  assert.equal(port.displayName,'Fallback');
  assert.equal(port.maxConnections,1);
  assert.ok(port.filter.nodes.includes(reserveType));
  assert.deepEqual(fallbackPort({resource:'web:info',operation:'info/status',enableFallback:true}),['main']);
  const subnode = nodeTypes.getByNameAndVersion(reserveType,2).description;
  assert.ok(subnode.outputs[0].filter.nodes.includes(mainType));
  assert.deepEqual(nodeTypes.getByNameAndVersion(reserveType,1).description.outputs,['main']);
});

function setup({primaryOnline=false, uncertain=false, parameters={}, substitute}={}) {
  const main = makeMain({enableFallback:true,...parameters});
  const primary = nodeTypes.getByNameAndVersion(mainType,8);
  const backup = nodeTypes.getByNameAndVersion(reserveType,2);
  const posts=[], sessionChecks=[], requestedPorts=[];
  const supplyContext = {
    getNode:()=>reserve,
    getNodeParameter:(key,_i,defaultValue)=>reserve.parameters[key]??defaultValue,
  };
  const context = {
    getNode:()=>main,getExecutionId:()=> 'test',getWorkflow:()=>({id:'01'}),
    getInputData:()=>[{json:{}}],
    getNodeParameter:(key,_i,defaultValue)=>main.parameters[key]??defaultValue,
    getCredentials:async name=>{assert.equal(name,'waxumApi');return {baseUrl:'https://waxum.example'};},
    getInputConnectionData:async(type,index)=>{
      requestedPorts.push({type,index});
      assert.equal(type,'ai_tool');
      return substitute ?? (await backup.supplyData.call(supplyContext,index)).response;
    },
    continueOnFail:()=>false,
    helpers:{httpRequestWithAuthentication:async(name,options)=>{
      assert.equal(name,'waxumApi');
      const path=new URL(options.url).pathname;
      if (options.method==='GET') {
        const id=path.split('/').at(-1);
        sessionChecks.push(id);
        const online=id===reserveId||primaryOnline;
        return {id,status:online?'logged_in':'disconnected',is_logged_in:online,provider:'whatsapp_web'};
      }
      posts.push({path,body:options.body});
      return {status:uncertain?'unconfirmed':'sent',message_id:'mock',server_ack:!uncertain,to:options.body.to};
    }},
  };
  return {run:()=>primary.execute.call(context),posts,sessionChecks,requestedPorts};
}

test('a instância conectada abaixo assume somente após a principal desconectada', async () => {
  const f=setup();
  const [[sent]]=await f.run();
  assert.deepEqual(f.requestedPorts,[{type:'ai_tool',index:0}]);
  assert.deepEqual(f.sessionChecks,[mainId,reserveId]);
  assert.deepEqual(f.posts,[{path:'/api/v1/sessions/reserva/messages/text',
    body:{to:group,text:'Texto original',link_preview:false}}]);
  assert.equal(sent.json.sendStatus,'sent');
  assert.equal(sent.json.waxum.sessionId,reserveId);
  assert.equal(sent.json.waxum.fallbackFromSessionId,mainId);
});

test('sucesso ou resultado incerto da principal não consulta a reserva', async () => {
  const confirmed=setup({primaryOnline:true});
  await confirmed.run();
  assert.deepEqual(confirmed.requestedPorts,[]);
  assert.equal(confirmed.posts.length,1);

  const uncertain=setup({primaryOnline:true,uncertain:true});
  await assert.rejects(uncertain.run());
  assert.deepEqual(uncertain.requestedPorts,[]);
  assert.equal(uncertain.posts.length,1);
});

test('uma reserva com outra credencial é rejeitada antes de qualquer envio', async () => {
  const f=setup({substitute:{kind:'waxum-fallback-session',sessionId:reserveId,credentialId:'another'}});
  await assert.rejects(f.run());
  assert.deepEqual(f.sessionChecks,[mainId]);
  assert.equal(f.posts.length,0);
});
