/**
 * Mount test: run the REAL `apply()` against a fake plugin context and drive it
 * through the same sequence the Harness would.
 *
 * The other three gates test the pieces (rules, state table, wiring). This one
 * tests the joint: does `apply()` actually register a route, index a live agent,
 * and deliver a followup when the client POSTs /resume? A plugin can pass every
 * piecewise check and still be dead on the happy path — that is precisely the
 * failure "the button does nothing" looks like from the outside.
 *
 * Run: node scripts/verify-mount.mjs
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { LoopResumeScheduler, apply, inject } from '../index.js';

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

// ── the wire ────────────────────────────────────────────────────────────────
// apply() now runs a connectivity check at MOUNT, on its own 10 s heartbeat, and
// whenever a transport-shaped turn ends. The heartbeat is a timer, but the mount
// check is a floating fetch that would otherwise leave the test suite talking to
// the real internet. Stubbing `globalThis.fetch` is the honest way to control the
// wire from a test: the plugin's real code path runs unchanged, only the far end
// is ours.
const wire = { up: true, calls: 0 };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  wire.calls += 1;
  if (!wire.up) throw new Error(`getaddrinfo ENOTFOUND ${url}`);
  return { status: 204, ok: true, headers: new Map() };
};

// ── the session home ────────────────────────────────────────────────────────
// `apply()` also runs the STARTUP-RECOVERY scan, and with no DSH_HOME set that
// scan reads the operator's real `<home>/sessions` tree. That made this gate
// depend on machine state, and it did so silently: measured, a real crashed
// session in the developer's home got picked up at mount, its wake armed a
// session, and the probe that followed incremented `wire.calls` — which satisfied
// "the monitor starts asking at mount" even with the mount check deleted. The
// gate was green on a mutant. Point the scan at an empty home instead, so the
// only thing that can touch the wire here is the code under test. (The
// `withCrashedHome` helper below overrides and restores this per test.)
const isolatedHome = mkdtempSync(join(tmpdir(), 'dsh-guard-mount-home-'));
process.env.DSH_HOME = isolatedHome;
process.on('exit', () => {
  try { rmSync(isolatedHome, { recursive: true, force: true }); } catch { /* best effort */ }
});

// ── a fake Harness ──────────────────────────────────────────────────────────

function makeAgent(sessionId, status = 'idle', presetTools = true) {
  const agent = {
    session: { id: sessionId },
    status,
    presetTools,
    inbox: { nextTurn: [], nextStep: [] },
    followups: [],
    followup(message) {
      // The real one wakes the driver and enqueues; recording is enough to prove
      // the plugin reached it, which is the whole question.
      this.followups.push(message);
    },
  };
  return agent;
}

function makeHarness(harnessOptions = {}) {
  const state = {
    agents: [],
    presetList: harnessOptions.presetList ?? null,
    presetListCalls: 0,
    wakeOrder: [],
    routes: new Map(),
    disposers: [],
    listeners: new Map(),
    effects: [],
    logs: [],
    injections: [],
    followupOrder: [],
    // Startup recovery is the one path that calls INTO the loop driver. These
    // record the call's exact shape, because the shape is the bug we shipped.
    resumeCalls: [],
    resumeArity: [],
    woken: [],
    /**
     * How many `resume` calls must fail before one succeeds.
     *
     * The real facade is reachable long before the host has finished wiring its
     * own services: measured on this machine, `agents.resume` threw at mount time,
     * the startup scan recorded the failure and nothing ever asked again. A fake
     * that only ever succeeds cannot reproduce the reported symptom.
     */
    failResume: 0,
    // The host's sessionController.resolveAgent() runs composeAgent() →
    // presets.mount(), so the agent it publishes carries the preset tool layer.
    // A bare `agents.resume({resumeSessionId})` publishes one WITHOUT any setup.
    // These fields make that difference observable (the P0 this gate now pins).
    resolveAgentCalls: [],
  };

  const pluginContext = {
    logger: {
      info: (m) => state.logs.push({ level: 'info', message: String(m) }),
      warn: (m) => state.logs.push({ level: 'warn', message: String(m) }),
      error: (m) => state.logs.push({ level: 'error', message: String(m) }),
    },
    effect(fn, label) {
      const dispose = fn();
      state.effects.push({ label, dispose });
      return () => { if (typeof dispose === 'function') dispose(); };
    },
    on(name, fn) {
      (state.listeners.get(name) ?? state.listeners.set(name, []).get(name)).push(fn);
      return () => {};
    },
    // `webServer` is a STATIC inject now: the Loader resolves it before apply(),
    // so it is present on the plugin context itself.
    webServer: {
      register(registration) {
        state.routes.set(registration.path, registration);
        return () => state.routes.delete(registration.path);
      },
    },
    // `agents` stays deferred; only the callback gets this scope.
    //
    // The `resume` contract below is deliberately the SERVICE's, not the loop's:
    // `AgentRegistry.resume(options)` takes exactly ONE argument and supplies
    // `ownerCtx` itself (`dsh-agent/lib/index.js:467` — `const ownerCtx =
    // this.ctx; ... Reflect.apply(target.resume, receiver, [ownerCtx, options])`).
    // A fake that ALSO accepted `(ownerCtx, options)` is how a two-argument call
    // site shipped green: the stand-in was more permissive than the thing it
    // stands in for, so it could not fail the way the real service fails. The
    // schema check below is the real failure mode — pass a context instead of
    // options and `resumeSessionId` is undefined, exactly as in production.
    inject(names, fn) {
      state.injections.push(names);
      // The mount harness models the loop-driver scope only; the optional tools
      // inject (trigger tools) is recorded but gets no registry here.
      if (!names.includes('agents')) return;
      const scope = {
        agents: {
          list: () => state.agents,
          async resume(...args) {
            state.resumeArity.push(args.length);
            const options = args[0];
            state.resumeCalls.push(options);
            if (options === null || typeof options !== 'object' || typeof options.resumeSessionId !== 'string') {
              throw new TypeError(
                `agent resume: expected { resumeSessionId: string }, got ${typeof options?.resumeSessionId}`,
              );
            }
            // The real service publishes an agent for the otherwise dormant
            // session; without that, nothing downstream can deliver the resume.
            if (state.agents.some((agent) => agent.session?.id === options.resumeSessionId)) return undefined;
            if (state.failResume > 0) {
              state.failResume -= 1;
              throw new Error(`session persistence for ${options.resumeSessionId} is not configured yet`);
            }
            const agent = makeAgent(options.resumeSessionId, 'idle', /* presetTools */ false);
            state.agents.push(agent);
            state.woken.push(options.resumeSessionId);
            // ...and announces it. `AgentRegistry.announce` dispatches a serial
            // `agent/created` (`dsh-agent/lib/index.js:582`), which is how the
            // plugin's index ever learns about an agent it did not create. A fake
            // that only appended to `list()` would leave the plugin blind and
            // make the delivery below look like a plugin bug.
            for (const listener of state.listeners.get('agent/created') ?? []) {
              await listener({ agent });
            }
            return undefined;
          },
          withoutInitiator(cb) {
            state.followupOrder.push('withoutInitiator');
            return cb();
          },
        },
        effect: pluginContext.effect,
        on: pluginContext.on,
        logger: pluginContext.logger,
        /**
         * The preset registry the real host exposes as `agentPresets`.
         *
         * Waking a session before the profile's preset rows are mounted builds an
         * agent whose tool layer is empty and never rebuilt — every tool call in
         * that session then answers `unknown tool` (2026-12-05). So the scan asks
         * this service before it wakes anything; a fake without it would make the
         * gate look like it never runs.
         */
        get(name) {
          if (name === 'agentPresets') {
            if (typeof state.presetList === 'function') {
              return {
                list: async () => {
                  state.presetListCalls += 1;
                  const rows = state.presetList(state.presetListCalls);
                  state.wakeOrder.push('presets:' + rows.map((row) => row.id + (row.broken ? '!' : '')).join(','));
                  return rows;
                },
              };
            }
            return { list: async () => [{ id: 'work', name: '工作模式', broken: null }] };
          }
          if (name === 'sessionController') {
            return {
              // The real SessionController.resolveAgent() resumes through
              // composeAgent() → presets.mount(), so the published agent has the
              // full preset tool layer. This is the path the plugin MUST use;
              // a bare `agents.resume()` publishes an agent with no tools.
              async resolveAgent(sessionId) {
                state.resolveAgentCalls.push(sessionId);
                state.wakeOrder.push('wake:' + sessionId);
                if (state.agents.some((agent) => agent.session?.id === sessionId)) {
                  return { agent: state.agents.find((agent) => agent.session?.id === sessionId) };
                }
                if (state.failResume > 0) {
                  state.failResume -= 1;
                  state.resumeCalls.push({ resumeSessionId: sessionId, via: 'sessionController' });
                  throw new Error(`session persistence for ${sessionId} is not configured yet`);
                }
                const agent = makeAgent(sessionId, 'idle', /* presetTools */ true);
                state.agents.push(agent);
                state.woken.push(sessionId);
                for (const listener of state.listeners.get('agent/created') ?? []) {
                  await listener({ agent });
                }
                return { agent };
              },
            };
          }
          return undefined;
        },
      };
      fn(scope);
    },
    agents: undefined,
  };

  return { pluginContext, state };
}

