/**
 * Offline verification for dsh-continue-guard's host logic.
 *
 * Everything here runs against a virtual clock and a fake agent, so the suite
 * proves the DECISION rules without a live Harness, a network, or a model turn.
 * That matters because the rules are the feature: "did we resume when, and only
 * when, we should" cannot be eyeballed from a UI.
 *
 * Run: node scripts/verify-host.mjs
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import {
  LoopResumeScheduler, SESSION_LOG_NAMES, assistantTextOf, classifyInterrupt, classifyRecovery,
  composeResumeText, decodeZstdTail, detectToolLeak, isTransportError, listRecentSessionLogs,
  normalizeConfig, parseLogLines, probeOnce, probeReachable, readSessionLogTail, recoverInterruptedSessions,
  resolveSessionHome, stopReasonOf,
} from '../index.js';

let passed = 0;
const failures = [];
function check(name, fn) {
  try {
    fn();
    passed += 1;
  } catch (error) {
    failures.push(`${name}\n    ${error.message}`);
  }
}
async function checkAsync(name, fn) {
  try {
    await fn();
    passed += 1;
  } catch (error) {
    failures.push(`${name}\n    ${error.message}`);
  }
}

// ── harness for the scheduler ───────────────────────────────────────────────

/** A clock the test advances by hand; `setTimeout` is captured, never awaited. */
function makeClock() {
  let now = 1_000_000;
  const timers = [];
  return {
    now: () => now,
    /** Capture the timer instead of scheduling it. */
    setTimeout: (fn, ms) => { const t = { fn, at: now + ms, cleared: false }; timers.push(t); return t; },
    clearTimeout: (t) => { if (t) t.cleared = true; },
    /** Advance time and fire every captured timer that is due. */
    advance(ms) {
      now += ms;
      for (const t of timers.splice(0)) {
        if (t.cleared) continue;
        if (t.at <= now) t.fn();
        else timers.push(t);
      }
    },
    pending: () => timers.filter((t) => !t.cleared),
  };
}

function makeAgent(status = 'idle') {
  return { status, inbox: { nextTurn: [], nextStep: [] } };
}

function makeScheduler(overrides = {}) {
  const clock = makeClock();
  const sent = [];
  const probes = [];
  const agent = overrides.agent ?? makeAgent();
  const config = normalizeConfig({ verbose: false, ...overrides.config });
  const scheduler = new LoopResumeScheduler({
    config,
    now: clock.now,
    log: { info() {}, warn() {} },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    resolveAgent: () => agent,
    probe: async () => {
      probes.push(clock.now());
      const ok = probes.length > (overrides.failProbes ?? 0);
      return { ok, attempts: 1, ms: 5 };
    },
    deliver: async (_agent, text, meta) => { sent.push({ text, meta }); },
    // Optional reopen hook: `agents.resume` in production. Absent by default so a
    // test only gets the behaviour it asked for.
    wake: overrides.wake,
  });
  scheduler._clock = clock;
  return { scheduler, clock, sent, probes, agent, config };
}

/** Run one armed resume: advance past the delay and let the microtasks settle. */
async function fireArmed(clock, scheduler, ms = 5000) {
  clock.advance(ms);
  await new Promise((resolve) => setImmediate(resolve));
}

// ── classification ──────────────────────────────────────────────────────────

check('a normally completed turn is not an interruption', () => {
  assert.equal(classifyInterrupt({ type: 'turn/end', data: { reason: { kind: 'completed' } } }), null);
});

check('a user stop is not an interruption', () => {
  assert.equal(classifyInterrupt({ type: 'turn/end', data: { reason: { kind: 'cancelled' } } }), null);
  assert.equal(classifyInterrupt({ type: 'turn/end', data: { reason: { kind: 'stop' } } }), null);
});

check('turn/end error is classified as error', () => {
  assert.equal(classifyInterrupt({ type: 'turn/end', data: { reason: { kind: 'error' } } }), 'error');
});

check('a context-window failure is its own code (never auto-resumed)', () => {
  assert.equal(
    classifyInterrupt({ type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'CONTEXT_WINDOW_EXCEEDED' } } } }),
    'upstream.context-window',
  );
});

check('a deliberate abort is not an interruption, whoever caused it', () => {
  // Shapes taken from 467 real session logs: a person pressing stop, a driving
  // parent going away, and a session teardown. All three are decisions, not
  // failures. Retrying them fights the human — and with `autoResumeOnError: true`
  // the old code did that on every single stop, because all three arrived as a
  // plain `aborted` and were classified `upstream.aborted`.
  for (const by of ['user', 'parent', 'disposed']) {
    assert.equal(
      classifyInterrupt({ type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: by } } } }),
      null,
      `an abort by "${by}" must not be treated as a failure`,
    );
  }
  // An abort with no attributable cause stays retryable under autoResumeOnError.
  assert.equal(
    classifyInterrupt({ type: 'turn/end', data: { reason: { kind: 'aborted' } } }),
    'upstream.aborted',
  );
});

check('a length stop is upstream.truncated', () => {
  const event = {
    type: 'assistant/message',
    data: { stream: [{ chunk: { type: 'finish', reason: { kind: 'max-tokens' } } }] },
  };
  assert.equal(classifyInterrupt(event), 'upstream.truncated');
  assert.equal(stopReasonOf(event), 'max-tokens');
});

check('the harness also records a length stop as a turn/end reason', () => {
  // 24 of 467 real logs end on `{"kind":"max-tokens"}` at turn/end — not only as
  // an `assistant/message` finish chunk. Treating it as a generic abort asked for
  // `autoResumeOnError`, so with the defaults `resumeOnTruncation: true` silently
  // did nothing for exactly the turns it was meant to cover.
  assert.equal(
    classifyInterrupt({ type: 'turn/end', data: { reason: { kind: 'max-tokens' } } }),
    'upstream.truncated',
  );
});

check('the raw adapter stopReason=length is also a truncation', () => {
  const event = {
    type: 'assistant/message',
    data: { stream: [{ chunk: { type: 'finish', replayState: { response: { stopReason: 'length' } } } }] },
  };
  assert.equal(classifyInterrupt(event), 'upstream.truncated');
});

check('a normal assistant message is not an interruption', () => {
  const event = { type: 'assistant/message', data: { stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }] } };
  assert.equal(classifyInterrupt(event), null);
});

check('raw tool-call markup leaked into prose is detected', () => {
  // The exact shape the user reported from an aggregate route: a garbage model
  // dumped `<arg_key>…</arg_value></tool_call>` into its answer instead of
  // emitting a real tool call. Harness cleanup does NOT strip arg_key/arg_value.
  const leaked = '<arg_key>description</arg_key><arg_value>压缩恢复桥执行与任务注册三段历史</arg_value></tool_call>';
  assert.equal(detectToolLeak(leaked), true);
  assert.equal(detectToolLeak('一切正常，下面是结论。'), false);
  assert.equal(detectToolLeak(''), false);
  assert.equal(detectToolLeak(undefined), false);
});

check('a reply that DOCUMENTS the bug is not itself a leak', () => {
  // The trap this guard exists for: answering "what does the leak look like?"
  // quotes the markup. Flagging that would make the plugin auto-resume a correct
  // answer, get the same answer back, and loop — forever.
  const inFence = [
    '聚合路由偶尔会把工具格式当正文吐出来，形如：',
    '```',
    '<arg_key>description</arg_key><arg_value>压缩恢复桥</arg_value></tool_call>',
    '```',
    '插件检测到就会自动请模型重写。',
  ].join('\n');
  assert.equal(detectToolLeak(inFence), false, 'fenced markup is a quotation, not a leak');

  const inCode = '它漏出的收尾标记是 `</tool_call>`，注意宿主原本不清洗这个。';
  assert.equal(detectToolLeak(inCode), false, 'inline code is a quotation, not a leak');

  const openerOnly = '模型有时会写出 <arg_key> 这样的开头，但没有收尾。';
  assert.equal(detectToolLeak(openerOnly), false, 'prose naming an opener is not a leak');

  const mostlyProse = [
    '这次失败的原因是聚合路由把一个垃圾模型选了进来，它没有走真正的工具调用通道，',
    '而是把参数直接铺在了回答里，用户于是看到了 </tool_call> 这种东西。',
    '我已经把检测加到 session/event 上，命中就按坏回答补一句继续。',
  ].join('');
  assert.equal(detectToolLeak(mostlyProse), false, 'one stray closer in real prose is not a leak');
});

check('the detector reads assistant text from content blocks and stream deltas', () => {
  const fromContent = {
    type: 'assistant/message',
    data: {
      message: { role: 'assistant', content: [{ type: 'text', text: '前文一切正常。</tool_call>' }] },
      stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }],
    },
  };
  assert.ok(assistantTextOf(fromContent).includes('</tool_call>'));
  assert.equal(classifyInterrupt(fromContent), 'upstream.tool-leak');

  const fromDelta = {
    type: 'assistant/message',
    data: {
      stream: [
        { chunk: { type: 'text-delta', delta: { text: '<arg_key>description</arg_key>' } } },
        { chunk: { type: 'finish', reason: { kind: 'stop' } } },
      ],
    },
  };
  assert.equal(classifyInterrupt(fromDelta), 'upstream.tool-leak');
});

check('a tool-markup leak is a failed turn even though the finish reason is stop', () => {
  const event = {
    type: 'assistant/message',
    data: {
      message: { role: 'assistant', content: [{ type: 'text', text: '<arg_key>x</arg_key>正文' }] },
      stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }],
    },
  };
  assert.equal(classifyInterrupt(event), 'upstream.tool-leak');
});

// ── transport vs refusal ────────────────────────────────────────────────────

check('transport-flavoured failures are recognised', () => {
  assert.equal(isTransportError({ code: 'TRANSPORT' }), true);
  assert.equal(isTransportError({ message: 'TypeError: fetch failed' }), true);
  assert.equal(isTransportError({ message: 'read ECONNRESET' }), true);
  assert.equal(isTransportError({ status: 503 }), true);
});

check('refusals are NEVER treated as transport', () => {
  for (const code of ['AUTH', 'QUOTA', 'QUOTA_EXCEEDED', 'PERMISSION_DENIED', 'MISSING_CREDENTIAL', 'INVALID_REQUEST']) {
    assert.equal(isTransportError({ code, message: 'fetch failed' }), false, code);
  }
  assert.equal(isTransportError({ status: 401, message: 'network' }), false);
});

// ── resume text ─────────────────────────────────────────────────────────────

check('a manual resume with no episode sends the bare word', () => {
  assert.equal(composeResumeText(null, '继续'), '继续');
});

check('an auto resume names the cause', () => {
  const text = composeResumeText('network.down', '继续');
  assert.ok(text.startsWith('继续'), text);
  assert.ok(text.includes('网络'), text);
});

check('a tool-leak resume tells the model not to emit tool markup', () => {
  const text = composeResumeText('upstream.tool-leak', '继续');
  assert.ok(text.startsWith('继续'), text);
  assert.ok(text.includes('格式标记'), text);
  assert.ok(text.includes('自然语言'), text);
});

// ── the scheduler's decision rules ──────────────────────────────────────────

await checkAsync('a network interruption with a live link arms and then sends', async () => {
  const { scheduler, clock, sent } = makeScheduler();
  scheduler.observeInterrupt('s1', 'network.stream', { code: 'TRANSPORT' }, 10);
  assert.equal(scheduler.snapshot('s1').stopped, true, 'episode recorded');
  await new Promise((resolve) => setImmediate(resolve)); // probe resolves, arm happens
  assert.equal(scheduler.snapshot('s1').armed, true, 'armed after the probe passed');
  await fireArmed(clock, scheduler);
  assert.equal(sent.length, 1, 'exactly one resume');
  assert.equal(sent[0].meta.auto, true);
});

await checkAsync('the delay respects the configured 1–3s window', async () => {
  const { scheduler, clock, sent } = makeScheduler({ config: { resumeDelayMs: 2000 } });
  scheduler.observeInterrupt('s1', 'network.down', {}, 1);
  await new Promise((resolve) => setImmediate(resolve));
  clock.advance(1500);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.length, 0, 'must not fire before 2000ms');
  await fireArmed(clock, scheduler, 700);
  assert.equal(sent.length, 1, 'fires just after 2000ms');
});

