/**
 * Client-half smoke test: load client.js into a VM with a DOM-free React stub
 * and drive the pill through every state the host can report.
 *
 * Why a VM instead of the browser: the pill's job is a STATE TABLE — which label,
 * which tone, which glyph, when the click is allowed — and that table is exactly
 * where a UI plugin goes wrong silently (a blank label, a button that renders but
 * cannot send). Those bugs are invisible from "it registered" and slow to spot by
 * eye, so they get pinned here instead.
 *
 * Run: node scripts/verify-client.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = readFileSync(join(ROOT, 'client.js'), 'utf8');

let passed = 0;
const failures = [];
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
  } catch (error) {
    failures.push(`${name}\n    ${error.message}`);
  }
}

// ── a minimal React ─────────────────────────────────────────────────────────
// Hooks are real enough to run the component's logic: state, effects and refs
// persist per mounted instance, and effects run on demand (not automatically),
// so a test decides when the poll loop ticks.

function makeReact() {
  const instances = [];
  let current = null;

  function makeHookSlot(init) {
    const slot = { value: init, queue: [] };
    return slot;
  }

  function useReducer(reducer, initial) {
    const slot = current.hooks[current.index++] ?? (current.hooks[current.index - 1] = makeHookSlot({ value: initial }));
    if (slot.queue.length > 0) {
      slot.value = slot.queue.reduce(reducer, slot.value);
      slot.queue = [];
    }
    return [slot.value, (action) => { slot.queue.push(action); }];
  }

  const React = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false) };
    },
    useState(initial) {
      const slot = current.hooks[current.index++] ?? (current.hooks[current.index - 1] = makeHookSlot(typeof initial === 'function' ? initial() : initial));
      if (!('set' in slot)) {
        slot.set = (next) => {
          slot.value = typeof next === 'function' ? next(slot.value) : next;
          current.dirty = true;
        };
      }
      return [slot.value, slot.set];
    },
    useRef(initial) {
      const slot = current.hooks[current.index++] ?? (current.hooks[current.index - 1] = makeHookSlot({ current: initial }));
      return slot.value;
    },
    useMemo(fn) {
      const slot = current.hooks[current.index++] ?? (current.hooks[current.index - 1] = makeHookSlot(fn()));
      return slot.value;
    },
    useCallback(fn) {
      return fn;
    },
    useEffect(fn) { current.effects.push(fn); },
    useReducer,
    useLayoutEffect() {},
    Fragment: 'fragment',
  };

  return {
    React,
    mount(Component, props) {
      const instance = { Component, props, hooks: [], effects: [], dirty: false };
      instances.push(instance);
      const render = () => {
        current = instance;
        instance.index = 0;
        instance.effects = [];
        instance.dirty = false;
        const tree = Component(props);
        return tree;
      };
      instance.render = render;
      instance.tree = render();
      return instance;
    },
    /** Rerun the component body, picking up any setState calls. */
    rerender(instance) {
      instance.tree = instance.render();
      return instance.tree;
    },
    /** Run the effects registered by the last render. */
    runEffects(instance) {
      for (const fn of instance.effects) fn();
      return instance;
    },
  };
}

// ── a fake host ─────────────────────────────────────────────────────────────

/** Load client.js with a stubbed module table, capturing the registration. */
function load({ hostValue, fetchImpl, online = true, lang = 'zh-CN' }) {
  const react = makeReact();
  const registrations = [];
  const requests = [];
  const listeners = {};

  const context = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    setImmediate,
    Promise,
    Date,
    Math,
    JSON,
    String,
    Number,
    Array,
    Object,
    Error,
    TypeError,
    isNaN,
    parseInt,
    fetch: async (url, init) => {
      requests.push({ url: String(url), init });
      if (fetchImpl !== undefined) return fetchImpl(String(url), init);
      return {
        ok: true, status: 200,
        json: async () => ({ ok: true, value: hostValue }),
      };
    },
    navigator: { onLine: online },
    document: { documentElement: { lang } },
    localStorage: { getItem: () => null, setItem: () => {} },
    __ModuleLoader__: {
      load(definition) {
        registrations.push(definition);
      },
    },
  };
  context.window = context;
  context.window.addEventListener = (name, fn) => { (listeners[name] ??= []).push(fn); };
  context.window.removeEventListener = (name, fn) => {
    const list = listeners[name];
    if (list === undefined) return;
    const at = list.indexOf(fn);
    if (at >= 0) list.splice(at, 1);
  };
  context.addEventListener = context.window.addEventListener;
  context.removeEventListener = context.window.removeEventListener;

  const sandbox = vm.createContext(context);
  new vm.Script(SOURCE, { filename: 'client.js' }).runInContext(sandbox);

  assert.equal(registrations.length, 1, 'client.js must register exactly one module');
  const registration = registrations[0];

  const moduleExports = registration.factory((specifier) => {
    if (specifier === 'react') return react.React;
    throw new Error(`unexpected require("${specifier}")`);
  });

  return { registration, moduleExports, react, requests, listeners, context };
}

/** Walk a rendered tree and collect its text + the action buttons. */
function inspect(tree) {
  let button = null;
  let handoffButton = null;
  let noticePostpone = null;
  let noticeCommit = null;
  let notice = null;
  const buttons = [];
  const texts = [];
  const walk = (node) => {
    if (node === null || node === undefined || node === false) return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (typeof node === 'string' || typeof node === 'number') { texts.push(String(node)); return; }
    if (typeof node !== 'object') return;
    if (node.type === 'button') {      // The dock renders two actions now. Identify them by their declared action
      // rather than by document order: "last button" silently became the handoff
      // button the moment it was added, and three tests started clicking the wrong
      // one while still passing their own weaker assertions.
      const action = node.props?.['data-dsh-continue-guard-action'];
      const noticeAction = node.props?.['data-dsh-continue-guard-notice-action'];
      buttons.push({ action, noticeAction, node });
      if (action === 'resume') button = node;
      if (action === 'handoff') handoffButton = node;
      if (noticeAction === 'postpone') noticePostpone = node;
      if (noticeAction === 'commit') noticeCommit = node;
    }
    if (node.props?.['data-dsh-continue-guard-notice'] !== undefined) notice = node;
    (node.children ?? []).forEach(walk);
    // Function components (glyphs) only matter for their side effects, not text.
  };
  walk(tree);
  return { button, handoffButton, noticePostpone, noticeCommit, notice, buttons, text: texts.join('').trim(), texts };
}