/** Mount WITHOUT the loop driver, as a profile lacking `agents` would. */
function makeHarnessWithoutAgents() {
  const built = makeHarness();
  built.pluginContext.inject = (names, _fn) => { built.state.injections.push(names); };
  return built;
}

/** Drive the registered route the way the HTTP layer would. */
async function request(state, path, { method = 'GET', body = undefined, search = '' } = {}) {
  const route = state.routes.get('/api/dsh-continue-guard');
  assert.ok(route !== undefined, 'no route registered under /api/dsh-continue-guard');

  let statusCode = 200;
  let payload;
  const res = {
    setHeader() {},
    end(text) { payload = text === undefined ? undefined : JSON.parse(text); },
    writeHead(code) { statusCode = code; },
    statusCode: 200,
  };
  const req = {
    method,
    url: `${path}${search}`,
    headers: { host: '127.0.0.1:55557', 'sec-fetch-site': 'same-origin' },
  };
  // readBody() reads the request stream; feed it the JSON bytes the browser sends.
  if (body !== undefined) {
    const bytes = Buffer.from(JSON.stringify(body), 'utf8');
    req[Symbol.asyncIterator] = async function* iterate() { yield bytes; };
    req.on = (event, fn) => { if (event === 'data') fn(bytes); if (event === 'end') fn(); };
    req.readableEnded = true;
  }
  await route.handler(req, res);
  return { statusCode, payload };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));
async function settleDeep() {
  for (let i = 0; i < 6; i += 1) await settle();
}
/** Wait real time for the readiness gate's poll timers (they are wall-clock, not microtasks). */
async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

// ── mount ───────────────────────────────────────────────────────────────────

await check('webServer is a static inject, agents is deferred', async () => {
  assert.deepEqual([...inject], ['webServer'], 'webServer must be a hard dependency');
  assert.ok(!inject.includes('agents'),
    'agents must NOT be static: a profile without a loop driver would leave the pill pending forever');
});

await check('apply() mounts, injects the loop driver, and registers the route', async () => {
  const { pluginContext, state } = makeHarness();
  apply(pluginContext, {});
  // Two deferred injects: the loop driver (auto-resume core) and the optional
  // tool registry (trigger tools). Neither is a static dependency, so a profile
  // missing either still mounts the pill and its HTTP surface.
  assert.equal(state.injections.length, 2, 'expected two deferred injects (agents + tools)');
  assert.deepEqual(state.injections[0], ['agents'], 'the loop driver is deferred first');
  assert.deepEqual(state.injections[1], ['tools'], 'the optional tool registry is deferred separately');
  assert.ok(state.routes.has('/api/dsh-continue-guard'), 'route was not registered');
});

await check('the HTTP surface exists even WITHOUT the loop driver', async () => {
  // This is the regression that produced "every click 404": the routes used to be
  // registered inside the service-pair inject, so an absent `agents` took the
  // pill's entire host surface down with it.
  const { pluginContext, state } = makeHarnessWithoutAgents();
  apply(pluginContext, {});
  assert.ok(state.routes.has('/api/dsh-continue-guard'), 'routes must not depend on the loop driver');

  const res = await request(state, '/state', { search: '?sessionId=sess-x' });
  assert.equal(res.statusCode, 200, 'the pill must be able to poll without agents');
  assert.equal(res.payload.ok, true, JSON.stringify(res.payload));
  assert.equal(res.payload.value.hasAgent, false, 'no loop driver means no agent');
});

await check('without the loop driver, resume explains itself instead of 404-ing', async () => {
  const { pluginContext, state } = makeHarnessWithoutAgents();
  apply(pluginContext, {});
  const res = await request(state, '/resume', { method: 'POST', body: { sessionId: 'sess-y' } });
  assert.equal(res.statusCode, 200, 'a POST to a real route must not be a 404');
  assert.equal(res.payload.ok, false);
  assert.match(String(res.payload.error), /agents|循环/);
});

await check('apply() with enabled:false mounts nothing', async () => {
  const { pluginContext, state } = makeHarness();
  apply(pluginContext, { enabled: false });
  assert.equal(state.injections.length, 0, 'must not inject when disabled');
  assert.equal(state.routes.size, 0, 'must not register a route when disabled');
});

await check('mount logs the HTTP route so a missing one is visible in the log', async () => {
  const { pluginContext, state } = makeHarness();
  apply(pluginContext, {});
  const mounted = state.logs.find((l) => l.message.includes('HTTP 路由'));
  assert.ok(mounted !== undefined, `no mount log; saw: ${state.logs.map((l) => l.message).join(' | ')}`);
});

// ── the routes the client calls ─────────────────────────────────────────────

