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

function makeMain(parameters, typeVersion=8) {
  return {id:'1',name:'Waxum',type:mainType,typeVersion,position:[0,0],
    credentials:{waxumApi:{id:'credential-1',name:'test'}},
    parameters:{resource:'web:send',operation:'send/text',sessionId:mainId,arg_to:group,
      arg_text:'Texto original', ...parameters}};
}

const reserve = {id:'2',name:'Waxum Fallback',type:reserveType,typeVersion:2,position:[0,160],
  credentials:{waxumApi:{id:'credential-1',name:'test'}},parameters:{sessionId:reserveId}};

function fallbackPort(parameters, typeVersion=8) {
  const main = makeMain(parameters,typeVersion);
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

function setup({primaryOnline=false, uncertain=false, parameters={}, substitute, typeVersion=8, reserveOverride=reserve, onlineReserves=[reserveId], sessionHttpErrors={}, sendHttpError}={}) {
  const main = makeMain({enableFallback:true,...parameters},typeVersion);
  const primary = nodeTypes.getByNameAndVersion(mainType,typeVersion);
  const backup = nodeTypes.getByNameAndVersion(reserveOverride.type,reserveOverride.typeVersion);
  const posts=[], sessionChecks=[], requestedPorts=[], reserveRuns=[];
  const supplyContext = {
    getNode:()=>reserveOverride,
    getNodeParameter:(key,_i,defaultValue)=>reserveOverride.parameters[key]??defaultValue,
    addInputData:(type,data)=>{
      assert.equal(type,'ai_tool');
      reserveRuns.push({input:data});
      return {index:reserveRuns.length-1};
    },
    addOutputData:(type,index,data)=>{
      assert.equal(type,'ai_tool');
      reserveRuns[index].output=data;
    },
  };
  const context = {
    getNode:()=>main,getExecutionId:()=> 'test',getWorkflow:()=>({id:'01'}),
    getInputData:()=>[{json:{}}],
    getNodeParameter:(key,_i,defaultValue)=>main.parameters[key]??defaultValue,
    getCredentials:async name=>{assert.equal(name,'waxumApi');return {baseUrl:'https://waxum.example'};},
    getInputConnectionData:async(type,index)=>{
      requestedPorts.push({type,index});
      assert.equal(type,'ai_tool');
      if (substitute !== undefined) return substitute;
      const {response}=await backup.supplyData.call(supplyContext,index);
      return typeVersion === 8 ? response : [response];
    },
    continueOnFail:()=>false,
    helpers:{httpRequestWithAuthentication:async(name,options)=>{
      assert.equal(name,'waxumApi');
      const path=new URL(options.url).pathname;
      if (options.method==='GET') {
        const id=path.split('/').at(-1);
        sessionChecks.push(id);
        if (sessionHttpErrors[id]) throw Object.assign(new Error('Session lookup failed'),{httpCode:String(sessionHttpErrors[id])});
        const online=id===mainId ? primaryOnline : onlineReserves.includes(id);
        return {id,name:id==='leads-2' ? 'VFX Notificação de Leads 2' : id,status:online?'logged_in':'disconnected',is_logged_in:online,provider:'whatsapp_web'};
      }
      posts.push({path,body:options.body});
      if (sendHttpError) throw Object.assign(new Error('Send request failed'),{httpCode:String(sendHttpError)});
      return {status:uncertain?'unconfirmed':'sent',message_id:'mock',server_ack:!uncertain,to:options.body.to};
    }},
  };
  return {run:()=>primary.execute.call(context),posts,sessionChecks,requestedPorts,reserveRuns};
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


const originalWaxumReserve = {...reserve,type:mainType,typeVersion:9,
  parameters:{resource:'fallback:session',sessionId:{__rl:true,mode:'list',value:reserveId}}};

test('o seletor do conector aceita Waxum e o mesmo tipo muda de papel pela categoria', () => {
  const description=nodeTypes.getByNameAndVersion(mainType,9).description;
  const [main,port]=fallbackPort({enableFallback:true},9);
  assert.equal(main,'main');
  assert.ok(port.filter.nodes.includes(mainType));
  assert.equal(port.displayName,'Fallback Error');
  assert.equal(port.maxConnections,undefined);
  const senderGuard=description.properties.find(property=>property.name==='expectedSenderPhone'
    && property.displayOptions?.show?.resource?.includes('fallback:session'));
  assert.equal(senderGuard.type,'hidden');
  assert.ok(!port.filter.nodes.includes(reserveType));
  assert.deepEqual(fallbackPort({enableFallback:false},9),['main']);
  assert.ok(packageNodes[reserveType].description.hidden);
  assert.ok(description.outputs.includes('ai_tool'));
  const category=description.properties.find(property=>property.name==='resource');
  assert.equal(category.default,'fallback:session');
  assert.ok(category.options.some(option=>option.value===category.default));
  const initial={...originalWaxumReserve,parameters:{}};
  const selected={...originalWaxumReserve};
  const sender=makeMain({enableFallback:true},9);
  for (const [node, expected] of [[initial,['ai_tool']], [selected,['ai_tool']], [sender,['main']]]) {
    const workflow=new Workflow({id:'01',name:'Canvas simulado',nodes:[node],connections:{},active:false,nodeTypes});
    assert.deepEqual(NodeHelpers.getNodeOutputs(workflow,node,description)
      .map(output=>typeof output==='string'?output:output.type),expected);
    if (node===selected) assert.deepEqual(NodeHelpers.getNodeInputs(workflow,node,description),[]);
  }
});

test('o Waxum original fornece a reserva e somente o remetente principal executa o envio', async () => {
  const f=setup({typeVersion:9,reserveOverride:originalWaxumReserve});
  const [[sent]]=await f.run();
  assert.deepEqual(f.sessionChecks,[mainId,reserveId]);
  assert.deepEqual(f.posts,[{path:'/api/v1/sessions/reserva/messages/text',
    body:{to:group,text:'Texto original',link_preview:false}}]);
  assert.equal(sent.json.sendStatus,'sent');
  assert.equal(sent.json.waxum.fallbackFromSessionId,mainId);
});

test('um Waxum comum ligado à reserva não fornece instância nem envia', async () => {
  const wrongMode={...originalWaxumReserve,parameters:{resource:'web:send',sessionId:reserveId}};
  const f=setup({typeVersion:9,reserveOverride:wrongMode});
  await assert.rejects(f.run());
  assert.deepEqual(f.sessionChecks,[mainId]);
  assert.equal(f.posts.length,0);

  const reserveAsSender=setup({typeVersion:9,parameters:{resource:'fallback:session'}});
  await assert.rejects(reserveAsSender.run());
  assert.deepEqual(reserveAsSender.sessionChecks,[]);
  assert.equal(reserveAsSender.posts.length,0);
});

test('uma tentativa incerta no Waxum original não aciona a reserva', async () => {
  const f=setup({typeVersion:9,reserveOverride:originalWaxumReserve,primaryOnline:true,uncertain:true});
  await assert.rejects(f.run());
  assert.deepEqual(f.requestedPorts,[]);
  assert.equal(f.posts.length,1);
});


const reserveData = sessionId => ({kind:'waxum-fallback-session',sessionId,credentialId:'credential-1'});

test('várias reservas seguem a ordem da conexão e preservam o destinatário e o texto', async () => {
  const f=setup({
    typeVersion:9,
    substitute:[reserveData('reserva-1'),reserveData('reserva-2'),reserveData('reserva-3')],
    onlineReserves:['reserva-2','reserva-3'],
  });
  const [[sent]]=await f.run();
  assert.deepEqual(f.sessionChecks,[mainId,'reserva-1','reserva-2']);
  assert.deepEqual(f.posts,[{path:'/api/v1/sessions/reserva-2/messages/text',
    body:{to:group,text:'Texto original',link_preview:false}}]);
  assert.equal(sent.json.waxum.sessionId,'reserva-2');
});

test('resultado incerto na primeira reserva impede envio pela segunda', async () => {
  const f=setup({
    typeVersion:9,uncertain:true,
    substitute:[reserveData('reserva-1'),reserveData('reserva-2')],
    onlineReserves:['reserva-1','reserva-2'],
  });
  await assert.rejects(f.run());
  assert.deepEqual(f.sessionChecks,[mainId,'reserva-1']);
  assert.equal(f.posts.length,1);
});

test('credencial incorreta em qualquer reserva impede envio e não mistura servidores', async () => {
  const f=setup({
    typeVersion:9,
    substitute:[reserveData(reserveId),{...reserveData('reserva-2'),credentialId:'outra'}],
  });
  await assert.rejects(f.run());
  assert.deepEqual(f.sessionChecks,[mainId]);
  assert.equal(f.posts.length,0);
});

test('a validação de número anteriormente salva na reserva continua ativa', async () => {
  const configuredReserve={...originalWaxumReserve,
    parameters:{...originalWaxumReserve.parameters,expectedSenderPhone:'5547999999999'}};
  const f=setup({typeVersion:9,reserveOverride:configuredReserve});
  await assert.rejects(f.run());
  assert.deepEqual(f.sessionChecks,[mainId,reserveId]);
  assert.equal(f.posts.length,0);
});


test('a prioridade vence a ordem das conexões e avança quando a primeira reserva está desconectada', async () => {
  const reserves=[
    {...reserveData('leads-3'),priority:2},
    {...reserveData('leads-2'),priority:1},
  ];
  const first=setup({typeVersion:9,substitute:reserves,onlineReserves:['leads-2','leads-3']});
  await first.run();
  assert.deepEqual(first.sessionChecks,[mainId,'leads-2']);
  assert.equal(first.posts[0].path,'/api/v1/sessions/leads-2/messages/text');

  const second=setup({typeVersion:9,substitute:reserves,onlineReserves:['leads-3']});
  await second.run();
  assert.deepEqual(second.sessionChecks,[mainId,'leads-2','leads-3']);
  assert.deepEqual(second.posts,[{path:'/api/v1/sessions/leads-3/messages/text',
    body:{to:group,text:'Texto original',link_preview:false}}]);
});

test('a configuração da reserva fornece a prioridade escolhida e rejeita valores inválidos', async () => {
  const node=nodeTypes.getByNameAndVersion(mainType,9);
  const contextForPriority=priority=>({
    getNode:()=>originalWaxumReserve,
    getNodeParameter:(key,_index,defaultValue)=>key==='fallbackPriority' ? priority
      : originalWaxumReserve.parameters[key] ?? defaultValue,
  });
  const data=await node.supplyData.call(contextForPriority(2),0);
  assert.equal(data.response.priority,2);
  await assert.rejects(node.supplyData.call(contextForPriority(0),0),{code:'INVALID_FALLBACK_PRIORITY'});
});


test('envios ocultam prévia e horário no editor e preservam valores salvos', () => {
  const main = makeMain({arg_link_preview:true,arg_send_at:'2030-01-01T00:00:00Z'},9);
  const description = nodeTypes.getByNameAndVersion(mainType,9).description;
  const saved = NodeHelpers.getNodeParameters(description.properties,main.parameters,true,false,main,description);
  for (const key of ['arg_link_preview','arg_send_at']) {
    const fields = description.properties.filter(field=>field.name===key
      && field.displayOptions?.show?.operation?.includes('send/text'));
    assert.ok(fields.length);
    assert.ok(fields.every(field=>field.type==='hidden'));
    assert.equal(saved[key],main.parameters[key]);
  }
  const older = makeMain({operation:'text',options:{linkPreview:true}},2);
  const legacy = nodeTypes.getByNameAndVersion(mainType,2).description;
  const original = NodeHelpers.getNodeParameters(legacy.properties,older.parameters,true,false,older,legacy);
  const fields = legacy.properties.filter(field=>field.name==='options')
    .flatMap(field=>field.options).filter(field=>field.name==='linkPreview');
  assert.ok(fields.length);
  assert.ok(fields.every(field=>field.type==='hidden'));
  assert.equal(original.options.linkPreview,true);

  const blastStart = description.properties.find(field=>field.name==='arg_send_at'
    && field.displayOptions?.show?.operation?.includes('blast/create'));
  assert.equal(blastStart.type,'string');
});


test('HTTP 404 na consulta da principal usa a Leads 2 sem tentar enviar pela sessão ausente', async () => {
  const f=setup({typeVersion:9,sessionHttpErrors:{[mainId]:404},
    substitute:[{...reserveData('leads-3'),priority:2},{...reserveData('leads-2'),priority:1}],
    onlineReserves:['leads-2','leads-3']});
  const [[sent]]=await f.run();
  assert.deepEqual(f.sessionChecks,[mainId,'leads-2']);
  assert.deepEqual(f.posts,[{path:'/api/v1/sessions/leads-2/messages/text',
    body:{to:group,text:'Texto original',link_preview:false}}]);
  assert.equal(sent.json.sendStatus,'sent');
});

test('HTTP 404 na primeira reserva permite usar a próxima', async () => {
  const f=setup({typeVersion:9,sessionHttpErrors:{[mainId]:404,'leads-2':404},
    substitute:[{...reserveData('leads-2'),priority:1},{...reserveData('leads-3'),priority:2}],
    onlineReserves:['leads-3']});
  const [[sent]]=await f.run();
  assert.deepEqual(f.sessionChecks,[mainId,'leads-2','leads-3']);
  assert.equal(f.posts.length,1);
  assert.equal(sent.json.waxum.sessionId,'leads-3');
});

test('HTTP 404 no POST de envio não aciona o fallback', async () => {
  const f=setup({typeVersion:9,primaryOnline:true,sendHttpError:404});
  await assert.rejects(f.run(),/404/);
  assert.deepEqual(f.requestedPorts,[]);
  assert.equal(f.posts.length,1);
});

test('erros de acesso e falhas internas na consulta não acionam a reserva', async () => {
  for (const status of [401,403,500]) {
    const f=setup({typeVersion:9,sessionHttpErrors:{[mainId]:status}});
    await assert.rejects(f.run());
    assert.deepEqual(f.requestedPorts,[]);
    assert.equal(f.posts.length,0);
  }
});


test('reservas empatadas usam primeiro o nó da esquerda e mostram o remetente no resultado', async () => {
  const completed=[];
  const reserves=[
    {...reserveData('leads-3'), priority:1, left:1072, nodeName:'Waxum1',
      recordSent:()=>assert.fail('a reserva da direita não deveria registrar envio')},
    {...reserveData('leads-2'), priority:1, left:592, nodeName:'Waxum',
      recordSent:receipt=>completed.push(receipt)},
  ];
  const f=setup({typeVersion:9,substitute:reserves,onlineReserves:['leads-2','leads-3']});
  const [[sent]]=await f.run();
  assert.deepEqual(f.sessionChecks,[mainId,'leads-2']);
  assert.equal(f.posts.length,1);
  assert.deepEqual(sent.json.sentBy,{
    sessionId:'leads-2',sessionName:'VFX Notificação de Leads 2',
    fallbackUsed:true,fallbackNode:'Waxum',priority:1,
  });
  assert.deepEqual(completed,[{success:true,sendStatus:'sent',deliveryStatus:'unconfirmed',
    messageId:'mock',sentBy:sent.json.sentBy}]);
});

test('a reserva efetiva recebe a saída somente após a confirmação do WhatsApp', async () => {
  const f=setup({typeVersion:9,reserveOverride:originalWaxumReserve});
  const [[sent]]=await f.run();
  assert.deepEqual(f.reserveRuns,[{
    input:[[{json:{sessionId:reserveId}}]],
    output:[[{json:{success:true,sendStatus:'sent',deliveryStatus:'unconfirmed',messageId:'mock',sentBy:sent.json.sentBy}}]],
  }]);

  const uncertain=setup({typeVersion:9,uncertain:true,reserveOverride:originalWaxumReserve});
  await assert.rejects(uncertain.run());
  assert.deepEqual(uncertain.reserveRuns,[]);
  assert.equal(uncertain.posts.length,1);
});