/**
 * A fake `sessions` service shaped like the real one: `binding(id).session` with
 * the `beginSubmission` + `prompt` pair the composer uses.
 *
 * `fail` injects a specific misbehaviour so the tests can pin the handling of
 * each one instead of only the happy path.
 */
function makeSessions({ fail = '', requestId = 'rid-1', noBinding = false, promptResult = { ok: true } } = {}) {
  const calls = { binding: [], begin: [], prompt: [], abandon: 0 };
  const sessions = {
    binding(sessionId) {
      calls.binding.push(sessionId);
      if (noBinding) return undefined;
      return {
        session: {
          beginSubmission(options) {
            calls.begin.push(options);
            if (fail === 'begin') throw new Error('echo registration refused');
            return { requestId, abandon() { calls.abandon += 1; } };
          },
          async prompt(parts, mode, _signal, rid) {
            calls.prompt.push({ parts, mode, rid });
            if (fail === 'prompt') throw new Error('transport died');
            return promptResult;
          },
        },
      };
    },
  };
  return { sessions, calls };
}

/**
 * A stand-in for the workspace shell.
 *
 * Only `startSession` is modelled, and it records its exact arguments: the whole
 * feature is "call the shell's own New Session entry with a workspace id and a
 * prompt", so the call's shape IS the contract. A fake that accepted anything would
 * be more permissive than the real shell and could not fail the way it does.
 */
function makeWorkspace() {
  const calls = [];
  return {
    calls,
    workspace: {
      startSession(workspaceId, options) {
        calls.push({ workspaceId, options });
      },
    },
  };
}

/** The plugin context a client half is handed, minus the parts under test. */
function makeCtx({ sessions = undefined, workspace = undefined, registrations = [], disposers = [] } = {}) {
  return {
    effect(fn) {
      const disposer = fn();
      if (typeof disposer === 'function') disposers.push(disposer);
      return disposer;
    },
    // A service that is absent means the inject callback NEVER runs — that is
    // the whole reason the capture is deferred.
    inject(names, fn) {
      registrations.push({ kind: 'inject', names });
      const scope = {};
      let any = false;
      if (names.includes('sessions') && sessions !== null && sessions !== undefined) {
        scope.sessions = sessions;
        any = true;
      }
      if (names.includes('uiWorkspace') && workspace !== null && workspace !== undefined) {
        scope.uiWorkspace = workspace;
        any = true;
      }
      if (any) fn(scope);
    },
    slots: {
      inject(name, fn) { registrations.push({ kind: 'slotInject', name }); fn(); },
      register(options, Component) { registrations.push({ kind: 'register', options, Component }); },
    },
  };
}

/** Mount the pill against a given host snapshot and return it rendered. */
async function render(hostValue, extra = {}) {
  const loaded = load({ hostValue, ...extra });
  const apply = loaded.moduleExports;
  assert.equal(typeof apply.apply, 'function', 'the module must expose apply()');

  const registrations = [];
  const disposers = [];
  const ctx = makeCtx({
    sessions: 'sessions' in extra ? extra.sessions : makeSessions().sessions,
    workspace: 'workspace' in extra ? extra.workspace : makeWorkspace().workspace,
    registrations,
    disposers,
  });
  apply.apply(ctx);
  const registered = registrations.find((r) => r.kind === 'register');
  assert.ok(registered !== undefined, 'nothing was registered into a slot');

  const instance = loaded.react.mount(registered.Component, { sessionId: 's1' });
  // The poll lives in an effect; run it, let the fetch resolve, then re-render so
  // the pill paints the host's answer. Two passes because the state-driven
  // effects (the countdown ticker, the success flash) are registered by the
  // SECOND render, not the first.
  for (let pass = 0; pass < 3; pass += 1) {
    loaded.react.runEffects(instance);
    await settle();
  }
  loaded.react.rerender(instance);
  loaded.react.runEffects(instance);
  loaded.react.rerender(instance);
  return { ...loaded, instance, rendered: inspect(instance.tree), registered, registrations };
}