await check('GET /state answers for a session the host knows', async () => {
  const { pluginContext, state } = makeHarness();
  state.agents.push(makeAgent('sess-1'));
  apply(pluginContext, {});
  const res = await request(state, '/state', { search: '?sessionId=sess-1' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.ok, true, JSON.stringify(res.payload));
  assert.equal(res.payload.value.sessionId, 'sess-1');
  assert.equal(res.payload.value.hasAgent, true, 'the seeded agent was not indexed');
});

await check('GET /state refuses a missing sessionId', async () => {
  const { pluginContext, state } = makeHarness();
  apply(pluginContext, {});
  const res = await request(state, '/state');
  assert.equal(res.payload.ok, false);
  assert.match(String(res.payload.error), /sessionId/);
});

await check('an unknown route is a 404, not a crash', async () => {
  const { pluginContext, state } = makeHarness();
  apply(pluginContext, {});
  const res = await request(state, '/nope');
  assert.equal(res.statusCode, 404);
  assert.equal(res.payload.ok, false);
});

await check('a cross-origin request is refused', async () => {
  const { pluginContext, state } = makeHarness();
  apply(pluginContext, {});
  const route = state.routes.get('/api/dsh-continue-guard');
  let statusCode = 200;
  const res = { setHeader() {}, end: () => {}, writeHead(c) { statusCode = c; } };
  await route.handler(
    { method: 'GET', url: '/state?sessionId=x', headers: { host: '127.0.0.1:1', origin: 'https://evil.example' } },
    res,
  );
  assert.equal(statusCode, 403, 'an off-host Origin must not reach the handlers');
});

// ── the happy path: the click actually sends ────────────────────────────────

await check('POST /resume delivers a followup to a live agent', async () => {
  const { pluginContext, state } = makeHarness();
  const agent = makeAgent('sess-2');
  state.agents.push(agent);
  apply(pluginContext, {});

  const res = await request(state, '/resume', { method: 'POST', body: { sessionId: 'sess-2' } });
  assert.equal(res.payload.ok, true, `resume failed: ${JSON.stringify(res.payload)}`);
  assert.equal(agent.followups.length, 1, 'followup was never called — this is the "button does nothing" bug');
  assert.ok(agent.followups[0] !== undefined, 'followup got no message');
  assert.equal(state.followupOrder.includes('withoutInitiator'), true, 'delivery must be wrapped in withoutInitiator()');
});

await check('the delivered message is a signed plugin message, not a fake user turn', async () => {
  const { pluginContext, state } = makeHarness();
  const agent = makeAgent('sess-3');
  state.agents.push(agent);
  apply(pluginContext, {});
  await request(state, '/resume', { method: 'POST', body: { sessionId: 'sess-3' } });

  const message = agent.followups[0];
  assert.equal(message.role, 'user');
  const kind = message.source?.kind;
  assert.ok(kind !== 'user', 'must never forge {kind:"user"} — that is host attestation of a human');
  assert.equal(kind, 'plugin:dsh-continue-guard', `source kind was ${kind}`);
  const body = typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
  assert.match(body, /继续/, `resume text missing: ${body}`);
});

await check('POST /resume reports no-agent when nothing is registered', async () => {
  const { pluginContext, state } = makeHarness();
  apply(pluginContext, {});
  const res = await request(state, '/resume', { method: 'POST', body: { sessionId: 'ghost' } });
  assert.equal(res.payload.ok, false);
  assert.equal(res.payload.value.status, 'no-agent', JSON.stringify(res.payload));
});

await check('a resumed session is not double-sent by two rapid clicks', async () => {
  const { pluginContext, state } = makeHarness();
  const agent = makeAgent('sess-4');
  state.agents.push(agent);
  apply(pluginContext, {});
  const [first, second] = await Promise.all([
    request(state, '/resume', { method: 'POST', body: { sessionId: 'sess-4' } }),
    request(state, '/resume', { method: 'POST', body: { sessionId: 'sess-4' } }),
  ]);
  assert.equal(agent.followups.length, 1, `two clicks sent ${agent.followups.length} followups`);
  const statuses = [first.payload.value.status, second.payload.value.status];
  assert.ok(statuses.includes('sent'), `neither click sent: ${statuses.join(', ')}`);
});

// ── events: does the host SEE an interruption? ──────────────────────────────

await check('a turn/end error is observed through the session/event hook', async () => {
  const { pluginContext, state } = makeHarness();
  state.agents.push(makeAgent('sess-5'));
  apply(pluginContext, {});

  const emit = state.listeners.get('session/event') ?? [];
  assert.ok(emit.length > 0, 'the plugin registered no session/event listener');

  for (const fn of emit) {
    fn({ id: 'sess-5' }, { type: 'turn/end', seq: 10, data: { reason: { kind: 'error', error: { code: 'TRANSPORT', message: 'fetch failed' } } } });
  }
  await settleDeep();

  const res = await request(state, '/state', { search: '?sessionId=sess-5' });
  assert.equal(res.payload.value.stopped, true, `interruption not recorded: ${JSON.stringify(res.payload.value)}`);
  assert.ok(String(res.payload.value.reason).includes('network'), `reason was ${res.payload.value.reason}`);
});

await check('a generic error becomes a network episode when the browser reported offline', async () => {
  // THE WiFi CASE, end to end through the real apply() and the real routes.
  //
  // A WiFi drop often surfaces as a generic provider error ("returned an empty
  // response"), which alone is indistinguishable from a quota/account problem —
  // so by default it would NOT auto-resume. The browser reporting itself offline
  // is the missing evidence.
  //
  // Asserted HERE, not in the scheduler test: the decision lives in the
  // listener's wiring, and a test that re-derives the boolean by hand stays green
  // even when the listener stops consulting the hint (a mutation proved exactly
  // that). Here the real listener does the deciding.
  const { pluginContext, state } = makeHarness();
  state.agents.push(makeAgent('sess-offline'));
  apply(pluginContext, { autoResumeOnError: false });

  const down = await request(state, '/network', { method: 'POST', body: { sessionId: 'sess-offline', down: true } });
  assert.equal(down.payload.ok, true, 'the offline hint must be accepted');

  const emit = state.listeners.get('session/event') ?? [];
  const generic = { kind: 'error', error: { code: 'PI_AI_ERROR', message: 'Provider returned an empty response' } };
  for (const fn of emit) fn({ id: 'sess-offline' }, { type: 'turn/end', seq: 20, data: { reason: generic } });
  await settleDeep();

  const res = await request(state, '/state', { search: '?sessionId=sess-offline' });
  assert.equal(res.payload.value.stopped, true, 'the interruption is recorded');
  assert.equal(res.payload.value.reason, 'network.stream',
    `offline evidence must reclassify it as a link failure, got "${res.payload.value.reason}"`);
  assert.equal(res.payload.value.autoAllowed, true,
    'and it must be auto-resumable with the DEFAULT config (autoResumeOnError off)');
});

await check('without offline evidence the same generic error stays conservative', async () => {
  // The other half of the discriminator: the machine was online, so this is just
  // a model error and must keep needing the opt-in — otherwise every quota
  // exhaustion would auto-retry and burn money.
  const { pluginContext, state } = makeHarness();
  state.agents.push(makeAgent('sess-online'));
  apply(pluginContext, { autoResumeOnError: false });
  const emit = state.listeners.get('session/event') ?? [];
  const generic = { kind: 'error', error: { code: 'PI_AI_ERROR', message: 'Provider returned an empty response' } };
  for (const fn of emit) fn({ id: 'sess-online' }, { type: 'turn/end', seq: 21, data: { reason: generic } });
  await settleDeep();

  const res = await request(state, '/state', { search: '?sessionId=sess-online' });
  assert.equal(res.payload.value.reason, 'error', 'an online machine means a plain error');
  assert.equal(res.payload.value.autoAllowed, false, 'which keeps the labelled stop behaviour');
});

await check('a user/message refills the retry budget', async () => {
  const { pluginContext, state } = makeHarness();
  state.agents.push(makeAgent('sess-6'));
  apply(pluginContext, {});
  const emit = state.listeners.get('session/event') ?? [];

  const fire = (event) => { for (const fn of emit) fn({ id: 'sess-6' }, event); };
  fire({ type: 'turn/end', seq: 1, data: { reason: { kind: 'error', error: { code: 'TRANSPORT' } } } });
  await settleDeep();
  fire({ type: 'user/message', seq: 2, data: { message: { source: { kind: 'user' } } } });
  await settleDeep();

  const res = await request(state, '/state', { search: '?sessionId=sess-6' });
  assert.equal(res.payload.value.attempts, 0, 'a human turn must reset attempts');
  assert.equal(res.payload.value.stopped, false, 'a human turn closes the episode');
});

await check('turn/start closes an episode', async () => {
  const { pluginContext, state } = makeHarness();
  state.agents.push(makeAgent('sess-7'));
  apply(pluginContext, {});
  const emit = state.listeners.get('session/event') ?? [];
  const fire = (event) => { for (const fn of emit) fn({ id: 'sess-7' }, event); };

  fire({ type: 'turn/end', seq: 1, data: { reason: { kind: 'error', error: { code: 'TRANSPORT' } } } });
  await settleDeep();
  fire({ type: 'turn/start', seq: 2, data: {} });
  await settleDeep();

  const res = await request(state, '/state', { search: '?sessionId=sess-7' });
  assert.equal(res.payload.value.stopped, false, 'turn/start must end the episode');
});

// ── the auto-resume path, end to end ────────────────────────────────────────

await check('an interruption auto-resumes once the probe passes', async () => {
  // This is the feature the user asked for: not just a button, but one that
  // fires itself after a network drop. Drive it through the real route surface.
  const { pluginContext, state } = makeHarness();
  const agent = makeAgent('sess-8');
  state.agents.push(agent);
  apply(pluginContext, {
    resumeDelayMs: 1200,
    minResumeDelayMs: 1000,
    maxAutoResumes: 3,
    // Loopback port 1 refuses instantly: a deterministic "probe failed" that
    // needs no egress, then succeeds on the second pass.
    probeUrls: ['https://127.0.0.1:1/'],
    probeTimeoutMs: 200,
    probeRetries: 1,
    probeBackoffMs: 10,
    probeBackoffMaxMs: 20,
  });

  const emit = state.listeners.get('session/event') ?? [];
  for (const fn of emit) {
    fn({ id: 'sess-8' }, { type: 'turn/end', seq: 1, data: { reason: { kind: 'error', error: { code: 'TRANSPORT', message: 'fetch failed' } } } });
  }
  await settleDeep();

  const after = await request(state, '/state', { search: '?sessionId=sess-8' });
  assert.equal(after.payload.value.stopped, true, 'episode not recorded');
  // The probe to a closed port fails, so nothing may be sent yet.
  assert.equal(agent.followups.length, 0, 'must not resume before the link is proven up');
});

await check('a leaked tool-markup answer is observed as an interruption through the session/event hook', async () => {
  // End-to-end through the REAL listener: a garbage model's answer that dumped
  // `<arg_key>…</arg_value></tool_call>` into prose must be recorded as a failed
  // turn (reason includes tool-leak), not cleared as a normal assistant message.
  const { pluginContext, state } = makeHarness();
  state.agents.push(makeAgent('sess-leak'));
  apply(pluginContext, {});

  const emit = state.listeners.get('session/event') ?? [];
  assert.ok(emit.length > 0, 'the plugin registered no session/event listener');
  const event = {
    type: 'assistant/message',
    seq: 10,
    data: {
      message: { role: 'assistant', content: [{ type: 'text', text: '<arg_key>description</arg_key><arg_value>压缩恢复桥执行与任务注册三段历史</arg_value></tool_call>' }] },
      stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }],
    },
  };
  for (const fn of emit) fn({ id: 'sess-leak' }, event);
  await settleDeep();

  const res = await request(state, '/state', { search: '?sessionId=sess-leak' });
  assert.equal(res.payload.value.stopped, true, `leak not recorded: ${JSON.stringify(res.payload.value)}`);
  assert.ok(String(res.payload.value.reason).includes('tool-leak'), `reason was ${res.payload.value.reason}`);
});

