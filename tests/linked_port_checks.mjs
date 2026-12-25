// Real MessagePorts, with stand-ins for the two browser windows and the HTTP handoff.
import assert from 'node:assert/strict';
import {
  ACTIONS,
  LINK_APPLIED,
  acceptResumedLinks,
  connectLinkedPort,
  offerLinkedPort,
  resumeLinkedTab,
} from '../ui/bridge.js';
import { BRIDGE_VERSION } from '../ui/protocol.js';
import { createComfyConnection } from '../ui/comfy-connection.js';

// ComfyUI answers 403 to a tab opened from another site, and localhost and
// 127.0.0.1 are different sites. The tab opens under the studio's host name.
const studioOrigin = 'http://localhost:8288',
  configuredComfy = 'http://127.0.0.1:8188',
  comfyOrigin = 'http://localhost:8188';
const link = { projectId: 'project', editorId: 'editor', clipId: 'one', sourceKey: 'first' };
const payload = { action: ACTIONS.open, studioOrigin, projectId: link.projectId, clipId: link.clipId, link };
const opener = { closed: false },
  listeners = new Set();
const host = {
  location: new URL(comfyOrigin),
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
  [ACTIONS.open]: data => opened.push(data),
  [LINK_APPLIED]: data => applied.push(data.next),
};
const send = event => [...listeners].forEach(f => f(event));