/** Flush the microtask + macrotask queue so awaited fetches land. */
async function settle() {
  for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/**
 * Strip an object down to plain data.
 *
 * Values that cross the VM boundary keep the OTHER realm's Object/Array
 * prototypes, and `assert.deepEqual` (strict) compares prototypes — so a
 * perfectly correct `{mode:'queue',text:'继续',attachments:[]}` would fail
 * against an identical literal. A JSON round-trip normalises the realm without
 * weakening the comparison.
 */
function plain(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

const IDLE = {
  sessionId: 's1', stopped: false, armed: false, probing: false, networkDown: false,
  attempts: 0, maxAutoResumes: 3, autoResume: true, text: '继续', pill: true,
  showReason: true, now: 1000, resumeAt: 0, hasAgent: true, resumable: false,
};
const stoppedState = (over = {}) => ({ ...IDLE, stopped: true, resumable: true, ...over });

// ── registration ────────────────────────────────────────────────────────────

await check('registers into the composer dock after the shipped pills', async () => {
  const { registered } = await render(IDLE);
  assert.equal(registered.options.name, 'conversation.composer.dock');
  assert.equal(registered.options.id, 'dsh-continue-guard');
  // The shell's own stats pill is order 0, dsh-live-token-stats is 10.
  assert.ok(registered.options.order > 10, `order ${registered.options.order} would push a shipped pill left`);
});

await check('renders nothing without a session id', async () => {
  const loaded = load({ hostValue: IDLE });
  const registrations = [];
  const ctx = makeCtx({ sessions: makeSessions().sessions, registrations });
  loaded.moduleExports.apply(ctx);
  const Component = registrations.find((r) => r.kind === 'register').Component;
  // Mount rather than call: the component runs hooks before its early return,
  // so it needs a live instance the way React would provide one.
  for (const sessionId of [undefined, null]) {
    const instance = loaded.react.mount(Component, { sessionId });
    assert.equal(instance.tree, null, `rendered something for sessionId=${sessionId}`);
  }
});

// ── the state table ─────────────────────────────────────────────────────────

await check('idle: shows the bare word and stays clickable', async () => {
  const { rendered } = await render(IDLE);
  assert.equal(rendered.button.props.disabled, false, 'an idle pill must still be clickable');
  assert.ok(rendered.text.includes('继续'), `label was "${rendered.text}"`);
});

await check('stopped: highlights as actionable', async () => {
  const { rendered } = await render(stoppedState({ reason: 'network.stream' }));
  assert.equal(rendered.button.props.disabled, false);
  const colour = String(rendered.button.props.style.color);
  assert.ok(colour.includes('brand-primary') || colour.includes('4f8cff'), `not highlighted: ${colour}`);
});

await check('armed: shows a live countdown in seconds', async () => {
  // Host clock is 1000, the fire time is 3000 => 2s left.
  const { rendered } = await render(stoppedState({ armed: true, resumeAt: 3000, now: 1000 }));
  assert.match(rendered.text, /2\s*秒/, `expected a countdown, got "${rendered.text}"`);
  const colour = String(rendered.button.props.style.color);
  assert.ok(colour.includes('warning') || colour.includes('d9a13c'), `armed should be amber: ${colour}`);
});

await check('armed: a past deadline never renders a negative countdown', async () => {
  const { rendered } = await render(stoppedState({ armed: true, resumeAt: 100, now: 9999 }));
  assert.ok(!rendered.text.includes('-'), `rendered "${rendered.text}"`);
  assert.match(rendered.text, /1\s*秒/, 'clamps to a 1s floor while the send lands');
});

await check('offline and waiting: says so instead of offering a dead click', async () => {
  const { rendered } = await render(stoppedState({ networkDown: true }));
  assert.ok(/网络|检测/.test(rendered.text), `label was "${rendered.text}"`);
});

await check('probing offline: distinguishes "checking" from "waiting"', async () => {
  const waiting = await render(stoppedState({ networkDown: true, probing: false }));
  const probing = await render(stoppedState({ networkDown: true, probing: true }));
  assert.notEqual(waiting.rendered.text, probing.rendered.text, 'probing and waiting must differ');
});

await check('budget spent: explains why nothing fires automatically', async () => {
  const { rendered } = await render(stoppedState({ attempts: 3, maxAutoResumes: 3 }));
  assert.ok(/上限/.test(rendered.text), `label was "${rendered.text}"`);
});

await check('every state renders a non-empty label', async () => {
  const states = [
    IDLE,
    stoppedState(),
    stoppedState({ armed: true, resumeAt: 3000, now: 1000 }),
    stoppedState({ networkDown: true }),
    stoppedState({ networkDown: true, probing: true }),
    stoppedState({ attempts: 3 }),
    stoppedState({ reason: 'upstream.truncated' }),
  ];
  for (const state of states) {
    const { rendered } = await render(state);
    assert.ok(rendered.text.length > 0, `blank label for ${JSON.stringify(state)}`);
  }
});

// ── actions: the real user-input path ───────────────────────────────────────

await check('sessions is DEFERRED: a missing service must not unmount the pill', async () => {
  const loaded = load({ hostValue: IDLE });
  // A static dependency here would leave the whole client plugin pending, so
  // the button would not render at all on a profile without `sessions`.
  // Compared element-wise: the array crosses the VM boundary.
  assert.equal(loaded.moduleExports.inject.length, 1, `static inject is ${JSON.stringify(plain(loaded.moduleExports.inject))}`);
  assert.equal(loaded.moduleExports.inject[0], 'slots');
  const registered = await render(IDLE, { sessions: null });
  assert.ok(
    registered.registrations.some((r) => r.kind === 'inject' && Array.isArray(r.names) && r.names.includes('sessions')),
    'the sessions capture must be requested through a deferred inject',
  );
});

await check('a click sends through the real submission pipeline, not the HTTP route', async () => {
  const api = makeSessions();
  const { rendered, requests } = await render(IDLE, { sessions: api.sessions });
  await rendered.button.props.onClick();
  assert.equal(api.calls.binding.length, 1, 'the session binding must be resolved once');
  assert.equal(api.calls.begin.length, 1, 'beginSubmission must be called once');
  assert.deepEqual(plain(api.calls.begin[0]), { mode: 'queue', text: '继续', attachments: [] });
  assert.equal(api.calls.prompt.length, 1, 'prompt must be called once');
  assert.deepEqual(plain(api.calls.prompt[0].parts), [{ type: 'text', text: '继续' }]);
  assert.equal(api.calls.prompt[0].mode, 'queue');
  // The echo handle's requestId must reach prompt, or the optimistic bubble the
  // input box would have shown is never matched to the real message.
  assert.equal(api.calls.prompt[0].rid, 'rid-1', 'the echo handle must be threaded into prompt');
  // This is the point of the change: a manual click is ordinary user input, so
  // it must NOT go down the plugin-signed host route.
  assert.equal(
    requests.find((r) => r.url.includes('/resume')),
    undefined,
    'the primary path must not touch the host route',
  );
});

await check('the sent word comes from config, not a hard-coded 「继续」', async () => {
  const api = makeSessions();
  const { rendered } = await render({ ...IDLE, text: '接着干' }, { sessions: api.sessions });
  await rendered.button.props.onClick();
  assert.equal(api.calls.begin[0].text, '接着干', `sent "${api.calls.begin[0].text}"`);
  assert.deepEqual(plain(api.calls.prompt[0].parts), [{ type: 'text', text: '接着干' }]);
});

await check('a successful user submission is acknowledged on the pill', async () => {
  const api = makeSessions();
  const { instance, rendered, react } = await render(IDLE, { sessions: api.sessions });
  await rendered.button.props.onClick();
  react.rerender(instance);
  assert.ok(inspect(instance.tree).text.includes('已发送'), 'success must be acknowledged on the pill');
});

await check('a click while already sending cannot double-send', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const api = makeSessions();
  const slow = {
    binding(sessionId) {
      const inner = api.sessions.binding(sessionId).session;
      return {
        session: {
          beginSubmission: (o) => inner.beginSubmission(o),
          prompt: async (parts, mode, signal, rid) => { await gate; return inner.prompt(parts, mode, signal, rid); },
        },
      };
    },
  };
  const { rendered } = await render(IDLE, { sessions: slow });
  const first = rendered.button.props.onClick();
  const second = rendered.button.props.onClick(); // the ref guard is synchronous
  release();
  await Promise.all([first, second]);
  assert.equal(api.calls.prompt.length, 1, `two clicks produced ${api.calls.prompt.length} sends`);
});

// ── actions: the fallback and the failure modes ─────────────────────────────

await check('with no sessions service, the click falls back to the host route', async () => {
  const { instance, rendered, requests, react } = await render(IDLE, { sessions: null });
  await rendered.button.props.onClick();
  const posted = requests.find((r) => r.url.includes('/resume') && r.init?.method === 'POST');
  assert.ok(posted !== undefined, `no resume POST; saw ${requests.map((r) => r.url).join(', ')}`);
  assert.equal(JSON.parse(posted.init.body).sessionId, 's1');
  react.rerender(instance);
  assert.ok(inspect(instance.tree).text.includes('已发送'), 'the fallback must also be acknowledged');
});

await check('an unresolvable binding falls back rather than failing hard', async () => {
  const api = makeSessions({ noBinding: true });
  const { rendered, requests } = await render(IDLE, { sessions: api.sessions });
  await rendered.button.props.onClick();
  assert.equal(api.calls.prompt.length, 0);
  assert.ok(
    requests.find((r) => r.url.includes('/resume') && r.init?.method === 'POST') !== undefined,
    'a missing binding is "unavailable", so the route must be tried',
  );
});

await check('a REAL rejection is reported, never retried down the fallback', async () => {
  // Falling through here would send the word twice — once rejected, once via the
  // route — which is worse than showing the error.
  const api = makeSessions({ promptResult: { ok: false, error: { message: '上游拒绝' } } });
  const { instance, rendered, react, requests } = await render(IDLE, { sessions: api.sessions });
  await rendered.button.props.onClick();
  assert.equal(requests.find((r) => r.url.includes('/resume')), undefined, 'a rejection must not fall through to the route');
  assert.equal(api.calls.abandon, 1, 'the optimistic echo must be abandoned on failure');
  react.rerender(instance);
  const text = inspect(instance.tree).text;
  assert.ok(text.includes('发送失败') && text.includes('上游拒绝'), `no explanation rendered: "${text}"`);
});

await check('a throwing prompt abandons the echo handle and is reported', async () => {
  const api = makeSessions({ fail: 'prompt' });
  const { instance, rendered, react, requests } = await render(IDLE, { sessions: api.sessions });
  await rendered.button.props.onClick();
  assert.equal(api.calls.abandon, 1, 'a thrown prompt must still release the echo handle');
  assert.equal(requests.find((r) => r.url.includes('/resume')), undefined);
  react.rerender(instance);
  assert.ok(inspect(instance.tree).text.includes('发送失败'), 'a throw must be surfaced');
});

await check('a broken echo registration still sends the message', async () => {
  // beginSubmission is cosmetic (the optimistic bubble). Losing it must not cost
  // the user their resume.
  const api = makeSessions({ fail: 'begin' });
  const { instance, rendered, react } = await render(IDLE, { sessions: api.sessions });
  await rendered.button.props.onClick();
  assert.equal(api.calls.prompt.length, 1, 'the send must survive a failed echo registration');
  assert.equal(api.calls.prompt[0].rid, undefined, 'with no handle there is no requestId to thread');
  react.rerender(instance);
  assert.ok(inspect(instance.tree).text.includes('已发送'), 'the send succeeded and must say so');
});

await check('a no-agent refusal from the fallback is explained, not swallowed', async () => {
  const { instance, rendered, react } = await render(IDLE, {
    sessions: null,
    fetchImpl: async () => ({
      ok: true, status: 200,
      json: async () => ({ ok: false, error: 'no-agent', value: { ok: false, status: 'no-agent' } }),
    }),
  });
  await rendered.button.props.onClick();
  react.rerender(instance);
  const text = inspect(instance.tree).text;
  assert.ok(text.includes('Agent') || text.includes('发送失败'), `no explanation rendered: "${text}"`);
});

await check('routes are document-relative', async () => {
  const { requests } = await render(IDLE, { sessions: null });
  for (const request of requests) {
    assert.ok(!request.url.startsWith('/'), `root-absolute request would bypass <base>: ${request.url}`);
  }
});

await check('a page loaded while already offline reports that state on mount', async () => {
  // A WiFi drop that happened BEFORE the page loaded fires no `offline` event —
  // there is no edge to observe. Without this report the host never learns the
  // machine is offline, so the evidence it uses to tell a link failure from a
  // model error would be missing for exactly the sessions that need it.
  const { requests } = await render(IDLE, { online: false });
  const reported = requests.filter((r) => r.url.includes('/network'));
  assert.ok(reported.length >= 1, `no network report on mount; saw ${requests.map((r) => r.url).join(', ')}`);
  assert.equal(JSON.parse(reported[0].init.body).down, true, 'the standing offline state must be reported as down');
  // An ONLINE page must stay quiet: reporting "down" when nothing is wrong would
  // manufacture evidence and weaken the discriminator.
  const online = await render(IDLE, { online: true });
  assert.equal(online.requests.filter((r) => r.url.includes('/network')).length, 0,
    'an online page must not report a phantom offline state');
});

await check('the browser edges are still forwarded after mount', async () => {
  const { listeners } = await render(IDLE, { online: true });
  assert.ok(Array.isArray(listeners.offline) && listeners.offline.length > 0, 'no offline listener registered');
  assert.ok(Array.isArray(listeners.online) && listeners.online.length > 0, 'no online listener registered');
});

// ── one-click handoff ───────────────────────────────────────────────────────
//
// The feature is exactly "call the shell's own New Session entry with a workspace
// id and a prompt", so these checks pin the CALL SHAPE, not the visual result: a
// wrong workspace id opens a conversation somewhere else, and a wrong prompt text
// loses the only link back to the session being handed off.

const HANDOFF_VALUE = {
  sessionId: 's1',
  prompt: '交接（s1）',
  workspace: { id: 'ws-first', path: 'E:\\UnityHub\\First', title: 'First' },
};

/** Route the fetch stub by URL: the pill polls /state, the handoff posts /handoff. */
function handoffFetch(handoffBody = HANDOFF_VALUE) {
  return async (url, init) => {
    if (String(url).includes('/handoff')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, value: handoffBody }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: IDLE }) };
  };
}

