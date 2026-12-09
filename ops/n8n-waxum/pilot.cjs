const assert = require('node:assert/strict');
const path = require('node:path');
const { NodeHelpers, Workflow } = require('n8n-workflow');

const packageName = '@agenciavfx/n8n-nodes-waxum';
const waxumType = packageName + '.waxum';
const group = '120363000000000@g.us';
const message = 'Notificação simulada de atualização';
const credential = { id: 'pilot', name: 'Simulação' };

function loadPackage(dir) {
  const manifest = require(path.join(dir, 'package.json'));
  assert.equal(manifest.name, packageName);
  const types = new Map();
  for (const entry of manifest.n8n.nodes) {
    const [NodeType, ...extra] = Object.values(require(path.join(dir, entry))).filter(
      (candidate) => typeof candidate === 'function',
    );
    assert.equal(extra.length, 0);
    const instance = new NodeType();
    const { name, version } = instance.description;
    const versions = instance.nodeVersions
      ? Object.keys(instance.nodeVersions).map(Number)
      : [version].flat();
    assert.ok(versions.length && versions.every(Number.isFinite));
    assert.ok(!types.has(packageName + '.' + name));
    types.set(packageName + '.' + name, { instance, versions });
  }
  return types;
}

function nodeFor(typeVersion, sessionId, parameters) {
  return {
    id: sessionId,
    name: sessionId,
    type: waxumType,
    typeVersion,
    position: [0, 0],
    credentials: { waxumApi: credential },
    parameters: { sessionId, ...parameters },
  };
}

function context(node) {
  return {
    getNode: () => node,
    getNodeParameter: (name, _index, fallback) => node.parameters[name] ?? fallback,
    getExecutionId: () => 'pilot',
    getWorkflow: () => ({ id: 'pilot' }),
    getInputData: () => [{ json: {} }],
    continueOnFail: () => false,
    getCredentials: async () => ({ baseUrl: 'https://waxum.invalid' }),
  };
}

async function trySend(waxum, version, online, members, expectedSender, uncertain = false) {
  const sender = nodeFor(version, 'primary', {
    resource: 'web:send',
    operation: 'send/text',
    arg_to: group,
    arg_text: message,
    enableFallback: true,
  });
  const nodes = ['reserve-two', 'reserve-one'].map((session, index) =>
    nodeFor(version, session, { resource: 'fallback:session', fallbackPriority: 2 - index }),
  );
  const nodeTypes = { getByNameAndVersion: (_name, selected) => waxum.getNodeType(selected) };
  const graph = new Workflow({ id: 'pilot', nodes: [sender, ...nodes], connections: {}, active: false, nodeTypes });
  const action = waxum.getNodeType(version);
  const inputs = NodeHelpers.getNodeInputs(graph, sender, action.description);
  assert.ok(inputs.some((port) => port.type === 'ai_tool' && port.filter.nodes.includes(waxumType)));

  const posts = [];
  const result = action.execute.call({
    ...context(sender),
    getInputConnectionData: async (port) => {
      assert.equal(port, 'ai_tool');
      return Promise.all(nodes.map(async (reserve) =>
        (await action.supplyData.call(context(reserve), 0)).response,
      ));
    },
    helpers: {
      httpRequestWithAuthentication: async (auth, request) => {
        assert.equal(auth, 'waxumApi');
        const url = new URL(request.url);
        assert.equal(url.origin, 'https://waxum.invalid');
        const [, session, suffix] = url.pathname.match(/^\/api\/v1\/sessions\/([^/]+)(.*)$/);
        if (request.method === 'GET' && suffix === '') {
          const connected = online.includes(session);
          return { id: session, provider: 'whatsapp_web', is_logged_in: connected,
            status: connected ? 'logged_in' : 'disconnected' };
        }
        if (request.method === 'GET' && suffix === '/groups') {
          return { groups: members.includes(session) ? [{ jid: group }] : [] };
        }
        assert.equal(request.method, 'POST');
        assert.equal(suffix, '/messages/text');
        assert.equal(request.body.to, group);
        assert.equal(request.body.text, message);
        posts.push(session);
        if (uncertain) throw Object.assign(new Error('Simulated upstream failure'), { httpCode: '500' });
        return { status: 'sent', server_ack: true, message_id: 'pilot', to: group };
      },
    },
  });
  if (uncertain || !expectedSender) {
    await assert.rejects(result);
    assert.deepEqual(posts, uncertain ? [expectedSender] : []);
  } else {
    const [[item]] = await result;
    assert.equal(item.json.sendStatus, 'sent');
    assert.equal(item.json.waxum.sessionId, expectedSender);
    assert.deepEqual(posts, [expectedSender]);
  }
}

async function main() {
  const [beforeDir, candidateDir] = process.argv.slice(2);
  const before = loadPackage(beforeDir);
  const candidate = loadPackage(candidateDir);
  for (const [type, { versions }] of before) {
    assert.ok(versions.every((version) => candidate.get(type)?.versions.includes(version)),
      'The candidate must retain every node type and version from the installed release');
  }
  const current = before.get(waxumType).instance.currentVersion;
  const waxum = candidate.get(waxumType).instance;
  const latest = waxum.currentVersion;
  assert.ok(Number.isFinite(current) && latest >= current && current >= 9);
  for (const version of new Set([current, latest])) {
    await trySend(waxum, version, ['primary'], [], 'primary');
    await trySend(waxum, version, ['reserve-one', 'reserve-two'], ['reserve-one', 'reserve-two'], 'reserve-one');
    await trySend(waxum, version, ['reserve-two'], ['reserve-two'], 'reserve-two');
    await trySend(waxum, version, ['reserve-one', 'reserve-two'], ['reserve-two'], 'reserve-two');
    await trySend(waxum, version, ['reserve-one', 'reserve-two'], [], null);
    await trySend(waxum, version, ['primary', 'reserve-one'], ['reserve-one'], 'primary', true);
  }
  const latestByType = Object.fromEntries([...candidate].map(([name, { instance, versions }]) =>
    [name, instance.currentVersion ?? Math.max(...versions)],
  ));
  console.log(JSON.stringify({ current, latest, latestByType }));
}

main().catch(() => {
  console.error('O pacote falhou no piloto do nó Waxum.');
  process.exitCode = 1;
});
