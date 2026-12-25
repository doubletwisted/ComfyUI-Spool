import { BRIDGE_VERSION } from './protocol.js';

// Every protocol between the Spool studio and a Comfy page, shared by both sides.
// Literal values are frozen: an open tab and an updated tab must still agree.
//
// - The bridge: a BroadcastChannel per Comfy tab, or a private port for linked local tabs.
// - Handoff: a new Comfy tab opened with HANDOFF_PARAM fetches its task over HTTP.
// - Templates: an embedded Comfy document, opened with TEMPLATE_PARAMS, browses or
//   prepares templates and answers the studio by postMessage (TEMPLATE_MESSAGES).
export const CHANNEL_PREFIX = 'spool-comfy-';
export const ACTIONS = Object.freeze({ capture: 'capture', workflowDrop: 'workflowDrop', open: 'open', ping: 'ping' });
export const WORKFLOW_TAB_TYPE = 'application/x-spool-workflow-tab';
export const LINK_APPLY = 'applyLinkedWorkflow';
export const LINK_APPLIED = 'workflowLinkApplied';
export const HANDOFF_PARAM = 'spoolHandoff';
export const TEMPLATE_PARAMS = Object.freeze({
  mode: 'spoolTemplates',
  session: 'spoolTemplateSession',
  origin: 'spoolTemplateOrigin',
  view: 'spoolTemplateView',
});
export const TEMPLATE_MODES = Object.freeze({ browse: 'embedded', prepare: 'prepare' });
export const TEMPLATE_MESSAGES = Object.freeze({
  request: 'spool-template-request',
  state: 'spool-template-state',
  prepare: 'spool-prepare-template',
  prepared: 'spool-template-preparation',
});
// Address an embedded template document for this studio session.
export function templateFrame(url, mode, session, origin, view = null) {
  url.searchParams.set(TEMPLATE_PARAMS.mode, mode);
  url.searchParams.set(TEMPLATE_PARAMS.session, session);
  url.searchParams.set(TEMPLATE_PARAMS.origin, origin);
  if (view) url.searchParams.set(TEMPLATE_PARAMS.view, view);
  return url;
}
// The embedded document's session, when this page was opened in that mode.
export function templateSession(search, mode) {
  const params = new URLSearchParams(search);
  return params.get(TEMPLATE_PARAMS.mode) === mode
    ? {
        session: params.get(TEMPLATE_PARAMS.session),
        origin: params.get(TEMPLATE_PARAMS.origin),
        view: params.get(TEMPLATE_PARAMS.view),
      }
    : null;
}
export function hostBridgeId(storage, { reload = false, embedded = false } = {}) {
  const key = 'spool-comfy-bridge',
    id = (reload && !embedded && storage.getItem(key)) || crypto.randomUUID();
  if (!embedded) storage.setItem(key, id);
  return id;
}
export const openChannel = id => new BroadcastChannel(CHANNEL_PREFIX + id);

const PAIR = 'spool-link-port';
const RESUME = 'spool-link-resume';
const LEAVE = 'spool-link-leave';
function localOrigin(origin) {
  try {
    const url = new URL(origin);
    return (
      url.origin === origin &&
      ['http:', 'https:'].includes(url.protocol) &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    );
  } catch {
    return false;
  }
}

// Comfy offers a port only after opening a specific linked workflow. The token
// travels in the one-shot handoff reply, never in the tab's address.
export function offerLinkedPort(host, payload, actions) {
  const { studioOrigin, link } = payload,
    opener = host.opener;
  if (
    !opener ||
    payload.action !== ACTIONS.open ||
    !link?.editorId ||
    !link.clipId ||
    link.clipId !== payload.clipId ||
    !link.projectId ||
    link.projectId !== payload.projectId ||
    studioOrigin === host.location.origin ||
    !localOrigin(studioOrigin) ||
    !localOrigin(host.location.origin)
  )
    return null;

  const token = crypto.randomUUID(),
    clips = new Set([link.clipId]);
  const matches = candidate => candidate?.editorId === link.editorId && candidate.projectId === link.projectId;
  const owns = candidate => matches(candidate) && clips.has(candidate.clipId);
  function requireLink(candidate) {
    if (!owns(candidate)) throw Error('Choose Edit in Comfy for this clip to reconnect its workflow.');
  }
  let client, stop;
  function disconnect() {
    host.removeEventListener('message', receive);
    clearTimeout(expire);
  }
  function receive(event) {
    if (
      event.source !== opener ||
      event.origin !== studioOrigin ||
      event.data?.type !== PAIR ||
      event.data.token !== token ||
      event.ports?.length !== 1
    )
      return;
    disconnect();
    const port = event.ports[0];
    client = createClient(port, { timeoutMs: 120000 });
    stop = serve(port, {
      [ACTIONS.ping]: actions[ACTIONS.ping],
      async [ACTIONS.open](data) {
        if (!matches(data.link) || !data.link.clipId) throw Error('Open a linked workflow from this project.');
        const result = await actions[ACTIONS.open]({ ...data, studioOrigin });
        clips.add(data.link.clipId);
        return result;
      },
      [ACTIONS.capture](data) {
        requireLink(data.link);
        return actions[ACTIONS.capture](data);
      },
      [LINK_APPLIED](data) {
        requireLink(data.previous);
        requireLink(data.next);
        if (data.previous.clipId !== data.next.clipId) throw Error('The linked clip changed.');
        return actions[LINK_APPLIED](data);
      },
    });
    // The studio reloaded or closed. Apply then fails at once instead of waiting for a reply.
    port.addEventListener('message', ({ data }) => {
      if (data?.type !== LEAVE) return;
      stop();
      client?.close();
      client = null;
    });
    port.start();
  }
  const expire = setTimeout(disconnect, 600000);
  host.addEventListener('message', receive);
  return {
    token,
    owns,
    apply(link) {
      requireLink(link);
      if (!client || opener.closed) throw Error('Choose Edit in Comfy to reconnect this clip.');
      return client.call(LINK_APPLY, { link });
    },
    close() {
      disconnect();
      stop?.();
      client?.close();
    },
  };
}

