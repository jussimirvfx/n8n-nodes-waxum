const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sendText, recipient, apiBase } = require('../dist/nodes/Waxum/transport');
const sessionId = 'minha-instancia';
const input = { sessionId, to: '5547999999999', text: 'Olá\nMensagem com {{ variável }} e acentos.' };
function fake(overrides = {}) {
  const calls = [];
  const request = async (method, path, body) => {
    calls.push({ method, path, body });
    if (path.endsWith('/contacts/check')) return overrides.lookup ?? { results: [{ is_registered: true, jid: '554799999999@s.whatsapp.net' }] };
    if (path.endsWith('/messages/text') || path.endsWith('/messages/document')) {
      if (overrides.sendError) throw new Error('network timeout with sensitive upstream body');
      return overrides.response ?? { status: 'sent', server_ack: true, message_id: 'TEST-123', timestamp: 12345, to: '123456789@lid' };
    }
    return overrides.session ?? { id: sessionId, status: 'logged_in', is_logged_in: true, phone_number: '12025550101' };
  };
  return { calls, request };
}
test('envio preserva texto, telefone solicitado e formato de saída anterior', async () => {
  const f = fake(); const result = await sendText(input, f.request);
  assert.equal(f.calls.length, 3);
  assert.deepEqual(f.calls[2].body, { to: '554799999999', text: input.text, link_preview: false });
  assert.equal(result.data.key.remoteJid, input.to + '@s.whatsapp.net');
  assert.equal(result.data.waxum.to, '123456789@lid');
  assert.equal(result.accepted, true); assert.equal(result.deliveryStatus, 'unconfirmed');
});
test('prévia confere API mas não chama nenhum endpoint de mensagem', async () => {
  const f = fake(); const result = await sendText({ ...input, options: { validationOnly: true } }, f.request);
  assert.equal(result.messagesSent, 0); assert.equal(result.dryRun, true);
  assert.equal(f.calls.length, 2); assert.ok(f.calls.every(c => !c.path.includes('/messages/')));
});
test('grupos preservam o JID e dispensam consulta de telefone', async () => {
  const to = '120363123456789@g.us';
  const f = fake({ response: { status: 'sent', server_ack: true, message_id: 'TEST-123', to } });
  await sendText({ ...input, to }, f.request);
  assert.equal(f.calls.length, 2); assert.equal(f.calls[1].body.to, '120363123456789@g.us');
});
test('sessão desconectada bloqueia antes da consulta e do envio', async () => {
  const f = fake({ session: { id: sessionId, status: 'disconnected', is_logged_in: false } });
  await assert.rejects(sendText(input, f.request), { code: 'SESSION_DISCONNECTED' }); assert.equal(f.calls.length, 1);
});
test('instância com outro telefone conectado bloqueia envio', async () => {
  const f = fake(); await assert.rejects(sendText({ ...input, options: { expectedSenderPhone: '5511988887777' } }, f.request), { code: 'SENDER_MISMATCH' }); assert.equal(f.calls.length, 1);
});
test('destinatário diferente do consultado bloqueia envio', async () => {
  const f = fake({ lookup: { results: [{ is_registered: true, jid: '551188888888@s.whatsapp.net' }] } });
  await assert.rejects(sendText(input, f.request), { code: 'RECIPIENT_MISMATCH' }); assert.equal(f.calls.length, 2);
});
test('destinatário não registrado bloqueia envio', async () => {
  const f = fake({ lookup: { results: [{ is_registered: false }] } });
  await assert.rejects(sendText(input, f.request), { code: 'RECIPIENT_UNREGISTERED' }); assert.equal(f.calls.length, 2);
});
test('resposta de envio perdida não provoca retry nem expõe detalhes sensíveis', async () => {
  const f = fake({ sendError: true });
  await assert.rejects(sendText(input, f.request), e => e.code === 'SEND_UNCERTAIN' && e.uncertain && !e.message.includes('sensitive'));
  assert.equal(f.calls.filter(c => c.path.endsWith('/messages/text')).length, 1);
});
test('resposta sem identificador não é considerada aceite', async () => {
  const f = fake({ response: { status: 'sent' } });
  await assert.rejects(sendText(input, f.request), { code: 'SEND_UNCONFIRMED' }); assert.equal(f.calls.length, 3);
});
test('intervalo opcional ocorre antes de um único envio', async () => {
  const f = fake(); let waited = 0;
  await sendText({ ...input, options: { delayMs: 1200 } }, f.request, async ms => { waited = ms; assert.equal(f.calls.length, 2); });
  assert.equal(waited, 1200); assert.equal(f.calls.length, 3);
});
test('entradas inválidas falham sem HTTP', async () => {
  for (const changed of [{ sessionId: '../invalid' }, { to: '123@lid' }, { to: '123' }, { text: '  ' }, { options: { delayMs: -1 } }]) {
    const f = fake(); await assert.rejects(sendText({ ...input, ...changed }, f.request)); assert.equal(f.calls.length, 0);
  }
});
test('telefone formatado e sufixos públicos são normalizados', () => {
  assert.equal(recipient('+55 (47) 99999-9999').to, input.to);
  assert.equal(recipient(input.to + '@c.us').to, input.to);
  assert.equal(recipient(input.to + '@s.whatsapp.net').to, input.to);
  assert.throws(() => recipient('https://host/5547999999999'));
});
test('URL protege token contra destinos sem HTTPS e credenciais na URL', () => {
  assert.equal(apiBase('https://waxum.example/api/v1/'), 'https://waxum.example/api/v1');
  assert.equal(apiBase('http://127.0.0.1:3451'), 'http://127.0.0.1:3451/api/v1');
  for (const url of ['http://waxum.example', 'https://user:pass@waxum.example', 'https://waxum.example/other', 'https://waxum.example?token=abc']) assert.throws(() => apiBase(url));
});
test('documento mantém URL, nome e legenda e usa o endpoint correto', async () => {
  const f = fake(); const result = await sendText({ ...input, text: '', operation: 'document', media: 'https://files.example/proposta.pdf', fileName: 'Proposta Comercial.pdf', caption: 'Olá\nSua proposta.' }, f.request);
  assert.ok(f.calls[2].path.endsWith('/messages/document'));
  assert.deepEqual(f.calls[2].body, { to: '554799999999', document: { url: 'https://files.example/proposta.pdf' }, filename: 'Proposta Comercial.pdf', caption: 'Olá\nSua proposta.' });
  assert.deepEqual(result.data.message, { documentMessage: { fileName: 'Proposta Comercial.pdf', caption: 'Olá\nSua proposta.' } });
});
test('consulta positiva retorna compatibilidade sem enviar mensagens', async () => {
  const f = fake(); const result = await sendText({ ...input, text: '', operation: 'check' }, f.request);
  assert.deepEqual(result.data, [{ exists: true, jid: '554799999999@s.whatsapp.net', number: input.to }]);
  assert.equal(f.calls.length, 2);
});
test('consulta negativa é um resultado válido e não um erro de envio', async () => {
  const f = fake({ lookup: { results: [{ is_registered: false }] } });
  const result = await sendText({ ...input, text: '', operation: 'check' }, f.request);
  assert.equal(result.data[0].exists, false); assert.equal(f.calls.length, 2);
});
test('prévia de documento não envia arquivo', async () => {
  const f = fake(); const result = await sendText({ ...input, text: '', operation: 'document', media: 'https://files.example/doc.pdf', options: { validationOnly: true } }, f.request);
  assert.equal(result.messagesSent, 0); assert.equal(result.preview.media, 'https://files.example/doc.pdf'); assert.equal(f.calls.length, 2);
});
test('documentos inválidos e consulta de grupo são bloqueados sem HTTP', async () => {
  for (const changed of [{ operation: 'document', media: 'file:///etc/passwd' }, { operation: 'check', to: '120363123456789@g.us' }, { operation: 'invalid' }]) {
    const f = fake(); await assert.rejects(sendText({ ...input, ...changed }, f.request)); assert.equal(f.calls.length, 0);
  }
});