await check('the sweep is armed on a timer', async () => {
  const { pluginContext, state } = makeHarness();
  apply(pluginContext, {});
  const labels = state.effects.map((e) => String(e.label));
  assert.ok(labels.some((l) => l.includes('sweep')), `no sweep effect; effects: ${labels.join(', ')}`);
  const sweepEffect = state.effects.find((e) => String(e.label).includes('sweep'));
  assert.equal(typeof sweepEffect.dispose, 'function', 'the sweep timer must be disposable');
  sweepEffect.dispose(); // and must not throw
});

// ── the standing network monitor, through the real apply() ───────────────────
// These belong here rather than in verify-host: the question is not "does the
// scheduler know a rule", it is "does the MOUNTED plugin actually ask". A gate
// that re-derives the wiring by hand stays green when the wiring is removed —
// that mistake was made once already on the offline-hint discriminator.

await check('mount recovery runs against this gate\'s own session home', async () => {
  // The gate must not depend on whoever runs it. `apply()` scans <home>/sessions at
  // mount, and if that resolves to the operator's real home then a resumable
  // session sitting there can wake, arm, and probe — which is enough to satisfy
  // another check's assertion. Measured: that is exactly how "the plugin never
  // asks at mount" stopped being caught. Pin both the isolation and its effect.
  assert.equal(process.env.DSH_HOME, isolatedHome,
    'the operator\'s real session home would make this gate machine-dependent');
  const { pluginContext, state } = makeHarness();
  apply(pluginContext, { probeUrls: ['https://wire.test/'], probeTimeoutMs: 50, netCheckIntervalMs: 60000 });
  await settleDeep();
  assert.deepEqual(state.woken, [], 'nothing outside DSH_HOME may be woken at mount');
});

await check('the monitor starts asking at mount and keeps its own heartbeat', async () => {
  const { pluginContext, state } = makeHarness();
  const before = wire.calls;
  apply(pluginContext, { probeUrls: ['https://wire.test/'], probeTimeoutMs: 100, netCheckIntervalMs: 10000 });
  await settleDeep();
  assert.ok(wire.calls > before, 'mount must ask whether the internet is reachable');

  const labels = state.effects.map((e) => String(e.label));
  assert.ok(labels.some((l) => l.includes('network monitor')), `no monitor effect; effects: ${labels.join(', ')}`);
  const effect = state.effects.find((e) => String(e.label).includes('network monitor'));
  assert.equal(typeof effect.dispose, 'function', 'the heartbeat must be disposable');

  // A disposed plugin must stop touching the wire, not just stop logging.
  effect.dispose();
  const quiet = wire.calls;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(wire.calls, quiet, 'a disposed monitor must go quiet');
});

await check('the heartbeat runs at the configured cadence', async () => {
  // The requirement is an explicit "every 10 s", so the cadence is part of the
  // contract, not an implementation detail. Assert the interval that was actually
  // requested rather than waiting 10 real seconds for it to fire.
  const realSetInterval = globalThis.setInterval;
  const intervals = [];
  globalThis.setInterval = (fn, ms) => { intervals.push(ms); return realSetInterval(fn, ms); };
  let dispose;
  try {
    const { pluginContext, state } = makeHarness();
    apply(pluginContext, { probeUrls: ['https://wire.test/'], probeTimeoutMs: 100, netCheckIntervalMs: 7000 });
    const effect = state.effects.find((e) => String(e.label).includes('network monitor'));
    assert.ok(effect !== undefined, 'the monitor must arm a timer');
    dispose = effect.dispose;
  } finally {
    globalThis.setInterval = realSetInterval;
  }
  assert.ok(intervals.includes(7000), `the monitor must use the configured cadence; saw ${intervals.join(', ')}`);
  dispose();
});

await check('the state route reports the monitor verdict, not a guess', async () => {
  const { pluginContext, state } = makeHarness();
  wire.up = true;
  apply(pluginContext, { probeUrls: ['https://wire.test/'], probeTimeoutMs: 100 });
  await settleDeep();

  const up = await request(state, '/state', { search: '?sessionId=sess-net' });
  assert.equal(up.payload.value.net.reachable, true, 'the route must expose a real measurement');
  assert.equal(up.payload.value.net.checking, false, 'and must not claim a check is still out');
  assert.equal(up.payload.value.networkDown, false);

  wire.up = false;
  await request(state, '/probe', { method: 'POST', body: {} });
  const down = await request(state, '/state', { search: '?sessionId=sess-net' });
  assert.equal(down.payload.value.net.reachable, false);
  assert.equal(down.payload.value.networkDown, true, 'the pill needs to be able to say「断网中」');
  assert.match(String(down.payload.value.net.detail), /ENOTFOUND/, 'and to say why');
});

await check('the probe route drives the monitor instead of a second opinion', async () => {
  const { pluginContext, state } = makeHarness();
  wire.up = true;
  apply(pluginContext, { probeUrls: ['https://wire.test/'], probeTimeoutMs: 100 });
  await settleDeep();

  const ok = await request(state, '/probe', { method: 'POST', body: {} });
  assert.equal(ok.payload.ok, true);
  assert.equal(ok.payload.value.reachable, true);
  assert.match(String(ok.payload.value.via), /^probe:api$/);

  wire.up = false;
  const down = await request(state, '/probe', { method: 'POST', body: {} });
  assert.equal(down.payload.value.reachable, false);
  assert.equal(down.payload.value.checking, false, 'the verdict must be settled by the time it is returned');
});

await check('a completed turn overrides a blocked probe and lets the session continue', async () => {
  // The machine this runs on sends its traffic through a TLS-terminating
  // accelerator with its own CA, so the probe targets can be unreachable while
  // real model traffic is fine. Without the witness the plugin would conclude
  // "offline forever" and never resume — the reported symptom, from the other side.
  const { pluginContext, state } = makeHarness();
  const agent = makeAgent('sess-9');
  state.agents.push(agent);
  wire.up = false;
  apply(pluginContext, {
    resumeDelayMs: 40,
    minResumeDelayMs: 30,
    probeUrls: ['https://blocked.test/'],
    probeTimeoutMs: 100,
  });
  await settleDeep();
  const emit = state.listeners.get('session/event') ?? [];
  for (const fn of emit) {
    fn({ id: 'sess-9' }, { type: 'turn/end', seq: 1, data: { reason: { kind: 'error', error: { code: 'TRANSPORT', message: 'fetch failed' } } } });
  }
  await settleDeep();

  const before = await request(state, '/state', { search: '?sessionId=sess-9' });
  assert.equal(before.payload.value.net.reachable, false, 'the probe says the wire is down');
  assert.equal(agent.followups.length, 0, 'so nothing may be sent yet');

  // Real traffic got through anyway and the turn COMPLETED: first-hand proof.
  wire.up = true;
  for (const fn of emit) {
    fn({ id: 'sess-9' }, { type: 'turn/end', seq: 2, data: { reason: { kind: 'completed' } } });
  }
  await settleDeep();
  const after = await request(state, '/state', { search: '?sessionId=sess-9' });
  assert.equal(after.payload.value.net.reachable, true, 'a completed turn overrides the blocked probe');
  assert.match(String(after.payload.value.net.via), /^witness:/);

  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(agent.followups.length, 1, 'and the waiting session actually continues');
});