await check('the dock renders a handoff action next to continue', async () => {
  const { rendered } = await render(IDLE);
  assert.ok(rendered.handoffButton !== undefined, 'no handoff button rendered');
  assert.ok(rendered.buttons.length === 2, `expected two actions, got ${rendered.buttons.length}`);
  assert.ok(rendered.text.includes('交接'), `label was "${rendered.text}"`);
});

await check('handoff opens the shell\'s own New Session with the workspace id', async () => {
  const workspace = makeWorkspace();
  const { rendered, react, instance } = await render(IDLE, {
    workspace: workspace.workspace,
    fetchImpl: handoffFetch(),
  });
  await rendered.handoffButton.props.onClick();
  await settle();
  react.rerender(instance);
  assert.equal(workspace.calls.length, 1, `startSession called ${workspace.calls.length} times`);
  assert.equal(workspace.calls[0].workspaceId, 'ws-first', 'the workspace id must be the host\'s answer, not a guess');
});

await check('the prefill carries the original session id', async () => {
  const workspace = makeWorkspace();
  const { rendered } = await render(IDLE, {
    workspace: workspace.workspace,
    fetchImpl: handoffFetch(),
  });
  await rendered.handoffButton.props.onClick();
  await settle();
  assert.equal(workspace.calls[0].options.prompt, '交接（s1）', `prompt was ${JSON.stringify(workspace.calls[0]?.options)}`);
});