const receiptInput = { ...input, options: { deliveryTimeoutSeconds: 5 } };
const lid = '123456789012345@lid';
function receiptFixture(receipt, to = lid) {
  const f = fake({response: {status: 'sent', message_id: 'TEST-123', to}});
  const request = async (method, path, body, timeoutMs) => {
    if (!path.includes('/store/chats/')) return f.request(method, path, body);
    assert.equal(method, 'GET');
    assert.ok(timeoutMs > 0 && timeoutMs <= 2000);
    f.calls.push({method, path});
    if (path.endsWith('/receipts')) return receipt?.participants ?? [];
    return {id: 'TEST-123', chat_jid: to, from_me: true, ...receipt};
  };
  return {request, calls: f.calls};
}

test('confirma a entrega pelo LID registrado pelo provedor e só faz um envio', async () => {
  const f = receiptFixture({status: 3});
  const response = await sendText(receiptInput, f.request);
  assert.equal(response.deliveryStatus, 'delivered');
  assert.equal(response.deliveryScope, 'recipient');
  assert.equal(response.data.status, 'DELIVERY_ACK');
  assert.equal(f.calls.filter(c => c.path.endsWith('/messages/text')).length, 1);
  assert.match(f.calls.at(-1).path, /123456789012345%40lid\/messages\/TEST-123$/);
});