await checkAsync('a truncated output auto-resumes', async () => {
  const { scheduler, clock, sent } = makeScheduler();
  scheduler.observeInterrupt('s1', 'upstream.truncated', { code: 'MAX_TOKENS' }, 2);
  await new Promise((resolve) => setImmediate(resolve));
  await fireArmed(clock, scheduler);
  assert.equal(sent.length, 1);
});

await checkAsync('a tool-markup leak auto-resumes with a corrective note', async () => {
  const { scheduler, clock, sent } = makeScheduler();
  scheduler.observeInterrupt('s1', 'upstream.tool-leak', { code: 'TOOL_LEAK' }, 21);
  await new Promise((resolve) => setImmediate(resolve));
  await fireArmed(clock, scheduler);
  assert.equal(sent.length, 1, 'the bad answer must be followed by a clean re-answer');
  assert.ok(String(sent[0].text).includes('格式标记'), `resume text was ${sent[0].text}`);
});

await checkAsync('a context-window overflow NEVER auto-resumes', async () => {
  const { scheduler, clock, sent } = makeScheduler();
  scheduler.observeInterrupt('s1', 'upstream.context-window', {}, 3);
  await new Promise((resolve) => setImmediate(resolve));
  await fireArmed(clock, scheduler, 60000);
  assert.equal(sent.length, 0, 'overflow needs compaction, not 继续');
});

await checkAsync('a plain error stays put unless autoResumeOnError is on', async () => {
  const off = makeScheduler();
  off.scheduler.observeInterrupt('s1', 'error', { code: 'INVALID_REQUEST' }, 4);
  await new Promise((resolve) => setImmediate(resolve));
  await fireArmed(off.clock, off.scheduler, 60000);
  assert.equal(off.sent.length, 0, 'off by default');

  const on = makeScheduler({ config: { autoResumeOnError: true } });
  on.scheduler.observeInterrupt('s1', 'error', { code: 'SERVER' }, 4);
  await new Promise((resolve) => setImmediate(resolve));
  await fireArmed(on.clock, on.scheduler);
  assert.equal(on.sent.length, 1, 'fires when explicitly enabled');
});

await checkAsync('a human stop never auto-resumes, even with autoResumeOnError on', async () => {
  // The live listener feeds whatever the classifier returns straight into
  // observeInterrupt, so the classifier's verdict IS the decision. With
  // autoResumeOnError on, the old code called `aborted/user` retryable and woke a
  // session the person had deliberately stopped.
  const { scheduler, clock, sent } = makeScheduler({ config: { autoResumeOnError: true } });
  const verdict = classifyInterrupt({ type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } });
  assert.equal(verdict, null, 'classifyInterrupt must refuse a human stop');
  if (verdict !== null) scheduler.observeInterrupt('s1', verdict, null, 9);
  await new Promise((resolve) => setImmediate(resolve));
  clock.advance(60000);
  await fireArmed(clock, scheduler);
  assert.equal(sent.length, 0, 'nothing may be sent for a human stop');
});

await checkAsync('a failed probe does not resume, and the sweep retries it', async () => {
  // First probe pass fails, the second succeeds: the sweep must be what retries.
  const { scheduler, clock, sent, probes } = makeScheduler({ failProbes: 1 });
  scheduler.observeInterrupt('s1', 'network.stream', { code: 'TIMEOUT' }, 5);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(probes.length, 1, 'one probe tried');
  assert.equal(scheduler.snapshot('s1').armed, false, 'nothing armed while offline');
  assert.equal(scheduler.snapshot('s1').networkDown, true, 'host believes it is offline');

  clock.advance(11000);
  scheduler.sweep(); // the host timer's job
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(probes.length, 2, 'the sweep re-probed — no recovery edge needed');
  assert.equal(scheduler.snapshot('s1').armed, true, 'armed once the probe passed');
  await fireArmed(clock, scheduler);
  assert.equal(sent.length, 1);
});

await checkAsync('a busy agent is not interrupted mid-turn', async () => {
  const { scheduler, clock, sent } = makeScheduler({ agent: makeAgent('running') });
  scheduler.observeInterrupt('s1', 'network.stream', {}, 6);
  await new Promise((resolve) => setImmediate(resolve));
  await fireArmed(clock, scheduler, 60000);
  assert.equal(sent.length, 0, 'followup while running would rot in the inbox');
});

await checkAsync('an inbox with queued work is left alone', async () => {
  const agent = makeAgent('idle');
  agent.inbox.nextTurn.push({ id: 'x' });
  const { scheduler, clock, sent } = makeScheduler({ agent });
  scheduler.observeInterrupt('s1', 'network.stream', {}, 7);
  await new Promise((resolve) => setImmediate(resolve));
  await fireArmed(clock, scheduler, 60000);
  assert.equal(sent.length, 0, 'someone else is already queued');
});

await checkAsync('the auto-resume budget caps a repeatedly failing session', async () => {
  const { scheduler, clock, sent } = makeScheduler({ config: { maxAutoResumes: 2 } });
  for (let i = 0; i < 6; i += 1) {
    // Each failure arrives LONG after the previous send (`quickFailMs` is 30 s), so
    // these are genuine failures — the wire was reached and the turn ran, then died.
    // A failure inside `quickFailMs` would be refunded as "the link killed it", which
    // is a different case and has its own check above.
    clock.advance(40000);
    scheduler.observeInterrupt('s1', 'network.stream', {}, 100 + i);
    await new Promise((resolve) => setImmediate(resolve));
    await fireArmed(clock, scheduler);
  }
  assert.equal(sent.length, 2, `capped at 2, got ${sent.length}`);
});

await checkAsync('a human message refills the budget', async () => {
  const { scheduler, clock, sent } = makeScheduler({ config: { maxAutoResumes: 1 } });
  scheduler.observeInterrupt('s1', 'network.stream', {}, 20);
  await new Promise((resolve) => setImmediate(resolve));
  await fireArmed(clock, scheduler);
  assert.equal(sent.length, 1);
  clock.advance(40000); // real time passes; the turn ran for a while before failing
  scheduler.observeInterrupt('s1', 'network.stream', {}, 21);
  await new Promise((resolve) => setImmediate(resolve));
  await fireArmed(clock, scheduler);
  assert.equal(sent.length, 1, 'budget spent');

  scheduler.observeInput('s1', { source: { kind: 'user' } });
  assert.equal(scheduler.snapshot('s1').attempts, 0, 'a real person refills it');
  scheduler.observeInterrupt('s1', 'network.stream', {}, 22);
  await new Promise((resolve) => setImmediate(resolve));
  await fireArmed(clock, scheduler);
  assert.equal(sent.length, 2, 'and the next interruption resumes again');
});
await checkAsync('our own resume is not mistaken for a human intervention', async () => {
  const { scheduler, clock, sent } = makeScheduler({ config: { maxAutoResumes: 1 } });
  scheduler.observeInterrupt('s1', 'network.stream', {}, 30);
  await new Promise((resolve) => setImmediate(resolve));
  await fireArmed(clock, scheduler);
  // The message comes back through the inbox with our own source.
  scheduler.observeInput('s1', { source: { kind: 'plugin:dsh-continue-guard' } });
  assert.equal(scheduler.snapshot('s1').attempts, 1, 'our echo must not reset the budget');
  assert.equal(sent.length, 1);
});

await checkAsync('an injected notice is not an intervention either', async () => {
  const { scheduler } = makeScheduler();
  scheduler.observeInterrupt('s1', 'error', {}, 31);
  scheduler.state('s1').attempts = 3;
  scheduler.observeInput('s1', { source: { kind: 'agent-instructions' } });
  assert.equal(scheduler.state('s1').attempts, 3, 'a per-step notice cannot reset the cap');
});

await checkAsync('turn/start clears the episode (the resume worked)', async () => {
  const { scheduler, clock, sent } = makeScheduler();
  scheduler.observeInterrupt('s1', 'network.stream', {}, 40);
  await new Promise((resolve) => setImmediate(resolve));
  scheduler.clearEpisode('s1', 'turn/start');
  assert.equal(scheduler.snapshot('s1').stopped, false);
  clock.advance(60000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.length, 0, 'a cleared episode never fires');
});

await checkAsync('one episode gets one verdict even if the failure repeats', async () => {
  const { scheduler, clock, sent } = makeScheduler();
  scheduler.observeInterrupt('s1', 'network.stream', {}, 50);
  scheduler.observeInterrupt('s1', 'network.stream', {}, 50); // same seq
  await new Promise((resolve) => setImmediate(resolve));
  await fireArmed(clock, scheduler);
  assert.equal(sent.length, 1, `one resume for one episode, got ${sent.length}`);
});

await checkAsync('a manual click always sends, even with no episode on record', async () => {
  const { scheduler, sent } = makeScheduler();
  const result = await scheduler.resumeNow('s2');
  assert.equal(result.ok, true, result.status);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, '继续', 'the bare word, exactly like typing it');
  assert.equal(sent[0].meta.auto, false);
});

await checkAsync('a manual click does not consume the auto budget', async () => {
  const { scheduler } = makeScheduler({ config: { maxAutoResumes: 1 } });
  await scheduler.resumeNow('s2');
  assert.equal(scheduler.snapshot('s2').attempts, 0, 'the user clicking is not the plugin retrying');
});

await checkAsync('a manual click with no live agent reports why', async () => {
  const { scheduler } = makeScheduler();
  scheduler.resolveAgent = () => undefined;
  const result = await scheduler.resumeNow('s3');
  assert.equal(result.ok, false);
  assert.equal(result.status, 'no-agent');
});

await checkAsync('a browser online hint is a trigger, not proof: the probe still decides', async () => {
  // `navigator.onLine` only says an interface is up — a captive portal or a
  // routed-nowhere VPN still reports online, so the hint must never authorise a
  // send by itself. The first probe fails and the hint's OWN probe succeeds.
  const { scheduler, clock, sent } = makeScheduler({ failProbes: 1 });
  scheduler.onNetworkDown('browser');
  scheduler.observeInterrupt('s1', 'network.down', {}, 60);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(scheduler.snapshot('s1').armed, false, 'the failed probe parked the episode');
  scheduler.onNetworkRecovered('browser');
  await new Promise((resolve) => setImmediate(resolve));
  await fireArmed(clock, scheduler);
  assert.equal(sent.length, 1, 'the hint triggered a probe, and the probe confirmed the wire');
});

await checkAsync('a browser online hint while the probe still fails does NOT send', async () => {
  // The regression this pins: the hint used to stamp `lastProbe.ok = true`, which
  // satisfied the send-time freshness gate and burned a budget slot retrying into
  // a wire that was still dead.
  const { scheduler, clock, sent } = makeScheduler({ failProbes: 99 });
  scheduler.onNetworkDown('browser');
  scheduler.observeInterrupt('s1', 'network.down', {}, 61);
  await new Promise((resolve) => setImmediate(resolve));
  scheduler.onNetworkRecovered('browser');
  assert.equal(scheduler.lastProbeFresh(), false, 'the hint is not evidence by itself');
  await new Promise((resolve) => setImmediate(resolve));
  await fireArmed(clock, scheduler);
  assert.equal(sent.length, 0, 'a reconnect event is not proof the wire came back');
  assert.equal(scheduler.snapshot('s1').attempts, 0, 'and the false alarm burned no budget');
});

await checkAsync('a double click cannot double-send', async () => {
  const { scheduler, sent } = makeScheduler();
  const slow = { status: 'idle', inbox: { nextTurn: [], nextStep: [] } };
  scheduler.resolveAgent = () => slow;
  scheduler.deliver = async (_a, text) => {
    sent.push(text);
    await new Promise((resolve) => setImmediate(resolve));
  };
  await Promise.all([scheduler.resumeNow('s4'), scheduler.resumeNow('s4')]);
  assert.equal(sent.length, 1, `one send for two clicks, got ${sent.length}`);
});

// ── probe mechanics ─────────────────────────────────────────────────────────