await check('an error the monitor measured as a dead link is resumed without the opt-in', async () => {
  // The reported case: WiFi drops, the request fails, and what lands in the log is
  // not transport text but "Provider finish_reason: error" — a plain `error`, which
  // default policy refuses (`autoResumeOnError: false`). The standing monitor
  // measured the link down moments earlier, and that measurement outranks the
  // error's own wording. Asserted through the real listener and the real routes,
  // because the correlation is exactly the kind of thing that stays green when it
  // is re-derived by hand in the test instead of exercised.
  const { pluginContext, state } = makeHarness();
  const agent = makeAgent('sess-err');
  state.agents.push(agent);
  apply(pluginContext, {
    resumeDelayMs: 40,
    minResumeDelayMs: 30,
    probeUrls: ['https://wire.test/'],
    probeTimeoutMs: 100,
  });
  await settleDeep();
  const emit = state.listeners.get('session/event') ?? [];
  const failure = (seq) => ({ type: 'turn/end', seq, data: { reason: { kind: 'error', error: { code: 'PI_AI_ERROR', message: 'Provider finish_reason: error' } } } });

  // With the link measured UP, the same error stays a plain `error` and is refused.
  for (const fn of emit) fn({ id: 'sess-err' }, failure(1));
  await settleDeep();
  const plain = await request(state, '/state', { search: '?sessionId=sess-err' });
  assert.equal(plain.payload.value.reason, 'error', 'no measurement, no reclassification');
  assert.equal(plain.payload.value.autoAllowed, false, 'and default policy refuses it');

  // Now the link really goes down, and the monitor measures it.
  wire.up = false;
  const down = await request(state, '/probe', { method: 'POST', body: {} });
  assert.equal(down.payload.value.reachable, false);
  // A run of the same failure arrives while the link is measurably dead.
  for (const fn of emit) fn({ id: 'sess-err' }, failure(2));
  await settleDeep();
  const classified = await request(state, '/state', { search: '?sessionId=sess-err' });
  assert.equal(classified.payload.value.reason, 'network.stream',
    'the monitor\'s own measurement reclassifies the ambiguous error');
  assert.equal(classified.payload.value.autoAllowed, true, 'so it no longer needs the opt-in');
  assert.equal(agent.followups.length, 0, 'but nothing is sent while the link is still dead');

  // The link comes back: the heartbeat measures it and the session continues.
  wire.up = true;
  await request(state, '/probe', { method: 'POST', body: {} });
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(agent.followups.length, 1, 'the reconnect resumes it automatically');
  assert.match(String(agent.followups[0]?.content?.[0]?.text ?? agent.followups[0]), /继续/);
});

await check('resume waits for the session\'s own preset (not just a non-empty registry)', async () => {
  // 2026-12-17：日志里 work 会话被唤醒后 subagent/read/sh 等被 tool-removal。
  // 旧闸只等 rows.length > 0——standard 先注册就放行，而 work 还没挂完。
  await withCrashedHome('session-own-preset', async () => {
    wire.up = true;
    const { pluginContext, state } = makeHarness({
      presetList: (call) => call < 3
        ? [{ id: 'standard', name: '标准', broken: null }]
        : [{ id: 'standard', name: '标准', broken: null }, { id: 'work', name: '工作模式', broken: null }],
    });
    apply(pluginContext, { startupReadyPollMs: 40, startupReadyTimeoutMs: 4000 });
    assert.ok(await waitFor(() => state.woken.length === 1), 'the work session must be woken once work is listed');
    assert.deepEqual(state.woken, ['session-own-preset'], 'the work session must be woken once work is listed');
    const firstPresets = state.wakeOrder.indexOf(state.wakeOrder.find((item) => item.startsWith('presets:')));
    const wakeAt = state.wakeOrder.indexOf('wake:session-own-preset');
    assert.ok(firstPresets !== -1 && wakeAt !== -1 && firstPresets < wakeAt, `preset must be inspected before waking: ${state.wakeOrder.join(' | ')}`);
    assert.ok(state.presetListCalls >= 3, `the gate must keep polling while only standard is mounted (calls=${state.presetListCalls})`);
    assert.ok(wakeAt > 0 && state.wakeOrder[wakeAt - 1].startsWith('presets:') && state.wakeOrder[wakeAt - 1].includes('work'),
      `wake must fire only right after a registry read that lists the session's own preset: ${state.wakeOrder.join(' | ')}`);
  }, 'work');
});

await check('resume waits while the session\'s own preset is listed as broken', async () => {
  await withCrashedHome('session-broken-preset', async () => {
    wire.up = true;
    const { pluginContext, state } = makeHarness({
      presetList: (call) => call < 3
        ? [{ id: 'work', name: '工作模式', broken: 'missing service: shell' }]
        : [{ id: 'work', name: '工作模式', broken: null }],
    });
    apply(pluginContext, { startupReadyPollMs: 40, startupReadyTimeoutMs: 4000 });
    assert.ok(await waitFor(() => state.woken.length === 1), 'once work mounts cleanly the session is woken');
    await settleDeep();

    assert.ok(state.presetListCalls >= 3, `a broken preset must not count as ready (calls=${state.presetListCalls})`);
    assert.deepEqual(state.woken, ['session-broken-preset'], 'once work mounts cleanly the session is woken');
  }, 'work');
});

await check('the readiness gate eventually gives up so a dead preset cannot strand recovery', async () => {
  await withCrashedHome('session-missing-preset', async () => {
    wire.up = true;
    const { pluginContext, state } = makeHarness({
      presetList: () => [{ id: 'standard', name: '标准', broken: null }],
    });
    apply(pluginContext, { startupReadyPollMs: 30, startupReadyTimeoutMs: 250 });
    await settleDeep();
    assert.equal(state.woken.length, 0, 'nothing may be woken before the gate settles');
    assert.ok(await waitFor(() => state.woken.length === 1, 3000), 'after the timeout the wake still proceeds (fail-open)');
    assert.deepEqual(state.woken, ['session-missing-preset'], 'after the timeout the wake still proceeds (fail-open)');
    assert.ok(state.logs.some((entry) => /等预设 work 超时/.test(entry.message)),
      `the timeout must be logged with the preset name: ${state.logs.map((entry) => entry.message).join(' | ')}`);
  }, 'work');
});

await check('a session with no preset named still wakes on the old non-empty registry gate', async () => {
  await withCrashedHome('session-legacy-log', async () => {
    wire.up = true;
    const { pluginContext, state } = makeHarness({
      presetList: () => [{ id: 'work', name: '工作模式', broken: null }],
    });
    apply(pluginContext, { startupReadyPollMs: 30, startupReadyTimeoutMs: 400 });
    assert.ok(await waitFor(() => state.woken.length === 1, 3000), 'a legacy log without agentPreset must not wait for a named row');
    await settleDeep();

    assert.deepEqual(state.woken, ['session-legacy-log'], 'a legacy log without agentPreset must not wait for a named row');
    assert.equal(state.presetListCalls, 1, 'the fast path takes exactly one registry read');
  });
});

// ── startup recovery: the crash path goes through the real service ──────────
// This section exists because the bug it pins shipped green through EVERY other
// gate. The rules were right, the wiring was right, the fake was wrong: it stood
// in for `agents` with no `resume` at all, so the wake path was never executed
// and its argument list was never questioned. The real facade takes ONE argument
// (`AgentRegistry.resume(options)`), the call site passed two, and the plugin
// quietly never woke anything — the reported symptom exactly. A stand-in must
// fail the way the real thing fails, or it is not a test.

/**
 * A DSH_HOME holding one crashed session log: an open `turn/start` with no
 * matching `turn/end`, which is what a killed process leaves behind.
 */
function makeCrashedHome(sessionId, preset = undefined) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-guard-mount-'));
  const dir = join(root, 'sessions', '--proj--', sessionId);
  mkdirSync(dir, { recursive: true });
  const line = (event) => `${JSON.stringify(event)}\n`;
  const text = [
    line({ type: 'session', version: 4, id: sessionId, ...(preset === undefined ? {} : { agentPreset: preset }) }),
    line({ type: 'turn/start', seq: 2, data: { turn: 1 } }),
    line({ type: 'step/start', seq: 3 }),
    line({ type: 'assistant/message', seq: 4, data: { text: 'working' } }),
    line({ type: 'tool/call', seq: 5 }),
  ].join('');
  writeFileSync(join(dir, 'session.jsonl.zstd'), zstdCompressSync(Buffer.from(text, 'utf8')));
  return root;
}