test('aceite sem recibo deixa o ID disponível na falha e não repete o envio', async () => {
  const f = receiptFixture({status: 2});
  await assert.rejects(sendText(receiptInput, f.request, async () => {}), error => {
    assert.equal(error.code, 'DELIVERY_UNCONFIRMED');
    assert.deepEqual(error.delivery, {accepted: true, messageId: 'TEST-123', deliveryStatus: 'unconfirmed'});
    return true;
  });
  assert.equal(f.calls.filter(c => c.path.endsWith('/messages/text')).length, 1);
  assert.ok(f.calls.filter(c => c.path.includes('/store/chats/')).length > 1);
});

test('um recibo de outra mensagem ou de uma mensagem recebida não confirma a entrega', async () => {
  for (const fields of [{id: 'OTHER'}, {chat_jid: '999999999999@lid'}, {from_me: false}]) {
    const f = receiptFixture({status: 4, ...fields});
    await assert.rejects(sendText(receiptInput, f.request), {code: 'DELIVERY_RECEIPT_MISMATCH'});
  }
});

test('a confirmação de grupo exige recibo de um participante', async () => {
  const group = '120363123456789@g.us';
  const partial = receiptFixture({status: 3}, group);
  await assert.rejects(sendText({...receiptInput, to: group}, partial.request, async () => {}), {code: 'DELIVERY_UNCONFIRMED'});
  const delivered = receiptFixture({status: 3, participants: [{status: 4, user_jid: lid}]}, group);
  const response = await sendText({...receiptInput, to: group}, delivered.request);
  assert.equal(response.deliveryStatus, 'read');
  assert.equal(response.deliveryScope, 'at_least_one_participant');
});

test('o modo com recibo bloqueia o modelo literal e a prévia continua sem enviar', async () => {
  const f = receiptFixture({status: 3});
  await assert.rejects(sendText({...receiptInput, text: 'Nome: {{ $json.data.name }}'}, f.request),
    {code: 'UNRESOLVED_EXPRESSION'});
  assert.equal(f.calls.length, 0);
  const preview = await sendText({...receiptInput, options: {...receiptInput.options, validationOnly: true}}, f.request);
  assert.equal(preview.dryRun, true);
  assert.ok(f.calls.every(c => !c.path.includes('/messages/')));
});

test('com zero segundos, um recibo do servidor é suficiente mesmo sem entrega ao aparelho', async () => {
  const f = receiptFixture({status: 2});
  const reply = await sendText(input, f.request);
  assert.equal(reply.success, true);
  assert.equal(reply.sendStatus, 'sent');
  assert.equal(reply.deliveryStatus, 'unconfirmed');
  assert.equal(f.calls.filter(c => c.path.endsWith('/messages/text')).length, 1);
});

test('um ID criado localmente com recibo pendente não confirma o envio', async () => {
  const f = receiptFixture({status: 1});
  await assert.rejects(sendText(input, f.request, async () => {}), error => {
    assert.equal(error.code, 'SEND_UNCONFIRMED');
    assert.deepEqual(error.delivery, {accepted:false, messageId:'TEST-123', deliveryStatus:'unconfirmed'});
    return true;
  });
  assert.equal(f.calls.filter(c => c.path.endsWith('/messages/text')).length, 1);
});

test('Waxum com confirmação explícita dispensa leitura posterior e a negativa não é sucesso', async () => {
  const f = fake();
  const sent = await sendText(input, f.request);
  assert.equal(sent.sendStatus, 'sent');
  assert.equal(f.calls.length, 3);
  for (const [status, code] of [['unconfirmed', 'SEND_UNCONFIRMED'], ['rejected', 'SEND_REJECTED']]) {
    const missed = fake({response:{status,server_ack:false,message_id:'TEST-123',to:lid}});
    await assert.rejects(sendText(input, missed.request), error => error.code===code && error.delivery.accepted===false);
    assert.equal(missed.calls.length, 3);
  }
});