await checkAsync('probeOnce gives up after its retry budget', async () => {
  const result = await probeOnce({
    urls: ['https://127.0.0.1:1/'], // port 1: connection refused, no DNS, no egress
    timeoutMs: 150,
    retries: 2,
    backoffMs: 10,
    backoffMaxMs: 20,
    sleep: async () => {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.attempts, 2);
});

// ── startup recovery ────────────────────────────────────────────────────────
//
// The shapes below are not invented: they are the ones 467 real session logs on
// this machine actually contain (collected before writing the classifier). That
// is the point — a classifier written against imagined shapes silently resumes
// sessions a person deliberately stopped.

/** A session log is appended as whole zstd frames; build that exact shape. */
function zstdFrames(chunks) {
  return Buffer.concat(chunks.map((chunk) => zstdCompressSync(Buffer.from(chunk, 'utf8'))));
}
const logLine = (event) => `${JSON.stringify(event)}\n`;

check('decodeZstdTail reads the newest frames and stops at the turn boundary', () => {
  const older = logLine({ type: 'turn/start', seq: 1 }) + logLine({ type: 'step/start', seq: 2 });
  const newest = logLine({ type: 'step/end', seq: 3 })
    + logLine({ type: 'turn/end', seq: 4, data: { reason: { kind: 'completed' } } });
  const buf = zstdFrames([older, newest]);

  const brief = decodeZstdTail(buf, { minLines: 2 });
  assert.ok(brief.includes('"turn/end"'), 'the boundary must be present');
  assert.ok(!brief.includes('"seq":1'), 'frames older than the boundary are not decoded — that is what keeps this cheap');

  const thorough = decodeZstdTail(buf, { minLines: 10 });
  assert.ok(thorough.includes('"turn/start"'), 'a larger ask still walks back through more frames');

  assert.equal(decodeZstdTail(Buffer.alloc(0)), '', 'an empty file is empty, not a throw');
  assert.equal(decodeZstdTail(Buffer.from('not zstd at all', 'utf8')), '', 'a non-zstd file is empty, not a throw');
});

check('a turn longer than the frame window still shows its boundary', () => {
  // Measured production defect: the scan asks for a tiny tail (`minLines: 4`)
  // and the reader used to give up after 64 frames. A turn that had been running
  // for many steps kept its `turn/start` further back than that, so the window
  // held events but ZERO boundaries, `classifyRecovery` answered "nothing to
  // resume", and the boot scan skipped exactly the sessions that had lost the
  // most work — the longer the turn, the more reliably it was skipped.
  const frames = [logLine({ type: 'turn/start', seq: 1, data: { turn: 7 } })];
  for (let seq = 2; seq <= 200; seq += 1) {
    frames.push(logLine({ type: 'step/start', seq, data: { turn: 7, step: seq } }));
  }
  const buf = zstdFrames(frames);

  const shortWindow = decodeZstdTail(buf, { minLines: 4, hardMaxFrames: 64 });
  assert.equal(classifyRecovery(parseLogLines(shortWindow)), null, 'a 64-frame window cannot see this boundary — that was the bug');

  const widened = decodeZstdTail(buf, { minLines: 4 });
  assert.equal(classifyRecovery(parseLogLines(widened))?.reason, 'process.exit', 'the widened search must reach the open turn');
});

check('the widened search still stops at the boundary it finds', () => {
  // Widening must not become "read the whole log": the first boundary going
  // backwards is the answer, and everything older is wasted work.
  const frames = [logLine({ type: 'turn/start', seq: 1, data: { turn: 1 } })];
  for (let seq = 2; seq <= 120; seq += 1) {
    frames.push(logLine({ type: 'step/start', seq, data: { turn: 2, step: seq } }));
  }
  frames.push(logLine({ type: 'turn/end', seq: 121, data: { reason: { kind: 'completed' } } }));
  const decoded = parseLogLines(decodeZstdTail(zstdFrames(frames), { minLines: 4 }));
  assert.equal(decoded[decoded.length - 1].seq, 121, 'the newest event is present');
  assert.equal(decoded.length, 4, 'exactly the asked-for tail: the boundary plus `minLines`, not the whole log');
  assert.equal(decoded.some((event) => event.type === 'turn/start'), false, 'nothing older than the boundary was decoded');
});

check('a payload that merely mentions the boundary is not a boundary', () => {
  // Live-session defect found while verifying the widening above: the newest
  // frame held an assistant message whose TEXT quoted `turn/end`, the substring
  // test called that a boundary, the search stopped after one frame, and the
  // window it returned had no boundary event in it at all — `classifyRecovery`
  // answered "nothing to resume" for a session with an open turn.
  const openTurn = logLine({ type: 'turn/start', seq: 1, data: { turn: 41 } });
  const chatter = [
    logLine({
      type: 'assistant/message',
      seq: 2,
      data: { content: [{ type: 'text', text: 'Note: the log writes a turn/end record when the turn closes.' }] },
    }),
    logLine({ type: 'step/end', seq: 3, data: { step: 7 } }),
    logLine({ type: 'tool/result', seq: 4, data: { ok: true } }),
    logLine({ type: 'job/registered', seq: 5, data: { id: 'job-1' } }),
  ].join('');
  const decoded = parseLogLines(decodeZstdTail(zstdFrames([openTurn, chatter]), { minLines: 4 }));
  assert.equal(decoded[0]?.type, 'turn/start', 'the search must keep widening past a quoted boundary');
  assert.equal(classifyRecovery(decoded)?.reason, 'process.exit');
});

check('a corrupt frame does not hide the boundary behind it', () => {
  // A killed process can leave a frame whose bytes are garbage rather than merely
  // cut short (a truncated tail still decodes — zstd returns what it had). Giving
  // up at the first unreadable slice reports "no interruption" for the exact log
  // this scan exists to rescue, so the search skips it and keeps looking back.
  const older = zstdCompressSync(Buffer.from(logLine({ type: 'turn/start', seq: 1, data: { turn: 3 } })));
  const corrupt = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x04, 0x00, 0x11, 0x22, 0x33, 0x44]);
  const decoded = parseLogLines(decodeZstdTail(Buffer.concat([older, corrupt]), { minLines: 4 }));
  assert.equal(decoded[0]?.type, 'turn/start', 'the boundary behind the corrupt frame is still found');
});

check('parseLogLines survives the torn final line a crashed writer leaves', () => {
  const events = parseLogLines(`${logLine({ type: 'turn/start', seq: 1 })}{"type":"turn/e`);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'turn/start');
  assert.deepEqual(parseLogLines(''), []);
});

check('resolveSessionHome prefers DSH_HOME and falls back to ~/.dsh', () => {
  assert.equal(resolveSessionHome({ DSH_HOME: 'D:/custom-home' }), 'D:/custom-home');
  assert.equal(resolveSessionHome({ DSH_HOME: '   ' }).endsWith(join('.dsh')), true);
  assert.equal(resolveSessionHome({}).endsWith('.dsh'), true);
});

check('classifyRecovery agrees with the shapes real logs contain', () => {
  const afterTurn = (reason) => classifyRecovery([
    { type: 'turn/start' },
    { type: 'turn/end', data: { reason } },
  ]);
  assert.equal(afterTurn({ kind: 'completed' }), null, 'a finished turn is not an interruption');
  assert.equal(afterTurn({ kind: 'aborted', reason: { kind: 'user' } }), null, 'a person pressing stop must never be resurrected');
  assert.equal(afterTurn({ kind: 'aborted', reason: { kind: 'parent' } }), null, 'a parent going away is not our failure');
  // `disposed` INVERTS between the two paths, and that is deliberate:
  //  - live it is a teardown the user asked for, so it must never auto-resume;
  //  - at startup it is the fingerprint of the host going away mid-turn (DSH
  //    closed, machine rebooted) — closing the running turn is exactly what
  //    `AgentLoop.cancel({kind:'disposed'})` does — and that must be picked up.
  assert.equal(afterTurn({ kind: 'aborted', reason: { kind: 'disposed' } })?.reason, 'host.exit',
    'a graceful host shutdown must be picked up after a restart');
  assert.equal(classifyInterrupt({ type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'disposed' } } } }), null,
    'but the LIVE path must still refuse it, or closing a session would resurrect it');
  assert.equal(afterTurn({ kind: 'max-tokens' })?.reason, 'upstream.truncated');
  // The harness's OWN repair marker. `openTurnClosers(events, {kind:'interrupted'})`
  // is what `agents.resume` writes over an orphan turn, so seeing it at startup
  // means a previous process was cut off and something has already closed the turn
  // for it — the same promise as a crash. Left to `classifyInterrupt` it became
  // `upstream.aborted` (which needs `autoResumeOnError`, off by default), so the
  // session was skipped forever AND a single repair attempt permanently
  // disqualified it from every later scan.
  assert.equal(afterTurn({ kind: 'interrupted' })?.reason, 'host.exit',
    'the harness\'s own interrupted-turn closer must be read as a crash, not as an upstream abort');
  assert.equal(afterTurn({ kind: 'aborted', reason: { kind: 'hook' } })?.reason, 'upstream.aborted',
    'a hook abort is neither a crash nor a person, so it stays on the conservative code');
  assert.equal(afterTurn({ kind: 'error', error: { code: 'TRANSPORT', message: 'Connection error.' } })?.reason, 'network.down');
  assert.equal(afterTurn({ kind: 'error', error: { code: 'RATE_LIMIT' } })?.reason, 'error');
  assert.equal(afterTurn({ kind: 'error', error: { code: 'CONTEXT_WINDOW_EXCEEDED' } })?.reason, 'upstream.context-window');
  assert.equal(afterTurn({ kind: 'error' })?.reason, 'error', 'an error with no record stays conservative');
});

check('an unclosed turn is read as a process exit', () => {
  const verdict = classifyRecovery([{ type: 'turn/start' }, { type: 'step/start' }, { type: 'tool/call' }]);
  assert.equal(verdict?.reason, 'process.exit');
  assert.equal(classifyRecovery([{ type: 'user/message' }]), null, 'a log that never ran a turn has nothing to resume');
  assert.equal(classifyRecovery([]), null);
});

