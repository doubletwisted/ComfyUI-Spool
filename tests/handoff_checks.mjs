import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { HANDOFF_PARAM, offerLinkedPort } from '../ui/bridge.js';

const source = fs.readFileSync('web/spool.js', 'utf8');
const fragment = source.slice(
  source.indexOf('async function receiveHandoff('),
  source.indexOf('app.registerExtension('),
);
function fixture(replaced = false, failCompletion = false) {
  const written = [],
    opened = [],
    listeners = new Set(),
    app = { extensionManager: { spinner: true }, rootGraph: { extra: {} } };
  const payload = {
    action: 'prepare',
    name: 'Requested graph',
    workflow: { nodes: [{ id: 1, type: 'SaveImage' }], extra: { authored: 'preserved' } },
  };
  let captured = 0;
  const context = {
    app,
    linkedPort: null,
    offerLinkedPort,
    window: {
      opener: {},
      location: new URL('http://127.0.0.1:8188'),
      addEventListener: (type, f) => listeners.add(f),
      removeEventListener: (type, f) => listeners.delete(f),
    },
    bridgeId: 'qa-bridge',
    URLSearchParams,
    location: { search: '?' + HANDOFF_PARAM + '=owned-id' },
    HANDOFF_PARAM,
    Date,
    Promise,
    setTimeout,
    Error,
    JSON,
    encodeURIComponent,
    ACTIONS: { open: 'open' },
    graphActions: {
      open: async data => {
        opened.push(data);
        app.rootGraph.extra = replaced ? {} : data.workflow.extra;
        return { opened: true };
      },
    },
    captureGraph: async () => {
      captured++;
      return { workflow: JSON.parse(JSON.stringify(app.rootGraph)), prompt: { save: { class_type: 'SaveImage' } } };
    },
    fetch: async (path, options) => ({
      ok: true,
      json: async () => {
        if (options.method === 'POST') {
          written.push(JSON.parse(options.body));
          if (failCompletion) throw Error('Completion failed');
          return {};
        }
        return { state: 'pending', payload };
      },
    }),
  };
  return {
    run: vm.runInNewContext(fragment + '\nreceiveHandoff', context),
    app,
    opened,
    written,
    listeners,
    close: () => context.linkedPort?.close(),
    payload,
    captured: () => captured,
  };
}
const tick = () => new Promise(r => setTimeout(r, 70));
const ready = fixture(),
  running = ready.run();
await tick();
assert.equal(ready.opened.length, 0);
ready.app.extensionManager.spinner = false;
await running;
assert.equal(ready.captured(), 1);
assert.equal(ready.written[0].workflow.extra.authored, 'preserved');
assert.equal(ready.written[0].workflow.extra.spoolPreparationId, undefined);
assert.equal(ready.app.rootGraph.extra.spoolPreparationId, undefined);
assert.equal(ready.payload.workflow.extra.spoolPreparationId, undefined);
assert.equal(ready.written[0].linkToken, undefined);
const replaced = fixture(true);
replaced.app.extensionManager.spinner = false;
await replaced.run();
assert.equal(replaced.captured(), 0);
assert.match(replaced.written[0].error, /changed the workflow/);
for (const fail of [false, true]) {
  const linked = fixture(false, fail);
  linked.app.extensionManager.spinner = false;
  Object.assign(linked.payload, {
    action: 'open',
    projectId: 'project',
    clipId: 'clip',
    studioOrigin: 'http://localhost:8288',
    link: { projectId: 'project', clipId: 'clip', editorId: 'studio' },
  });
  try {
    if (fail) await assert.rejects(linked.run(), /Completion failed/);
    else await linked.run();
    assert.ok(linked.written[0].linkToken);
    assert.equal(linked.written[0].bridgeId, 'qa-bridge');
    assert.equal(linked.listeners.size, fail ? 0 : 1);
    assert.equal(linked.captured(), 0);
  } finally {
    linked.close();
  }
}
// A resumed handoff arrives by message, so it may only open a linked workflow for its sender.
const studioOrigin = 'http://localhost:8288',
  resumed = (change = {}, origin = studioOrigin) => {
    const tab = fixture();
    tab.app.extensionManager.spinner = false;
    Object.assign(tab.payload, {
      action: 'open',
      projectId: 'project',
      clipId: 'clip',
      studioOrigin,
      link: { projectId: 'project', clipId: 'clip', editorId: 'studio' },
      ...change,
    });
    return { tab, done: tab.run('resumed-id', origin) };
  };
for (const [change, origin] of [
  [{}, 'http://localhost:9999'],
  [{ studioOrigin: undefined }, 'null'],
  [{ action: 'capture' }],
  [{ action: 'prepare' }],
  [{ link: null }],
]) {
  const { tab, done } = resumed(change, origin);
  await done;
  assert.deepEqual([tab.opened.length, tab.written.length, tab.captured(), tab.listeners.size], [0, 0, 0, 0]);
}
const again = resumed();
try {
  await again.done;
  const [first] = again.tab.written;
  assert.ok(first.linkToken);
  await again.tab.run('resumed-id', studioOrigin);
  assert.notEqual(again.tab.written[1].linkToken, first.linkToken);
  assert.equal(again.tab.listeners.size, 1, 'a new handoff replaces the previous port');
} finally {
  again.tab.close();
}
console.log(
  JSON.stringify(
    {
      passed: 7,
      checks: [
        'Handoff waits for frontend workspace restoration',
        'Preparation marker does not change the authored or captured workflow',
        'A replaced graph cannot be accepted as the requested recipe',
        'A linked open offers a private port only after the workflow opens',
        'A failed handoff completion removes the port listener',
        'A resumed handoff only opens a linked workflow for the studio that sent it',
        'A resumed link replaces the previous port and token',
      ],
    },
    null,
    2,
  ),
);
