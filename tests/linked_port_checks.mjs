// Real MessagePorts, with stand-ins for the two browser windows and the HTTP handoff.
import assert from 'node:assert/strict';
import { ACTIONS, LINK_APPLIED, connectLinkedPort, offerLinkedPort } from '../ui/bridge.js';
import { BRIDGE_VERSION } from '../ui/protocol.js';
import { createComfyConnection } from '../ui/comfy-connection.js';

const studioOrigin = 'http://localhost:8288',
  comfyUrl = 'http://127.0.0.1:8188';
const link = { projectId: 'project', editorId: 'editor', clipId: 'one', sourceKey: 'first' };
const payload = { action: ACTIONS.open, studioOrigin, projectId: link.projectId, clipId: link.clipId, link };
const opener = { closed: false },
  listeners = new Set();
const host = {
  location: new URL(comfyUrl),
  opener,
  addEventListener: (type, f) => listeners.add(f),
  removeEventListener: (type, f) => listeners.delete(f),
};
const captured = [],
  opened = [],
  applied = [];
const actions = {
  [ACTIONS.ping]: () => ({ connected: true, bridgeId: 'comfy', workflowLinks: true, bridgeVersion: BRIDGE_VERSION }),
  [ACTIONS.capture]: data => captured.push(data.link),
  [ACTIONS.open]: data => opened.push(data.link),
  [LINK_APPLIED]: data => applied.push(data.next),
};
const send = event => [...listeners].forEach(f => f(event));
const tab = {
  location: { href: 'about:blank' },
  closed: false,
  postMessage(data, origin, ports) {
    assert.equal(origin, comfyUrl);
    const event = { source: opener, origin: studioOrigin, data, ports };
    for (const change of [
      { source: {} },
      { origin: 'http://localhost:1234' },
      { origin: 'null' },
      { data: { ...data, token: 'wrong' } },
      { data: { ...data, type: 'other' } },
      { ports: [] },
    ]) {
      send({ ...event, ...change });
      assert.equal(listeners.size, 1, 'a mismatched handshake cannot claim the port');
    }
    send(event);
    assert.equal(listeners.size, 0, 'only one handshake is allowed');
  },
};
for (const change of [
  { studioOrigin: 'https://remote.example' },
  { studioOrigin: 'null' },
  { studioOrigin: comfyUrl },
  { studioOrigin: 'http://localhost:8288/path' },
  { action: ACTIONS.capture },
  { projectId: 'another' },
  { clipId: 'wrong' },
  { link: null },
  { link: { ...link, editorId: '' } },
])
  assert.equal(offerLinkedPort(host, { ...payload, ...change }, actions), null);
assert.equal(offerLinkedPort({ ...host, opener: null }, payload, actions), null);
assert.equal(listeners.size, 0);

let server,
  channel,
  client,
  bridgeId,
  ready,
  stop,
  connection,
  handoffs = 0;
const received = [];
globalThis.location = new URL(studioOrigin + '/spool/');
globalThis.window = { history: { replaceState: (state, unused, url) => assert.equal(url.search, '') } };
const studio = createComfyConnection({
  getTopbar: () => null,
  request: async (path, values) => {
    if (path === 'comfy') return { state: 'connected' };
    if (path === 'capabilities') return { configuration: { comfyUrl } };
    if (path === 'projects/project/handoffs') {
      handoffs++;
      server = offerLinkedPort(host, { ...values, studioOrigin, projectId: link.projectId }, actions);
      return { id: 'handoff' };
    }
    assert.equal(path, 'handoffs/handoff');
    return { state: 'complete', result: { opened: true, linkToken: server.token, bridgeId: 'comfy' } };
  },
  projectKey: link.projectId,
  getState: () => ({ clips: [{ id: link.clipId }] }),
  productCapabilities: {},
  writeProductDefinitions() {},
  getFocusViewId: () => link.editorId,
  getProjectEdit: () => ({ revision: 1 }),
  flushNative() {},
  getBridgeId: () => bridgeId,
  writeBridgeId: value => (bridgeId = value),
  getBridge: () => channel,
  writeBridge: value => (channel = value),
  getBridgeClient: () => client,
  writeBridgeClient: value => (client = value),
  writeBridgeReady: value => (ready = value),
  getStopWorkflowApply: () => stop,
  writeStopWorkflowApply: value => (stop = value),
  getComfyConnection: () => connection,
  writeComfyConnection: value => (connection = value),
  updateClipInputs: async (clipId, previous) => {
    received.push(clipId);
    await studio.host(ACTIONS.capture, { link: previous });
    await client.call(LINK_APPLIED, { previous, next: { ...previous, sourceKey: 'saved' } });
  },
});
try {
  assert.ok((await studio.host(ACTIONS.open, { link }, tab)).opened);
  assert.equal(ready, true);
  assert.equal(tab.location.href, comfyUrl + '/?spoolHandoff=handoff');
  assert.equal(studio.withBridge('/spool/'), '/spool/');
  assert.deepEqual(await server.apply(link), { applied: true });
  assert.deepEqual(received, ['one']);
  assert.deepEqual(captured, [link]);
  assert.deepEqual(applied, [{ ...link, sourceKey: 'saved' }]);
  for (const wrong of [
    undefined,
    { ...link, clipId: 'two' },
    { ...link, editorId: 'other' },
    { ...link, projectId: 'else' },
  ])
    await assert.rejects(client.call(ACTIONS.capture, { link: wrong }), /reconnect/);
  await assert.rejects(client.call(ACTIONS.open), /linked workflow/);
  await assert.rejects(client.call(ACTIONS.workflowDrop), /Unknown/);
  assert.deepEqual(captured, [link], 'a port cannot capture the arbitrary active graph');
  const second = { ...link, clipId: 'two' };
  await studio.host(ACTIONS.open, { link: second });
  assert.deepEqual(opened, [second]);
  await assert.rejects(client.call(LINK_APPLIED, { previous: link, next: second }), /changed/);
  await server.apply(second);
  assert.deepEqual(received, ['one', 'two']);
  assert.equal(handoffs, 1);
  opener.closed = true;
  assert.throws(() => server.apply(link), /reconnect/);
} finally {
  stop?.();
  client?.close();
  server?.close();
}
opener.closed = false;
const changed = offerLinkedPort(host, payload, actions);
try {
  await assert.rejects(
    connectLinkedPort(tab, comfyUrl, { linkToken: changed.token, bridgeId: 'stale' }),
    /tab changed/,
  );
} finally {
  changed.close();
}
console.log('Linked local tab checks passed');