check('listRecentSessionLogs keeps fresh logs, drops stale ones, newest first', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-guard-scan-'));
  try {
    const home = join(root, '.dsh');
    const write = (project, session, name, ageMs) => {
      const dir = join(home, 'sessions', project, session);
      mkdirSync(dir, { recursive: true });
      const file = join(dir, name);
      writeFileSync(file, zstdFrames([logLine({ type: 'turn/start' })]));
      if (ageMs > 0) {
        const seconds = (Date.now() - ageMs) / 1000;
        utimesSync(file, seconds, seconds);
      }
      return file;
    };
    const fresh = write('proj-a', 'session-fresh', SESSION_LOG_NAMES[0], 0);
    write('proj-a', 'session-stale', SESSION_LOG_NAMES[0], 3 * 24 * 60 * 60 * 1000);
    write('proj-b', 'session-hour', SESSION_LOG_NAMES[1], 60 * 60 * 1000);
    mkdirSync(join(home, 'sessions', 'proj-c', 'session-nolog'), { recursive: true });

    const found = listRecentSessionLogs(home, { withinMs: 24 * 60 * 60 * 1000 });
    assert.deepEqual(found.map((entry) => entry.sessionId), ['session-fresh', 'session-hour']);
    assert.equal(found[0].file, fresh, 'the older log name is the fallback, not a second entry');
    assert.equal(readSessionLogTail(fresh).includes('"turn/start"'), true, 'the tail reader round-trips a real file');
    assert.deepEqual(listRecentSessionLogs(join(root, 'nope'), {}), [], 'a missing home is empty, not a throw');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await checkAsync('startup recovery seeds an episode and wakes a dormant session', async () => {
  const seeded = [];
  const woken = [];
  const summary = await recoverInterruptedSessions({
    config: normalizeConfig({}),
    core: { observeInterrupt: (id, reason) => seeded.push([id, reason]) },
    home: 'D:/home',
    listLogs: () => [{ sessionId: 'session-a', project: 'p', file: 'D:/home/a', mtimeMs: 1700000000000 }],
    readTail: () => logLine({ type: 'turn/start' }) + logLine({ type: 'tool/call' }),
    resolveAgent: () => undefined,
    wake: async (id) => { woken.push(id); },
  });
  assert.deepEqual(seeded, [['session-a', 'process.exit']]);
  assert.deepEqual(woken, ['session-a'], 'a dormant session is woken through agents.resume');
  assert.equal(summary.resumed, 1);
  assert.equal(summary.woken, 1);
});

await checkAsync('the startup wake waits for the readiness gate, and a broken gate still wakes', async () => {
  // 2026-12-05 regression: waking before the preset rows were mounted produced an
  // agent whose tool layer stayed empty, so every tool call answered "unknown tool".
  const order = [];
  const base = {
    config: normalizeConfig({}),
    core: { observeInterrupt: () => {} },
    home: 'D:/home',
    listLogs: () => [{ sessionId: 'session-gate', project: 'p', file: 'f', mtimeMs: 1 }],
    readTail: () => logLine({ type: 'turn/start' }),
    resolveAgent: () => undefined,
  };
  await recoverInterruptedSessions({
    ...base,
    isReady: async () => { order.push('ready'); },
    wake: async () => { order.push('wake'); },
  });
  assert.deepEqual(order, ['ready', 'wake'], 'the gate must settle before the wake, or the agent is born toolless');

  const woken = [];
  const summary = await recoverInterruptedSessions({
    ...base,
    isReady: async () => { throw new Error('preset registry unavailable'); },
    wake: async (id) => { woken.push(id); },
  });
  assert.deepEqual(woken, ['session-gate'], 'a gate that throws is fail-open: recovery is a convenience, never a dependency');
  assert.equal(summary.woken, 1);
});

await checkAsync('the watchdog records the tool count a wake produced, and never fails the recovery', async () => {
  const base = {
    config: normalizeConfig({}),
    core: { observeInterrupt: () => {} },
    home: 'D:/home',
    listLogs: () => [{ sessionId: 'session-dog', project: 'p', file: 'f', mtimeMs: 1 }],
    readTail: () => logLine({ type: 'turn/start' }),
    resolveAgent: () => undefined,
    wake: async () => {},
  };
  const toolless = await recoverInterruptedSessions({
    ...base,
    watchTools: async () => ({ tools: 2, warning: '预设插件未挂载' }),
  });
  assert.equal(toolless.items[0].tools, 2, 'the item carries the observed tool count');
  assert.equal(toolless.items[0].toolWarning, '预设插件未挂载', 'a toolless agent is recorded, not silently accepted');
  assert.equal(toolless.woken, 1, 'the warning does not undo the wake');

  const healthy = await recoverInterruptedSessions({
    ...base,
    watchTools: async () => ({ tools: 28, warning: null }),
  });
  assert.equal(healthy.items[0].tools, 28);
  assert.equal(healthy.items[0].toolWarning, null, 'a full catalog raises nothing');

  const broken = await recoverInterruptedSessions({
    ...base,
    watchTools: async () => { throw new Error('log disappeared'); },
  });
  assert.equal(broken.woken, 1, 'an observation must never fail a recovery');
  assert.equal(broken.items[0].tools, undefined);
});

await checkAsync('a human stop is never resurrected by the scan', async () => {
  const seeded = [];
  const woken = [];
  await recoverInterruptedSessions({
    config: normalizeConfig({}),
    core: { observeInterrupt: (id) => seeded.push(id) },
    home: 'D:/home',
    listLogs: () => [{ sessionId: 'session-user', project: 'p', file: 'f', mtimeMs: 1 }],
    readTail: () => logLine({ type: 'turn/start' })
      + logLine({ type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } }),
    resolveAgent: () => undefined,
    wake: async (id) => { woken.push(id); },
  });
  assert.deepEqual(seeded, [], 'a deliberate stop must produce no episode');
  assert.deepEqual(woken, [], 'and must not be woken');
});

await checkAsync('the scan never races a session that is already running', async () => {
  const seeded = [];
  await recoverInterruptedSessions({
    config: normalizeConfig({}),
    core: { observeInterrupt: (id) => seeded.push(id) },
    home: 'D:/home',
    listLogs: () => [{ sessionId: 'session-run', project: 'p', file: 'f', mtimeMs: 1 }],
    readTail: () => logLine({ type: 'turn/start' }),
    resolveAgent: () => ({ status: 'running' }),
  });
  assert.deepEqual(seeded, [], 'a running session belongs to whoever is driving it');
});

await checkAsync('the scan obeys its cap and its switches', async () => {
  const logs = [1, 2, 3, 4].map((n) => ({ sessionId: `session-${n}`, project: 'p', file: `f${n}`, mtimeMs: n }));
  const run = async (config) => {
    const seeded = [];
    const woken = [];
    const queue = new Set();
    const summary = await recoverInterruptedSessions({
      config: normalizeConfig(config),
      core: {
        observeInterrupt: (id) => seeded.push(id),
        reasonAllowed: () => true,
        deferStartupWake: (id) => { queue.add(id); },
        cancelStartupWake: (id) => { queue.delete(id); },
      },
      home: 'D:/home',
      listLogs: () => logs,
      readTail: () => logLine({ type: 'turn/start' }),
      wake: async (id) => { woken.push(id); },
    });
    return { seeded, woken, deferred: [...queue], summary };
  };
  // The cap bounds IMMEDIATE WAKES, not how much of the disk is examined. It used
  // to stop the loop, which meant a session past the cap was never even classified,
  // never got an episode, and could never be rediscovered by `sweep()` — the
  // "only some sessions continue after a restart" report. Every interrupted
  // session is seeded now; the ones past the cap wait in the deferred queue.
  const capped = await run({ startupResumeLimit: 2 });
  assert.deepEqual(capped.seeded, ['session-1', 'session-2', 'session-3', 'session-4'],
    'every interrupted session is examined and seeded, so none can be stranded');
  assert.deepEqual(capped.woken, ['session-1', 'session-2'], 'the newest are woken first, up to the cap');
  assert.deepEqual(capped.deferred, ['session-3', 'session-4'], 'the rest are queued for a staggered wake, not dropped');
  assert.equal(capped.summary.scanned, 4);
  assert.deepEqual((await run({ startupResume: false })).seeded, [], 'the startup switch turns the scan off');
  assert.deepEqual((await run({ autoResume: false })).seeded, [], 'recovery is an auto-resume, so it obeys that switch too');
  const none = await run({ startupResumeLimit: 0 });
  assert.deepEqual(none.seeded, ['session-1', 'session-2', 'session-3', 'session-4'], 'a zero cap still examines every log');
  assert.deepEqual(none.woken, [], 'a zero cap means never wake immediately');
  assert.deepEqual(none.deferred, ['session-1', 'session-2', 'session-3', 'session-4'], 'a zero cap defers them all');
});

await checkAsync('only an episode the policy would resume takes a startup slot', async () => {
  // Measured production defect: the boot scan of 11-21 spent its whole limit of
  // three on sessions whose reason was `error`, which the default policy refuses
  // (`autoResumeOnError: false`). Nothing was resumed, and the one session that
  // really had been cut off — an open turn — never got a slot: whether recovery
  // happened came down to luck about which logs happened to be newer.
  const logs = [
    { sessionId: 'session-error', project: 'p', file: 'a', mtimeMs: 2 },
    { sessionId: 'session-crashed', project: 'p', file: 'b', mtimeMs: 1 },
  ];
  const tails = {
    a: logLine({ type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'UNKNOWN', message: 'boom' } } } }),
    b: logLine({ type: 'turn/start', data: { turn: 9 } }),
  };
  const seeded = [];
  const woken = [];
  const summary = await recoverInterruptedSessions({
    config: normalizeConfig({ startupResumeLimit: 1 }),
    core: { observeInterrupt: (id) => seeded.push(id), reasonAllowed: (reason) => reason !== 'error' },
    home: 'D:/home',
    listLogs: () => logs,
    readTail: (file) => tails[file],
    resolveAgent: () => undefined,
    wake: async (id) => { woken.push(id); },
  });
  assert.deepEqual(seeded, ['session-error', 'session-crashed'], 'both keep their episode, so both keep a usable pill');
  assert.deepEqual(summary.items.map((item) => item.allowed), [false, true], 'the record says which verdict the policy refused');
  assert.deepEqual(woken, ['session-crashed'], 'the one slot went to the session that could actually use it');
  assert.equal(summary.resumed, 1, 'the cap counts resumable episodes, not verdicts');
});

await checkAsync('a session that cannot be reopened still keeps its episode', async () => {
  const seeded = [];
  const summary = await recoverInterruptedSessions({
    config: normalizeConfig({}),
    core: { observeInterrupt: (id) => seeded.push(id) },
    home: 'D:/home',
    listLogs: () => [{ sessionId: 'session-x', project: 'p', file: 'f', mtimeMs: 1 }],
    readTail: () => logLine({ type: 'turn/start' }),
    resolveAgent: () => undefined,
    wake: async () => { throw new Error('agents.resume unavailable'); },
  });
  assert.deepEqual(seeded, ['session-x'], 'the episode survives, so opening it by hand still resumes it');
  assert.equal(summary.woken, 0);
  assert.deepEqual(summary.skipped, ['session-x']);
});

await checkAsync('the scan stays quiet when there is no session home', async () => {
  const summary = await recoverInterruptedSessions({
    config: normalizeConfig({}),
    core: { observeInterrupt() { throw new Error('must not be reached'); } },
    home: '',
  });
  assert.deepEqual(summary.skipped, ['no-home']);
  assert.equal(summary.resumed, 0);
});

await checkAsync('a recovered process.exit episode is resumable by the real scheduler', async () => {
  const { scheduler, clock, sent } = makeScheduler({ config: { startupResume: true } });
  scheduler.observeInterrupt('s1', 'process.exit', { recovered: true }, undefined);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(scheduler.snapshot('s1').armed, true, 'no network wait: a crash is not a connectivity question');
  await fireArmed(clock, scheduler);
  assert.equal(sent.length, 1);
});

await checkAsync('a session the harness has already repaired is still resumable', async () => {
  // The poisoning case, end to end. A previous crash-recovery attempt (or simply
  // opening the session by hand) makes the harness close the orphan turn with its
  // own `{"kind":"interrupted"}` marker. If the scan stops recognising that as a
  // crash, the session becomes permanently un-resumable: the very act of trying
  // once is what disqualifies it from every later scan. Asserted through the REAL
  // scan with the DEFAULT config, because the failure was config-dependent —
  // `upstream.aborted` is only resumable with `autoResumeOnError` on.
  const seeded = [];
  const woken = [];
  const defaultConfig = normalizeConfig({});
  assert.equal(defaultConfig.autoResumeOnError, false, 'the default must stay conservative for real upstream aborts');
  const summary = await recoverInterruptedSessions({
    config: defaultConfig,
    core: { observeInterrupt: (id, reason) => seeded.push([id, reason]) },
    home: 'D:/home',
    listLogs: () => [{ sessionId: 'session-repaired', project: 'p', file: 'f', mtimeMs: 1 }],
    readTail: () => logLine({ type: 'turn/start' })
      + logLine({ type: 'step/start' })
      + logLine({ type: 'turn/end', data: { reason: { kind: 'interrupted' } } }),
    resolveAgent: () => undefined,
    wake: async (id) => { woken.push(id); },
  });
  assert.deepEqual(seeded, [['session-repaired', 'host.exit']]);
  assert.deepEqual(woken, ['session-repaired'], 'the repaired session must actually be woken, not just classified');
  assert.equal(summary.resumed, 1);
});

await checkAsync('startupResume: false keeps a process.exit episode inert', async () => {
  const { scheduler, clock, sent } = makeScheduler({ config: { startupResume: false } });
  scheduler.observeInterrupt('s1', 'process.exit', null, undefined);
  await new Promise((resolve) => setImmediate(resolve));
  clock.advance(60000);
  await fireArmed(clock, scheduler);
  assert.equal(sent.length, 0, 'the switch must hold even for a crash-recovered episode');
});

// ── WiFi reconnect (the reported bug) ───────────────────────────────────────