await check('a handoff never sends a message by itself', async () => {
  // The button opens a BLANK with text in it. Sending on the user's behalf would
  // make the plugin the author of a message nobody typed.
  const api = makeSessions();
  const workspace = makeWorkspace();
  const { rendered } = await render(IDLE, {
    sessions: api.sessions,
    workspace: workspace.workspace,
    fetchImpl: handoffFetch(),
  });
  await rendered.handoffButton.props.onClick();
  await settle();
  assert.equal(api.calls.prompt.length, 0, 'handoff must not send');
  assert.equal(workspace.calls.length, 1, 'it must still open the blank');
});

await check('without a workspace service the button explains itself', async () => {
  const { rendered, react, instance } = await render(IDLE, {
    workspace: null,
    fetchImpl: handoffFetch(),
  });
  assert.ok(rendered.handoffButton !== undefined, 'the button must still render');
  await rendered.handoffButton.props.onClick();
  await settle();
  react.rerender(instance);
  assert.ok(inspect(instance.tree).text.includes('交接用不了'),
    `expected the explanation, got "${inspect(instance.tree).text}"`);
});

await check('a session with no workspace still hands off through the shell default', async () => {
  // An ungrouped session is not in any workspace, so the host answers `null`; the
  // shell then resolves the target itself. Passing `undefined` must stay valid —
  // substituting a made-up id would open a blank in the wrong place.
  const workspace = makeWorkspace();
  const { rendered } = await render(IDLE, {
    workspace: workspace.workspace,
    fetchImpl: handoffFetch({ sessionId: 's1', prompt: '交接（s1）', workspace: null }),
  });
  await rendered.handoffButton.props.onClick();
  await settle();
  assert.equal(workspace.calls.length, 1, 'startSession must still be called');
  assert.equal(workspace.calls[0].workspaceId, undefined, 'no workspace means let the shell decide');
});

// ── the commit notice ───────────────────────────────────────────────────────
//
// The host announces a commit a few seconds before writing it. The card is the
// only chance to stop it, and "do nothing" is a valid answer — so what matters
// here is that the card shows the right numbers and that both answers reach the
// host with the repository they belong to.

const HOLD = {
  at: 1_700_000_000_000,
  // Keep the deadline in the future so the tick effect never auto-commits in
  // these button tests. `seen: true` stops the auto-ack request, keeping the
  // request log focused on the button being asserted.
  expiresAt: Date.now() + 60_000,
  secondsLeft: 60,
  seen: true,
  files: 7,
  lines: 320,
  added: 300,
  deleted: 20,
  forced: false,
  areas: [
    { area: 'Assets', added: 200, deleted: 10, files: 3 },
    { area: 'Scripts', added: 100, deleted: 10, files: 4 },
  ],
};