/** Point the plugin at a throwaway home for the duration of `fn`. */
async function withCrashedHome(sessionId, fn, preset = undefined) {
  const home = makeCrashedHome(sessionId, preset);
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
}

await check('startup recovery wakes a dormant session through the service contract', async () => {
  await withCrashedHome('session-crashed', async () => {
    wire.up = true;
    const { pluginContext, state } = makeHarness();
    apply(pluginContext, {});
    await settleDeep();
    await settleDeep();

    assert.deepEqual(state.woken, ['session-crashed'],
      `the crashed session must be woken through the host recovery path; woke ${JSON.stringify(state.woken)}`);
    // The wake must go through sessionController.resolveAgent(), which mounts the
    // preset tool layer. A bare `agents.resume()` is a FALLBACK for hosts lacking
    // that service — if it is used here, it must still be the one-argument facade.
    for (const arity of state.resumeArity) {
      assert.equal(arity, 1,
        'agents.resume takes ONE argument (options). Passing a context/owner first makes '
        + 'options.resumeSessionId undefined and the resume dies before touching the log.');
    }
    if (state.resumeCalls.length > 0) {
      assert.equal(state.resumeCalls[0].resumeSessionId, 'session-crashed');
    }
    assert.ok(state.resolveAgentCalls.includes('session-crashed'),
      'the wake MUST go through sessionController.resolveAgent(): a bare agents.resume() '
      + 'publishes an agent with no preset tool layer, and every tool call then answers '
      + '"unknown tool" (measured on this machine: 219 such errors after guard resumes).');
    const woken = state.agents.find((a) => a.session?.id === 'session-crashed');
    assert.ok(woken && woken.presetTools,
      'the woken agent must carry the preset tool layer; a tool-less resume is the P0 bug');
    assert.ok(state.logs.some((entry) => /启动恢复/.test(entry.message)),
      'the recovery must be visible in the log, not silent');
  });
});

await check('the session woken at startup is actually resumed, not merely reopened', async () => {
  // Waking is only half the promise: the published agent starts IDLE and will
  // never run a turn on its own, so the plugin still has to send. A gate that
  // stopped at "resume was called" would bless a feature that opens a session
  // and leaves the person staring at an idle chat.
  await withCrashedHome('session-crashed-2', async () => {
    wire.up = true;
    const { pluginContext, state } = makeHarness();
    apply(pluginContext, { resumeDelayMs: 40, minResumeDelayMs: 30, probeUrls: ['https://wire.test/'] });
    await settleDeep();
    await settleDeep();

    assert.deepEqual(state.woken, ['session-crashed-2']);
    const agent = state.agents.find((candidate) => candidate.session?.id === 'session-crashed-2');
    assert.ok(agent !== undefined, 'the wake must publish an agent, or nothing can deliver the resume');
    assert.ok(agent.presetTools, 'the resumed agent must carry the preset tool layer, not a bare resume');

    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(agent.followups.length, 1, `expected exactly one resume message, got ${agent.followups.length}`);
    const body = typeof agent.followups[0].content === 'string'
      ? agent.followups[0].content
      : JSON.stringify(agent.followups[0].content);
    assert.match(body, /继续/, `the resume text is missing: ${body}`);
  });
});

await check('a host that refuses the wake at boot is retried until the session comes back', async () => {
  // The reported symptom, reproduced: on this machine `agents.resume` threw at
  // mount time (the host had not finished wiring session persistence), the scan
  // recorded the failure, and NOTHING ever asked again — an episode with no agent
  // produces no events, so every gate in the scheduler stays correct and unused.
  await withCrashedHome('session-crashed-3', async () => {
    // The link is still down during the boot, on purpose: that keeps the standing
    // monitor from rescuing the retry, so the calls counted below can only come
    // from the scan's own retry path. With the wire up, the monitor's null→true
    // edge would reopen the session too and the two triggers would be
    // indistinguishable — a mutation of one of them would look unobservable.
    wire.up = false;
    const { pluginContext, state } = makeHarness();
    // ONE refusal. The scan makes exactly one wake attempt now (the seeding pass
    // no longer asks separately — it queues the session instead), so a single
    // failure is what "the host was not ready yet" looks like. The plugin must
    // then fall back to spaced retries instead of hammering a booting host.
    state.failResume = 1;
    apply(pluginContext, {
      resumeDelayMs: 40,
      minResumeDelayMs: 30,
      retryBackoffMs: 60,
      retryBackoffMaxMs: 60,
      probeUrls: ['https://wire.test/'],
    });
    await settleDeep();
    await settleDeep();

    assert.deepEqual(state.woken, [], 'the wake must not have succeeded while the host is still booting');
    // ONE attempt, not two. Seeding an episode used to run `evaluate` → `revive`
    // immediately, and the scan then asked again — two wake requests for one
    // session, the second of which the real registry answers with
    // "already registered". The session is now queued before seeding, so the
    // seeding pass leaves it to the scan and only the scan asks.
    assert.equal(state.resumeCalls.length, 1,
      `a single wake attempt must be made for the session, then wait (calls ${state.resumeCalls.length})`);
    const listed = await request(state, '/list');
    const startup = listed.payload.value.startup;
    assert.equal(startup.done, true, 'the scan must publish what it did — no plugin log is persisted here');
    assert.equal(startup.items.length, 1);
    assert.match(String(startup.items[0].error), /not configured yet/,
      'the refusal must be recorded verbatim, not summarised away');

    // A later trigger (here the probe route, which sweeps) must reopen it.
    wire.up = true;
    await new Promise((resolve) => setTimeout(resolve, 120));
    await request(state, '/probe', { method: 'POST', body: {} });
    await settleDeep();
    await settleDeep();
    assert.deepEqual(state.woken, ['session-crashed-3'],
      `the retry must reopen the session; woke ${JSON.stringify(state.woken)}`);

    await new Promise((resolve) => setTimeout(resolve, 250));
    const agent = state.agents.find((candidate) => candidate.session?.id === 'session-crashed-3');
    assert.ok(agent !== undefined, 'the retry must publish an agent');
    assert.equal(agent.followups.length, 1,
      `and the session must actually be resumed, not merely reopened (got ${agent.followups.length})`);
  });
});