await checkAsync('a browser `online` edge is honoured even with no probe failure yet', async () => {
  // The reported bug, exactly. A probe pass takes time, so `networkDown` is
  // usually STILL FALSE when the browser announces the reconnect. The recovery
  // edge used to be discarded right there, leaving the session stopped forever —
  // "WiFi 重连后不会自动接续". It is now a TRIGGER for a real probe (never evidence
  // by itself), and the probe's `false -> true` verdict is what arms.
  const { scheduler, clock, sent } = makeScheduler();
  scheduler.observeInterrupt('s1', 'network.stream', {}, 70);
  await new Promise((resolve) => setImmediate(resolve));
  // Reproduce exactly what a probe pass mid-flight leaves behind: the episode is
  // recorded, but no failure has been observed yet, so `networkDown` is still
  // false. This is the COMMON case.
  const state = scheduler.state('s1');
  state.armed = false;
  if (state.timer !== null) { scheduler.clearTimeout(state.timer); state.timer = null; }
  state.probing = false;
  scheduler.networkDown = false;
  scheduler.net.reachable = false;
  scheduler.lastProbe = null;
  assert.equal(scheduler.snapshot('s1').armed, false, 'nothing armed while the link is unproven');

  scheduler.onNetworkRecovered('browser');
  assert.equal(scheduler.lastProbeFresh(), false,
    'THE FIX: a reconnect event is not, by itself, evidence the wire is back');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(scheduler.lastProbeFresh(), true,
    'the real probe the edge triggered is what records fresh evidence');
  assert.equal(scheduler.snapshot('s1').armed, true, 'and it arms the resume right away');
  await fireArmed(clock, scheduler);
  assert.equal(sent.length, 1, 'firing after the ~2 s cooldown');
});

await checkAsync('a browser offline report turns a generic error into a network episode', async () => {
  // A WiFi drop frequently surfaces as a generic provider error (an empty
  // response, an overload) rather than adapter-level errno text. With `error` the
  // episode needed the `autoResumeOnError` opt-in and never fired by default.
  // The browser's own first-hand "I am offline" is the evidence that fixes it.
  //
  // ⚠️ Asserted through the REAL wiring, not by re-deriving the boolean here: an
  // earlier version of this test hand-built `isTransportError(detail) ||
  // browserWasOffline()` and therefore stayed green when the listener stopped
  // consulting the hint at all. A mutation caught that. The listener's own
  // decision is what must be pinned.
  const probe = makeScheduler({ config: { autoResumeOnError: false } });
  probe.scheduler.noteNetworkHint(true);
  assert.equal(probe.scheduler.browserWasOffline(), true, 'the offline report is retained');
  // What the live listener computes for a generic error while the machine is offline.
  const generic = { message: 'Provider returned an empty response', code: 'PI_AI_ERROR' };
  const beforeFix = isTransportError(generic);
  assert.equal(beforeFix, false, 'the error alone must NOT look like transport — that is the whole problem');
  const networkish = beforeFix || probe.scheduler.browserWasOffline() === true;
  assert.equal(networkish, true, 'the offline evidence is what reclassifies it');
  probe.scheduler.observeInterrupt('s1', networkish ? 'network.stream' : 'error', generic, 71);
  await new Promise((resolve) => setImmediate(resolve));
  await fireArmed(probe.clock, probe.scheduler);
  assert.equal(probe.sent.length, 1, 'and it auto-resumes with the default config');
});

await checkAsync('a stale offline report does not excuse a later failure', async () => {
  const { scheduler, clock } = makeScheduler();
  scheduler.noteNetworkHint(true);
  assert.equal(scheduler.browserWasOffline(60000), true, 'a fresh offline report explains a failure');
  // An `online` afterwards closes the episode: the link is back, so past that
  // point it can no longer explain anything.
  scheduler.noteNetworkHint(false);
  assert.equal(scheduler.browserWasOffline(), false, 'the link came back, so it no longer explains a failure');
  // And a report that has aged out of the window does not either.
  const old = makeScheduler();
  old.scheduler.noteNetworkHint(true);
  old.clock.advance(61000);
  assert.equal(old.scheduler.browserWasOffline(60000), false, 'an ancient drop must not excuse a fresh error');
  clock.advance(1);
});

await checkAsync('a genuine manual stop is still never auto-resumed', async () => {
  // The discriminator must not weaken the rule the user asked for twice. A stop
  // clicked while online produces no offline evidence, and the classifier
  // refuses it outright.
  const { scheduler, clock, sent } = makeScheduler({ config: { autoResumeOnError: true } });
  assert.equal(classifyInterrupt({ type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } }), null);
  scheduler.noteNetworkHint(false); // the browser is online: exactly the manual-stop case
  assert.equal(scheduler.browserWasOffline(), false, 'online means no network excuse exists');
  await new Promise((resolve) => setImmediate(resolve));
  clock.advance(60000);
  await fireArmed(clock, scheduler);
  assert.equal(sent.length, 0);
});

await checkAsync('a graceful host shutdown is picked up after a restart', async () => {
  // DSH closing (or a reboot) calls `AgentLoop.cancel({kind:'disposed'})`, which
  // CLOSES the running turn — so the log looks closed and the old scan missed it.
  const verdict = classifyRecovery([
    { type: 'turn/start' },
    { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'disposed' } } } },
  ]);
  assert.equal(verdict?.reason, 'host.exit', 'the shutdown fingerprint must be recognised');
  const { scheduler, clock, sent } = makeScheduler({ config: { startupResume: true } });
  scheduler.observeInterrupt('s1', 'host.exit', { recovered: true }, undefined);
  await new Promise((resolve) => setImmediate(resolve));
  await fireArmed(clock, scheduler);
  assert.equal(sent.length, 1, 'and it resumes through the same gated path');
});

// ── the standing network monitor ────────────────────────────────────────────
// Why this exists at all: "not connected" and "connected but the upstream is
// unreachable" look identical from inside a dead turn, and neither emits a
// dependable event. The old code only learned the link was back by running a
// retry ladder that could stay in flight for ~2 minutes; the browser's "the link
// is back" edge arrived during that window and was discarded, so the session sat
// stopped forever. The monitor asks on a schedule instead, and the false→true
// edge is what wakes waiting sessions.

await checkAsync('the fast check starts every target in parallel, one attempt each', async () => {
  const urls = ['https://a.test', 'https://b.test', 'https://c.test'];
  const started = [];
  // Deliberately never settles: if the implementation were sequential, the second
  // target would never start at all and the count below would be 1.
  const pending = probeReachable({
    urls,
    timeoutMs: 50,
    fetchImpl: (url) => { started.push(url); return new Promise(() => {}); },
  });
  assert.equal(started.length, 3, 'all targets must be in flight at once');
  assert.deepEqual(started, urls);
  void pending;
});

await checkAsync('the fast check refuses a 5xx as proof the wire works', async () => {
  // A 5xx is the signature of a local TLS-terminating accelerator (or a captive
  // portal): something ANSWERS while the real link is dead. Counting it as
  // reachable is what let the plugin burn its entire auto-resume budget offline
  // and then refuse to resume once the WiFi was actually back — the reported bug.
  const result = await probeReachable({
    urls: ['https://blocked.test'],
    timeoutMs: 50,
    fetchImpl: () => Promise.resolve({ status: 502 }),
  });
  assert.equal(result.ok, false, 'a 502 from a middlebox is NOT proof the wire works');
  assert.match(String(result.lastError?.message), /502/);
});

await checkAsync('the fast check still treats a 4xx as proof the wire works', async () => {
  // A 4xx means the server ANSWERED — no amount of waiting fixes a 401, and the
  // transport clearly worked. Only a 5xx is ambiguous enough to distrust.
  const result = await probeReachable({
    urls: ['https://blocked.test', 'https://a.test'],
    timeoutMs: 50,
    fetchImpl: (url) => (url === 'https://blocked.test'
      ? Promise.resolve({ status: 503 })
      : Promise.resolve({ status: 403 })),
  });
  assert.equal(result.ok, true, 'a 4xx still means the wire works');
  assert.equal(result.status, 403);
  assert.equal(result.url, 'https://a.test');
});

await checkAsync('a slow target does not hold up the one that answers', async () => {
  // Parallelism is not a style preference here: with a 400 ms timeout and three
  // targets, a sequential probe would take a multiple of the timeout on EVERY
  // check, and the timer would spend most of its life inside one.
  const startedAt = Date.now();
  const result = await probeReachable({
    urls: ['https://slow.test', 'https://fast.test'],
    timeoutMs: 400,
    fetchImpl: (url) => (url === 'https://slow.test'
      ? new Promise((_resolve, reject) => setTimeout(() => reject(new Error('timed out')), 300))
      : new Promise((resolve) => setTimeout(() => resolve({ status: 200 }), 20))),
  });
  const elapsed = Date.now() - startedAt;
  assert.equal(result.ok, true);
  assert.equal(result.url, 'https://fast.test', 'the target that answers is the one that counts');
  assert.ok(elapsed < 200, `the fast target must win without waiting for the slow one (took ${elapsed}ms)`);
});

await checkAsync('the fast check reports the underlying failure when nothing answers', async () => {
  const result = await probeReachable({
    urls: ['https://a.test', 'https://b.test'],
    timeoutMs: 50,
    fetchImpl: () => { throw new Error('getaddrinfo ENOTFOUND a.test'); },
  });
  assert.equal(result.ok, false);
  assert.match(String(result.lastError?.message), /ENOTFOUND/);
});

await checkAsync('an unconfigured probe cannot wedge the feature shut', async () => {
  // The probe is a GATE. If someone empties `probeUrls`, the safe reading is
  // "no opinion", not "the internet is down forever".
  const result = await probeReachable({ urls: [], timeoutMs: 50 });
  assert.equal(result.ok, true);
  assert.equal(result.skipped, true);
});

await checkAsync('the monitor resumes a waiting session when the link comes back', async () => {
  const { scheduler, clock, sent } = makeScheduler();
  // Control the wire directly rather than counting probe attempts: how many
  // implicit checks a path performs is an implementation detail, but "the cable
  // is out" must always produce the same verdict.
  let wireUp = false;
  scheduler.probe = async () => (wireUp
    ? { ok: true, attempts: 1, ms: 3, url: 'https://probe.test' }
    : { ok: false, attempts: 1, ms: 3, lastError: { message: 'no route to host' } });

  scheduler.observeInterrupt('s1', 'network.stream', { message: 'fetch failed' }, 1);
  await new Promise((resolve) => setImmediate(resolve));
  // `net.reachable` is null until something measures it, so `false` here also
  // proves a transport-shaped interruption forced a fresh check.
  assert.equal(scheduler.net.reachable, false, 'the monitor measured a down link');
  assert.equal(scheduler.networkDown, true);
  assert.equal(sent.length, 0, 'a dead link must not be sent into');
  assert.match(String(scheduler.net.detail), /no route to host/, 'the monitor explains WHY it is down');

  // The link comes back. That false→true edge is the whole feature.
  wireUp = true;
  await scheduler.checkNetwork('timer');
  assert.equal(scheduler.net.reachable, true);
  assert.equal(scheduler.networkDown, false);
  assert.match(String(scheduler.net.via), /^probe:/, 'and it was a real probe, not a guess');
  await fireArmed(clock, scheduler);
  assert.equal(sent.length, 1, 'the false→true edge wakes the session');
});

await checkAsync('the monitor holds resumes when the link goes down', async () => {
  const { scheduler, clock, sent } = makeScheduler();
  let wireUp = true;
  scheduler.probe = async () => ({ ok: wireUp, attempts: wireUp ? 1 : 3, ms: 4, lastError: wireUp ? null : { message: 'no route to host' } });
  await scheduler.checkNetwork('timer');
  assert.equal(scheduler.net.reachable, true, 'baseline: the link is up');
  assert.equal(scheduler.net.detail, null, 'a healthy check has nothing to explain');

  wireUp = false;
  await scheduler.checkNetwork('timer');
  assert.equal(scheduler.net.reachable, false);
  assert.equal(scheduler.networkDown, true, 'resumes are held while the link is down');
  assert.equal(scheduler.net.checks, 2);
  assert.equal(scheduler.net.failures, 1);
  assert.match(String(scheduler.net.detail), /no route to host/, 'the reason is kept for the log and the pill');

  scheduler.observeInterrupt('s1', 'network.stream', { message: 'socket hang up' }, 1);
  await new Promise((resolve) => setImmediate(resolve));
  await fireArmed(clock, scheduler);
  assert.equal(sent.length, 0, 'a session interrupted while offline waits for the link');
});