/** Route the fetch stub by URL: /state for the pill, /repos for the notice. */
function dockFetch({ hold = null, onHold } = {}) {
  return async (url, init) => {
    const target = String(url);
    if (target.includes('/commitHold')) {
      if (onHold !== undefined) onHold(JSON.parse(init?.body ?? '{}'));
      return { ok: true, status: 200, json: async () => ({ ok: true, value: { action: 'postpone', pending: false } }) };
    }
    if (target.endsWith('/repos')) {
      return {
        ok: true, status: 200,
        json: async () => ({
          ok: true,
          value: { enabled: true, repos: hold === null ? [] : [{ repoRoot: 'E:\\First', name: 'First', hold }] },
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: IDLE }) };
  };
}

await check('a pending commit shows a notice with its numbers', async () => {
  const { rendered } = await render(IDLE, { fetchImpl: dockFetch({ hold: HOLD }) });
  assert.ok(rendered.notice !== null, 'no notice rendered for a pending commit');
  assert.ok(rendered.text.includes('即将提交'), `title missing: ${rendered.text}`);
  assert.ok(rendered.text.includes('First'), `project missing: ${rendered.text}`);
  assert.ok(rendered.text.includes('7'), `file count missing: ${rendered.text}`);
  assert.ok(rendered.text.includes('+300/-20'), `line counts missing: ${rendered.text}`);
});

await check('the notice shows a live auto-commit countdown', async () => {
  const { rendered } = await render(IDLE, { fetchImpl: dockFetch({ hold: HOLD }) });
  assert.ok(/秒后自动提交/.test(rendered.text), `countdown copy missing: ${rendered.text}`);
});

await check('the notice shows the changed-area summary', async () => {
  const { rendered } = await render(IDLE, { fetchImpl: dockFetch({ hold: HOLD }) });
  assert.ok(rendered.text.includes('Assets'), `area name missing: ${rendered.text}`);
  assert.ok(rendered.text.includes('Scripts'), `second area missing: ${rendered.text}`);
});

await check('a freshly seen hold is acknowledged to restart the window', async () => {
  const seenRequests = [];
  const freshHold = { ...HOLD, seen: false };
  await render(IDLE, { fetchImpl: dockFetch({
    hold: freshHold,
    onHold: (body) => { if (body.action === 'seen') seenRequests.push(body); },
  }) });
  await settle();
  assert.equal(seenRequests.length, 1, 'exactly one seen ack');
  assert.equal(seenRequests[0].action, 'seen', 'the ack verb');
  assert.equal(seenRequests[0].repoRoot, 'E:\\First', 'acked for the right repo');
});

await check('no pending commit means no notice', async () => {
  const { rendered } = await render(IDLE, { fetchImpl: dockFetch({ hold: null }) });
  assert.equal(rendered.notice, null, 'the card must not linger after the commit');
});

await check('the postpone button tells the host which repository', async () => {
  const seen = [];
  const { rendered } = await render(IDLE, { fetchImpl: dockFetch({ hold: HOLD, onHold: (body) => seen.push(body) }) });
  await rendered.noticePostpone.props.onClick();
  await settle();
  assert.equal(seen.length, 1, 'exactly one request');
  assert.equal(seen[0].repoRoot, 'E:\\First', 'the repository the notice is about');
  assert.equal(seen[0].action, 'postpone', 'the postpone verb');
});

await check('the notice also offers to commit now', async () => {
  const seen = [];
  const { rendered } = await render(IDLE, { fetchImpl: dockFetch({ hold: HOLD, onHold: (body) => seen.push(body) }) });
  await rendered.noticeCommit.props.onClick();
  await settle();
  assert.equal(seen[0].action, 'commit', 'the immediate verb');
});

await check('a poll cannot resurrect a hold that was already answered', async () => {
  // Regression: inside the 10s window the 4s poll used to re-show a card we had
  // just dismissed (postpone/commit), making the popup flicker back repeatedly.
  const loaded = await render(IDLE, { fetchImpl: dockFetch({ hold: HOLD }) });
  await loaded.react.runEffects(loaded.instance); // answer it
  const postpone = inspect(loaded.instance.tree).noticePostpone;
  await postpone.props.onClick();
  await settle();
  loaded.react.rerender(loaded.instance);
  // Simulate several more polls that STILL report the same hold (host lag).
  for (let i = 0; i < 3; i += 1) {
    loaded.react.runEffects(loaded.instance);
    await settle();
    loaded.react.rerender(loaded.instance);
    assert.equal(inspect(loaded.instance.tree).notice, null, `notice resurrected on poll ${i + 1}`);
  }
});

await check('a closed countdown auto-commits without waiting for a poll', async () => {
  const seen = [];
  const expiredHold = { ...HOLD, expiresAt: Date.now() - 1000 };
  const loaded = await render(IDLE, { fetchImpl: dockFetch({
    hold: expiredHold, onHold: (body) => seen.push(body),
  }) });
  // The effect ticks ~4 Hz; give it a couple of beats to notice the deadline.
  await new Promise((resolve) => setTimeout(resolve, 700));
  await settle();
  loaded.react.rerender(loaded.instance);
  assert.ok(seen.some((row) => row.action === 'commit'), 'auto-commit fired at the deadline');
  assert.equal(inspect(loaded.instance.tree).notice, null, 'the card is gone after auto-commit');
});

await check('a failing status does not break the pill', async () => {
  // The notice is best effort. A host that is restarting must not take the
  // continue button down with it.
  const { rendered } = await render(IDLE, {
    fetchImpl: async (url) => {
      if (String(url).endsWith('/repos')) throw new Error('ECONNREFUSED');
      return { ok: true, status: 200, json: async () => ({ ok: true, value: IDLE }) };
    },
  });
  assert.equal(rendered.notice, null, 'no card');
  assert.ok(rendered.button !== undefined, 'the pill must still be there');
});

// ── session-bound auto triggers: dock pill + management panel ────────────────

/** Collect every element of the rendered tree (including nested function-component trees). */
function collectAll(node, out = []) {
  if (node === null || node === undefined || node === false) return out;
  if (Array.isArray(node)) { node.forEach((child) => collectAll(child, out)); return out; }
  if (typeof node !== 'object') return out;
  if (typeof node.type === 'function') { collectAll(node.type({ ...node.props, children: node.children }), out); return out; }
  out.push(node);
  (node.children ?? []).forEach((child) => collectAll(child, out));
  return out;
}
const byAttr = (tree, name, value) => collectAll(tree).filter((node) => node.props?.[name] !== undefined && (value === undefined || node.props[name] === value));
const textDeep = (node) => {
  if (node === null || node === undefined || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textDeep).join('');
  if (typeof node.type === 'function') return textDeep(node.type({ ...node.props, children: node.children }));
  return textDeep(node.children);
};

/** Mount the trigger stack (the second composer.dock registration). */
async function renderTriggers({ tasks = [], history = [], fetchImpl } = {}) {
  const requests = [];
  const loaded = load({ hostValue: IDLE, fetchImpl: async (url, init) => {
    requests.push({ url: String(url), init });
    if (fetchImpl !== undefined) return fetchImpl(String(url), init);
    if (String(url).endsWith('/triggers')) return { ok: true, status: 200, json: async () => ({ ok: true, value: { tasks, history, now: Date.now() } }) };
    return { ok: true, status: 200, json: async () => ({ ok: true, value: IDLE }) };
  } });
  const registrations = [];
  const ctx = makeCtx({ sessions: makeSessions().sessions, workspace: makeWorkspace().workspace, registrations });
  loaded.moduleExports.apply(ctx);
  const reg = registrations.find((r) => r.kind === 'register' && r.options.id === 'dsh-continue-guard-triggers');
  assert.ok(reg !== undefined, 'the trigger pill is not registered on conversation.composer.dock');
  const instance = loaded.react.mount(reg.Component, { sessionId: 's1' });
  for (let pass = 0; pass < 3; pass += 1) {
    loaded.react.runEffects(instance);
    await settle();
    loaded.react.rerender(instance);
  }
  return { ...loaded, instance, reg, requests, registrations };
}

await check('the trigger pill registers on the composer dock beside the resume pill', async () => {
  const { reg, registrations } = await renderTriggers();
  assert.equal(reg.options.name, 'conversation.composer.dock');
  assert.ok(reg.options.order > 10 && reg.options.order !== 12, 'after the resume pill, not colliding');
  assert.ok(registrations.some((r) => r.kind === 'register' && r.options.id === 'dsh-continue-guard'), 'the main pill still registers');
});

await check('the trigger pill shows the count of pending triggers for this session', async () => {
  const tasks = [
    { id: 't1', sessionId: 's1', kind: 'timer', prompt: 'a', dueAt: Date.now() + 60000, createdAt: 1 },
    { id: 't2', sessionId: 's1', kind: 'turn_end', prompt: 'b', createdAt: 2 },
    { id: 't3', sessionId: 's2', kind: 'timer', prompt: 'c', dueAt: Date.now() + 60000, createdAt: 3 },
  ];
  const { instance } = await renderTriggers({ tasks });
  const tree = instance.tree;
  const text = textDeep(tree);
  assert.match(text, /自动触发\s*2/, `expected count 2 for this session, got "${text}"`);
  assert.ok(byAttr(tree, 'data-dsh-continue-guard-action', 'triggers').length === 1, 'one trigger pill button');
});

await check('opening the trigger panel lists this session tasks and can cancel one', async () => {
  const posts = [];
  const tasks = [
    { id: 't1', sessionId: 's1', kind: 'timer', prompt: '检查构建', label: 'build', dueAt: Date.now() + 3600000, createdAt: 1 },
    { id: 't9', sessionId: 's2', kind: 'timer', prompt: '别的会话', dueAt: Date.now() + 3600000, createdAt: 1 },
  ];
  const loaded = await renderTriggers({ tasks, fetchImpl: async (url, init) => {
    if (init?.method === 'POST') { posts.push({ url: String(url), body: JSON.parse(init.body) }); return { ok: true, status: 200, json: async () => ({ ok: true, value: { id: 't1' } }) }; }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: { tasks, history: [], now: Date.now() } }) };
  } });
  byAttr(loaded.instance.tree, 'data-dsh-continue-guard-action', 'triggers')[0].props.onClick();
  loaded.react.rerender(loaded.instance);
  const tree = loaded.instance.tree;
  const panel = byAttr(tree, 'data-dsh-continue-guard-trigger-panel');
  assert.equal(panel.length, 1, 'panel opened');
  const text = textDeep(panel[0]);
  assert.ok(text.includes('检查构建') || text.includes('build'), 'bound task listed: ' + text.slice(0, 200));
  assert.ok(!text.includes('别的会话'), 'another session\'s task is not listed');
  const cancel = byAttr(panel[0], 'data-dsh-continue-guard-trigger-cancel', 't1');
  assert.equal(cancel.length, 1, 'cancel button for the task');
  await cancel[0].props.onClick();
  await settle();
  assert.equal(posts.length, 1, 'cancel POSTed');
  assert.equal(posts[0].url, 'api/dsh-continue-guard/triggersCancel');
  assert.equal(posts[0].body.id, 't1');
  assert.equal(posts[0].body.sessionId, 's1');
});