for (const change of [
  { studioOrigin: 'https://remote.example' },
  { studioOrigin: 'null' },
  { studioOrigin: comfyOrigin },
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

// Browser windows: an empty address finds a named tab without navigating it.
const tabs = [];
let answering = true;
function openTab(address, name) {
  const found = tabs.find(tab => tab.name === name && !tab.closed);
  if (found) {
    assert.equal(address, '', 'an open Comfy tab is never navigated away from its graph');
    return found;
  }
  const tab = {
    name: name === '_blank' ? '' : name,
    location: { href: address || 'about:blank' },
    document: { title: '', body: { textContent: '' } },
    closed: false,
    close: () => (tab.closed = true),
    postMessage(data, origin, ports) {
      assert.equal(origin, comfyOrigin);
      if (!answering) return;
      const event = { source: opener, origin: studioOrigin, data, ports },
        waiting = listeners.size,
        handled = handoffs.length;
      for (const change of [
        { source: {} },
        { source: null },
        { origin: 'http://localhost:1234' },
        { origin: 'https://remote.example' },
        { origin: 'null' },
        { data: { ...data, type: 'other' } },
        { ports: [] },
        ...(data.token ? [{ data: { ...data, token: 'wrong' } }] : []),
      ]) {
        send({ ...event, ...change });
        assert.equal(listeners.size, waiting, 'a mismatched message cannot claim the port');
        // A resumed handoff names its own origin; another local page is refused there.
        if (change.origin !== 'http://localhost:1234')
          assert.equal(handoffs.length, handled, 'a mismatched message cannot resume a link');
        handoffs.length = handled;
      }
      send(event);
      if (data.token) assert.equal(listeners.size, waiting - 1, 'only one handshake is allowed');
    },
  };
  tabs.push(tab);
  return tab;
}
const stored = new Map();
globalThis.sessionStorage = {
  getItem: key => stored.get(key) ?? null,
  setItem: (key, value) => stored.set(key, value),
  removeItem: key => stored.delete(key),
};
globalThis.location = new URL(studioOrigin + '/spool/');
const pagehide = new Set();
globalThis.window = {
  open: openTab,
  addEventListener: (type, f) => type === 'pagehide' && pagehide.add(f),
  removeEventListener: (type, f) => pagehide.delete(f),
  history: { replaceState: (state, unused, url) => assert.equal(url.search, '') },
};

let server,
  pending,
  bridge = 'comfy';
const handoffs = [];
// The Comfy page: it opens the handoff's workflow, then offers a private port.
function receive(id, origin) {
  handoffs.push([id, origin]);
  if (id !== 'handoff' || origin !== studioOrigin) return;
  server?.close();
  server = offerLinkedPort(host, pending, actions);
}
function loadStudio(editorId) {
  let channel,
    client,
    bridgeId,
    ready = null,
    stop,
    connection;
  const own = { ...link, editorId },
    received = [];
  const studio = createComfyConnection({
    getTopbar: () => null,
    request: async (path, values) => {
      if (path === 'comfy') return { state: 'connected' };
      if (path === 'capabilities') return { configuration: { comfyUrl: configuredComfy } };
      if (path === 'projects/project/handoffs') {
        pending = { ...values, studioOrigin, projectId: link.projectId };
        server = null;
        return { id: 'handoff' };
      }
      assert.equal(path, 'handoffs/handoff');
      // A new tab reads the handoff from its address, an open one from the message.
      if (!server) receive('handoff', studioOrigin);
      return { state: 'complete', result: { opened: true, linkToken: server.token, bridgeId: bridge } };
    },
    projectKey: link.projectId,
    getState: () => ({ clips: [{ id: 'one' }, { id: 'two' }] }),
    productCapabilities: { configuration: { comfyUrl: configuredComfy } },
    writeProductDefinitions() {},
    getFocusViewId: () => editorId,
    getProjectEdit: () => ({ revision: 1 }),
    flushNative() {},
    getBridgeId: () => bridgeId,
    writeBridgeId: value => (bridgeId = value),
    getBridge: () => channel,
    writeBridge: value => (channel = value),
    getBridgeClient: () => client,
    writeBridgeClient: value => (client = value),
    getBridgeReady: () => ready,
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
  return {
    link: own,
    received,
    edit: (value = own) => studio.host(ACTIONS.open, { link: value }, studio.openComfyTab()),
    withBridge: studio.withBridge,
    call: (...args) => client.call(...args),
    ready: () => ready,
    // Chrome does not tell the other page that a port closed, so the page has to.
    reload() {
      for (const f of pagehide) f();
      pagehide.clear();
      stop?.();
    },
  };
}
const closed = () => new Promise(resolve => setTimeout(resolve, 20));

const first = loadStudio('editor');
let stopResuming = acceptResumedLinks(host, receive);
try {
  assert.ok((await first.edit()).opened);
  assert.equal(first.ready(), true);
  assert.equal(tabs.length, 1);
  assert.equal(tabs[0].location.href, comfyOrigin + '/?spoolHandoff=handoff');
  assert.ok(tabs[0].name, 'the linked tab can be found again');
  assert.match(tabs[0].document.body.textContent, /connecting to Comfy/);
  tabs[0].document.body.textContent = 'a graph';
  assert.equal(first.withBridge('/spool/'), '/spool/');
  assert.deepEqual(await server.apply(link), { applied: true });
  assert.deepEqual(first.received, ['one']);
  assert.deepEqual(captured, [link]);
  assert.deepEqual(applied, [{ ...link, sourceKey: 'saved' }]);
  for (const wrong of [
    undefined,
    { ...link, clipId: 'two' },
    { ...link, editorId: 'other' },
    { ...link, projectId: 'else' },
  ])
    await assert.rejects(first.call(ACTIONS.capture, { link: wrong }), /reconnect/);
  await assert.rejects(first.call(ACTIONS.open), /linked workflow/);
  await assert.rejects(first.call(ACTIONS.workflowDrop), /Unknown/);
  assert.deepEqual(captured, [link], 'a port cannot capture the arbitrary active graph');
  const second = { ...link, clipId: 'two' };
  handoffs.length = 0;
  await first.edit(second);
  assert.deepEqual(
    opened.map(data => [data.link, data.studioOrigin]),
    [[second, studioOrigin]],
    'the opened link records which studio owns it',
  );
  await assert.rejects(first.call(LINK_APPLIED, { previous: link, next: second }), /changed/);
  await server.apply(second);
  assert.deepEqual(first.received, ['one', 'two']);
  assert.equal(handoffs.length, 0, 'a live port needs no new handoff');
  opener.closed = true;
  assert.throws(() => server.apply(link), /reconnect/);
  opener.closed = false;

  // Spool reloads. Its port closes, so Apply fails at once instead of waiting for a reply.
  first.reload();
  await closed();
  assert.throws(() => server.apply(link), /reconnect/);
  const reloaded = loadStudio('reloaded');
  await reloaded.edit();
  assert.equal(tabs.length, 1, 'the open Comfy tab and its unsaved graph are reused');
  assert.equal(tabs[0].closed, false);
  assert.deepEqual(handoffs, [['handoff', studioOrigin]]);
  await server.apply(reloaded.link);
  assert.deepEqual(reloaded.received, ['one']);

  // Comfy reloads. Spool still holds the tab, and its next Edit in Comfy reconnects it.
  server.close();
  stopResuming();
  handoffs.length = 0;
  stopResuming = acceptResumedLinks(host, receive);
  await reloaded.edit();
  assert.equal(tabs.length, 1);
  assert.deepEqual(handoffs, [['handoff', studioOrigin]]);
  await server.apply(reloaded.link);
  assert.deepEqual(reloaded.received, ['one', 'one']);

  // A tab that does not answer may still be loading its unsaved graph, so it stays linked.
  server.close();
  answering = false;
  const wait = globalThis.setTimeout;
  globalThis.setTimeout = (f, ms, ...args) => wait(f, ms / 100, ...args);
  await assert.rejects(reloaded.edit(), /did not reply/);
  globalThis.setTimeout = wait;
  answering = true;
  await reloaded.edit();
  assert.equal(tabs.length, 1);
  assert.equal(tabs[0].closed, false);
  assert.equal(tabs[0].document.body.textContent, 'a graph', 'an open tab is never written to');
  await server.apply(reloaded.link);

  // Closing the tab is how the user asks for a new one.
  server.close();
  tabs[0].close();
  await reloaded.edit();
  assert.equal(tabs.length, 2);
  await server.apply(reloaded.link);

  // Pairing fails after the graph opened. The tab is known, and Comfy learns the port is dead.
  server.close();
  tabs[1].close();
  bridge = 'stale';
  await assert.rejects(reloaded.edit(), /tab changed/);
  await closed();
  assert.throws(() => server.apply(reloaded.link), /reconnect/);
  bridge = 'comfy';
  await reloaded.edit();
  assert.equal(tabs.length, 3, 'the tab from the failed pairing is reused');
  await server.apply(reloaded.link);
  reloaded.reload();
} finally {
  stopResuming();
  server?.close();
}
const direct = { ...tabs[0], closed: true };
assert.equal(await resumeLinkedTab(direct, comfyOrigin, 'handoff'), false, 'a closed tab cannot resume');
const changed = offerLinkedPort(host, payload, actions);
try {
  await assert.rejects(
    connectLinkedPort(tabs[2], comfyOrigin, { linkToken: changed.token, bridgeId: 'stale' }),
    /tab changed/,
  );
} finally {
  changed.close();
}
assert.equal(listeners.size, 0);
console.log('Linked local tab checks passed');