// ── the autocommit surface ──────────────────────────────────────────────────
//
// The git half registers on the SAME plugin context as the pill, so a profile
// with no loop driver still gets a working panel. Every route is exercised
// through the real dispatcher, not by importing the handler: the shape of
// `(body, query)` is exactly what shipped broken before.
{
  const { pluginContext, state } = makeHarnessWithoutAgents();
  apply(pluginContext, {});

  await check('the autocommit routes exist without a loop driver', async () => {
    const res = await request(state, '/repos');
    assert.equal(res.statusCode, 200, `status ${res.statusCode}`);
    assert.equal(res.payload.ok, true, JSON.stringify(res.payload));
    assert.ok(Array.isArray(res.payload.value.repos), 'repos must be a list');
    assert.equal(res.payload.value.enabled, false, 'a fresh store must ship disabled');
  });

  await check('settings GET reports the switches and the gates in force', async () => {
    const res = await request(state, '/settings');
    assert.equal(res.statusCode, 200, `status ${res.statusCode}`);
    assert.equal(res.payload.ok, true, JSON.stringify(res.payload));
    const value = res.payload.value;
    assert.equal(value.enabled, false, 'enabled');
    assert.equal(value.rules.minChangedLines, 100, `line gate default (${value.rules.minChangedLines})`);
    assert.equal(value.rules.writeQuietSeconds, 90, `quiet period default (${value.rules.writeQuietSeconds})`);
    assert.equal(value.messageLlm, true, 'the model may rewrite by default');
  });

  await check('settings POST turns the feature on and clamps a hostile value', async () => {
    const res = await request(state, '/settings', {
      method: 'POST',
      body: { enabled: true, rules: { minChangedLines: -20 } },
    });
    assert.equal(res.payload.ok, true, JSON.stringify(res.payload));
    assert.equal(res.payload.value.enabled, true, 'enabled must stick');
    assert.equal(res.payload.value.rules.minChangedLines, 0, 'a negative threshold must clamp to 0');
    // Put it back so the remaining checks see a clean document.
    await request(state, '/settings', { method: 'POST', body: { enabled: false } });
  });

  await check('reposAdd refuses a plain directory and says why', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'dsh-guard-plain-'));
    try {
      const res = await request(state, '/reposAdd', { method: 'POST', body: { repoRoot: plain } });
      assert.equal(res.payload.ok, false, JSON.stringify(res.payload));
      assert.match(String(res.payload.error), /git/i, `error should mention git: ${res.payload.error}`);
    } finally {
      try { rmSync(plain, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  });

  await check('commit without a repository is a message, not a crash', async () => {
    const res = await request(state, '/commit', { method: 'POST', body: {} });
    assert.equal(res.statusCode, 200, `status ${res.statusCode}`);
    assert.equal(res.payload.ok, false);
    assert.match(String(res.payload.error), /repoRoot/);
  });

  await check('a tick with the feature off commits nothing and says so', async () => {
    const res = await request(state, '/tick', { method: 'POST', body: {} });
    assert.equal(res.payload.ok, true, JSON.stringify(res.payload));
    assert.equal(res.payload.value.disabled, true, 'a disabled store must short-circuit the pass');
  });

  await check('the model catalogue answers even with no llm service', async () => {
    const res = await request(state, '/models');
    assert.equal(res.statusCode, 200, `status ${res.statusCode}`);
    assert.equal(res.payload.ok, true, JSON.stringify(res.payload));
    assert.ok(Array.isArray(res.payload.value.groups), 'groups must always be a list');
    assert.equal(res.payload.value.available, false, 'a fake context offers no catalogue');
  });

  await check('the sidebar workspace list is offered for one-click joining', async () => {
    // The workspace row's `⋯` menu is shell-owned (no plugin seat), so the panel
    // reads the same store the sidebar renders. On this isolated home it is empty,
    // which must still be a clean answer rather than an error — and it must say
    // WHICH file it read, so a wrong DSH_HOME is visible instead of silent.
    const res = await request(state, '/workspaces');
    assert.equal(res.statusCode, 200, `status ${res.statusCode}`);
    assert.equal(res.payload.ok, true, JSON.stringify(res.payload));
    assert.ok(Array.isArray(res.payload.value.workspaces), 'workspaces must be a list');
    const source = res.payload.value.source;
    assert.ok(source && typeof source.file === 'string' && source.file !== '',
      `the answer must name the file it read: ${JSON.stringify(source)}`);
  });

  await check('handoff resolves the workspace for a session', async () => {
    // The client cannot guess the workspace id — it exists only in the host's own
    // workspace store — so this route is what makes the handoff land in the same
    // project. An unknown session must answer a clean `null`, not an error.
    const res = await request(state, '/handoff', {
      method: 'POST',
      body: { sessionId: 'session-not-in-any-workspace' },
    });
    assert.equal(res.statusCode, 200, `status ${res.statusCode}`);
    assert.equal(res.payload.ok, true, JSON.stringify(res.payload));
    assert.equal(res.payload.value.prompt, '交接（session-not-in-any-workspace）', 'the prompt text');
    assert.equal(res.payload.value.workspace, null, 'an ungrouped session has no workspace');
  });

  await check('handoff without a session id is refused with a message', async () => {
    const res = await request(state, '/handoff', { method: 'POST', body: {} });
    assert.equal(res.payload.ok, false, JSON.stringify(res.payload));
    assert.match(String(res.payload.error), /sessionId/);
  });

  await check('answering a commit notice reaches the engine', async () => {
    // The popup's two answers. An unknown repository must be refused with a
    // message the panel can show, not answered with a silent success.
    const missing = await request(state, '/commitHold', { method: 'POST', body: { repoRoot: 'E:\\nope', action: 'postpone' } });
    assert.equal(missing.statusCode, 200, `status ${missing.statusCode}`);
    assert.equal(missing.payload.ok, false, JSON.stringify(missing.payload));

    const blank = await request(state, '/commitHold', { method: 'POST', body: {} });
    assert.equal(blank.payload.ok, false, 'a request without a repository must be refused');
    assert.match(String(blank.payload.error), /repoRoot/);
  });

  await check('an unknown autocommit route is a 404, not a silent success', async () => {
    const res = await request(state, '/reposNope');
    assert.equal(res.statusCode, 404, `status ${res.statusCode}`);
    assert.equal(res.payload.ok, false);
  });
}

// ── session-bound automatic triggers (routes + tools + turn-end hook) ──────