await check('the panel form adds a timer trigger with the chosen kind, wait and prompt', async () => {
  const posts = [];
  const loaded = await renderTriggers({ tasks: [], fetchImpl: async (url, init) => {
    if (init?.method === 'POST') { posts.push({ url: String(url), body: JSON.parse(init.body) }); return { ok: true, status: 200, json: async () => ({ ok: true, value: { id: 'new-1' } }) }; }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: { tasks: [], history: [], now: Date.now() } }) };
  } });
  byAttr(loaded.instance.tree, 'data-dsh-continue-guard-action', 'triggers')[0].props.onClick();
  loaded.react.rerender(loaded.instance);
  let tree = loaded.instance.tree;
  const find = (pred) => collectAll(tree).find(pred);
  const promptBox = () => byAttr(tree, 'aria-label', '触发提示词')[0];
  const afterBox = () => byAttr(tree, 'aria-label', '多久之后')[0];
  assert.ok(promptBox() !== undefined, 'prompt input rendered');
  promptBox().props.onChange({ target: { value: '到点检查任务' } });
  loaded.react.rerender(loaded.instance); tree = loaded.instance.tree;
  afterBox().props.onChange({ target: { value: '2' } });
  loaded.react.rerender(loaded.instance); tree = loaded.instance.tree;
  const unit = byAttr(tree, 'aria-label', '时间单位')[0];
  unit.props.onChange({ target: { value: 'hours' } });
  loaded.react.rerender(loaded.instance); tree = loaded.instance.tree;
  byAttr(tree, 'data-dsh-continue-guard-trigger-add')[0].props.onClick();
  await settle();
  assert.equal(posts.length, 1, 'create POSTed once');
  assert.equal(posts[0].url, 'api/dsh-continue-guard/triggersCreate');
  assert.equal(posts[0].body.sessionId, 's1');
  assert.equal(posts[0].body.kind, 'timer');
  assert.equal(posts[0].body.prompt, '到点检查任务');
  assert.equal(posts[0].body.afterSeconds, 7200, '2 hours in seconds');
  void find;
});