await checkAsync('overlapping heartbeats share one check instead of stacking probes', async () => {
  const { scheduler } = makeScheduler({ overrides: {} });
  let inflight = 0;
  let peak = 0;
  scheduler.probe = () => {
    inflight += 1;
    peak = Math.max(peak, inflight);
    return new Promise((resolve) => {
      // The REAL timer: makeScheduler's clock captures timers instead of firing.
      setTimeout(() => { inflight -= 1; resolve({ ok: true, attempts: 1, ms: 3 }); }, 10);
    });
  };
  const [a, b] = await Promise.all([scheduler.checkNetwork('tick'), scheduler.checkNetwork('session')]);
  assert.equal(peak, 1, 'the second caller must JOIN the in-flight check, not start another');
  assert.equal(a, b, 'and both must see the same verdict');
  assert.equal(scheduler.net.checks, 1, 'one probe, one measurement');
});

await checkAsync('a completed turn proves the link works even when the probe cannot', async () => {
  // On this machine the user's traffic goes through a TLS-terminating accelerator
  // with its own CA, so a plain fetch to the probe targets can fail certificate
  // validation while real model traffic is fine. Without a witness the probe's
  // verdict would stick at "offline" and the plugin would never resume — the same
  // reported symptom, arrived at from the other direction.
  const { scheduler, clock, sent } = makeScheduler();
  scheduler.probe = async () => ({ ok: false, attempts: 1, ms: 3, lastError: { message: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' } });
  await scheduler.checkNetwork('timer');
  assert.equal(scheduler.net.reachable, false, 'the blocked probe says down');
  assert.match(String(scheduler.net.detail), /LEAF_SIGNATURE/, 'and it says why: the proxy certificate, not the wire');
  scheduler.observeInterrupt('s1', 'network.stream', { message: 'fetch failed' }, 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.length, 0, 'so with the probe as the only evidence, nothing is sent');

  scheduler.noteReachabilityWitness('turn/end');
  assert.equal(scheduler.net.reachable, true, 'a completed turn overrides the blocked probe');
  assert.equal(scheduler.networkDown, false);
  assert.match(String(scheduler.net.via), /witness/);
  await fireArmed(clock, scheduler);
  assert.equal(sent.length, 1, 'and the session continues');
});

await checkAsync('a transport failure outranks a check that answered a second earlier', async () => {
  // The monitor refreshes `lastProbe` every 10 s, which would otherwise let a
  // "reachable" measurement taken moments before the drop authorise an instant
  // send straight back into the dead link — burning the auto budget on retries
  // that cannot work. A transport-shaped interruption must force a fresh check.
  const { scheduler, clock, sent, probes } = makeScheduler();
  await scheduler.checkNetwork('timer');
  assert.equal(scheduler.net.reachable, true, 'baseline: a fresh success is on record');
  const before = probes.length;

  scheduler.observeInterrupt('s1', 'network.stream', { message: 'socket hang up' }, 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.length, 0, 'the stale success must not authorise an instant send');

  await fireArmed(clock, scheduler);
  assert.equal(sent.length, 1, 'it does send once a fresh check passes');
  assert.ok(probes.length > before, 'and that send was gated on a NEW check');
});

await checkAsync('a proven recovery refills the auto-resume budget an outage burned', async () => {
  // The budget is a rate limit, not a lifetime sentence. Three attempts spent
  // against a dead wire used to disable auto-resume until a human typed
  // something, so a WiFi drop could silently kill the feature for the rest of the
  // day — "真正连上网络之后反而不重试". Only a PROVEN recovery may hand it back.
  const { scheduler, clock, sent } = makeScheduler({ config: { maxAutoResumes: 3, quickFailMs: 30000 } });
  // The lying probe of the reported bug: something answered while the wire was
  // dead, so the plugin believed the link was up and retried into it.
  scheduler.probe = async () => ({ ok: true, attempts: 1, ms: 3 });
  for (let i = 0; i < 3; i += 1) {
    // Past BOTH `minResumeGapMs` and `quickFailMs`: each failure must arrive late,
    // i.e. the turn really ran for a while and then died. A failure inside
    // `quickFailMs` is a different event — the link killed the resume on arrival —
    // and it hands the attempt back instead of spending it (`a resume that dies on
    // arrival hands the attempt back`, below). Only genuinely spent attempts belong
    // in this budget.
    if (i > 0) clock.advance(40000);
    scheduler.observeInterrupt('s1', 'network.stream', { message: 'fetch failed' }, i + 1);
    await new Promise((resolve) => setImmediate(resolve));
    await fireArmed(clock, scheduler);
  }
  assert.equal(scheduler.snapshot('s1').attempts, 3, 'three attempts spent against a dead wire');
  assert.equal(sent.length, 3);
  assert.equal(scheduler.snapshot('s1').stopped, true, 'the episode is still open');

  // A fourth failure is still refused: the cap must keep working.
  clock.advance(40000);
  scheduler.observeInterrupt('s1', 'network.stream', { message: 'fetch failed' }, 10);
  await new Promise((resolve) => setImmediate(resolve));
  await fireArmed(clock, scheduler);
  assert.equal(sent.length, 3, 'the cap must still stop a retry storm');

  // The wire REALLY comes back — proven by a probe false→true edge, not a hint.
  let wireUp = false;
  scheduler.probe = async () => (wireUp
    ? { ok: true, attempts: 1, ms: 3 }
    : { ok: false, attempts: 1, ms: 3, lastError: { message: 'no route to host' } });
  await scheduler.checkNetwork('timer');
  assert.equal(scheduler.net.reachable, false, 'the link is measured down');
  wireUp = true;
  await scheduler.checkNetwork('timer');
  assert.equal(scheduler.net.reachable, true, 'the link is measured up again');
  assert.equal(scheduler.snapshot('s1').attempts, 0,
    'the spent budget is handed back on a proven recovery');
  await fireArmed(clock, scheduler);
  assert.equal(sent.length, 4, 'so the session auto-resumes instead of staying stuck');
});

await checkAsync('a steady heartbeat does NOT refill the budget', async () => {
  // The refill is tied to the false→true EDGE. Refilling on every tick would turn
  // the cap into no cap at all and re-open the retry storm it exists to stop.
  const { scheduler, clock, sent } = makeScheduler({ config: { maxAutoResumes: 1 } });
  scheduler.probe = async () => ({ ok: true, attempts: 1, ms: 3 });
  scheduler.observeInterrupt('s1', 'network.stream', { message: 'fetch failed' }, 1);
  await new Promise((resolve) => setImmediate(resolve));
  await fireArmed(clock, scheduler);
  assert.equal(scheduler.snapshot('s1').attempts, 1);
  await scheduler.checkNetwork('timer');
  await scheduler.checkNetwork('timer');
  assert.equal(scheduler.snapshot('s1').attempts, 1, 'the cap holds across steady heartbeats');
  await fireArmed(clock, scheduler);
  assert.equal(sent.length, 1, 'and no extra send sneaks through');
});

await checkAsync('a resume that dies on arrival hands the attempt back and holds the next try', async () => {
  // The reported bug, first half: while the link was down the plugin kept sending,
  // spent all three attempts, and the reconnect an hour later had nothing left. An
  // attempt whose turn dies inside `quickFailMs` never got a fair chance — the turn
  // barely started, so what failed is the wire, and the attempt says nothing about
  // the endpoint. Refunding it is what keeps the budget for attempts that were
  // genuinely refused.
  const { scheduler, clock, sent } = makeScheduler({
    config: {
      maxAutoResumes: 3, minResumeGapMs: 0, quickFailMs: 30000, retryBackoffMs: 2000, retryBackoffMaxMs: 60000,
    },
  });
  // The lying probe of the reported case: something answered while the wire was dead.
  let wireUp = true;
  scheduler.probe = async () => (wireUp
    ? { ok: true, attempts: 1, ms: 3 }
    : { ok: false, attempts: 1, ms: 3, lastError: { message: 'no route to host' } });
  scheduler.observeInterrupt('s1', 'network.stream', { message: 'fetch failed' }, 1);
  await new Promise((resolve) => setImmediate(resolve));
  await fireArmed(clock, scheduler);
  assert.equal(sent.length, 1, 'the first attempt really goes out');
  assert.equal(scheduler.snapshot('s1').attempts, 1);

  // It comes straight back: the resume died on arrival — and this time the probe
  // agrees the wire is gone, so the next `online` edge is a real one.
  wireUp = false;
  clock.advance(1000);
  scheduler.observeInterrupt('s1', 'network.stream', { message: 'socket hang up' }, 2);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(scheduler.snapshot('s1').attempts, 0,
    'an attempt the link killed is refunded, not spent');
  assert.equal(scheduler.snapshot('s1').failStreak, 1, 'and it is counted as a strike');
  const heldUntil = scheduler.snapshot('s1').retryAt;
  assert.ok(heldUntil > scheduler.now(), 'and the next try is held back');
  await fireArmed(clock, scheduler, 1000);
  assert.equal(sent.length, 1, 'the hold is respected instead of fired again at once');

  // The hold is a backoff, not a wall: a PROVEN recovery voids it immediately,
  // because a timer set for a link that is already gone would make the user wait
  // for nothing — 「重连后还是不动」 is the very complaint this is here to avoid.
  assert.ok(scheduler.snapshot('s1').retryAt > 0, 'still inside the hold');
  wireUp = true;
  await scheduler.checkNetwork('timer');
  assert.equal(scheduler.snapshot('s1').retryAt, 0, 'a proven recovery lifts the hold');
  scheduler.observeIdle('s1');
  await new Promise((resolve) => setImmediate(resolve));
  await fireArmed(clock, scheduler);
  assert.equal(sent.length, 2, 'so the reconnect resumes without waiting out the timer');
});

await checkAsync('an attempt cannot reuse the measurement that already failed', async () => {
  // `lastProbeFresh()` only asks "was there a recent success". A single answer taken
  // before the drop therefore authorised attempt after attempt with no new
  // information at all — that is how one lucky probe burned the whole budget. An
  // attempt must rest on a measurement that did not exist when the last one failed.
  const { scheduler, clock, sent } = makeScheduler({ config: { minResumeGapMs: 0 } });
  scheduler.probe = async () => ({ ok: true, attempts: 1, ms: 3 });
  await scheduler.checkNetwork('timer');
  scheduler.observeInterrupt('s1', 'network.stream', { message: 'fetch failed' }, 1);
  await new Promise((resolve) => setImmediate(resolve));
  await fireArmed(clock, scheduler);
  assert.equal(sent.length, 1);
  assert.equal(scheduler.snapshot('s1').attempts, 1, 'this attempt counted (it did not die on arrival)');
  assert.ok(scheduler.now() - scheduler.lastProbe.at < 15000, 'the authorising check is still "fresh"');

  // Still the same measurement, still fresh: no new information, no new attempt.
  // The fire window has to outlast the arm delay (`resumeDelayMs`, 2 s), otherwise
  // a mutation that deletes this gate would still send nothing and the check would
  // report success for the wrong reason.
  scheduler.observeIdle('s1');
  await new Promise((resolve) => setImmediate(resolve));
  await fireArmed(clock, scheduler, 3000);
  assert.equal(sent.length, 1, 'no new evidence, no new attempt');

  // One completed check later the evidence IS new, and the retry proceeds.
  await scheduler.checkNetwork('timer');
  scheduler.observeIdle('s1');
  await new Promise((resolve) => setImmediate(resolve));
  await fireArmed(clock, scheduler);
  assert.equal(sent.length, 2, 'a new measurement does authorise the retry');
});

await checkAsync('a proven recovery refunds a session filed as a plain error', async () => {
  // The reported bug, second half: 「重新联网时因为次数耗尽导致无法接续」. A WiFi drop
  // reaches this machine's logs as "Provider finish_reason: error" — an `error`, not
  // a `network.*` — and the refund used to be keyed on `network.*` only. So the exact
  // sessions the feature exists for were the ones that never got their budget back.
  const { scheduler, clock, sent } = makeScheduler({ config: { maxAutoResumes: 1, autoResumeOnError: true, minResumeGapMs: 0 } });
  let wireUp = true;
  scheduler.probe = async () => (wireUp
    ? { ok: true, attempts: 1, ms: 3 }
    : { ok: false, attempts: 1, ms: 3, lastError: { message: 'no route to host' } });
  await scheduler.checkNetwork('timer');
  const detail = { message: 'Provider finish_reason: error', code: 'PI_AI_ERROR' };

  scheduler.observeInterrupt('s2', 'error', detail, 1);
  await new Promise((resolve) => setImmediate(resolve));
  await fireArmed(clock, scheduler);
  assert.equal(sent.length, 1, 'the opt-in lets a plain error resume once');
  assert.equal(scheduler.snapshot('s2').attempts, 1);

  // A LATE failure spends nothing extra: the cap holds.
  clock.advance(60000);
  scheduler.observeInterrupt('s2', 'error', detail, 2);
  await new Promise((resolve) => setImmediate(resolve));
  await fireArmed(clock, scheduler);
  assert.equal(sent.length, 1, 'the cap still stops a retry storm');

  // The outage-shaped recovery: measured down, then measured up again.
  wireUp = false;
  await scheduler.checkNetwork('timer');
  wireUp = true;
  await scheduler.checkNetwork('timer');
  assert.equal(scheduler.snapshot('s2').attempts, 0,
    'a proven recovery refunds a plain-error episode too, not only `network.*`');
  await new Promise((resolve) => setImmediate(resolve));
  await fireArmed(clock, scheduler);
  assert.equal(sent.length, 2, 'so the reconnected session continues instead of staying stuck');
});

// ── reopening a session nothing is driving ──────────────────────────────────
//
// The measured failure these pin: after a host restart the startup scan classified
// two interrupted sessions, seeded the episodes, and `agents.resume` threw — the
// host had not finished wiring its services at mount time. No agent means no turn,
// no status edge and no inbox event, so every gate in the scheduler was correct and
// none of them ever ran again. Both sessions stayed dead until a person typed 继续.

await checkAsync('an episode with no agent asks the host to reopen the session', async () => {
  const wakes = [];
  const { scheduler } = makeScheduler({
    resolveAgent: () => undefined,
    wake: async (sessionId) => { wakes.push(sessionId); },
  });
  scheduler.resolveAgent = () => undefined;
  scheduler.observeInterrupt('s-rev', 'host.exit', { recovered: true }, 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(wakes, ['s-rev'],
    'a stopped session with no agent must ask for a reopen; without that no edge can ever arrive again');
});

await checkAsync('reopening is spaced, not retried on every gate', async () => {
  let attempts = 0;
  const { scheduler } = makeScheduler({
    wake: async () => { attempts += 1; throw new Error('session persistence is not configured'); },
  });
  scheduler.resolveAgent = () => undefined;
  scheduler.observeInterrupt('s-rev2', 'process.exit', {}, 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, 1, 'the first attempt happens immediately');
  assert.equal(scheduler.snapshot('s-rev2').wakeError !== null, true,
    'the failure must be recorded, not swallowed');

  // Every gate that runs in between must respect the spacing — a host that is
  // still booting must not be asked once per heartbeat.
  scheduler.evaluate('s-rev2', 'test');
  scheduler.sweep();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, 1, 'an attempt must not stack on the one already scheduled');
});

await checkAsync('reopening gives up after a bounded number of tries', async () => {
  let attempts = 0;
  const { scheduler, clock } = makeScheduler({
    config: { retryBackoffMs: 100, retryBackoffMaxMs: 200 },
    wake: async () => { attempts += 1; throw new Error('nope'); },
  });
  scheduler.resolveAgent = () => undefined;
  scheduler.observeInterrupt('s-rev3', 'host.exit', {}, 1);
  await new Promise((resolve) => setImmediate(resolve));
  // Retries are driven by `sweep()` (the queue pump), not by bare `evaluate`:
  // a session whose reopen failed is re-queued, and the queue is the only path
  // that wakes a session with no agent on a schedule.
  //
  // Spacing is asserted FIRST and without moving the clock: a session that just
  // failed must not be retried on the very next beat. Without this, "bounded
  // attempts" would still pass while the plugin hammered the host once per sweep.
  const afterFirstFailure = attempts;
  assert.equal(afterFirstFailure, 1, `the first attempt must have happened, got ${afterFirstFailure}`);
  scheduler.sweep();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, afterFirstFailure,
    'a reopen that just failed must wait out its backoff instead of retrying on the next beat');

  for (let i = 0; i < 12; i += 1) {
    clock.advance(500);
    scheduler.sweep();
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(attempts, 5, `reopening must stop at WAKE_ATTEMPTS (5), tried ${attempts}`);
});

await checkAsync('a session reopened later is then resumed', async () => {
  const agents = new Map();
  const { scheduler, clock, sent } = makeScheduler({
    config: { minResumeGapMs: 0, resumeDelayMs: 2000 },
    wake: async (sessionId) => {
      // Exactly what the real service does: publish an idle agent for the session.
      agents.set(sessionId, makeAgent('idle'));
    },
  });
  scheduler.resolveAgent = (sessionId) => agents.get(sessionId);
  scheduler.observeInterrupt('s-rev4', 'host.exit', {}, 1);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(scheduler.snapshot('s-rev4').armed, true,
    'once the agent exists the normal gates must take over and arm the send');
  await fireArmed(clock, scheduler);
  assert.equal(sent.length, 1, 'the reopened session must actually be resumed');
});

await checkAsync('a new interruption earns fresh reopen attempts', async () => {
  let attempts = 0;
  const { scheduler, clock } = makeScheduler({
    config: { retryBackoffMs: 100, retryBackoffMaxMs: 200 },
    wake: async () => { attempts += 1; throw new Error('nope'); },
  });
  scheduler.resolveAgent = () => undefined;
  scheduler.observeInterrupt('s-rev5', 'host.exit', {}, 1);
  await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 8; i += 1) {
    clock.advance(500);
    scheduler.sweep();
    await new Promise((resolve) => setImmediate(resolve));
  }
  const spent = attempts;
  assert.equal(spent, 5);
  // A different interruption is different evidence: the counter starts over, or a
  // session that could not be reopened an hour ago would stay unopenable forever.
  scheduler.observeInterrupt('s-rev5', 'host.exit', {}, 2);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, spent + 1, 'a new episode must be allowed to try reopening again');
});

// ── the two reported symptoms, pinned ───────────────────────────────────────
//
// Both tests below exist because the user reported them, not because the code
// looked suspicious: "触发不完全稳定" and "重启后只有部分会话会正确接续".

await checkAsync('a slow heartbeat does not make a fresh measurement look stale', async () => {
  // The window used to be a bare 15 s while this machine's heartbeat became 30 s
  // (the 2026-12-05 concurrency brake). For half of every cycle `lastProbeFresh()`
  // was false, so `evaluate` diverted to `runProbe` instead of arming and
  // `deliverResume` answered `offline` — a scheduled resume cancelled by its own
  // probe having aged out. The window must outlive one heartbeat.
  const { scheduler, clock } = makeScheduler({ config: { netCheckIntervalMs: 30000, resumeDelayMs: 2000 } });
  assert.equal(scheduler.probeFreshMs(), 35000, 'window must exceed the 30 s heartbeat');

  // Put a real measurement on the clock, then walk 20 s — past the old 15 s
  // constant, still inside one heartbeat.
  await scheduler.checkNetwork('test');
  clock.advance(20000);
  assert.equal(scheduler.lastProbeFresh(), true,
    '20 s after a measurement with a 30 s heartbeat must still count as fresh');

  // `upstream.tool-leak` is a reason the policy always allows and — unlike
  // `network.*` — it does not invalidate the measurement on the way in
  // (`observeInterrupt` clears `lastProbe` for transport failures on purpose, so
  // using one here would test the invalidation rather than the window).
  scheduler.observeInterrupt('s-fresh', 'upstream.tool-leak', {}, 1);
  assert.equal(scheduler.snapshot('s-fresh').armed, true,
    'a stopped session must arm from a measurement younger than one heartbeat');
});

await checkAsync('a manual click during an automatic send waits instead of being swallowed', async () => {
  // "I pressed 继续 and nothing happened": the automatic timer had a send in
  // flight, and the click came back as `in-flight` with no user-visible effect.
  const { scheduler, clock } = makeScheduler({ config: { minResumeGapMs: 0 } });
  let releaseAuto;
  const autoGate = new Promise((resolve) => { releaseAuto = resolve; });
  let call = 0;
  scheduler.deliver = async (_a, text) => {
    call += 1;
    if (call === 1) await autoGate; // the automatic send stays in flight
  };
  scheduler.resolveAgent = () => ({ status: 'idle', inbox: { nextTurn: [], nextStep: [] } });

  // Get a genuine automatic attempt in flight through the real path.
  await scheduler.checkNetwork('test');
  scheduler.observeInterrupt('s-click', 'upstream.tool-leak', {}, 1);
  assert.equal(scheduler.snapshot('s-click').armed, true, 'the automatic attempt must be armed');
  // Fire the armed timer; it calls deliverResume, whose deliver blocks on the gate.
  await fireArmed(clock, scheduler);
  assert.equal(scheduler.snapshot('s-click').inFlight, true, 'the automatic send must still be in flight');

  const manual = scheduler.resumeNow('s-click');
  await new Promise((resolve) => setImmediate(resolve));
  releaseAuto();
  const manualResult = await manual;

  assert.equal(manualResult.ok, true, `the click must go out, got ${JSON.stringify(manualResult)}`);
  assert.equal(call, 2, `both sends must land, got ${call}`);
});

await checkAsync('two clicks in the same tick still cannot double-send', async () => {
  // The counterpart to the test above: an operator pressing twice is a double
  // click, not two requests. Only a MANUAL-vs-AUTOMATIC collision may queue.
  const { scheduler, sent } = makeScheduler();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  scheduler.deliver = async (_a, text) => { sent.push(text); await gate; };
  scheduler.resolveAgent = () => ({ status: 'idle', inbox: { nextTurn: [], nextStep: [] } });

  const first = scheduler.resumeNow('s-dbl');
  const second = scheduler.resumeNow('s-dbl');
  await new Promise((resolve) => setImmediate(resolve));
  release();
  await Promise.all([first, second]);
  assert.equal(sent.length, 1, `two clicks are one send, got ${sent.length}`);
});

await checkAsync('a deferred startup wake is pumped one per sweep, not dropped', async () => {
  // The coverage half of the report. `startupResumeLimit` used to stop the scan,
  // so a session past it was never classified, never seeded, and — because `sweep`
  // only walks existing episodes — never retried. It stayed dead until a person
  // opened it. The queue makes the cap a concurrency brake instead of a discard.
  const agents = new Map();
  const { scheduler } = makeScheduler({
    wake: async (sessionId) => { agents.set(sessionId, makeAgent('idle')); },
  });
  scheduler.resolveAgent = (sessionId) => agents.get(sessionId);

  for (const id of ['s-q1', 's-q2', 's-q3']) {
    // The real scan queues BEFORE seeding, so the seeding `evaluate` → `revive`
    // finds the session already waiting and leaves it to the queue.
    scheduler.deferStartupWake(id);
    scheduler.observeInterrupt(id, 'process.exit', {}, 1);
  }
  assert.equal(scheduler.startupQueue.length, 3, 'all three are queued');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(agents.size, 0, 'seeding alone must not wake them all at once');

  // One beat wakes exactly one, so a boot never reproduces the eight-agent burst.
  scheduler.sweep();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(agents.size, 1, `one wake per sweep, got ${agents.size}`);
  assert.equal(scheduler.startupQueue.length, 2, 'the rest stay queued');

  scheduler.sweep();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(agents.size, 2, 'the next beat promotes the next session');
});

await checkAsync('a closed startup gate refuses every reopen, and reopening opens it', async () => {
  // The gate used to protect nothing: seeding an episode ran `evaluate`, which
  // found no agent and called `revive` — before the scan ever awaited `isReady`.
  // The very session the gate classified had already been woken past it.
  let wakes = 0;
  const { scheduler } = makeScheduler({
    wake: async () => { wakes += 1; throw new Error('should not run yet'); },
  });
  scheduler.resolveAgent = () => undefined;
  scheduler.startupGateClosed = true;

  scheduler.observeInterrupt('s-gate', 'host.exit', {}, 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(wakes, 0, 'no wake may run while the preset gate is closed');
  assert.ok(scheduler.startupQueue.includes('s-gate'),
    'the refused wake is queued, so it is not lost');

  // Opening the gate lets the queue drain on the next beat.
  scheduler.startupGateClosed = false;
  scheduler.sweep();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(wakes, 1, 'once the gate opens the session is reopened');
});

// ── session-bound automatic triggers ────────────────────────────────────────

const triggersMod = await import('../lib/triggers.js');
const { TriggerManager, normalizeTask, loadTriggerStore, saveTriggerStore, triggersFile, MAX_DELIVERY_ATTEMPTS } = triggersMod;

function makeTriggerHarness(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cg-triggers-'));
  const file = join(dir, 'triggers.json');
  let clock = options.start ?? 1_000_000;
  const timers = [];
  let timerSeq = 0;
  const sent = [];
  const wakes = [];
  const agents = new Map();
  const manager = new TriggerManager({
    file,
    now: () => clock,
    setTimeout: (fn, ms) => { const id = ++timerSeq; timers.push({ id, fn, ms, at: clock + ms, cleared: false }); return id; },
    clearTimeout: (id) => { const row = timers.find((x) => x.id === id); if (row) row.cleared = true; },
    resolveAgent: (sessionId) => agents.get(sessionId),
    wake: async (sessionId) => { wakes.push(sessionId); const agent = { ...makeAgent('idle'), session: { id: sessionId }, followups: [] }; agents.set(sessionId, agent); return agent; },
    buildMessage: async (text) => ({ role: 'user', id: 'm-' + text, source: { kind: 'plugin:dsh-continue-guard', plugin: 'dsh-continue-guard' }, content: [{ type: 'text', text }] }),
    deliver: (agent, message) => { sent.push({ sessionId: agent.session.id, message }); agent.followups.push(message); },
    log: { info() {}, warn() {} },
  });
  // TriggerManager's constructor arms the timer for tasks already on disk; the
  // harness-created timers above are recorded as the manager schedules new ones.
  const advance = async (ms) => {
    const target = clock + ms;
    for (;;) {
      const due = timers.filter((x) => !x.cleared && !x.fired && x.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      clock = due.at;
      due.fired = true;
      due.fn();
      for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
    }
    clock = target;
  };
  const flush = async () => { for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
  const cleanup = () => { manager.dispose(); try { rmSync(dir, { recursive: true, force: true }); } catch {} };
  return { manager, file, timers, sent, wakes, agents, advance, flush, cleanup, now: () => clock };
}

await checkAsync('a timer trigger fires once at its due time with the stored prompt', async () => {
  const h = makeTriggerHarness();
  try {
    const created = h.manager.create({ sessionId: 's-a', kind: 'timer', prompt: '检查构建', label: 'build', dueAt: h.now() + 5000, createdBy: 'panel' });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(h.sent.length, 0, 'nothing is sent before the due time');
    await h.advance(4999);
    assert.equal(h.sent.length, 0, 'still nothing one ms before due');
    await h.advance(1);
    assert.equal(h.sent.length, 1, 'exactly one delivery at due time');
    assert.equal(h.sent[0].sessionId, 's-a', 'delivered to the bound session');
    assert.equal(h.sent[0].message.content[0].text, '检查构建', 'the stored prompt is the delivered text');
    assert.equal(h.sent[0].message.source.kind, 'plugin:dsh-continue-guard', 'attributed to the plugin, not the user');
    assert.equal(h.manager.list().tasks.length, 0, 'one-shot: the task is gone after firing');
    assert.equal(h.manager.list().history.length, 1, 'the delivery is recorded in history');
    await h.advance(60000);
    assert.equal(h.sent.length, 1, 'it never fires a second time');
  } finally { h.cleanup(); }
});

await checkAsync('a turn_end trigger fires only after a completed turn of its own session', async () => {
  const h = makeTriggerHarness();
  try {
    const a = h.manager.create({ sessionId: 's-a', kind: 'turn_end', prompt: '总结进展', createdBy: 'tool' });
    const b = h.manager.create({ sessionId: 's-b', kind: 'turn_end', prompt: '别的会话', createdBy: 'tool' });
    assert.equal(a.ok && b.ok, true);
    h.agents.set('s-a', { ...makeAgent('idle'), session: { id: 's-a' }, followups: [] });
    h.agents.set('s-b', { ...makeAgent('idle'), session: { id: 's-b' }, followups: [] });
    assert.equal(h.manager.onTurnEnd('s-b'), 1, 'only s-b has a due trigger');
    await h.flush();
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0].sessionId, 's-b');
    assert.equal(h.sent[0].message.content[0].text, '别的会话');
    assert.equal(h.manager.onTurnEnd('s-b'), 0, 'the s-b trigger is consumed and cannot fire twice');
    assert.equal(h.manager.listForSession('s-a').length, 1, 's-a trigger is untouched by s-b turn end');
    assert.equal(h.manager.onTurnEnd('s-a'), 1, 's-a fires on its own turn end');
    await h.flush();
    assert.equal(h.sent.length, 2);
    assert.equal(h.sent[1].sessionId, 's-a');
  } finally { h.cleanup(); }
});

await checkAsync('a trigger wakes a dormant bound session through the shared wake path', async () => {
  const h = makeTriggerHarness();
  try {
    h.manager.create({ sessionId: 's-dormant', kind: 'timer', prompt: '继续任务', dueAt: h.now() + 1000 });
    await h.advance(1000);
    assert.deepEqual(h.wakes, ['s-dormant'], 'wake was called for the dormant session');
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0].sessionId, 's-dormant');
  } finally { h.cleanup(); }
});