export async function connectLinkedPort(tab, origin, { linkToken, bridgeId }) {
  if (!localOrigin(origin) || !linkToken || !bridgeId || tab.closed)
    throw Error('Choose Edit in Comfy again to reconnect this workflow.');
  const { port1, port2 } = new MessageChannel(),
    client = createClient(port1);
  try {
    port1.start();
    tab.postMessage({ type: PAIR, token: linkToken }, origin, [port2]);
    const live = await client.call(ACTIONS.ping, {}, { timeoutMs: 5000 });
    if (!live?.connected || !live.workflowLinks || live.bridgeId !== bridgeId)
      throw Error('The Comfy tab changed. Choose Edit in Comfy again.');
    const leave = () => port1.postMessage({ type: LEAVE });
    window.addEventListener('pagehide', leave);
    const close = () => {
      window.removeEventListener('pagehide', leave);
      leave();
      client.close();
    };
    return { channel: port1, client: { call: client.call, close }, origin };
  } catch (error) {
    client.close();
    port2.close();
    throw error;
  }
}

// A reload closes the port but not the other tab. The studio then sends its next
// handoff to the Comfy tab it linked before, which still holds the unsaved graph.
// The message only names a handoff: the caller checks which studio created it.
export function acceptResumedLinks(host, receive) {
  let latest = null;
  const listen = event => {
    const id = event.data?.handoffId;
    if (
      !host.opener ||
      event.source !== host.opener ||
      event.data?.type !== RESUME ||
      typeof id !== 'string' ||
      event.ports?.length !== 1 ||
      !localOrigin(event.origin)
    )
      return;
    event.ports[0].postMessage(id);
    // The studio repeats its message until this tab, which may be loading, replies.
    if (id === latest) return;
    latest = id;
    receive(id, event.origin);
  };
  host.addEventListener('message', listen);
  return () => host.removeEventListener('message', listen);
}

export async function resumeLinkedTab(tab, origin, handoffId) {
  for (let attempt = 0; attempt < 40 && !tab.closed; attempt++) {
    const { port1, port2 } = new MessageChannel();
    const replied = new Promise(resolve => {
      port1.addEventListener('message', ({ data }) => resolve(data === handoffId));
      setTimeout(resolve, 500, false);
    });
    port1.start();
    tab.postMessage({ type: RESUME, handoffId }, origin, [port2]);
    const accepted = await replied;
    port1.close();
    if (accepted) return true;
  }
  return false;
}

export function createClient(channel, { timeoutMs = 10000 } = {}) {
  const pending = new Map();
  let closed = false;
  const receive = ({ data }) => {
    const request = pending.get(data?.requestId);
    if (!request) return;
    clearTimeout(request.timer);
    pending.delete(data.requestId);
    if (!data.error && request.action === ACTIONS.ping && data.result?.bridgeVersion !== BRIDGE_VERSION) {
      const error = /** @type {Error & {code?: string}} */ (Error('Spool was updated. Reload the ComfyUI page.'));
      error.code = 'bridge_outdated';
      request.reject(error);
    } else data.error ? request.reject(Error(data.error)) : request.resolve(data.result);
  };
  channel.addEventListener('message', receive);
  function call(action, values = {}, options = {}) {
    if (closed) return Promise.reject(Error('Editor closed'));
    return new Promise((resolve, reject) => {
      const requestId = crypto.randomUUID(),
        timer = setTimeout(() => {
          pending.delete(requestId);
          const error = /** @type {Error & {code?: string}} */ (
            Error('Comfy did not reply. Its workflow may still be loading. Try again.')
          );
          error.code = 'SPOOL_BRIDGE_TIMEOUT';
          reject(error);
        }, options.timeoutMs ?? timeoutMs);
      pending.set(requestId, { resolve, reject, timer, action });
      channel.postMessage({
        requestId,
        action,
        ...values,
        ...(action === ACTIONS.ping ? { bridgeVersion: BRIDGE_VERSION } : {}),
      });
    });
  }
  function close() {
    if (closed) return;
    closed = true;
    channel.removeEventListener('message', receive);
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(Error('Editor closed'));
    }
    pending.clear();
    channel.close();
  }
  return { call, close };
}
export function serve(channel, handlers) {
  let active = true;
  const receive = async ({ data }) => {
    if (!data?.requestId || !data.action) return;
    // Apply travels in the reverse direction; the studio owns its reply.
    if (data.action === LINK_APPLY && !Object.hasOwn(handlers, data.action)) return;
    try {
      if (!Object.hasOwn(handlers, data.action)) throw Error('Unknown Spool bridge action: ' + data.action);
      const result = await handlers[data.action](data);
      if (active) channel.postMessage({ requestId: data.requestId, result });
    } catch (error) {
      if (active) channel.postMessage({ requestId: data.requestId, error: error.message });
    }
  };
  channel.addEventListener('message', receive);
  return () => {
    active = false;
    channel.removeEventListener('message', receive);
  };
}