await check('the panel form can add a turn_end trigger without a wait time', async () => {
  const posts = [];
  const loaded = await renderTriggers({ tasks: [], fetchImpl: async (url, init) => {
    if (init?.method === 'POST') { posts.push({ url: String(url), body: JSON.parse(init.body) }); return { ok: true, status: 200, json: async () => ({ ok: true, value: { id: 'new-2' } }) }; }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: { tasks: [], history: [], now: Date.now() } }) };
  } });
  byAttr(loaded.instance.tree, 'data-dsh-continue-guard-action', 'triggers')[0].props.onClick();
  loaded.react.rerender(loaded.instance);
  let tree = loaded.instance.tree;
  // click the "when the reply finishes" kind button
  const turnBtn = collectAll(tree).find((node) => node.type === 'button' && node.props?.['aria-pressed'] !== undefined && textDeep(node).includes('本轮回复结束后'));
  assert.ok(turnBtn !== undefined, 'turn_end kind button rendered');
  turnBtn.props.onClick();
  loaded.react.rerender(loaded.instance); tree = loaded.instance.tree;
  assert.equal(byAttr(tree, 'aria-label', '多久之后').length, 0, 'wait time hidden for turn_end');
  byAttr(tree, 'aria-label', '触发提示词')[0].props.onChange({ target: { value: '总结这一轮' } });
  loaded.react.rerender(loaded.instance); tree = loaded.instance.tree;
  byAttr(tree, 'data-dsh-continue-guard-trigger-add')[0].props.onClick();
  await settle();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.kind, 'turn_end');
  assert.equal(posts[0].body.prompt, '总结这一轮');
  assert.equal('afterSeconds' in posts[0].body, false, 'no wait time sent for turn_end');
});

await check('the panel refuses to submit an empty prompt or a non-positive wait', async () => {
  const posts = [];
  const loaded = await renderTriggers({ tasks: [], fetchImpl: async (url, init) => {
    if (init?.method === 'POST') { posts.push({ url: String(url), init }); return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }; }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: { tasks: [], history: [], now: Date.now() } }) };
  } });
  byAttr(loaded.instance.tree, 'data-dsh-continue-guard-action', 'triggers')[0].props.onClick();
  loaded.react.rerender(loaded.instance);
  byAttr(loaded.instance.tree, 'data-dsh-continue-guard-trigger-add')[0].props.onClick();
  await settle();
  loaded.react.rerender(loaded.instance);
  assert.equal(posts.length, 0, 'empty prompt never posts');
  assert.match(textDeep(loaded.instance.tree), /请填写触发提示词/);
});

// ── full restart pill in the composer dock ───────────────────────────────────

/** Mount the restart control (registered with id dsh-continue-guard-restart). */
async function renderRestart({ restartEnabled = true, fetchImpl } = {}) {
  const requests = [];
  const loaded = load({ hostValue: IDLE, fetchImpl: fetchImpl ?? (async (url, init) => {
    requests.push({ url: String(url), init });
    if (String(url).endsWith('/restartStatus')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, value: { status: 'idle', enabled: restartEnabled, now: Date.now() } }) };
    }
    if (String(url).endsWith('/restartApp')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, value: { scheduled: true, mode: 'desktop' } }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: IDLE }) };
  }) });
  const registrations = [];
  const ctx = makeCtx({ sessions: makeSessions().sessions, workspace: makeWorkspace().workspace, registrations });
  loaded.moduleExports.apply(ctx);
  const reg = registrations.find((r) => r.kind === 'register' && r.options.id === 'dsh-continue-guard-restart');
  assert.ok(reg !== undefined, 'the restart pill is registered on conversation.composer.dock');
  const instance = loaded.react.mount(reg.Component, { sessionId: 's1' });
  for (let pass = 0; pass < 3; pass += 1) {
    loaded.react.runEffects(instance);
    await settle();
    loaded.react.rerender(instance);
  }
  return { ...loaded, instance, reg };
}

await check('the restart pill registers on the composer dock with its own order', async () => {
  const { reg } = await renderRestart();
  assert.equal(reg.options.name, 'conversation.composer.dock');
  assert.ok(typeof reg.options.order === 'number' && reg.options.order > 12, 'renders after continue and auto-trigger');
});

await check('the restart pill renders once restartEnabled comes back true', async () => {
  const { instance } = await renderRestart({ restartEnabled: true });
  const btn = byAttr(instance.tree, 'data-dsh-continue-guard-action', 'restart');
  assert.equal(btn.length, 1, 'restart button present');
  assert.ok(textDeep(instance.tree).includes('重启'), 'label says 重启');
});

await check('the restart pill stays hidden when restartEnabled is false', async () => {
  const { instance } = await renderRestart({ restartEnabled: false });
  assert.equal(byAttr(instance.tree, 'data-dsh-continue-guard-action', 'restart').length, 0, 'no restart button');
});

await check('clicking restart only opens confirmation first; confirm POSTs restartApp with confirm:true', async () => {
  const posts = [];
  const loaded = await renderRestart({ restartEnabled: true, fetchImpl: async (url, init) => {
    if (init?.method === 'POST') { posts.push({ url: String(url), body: JSON.parse(init.body) }); return { ok: true, status: 200, json: async () => ({ ok: true, value: { scheduled: true } }) }; }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: { status: 'idle', enabled: true, now: Date.now() } }) };
  } });
  byAttr(loaded.instance.tree, 'data-dsh-continue-guard-action', 'restart')[0].props.onClick();
  loaded.react.rerender(loaded.instance);
  assert.equal(posts.length, 0, 'opening the dialog does not restart');
  assert.equal(byAttr(loaded.instance.tree, 'data-dsh-continue-guard-restart-confirm').length, 1, 'confirmation card shown');
  byAttr(loaded.instance.tree, 'data-dsh-continue-guard-restart-ok')[0].props.onClick();
  await settle();
  assert.equal(posts.length, 1, 'one restart request sent');
  assert.equal(posts[0].url, 'api/dsh-continue-guard/restartApp');
  assert.equal(posts[0].body.confirm, true, 'confirm:true sent');
  loaded.react.rerender(loaded.instance);
  assert.equal(byAttr(loaded.instance.tree, 'data-dsh-continue-guard-restart-confirm').length, 0, 'confirmation closed once scheduled');
});

console.log(`\n${failures.length === 0 ? 'All' : `${failures.length} FAILED,`} ${passed} client checks ${failures.length === 0 ? 'passed' : ''}.\n`);
if (failures.length > 0) {
  for (const failure of failures) console.error(`  ✗ ${failure}\n`);
  process.exit(1);
}
// Every mounted pill keeps polling (that is the feature), so the event loop is
// never empty. Exit explicitly instead of waiting for a drain that cannot come.
process.exit(0);