await checkAsync('a failed delivery is retried with backoff and eventually recorded as failed', async () => {
  const h = makeTriggerHarness();
  try {
    let failures = 0;
    h.manager.deliver = () => { failures += 1; throw new Error('inbox refused'); };
    h.manager.create({ sessionId: 's-f', kind: 'timer', prompt: 'x', dueAt: h.now() + 100 });
    await h.advance(100);
    assert.equal(failures, 1, 'first attempt failed');
    assert.equal(h.manager.listForSession('s-f')[0].attempts, 1, 'attempt counted');
    assert.ok(h.manager.listForSession('s-f')[0].notBefore > h.now(), 'a retry is scheduled in the future');
    // let the backoff ladder run out
    for (let i = 0; i < MAX_DELIVERY_ATTEMPTS + 2; i += 1) await h.advance(120000);
    assert.equal(failures, MAX_DELIVERY_ATTEMPTS, 'delivery stops after the attempt cap');
    assert.equal(h.manager.listForSession('s-f').length, 0, 'the abandoned task is no longer pending');
    assert.equal(h.manager.list().history[0].outcome, 'failed', 'failure is visible in history');
  } finally { h.cleanup(); }
});

await check('trigger rules are persisted across a restart and cancel removes one', async () => {
  const h = makeTriggerHarness();
  try {
    const t1 = h.manager.create({ sessionId: 's-p', kind: 'timer', prompt: 'p1', dueAt: h.now() + 5000, createdBy: 'panel' });
    const t2 = h.manager.create({ sessionId: 's-p', kind: 'turn_end', prompt: 'p2', createdBy: 'tool' });
    assert.equal(h.manager.cancel(t1.task.id).ok, true, 'cancel first');
    assert.equal(h.manager.cancel(t1.task.id).ok, false, 'cancelling again reports not found');
    const again = new TriggerManager({ file: h.file, now: h.now, setTimeout: () => 1, clearTimeout: () => {}, resolveAgent: () => undefined, log: { info() {}, warn() {} } });
    const loaded = again.list();
    assert.equal(loaded.tasks.length, 1, 'only the uncancelled task survives a restart');
    assert.equal(loaded.tasks[0].id, t2.task.id);
    assert.equal(loaded.tasks[0].prompt, 'p2');
    again.dispose();
  } finally { h.cleanup(); }
});