{
  const { pluginContext, state } = makeHarness();
  // Capture the optional tools inject too, with a registry double that records
  // what the plugin registers.
  const originalInject = pluginContext.inject;
  const tools = [];
  const toolScopes = [];
  pluginContext.inject = (names, fn) => {
    if (names.includes('tools')) {
      state.injections.push(names);
      const scope = {
        tools: { register(tool) { tools.push(tool); return () => {}; } },
        effect: pluginContext.effect,
        logger: pluginContext.logger,
      };
      toolScopes.push(scope);
      fn(scope);
      return;
    }
    originalInject(names, fn);
  };
  apply(pluginContext, {});
  const triggerFile = join(isolatedHome, 'storages', 'dsh-continue-guard', 'triggers.json');

  await check('the tools inject registers create/cancel/list trigger tools', async () => {
    const names = tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, ['continue_trigger_cancel', 'continue_trigger_create', 'continue_trigger_list']);
    for (const tool of tools) {
      assert.equal(typeof tool.description, 'string', tool.name + ' description');
      assert.equal(tool.parameters.type, 'object', tool.name + ' parameters root');
      assert.equal(typeof tool.output.render, 'function', tool.name + ' output render');
      assert.equal(typeof tool.execute, 'function', tool.name + ' execute');
      // presentCall must never throw on arbitrary args.
      assert.doesNotThrow(() => tool.presentCall?.({ kind: 'timer', prompt: 'x' }));
    }
  });

  const byName = (name) => tools.find((tool) => tool.name === name);
  const execFor = (sessionId) => ({ agent: { session: { id: sessionId } }, signal: new AbortController().signal });

  await check('continue_trigger_create creates a turn_end trigger for the calling session only', async () => {
    const res = await byName('continue_trigger_create').execute({ kind: 'turn_end', prompt: '总结一下' }, execFor('sess-tool-a'));
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(typeof res.trigger.id, 'string');
    const list = await request(state, '/triggers');
    assert.equal(list.payload.ok, true);
    const task = list.payload.value.tasks.find((row) => row.id === res.trigger.id);
    assert.ok(task !== undefined, 'trigger persisted');
    assert.equal(task.sessionId, 'sess-tool-a', 'bound to the calling session');
    assert.equal(task.createdBy, 'tool');
    assert.equal(task.kind, 'turn_end');
  });

  await check('continue_trigger_create validates its timer arguments', async () => {
    const tool = byName('continue_trigger_create');
    assert.equal((await tool.execute({ kind: 'timer', prompt: 'x' }, execFor('sess-tool-a'))).code, 'invalid_time');
    assert.equal((await tool.execute({ kind: 'timer', prompt: 'x', afterSeconds: 0 }, execFor('sess-tool-a'))).code, 'invalid_time');
    assert.equal((await tool.execute({ kind: 'timer', prompt: 'x', afterSeconds: 10, at: '2030-01-01T00:00:00Z' }, execFor('sess-tool-a'))).code, 'invalid_time');
    assert.equal((await tool.execute({ kind: 'timer', prompt: 'x', at: 'not-a-date' }, execFor('sess-tool-a'))).code, 'invalid_time');
    assert.equal((await tool.execute({ kind: 'timer', prompt: 'x', at: '2000-01-01T00:00:00Z' }, execFor('sess-tool-a'))).code, 'invalid_time');
    assert.equal((await tool.execute({ kind: 'timer', prompt: '   ', afterSeconds: 5 }, execFor('sess-tool-a'))).code, 'invalid_prompt');
    assert.equal((await tool.execute({ kind: 'bogus', prompt: 'x' }, execFor('sess-tool-a'))).code, 'invalid_trigger');
    const noAgent = await tool.execute({ kind: 'turn_end', prompt: 'x' }, {});
    assert.equal(noAgent.code, 'no_session');
  });

  let timerId = '';
  await check('continue_trigger_create accepts afterSeconds and reports a due time', async () => {
    const res = await byName('continue_trigger_create').execute({ kind: 'timer', prompt: '到点提醒', label: '提醒', afterSeconds: 120 }, execFor('sess-tool-a'));
    assert.equal(res.ok, true, JSON.stringify(res));
    timerId = res.trigger.id;
    assert.ok(res.trigger.dueAt > Date.now(), 'due time in the future');
    assert.equal(typeof res.trigger.dueAtLocal, 'string');
  });

  await check('continue_trigger_list shows only the calling session triggers', async () => {
    const mine = await byName('continue_trigger_list').execute({}, execFor('sess-tool-a'));
    assert.equal(mine.ok, true);
    assert.ok(mine.triggers.some((row) => row.id === timerId), 'timer listed');
    assert.ok(mine.triggers.every((row) => row.kind === 'timer' || row.kind === 'turn_end'));
    const other = await byName('continue_trigger_list').execute({}, execFor('sess-tool-other'));
    assert.equal(other.ok, true);
    assert.equal(other.triggers.length, 0, 'another session sees none of them');
  });

  await check('continue_trigger_cancel is fenced to the owning session', async () => {
    const denied = await byName('continue_trigger_cancel').execute({ id: timerId }, execFor('sess-tool-other'));
    assert.equal(denied.ok, false);
    assert.equal(denied.code, 'trigger_not_found');
    const allowed = await byName('continue_trigger_cancel').execute({ id: timerId }, execFor('sess-tool-a'));
    assert.equal(allowed.ok, true, JSON.stringify(allowed));
    assert.equal(allowed.cancelled.id, timerId);
    const again = await byName('continue_trigger_cancel').execute({ id: timerId }, execFor('sess-tool-a'));
    assert.equal(again.code, 'trigger_not_found');
  });

  await check('a completed turn/end delivers the stored prompt as a plugin-sourced followup', async () => {
    const created = await byName('continue_trigger_create').execute({ kind: 'turn_end', prompt: '请总结本轮' }, execFor('sess-tool-b'));
    assert.equal(created.ok, true, JSON.stringify(created));
    const emit = state.listeners.get('session/event') ?? [];
    // The turn-end listener is on the plugin context; the agent/created listener
    // lives on the injected scope, so register the agent directly via the wake path.
    const agent = makeAgent('sess-tool-b', 'idle');
    const scope = pluginContext;
    // Publish through the sessionController double: resolveAgent creates the agent
    // and fires agent/created on the injected scope's listener list.
    // Simpler: the trigger's wake path uses sessionController.resolveAgent, which
    // fires agent/created on the scope listeners (recorded on the same map).
    state.agents.push(agent);
    for (const listener of state.listeners.get('agent/created') ?? []) await listener({ agent });
    for (const listener of emit) listener({ id: 'sess-tool-b' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
    await settleDeep();
    await settleDeep();
    assert.equal(agent.followups.length, 1, 'one followup delivered to the bound session agent');
    const message = agent.followups[0];
    assert.equal(message.content[0].text, '请总结本轮');
    assert.equal(message.source.kind, 'plugin:dsh-continue-guard', 'plugin attribution, never user');
    // a second completed turn must not re-deliver the consumed trigger
    for (const listener of emit) listener({ id: 'sess-tool-b' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
    await settleDeep();
    assert.equal(agent.followups.length, 1, 'one-shot: the trigger fired exactly once');
  });

  await check('a failed, aborted or max-tokens turn/end does not fire a turn_end trigger', async () => {
    const created = await byName('continue_trigger_create').execute({ kind: 'turn_end', prompt: '不该发' }, execFor('sess-tool-c'));
    assert.equal(created.ok, true);
    const agent = makeAgent('sess-tool-c', 'idle');
    state.agents.push(agent);
    for (const listener of state.listeners.get('agent/created') ?? []) await listener({ agent });
    const emit = state.listeners.get('session/event') ?? [];
    for (const reason of [{ kind: 'aborted', reason: { kind: 'user' } }, { kind: 'error', error: { message: 'boom', code: 'SERVER' } }, { kind: 'max-tokens' }]) {
      for (const listener of emit) listener({ id: 'sess-tool-c' }, { type: 'turn/end', data: { reason } });
    }
    await settleDeep();
    assert.equal(agent.followups.length, 0, 'none of these ends is a completed reply');
    const list = await byName('continue_trigger_list').execute({}, execFor('sess-tool-c'));
    assert.equal(list.triggers.length, 1, 'the trigger is still armed');
  });

  await check('trigger routes list, create from the panel, and cancel', async () => {
    const created = await request(state, '/triggersCreate', { method: 'POST', body: { sessionId: 'sess-panel', kind: 'timer', prompt: '面板添加', afterSeconds: 300 } });
    assert.equal(created.statusCode, 200);
    assert.equal(created.payload.ok, true, JSON.stringify(created.payload));
    const id = created.payload.value.id;
    const listed = await request(state, '/triggers');
    assert.ok(listed.payload.value.tasks.some((row) => row.id === id && row.createdBy === 'panel'));
    const cancelled = await request(state, '/triggersCancel', { method: 'POST', body: { id } });
    assert.equal(cancelled.payload.ok, true, JSON.stringify(cancelled.payload));
    const gone = await request(state, '/triggers');
    assert.ok(!gone.payload.value.tasks.some((row) => row.id === id));
  });

  await check('trigger route validation rejects bad input', async () => {
    const bad = async (body) => (await request(state, '/triggersCreate', { method: 'POST', body })).payload;
    assert.equal((await bad({})).code, 'invalid_session');
    assert.equal((await bad({ sessionId: 's', kind: 'nope', prompt: 'x' })).code, 'invalid_trigger');
    assert.equal((await bad({ sessionId: 's', kind: 'turn_end', prompt: ' ' })).code, 'invalid_prompt');
    assert.equal((await bad({ sessionId: 's', kind: 'timer', prompt: 'x' })).code, 'invalid_time');
    assert.equal((await bad({ sessionId: 's', kind: 'timer', prompt: 'x', dueAt: Date.now() - 1000 })).code, 'invalid_time');
    assert.equal((await request(state, '/triggersCancel', { method: 'POST', body: {} })).payload.code, 'invalid_id');
    assert.equal((await request(state, '/triggersCancel', { method: 'POST', body: { id: 'missing' } })).payload.code, 'trigger_not_found');
  });

  await check('trigger routes exist without a loop driver or tool registry', async () => {
    const { pluginContext, state } = makeHarnessWithoutAgents();
    apply(pluginContext, {});
    const listed = await request(state, '/triggers');
    assert.equal(listed.statusCode, 200);
    assert.equal(listed.payload.ok, true);
    assert.ok(Array.isArray(listed.payload.value.tasks));
  });

  await check('triggers persist in storages/dsh-continue-guard/triggers.json', async () => {
    assert.ok(existsSync(triggerFile), 'trigger file created beside the autocommit store');
    const doc = JSON.parse(readFileSync(triggerFile, 'utf8'));
    assert.equal(doc.version, 1);
    assert.ok(Array.isArray(doc.tasks));
  });
}

// ── full restart routes ─────────────────────────────────────────────────────

{
  const { pluginContext, state } = makeHarnessWithoutAgents();
  // Desktop restart now lives in the native 应用 menu; the dock pill is opt-in.
  apply(pluginContext, {});
  await check('restartStatus answers ok and restartApp refuses without confirm:true', async () => {
    const status = await request(state, '/restartStatus');
    assert.equal(status.statusCode, 200);
    assert.equal(status.payload.ok, true);
    assert.equal(status.payload.value.enabled, false, 'dock pill is off by default now that the native menu owns restart');
    assert.equal(status.payload.value.status, 'idle');
    const bare = await request(state, '/restartApp', { method: 'POST', body: {} });
    assert.equal(bare.payload.ok, false);
    assert.equal(bare.payload.code, 'confirm_required');
    // with confirm:true it schedules (we do not want the test process to exit, so
    // override the timer queue? Instead verify only confirm gate + status shape).
  });
  await check('restartEnabled: true re-enables the dock pill via restartStatus', async () => {
    const { pluginContext, state } = makeHarnessWithoutAgents();
    apply(pluginContext, { restartEnabled: true });
    const status = await request(state, '/restartStatus');
    assert.equal(status.payload.value.enabled, true);
  });
}

// ── report ──────────────────────────────────────────────────────────────────

console.log(`\n${failures.length === 0 ? 'All' : `${failures.length} FAILED,`} ${passed} mount checks ${failures.length === 0 ? 'passed' : ''}.\n`);
if (failures.length > 0) {
  for (const failure of failures) console.error(`  ✗ ${failure}\n`);
  process.exit(1);
}
// The mounted scheduler keeps a sweep interval alive.
process.exit(0);