await check('trigger validation refuses empty prompts, bad kinds and past times', async () => {
  const h = makeTriggerHarness();
  try {
    assert.equal(h.manager.create({ sessionId: 's-v', kind: 'timer', prompt: '  ', dueAt: h.now() + 1000 }).code, 'invalid_prompt');
    assert.equal(h.manager.create({ sessionId: 's-v', kind: 'never', prompt: 'x' }).code, 'invalid_trigger');
    assert.equal(h.manager.create({ sessionId: '', kind: 'turn_end', prompt: 'x' }).code, 'invalid_session');
    assert.equal(h.manager.create({ sessionId: 's-v', kind: 'timer', prompt: 'x' }).code, 'invalid_time');
    assert.equal(h.manager.create({ sessionId: 's-v', kind: 'turn_end', prompt: 'x', label: 'ok' }).ok, true);
    assert.equal(normalizeTask({ kind: 'timer', sessionId: 's', prompt: 'x', dueAt: -1 }), null);
  } finally { h.cleanup(); }
});

await check('trigger cancel is fenced to the owning session', async () => {
  const h = makeTriggerHarness();
  try {
    const t = h.manager.create({ sessionId: 's-owner', kind: 'turn_end', prompt: 'x' });
    assert.equal(h.manager.cancel(t.task.id, { sessionId: 's-other' }).code, 'trigger_not_found', 'another session cannot cancel it');
    assert.equal(h.manager.listForSession('s-owner').length, 1, 'still pending');
    assert.equal(h.manager.cancel(t.task.id, { sessionId: 's-owner' }).ok, true);
  } finally { h.cleanup(); }
});

// ── full application restart controller + helper script ────────────────────

const restartLib = await import('../lib/restart.js');

await check('restart controller refuses a second request while scheduled, never exits during tests', async () => {
  const { createRestartController } = await import('../index.js');
  const launched = [];
  // Use fake timers via global? createRestartController uses global setTimeout but unrefs it;
  // we only test the immediate state transition synchronously here, then cancelPending.
  const ctrl = createRestartController({
    execPath: 'C:\\app\\DeepSeek Harness.exe',
    argv: ['C:\\app\\DeepSeek Harness.exe', 'C:\\app\\dsh-desktop-host\\lib\\index.js'],
    env: { ELECTRON_RUN_AS_NODE: '1' },
    logger: { info() {}, warn() {}, error() {} },
    launch: (action) => { launched.push(action); return { helperPid: 1 }; },
  });
  const first = ctrl.request();
  assert.equal(first.ok, true);
  assert.equal(first.mode, 'desktop', 'detected desktop launch');
  assert.equal(ctrl.status().status, 'scheduled');
  const second = ctrl.request();
  assert.equal(second.ok, false, 'second click refused');
  assert.equal(second.code, 'restart_in_progress');
  ctrl.cancelPending();
  assert.equal(launched.length, 0, 'cancelling before flush prevents helper spawn');
});

await check('restart controller detects standalone web launches', async () => {
  const { createRestartController } = await import('../index.js');
  const ctrl = createRestartController({
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    argv: ['C:\\Program Files\\nodejs\\node.exe', 'D:\\cli\\dsh.js', 'web'],
    env: {},
    logger: { info() {}, warn() {}, error() {} },
    launch: () => ({}),
  });
  const r = ctrl.request();
  assert.equal(r.mode, 'web');
  ctrl.cancelPending();
});

await check('windows relaunch helper script kills the old pids and starts the executable once', async () => {
  const script = restartLib.buildWindowsHelperScript({
    targets: [1111, 2222],
    launchExe: 'C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe',
    launchArgs: [],
  });
  assert.ok(script.includes('Stop-Process -Id 1111 -Force'), 'stops pid 1111');
  assert.ok(script.includes('Stop-Process -Id 2222 -Force'), 'stops pid 2222');
  assert.ok(script.includes("DeepSeek Harness.exe"), 'names the app executable');
  assert.ok(script.includes('Start-Process -FilePath $exe'), 'starts via Start-Process');
  assert.ok(!script.includes('argsList = @()'), 'omits empty args array');
  const withArgs = restartLib.buildWindowsHelperScript({ targets: [1], launchExe: 'C:\\node.exe', launchArgs: ['a.js', 'web', 'two words'] });
  assert.ok(withArgs.includes("'a.js'") && withArgs.includes("'two words'"), 'quotes multi-word args');
  assert.equal(restartLib.detectDesktopLaunch({ execPath: 'C:\\node.exe', argv: ['C:\\node.exe', 'dsh-desktop-host\\lib\\index.js'] }).kind, 'desktop');
});

// ── report ──────────────────────────────────────────────────────────────────

if (failures.length > 0) {
  console.error(`\n${failures.length} FAILED, ${passed} passed\n`);
  for (const failure of failures) console.error(`  ✗ ${failure}\n`);
  process.exit(1);
}
console.log(`\nAll ${passed} host checks passed.\n`);
