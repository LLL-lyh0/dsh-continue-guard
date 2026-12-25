/**
 * dsh-continue-guard — Host half.
 *
 * One-click 「继续」 for a session that stopped unexpectedly, plus an automatic
 * resume that waits for the network (or the upstream cut) to recover.
 *
 * ## Why the decision lives here and not in the browser
 *
 * The only trustworthy witnesses of "this turn died" are the durable session
 * events (`turn/end` with a non-completed reason, `assistant/message` with a
 * length stop) and the live agent (`agent/error`, `agent/status`). The browser
 * sees neither the reason codes nor the log, so this half owns:
 *
 *  1. classification — one interruption per episode, with a machine code
 *     (network / upstream cut / model abort …);
 *  2. the resume budget — consecutive auto-resumes are capped, and a genuine
 *     human or goal input refills it;
 *  3. delivery — `agent.followup()`, which wakes a quiescent agent. Nothing
 *     here re-implements sending.
 *
 * ## Why resume uses followup() and not append()
 *
 * A stopped agent is not driving itself: writing a `user/message` into the log
 * would be visible but inert — the loop would never wake, which is exactly the
 * complaint this plugin exists to fix. `followup()` queues the next-turn prompt
 * *and* wakes the driver (the same channel the harness's own goal-round driver
 * and dsh-providers-hub's loop-recovery use). When no agent is live at all, the
 * caller falls back to the session's own `prompt()`, which re-activates it.
 *
 * The message is signed `{ kind: 'plugin:dsh-continue-guard', … }`.
 * It is deliberately NOT `{ kind: 'user' }`: that kind is the host's attestation
 * of direct human input and gates authority-bearing commands (goal create /
 * resume). An auto-resume must not pretend to be a person.
 *
 * ## Why this file imports nothing (important)
 *
 * A workspace bundle is installed into the profile as a `link:` dependency, so
 * Node resolves this file from its REAL path in the workspace — and the
 * workspace has no `node_modules/@deepseek-ai/*`. A bare `import ... from
 * '@deepseek-ai/schemastery'` therefore throws ERR_MODULE_NOT_FOUND at load and
 * the whole plugin never mounts. Every working local bundle here (dsh-autostart,
 * dsh-github-manager, the workspace's own dsh-web-llm) imports `node:` builtins
 * only. The two harness modules this plugin genuinely needs are therefore
 * reached lazily, through `createRequire(process.execPath)` +
 * `import(fileURL)`, which is the pattern dsh-session-handoff's
 * `loadHarnessModule` documents for an asar-packed install; each has a local
 * equivalent that keeps the feature working if the lookup fails.
 */
import { randomUUID } from 'node:crypto';
// Startup recovery reads the on-disk session log. `node:fs` + `node:zlib` are
// builtins, so they respect the rule above; the log is zstd-compressed in
// appended frames, and `zstdDecompressSync` is the only decoder available here.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
// The asar-safe ladder for reaching harness packages. Shared with the autocommit
// half so there is exactly ONE copy of that resolution logic to audit.
import { loadHarnessModule } from './lib/harness.js';
// The autocommit half. `node:` builtins only, same rule as this file.
import { createEngine } from './lib/autocommit/engine.js';
import { modelCatalog, summarizeCommit } from './lib/autocommit/llm.js';
import { findWorkspaceForSession, readWorkspaces, workspaceKey } from './lib/autocommit/workspaces.js';
// Session-bound automatic triggers (timer / turn end). Builtins only, same rule.
import { TriggerManager, taskLabel, MAX_AFTER_SECONDS } from './lib/triggers.js';
import { detectDesktopLaunch, restartDesktopApp } from './lib/restart.js';

const NS = 'dsh-continue-guard';
const ROUTE_BASE = '/api/dsh-continue-guard';
/**
 * Honest署名 for a resume message. `kind: 'plugin:<name>'` with the plugin field
 * is the established convention (dsh-command-context-trim's trim marker,
 * openviking, hindsight all sign this way), and it is deliberately NOT
 * `{ kind: 'user' }` — that kind is the host's attestation of direct human input
 * and gates authority-bearing commands (goal create / edit / resume). An
 * auto-resume must never look like a person spoke.
 */
const SOURCE_KIND = `plugin:${NS}`;
const SOURCE = Object.freeze({ kind: SOURCE_KIND, plugin: NS });

/** Default resume prompt — short, so a manual click reads exactly like typing 继续. */
export const DEFAULT_TEXT = '继续';

/**
 * What a recovered「继续」should tell the model about why the last turn died.
 * Keyed by the reason codes produced by {@link classifyInterrupt}; the Client
 * shows the code, the model gets this prose.
 */
const RESUME_NOTE = Object.freeze({
  'network.down': '上一轮因为网络连接中断没有跑完。现在网络已经恢复，请接着做完。',
  'network.stream': '上一轮的模型响应被中断（流断开或超时），现在可能已经恢复，请接着做完。',
  'upstream.truncated': '上一轮的回复在输出上限处被截断，任务没有做完。请接着被截断的地方继续完成。',
  'upstream.context-window': '上一轮超出了模型的上下文窗口。请压缩后接着完成未做完的部分。',
  'upstream.aborted': '上一轮提前中断，没有给出结论。请接着完成。',
  'upstream.tool-leak': '上一轮把工具调用的格式标记当正文输出了。请忽略那段标记，用自然语言重述并接着完成，不要再输出工具调用或格式标记。',
  /**
   * Only the startup scan produces this one. The log's tail turn was never
   * closed, which means the process died while the turn was still running — the
   * harness names the same condition `interrupted` when it appends its own
   * crash-recovery closers (`interruptedTurnClosers` in dsh-session).
   */
  'process.exit': '上一个进程在任务跑到一半时退出了，这一轮没有跑完。请接着把它做完。',
  /**
   * A graceful host shutdown (DSH closed, machine rebooted) closes the running
   * turn with `aborted/disposed`, so the log looks "closed" even though the work
   * was cut off. Produced only by the startup scan.
   */
  'host.exit': 'DSH 上次关闭时这一轮还没跑完（关机或宿主退出）。请接着把它做完。',
  error: '上一轮出了错误。请判断错误是否已经消除，然后接着完成。',
});

/** Built-in defaults; every field is overridable in cordis.patch.yml. */
export const DEFAULTS = Object.freeze({
  enabled: true,
  text: DEFAULT_TEXT,
  /** Auto-resume master switch. Off = button only. */
  autoResume: true,
  /** Delay after a reconnect before sending 继续 (the requested 1–3 s). */
  resumeDelayMs: 2000,
  minResumeDelayMs: 1200,
  /** Consecutive auto-resumes per session; a human / goal input refills it. */
  maxAutoResumes: 3,
  /**
   * Auto-resume a plain model/agent error once the connectivity probe passes.
   * Off by default: AUTH and QUOTA look identical to a dead network from here,
   * and a paid-for retry storm is worse than a click.
   */
  autoResumeOnError: false,
  /** Auto-resume a length stop (输出超限). Context-window overflow never auto-fires. */
  resumeOnTruncation: true,
  /** Connectivity probe targets, tried in order. Override with your own gateway. */
  probeUrls: ['https://api.deepseek.com', 'https://www.baidu.com', 'https://github.com'],
  probeTimeoutMs: 4000,
  /** Attempts per probe pass; the pass fails (still offline) when none answer. */
  probeRetries: 5,
  /** Backoff between attempts inside one pass, and a ceiling for the streak. */
  probeBackoffMs: 3000,
  probeBackoffMaxMs: 30000,
  /**
   * Standing network-monitor cadence. The plugin probes connectivity on this
   * interval from the moment it mounts, whether or not any session is waiting:
   * a link that drops and comes back emits no event the host can rely on, so the
   * only way to know the difference between "still offline" and "back up" is to
   * keep asking. 10 s is the requested cadence and also the worst-case delay
   * between the link returning and a waiting session being resumed.
   */
  netCheckIntervalMs: 10000,
  /** Floor between two auto-resumes of one session, whatever the cause. */
  minResumeGapMs: 4000,
  /**
   * How soon after OUR OWN send a new failure still counts as "the resume died on
   * arrival". Such an attempt is handed back instead of spent: the turn barely got
   * started, so the thing that failed is the wire, and the attempt says nothing
   * about the endpoint's health. Without this, a link that was down but answered a
   * probe burned the whole budget in seconds and the recovery found it empty.
   */
  quickFailMs: 30000,
  /** First hold after a resume died on arrival; doubles per consecutive quick failure. */
  retryBackoffMs: 2000,
  /** Ceiling for that hold, so a long outage is re-tried occasionally instead of never. */
  retryBackoffMaxMs: 60000,
  /** Draw the pill chrome (background + border). Off = a plain button. */
  pill: true,
  /** Append the interruption reason to the button's hover title. */
  showReason: true,
  verbose: false,
  /**
   * Startup recovery: after the host restarts, a session that was killed
   * mid-turn has no live agent and no in-memory episode, so nothing would ever
   * notice it. The scan rebuilds that episode from the session log on disk.
   */
  startupResume: true,
  /** How far back the scan looks. A day matches "最近、意外中断" without resurrecting stale work. */
  startupResumeWithinMs: 24 * 60 * 60 * 1000,
  /** Most sessions to wake at once. One crash usually leaves one or two. */
  startupResumeLimit: 3,
  /**
   * How long to wait for the preset registry to come up before waking anyway.
   *
   * The scan runs while the profile's loader rows are still mounting. An agent
   * created during that window gets an EMPTY tool layer — only plugins that
   * register in the agent scope (the memory tooling) are in it — and the layer
   * is never rebuilt: every builtin tool then answers
   * `Error: unknown tool "<name>"` for the rest of that session's life.
   * Measured 2026-12-05: boot 12:11:37 → wake 12:11:43 (6 s) → first request
   * carried 2 tools, and `read`/`pwsh`/`grep` failed from then on.
   * So the wake waits for the registry instead of a fixed sleep: as soon as the
   * profile's preset rows are registered, waking is safe again.
   */
  startupReadyTimeoutMs: 30000,
  /** Poll interval while waiting for the preset registry. */
  startupReadyPollMs: 500,
  /**
   * Delay before reading back the woken session's tool count from its log.
   * 0 disables the watchdog read.
   */
  startupToolWatchdogMs: 10000,
  /** Show the full-restart button in the composer dock (opt-in; desktop app now exposes Restart in the native 应用 menu). */
  restartEnabled: false,
});

/** Non-empty string, else the default. */
function str(value, fallback) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback;
}

/** Finite number inside [min, max], else the default. */
function num(value, fallback, min, max) {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

function flag(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

/**
 * Resolve the row's raw config against {@link DEFAULTS}.
 *
 * Never throws: a typo in a profile patch must degrade to the default, not stop
 * the whole profile from booting.
 */
export function normalizeConfig(raw) {
  const value = raw && typeof raw === 'object' ? raw : {};
  const list = Array.isArray(value.probeUrls)
    ? value.probeUrls.filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u.trim()))
    : [];
  const backoff = num(value.probeBackoffMs, DEFAULTS.probeBackoffMs, 100, 60000);
  const minDelay = num(value.minResumeDelayMs, DEFAULTS.minResumeDelayMs, 0, 60000);
  const retryBackoff = num(value.retryBackoffMs, DEFAULTS.retryBackoffMs, 100, 60000);
  return {
    enabled: flag(value.enabled, DEFAULTS.enabled),
    text: str(value.text, DEFAULTS.text),
    autoResume: flag(value.autoResume, DEFAULTS.autoResume),
    resumeDelayMs: num(value.resumeDelayMs, DEFAULTS.resumeDelayMs, minDelay, 120000),
    minResumeDelayMs: minDelay,
    maxAutoResumes: Math.round(num(value.maxAutoResumes, DEFAULTS.maxAutoResumes, 0, 10)),
    autoResumeOnError: flag(value.autoResumeOnError, DEFAULTS.autoResumeOnError),
    resumeOnTruncation: flag(value.resumeOnTruncation, DEFAULTS.resumeOnTruncation),
    probeUrls: list.length > 0 ? list.map((u) => u.trim()) : [...DEFAULTS.probeUrls],
    probeTimeoutMs: num(value.probeTimeoutMs, DEFAULTS.probeTimeoutMs, 500, 30000),
    probeRetries: Math.round(num(value.probeRetries, DEFAULTS.probeRetries, 1, 20)),
    probeBackoffMs: backoff,
    probeBackoffMaxMs: num(value.probeBackoffMaxMs, DEFAULTS.probeBackoffMaxMs, backoff, 120000),
    // Floor of 2 s so a typo cannot turn the heartbeat into a request flood.
    netCheckIntervalMs: num(value.netCheckIntervalMs, DEFAULTS.netCheckIntervalMs, 2000, 10 * 60 * 1000),
    minResumeGapMs: num(value.minResumeGapMs, DEFAULTS.minResumeGapMs, 0, 60000),
    quickFailMs: num(value.quickFailMs, DEFAULTS.quickFailMs, 1000, 10 * 60 * 1000),
    retryBackoffMs: retryBackoff,
    retryBackoffMaxMs: num(value.retryBackoffMaxMs, DEFAULTS.retryBackoffMaxMs, retryBackoff, 10 * 60 * 1000),
    pill: flag(value.pill, DEFAULTS.pill),
    showReason: flag(value.showReason, DEFAULTS.showReason),
    verbose: flag(value.verbose, DEFAULTS.verbose),
    startupResume: flag(value.startupResume, DEFAULTS.startupResume),
    startupResumeWithinMs: num(value.startupResumeWithinMs, DEFAULTS.startupResumeWithinMs, 60000, 30 * 24 * 60 * 60 * 1000),
    startupResumeLimit: Math.round(num(value.startupResumeLimit, DEFAULTS.startupResumeLimit, 0, 20)),
    startupReadyTimeoutMs: num(value.startupReadyTimeoutMs, DEFAULTS.startupReadyTimeoutMs, 0, 300000),
    startupReadyPollMs: num(value.startupReadyPollMs, DEFAULTS.startupReadyPollMs, 50, 5000),
    startupToolWatchdogMs: num(value.startupToolWatchdogMs, DEFAULTS.startupToolWatchdogMs, 0, 120000),
    restartEnabled: flag(value.restartEnabled, DEFAULTS.restartEnabled),
  };
}

/**
 * The Config the loader validates the row against.
 *
 * A plain object rather than a schemastery schema, because the schema package
 * cannot be imported here (see the module header). The loader only needs a
 * `Schema`-compatible object to render defaults and reject bad values; this one
 * is authored with the small surface `normalizeConfig` already implements, so a
 * malformed value is coerced in ONE place instead of two that could disagree.
 * `normalizeConfig` is the single source of truth and never throws.
 */
export const Config = {
  type: 'object',
  default: { ...DEFAULTS },
  description: '一键「继续」：意外中断的会话可一键续跑；网络中断、上游截断恢复后自动续跑。',
  properties: {
    enabled: { type: 'boolean', default: DEFAULTS.enabled, description: '总开关。关闭后按钮与自动续跑都不注册。' },
    text: { type: 'string', default: DEFAULTS.text, description: '点按钮 / 自动续跑时发送的文本。' },
    autoResume: { type: 'boolean', default: DEFAULTS.autoResume, description: '检测到网络恢复、上游截断后是否自动补发一次「继续」。' },
    resumeDelayMs: { type: 'number', default: DEFAULTS.resumeDelayMs, description: '网络恢复后到发出「继续」之间的等待（毫秒），建议 1000–3000。' },
    minResumeDelayMs: { type: 'number', default: DEFAULTS.minResumeDelayMs, description: 'resumeDelayMs 的下限（毫秒）：配得再小也不会比它更快。' },
    maxAutoResumes: { type: 'number', default: DEFAULTS.maxAutoResumes, description: '同一会话连续自动续跑的次数上限；有人类输入或目标驱动输入后清零。' },
    autoResumeOnError: { type: 'boolean', default: DEFAULTS.autoResumeOnError, description: '普通模型/代理错误是否也自动续跑（默认否：AUTH、额度耗尽与断网在本地无法区分，会白烧额度）。' },
    resumeOnTruncation: { type: 'boolean', default: DEFAULTS.resumeOnTruncation, description: '输出在 max-tokens 处被截断时是否自动续跑。' },
    probeUrls: { type: 'array', items: { type: 'string' }, default: DEFAULTS.probeUrls, description: '连通性探测目标，按顺序尝试；换成你自己的网关更可靠。' },
    probeTimeoutMs: { type: 'number', default: DEFAULTS.probeTimeoutMs, description: '单次探测超时（毫秒）。' },
    probeRetries: { type: 'number', default: DEFAULTS.probeRetries, description: '一轮探测的重试次数（断网瞬间第一两次通常失败）。' },
    probeBackoffMs: { type: 'number', default: DEFAULTS.probeBackoffMs, description: '重试退避基数（毫秒），指数递增到 probeBackoffMaxMs。' },
    probeBackoffMaxMs: { type: 'number', default: DEFAULTS.probeBackoffMaxMs, description: '重试退避上限（毫秒）。' },
    netCheckIntervalMs: { type: 'number', default: DEFAULTS.netCheckIntervalMs, description: '常驻网络监测间隔（毫秒，默认 10 秒）：无关是否有会话在等待，都按这个节奏探测「能不能上网」。' },
    minResumeGapMs: { type: 'number', default: DEFAULTS.minResumeGapMs, description: '同一会话两次自动续跑之间的最小间隔（毫秒）。' },
    quickFailMs: { type: 'number', default: DEFAULTS.quickFailMs, description: '续跑发出后多久内再次失败仍算「刚发就死」（毫秒）：这种尝试归还次数，只退避重试。' },
    retryBackoffMs: { type: 'number', default: DEFAULTS.retryBackoffMs, description: '「刚发就死」后的首次退避（毫秒），连续失败按指数增长到 retryBackoffMaxMs。' },
    retryBackoffMaxMs: { type: 'number', default: DEFAULTS.retryBackoffMaxMs, description: '「刚发就死」退避上限（毫秒）：链路长时间不通时最多按这个节奏重试。' },
    pill: { type: 'boolean', default: DEFAULTS.pill, description: '是否给按钮画胶囊底/描边；关掉就是一颗朴素按钮。' },
    showReason: { type: 'boolean', default: DEFAULTS.showReason, description: '中断原因写进按钮提示文案（hover 标题）里。' },
    verbose: { type: 'boolean', default: DEFAULTS.verbose, description: '把每次判定与续跑写进宿主日志，排查“为什么没自动继续”时打开。' },
    startupResume: { type: 'boolean', default: DEFAULTS.startupResume, description: '宿主重启后，扫描最近的会话日志，把「进程中途退出」而没跑完的会话自动接上。' },
    startupResumeWithinMs: { type: 'number', default: DEFAULTS.startupResumeWithinMs, description: '启动扫描往前看多久（毫秒，默认 24 小时）。' },
    startupResumeLimit: { type: 'number', default: DEFAULTS.startupResumeLimit, description: '一次启动最多自动接上几个会话（按最后活动时间从新到旧）。' },
    startupReadyTimeoutMs: { type: 'number', default: DEFAULTS.startupReadyTimeoutMs, description: '等预注册表就绪的上限（毫秒，默认 30000）；超时也照常唤醒，不等死人。' },
    startupReadyPollMs: { type: 'number', default: DEFAULTS.startupReadyPollMs, description: '等预设注册表时的轮询间隔（毫秒，默认 500）。' },
    startupToolWatchdogMs: { type: 'number', default: DEFAULTS.startupToolWatchdogMs, description: '唤醒后多久回读该会话日志核对工具数（毫秒，默认 10000；0 关闭）。工具数 ≤2 时记一条告警。' },
    restartEnabled: { type: 'boolean', default: DEFAULTS.restartEnabled, description: '在输入栏下方显示「重启」按钮（可选；桌面端默认改用左上角「应用」菜单里的「重启」）。' },
  },
};

// ── Standard-Schema bridge (required by cordis >= 4.1) ──────────────────────
//
// cordis 4.1's `resolveConfig()` no longer tolerates a plain descriptor object:
//
//   const result = runtime.Config['~standard'].validate(config)
//
// Note it does NOT check `Config` being absent (that branch still returns the
// config unchanged) — it assumes any *present* Config is a Standard Schema. A
// hand-written `{ type, default, properties }` object therefore throws
// `TypeError: Cannot read properties of undefined (reading 'validate')` during
// `Fiber.execute`, i.e. at mount time, and the whole plugin never starts.
// (That is exactly the `dsh-continue-guard (dsh-continue-guard): TypeError`
// reported on dsh 0.2.2-rc.1.)
//
// `normalizeConfig` above stays the single source of truth: this bridge only
// wraps it in the `~standard` shape. `validate` must be SYNCHRONOUS — cordis
// throws `Async config validation is not supported` for a thenable — and it
// must never report issues, because `normalizeConfig` deliberately coerces
// rather than rejects (a bad value falls back to its default).
const configStandard = {
  '~standard': {
    version: 1,
    vendor: 'dsh-continue-guard',
    validate: (value) => ({ value: normalizeConfig(value) }),
  },
};

// Expose the descriptor fields (so a settings form can still render type,
// default and per-field descriptions) AND the `~standard` bridge (so cordis can
// validate). Assigning rather than spreading keeps the existing `Config`
// identity used by anything that already captured a reference.
Config['~standard'] = configStandard['~standard'];
if (!Object.prototype.hasOwnProperty.call(Config, 'jsonSchema')) {
  // Standard Schema consumers that render a form read `jsonSchema`; the
  // descriptor above is already JSON-Schema-shaped.
  Config.jsonSchema = {
    type: 'object',
    properties: Object.fromEntries(
      Object.entries(Config.properties).map(([key, spec]) => [
        key,
        // `description` and `default` are meaningful here; `items` on the array
        // field is already JSON-Schema shaped.
        { ...spec },
      ]),
    ),
    additionalProperties: false,
  };
}

// ── interruption classification ─────────────────────────────────────────────

/**
 * Machine code for one failed turn, or `null` when the event is not an
 * interruption (a normally completed turn).
 *
 * The codes are the plugin's own contract with the Client and with
 * {@link RESUME_NOTE}. Two of them decide whether an auto-resume is allowed at
 * all: `network.*` and `upstream.truncated` may auto-fire, `error` only with
 * `autoResumeOnError`, and `upstream.context-window` never — an overflow needs
 * compaction, and firing 继续 at it just overflows again.
 */
export function classifyInterrupt(event) {
  const data = event?.data;
  if (!data || typeof data !== 'object') return null;
  const type = event?.type;

  if (type === 'turn/end') {
    const reason = data.reason;
    const kind = typeof reason?.kind === 'string' ? reason.kind : undefined;
    // `completed` is a normal end; `cancelled`/`stop` is a human pressing stop,
    // and a running `goal` end is the driver's own business. None are ours.
    if (kind === undefined || kind === 'completed' || kind === 'cancelled' || kind === 'stop') return null;
    // WHO ended the turn decides whether it is ours to retry. The observed shapes
    // are `{"kind":"aborted","reason":{"kind":"user"}}` (a person pressed stop),
    // `...{"kind":"parent"}` (the driving parent went away) and
    // `...{"kind":"disposed"}` (the agent was torn down — a session was closed).
    // All three are deliberate, so none is a failure to retry: resuming them
    // would fight the human, and with `autoResumeOnError: true` it would fight
    // them on every single stop.
    const by = typeof reason?.reason?.kind === 'string' ? reason.reason.kind : undefined;
    if (kind === 'aborted' && (by === 'user' || by === 'parent' || by === 'disposed')) return null;
    if (kind === 'error') {
      const code = errorCodeOf(reason?.error ?? data.error ?? data.message?.error);
      return code === 'CONTEXT_WINDOW_EXCEEDED' ? 'upstream.context-window' : 'error';
    }
    // A length stop reaches this branch too — the harness records
    // `{"kind":"max-tokens"}` as a *turn/end* reason, not only as an
    // `assistant/message` finish chunk. Falling through to `upstream.aborted`
    // asked for `autoResumeOnError`, so with the default settings a truncated
    // turn never auto-resumed even though `resumeOnTruncation` was on: the
    // setting silently did nothing.
    if (kind === 'max-tokens' || kind === 'length') return 'upstream.truncated';
    return 'upstream.aborted';
  }

  if (type === 'assistant/message') {
    // A length stop is not an error — the request succeeded and the provider
    // simply stopped. Shape borrowed from dsh-command-context-trim's proven
    // reader: normalised `reason.kind`, or the raw adapter's `stopReason`.
    for (const entry of data.stream ?? []) {
      const chunk = entry?.chunk;
      if (chunk?.type !== 'finish') continue;
      if (chunk?.reason?.kind === 'max-tokens') return 'upstream.truncated';
      if (chunk?.reason?.kind === 'error') {
        const code = errorCodeOf(chunk.reason.error ?? chunk.error);
        return code === 'CONTEXT_WINDOW_EXCEEDED' ? 'upstream.context-window' : 'error';
      }
      if (chunk?.replayState?.response?.stopReason === 'length') return 'upstream.truncated';
    }
    // The turn completed, but the aggregate route picked a model that dumped raw
    // tool-call markup into its prose. Treat that as a failed turn so the plugin
    // asks for a clean re-answer (the retry may land on a different model).
    if (detectToolLeak(assistantTextOf(event))) return 'upstream.tool-leak';
    return null;
  }

  // agent/error mirror: the harness records the request failure itself.
  if (type === 'agent/error' || data.kind === 'request-error') {
    const code = errorCodeOf(data.error ?? data.failure ?? data);
    return code === 'CONTEXT_WINDOW_EXCEEDED' ? 'upstream.context-window' : 'error';
  }
  return null;
}

/** Codes that mean "the wire broke", as opposed to "the account/model refused". */
const NETWORK_CODES = new Set(['TRANSPORT', 'TIMEOUT', 'EMPTY_RESPONSE', 'SERVER', 'NETWORK', 'CONNECTION']);
/** Codes that must never be treated as a recoverable network fault. */
const REFUSAL_CODES = new Set([
  'AUTH', 'QUOTA', 'QUOTA_EXCEEDED', 'ACCOUNT_QUOTA', 'PERMISSION_DENIED',
  'MISSING_CREDENTIAL', 'INVALID_REQUEST', 'NOT_FOUND', 'ABORTED',
]);
/** Lower-cased fragments of transport failures in messages and raw codes. */
const NETWORK_TEXT = [
  'fetch failed', 'econnrefused', 'econnreset', 'etimedout', 'enotfound', 'eai_again',
  'epipe', 'econnaborted', 'socket hang up', 'network', 'tls', 'ssl', 'certificate',
  'proxy', 'dns', 'stream idle', 'idle timeout', 'premature close', 'terminated',
  'connection closed', 'connection reset', 'client is disposed', 'upstream connect error',
  'could not connect', 'unable to connect', 'connection refused', 'no connection',
  'networkerror', 'err_http', 'http_499', 'request aborted by network',
  // Connection-layer shapes a dropped/flapping link actually produces, added from
  // the failures observed in this machine's real logs. Deliberately limited to
  // unambiguous CONNECTION failures: a network drop does not always reach the
  // adapter-level errno text, and without these the failure was classified
  // `error` (needs the `autoResumeOnError` opt-in) so it never auto-resumed.
  //
  // Provider-side outcomes are deliberately NOT here — "temporarily overloaded",
  // "service unavailable", an empty generation — are not proof that OUR link
  // died, and treating them as transport would auto-retry (and re-bill) a failure
  // that repeating cannot fix. Those are covered instead by direct evidence: the
  // episode carries `browserOffline` when this machine actually lost its network.
  'unexpected eof', 'incomplete response', 'response ended prematurely',
  'upstream request timeout', 'read timeout', 'write timeout',
  'no route to host', 'network is unreachable', 'host unreachable',
  'temporary failure in name resolution', 'lookup timed out', 'getaddrinfo',
];

/**
 * A transport-flavoured error, and therefore worth an auto-resume.
 *
 * ⚠️ Deliberately conservative: refusal codes veto first, so an expired session
 * or an empty quota never burns retries. An HTTP 4xx is likewise the server
 * ANSWERING — no amount of waiting fixes an expired token — so it can never be a
 * transport fault even when the body mentions "network". An *unclassified*
 * message with no code at all counts as transport: that is what
 * `TypeError: fetch failed` looks like with no cause, which is the most common
 * real-world "network dropped".
 */
export function isTransportError(info) {
  if (!info) return false;
  const code = String(info.code ?? '').toUpperCase();
  if (REFUSAL_CODES.has(code)) return false;
  const status = Number(info.status);
  if (Number.isFinite(status) && status >= 400 && status < 500) return false;
  if (NETWORK_CODES.has(code)) return true;
  if (Number.isFinite(status) && status >= 500 && status < 600) return true;
  const text = errorText(info).toLowerCase();
  if (text === '') return code === '';
  return NETWORK_TEXT.some((needle) => text.includes(needle));
}

/** Best-effort error record from whatever shape the event carried. */
export function errorRecordOf(value) {
  if (value === undefined || value === null) return null;
  if (value instanceof Error) {
    return { message: value.message, code: typeof value.code === 'string' ? value.code : undefined, status: Number(value.status) || undefined };
  }
  if (typeof value !== 'object') return null;
  const nested = value.error && typeof value.error === 'object' ? value.error : undefined;
  const message =
    typeof value.message === 'string' ? value.message
      : typeof value.msg === 'string' ? value.msg
        : typeof nested?.message === 'string' ? nested.message
          : undefined;
  const rawCode = value.code ?? value.error_code ?? value.errorCode ?? nested?.code ?? value.type;
  const code = typeof rawCode === 'string' && rawCode !== '' ? rawCode : typeof rawCode === 'number' ? String(rawCode) : undefined;
  const status = Number(value.status ?? value.statusCode ?? value.response?.status ?? value.responseStatus);
  return {
    message,
    code,
    status: Number.isFinite(status) ? status : undefined,
    text: message ?? code ?? undefined,
  };
}

function errorText(info) {
  if (typeof info?.message === 'string') return info.message;
  if (typeof info?.text === 'string') return info.text;
  return '';
}

function errorCodeOf(value) {
  const record = errorRecordOf(value);
  return record?.code ? String(record.code).toUpperCase() : undefined;
}

/**
 * The failure carried by one event: structured first, then a keyword scan over
 * the serialised tail — adapters disagree about where the reason goes and a
 * dead stream often shows up as nothing but prose.
 */
export function extractFailure(event) {
  const data = event?.data ?? {};
  const direct = [
    data.reason?.error, data.error, data.failure, data.message?.error, data.message?.failure,
  ];
  for (const candidate of direct) {
    const record = errorRecordOf(candidate);
    if (record && (record.message || record.code)) return record;
  }
  let blob = '';
  try {
    blob = JSON.stringify(data)?.slice(-1800) ?? '';
  } catch {
    blob = '';
  }
  if (blob === '') return null;
  const lower = blob.toLowerCase();
  if (NETWORK_TEXT.some((needle) => lower.includes(needle))) {
    const found = /"(?:message|msg|error)"\s*:\s*"([^"]{1,200})"/.exec(blob);
    return { message: found?.[1] ?? 'transport failure', code: 'NETWORK' };
  }
  return null;
}

/** Finish-reason reader for `assistant/message`; `max-tokens` means a length stop. */
export function stopReasonOf(event) {
  for (const entry of event?.data?.stream ?? []) {
    const chunk = entry?.chunk;
    if (chunk?.type !== 'finish') continue;
    if (chunk?.reason?.kind === 'max-tokens') return 'max-tokens';
    if (chunk?.replayState?.response?.stopReason === 'length') return 'max-tokens';
  }
  return undefined;
}

/**
 * Raw tool-call / format markup that a model sometimes emits as PROSE instead of
 * as a real tool call. The harness's own `stripStrayToolMarkup` covers plural
 * `<tool_calls>` / `<function_calls>` / `<invoke>`, but NOT the single
 * `<tool_call>` / `<arg_key>` / `<arg_value>` shape an aggregate route can leak —
 * those reach the user verbatim (e.g. `<arg_key>description</arg_key><arg_value>…`
 * `</arg_value></tool_call>`). Catching them here lets the continue plugin ask for
 * a clean re-answer; on an aggregate route the retry lands on a different model.
 */
const TOOL_LEAK_MARKERS = Object.freeze([
  /<\s*\/?\s*arg_key\b[^>]*>/gi,
  /<\s*\/?\s*arg_value\b[^>]*>/gi,
  /<\s*\/?\s*tool_call\b[^>]*>/gi,
  /<\s*\/?\s*tool_calls\b[^>]*>/gi,
  /<\s*\/?\s*function_calls\b[^>]*>/gi,
  /<\s*\/?\s*invoke\b[^>]*>/gi,
  /<\s*\/?\s*parameter\b[^>]*>/gi,
  /<\s*\/?\s*tool_response\b[^>]*>/gi,
]);

/**
 * A CLOSING tool-ish tag is the tell. A model that merely *mentions* markup —
 * "the reply leaked `</tool_call>`" — is writing prose about it; the garbage
 * model emits the structure itself.
 */
const TOOL_LEAK_CLOSER = /<\s*\/\s*(?:arg_key|arg_value|tool_call|tool_calls|function_calls|invoke|parameter|tool_response)\s*>/i;

/**
 * Below this share of the reply, the markup is a citation inside an explanation,
 * not a leak: a real garbage answer is mostly markup, with almost no prose.
 * Without the ratio guard the plugin would "resume" its own diagnostic replies
 * about this very bug — an infinite loop of correcting a correct answer.
 */
const TOOL_LEAK_MIN_SHARE = 0.3;

/** Drop fenced blocks and inline code: quoted markup is documentation, not a leak. */
function stripQuotedCode(text) {
  return text
    .replace(/```[\s\S]*?```/g, '')
    .replace(/~~~[\s\S]*?~~~/g, '')
    .replace(/`[^`\n]*`/g, '');
}

/** Pull the prose text out of every shape an `assistant/message` event can carry. */
export function assistantTextOf(event) {
  const data = event?.data;
  if (!data || typeof data !== 'object') return '';
  const parts = [];
  const collectContent = (content) => {
    if (typeof content === 'string') {
      if (content) parts.push(content);
      return;
    }
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if ((block.type === 'text' || block.type === 'output_text') && typeof block.text === 'string') {
        parts.push(block.text);
      }
    }
  };
  collectContent(data.message?.content);
  collectContent(data.content);
  if (typeof data.text === 'string' && data.text) parts.push(data.text);
  for (const entry of data.stream ?? []) {
    const chunk = entry?.chunk ?? entry;
    if (!chunk || typeof chunk !== 'object') continue;
    if (typeof chunk.text === 'string') parts.push(chunk.text);
    if (typeof chunk.content === 'string') parts.push(chunk.content);
    if (typeof chunk.delta?.text === 'string') parts.push(chunk.delta.text);
  }
  return parts.join('\n');
}

/**
 * True when assistant prose IS raw tool-call markup, rather than prose that
 * happens to quote some.
 *
 * Three guards, each earned by a false positive that would otherwise turn this
 * into a loop: (1) fenced/inline code is stripped first, so documenting the bug
 * is not the bug; (2) a closing tag must appear — prose about markup usually
 * names the opener only; (3) the surviving markup must dominate the reply, which
 * is what a garbage model's output actually looks like.
 */
export function detectToolLeak(text) {
  if (typeof text !== 'string' || text.length === 0) return false;
  const body = stripQuotedCode(text).trim();
  if (body.length === 0) return false;
  if (!TOOL_LEAK_CLOSER.test(body)) return false;
  let markup = 0;
  for (const re of TOOL_LEAK_MARKERS) {
    re.lastIndex = 0;
    for (const match of body.matchAll(re)) markup += match[0].length;
  }
  if (markup === 0) return false;
  return markup / body.length >= TOOL_LEAK_MIN_SHARE;
}

// ── per-session state ───────────────────────────────────────────────────────

/**
 * Source kinds that count as a genuine intervention — someone actually spoke
 * for the model. Mirrors dsh-providers-hub's proven whitelist (its loop-recovery
 * comment walks the real词表 and why auto-injected notices are excluded): a
 * plugin that injects a notice every step would otherwise reset the resume
 * budget endlessly and make the cap meaningless.
 *
 * `undefined` is treated as intervention: an absent kind in practice means the
 * host's own direct user input, the strongest case.
 */
const INTERVENTION_SOURCE_KINDS = new Set([
  'user', 'goal', 'agent-message', 'subagent-settled', 'subagent-report', 'user-approval',
]);

/**
 * How often open episodes are re-examined. The probe itself retries inside a
 * pass, so this only bounds how long a recovered link stays unnoticed — small
 * enough to feel automatic, large enough to be free while genuinely offline.
 */
const SWEEP_INTERVAL_MS = 10000;

/**
 * How often the autocommit engine looks at every tracked repository.
 *
 * This is the "how often do we ASK", not the commit cadence: each repository
 * carries its own `nextDueAt`, decided by the adaptive interval, so a 30 s beat
 * over ten repositories is ten `git status` per half minute and at most one
 * commit every ten minutes. Raising it only makes the panel staler; lowering it
 * costs subprocesses.
 */
const AUTOCOMMIT_BEAT_MS = 30000;

/**
 * How many times one episode may ask the host to reopen its session.
 *
 * Bounded on purpose: reopening is cheap but not free (it reads and repairs the
 * log), and an unreopenable session must not turn the heartbeat into a retry
 * storm. Five attempts spread over the backoff is enough to outlive the boot
 * sequence — the measured failure was `agents.resume` refusing right after
 * mount, when the host had not finished wiring its own services.
 */
const WAKE_ATTEMPTS = 5;

function sessionIdOf(session) {
  if (typeof session === 'string') return session;
  const id = session?.id ?? session?.sessionId;
  return id === undefined || id === null ? undefined : String(id);
}

/** Live agents from the registry, tolerating an absent or throwing `list()`. */
function listAgents(scope) {
  try {
    const list = scope?.agents?.list?.();
    return Array.isArray(list) ? list.filter((agent) => agent !== null && agent !== undefined) : [];
  } catch {
    return [];
  }
}

/**
 * Inbox emptiness, read through the declared contract only.
 * `hasPending` is a loop-implementation detail; the public `Inbox` shape is the
 * two arrays (same equivalence dsh-providers-hub uses).
 */
function inboxHasPending(inbox) {
  if (!inbox || typeof inbox !== 'object') return false;
  const nextTurn = Array.isArray(inbox.nextTurn) ? inbox.nextTurn.length : 0;
  const nextStep = Array.isArray(inbox.nextStep) ? inbox.nextStep.length : 0;
  if (nextTurn + nextStep > 0) return true;
  return typeof inbox.hasPending === 'boolean' ? inbox.hasPending : false;
}

// ── connectivity probe ──────────────────────────────────────────────────────

/**
 * One reachability pass over the probe targets.
 *
 * `AbortSignal.timeout` is the whole point: without it a black-holed TCP
 * connection hangs on the OS timeout (~21 s on Windows) and the plugin looks
 * frozen. Attempts back off exponentially, because the first try after a drop
 * usually fails for a second or two even when the link is back.
 */
export async function probeOnce(options) {
  const urls = options.urls ?? [];
  const timeoutMs = options.timeoutMs ?? DEFAULTS.probeTimeoutMs;
  const retries = Math.max(1, options.retries ?? 1);
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const backoff = Math.max(50, options.backoffMs ?? DEFAULTS.probeBackoffMs);
  const backoffMax = Math.max(backoff, options.backoffMaxMs ?? DEFAULTS.probeBackoffMaxMs);
  const startedAt = now();
  let attempts = 0;
  let lastError;
  for (let attempt = 0; attempt < retries; attempt += 1) {
    for (const url of urls) {
      attempts += 1;
      try {
        const response = await fetch(url, {
          method: 'GET',
          redirect: 'manual',
          cache: 'no-store',
          signal: AbortSignal.timeout(timeoutMs),
        });
        // 2xx/3xx/4xx prove the wire works — the failure would have thrown.
        // A 5xx does NOT: a local TLS-terminating accelerator (or a captive
        // portal) answers with a server error of its own while the real link is
        // dead, and counting that as "reachable" is what let auto-resume burn its
        // entire budget during an outage.
        if (typeof response.status === 'number' && response.status >= 200 && response.status < 500) {
          return { ok: true, url, status: response.status, attempts, ms: now() - startedAt };
        }
        if (typeof response.status === 'number') {
          lastError = { status: response.status, message: `探测目标返回 ${response.status}（可能是本地代理/门户页）` };
        }
      } catch (error) {
        lastError = error;
      }
    }
    if (attempt + 1 < retries) {
      await sleep(Math.min(backoffMax, backoff * 2 ** attempt));
    }
  }
  return {
    ok: false,
    attempts,
    ms: now() - startedAt,
    lastError: errorRecordOf(lastError) ?? (lastError ? { message: String(lastError?.message ?? lastError) } : undefined),
  };
}

/**
 * One FAST reachability check — the heartbeat of the standing network monitor.
 *
 * Deliberately a different shape from `probeOnce`: every target is tried in
 * PARALLEL with a single attempt each, so a check costs at most one `timeoutMs`
 * no matter how many targets are configured. That difference is the whole point,
 * because this runs every 10 s forever. A sequential retry ladder costs up to
 * ~137 s per pass (5 retries x 3 targets x 4 s, plus ~75 s of backoff), and while
 * a pass was in flight the recovery gate early-returned on `state.probing` — so
 * the browser's "the link is back" edge was swallowed and the session stayed
 * stopped for minutes. The retry ladder is the right shape for a one-shot
 * verify-before-send; it is the wrong shape for a heartbeat.
 *
 * 2xx/3xx/4xx count as reachable: a 4xx means the wire worked (the failure would
 * have thrown). A 5xx does NOT — a local TLS-terminating proxy or a captive portal
 * answers with a server error of its own while the real link is down, and treating
 * that as "reachable" is what used to burn the auto-resume budget offline.
 * `AbortSignal.timeout` is what stops a black-holed TCP connection from hanging on
 * the OS timeout (~21 s on Windows).
 *
 * Zero configured targets is reported as reachable rather than unreachable: the
 * probe is a *gate*, so an unconfigured probe must not wedge the feature shut.
 */
export async function probeReachable(options = {}) {
  const urls = (options.urls ?? []).filter((url) => typeof url === 'string' && url !== '');
  const timeoutMs = Math.max(200, options.timeoutMs ?? DEFAULTS.probeTimeoutMs);
  const now = options.now ?? Date.now;
  const doFetch = options.fetchImpl ?? fetch;
  const startedAt = now();
  if (urls.length === 0) return { ok: true, url: null, status: 0, attempts: 0, ms: 0, skipped: true };

  // Settle on the FIRST success rather than awaiting every target. `Promise.all`
  // would make each check cost the SLOWEST target — a black-holed connection
  // would burn the full `timeoutMs` on every heartbeat even though another target
  // answered in 20 ms, and the whole point of the fast check is that it is fast.
  // When nothing succeeds we still wait for all of them, because only then does
  // the last error tell us why.
  return await new Promise((resolve) => {
    let settled = false;
    let failed = 0;
    let lastError;
    const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
    const giveUp = () => {
      failed += 1;
      if (failed < urls.length) return;
      finish({
        ok: false,
        attempts: urls.length,
        ms: now() - startedAt,
        lastError: errorRecordOf(lastError) ?? (lastError ? { message: String(lastError?.message ?? lastError) } : undefined),
      });
    };
    for (const url of urls) {
      // Started synchronously in the loop so every target is in flight together,
      // and wrapped so a transport that throws BEFORE returning a promise (a bad
      // global `fetch`, a stub) counts as a failed target instead of rejecting the
      // whole check and taking the heartbeat's caller down with it.
      let request;
      try {
        request = doFetch(url, {
          method: 'GET',
          redirect: 'manual',
          cache: 'no-store',
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        lastError = error;
        giveUp();
        continue;
      }
      Promise.resolve(request).then(
        (response) => {
          // Only a 2xx/3xx/4xx is evidence that the wire works. A resolved fetch
          // with no status is not evidence of anything, and a 5xx is evidence of
          // the OPPOSITE here: a local accelerator answers 502/503 while the real
          // upstream is unreachable, and a captive portal answers its own error
          // page. Reading either as "reachable" is exactly what let the offline
          // retry storm burn the whole auto-resume budget (the reported bug).
          const status = response?.status;
          if (typeof status === 'number' && status >= 200 && status < 500) {
            finish({ ok: true, url, status, attempts: urls.length, ms: now() - startedAt });
          } else {
            if (typeof status === 'number') {
              lastError = { status, message: `探测目标返回 ${status}（可能是本地代理/门户页）` };
            }
            giveUp();
          }
        },
        (error) => { lastError = error; giveUp(); },
      );
    }
  });
}

/**
 * Watchdog for a pass that outlives its own budget (a stalled DNS lookup is not
 * always interruptible). `watchProbe` resolves to a failure object when that
 * happens, so a hung probe never takes the resume timer down with it.
 */
export function watchProbe(pass, extraMs, now = Date.now) {
  const budget = Math.max(0, extraMs ?? 0);
  const ceiling = budget + 1500;
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ ok: false, timeout: true, attempts: 0, ms: now() - budget }), ceiling);
    pass.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); resolve({ ok: false, error: String(error?.message ?? error), attempts: 0, ms: 0 }); },
    );
  });
}

export function probeBudgetMs(config) {
  const targets = Math.max(1, config.probeUrls.length);
  const backoff = Math.max(50, config.probeBackoffMs);
  let backoffTotal = 0;
  for (let attempt = 0; attempt < Math.max(1, config.probeRetries); attempt += 1) {
    backoffTotal += Math.min(config.probeBackoffMaxMs, backoff * 2 ** attempt);
  }
  return config.probeRetries * targets * config.probeTimeoutMs + backoffTotal + 2000;
}

/**
 * The resume decision core. No cordis, no timers it owns, no transport: every
 * external action arrives through injected callbacks, so the whole state machine
 * is testable against a virtual clock.
 *
 * Safety rules, each traceable to a line of code:
 *  - one episode, one verdict: a second failure inside the same turn is ignored
 *    while `episodeSeq` still matches;
 *  - a genuine intervention (human or goal input) clears the episode *and* the
 *    budget, so a person taking over always refills the auto-resume allowance;
 *  - auto-resume requires: `autoResume` on, the reason allowed, budget left, no
 *    pending inbox, agent idle, network up, and the gap since the last resume;
 *  - the probe runs *before* the delay is armed, so the countdown the UI shows
 *    starts from a link that was just proven alive;
 *  - a failed probe is retried by `sweep()` on the host's timer, because a link
 *    that comes back emits no event anywhere — parking on a "recovered" edge
 *    would wait forever.
 */
// ── startup recovery: rebuild a lost episode from the session log ────────────
//
// Why this exists: every other resume path in this plugin needs a live agent.
// When the process dies mid-turn there is no agent, no in-memory episode and no
// event — so after a restart nothing would ever notice the unfinished work. The
// only surviving evidence is the session log on disk, and the only reliable
// signature is a turn that was never closed. (The harness reaches the same
// conclusion from `interruptedTurnClosers` in dsh-session, which appends
// synthetic `interrupted` closers when `agents.resume` reopens such a log.)

/** zstd frame magic. Logs are appended as whole frames, so the newest events are in the LAST frames. */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
/** Log file names, newest format first — the same list dsh-archived-digest reads. */
export const SESSION_LOG_NAMES = Object.freeze(['session.jsonl.zstd', 'session.v4.jsonl.zstd']);

/** Every offset where a zstd frame could start. */
function magicOffsets(buf) {
  const offsets = [];
  let at = buf.indexOf(ZSTD_MAGIC, 0);
  while (at !== -1) {
    offsets.push(at);
    at = buf.indexOf(ZSTD_MAGIC, at + 4);
  }
  return offsets;
}

/**
 * True when these decoded lines contain a real turn boundary event.
 *
 * Only the head of the line counts: every event this log holds starts with
 * `{"type":"…`, so a payload that quotes `"turn/end"` deeper in the JSON is not
 * a boundary. Getting this wrong is not theoretical — it stopped the tail search
 * one frame early on a live session whose assistant message mentioned the word.
 */
function isTurnBoundaryLine(chunk) {
  for (const line of chunk) {
    if (line.startsWith('{"type":"turn/start"') || line.startsWith('{"type":"turn/end"')) return true;
  }
  return false;
}

/**
 * Decode the tail of a multi-frame zstd session log.
 *
 * Reading backwards from the newest frame is what keeps this cheap: a 3 MB log
 * is thousands of frames, but the answer usually sits in the last one or two.
 * Decoding stops at the first turn boundary, because that boundary is the
 * question being asked — anything older cannot change the verdict.
 *
 * A magic-byte match inside a compressed payload is a false positive, so each
 * slice is decoded and validated, widening the window on failure. A bad slice
 * must never swallow the boundary that precedes a real frame.
 *
 * @returns raw JSONL text of the tail, or '' when unreadable.
 */
export function decodeZstdTail(buf, options = {}) {
  const minLines = Number.isFinite(options.minLines) ? options.minLines : 4;
  const maxFrames = Number.isFinite(options.maxFrames) ? options.maxFrames : 64;
  /**
   * Absolute frame ceiling, independent of `maxFrames`.
   *
   * `maxFrames` is a preference, not a limit: the question this reader answers
   * is "did the TURN end", and a turn boundary is only in the window if the
   * turn was short. Measured failure: a session whose last turn had been running
   * for many steps kept its `turn/start` more than 64 frames back, so the window
   * held 110 events and ZERO boundaries — `classifyRecovery` then said "nothing
   * to resume" and the boot scan skipped exactly the sessions that had lost the
   * most work. The longer the turn, the more reliably it was skipped.
   */
  const hardMaxFrames = Number.isFinite(options.hardMaxFrames) ? options.hardMaxFrames : 4096;
  /**
   * Byte budget for the widened search, so a pathological log cannot turn the
   * boot scan into a multi-minute decompression job.
   */
  const maxBytes = Number.isFinite(options.maxBytes) ? options.maxBytes : 8 * 1024 * 1024;
  if (!Buffer.isBuffer(buf) || buf.length === 0) return '';
  if (buf.indexOf(ZSTD_MAGIC) === -1) return '';
  const offsets = magicOffsets(buf);
  const parts = [];
  let lines = 0;
  let frames = 0;
  let bytes = 0;
  let boundary = false;
  let misses = 0;
  for (let i = offsets.length - 1; i >= 0 && frames < hardMaxFrames && bytes < maxBytes; i -= 1) {
    const start = offsets[i];
    let decoded = null;
    for (let j = i + 1; j <= offsets.length; j += 1) {
      const stop = j < offsets.length ? offsets[j] : buf.length;
      if (stop <= start) continue;
      try {
        decoded = zstdDecompressSync(buf.subarray(start, stop)).toString('utf8');
        break;
      } catch {
        /* false positive or truncated frame: widen the window */
      }
    }
    if (decoded === null) {
      // An unreadable slice is either the writer dying mid-frame (the crash this
      // scan exists for) or a false magic-byte match. Neither is a reason to stop
      // searching: the boundary we need is usually OLDER, and aborting here would
      // answer "no interruption" for a log that was cut off mid-turn.
      misses += 1;
      if (misses > 64) break;
      continue;
    }
    parts.unshift(decoded);
    frames += 1;
    bytes += decoded.length;
    const chunk = decoded.split('\n');
    lines += chunk.filter((line) => line.trim() !== '').length;
    // Incremental, not `parts.join('')` per frame: joining the growing tail on
    // every iteration is quadratic, which made a widened search take minutes
    // instead of milliseconds.
    //
    // The boundary test reads the line's HEAD (`{"type":"turn/…`), not whether the
    // text merely mentions it: a tool result or an assistant message that quotes
    // `turn/end` turned a substring search into a boundary, the search stopped
    // immediately, and `classifyRecovery` then saw a tail with no boundary at all
    // and answered "nothing to resume" — the very bug this widening was for.
    if (boundary === false) boundary = isTurnBoundaryLine(chunk);
    // Without a boundary the window cannot answer the question, so a spent soft
    // budget is not a reason to stop — keep widening towards `hardMaxFrames`.
    if (boundary && (lines >= minLines || frames >= maxFrames)) break;
  }
  return parts.join('');
}

/** Read + decode one session log's tail. Never throws: recovery must not break boot. */
export function readSessionLogTail(file, options = {}) {
  try {
    return decodeZstdTail(readFileSync(file), options);
  } catch {
    return '';
  }
}

/**
 * Read only the FIRST frame of one session log (its creation header, which
 * carries `agentPreset`). Node's zstdDecompressSync stops after the first
 * concatenated frame, so a multi-megabyte log costs no more than its header
 * frame. Never throws: recovery must not break boot.
 */
export function readSessionLogHead(file) {
  try {
    const buf = readFileSync(file);
    const at = buf.indexOf(ZSTD_MAGIC);
    if (at === -1) return '';
    return zstdDecompressSync(buf.subarray(at)).toString('utf8');
  } catch {
    return '';
  }
}

/** Parse JSONL defensively: a bad line is skipped, never fatal. */
export function parseLogLines(text) {
  const events = [];
  for (const line of String(text ?? '').split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === 'object') events.push(parsed);
    } catch {
      /* a torn final line is expected on a crashed writer */
    }
  }
  return events;
}

/** Where sessions live: `$DSH_HOME`, else `~/.dsh`. */
export function resolveSessionHome(env = process.env) {
  const fromEnv = env !== null && env !== undefined && typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : '';
  if (fromEnv !== '') return fromEnv;
  try {
    return join(homedir(), '.dsh');
  } catch {
    return null;
  }
}

/**
 * Session logs touched inside the window, newest first.
 *
 * Sorted by last activity because the caller caps how many it will wake, and the
 * most recently interrupted session is the one the person is waiting on.
 */
export function listRecentSessionLogs(home, options = {}) {
  const withinMs = Number.isFinite(options.withinMs) ? options.withinMs : DEFAULTS.startupResumeWithinMs;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const found = [];
  if (typeof home !== 'string' || home === '') return found;
  let projects;
  try {
    projects = readdirSync(join(home, 'sessions'), { withFileTypes: true });
  } catch {
    return found;
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    const projectDir = join(home, 'sessions', project.name);
    let sessions;
    try {
      sessions = readdirSync(projectDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const session of sessions) {
      if (!session.isDirectory()) continue;
      const dir = join(projectDir, session.name);
      // The names are alternatives for one log, so the first that exists wins.
      let hit = null;
      for (const name of SESSION_LOG_NAMES) {
        try {
          const stat = statSync(join(dir, name));
          if (stat.isFile()) {
            hit = { file: join(dir, name), mtimeMs: stat.mtimeMs };
            break;
          }
        } catch {
          /* try the next name */
        }
      }
      if (hit === null) continue;
      if (now - hit.mtimeMs > withinMs) continue;
      found.push({ sessionId: session.name, project: project.name, ...hit });
    }
  }
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/**
 * The agent preset one interrupted session was last running under.
 *
 * The startup scan decides how to wake a session before the host's preset
 * registry has necessarily finished eager-loading every preset row. It must not
 * wake a session while its OWN preset is still absent, or still marked broken:
 * the resumed agent binds to that generation and loses its whole preset tool
 * layer (subagent/read/sh …) when the generation is later replaced. The
 * session's log names that preset in `session.agentPreset`; later
 * `agent-preset/selected` events override it. Returns undefined when the log
 * names none, in which case only the old "registry is non-empty" gate applies.
 *
 * Pure and defensive: recovery must never break boot. Never throws.
 */
export function presetOfSession(events, entry) {
  let preset;
  try {
    for (const event of Array.isArray(events) ? events : []) {
      if (event === null || typeof event !== 'object') continue;
      if (event.type === 'session' && typeof event.agentPreset === 'string' && event.agentPreset.trim() !== '') {
        preset = event.agentPreset.trim();
      }
      if (event.type === 'agent-preset/selected' && typeof event.data?.agentPreset === 'string' && event.data.agentPreset.trim() !== '') {
        preset = event.data.agentPreset.trim();
      }
    }
  } catch {
    /* malformed event: fall through to the entry hint */
  }
  if (preset !== undefined) return preset;
  if (typeof entry?.agentPreset === 'string' && entry.agentPreset.trim() !== '') return entry.agentPreset.trim();
  return undefined;
}

/**
 * Decide whether one session's log ended in an interruption worth resuming.
 *
 * Pure, so the whole rule set is testable without a filesystem or a host.
 * `null` means "leave it alone": a completed turn, a turn a person stopped, a
 * deliberate teardown, or a log that never ran a turn.
 *
 * @returns `{ reason, event }` where `reason` is a classifyInterrupt code, or
 *   `'process.exit'` for an unclosed turn.
 */
export function classifyRecovery(events) {
  if (!Array.isArray(events) || events.length === 0) return null;
  let lastStart = -1;
  let lastEnd = -1;
  for (let i = 0; i < events.length; i += 1) {
    const type = events[i]?.type;
    if (type === 'turn/start') lastStart = i;
    else if (type === 'turn/end') lastEnd = i;
  }
  // A turn that opened and never closed is the signature of a process that died
  // while it was still running. This is exactly the condition the harness calls
  // `interrupted` when it repairs the log on resume.
  if (lastStart > lastEnd) return { reason: 'process.exit', event: events[lastStart] };
  if (lastEnd === -1) return null;
  const endKind = events[lastEnd]?.data?.reason?.kind;
  // `interrupted` never comes from the live loop — it is the closer the HARNESS
  // writes for itself (`openTurnClosers(events, {kind:'interrupted'})`, reached
  // through `interruptedTurnClosers` when `agents.resume` repairs an orphan turn).
  // Finding it in a log at startup therefore means "a previous process was cut off
  // mid-turn, and something has already closed the turn on its behalf" — the same
  // promise as a crash, so it maps to the same code.
  //
  // Without this it fell through to `classifyInterrupt`, which cannot know what
  // an unknown kind means and reports `upstream.aborted`; that code asks for
  // `autoResumeOnError` (off by default), so such a session was silently never
  // resumed. Worse, it was PERMANENTLY un-resumable: a single attempt at repairing
  // the log writes exactly the closer that disqualifies it from every later scan.
  // Measured on this machine before the fix: a 36-minute-old session sitting at
  // `end={"kind":"interrupted"}` was classified `upstream.aborted` and skipped.
  if (endKind === 'interrupted') return { reason: 'host.exit', event: events[lastEnd] };
  const reason = classifyInterrupt(events[lastEnd]);
  if (reason === null) {
    // ⚠️ A GRACEFUL host shutdown does NOT leave an open turn. `AgentLoop.cancel`
    // is called with `{kind:'disposed'}` on teardown, which closes the running
    // turn and records `{"kind":"aborted","reason":{"kind":"disposed"}}`. So the
    // unclosed-turn test above misses exactly the case the user asked for
    // ("电脑关机、dsh 宿主关闭后要自动接上") — the turn looks closed, but it was
    // closed BY the shutdown, not by the work finishing.
    //
    // `classifyInterrupt` refuses `disposed` on purpose, because on the LIVE path
    // a teardown is deliberate and retrying it would fight the user. At STARTUP
    // the meaning inverts: we are looking at a log from a previous process, and
    // that cause is the fingerprint of the host going away mid-turn.
    const abortCause = events[lastEnd]?.data?.reason?.reason?.kind;
    if (events[lastEnd]?.data?.reason?.kind === 'aborted' && abortCause === 'disposed') {
      return { reason: 'host.exit', event: events[lastEnd] };
    }
    return null;
  }
  // A transport failure is the case this scan exists for: "the session died
  // because the link died" has to resume once the link is back, with no extra
  // opt-in. classifyInterrupt reports a generic `error` for every failure
  // because the LIVE path must stay conservative — there, an unclassified error
  // may be an exhausted quota, and retrying that burns money. The log carries
  // the raw error, so a wire failure can be told apart from a refusal and mapped
  // onto the probe-gated `network.down`, which waits for the link instead of
  // firing blind.
  if (reason === 'error') {
    const raw = events[lastEnd]?.data;
    const record = errorRecordOf(raw?.reason?.error ?? raw?.error ?? raw?.message?.error);
    if (isTransportError(record)) return { reason: 'network.down', event: events[lastEnd] };
  }
  return { reason, event: events[lastEnd] };
}

/**
 * Run the startup scan and feed each interrupted session into the scheduler.
 *
 * Every dependency is injectable so the whole path is testable: `listLogs`,
 * `readTail`, `resolveAgent` and `wake` are replaced in tests, and the real ones
 * read the disk and call `agents.resume`.
 *
 * @returns a summary of what was seen and done, for the log line and the tests.
 */
export async function recoverInterruptedSessions(deps = {}) {
  const config = deps.config ?? DEFAULTS;
  const core = deps.core;
  const log = deps.log;
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const listLogs = deps.listLogs ?? listRecentSessionLogs;
  const readTail = deps.readTail ?? readSessionLogTail;
  const resolveAgent = deps.resolveAgent ?? (() => undefined);
  const wake = deps.wake;
  /** Injectable so the readiness gate and the watchdog are testable off the clock. */
  const sleep = typeof deps.sleep === 'function'
    ? deps.sleep
    : (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
  /**
   * Gate that must pass before a wake. In production it waits for the preset
   * registry, because waking before the preset's rows are mounted produces an
   * agent whose tool layer is empty forever (see `startupWakeDelayMs`).
   * Fail-open by contract: recovery is a convenience, never a boot dependency.
   */
  const isReady = deps.isReady;
  /** Reads the woken session's tool count back from its log; observation only. */
  const watchTools = deps.watchTools;
  const summary = { scanned: 0, resumed: 0, woken: 0, skipped: [], items: [] };
  if (core === undefined || core === null) return summary;
  // Startup recovery is an automatic resume, so it obeys the auto-resume switch.
  if (config.startupResume !== true || config.autoResume !== true) return summary;
  const home = deps.home !== undefined ? deps.home : resolveSessionHome(deps.env);
  if (typeof home !== 'string' || home === '') {
    summary.skipped.push('no-home');
    return summary;
  }
  const limit = Math.max(0, Number(config.startupResumeLimit) || 0);
  const logs = listLogs(home, { withinMs: config.startupResumeWithinMs, now: now() });
  summary.scanned = logs.length;
  /**
   * ⚠️ No early `break` on the slot count any more.
   *
   * This loop used to stop at `summary.resumed >= limit`, and the episode was
   * only seeded AFTER that point. With this machine's `startupResumeLimit: 1`
   * (a deliberate 2026-12-05 concurrency brake) that meant every boot classified
   * exactly one session: the rest were never even read, never got an episode, and
   * `sweep()` — which only walks `this.sessions` — could never rediscover them.
   * They stayed dead until a person opened them by hand. That is precisely the
   * reported "only some sessions continue after a restart".
   *
   * The slot count still exists, but it now bounds WAKES, not CLASSIFICATION:
   * every interrupted session is seeded (so it is never stranded), at most
   * `limit` are woken immediately, and the remainder are handed to the scheduler
   * as a deferred queue that `sweep()` pumps one at a time. Coverage becomes
   * "all", while concurrency stays at one wake per sweep beat — the brake the
   * old knob was really trying to buy, without throwing the other sessions away.
   */
  for (const entry of logs) {
    const agent = resolveAgent(entry.sessionId);
    // Someone is already driving this session — the GUI may have reopened it
    // first, and racing that would start a second turn in the same log.
    if (agent !== undefined && agent !== null && String(agent.status ?? '').toLowerCase() === 'running') {
      summary.skipped.push(entry.sessionId);
      continue;
    }
    let verdict = null;
    try {
      verdict = classifyRecovery(parseLogLines(readTail(entry.file, { minLines: 4 })));
    } catch {
      verdict = null;
    }
    if (verdict === null) continue;
    /**
     * Only a recovery the POLICY would actually attempt may consume a slot.
     *
     * Measured on this machine: the three newest verdicts were all `error` (a
     * harness bug and a model-switch compaction failure), and policy refuses those
     * with the default `autoResumeOnError: false`. Whether a crashed session
     * continued therefore depended on how many un-resumable-looking logs happened
     * to be newer than it. A refused verdict is still seeded (so its pill shows),
     * but it never counts against the wake budget.
     */
    const counted = typeof core.reasonAllowed === 'function' ? core.reasonAllowed(verdict.reason) === true : true;
    /**
     * One record per recovered episode, carrying what actually happened next.
     *
     * This exists because the failure it was written for was invisible: the scan
     * ran, classified and seeded, `agents.resume` threw, and the only trace was a
     * `ctx.logger.info` line that this host never persists. "Did the boot scan do
     * its job" has to be answerable from `/list` afterwards, not by re-reading
     * code and guessing.
     */
    const item = { sessionId: entry.sessionId, reason: verdict.reason, allowed: counted, woken: false, error: null };
    summary.items.push(item);
    // Seed the episode BEFORE waking: the delay, budget, probe and gap rules are
    // already implemented there, so recovery reuses them instead of inventing a
    // second, subtly different send path.
    // Queue FIRST, then seed: seeding runs `evaluate`, which finds no agent and
    // calls `revive`, and `revive` refuses anything already waiting in the queue.
    // Registering the intent before the side effect is what keeps a boot from
    // waking every interrupted session at once.
    if (typeof core.deferStartupWake === 'function') core.deferStartupWake(entry.sessionId);
    core.observeInterrupt(entry.sessionId, verdict.reason, {
      recovered: true,
      fromLog: entry.project,
      at: entry.mtimeMs,
    }, undefined);
    if (log !== undefined && (config.verbose === true || verdict.reason === 'process.exit')) {
      log.info(`${NS}: 启动恢复 ${entry.sessionId}（${verdict.reason}，最后活动 ${new Date(entry.mtimeMs).toISOString()}）`);
    }
    if (agent !== undefined && agent !== null) {
      item.error = 'already-owned';
      continue;
    }
    // A refused episode keeps its pill and nothing else: reopening a session the
    // policy will never send to would cost a background agent and a second chance
    // to race the person using it, without ever producing a resume.
    if (counted !== true) {
      item.error = 'policy';
      continue;
    }
    if (typeof wake !== 'function') {
      item.error = 'no-wake';
      continue;
    }
    // Slot budget for IMMEDIATE wakes. Everything past it keeps its episode and
    // is pumped later by `sweep()` (one per beat), so a boot never opens more
    // agents at once than this machine can carry — but nothing is dropped.
    if (summary.resumed >= limit) {
      summary.deferred = (summary.deferred ?? 0) + 1;
      item.error = 'deferred';
      if (log !== undefined && config.verbose === true) {
        log.info(`${NS}: 启动恢复 ${entry.sessionId} 已种下，排到后台逐个唤醒（超出本次立即唤醒上限 ${limit}）`);
      }
      continue;
    }
    summary.resumed += 1;
    // This one is woken NOW, so take it back out of the staggered queue.
    if (typeof core.cancelStartupWake === 'function') core.cancelStartupWake(entry.sessionId);
    if (typeof isReady === 'function') {
      // Never let the gate itself abort a recovery that was already classified.
      try { await isReady(entry); } catch { /* fail-open */ }
    }
    try {
      await wake(entry.sessionId);
      summary.woken += 1;
      item.woken = true;
      if (typeof watchTools === 'function') {
        // The failure this watches for is silent: the session runs, the model
        // answers, and every tool call says "unknown tool". Reading the tool
        // count back is the only way to tell it from a healthy resume.
        try {
          const report = await watchTools(entry);
          if (report !== null && report !== undefined) {
            item.tools = report.tools;
            item.toolWarning = report.warning ?? null;
            if (report.warning !== null && report.warning !== undefined) {
              log?.warn?.(`${NS}: ${entry.sessionId} ${report.warning}`);
            }
          }
        } catch { /* an observation must never fail a recovery */ }
      }
    } catch (error) {
      // A session that cannot be reopened still keeps its seeded episode, so
      // opening it by hand later still resumes it. The retry is already owned by
      // the scheduler: seeding the episode went through `evaluate`, which asks
      // `revive` for exactly this case and keeps asking on its own schedule — so
      // a second request from here would be a duplicate (and would reopen sessions
      // the policy refuses, which is worse than a duplicate).
      summary.skipped.push(entry.sessionId);
      item.error = String(error?.message ?? error);
      if (log !== undefined) log.info(`${NS}: 无法唤醒 ${entry.sessionId}：${error?.message ?? error}`);
    }
  }
  return summary;
}

export class LoopResumeScheduler {
  constructor(options) {
    this.config = options.config;
    this.probe = options.probe;
    this.deliver = options.deliver;
    this.now = options.now ?? Date.now;
    /**
     * Timer triple, injectable so the state machine is testable against a virtual
     * clock. Production passes nothing and gets the globals.
     */
    this.setTimeout = options.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimeout = options.clearTimeout ?? ((handle) => clearTimeout(handle));
    this.log = options.log ?? { info() {}, warn() {} };
    /** @type {(id: string) => any} */
    this.resolveAgent = options.resolveAgent;
    /**
     * Reopen a session that has no live agent — `agents.resume({resumeSessionId})`
     * in production. Optional: without it the plugin still resumes sessions that
     * are already open, and a closed one simply keeps its episode.
     */
    this.wake = options.wake;
    this.sessions = new Map();
    /**
     * session id → the Promise of the send currently in flight for it.
     *
     * A Map rather than a Set because a MANUAL click that arrives while an
     * automatic send is in flight waits for it instead of being discarded (see
     * `deliverResume`): the click needs something to await. An automatic second
     * attempt still treats presence as "do not double send".
     */
    this.pending = new Map();
    /**
     * Sessions the boot scan seeded but did NOT wake, because the immediate-wake
     * slot budget was already spent.
     *
     * They are not lost: each holds a live episode, and `sweep()` promotes one of
     * them per beat. That is what lets `startupResumeLimit` be a CONCURRENCY brake
     * (never open more agents at once than the machine can carry) instead of a
     * COVERAGE cap (silently abandon every session past the first N).
     */
    this.startupQueue = [];
    /**
     * Whether the boot scan's preset-registry gate is still closed.
     *
     * Defaults OPEN: a bare scheduler (tests, a host with no boot scan) must be
     * able to reopen sessions. The startup scan closes it synchronously before it
     * awaits anything, and opens it again in `finally`, so the only window in which
     * it is closed is exactly the window in which the profile is still mounting.
     */
    this.startupGateClosed = false;
    this.disposed = false;
    this.networkDown = false;
    this.lastProbe = null;
    /**
     * Standing connectivity state, refreshed by `checkNetwork()` every
     * `netCheckIntervalMs` whether or not any session is waiting.
     *
     * Keeping this continuously — instead of only while an episode happens to be
     * pending — is what makes the plugin able to answer "can we reach the internet
     * right now?". That answer decides whether a resume may go out, and the
     * `false -> true` edge is what wakes sessions after a WiFi reconnect.
     *
     * `reachable: null` means "not measured yet", which is deliberately distinct
     * from `false` ("measured, and it is down") so the first check is a real edge.
     */
    this.net = { reachable: null, at: 0, via: null, detail: null, checks: 0, failures: 0, downAt: 0, proof: 0 };
    /** In-flight check, shared by every caller (see `checkNetwork`). */
    this.netChecking = null;
    /** In-flight probe pass shared by every session (see `runProbe`). */
    this.probePass = undefined;
    /**
     * The boot scan's outcome, published as soon as the scan starts and replaced
     * with the real summary when it finishes (see `apply`).
     *
     * It lives on the scheduler because this host persists no plugin logs, so a
     * silent failure here is otherwise unrecoverable after the fact: "the scan
     * ran, classified two sessions, could not reopen either" was known only to a
     * logger nobody can read.
     */
    this.startup = null;
  }

  state(sessionId) {
    let state = this.sessions.get(sessionId);
    if (state === undefined) {
      state = {
        stopped: false, reason: null, detail: null, episodeSeq: null,
        attempts: 0, armed: false, resumeAt: 0, probing: false, lastResumeAt: 0,
        lastError: null, timer: null,
        /**
         * The network measurement that authorised the last attempt (`net.proof`).
         *
         * An attempt must rest on evidence that did NOT exist when the previous
         * attempt failed. `lastProbeFresh()` alone only asks "was there a recent
         * success", so a single lucky answer — a captive portal, an accelerator
         * serving its own page, a reachable second target while the model host is
         * dead — authorised attempt after attempt until the budget ran out.
         *
         * A monotone counter, not `net.at`: two checks can share a millisecond.
         */
        attemptProof: null,
        /** When the last resume was actually delivered (successful send only). */
        lastDeliveryAt: 0,
        /** Consecutive resumes that died inside `quickFailMs`; drives the backoff. */
        failStreak: 0,
        /** No attempt before this timestamp: the hold after a quick failure. */
        retryNotBefore: 0,
        /**
         * Reopening attempts for a session nothing is driving.
         *
         * An episode on a session with no agent has no turn to watch, so no
         * `agent/status` edge can ever arrive: the state machine is sound but
         * unreachable, and the session sits stopped forever. That is a measured
         * production failure — after a host restart the startup scan classified
         * and seeded two sessions, `agents.resume` failed (the host is still
         * wired up at mount time), and nothing ever tried again, so both stayed
         * dead until a person typed 「继续」 by hand.
         */
        wakeAt: 0,
        wakeTries: 0,
        wakeError: null,
        reviving: false,
        /**
         * Whether THIS MACHINE reported itself offline at the moment the episode
         * started. It is the discriminator the manual-stop rule needs: a genuine
         * input-bar stop arrives while the browser is online, whereas a WiFi drop
         * makes the browser say it is offline. Without it, an error-shaped failure
         * that happens to look like a stop could not be told apart from one.
         */
        browserOffline: false,
      };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  /** `turn/end` / `assistant/message` / `agent/error` for one session. */
  observeInterrupt(sessionId, reason, detail, seq) {
    if (this.disposed) return;
    const state = this.state(sessionId);
    if (state.episodeSeq !== null && seq !== undefined && seq === state.episodeSeq) return;
    // ── did the resume we just sent die on arrival? ───────────────────────────
    // `lastDeliveryAt` is stamped only on a successful send, so this compares the
    // new failure against OUR OWN attempt. A turn that dies inside `quickFailMs`
    // never had a fair chance: what failed is the wire, and the attempt says
    // nothing about the endpoint's health.
    //
    // This is the fix for 「明明断网，仍然连续进行重试，耗尽次数，然后再重新联网时
    // 因为次数耗尽导致无法接续」. Two things were wrong. The budget was spent on
    // attempts that could not work (a down link that still answered a probe); and
    // once spent it stayed spent, because only a human or a proven recovery cleared
    // it. So: hand the attempt back, and hold the next one with a doubling backoff,
    // which also stops the retry storm itself. The hold matters as much as the
    // refund — a link that keeps answering a probe must not be hammered every 2 s.
    const quickFail = state.lastDeliveryAt > 0
      && this.now() - state.lastDeliveryAt <= this.config.quickFailMs;
    const networkCaused = typeof reason === 'string' && reason.startsWith('network.');
    if (quickFail && networkCaused) {
      if (state.attempts > 0) state.attempts -= 1;
      state.failStreak += 1;
      const hold = this.retryBackoff(state.failStreak);
      state.retryNotBefore = this.now() + hold;
      this.log.warn(`${NS}: ${sessionId} 续跑刚发出就又失败（${detail?.message ?? reason}），归还本次次数，${hold}ms 后再试`);
    } else if (state.failStreak > 0) {
      // It failed late (or for a reason that is not the link), so the wire did carry
      // a turn for a while: the strike series is over.
      state.failStreak = 0;
      state.retryNotBefore = 0;
    }
    state.stopped = true;
    state.reason = reason;
    state.detail = detail ?? null;
    state.episodeSeq = seq ?? null;
    state.armed = false;
    // A NEW episode earns a fresh set of reopen attempts: the previous ones were
    // spent on a different interruption, and a session that could not be reopened
    // five minutes ago may be reopenable now.
    state.wakeTries = 0;
    state.wakeAt = 0;
    if (state.timer !== null) { this.clearTimeout(state.timer); state.timer = null; }
    if (this.config.verbose) this.log.info(`${NS}: ${sessionId} 记录中断 ${reason}${detail?.message ? `（${detail.message}）` : ''}`);
    // A transport-shaped failure is first-hand evidence that the link may be down
    // RIGHT NOW, and that outranks a check that answered a second earlier. Without
    // this, the standing monitor's last success would authorise an immediate send
    // straight back into the dead link, burning the auto budget on retries that
    // cannot work. Invalidating forces one verify-before-send.
    if (reason === 'network.down' || reason === 'network.stream') this.lastProbe = null;
    this.evaluate(sessionId, 'interrupt');
  }

  /** A message entered one session's inbox: decide intervention vs our own echo. */
  observeInput(sessionId, message) {
    const state = this.sessions.get(sessionId);
    if (state === undefined) return;
    // Our own resume, arriving back through the inbox: neither an intervention
    // nor a new episode. Recognised by source kind, not message id, so it still
    // holds across a replay or a restart (ids are process-local, kinds are durable).
    if (message?.source?.kind === SOURCE_KIND) return;
    const kind = message?.source?.kind;
    if (kind !== undefined && !INTERVENTION_SOURCE_KINDS.has(kind)) return;
    this.clearEpisode(sessionId, 'intervention');
    // A person taking over resets BOTH limits: the retry budget (a fresh episode
    // deserves a fresh allowance) and the minimum-gap floor. The floor exists to
    // stop the plugin firing twice at one broken link; once a human has spoken,
    // the next failure is a new episode and must not inherit that suspicion.
    state.attempts = 0;
    state.lastResumeAt = 0;
    // The hold from "the resume died on arrival" is part of the same suspicion:
    // a human has now spoken, so the next failure must not inherit it either.
    state.failStreak = 0;
    state.retryNotBefore = 0;
  }

  clearEpisode(sessionId, why) {
    const state = this.sessions.get(sessionId);
    if (state === undefined) return;
    if (!state.stopped && !state.armed) return;
    if (state.timer !== null) this.clearTimeout(state.timer);
    state.stopped = false;
    state.armed = false;
    state.timer = null;
    state.episodeSeq = null;
    state.reason = null;
    state.detail = null;
    if (this.config.verbose) this.log.info(`${NS}: ${sessionId} 中断episode结束（${why}）`);
  }

  /** Agent went idle: the only moment a followup can actually wake the loop. */
  observeIdle(sessionId) {
    this.evaluate(sessionId, 'idle');
  }

  /** `navigator.onLine` edge from the Client half. */
  observeNetworkHint(sessionId, down) {
    const state = this.sessions.get(sessionId);
    if (state === undefined || !state.stopped) return;
    if (!down) this.onNetworkRecovered('browser');
    else if (!this.networkDown) this.networkDown = true;
  }

  /**
   * Record the browser's own online/offline opinion.
   *
   * This is the evidence that tells a WiFi drop apart from a manual stop. A
   * genuine input-bar stop arrives while the browser is ONLINE; a dropped link
   * makes it report itself offline first. Without this, a WiFi failure that the
   * provider surfaces as a generic error (an empty response, an overload) is
   * indistinguishable from any other model error, and therefore needs the
   * `autoResumeOnError` opt-in instead of resuming by itself.
   *
   * Stored as the LAST hint with its time rather than two separate timestamps:
   * the two events can land in the same millisecond, and then "which was later"
   * is unanswerable from a clock — but the last call is unambiguous.
   */
  noteNetworkHint(down) {
    this.browserHint = { down: down === true, at: this.now() };
  }

  /**
   * Did this machine report itself offline recently enough to explain a failure?
   *
   * The window matters: the turn ends a moment after the adapter drops, and the
   * browser's `offline` event may land just before OR just after the log write.
   * Too wide a window would let a stale drop excuse an unrelated later failure.
   */
  browserWasOffline(withinMs = 60000) {
    const hint = this.browserHint;
    if (hint === undefined || hint.down !== true) return false;
    return this.now() - hint.at <= withinMs;
  }

  /**
   * Did the standing monitor MEASURE the link down recently enough to explain a
   * failure?
   *
   * This is the host-side twin of {@link browserWasOffline}, and on this machine it
   * is the more reliable one: the browser hint lives in a page that may be closed
   * (it is stamped as `false` on mount) whereas the monitor keeps sampling every
   * `netCheckIntervalMs` from a Node process that is always there.
   *
   * The window is deliberately wider than one heartbeat: a turn that died during
   * an outage can be recorded by the harness up to ~36 s after its last retry, and
   * a link that comes back in between must not erase the evidence. Without this
   * correlation those failures stayed `error`, needed `autoResumeOnError`, and — the
   * reported second half — never got their budget back on recovery.
   */
  linkWasDownWithin(withinMs = 60000) {
    const at = this.net?.downAt ?? 0;
    return Number.isFinite(at) && at > 0 && this.now() - at <= withinMs;
  }

  /**
   * Hold after `streak` consecutive resumes that died on arrival.
   *
   * Exponential, not linear: the point is that a link which keeps answering a probe
   * while being unable to carry a turn gets progressively less of our attention,
   * down to one attempt a minute at the ceiling. Never zero — an immediate retry is
   * exactly the storm the budget used to absorb by running out.
   */
  retryBackoff(streak) {
    const config = this.config;
    const step = Math.min(Math.max(streak, 1) - 1, 16);
    return Math.min(config.retryBackoffMs * 2 ** step, config.retryBackoffMaxMs);
  }

  onNetworkDown(source) {
    if (this.networkDown) return;
    this.networkDown = true;
    this.log.info(`${NS}: 网络中断（${source}），自动续跑挂起`);
  }

  onNetworkRecovered(source) {
    // ⚠️ Deliberately NOT gated on `this.networkDown`. That flag is only true once
    // a probe has FAILED — and a probe cannot fail until something asked for one,
    // which requires the interruption to be an auto-resumable reason in the first
    // place. So a WiFi drop recorded as a non-network error left the flag false,
    // and the browser's `online` edge was thrown away here: the one moment we know
    // the link is back, discarded, with the session left stopped forever. This is
    // the reported bug ("WiFi reconnects, session never continues").
    //
    // The edge is a TRIGGER, not evidence. `navigator.onLine` only says "an
    // interface is up" — a captive portal or a routed-nowhere VPN still reports
    // online (README "浏览器事件只作触发器"). This used to stamp
    // `lastProbe.ok = true` as a hint, which satisfied the send-time freshness
    // gate and let a resume fire while the wire was still dead, so a false alarm
    // burned a budget slot. Ask the real probe instead: its `false -> true` edge
    // wakes the waiting sessions, and its verdict is the only thing that may
    // authorise a send.
    const wasDown = this.networkDown === true;
    this.networkDown = false;
    if (wasDown) this.log.info(`${NS}: 网络收到恢复提示（${source}），交由真实探测确认`);
    if (!this.config.autoResume) return;
    void this.checkNetwork(`recovered:${source}`).then((net) => {
      if (this.disposed || !this.config.autoResume) return;
      if (net?.reachable !== true) return;
      this.wakeWaitingSessions(`recovered:${source}`);
    });
  }

  /**
   * Everything that may happen ONLY once the link is proven up: hand the
   * auto-resume budget back to network-caused episodes, then re-run every gate.
   *
   * The budget is a rate limit, not a lifetime sentence. `maxAutoResumes` exists
   * to stop a retry storm against a genuinely broken endpoint; but an outage that
   * happened to burn all three attempts left the session un-resumable forever,
   * because only a human/goal intervention reset `attempts`. So a WiFi drop of a
   * minute could silently disable auto-resume for the rest of the day. Refilling
   * on a PROVEN recovery is the fix: the earlier attempts were spent against a
   * dead wire and say nothing about the endpoint's health.
   *
   * `lastResumeAt` is deliberately left alone — `minResumeGapMs` must keep
   * spacing sends apart, or a flapping link could fire twice in the same second.
   */
  wakeWaitingSessions(why) {
    if (this.disposed || !this.config.autoResume) return;
    for (const [sessionId, state] of this.sessions) {
      /**
       * EVERY waiting session gets its budget back — not only the ones whose
       * episode happened to be classified `network.*`.
       *
       * An outage explains any episode that was in flight while it lasted: the
       * provider reports a WiFi drop as a generic error ("Provider finish_reason:
       * error"), as a 502 from a tunnel, as an empty response, or as the harness's
       * own `interrupted` closer. Keying the refund on the classification therefore
       * left the reported case unfixed twice over: the retries were spent against a
       * dead link, and the one path that could refill them refused because the last
       * episode did not say "network". The budget is a storm brake, not a verdict
       * on the session; a proven recovery voids it unconditionally.
       */
      if (state.stopped) state.attempts = 0;
      // A recovery is first-hand proof the wire works, so any hold built on the
      // previous dead link is obsolete too.
      state.failStreak = 0;
      state.retryNotBefore = 0;
      this.evaluate(sessionId, why);
    }
  }

  /**
   * One heartbeat of the standing network monitor.
   *
   * Called from mount and then every `netCheckIntervalMs`, with or without a
   * waiting session. Why continuously rather than on demand: "not connected" and
   * "connected but the upstream/internet is unreachable" produce the same
   * symptom (a dead turn) but no reliable event, so the only way to tell "still
   * offline" from "it came back" is to keep asking. The `false -> true` edge then
   * wakes every waiting session.
   *
   * Single-flight: the timer can tick again while a slow probe is still out, and
   * stacking checks would both multiply traffic and race the state.
   */
  checkNetwork(trigger = 'timer') {
    if (this.disposed) return Promise.resolve(this.net);
    // Share the in-flight check rather than returning whatever is on `this.net`:
    // a second caller (a session probing while the 10 s tick is mid-flight) needs
    // THIS check's verdict, not a stale one or `null` ("not measured yet"), which
    // it would otherwise misread as "offline" and refuse to resume.
    if (this.netChecking !== null) return this.netChecking;
    const run = this.runNetworkCheck(trigger);
    const shared = run.finally(() => { if (this.netChecking === shared) this.netChecking = null; });
    this.netChecking = shared;
    return shared;
  }

  async runNetworkCheck(trigger) {
    const wasReachable = this.net.reachable;
    const result = await watchProbe(
      Promise.resolve().then(() => this.probe()),
      // One timeout is the whole budget because the targets run in parallel;
      // the extra 2 s is slack for a slow DNS answer.
      this.config.probeTimeoutMs + 2000,
      this.now,
    );
    const reachable = result?.ok === true;
    this.net.checks += 1;
    // Monotone id for "this is a new piece of evidence". A timestamp cannot serve
    // that purpose: two checks can land in the same millisecond (the clock is
    // coarse, and a fast probe answers inside one tick), which would make a fresh
    // measurement indistinguishable from the one that already failed.
    this.net.proof += 1;
    this.net.at = this.now();
    this.net.via = `probe:${trigger}`;
    this.net.reachable = reachable;
    this.net.detail = reachable
      ? null
      : (result?.lastError?.message ?? (result?.timeout === true ? '探测超时' : '全部探测目标均不可达'));
    if (!reachable) this.net.failures += 1;
    // The send-time gate reads `lastProbe`, so the heartbeat must publish into it
    // — one source of truth instead of a second opinion that can disagree.
    this.lastProbe = { at: this.now(), ok: reachable, attempts: result?.attempts, via: `probe:${trigger}` };
    if (reachable) {
      if (this.networkDown) this.log.info(`${NS}: 网络已恢复（探针 ${result?.url ?? ''}）`);
      this.networkDown = false;
      // Only a CHANGE wakes sessions, and the wake is inline rather than through
      // `onNetworkRecovered`: that helper asks for ANOTHER probe, which would
      // throw away the real result just measured. A steady 10 s tick of `evaluate`
      // would also be redundant with the sweep.
      if (wasReachable !== true) this.wakeWaitingSessions(`net:${trigger}`);
    } else {
      // `net.reachable` before this line is the previous state, so the log line
      // fires on the edge only.
      this.networkDown = true;
      // Watermark for "the link was measured down at this moment". A failure can
      // surface well after the drop (the harness's own retry ladder spans 15–159 s
      // before it records a turn/end), so the episode's own text is not enough to
      // attribute it; the nearest measurement in time is.
      this.net.downAt = this.now();
      if (wasReachable === true) {
        this.log.warn(`${NS}: 网络不可达（${this.net.detail}），自动续跑挂起`);
      }
    }
    return this.net;
  }

  /**
   * First-hand proof that the link works: a turn COMPLETED, so the request
   * reached the provider and the answer came back.
   *
   * This is the monitor's safety net, and on this machine it is essential. The
   * user runs a TLS-terminating accelerator with its own CA, so a plain `fetch`
   * to `api.deepseek.com` / `baidu.com` / `github.com` can fail certificate
   * validation even while the real model traffic is perfectly fine. Without a
   * witness the probe's verdict would be permanently wrong, `networkDown` would
   * stick true, and the plugin would refuse to resume forever — the exact
   * "it never continues" symptom, arrived at from the other direction.
   *
   * Only call this on unambiguously successful work. An aborted or failed turn
   * proves nothing about the link.
   */
  noteReachabilityWitness(source = 'turn') {
    if (this.disposed) return this.net;
    const wasReachable = this.net.reachable;
    this.net.checks += 1;
    this.net.proof += 1;
    this.net.at = this.now();
    this.net.via = `witness:${source}`;
    this.net.reachable = true;
    this.net.detail = null;
    this.lastProbe = { at: this.now(), ok: true, via: `witness:${source}`, hint: true };
    if (this.networkDown) this.log.info(`${NS}: 网络已恢复（${source} 成功完成，说明链路通）`);
    this.networkDown = false;
    // Wake directly instead of going through `onNetworkRecovered`: the witness IS
    // first-hand proof, and asking for another probe here could overwrite it with
    // a failed one (the accelerator-with-its-own-CA case) and re-break exactly the
    // safety net this method exists for.
    if (wasReachable !== true) this.wakeWaitingSessions(`witness:${source}`);
    return this.net;
  }

  /**
   * Manual click. A person asked, so it skips the budget, the delay and the
   * "did we actually detect an interruption" test — with no episode on record
   * the bare word is still exactly what the user would have typed. Only the
   * conditions that make delivery possible at all survive (a live agent).
   */
  async resumeNow(sessionId) {
    const state = this.state(sessionId);
    if (state.timer !== null) { this.clearTimeout(state.timer); state.timer = null; }
    state.armed = false;
    return this.deliverResume(sessionId, 'manual');
  }

  /**
   * Ask the host to reopen a session that has an episode but no agent.
   *
   * Why this exists: every other edge in the scheduler is an EVENT — a turn end,
   * an idle status, an inbox insert, a probe edge — and each of them is emitted
   * by a live agent. A session whose agent is gone emits nothing at all, so the
   * gates could be perfectly correct and still never run: the episode is
   * unreachable rather than misjudged. Measured on this machine: after a host
   * restart the startup scan classified two interrupted sessions, seeded the
   * episodes, called `agents.resume` — which threw, because at mount time the
   * host had not finished wiring its own services — and then nothing ever asked
   * again. Both sessions sat stopped until a person typed 「继续」 by hand.
   *
   * The retry is bounded and spaced (`WAKE_ATTEMPTS`, `retryBackoffMs`) so an
   * unopenable session costs five reads, not one per heartbeat, and a NEW
   * episode resets the counter.
   */
  revive(sessionId, why = 'evaluate') {
    if (this.disposed) return;
    const wake = this.wake;
    if (typeof wake !== 'function') return;
    const state = this.state(sessionId);
    if (!state.stopped || state.reviving) return;
    // ── the readiness gate has to hold for EVERY wake path, not just the scan's ──
    // The boot scan awaits `isReady` before calling `wake`, but seeding an episode
    // runs `evaluate`, which finds no agent and calls `revive` — and that call used
    // to bypass the gate entirely, reopening the session while the profile's preset
    // rows were still mounting. The agent then carried an empty tool layer forever.
    // The scan's `await isReady(...)` was therefore gating nothing that mattered:
    // the very session it classified had already been woken by its own seeding.
    //
    // So the gate lives here, at the one choke point every reopen goes through.
    // While it is closed the attempt is dropped (not counted, `wakeTries` untouched)
    // and the deferred queue / sweep retries it once the scan opens the gate.
    if (this.startupGateClosed) {
      if (why !== 'startup-queue') this.deferStartupWake(sessionId);
      return;
    }
    // A session waiting for its turn in the staggered boot queue must not be
    // reopened by an incidental edge (its own seeding, an idle status, a stray
    // evaluate): the queue exists to wake one per beat, and any other path
    // reopening it here would collapse that back into the boot burst. Only the
    // queue pump (`why === 'startup-queue'`) may take it.
    if (why !== 'startup-queue' && this.startupQueue.includes(String(sessionId))) {
      return;
    }
    if (state.wakeTries >= WAKE_ATTEMPTS) return;
    if (this.now() < state.wakeAt) return;
    state.reviving = true;
    state.wakeTries += 1;
    // Space the attempts like any other retry: immediate when the first boot
    // attempt failed, then 2 s, 4 s, 8 s — long enough for a host that is still
    // starting up to finish, short enough to feel automatic.
    state.wakeAt = this.now() + Math.min(this.config.retryBackoffMs * state.wakeTries, this.config.retryBackoffMaxMs);
    Promise.resolve()
      .then(() => wake(sessionId, why))
      .then(() => {
        state.wakeError = null;
      })
      .catch((error) => {
        state.wakeError = { at: this.now(), message: String(error?.message ?? error) };
        this.log.warn(`${NS}: ${sessionId} 重新打开会话失败（${state.wakeError.message}），稍后重试`);
        // A failed reopen that came OUT of the queue must go back in, or the
        // retry budget `wakeAt` set above would never be consulted: the queue pump
        // is the only path that wakes a session with no agent once the scan has
        // finished. Re-queueing keeps the spaced retry (2s → 60s) alive.
        if (state.stopped && state.wakeTries < WAKE_ATTEMPTS) this.deferStartupWake(sessionId);
      })
      .then(() => {
        state.reviving = false;
        // Whether it worked or not, re-examine: on success the agent exists and
        // the normal gates take over; on failure `wakeAt` holds the next attempt.
        if (state.stopped) this.evaluate(sessionId, `revive:${why}`);
      });
  }

  evaluate(sessionId, trigger) {
    const config = this.config;
    const state = this.state(sessionId);
    if (this.disposed || !state.stopped || state.armed || state.probing) return;
    if (!config.autoResume) return;
    if (!this.reasonAllowed(state.reason)) return;
    if (state.attempts >= config.maxAutoResumes) return;
    const agent = this.resolveAgent(sessionId);
    if (agent === undefined || agent === null) {
      // Nothing is driving this session, so no edge will ever re-examine it:
      // this is the one branch that has to ACT rather than wait.
      this.revive(sessionId, trigger);
      return;
    }
    if (String(agent.status ?? '').toLowerCase() !== 'idle') return;
    if (inboxHasPending(agent.inbox)) return;
    const elapsed = this.now() - state.lastResumeAt;
    if (state.lastResumeAt > 0 && elapsed < config.minResumeGapMs) return;

    // The probe result — not the `networkDown` flag — is the gate. A failed pass
    // must NOT park the episode waiting for a recovery edge: a link that dropped
    // usually comes back with no event anywhere (nobody tells a Node process or
    // the harness's loop that the internet is back), so `sweep()` re-probes on a
    // timer. A browser `online` hint stamps `lastProbe.ok`, which short-circuits
    // the wait and arms immediately.
    if (!this.lastProbeFresh()) {
      void this.runProbe(sessionId);
      return;
    }
    // A retry needs NEW evidence, not the same measurement that already failed once.
    // `net.proof` counts completed measurements and moves only when one really
    // finishes, so this both forbids "same lucky answer, second attempt" and spaces
    // retries by the heartbeat. It is a counter rather than `net.at` because two
    // checks can share a millisecond, and then the fresh answer would look like the
    // stale one it is supposed to outrank.
    if (state.attemptProof !== null && state.attemptProof === this.net.proof) return;
    // Hold after a resume died on arrival. Deliberately NOT waived by a probe
    // success above: that is the very answer that lied. Only first-hand proof —
    // a `false -> true` edge, a completed turn, or a human — clears it, and all
    // three go through `wakeWaitingSessions` / `observeInput`.
    if (state.retryNotBefore > this.now()) return;
    this.arm(sessionId, config.resumeDelayMs, trigger);
  }

  /**
   * Queue a seeded-but-not-yet-woken startup session.
   *
   * Called by the boot scan for every interrupted session past the immediate-wake
   * budget. The episode already exists (the scan seeds before this), so the only
   * thing missing is an agent to drive it — exactly what `revive` does. Promoting
   * one per sweep keeps the boot burst at one new agent at a time.
   */
  deferStartupWake(sessionId) {
    if (this.disposed) return;
    const id = String(sessionId);
    if (this.startupQueue.includes(id)) return;
    this.startupQueue.push(id);
  }

  /** Drop a session from the staggered queue (it is being woken right now). */
  cancelStartupWake(sessionId) {
    const id = String(sessionId);
    const at = this.startupQueue.indexOf(id);
    if (at !== -1) this.startupQueue.splice(at, 1);
  }

  /**
   * Wake at most ONE deferred startup session.
   *
   * Bounded to one per sweep beat on purpose: the 2026-12-05 incident was eight
   * agents starting together (92% of a core, 6 GB read in 11 minutes). A queue
   * pumped one at a time gives every interrupted session its turn without ever
   * reproducing that burst.
   */
  pumpStartupQueue() {
    if (this.disposed) return 0;
    // Examine each queued session at most once per beat: a session still inside
    // its reopen backoff is moved to the tail, and re-examining it in the same
    // beat would spin. `pending` bounds the walk to the entries present now.
    let budget = this.startupQueue.length;
    while (budget > 0 && this.startupQueue.length > 0) {
      budget -= 1;
      const sessionId = this.startupQueue.shift();
      const state = this.sessions.get(sessionId);
      // Drop entries whose episode ended or was never seeded: nothing to resume.
      if (state === undefined || !state.stopped) continue;
      if (!this.reasonAllowed(state.reason)) continue;
      if (state.attempts >= this.config.maxAutoResumes) continue;
      // Respect the retry hold: a session whose last reopen failed waits out
      // `retryBackoff` (2s → 60s). Move it to the tail and try the next one, so a
      // single backing-off session cannot stall the whole queue.
      if (this.now() < state.wakeAt) {
        this.startupQueue.push(sessionId);
        continue;
      }
      // Already driven by a live agent — the scan lost that race, not our work.
      if (this.resolveAgent(sessionId) != null) continue;
      this.revive(sessionId, 'startup-queue');
      return 1;
    }
    return 0;
  }

  /**
   * Periodic re-examination of every open episode — the retry edge for a failed
   * probe, driven by a host timer. Returns how many episodes it looked at, so a
   * test can assert the sweep really ran (a silent no-op sweep is exactly the
   * bug this fixes).
   */
  sweep() {
    if (this.disposed) return 0;
    // Promote one deferred startup wake per beat before re-examining the rest.
    this.pumpStartupQueue();
    let examined = 0;
    for (const sessionId of [...this.sessions.keys()]) {
      const state = this.sessions.get(sessionId);
      if (state === undefined || !state.stopped || state.armed) continue;
      if (!this.reasonAllowed(state.reason)) continue;
      if (state.attempts >= this.config.maxAutoResumes) continue;
      // Same two gates as `evaluate`, mirrored here so a held session is not counted
      // as "examined" — a sweep that silently skipped everything is this plugin's
      // oldest bug shape, and the count exists to make that visible.
      if (state.retryNotBefore > this.now()) continue;
      if (state.attemptProof !== null && state.attemptProof === this.net.proof) continue;
      // A session with no agent is NOT skipped any more: there is no turn to wait
      // for, so this sweep is the only timer that can reopen it (`evaluate` calls
      // `revive`). It is excluded from `examined` because that count exists to
      // catch a sweep which silently skipped work; reopening is separate work.
      //
      // Sessions still waiting in `startupQueue` are excluded as well: the single
      // `pumpStartupQueue()` above already spent this beat's wake on one of them,
      // and letting `evaluate` reopen the rest here would turn the staggered boot
      // into exactly the burst the queue exists to prevent. They are not lost —
      // the next beat promotes the next one.
      if (this.resolveAgent(sessionId) == null) {
        if (this.startupQueue.includes(sessionId)) continue;
        this.evaluate(sessionId, 'sweep');
        continue;
      }
      examined += 1;
      this.evaluate(sessionId, 'sweep');
    }
    return examined;
  }

  reasonAllowed(reason) {
    if (reason === null || reason === undefined) return false;
    if (reason === 'upstream.context-window') return false;
    // A tool-markup leak is a recoverable bad answer, not an account/network
    // problem: one clean re-answer is safe and on an aggregate route may pick a
    // different model. It stays inside the normal auto budget.
    if (reason === 'upstream.tool-leak') return true;
    if (reason.startsWith('network.')) return true;
    if (reason === 'upstream.truncated') return this.config.resumeOnTruncation;
    if (reason === 'error') return this.config.autoResumeOnError;
    if (reason === 'upstream.aborted') return this.config.autoResumeOnError;
    // Produced only by the startup scan, so `startupResume` is its own switch:
    // someone who wants crash recovery but not error-retry storms gets exactly
    // that, with no extra knob.
    if (reason === 'process.exit') return this.config.startupResume;
    // A graceful host shutdown is the same promise ("it comes back and picks up
    // where it left off") and the same switch.
    if (reason === 'host.exit') return this.config.startupResume;
    return false;
  }

  /**
   * How long a successful measurement stays usable as send-time evidence.
   *
   * ⚠️ This used to be a bare 15000ms, and that constant was silently coupled to
   * a 10 s heartbeat. Raising `netCheckIntervalMs` (this machine runs 30 s after
   * the 2026-12-05 concurrency triage) put the monitor's two samples further
   * apart than the window: for roughly half of every cycle `lastProbeFresh()` was
   * false, so `evaluate` diverted to `runProbe` instead of arming and
   * `deliverResume` answered `offline` — an already-scheduled send was cancelled
   * by a probe that had simply gone stale. That is the "sometimes it does not
   * fire" half of the report.
   *
   * The window must therefore outlive one heartbeat plus slack for a slow probe.
   * The floor keeps the original strictness on a fast heartbeat (a stale
   * measurement must not authorise a send), and the heartbeat term keeps the
   * window meaningful on a slow one.
   */
  probeFreshMs() {
    return Math.max(15000, this.config.netCheckIntervalMs + 5000);
  }

  lastProbeFresh() {
    const probe = this.lastProbe;
    return probe !== null && probe !== undefined && probe.ok === true && this.now() - probe.at < this.probeFreshMs();
  }

  async runProbe(sessionId) {
    const state = this.state(sessionId);
    if (state.probing) return;
    state.probing = true;
    try {
      // ONE probe path. This used to run its own retry pass, which could stay in
      // flight for ~137 s; while it did, `evaluate` early-returned on
      // `state.probing`, so the browser's "the link is back" edge was swallowed
      // and the session stayed stopped. The monitor's fast check is now the only
      // probe, and it is single-flight across sessions, so several stopped
      // sessions still cannot fan out into several probes of the same dead link.
      const net = await this.checkNetwork('session');
      if (net.reachable === true) {
        if (this.sessions.get(sessionId) === state && state.stopped) {
          this.arm(sessionId, this.config.resumeDelayMs, 'probed');
        }
        return;
      }
      if (state.stopped) {
        state.lastError = { at: this.now(), message: '连通性探测失败，等网络恢复后自动重试' };
        if (this.config.verbose) {
          this.log.info(`${NS}: ${sessionId} 探测失败（${net.detail ?? '不可达'}），由 ${this.config.netCheckIntervalMs}ms 心跳重试`);
        }
      }
    } finally {
      state.probing = false;
    }
  }

  arm(sessionId, delayMs, trigger) {
    const state = this.state(sessionId);
    if (this.disposed || state.armed || !state.stopped) return;
    // Single choke point for the hold after a resume died on arrival. `runProbe`
    // arms directly once its own check passes, so a gate placed only in `evaluate`
    // could be bypassed by a stale probe — exactly when the hold matters most (the
    // pre-send check is only trusted for 15 s, while the hold can be a minute).
    if (state.retryNotBefore > this.now()) return;
    state.armed = true;
    state.resumeAt = this.now() + delayMs;
    // Pin the measurement this attempt rests on, so the next attempt cannot reuse
    // it as if it were fresh evidence (see the gate in `evaluate`).
    state.attemptProof = this.net.proof;
    state.lastError = null;
    if (state.timer !== null) this.clearTimeout(state.timer);
    state.timer = this.setTimeout(() => {
      state.timer = null;
      state.armed = false;
      void this.deliverResume(sessionId, trigger);
    }, Math.max(0, delayMs));
    if (this.config.verbose) this.log.info(`${NS}: ${sessionId} 将在 ${delayMs}ms 后自动续跑（${trigger}）`);
  }

  async deliverResume(sessionId, trigger) {
    const config = this.config;
    const state = this.state(sessionId);
    if (this.disposed) return { ok: false, status: 'disposed', sessionId };
    // A manual click with no episode on record is legitimate: it sends the bare
    // word. An *automatic* send with no episode has nothing to resume.
    if (!state.stopped && trigger !== 'manual') return { ok: false, status: 'not-stopped', sessionId };
    // The armed timer and a manual click can collide on the same session. An
    // AUTOMATIC second attempt is a double send and must be dropped; a MANUAL
    // click is a person asking, so it waits for the in-flight send to settle and
    // then goes out. Silently answering `in-flight` to a click is exactly the
    // "I pressed 继续 and nothing happened" report.
    if (this.pending.has(sessionId)) {
      const owner = this.pending.get(sessionId);
      // An automatic second attempt is always a double send. Two MANUAL clicks in
      // the same tick are a double click, not two requests, so they stay mutually
      // exclusive too. The one case that must NOT be dropped is a person clicking
      // while an AUTOMATIC send is in flight: that click waits for it and then
      // goes out, because answering `in-flight` to a press is the "I pressed 继续
      // and nothing happened" report.
      if (trigger !== 'manual' || owner?.trigger === 'manual') {
        return { ok: false, status: 'in-flight', sessionId };
      }
      if (owner !== undefined && typeof owner.promise?.then === 'function') {
        try { await owner.promise; } catch { /* the first send reported its own failure */ }
      }
    }
    const agent = this.resolveAgent(sessionId);
    if (agent === undefined || agent === null) {
      state.lastError = { at: this.now(), message: '这个会话当前没有运行的 Agent，正在尝试重新打开' };
      // Reopening is the difference between "closed" and "dead": the user's case
      // 「宿主重启后接着跑」 always starts here, because a session from a previous
      // process has no agent until somebody reopens it. This used to return a
      // message the user had to act on.
      this.revive(sessionId, `deliver:${trigger}`);
      return { ok: false, status: 'no-agent', sessionId, reason: state.reason };
    }
    if (trigger !== 'manual') {
      if (String(agent.status ?? '').toLowerCase() !== 'idle') {
        state.armed = false;
        return { ok: false, status: 'busy', sessionId };
      }
      if (inboxHasPending(agent.inbox)) {
        state.armed = false;
        return { ok: false, status: 'inbox-busy', sessionId };
      }
      if (state.attempts >= config.maxAutoResumes) {
        state.lastError = { at: this.now(), message: `自动续跑已达上限（${config.maxAutoResumes} 次），请手动点「继续」` };
        this.log.warn(`${NS}: ${sessionId} 自动续跑达到上限 ${config.maxAutoResumes} 次，停止自动重试`);
        return { ok: false, status: 'budget', sessionId };
      }
      if (!this.lastProbeFresh()) {
        state.armed = false;
        void this.runProbe(sessionId);
        return { ok: false, status: 'offline', sessionId };
      }
    }    // Manual sends are the user's own clicks: they must not eat the auto budget.
    const counted = trigger !== 'manual';
    if (counted) state.attempts += 1;
    state.lastResumeAt = this.now();
    const text = composeResumeText(state.reason, config.text);
    // Register the in-flight entry so a manual click that lands during this send
    // can tell WHO is sending and await it (see the collision gate above).
    let settleInFlight;
    const inFlightPromise = new Promise((resolve) => { settleInFlight = resolve; });
    this.pending.set(sessionId, { trigger, promise: inFlightPromise });
    try {
      await this.deliver(agent, text, { auto: counted, attempt: state.attempts });
    } catch (error) {
      if (counted) state.attempts = Math.max(0, state.attempts - 1);
      state.lastError = { at: this.now(), message: String(error?.message ?? error) };
      this.log.warn(`${NS}: ${sessionId} 续跑发送失败：${state.lastError.message}`);
      return { ok: false, status: 'send-failed', sessionId, error: state.lastError.message };
    } finally {
      this.pending.delete(sessionId);
      if (typeof settleInFlight === 'function') settleInFlight();
    }
    // Stamped only on a successful send, so `observeInterrupt` can tell "the resume
    // we just sent died" from "this session had an older failure".
    state.lastDeliveryAt = this.now();
    // Optimistic: the next turn/start clears the episode. If the loop never
    // woke, the idle re-evaluation arms again within the budget.
    if (this.config.verbose || trigger === 'manual') {
      this.log.info(`${NS}: ${sessionId} 已发送「${config.text}」（${trigger}${counted ? `，第 ${state.attempts} 次` : ''}）`);
    }
    return { ok: true, status: 'sent', sessionId, reason: state.reason, attempt: state.attempts, trigger, text };
  }

  snapshot(sessionId) {
    const state = this.sessions.get(sessionId);
    const config = this.config;
    return {
      sessionId,
      stopped: state?.stopped ?? false,
      reason: state?.reason ?? null,
      detail: state?.detail ?? null,
      resumable: (state?.stopped ?? false) || (state?.attempts ?? 0) > 0,
      armed: state?.armed ?? false,
      resumeAt: state?.armed ? state.resumeAt : 0,
      networkDown: this.networkDown,
      /**
       * The standing monitor's view, so the pill can say "断网中" or "链路正常"
       * from a real measurement instead of guessing from the last failure.
       */
      net: { ...this.net, checking: this.netChecking !== null },
      probing: state?.probing ?? false,
      inFlight: this.pending.has(sessionId),
      attempts: state?.attempts ?? 0,
      maxAutoResumes: config.maxAutoResumes,
      /**
       * The retry-hold state, so the pill can say "退避中，N 秒后再试" instead of
       * looking idle while it is deliberately waiting.
       */
      failStreak: state?.failStreak ?? 0,
      retryAt: state?.retryNotBefore ?? 0,
      autoResume: config.autoResume,
      autoAllowed: config.autoResume && this.reasonAllowed(state?.reason ?? null),
      text: config.text,
      pill: config.pill,
      showReason: config.showReason,
      lastError: state?.lastError ?? null,
      hasAgent: this.resolveAgent(sessionId) != null,
      /**
       * Reopen attempts for a session with no agent, so a reader can tell "waiting
       * for a turn to end" from "nothing is driving this session at all".
       */
      wakeTries: state?.wakeTries ?? 0,
      wakeAt: state?.wakeAt ?? 0,
      wakeError: state?.wakeError ?? null,
      now: this.now(),
    };
  }

  dispose() {
    this.disposed = true;
    for (const state of this.sessions.values()) {
      if (state.timer !== null) this.clearTimeout(state.timer);
    }
    this.sessions.clear();
    this.pending.clear();
  }
}

/**
 * Resume text. The manual click sends the bare word so the transcript looks
 * exactly like a human typing 继续; an auto-resume adds one sentence naming the
 * cause, because the model cannot see the failure and otherwise repeats the
 * exact request that just broke.
 */
export function composeResumeText(reason, text) {
  const body = str(text, DEFAULT_TEXT);
  if (reason === null || reason === undefined) return body;
  const note = RESUME_NOTE[reason];
  return note === undefined || note === '' ? body : `${body}（${note}）`;
}

// ── live agent index ────────────────────────────────────────────────────────

/**
 * session id → live agent, from `agent/created` / `agent/disposed`.
 *
 * The registry is a cache: every read re-checks `session.id`, because a disposed
 * agent can linger in a map if a lifecycle event is missed, and a stale handle
 * would silently drop a resume.
 */
class AgentIndex {
  constructor() {
    this.bySession = new Map();
  }

  add(agent) {
    const id = sessionIdOf(agent?.session);
    if (id === undefined) return;
    this.bySession.set(id, agent);
  }

  remove(agent) {
    const id = sessionIdOf(agent?.session);
    if (id === undefined) return;
    if (this.bySession.get(id) === agent) this.bySession.delete(id);
  }

  removeSession(sessionId) {
    this.bySession.delete(String(sessionId));
  }

  get(sessionId) {
    const id = String(sessionId);
    const agent = this.bySession.get(id);
    if (agent === undefined) return undefined;
    if (sessionIdOf(agent.session) !== id) {
      this.bySession.delete(id);
      return undefined;
    }
    return agent;
  }

  ids() {
    return [...this.bySession.keys()];
  }

  clear() {
    this.bySession.clear();
  }
}

// ── HTTP surface ────────────────────────────────────────────────────────────

function sendJson(res, code, payload) {
  try {
    const body = JSON.stringify(payload);
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  } catch {
    /* peer gone */
  }
}

function isLoopbackAuthority(host) {
  if (typeof host !== 'string' || host === '') return false;
  let parsed;
  try {
    parsed = new URL(`http://${host}`);
  } catch {
    return false;
  }
  const name = parsed.hostname;
  if (name === 'localhost' || name === '[::1]' || name === '::1') return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(name);
}

/** Reject cross-site callers: this surface can drive an agent. */
function checkOrigin(req) {
  const host = req.headers.host;
  if (!isLoopbackAuthority(host)) return 'forbidden host';
  if (req.headers['sec-fetch-site'] === 'cross-site') return 'cross-site';
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin !== '') {
    try {
      if (new URL(origin).host !== host) return 'origin mismatch';
    } catch {
      return 'bad origin';
    }
  }
  return null;
}

async function readBody(req, limit = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('body too large');
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) ?? {};
  } catch {
    throw new Error('body is not JSON');
  }
}

// ── harness module access ───────────────────────────────────────────────────
//
// The loader used to live here. It moved to `lib/harness.js` so the autocommit
// half can reach the same anchor without a second copy of the asar-safe
// resolution ladder — and so the bundle gate can assert ONE place.
// (Imported at the top of this file, with the other imports.)

/**
 * Build the user-role message a resume delivers.
 *
 * Uses the harness factory when it is reachable (it deep-freezes and assigns the
 * canonical id) and otherwise constructs the same shape locally — `role: 'user'`,
 * a fresh UUID and the given content/source, which is all `followup()` reads.
 * The fallback is why a failed module lookup cannot disable the whole feature.
 *
 * @param text - resume body.
 * @returns the message to hand to `agent.followup()`.
 */
async function buildResumeMessage(text) {
  const mod = await loadHarnessModule('@deepseek-ai/dsh-llm');
  const factory = mod?.createUserMessage ?? mod?.default?.createUserMessage;
  const input = { content: [{ type: 'text', text }], source: SOURCE };
  if (typeof factory === 'function') {
    try {
      return factory(input);
    } catch {
      /* fall back to the local shape */
    }
  }
  return { ...input, role: 'user', id: randomUUID() };
}

// ── model-facing trigger tools ──────────────────────────────────────────────

/** Render a plain JSON value as one tool text block. */
function triggerRender(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value) }];
}

/** Render a terminal outcome line for one delivered/failed trigger row. */
function describeWhen(ms, now) {
  const delta = Math.round((ms - now) / 1000);
  const when = new Date(ms).toLocaleString('zh-CN', { hour12: false });
  return delta >= 0 ? `${when}（约 ${delta} 秒后）` : when;
}

/**
 * Build the three model-facing trigger tools over a TriggerManager.
 *
 * Every create/cancel/list call is scoped to the CALLING agent's own session:
 * the session id is read from `exec.agent.session.id`, never from an argument.
 * Errors are returned as `{ ok: false, code, error }` so the model can read what
 * went wrong instead of receiving a thrown exception.
 *
 * @param {TriggerManager} manager
 * @param {{ now?: () => number }} options
 */
export function buildTriggerTools(manager, options = {}) {
  const now = options.now ?? (() => manager.now());
  const output = { schema: { type: 'object', additionalProperties: true }, render: triggerRender };

  const createTool = {
    name: 'continue_trigger_create',
    description: 'Create a session-bound automatic trigger for THIS session. When the condition is met the stored prompt is sent back into this same session as a plugin-authored follow-up. Two kinds: "timer" fires once at a set time (give afterSeconds, or at as an ISO-8601 datetime with offset); "turn_end" fires once right after your next normally completed reply in this session. The user sees and can cancel pending triggers in Settings → 自动触发.',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['timer', 'turn_end'], description: 'Trigger kind: "timer" or "turn_end".' },
        prompt: { type: 'string', description: 'Instruction delivered to this session when the trigger fires. Required, non-empty.' },
        label: { type: 'string', description: 'Optional short label shown in the management panel.' },
        afterSeconds: { type: 'number', description: 'For kind "timer": seconds from now until the trigger fires (1 to ' + MAX_AFTER_SECONDS + '). Use instead of at.' },
        at: { type: 'string', description: 'For kind "timer": wall-clock time to fire, ISO-8601 with offset, e.g. 2026-12-22T22:30:00+08:00. Must be in the future. Use instead of afterSeconds.' },
      },
      required: ['kind', 'prompt'],
      additionalProperties: false,
    },
    output,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const sessionId = sessionIdOf(exec?.agent?.session);
      if (sessionId === undefined) return { ok: false, code: 'no_session', error: 'this trigger tool can only be called by a live session agent' };
      const kind = args?.kind;
      const prompt = typeof args?.prompt === 'string' ? args.prompt.trim() : '';
      if (prompt === '') return { ok: false, code: 'invalid_prompt', error: 'prompt must not be empty' };
      let dueAt;
      if (kind === 'timer') {
        const hasAfter = typeof args?.afterSeconds === 'number' && Number.isFinite(args.afterSeconds);
        const hasAt = typeof args?.at === 'string' && args.at.trim() !== '';
        if (hasAfter === hasAt) return { ok: false, code: 'invalid_time', error: 'for kind "timer" give exactly one of afterSeconds or at' };
        if (hasAfter) {
          if (args.afterSeconds < 1 || args.afterSeconds > MAX_AFTER_SECONDS) {
            return { ok: false, code: 'invalid_time', error: `afterSeconds must be between 1 and ${MAX_AFTER_SECONDS}` };
          }
          dueAt = now() + Math.round(args.afterSeconds * 1000);
        } else {
          const parsed = Date.parse(args.at);
          if (!Number.isFinite(parsed)) return { ok: false, code: 'invalid_time', error: 'at is not a valid ISO-8601 datetime' };
          if (parsed <= now()) return { ok: false, code: 'invalid_time', error: 'at must be in the future' };
          if (parsed > now() + MAX_AFTER_SECONDS * 1000) return { ok: false, code: 'invalid_time', error: 'at is too far in the future' };
          dueAt = parsed;
        }
      } else if (kind !== 'turn_end') {
        return { ok: false, code: 'invalid_trigger', error: 'kind must be "timer" or "turn_end"' };
      }
      const result = manager.create({
        sessionId, kind, prompt,
        label: typeof args?.label === 'string' ? args.label : '',
        dueAt,
        createdBy: 'tool',
      });
      if (result.ok !== true) return { ok: false, code: result.code ?? 'create_failed', error: result.error ?? 'could not create trigger' };
      const task = result.task;
      return {
        ok: true,
        trigger: { id: task.id, kind: task.kind, label: taskLabel(task), prompt: task.prompt, ...(kind === 'timer' ? { dueAt: task.dueAt, dueAtLocal: describeWhen(task.dueAt, now()) } : {}) },
        note: kind === 'timer' ? 'Timer armed. It fires once at the due time.' : 'Armed. It fires once right after this reply completes.',
      };
    },
    presentCall: (args) => ({ card: 'generic', kind: 'other', title: args?.kind === 'timer' ? '创建定时触发' : '创建回合结束触发', rawInput: typeof args?.prompt === 'string' ? args.prompt.slice(0, 120) : '' }),
  };

  const cancelTool = {
    name: 'continue_trigger_cancel',
    description: 'Cancel a pending automatic trigger created for THIS session. Pass its id from continue_trigger_create or continue_trigger_list. Only triggers bound to the calling session can be cancelled.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Id of the pending trigger to cancel.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    output,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const sessionId = sessionIdOf(exec?.agent?.session);
      if (sessionId === undefined) return { ok: false, code: 'no_session', error: 'this trigger tool can only be called by a live session agent' };
      const id = typeof args?.id === 'string' ? args.id.trim() : '';
      if (id === '') return { ok: false, code: 'invalid_id', error: 'id is required' };
      const result = manager.cancel(id, { sessionId });
      if (result.ok !== true) return { ok: false, code: result.code ?? 'cancel_failed', error: result.error ?? 'could not cancel trigger' };
      return { ok: true, cancelled: { id: result.task.id, kind: result.task.kind, label: taskLabel(result.task) }, note: 'Trigger cancelled; it will not fire.' };
    },
    presentCall: (args) => ({ card: 'generic', kind: 'other', title: '取消自动触发', rawInput: typeof args?.id === 'string' ? args.id : '' }),
  };

  const listTool = {
    name: 'continue_trigger_list',
    description: 'List the pending automatic triggers bound to THIS session, including their ids, kinds, due times (for timers) and prompts. Use it before cancelling to confirm what is armed.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output,
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      const sessionId = sessionIdOf(exec?.agent?.session);
      if (sessionId === undefined) return { ok: false, code: 'no_session', error: 'this trigger tool can only be called by a live session agent' };
      const tasks = manager.listForSession(sessionId);
      return {
        ok: true,
        triggers: tasks.map((task) => ({
          id: task.id, kind: task.kind, label: taskLabel(task), prompt: task.prompt,
          ...(task.kind === 'timer' ? { dueAt: task.dueAt, dueAtLocal: describeWhen(task.dueAt, now()) } : {}),
          ...(task.notBefore > now() ? { retryingAfter: task.notBefore, lastError: task.lastError } : {}),
        })),
      };
    },
    presentCall: () => ({ card: 'generic', kind: 'read', title: '查看自动触发' }),
  };

  return [createTool, cancelTool, listTool];
}

/** Register the trigger tools on a tools-bearing scope. */
function registerTriggerTools(scope, manager, options) {
  const tools = buildTriggerTools(manager, options);
  for (const tool of tools) {
    try {
      scope.effect(() => scope.tools.register(tool), `${NS}: ${tool.name} tool`);
    } catch (error) {
      scope.logger?.warn?.(`${NS}: 注册 ${tool.name} 失败：${error?.message ?? error}`);
    }
  }
}

// ── full application restart ────────────────────────────────────────────────

/**
 * Delay between the HTTP response and the process exiting so the browser can
 * finish painting the "restarting…" state instead of a connection reset.
 */
const RESTART_RESPONSE_FLUSH_MS = 400;

/**
 * Restart controller for the GUI button.
 *
 * Two modes, chosen once by what this process actually is:
 *  - desktop: this host is the Electron desktop host child. It spawns a detached
 *    relaunch helper that waits for the current app (main + host) to exit, then
 *    starts the same executable again, and then terminates this process cleanly.
 *    Terminating the host child tears down its IPC to main, and the detached
 *    helper makes sure the app is up again even if Electron's own host-failure
 *    handling only shows a recovery dialog. Best-effort exit confirmation from
 *    main is attempted first when Electron offers it via ctx hooks.
 *  - web: this host IS the `dsh web` process (no Electron parent). A relaunch
 *    helper spawns `process.execPath` with the original argv after it exits.
 *
 * The helpers are detached with an unref'd stdio so the browser's next launch
 * happens even though every DSH process dies in between. All exit paths run after
 * the HTTP response has been sent.
 */
export function createRestartController(options = {}) {
  const now = options.now ?? Date.now;
  const log = options.logger ?? { info() {}, warn() {}, error() {} };
  const timers = new Set();
  let state = { status: 'idle', requestedAt: null, detail: null, mode: null };
  const execPath = options.execPath ?? process.execPath;
  const argv = options.argv ?? process.argv;
  const env = options.env ?? process.env;
  const launch = options.launch ?? ((action) => restartDesktopApp(action));

  const later = (ms, fn) => {
    const handle = setTimeout(() => { timers.delete(handle); try { fn(); } catch (error) { log.error?.(`${NS}: restart step failed: ${error?.message ?? error}`); } }, ms);
    try { handle.unref?.(); } catch { /* unref not available */ }
    timers.add(handle);
  };

  return {
    status: () => ({ ...state, now: now() }),
    cancelPending: () => { for (const handle of timers) clearTimeout(handle); timers.clear(); },
    request() {
      if (state.status === 'scheduled' || state.status === 'restarting') {
        return { ok: false, code: 'restart_in_progress', error: 'restart already in progress', status: state.status };
      }
      const mode = detectDesktopLaunch({ execPath, argv, env });
      state = { status: 'scheduled', requestedAt: now(), detail: null, mode: mode.kind };
      // Respond first, then spawn helper + exit on later ticks.
      later(RESTART_RESPONSE_FLUSH_MS, () => {
        try {
          launch({ mode, execPath, argv, env, log, delayMs: 1500 });
          state = { status: 'restarting', requestedAt: state.requestedAt, detail: 'helper spawned', mode: mode.kind };
        } catch (error) {
          state = { status: 'failed', requestedAt: state.requestedAt, detail: String(error?.message ?? error), mode: mode.kind };
          log.error?.(`${NS}: 重启助手启动失败：${state.detail}`);
          return;
        }
        later(600, () => {
          // Graceful teardown through the harness first so persisted sessions flush;
          // fall back to a direct exit after a short grace.
          void Promise.resolve(options.shutdown ? options.shutdown() : null)
            .catch(() => {})
            .finally(() => { setTimeout(() => process.exit(0), 1200); });
        });
      });
      return { ok: true, scheduled: true, mode: mode.kind, state: state.status };
    },
  };
}

// ── plugin entry ────────────────────────────────────────────────────────────

export function apply(ctx, config) {
  const resolved = normalizeConfig(config);
  if (!resolved.enabled) {
    ctx.logger.info(`${NS}: 配置 enabled=false，未挂载。`);
    return;
  }

  /**
   * The decision core, created when the loop driver's `agents` service appears.
   * Null until then, which is why every reader checks it.
   * @type {LoopResumeScheduler | null}
   */
  let core = null;

  /**
   * The autocommit engine.
   *
   * Created eagerly because its routes must answer even in a profile with no loop
   * driver — and because creating it touches no disk: the store is read inside
   * each call, so a document edited outside the panel is picked up on the next
   * request instead of at mount time.
   *
   * The model rewrite is wired here rather than inside the engine so the engine
   * stays a pure policy object that a test can build without a host.
   */
  const autocommit = createEngine({
    env: process.env,
    log: ctx.logger,
    summarize: ({ measurement, draft, selection }) => summarizeCommit({
      ctx,
      selection: selection ?? { provider: '', model: '' },
      measurement,
      draft,
    }),
  });

  /**
   * Live agents by session id. Held at plugin scope so the HTTP routes can
   * report `hasAgent` even when the loop driver is absent.
   */
  const index = new AgentIndex();
  /**
   * The live `agents` scope facade and the session-wake function installed by
   * the deferred agents inject below. Trigger delivery needs both: messages go
   * through agents.withoutInitiator(...).followup(...) and a dormant session is
   * reopened through the same host path auto-resume uses.
   */
  let agentsScope = null;
  let wakeSession = null;
  /**
   * Session-bound automatic triggers: one-shot timers and turn-end prompts,
   * persisted under the plugin's storages directory. They share the agent
   * index with the resume scheduler but never touch its retry budget; each
   * trigger fires at most once and its delivery is attributed to this plugin.
   */
  const triggers = new TriggerManager({
    env: process.env,
    now: Date.now,
    log: ctx.logger,
    resolveAgent: (sessionId) => index.get(sessionId),
    wake: async (sessionId) => {
      if (wakeSession === null) throw new Error('这个 profile 没有循环驱动器，无法重新打开会话');
      return wakeSession(sessionId);
    },
    buildMessage: (text) => buildResumeMessage(text),
    deliver: (agent, message) => {
      const send = () => { agent.followup(message); };
      if (agentsScope !== null && typeof agentsScope.agents?.withoutInitiator === 'function') {
        agentsScope.agents.withoutInitiator(send);
      } else {
        send();
      }
    },
  });
  ctx.effect(() => () => { triggers.dispose(); }, `${NS}: triggers teardown`);

  /** Full application restart (desktop: Electron quit + relaunch helper; web: process exit). */
  const restart = createRestartController({
    env: process.env,
    execPath: process.execPath,
    argv: process.argv,
    logger: ctx.logger,
  });
  ctx.effect(() => () => restart.cancelPending(), `${NS}: restart teardown`);

  /**
   * The authoritative interruption record.
   *
   * Registered on the *plugin* context, not on the injected `agents` scope: the
   * harness dispatches `session/event` on the plugin context (every working
   * listener in this codebase registers it exactly this way), whereas the
   * `agent/*` lifecycle events are dispatched on the injected scope.
   */
  ctx.effect(() => ctx.on('session/event', (session, event) => {
    const sessionIdForTriggers = sessionIdOf(session);
    if (sessionIdForTriggers !== undefined && event?.type === 'turn/end') {
      // A trigger fires only after a NORMALLY COMPLETED model turn. Manual
      // stops, errors, max-tokens cuts and disposed agents never satisfy it,
      // the same classification the interruption detector uses.
      const endKind = event?.data?.reason;
      const completed = endKind?.kind === 'completed' || (endKind?.kind === undefined && event?.data?.ok === true);
      if (completed) triggers.onTurnEnd(sessionIdForTriggers);
    }
    if (core === null) return;
    const id = sessionIdForTriggers;
    if (id === undefined) return;
    const type = event?.type;
    const seq = typeof event?.seq === 'number' ? event.seq : undefined;

    if (type === 'turn/start') {
      // The loop really woke: whatever the cause was, it is over.
      core.clearEpisode(id, 'turn/start');
      return;
    }
    if (type === 'turn/end') {
      // A COMPLETED turn is first-hand proof the link works: the request reached
      // the provider and the answer came back. Told to the monitor, because on a
      // machine whose traffic goes through a TLS-terminating accelerator the
      // outbound probe can fail certificate validation while the real model
      // traffic is fine — and then a probe-only monitor would decide it is
      // permanently offline and refuse to resume forever.
      //
      // Checked BEFORE `classifyInterrupt` so a successful turn cannot be
      // mistaken for anything else, and never on an aborted/failed end: only a
      // clean completion proves the wire.
      const endKind = event?.data?.reason;
      if (endKind?.kind === 'completed') core.noteReachabilityWitness('turn/end');
      else if (endKind?.kind === undefined && event?.data?.ok === true) core.noteReachabilityWitness('turn/end');
    }
    if (type === 'user/message') {
      core.observeInput(id, event?.data?.message ?? event?.data);
      return;
    }

    const reason = classifyInterrupt(event);
    if (reason === null) {
      if (type === 'assistant/message' && stopReasonOf(event) === undefined) core.clearEpisode(id, 'assistant/message ok');
      return;
    }
    let detail = extractFailure(event);
    if (detail === null && reason === 'upstream.truncated') {
      detail = { message: '输出在长度上限处被截断', code: 'MAX_TOKENS' };
    }
    if (detail === null && reason === 'upstream.tool-leak') {
      detail = { message: '模型把工具调用或格式标记当正文输出', code: 'TOOL_LEAK' };
    }
    if (detail === null) detail = { message: undefined, code: reason };
    // Three independent pieces of evidence that this was OUR link, not the account:
    // the error's own shape (adapter-level errno text, a 5xx); the browser's report
    // that this machine went offline around this moment; and — the most reliable
    // here — the standing monitor's OWN measurement that the link was down within
    // the last minute. The last one is what makes the judgement precise instead of
    // textual: a WiFi drop reaches us as "Provider finish_reason: error", a 502 from
    // a tunnel, an empty response, or the harness's `interrupted` closer, none of
    // which say "network" — and the harness's own retry ladder can delay the record
    // by up to ~36 s past the last measurement, so the window has to cover that.
    // `upstream.aborted` is included because that is where the harness's repair
    // closer (`{"kind":"interrupted"}`) lands.
    const ambiguous = reason === 'error' || reason === 'upstream.aborted';
    const networkish = isTransportError(detail) || reason.startsWith('network.')
      || (ambiguous && (core.browserWasOffline() === true || core.linkWasDownWithin()));
    core.observeInterrupt(id, networkish && ambiguous ? 'network.stream' : reason, detail, seq);
  }), `${NS}: session/event`);
  /**
   * A snapshot that works even before the loop driver exists, so the pill can
   * render and explain itself rather than failing every poll.
   */
  const snapshotOf = (sessionId) => (core === null
    ? {
        sessionId, stopped: false, reason: null, detail: null, resumable: false,
        armed: false, resumeAt: 0, networkDown: false, probing: false,
        inFlight: false, attempts: 0, maxAutoResumes: resolved.maxAutoResumes,
        autoResume: resolved.autoResume, autoAllowed: false, text: resolved.text,
        pill: resolved.pill, showReason: resolved.showReason, lastError: null,
        hasAgent: index.get(sessionId) !== undefined, now: Date.now(),
      }
    : core.snapshot(sessionId));

  /** The loop driver is optional in a profile; the routes say so, not throw. */
  const noCore = () => ({ ok: false, error: '这个 profile 没有循环驱动器（agents 服务缺席）' });

  // ── HTTP surface for the Client half ──
  // Sub-paths under the registered prefix `/api/dsh-continue-guard`. The Client
  // addresses them document-relative (`api/dsh-continue-guard/state`) because
  // the GUI is served with <base href="./"> and may sit under a sub-path
  // deployment; a root-absolute fetch would escape the prefix.
  //
  // ⚠️ Registered on the PLUGIN context, not inside the `agents` inject. The
  // pill reaches the host exclusively through these routes, so they must exist
  // in every profile that has a web server — including one where the loop driver
  // never appears. Binding them to a service pair meant the callback never fired
  // and every click answered 404.
  //
  // Every handler takes `(body, query)` — the dispatcher below calls them that
  // way. A handler that only needs the query still declares both, because
  // getting the positions wrong is a 500 on the most-used route.
  const routes = {
    async state(_body, query) {
      const sessionId = query.get('sessionId');
      if (sessionId === null || sessionId === '') return { ok: false, error: 'sessionId required' };
      return { ok: true, value: snapshotOf(sessionId) };
    },
    async list() {
      return {
        ok: true,
        value: {
          now: Date.now(),
          networkDown: core === null ? false : core.networkDown,
          net: core === null ? null : { ...core.net, checking: core.netChecking !== null },
          /**
           * What the boot scan did, so "did it even look?" is answerable from
           * outside the process — this host keeps no plugin log, and a scan that
           * ran yet could not reopen anything used to leave no trace at all.
           */
          startup: core === null ? null : core.startup,
          sessions: index.ids().map((id) => snapshotOf(id)),
        },
      };
    },
    async resume(body) {
      const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : '';
      if (sessionId === '') return { ok: false, error: 'sessionId required' };
      if (core === null) return noCore();
      const result = await core.resumeNow(sessionId);
      return { ok: result.ok === true, value: result, error: result.error ?? result.status };
    },
    async probe() {
      if (core === null) return noCore();
      // Goes through `checkNetwork`, the one probe path, instead of running its
      // own retry ladder: an explicit check must agree with the heartbeat, and a
      // separate implementation is how two verdicts about the same wire drift
      // apart. `sweep` then arms anything waiting rather than making a click-rich
      // UI wait up to a whole interval.
      const net = await core.checkNetwork('api');
      if (net.reachable === true) core.sweep();
      // The whole `net` block, `checking` included: at this point the check has
      // just settled, and a caller that wanted a second opinion would otherwise
      // have to poll /state to find out whether one is still out.
      return { ok: true, value: { ...core.net, checking: core.netChecking !== null } };
    },
    async network(body) {
      if (core === null) return noCore();
      const down = body?.down === true;
      const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : '';
      // Record the browser's opinion BEFORE acting on it: the timestamp is what
      // later answers "was this machine offline when the turn died?".
      core.noteNetworkHint(down);
      if (down) core.onNetworkDown('browser');
      else core.onNetworkRecovered('browser');
      if (sessionId !== '') core.observeNetworkHint(sessionId, down);
      return { ok: true, value: { networkDown: core.networkDown } };
    },
    async clear(body) {
      const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : '';
      if (sessionId === '') return { ok: false, error: 'sessionId required' };
      if (core === null) return { ok: true, value: snapshotOf(sessionId) };
      core.clearEpisode(sessionId, 'client-clear');
      return { ok: true, value: snapshotOf(sessionId) };
    },

    // ── autocommit surface ──────────────────────────────────────────────────
    // Flat names on purpose: the dispatcher keys the table by the path with the
    // prefix stripped, and every existing route is one segment. A nested
    // `repos/add` would work but would make this table the only one with slashes.
    // None of these read `query`, so each takes `body` alone — a handler that
    // declared a second parameter it never used would trip the bundle gate.
    async repos() {
      return { ok: true, value: await autocommit.status() };
    },
    async reposAdd(body) {
      const result = await autocommit.addRepo({
        repoRoot: body?.repoRoot,
        name: body?.name,
        init: body?.init === true,
      });
      return result.ok === true ? { ok: true, value: result.repo } : { ok: false, error: result.error };
    },
    async reposRemove(body) {
      const result = await autocommit.removeRepo(body?.repoRoot);
      return result.ok === true ? { ok: true, value: { removed: body?.repoRoot } } : { ok: false, error: result.error };
    },
    async reposToggle(body) {
      const result = await autocommit.toggleRepo({ repoRoot: body?.repoRoot, enabled: body?.enabled !== false });
      return result.ok === true ? { ok: true, value: result.repo } : { ok: false, error: result.error };
    },
    async tick(body) {
      const result = await autocommit.tick({
        dryRun: body?.dryRun === true,
        only: typeof body?.only === 'string' ? body.only : undefined,
      });
      return { ok: true, value: result };
    },
    async commit(body) {
      const repoRoot = typeof body?.repoRoot === 'string' ? body.repoRoot : '';
      if (repoRoot === '') return { ok: false, error: 'repoRoot required' };
      const result = await autocommit.commitNow(repoRoot);
      return result.action === 'committed'
        ? { ok: true, value: result }
        : { ok: false, error: result.detail ?? result.reason, value: result };
    },
    async settings(body) {
      // GET (no body) returns the document's switches; POST patches them.
      if (body === undefined || body === null) {
        const status = await autocommit.status();
        return {
          ok: true,
          value: {
            enabled: status.enabled,
            messageLlm: status.messageLlm,
            model: status.model,
            interval: status.interval,
            rules: status.rules,
          },
        };
      }
      const result = await autocommit.updateSettings(body);
      return result.ok === true ? { ok: true, value: result.settings } : { ok: false, error: result.error };
    },
    async models() {
      const catalog = await modelCatalog(ctx);
      const status = await autocommit.status();
      return { ok: true, value: { ...catalog, selection: status.model } };
    },
    async commitHold(body) {
      // The popup's two answers. `postpone` cancels this one commit and restarts its
      // clock; `commit` writes it immediately. Both are answered by the engine, which
      // owns the hold, so the panel never has to reason about commit state itself.
      const repoRoot = typeof body?.repoRoot === 'string' ? body.repoRoot.trim() : '';
      const action = typeof body?.action === 'string' ? body.action.trim() : '';
      if (repoRoot === '') return { ok: false, error: 'repoRoot required' };
      return autocommit.holdAction(repoRoot, action);
    },
    // ── session-bound triggers (Continue Guard panel + tools) ──────────────
    async triggers() {
      return { ok: true, value: triggers.list() };
    },
    async triggersCreate(body) {
      const now = triggers.now();
      const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : '';
      if (sessionId === '') return { ok: false, code: 'invalid_session', error: 'sessionId is required' };
      const kind = body?.kind === 'timer' || body?.kind === 'turn_end' ? body.kind : '';
      if (kind === '') return { ok: false, code: 'invalid_trigger', error: 'kind must be "timer" or "turn_end"' };
      const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : '';
      if (prompt === '') return { ok: false, code: 'invalid_prompt', error: 'prompt must not be empty' };
      let dueAt;
      if (kind === 'timer') {
        const direct = typeof body?.dueAt === 'number' && Number.isFinite(body.dueAt) ? body.dueAt : undefined;
        const after = typeof body?.afterSeconds === 'number' && Number.isFinite(body.afterSeconds) ? body.afterSeconds : undefined;
        if (direct !== undefined) dueAt = direct;
        else if (after !== undefined) dueAt = now + Math.round(after * 1000);
        else return { ok: false, code: 'invalid_time', error: 'a timer trigger needs dueAt (epoch ms) or afterSeconds' };
        if (!(dueAt > now)) return { ok: false, code: 'invalid_time', error: 'timer dueAt must be in the future' };
      }
      const result = triggers.create({
        sessionId, kind, prompt,
        label: typeof body?.label === 'string' ? body.label : '',
        dueAt,
        createdBy: 'panel',
      });
      return result.ok === true ? { ok: true, value: result.task } : result;
    },
    async triggersCancel(body) {
      const id = typeof body?.id === 'string' ? body.id.trim() : '';
      if (id === '') return { ok: false, code: 'invalid_id', error: 'id is required' };
      const result = triggers.cancel(id, {
        ...(typeof body?.sessionId === 'string' && body.sessionId.trim() !== '' ? { sessionId: body.sessionId.trim() } : {}),
      });
      return result.ok === true ? { ok: true, value: result.task } : result;
    },
    // ── full application restart (desktop GUI button) ───────────────────────
    async restartStatus() {
      return { ok: true, value: { ...restart.status(), enabled: resolved.restartEnabled !== false } };
    },
    async restartApp(body) {
      // Refuse a bare CSRF-style request: checkOrigin already ran in the
      // dispatcher; require an explicit confirm token so a stray POST cannot
      // close the user's session mid-task.
      if (body?.confirm !== true) return { ok: false, code: 'confirm_required', error: 'restart requires confirm: true' };
      const result = restart.request();
      return result.ok === true ? { ok: true, value: result } : result;
    },
    async handoff(body) {
      // Which workspace does this session belong to? The client needs the id to call
      // `uiWorkspace.startSession(workspaceId, { prompt })`, and the id only exists in
      // DSH's own workspace store — a session does not carry it.
      //
      // Resolving it on the host (instead of guessing from the current view on the
      // client) is what makes the handoff land in the SAME workspace even when the
      // main view has moved to another conversation since.
      const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : '';
      if (sessionId === '') return { ok: false, error: 'sessionId required' };
      const workspace = findWorkspaceForSession(process.env, sessionId);
      return {
        ok: true,
        value: {
          sessionId,
          prompt: `交接（${sessionId}）`,
          workspace: workspace ?? null,
        },
      };
    },
    async workspaces() {
      // The sidebar's own list, so the panel can offer one-click add/remove for the
      // workspaces the user already sees on the left. The sidebar's `⋯` menu has no
      // plugin extension point (see lib/autocommit/workspaces.js), which is why this
      // lives here instead of that menu.
      //
      // The response carries the SOURCE as well as the rows: an empty list because
      // "you have no workspaces" and an empty list because "the host resolved a
      // different DSH_HOME" look identical to the panel otherwise, and the panel then
      // has no way to tell the user which one happened.
      const source = readWorkspaces(process.env);
      let tracked = new Set();
      try {
        const status = await autocommit.status();
        tracked = new Set(status.repos.map((row) => workspaceKey(row.repoRoot)));
      } catch (error) {
        // The list itself is still useful even when the repository scan fails.
        source.error = source.error ?? String(error?.message ?? error);
      }
      return {
        ok: true,
        value: {
          workspaces: source.workspaces.map((row) => ({ ...row, tracked: tracked.has(workspaceKey(row.path)) })),
          source: { home: source.home, file: source.file, exists: source.exists, error: source.error },
        },
      };
    },
  };

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: ROUTE_BASE,
    handler: async (req, res) => {
      const denied = checkOrigin(req);
      if (denied !== null) {
        sendJson(res, 403, { ok: false, error: denied });
        return;
      }
      let url;
      try {
        url = new URL(req.url, 'http://localhost');
      } catch {
        sendJson(res, 400, { ok: false, error: 'bad url' });
        return;
      }
      let path = url.pathname.replace(/\/+$/, '') || '/';
      if (path.startsWith(ROUTE_BASE)) path = path.slice(ROUTE_BASE.length) || '/';
      const name = path.replace(/^\//, '').replace(/\/$/, '');
      const handler = routes[name];
      if (handler === undefined) {
        sendJson(res, 404, { ok: false, error: `unknown route: ${name}` });
        return;
      }
      try {
        const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readBody(req);
        sendJson(res, 200, await handler(body, url.searchParams));
      } catch (error) {
        sendJson(res, 500, { ok: false, error: String(error?.message ?? error) });
      }
    },
  }), `${NS}: http surface`);

  // ── the autocommit sweep ──
  //
  // ONE timer for the whole feature, not one per repository: the engine takes an
  // in-memory chain per repository, so a shared beat cannot make two passes race.
  // Mount does NOT run a pass — installing a plugin must never write a commit
  // before somebody turns the feature on, and the store ships with `enabled:false`
  // precisely so this timer is inert until the panel says otherwise.
  //
  // The cadence is fixed here rather than configurable per repository because the
  // thing it controls is only "how often we LOOK"; whether a snapshot is allowed
  // is decided by the repository's own `nextDueAt`.
  ctx.effect(() => {
    const timer = setInterval(() => {
      void autocommit.tick().catch((error) => {
        ctx.logger.warn(`${NS}: 自动提交一轮失败：${error?.message ?? error}`);
      });
    }, AUTOCOMMIT_BEAT_MS);
    return () => clearInterval(timer);
  }, `${NS}: autocommit beat`);

  // ── the decision core (needs the loop driver) ──
  // `agents` is absent in profiles without a loop driver, so this stays a
  // deferred inject: the plugin still mounts and still serves its HTTP surface
  // there, and the pill reports that no agent is running rather than 404-ing.
  ctx.inject(['agents'], (scope) => {
    /**
     * Reopen a dormant session through the host's recovery path. Shared by
     * startup recovery, auto-resume revival and trigger delivery so a session
     * woken for a trigger gets the same preset tool layer as any other wake.
     */
    const wakeWithHostPath = async (sessionId) => {
      const controller = typeof scope.get === 'function'
        ? scope.get('sessionController')
        : undefined;
      if (controller !== undefined && controller !== null
          && typeof controller.resolveAgent === 'function') {
        const result = await controller.resolveAgent(sessionId);
        if (result !== undefined && result !== null) {
          if (result.error !== undefined) {
            throw new Error(String(result.error?.message ?? result.error));
          }
          if (result.agent !== undefined) return result.agent;
          throw new Error(`sessionController.resolveAgent(${sessionId}) returned neither agent nor error`);
        }
        throw new Error(`sessionController.resolveAgent(${sessionId}) returned nothing`);
      }
      // Minimal hosts / test doubles with no sessionController service: keep the
      // old single-argument facade call (context-free — see the contract note above).
      if (typeof scope.agents?.resume !== 'function') {
        throw new Error('sessionController.resolveAgent 与 agents.resume 均不可用');
      }
      await scope.agents.resume({ resumeSessionId: sessionId });
      return index.get(sessionId);
    };
    agentsScope = scope;
    wakeSession = wakeWithHostPath;
    scope.effect(() => () => {
      if (agentsScope === scope) agentsScope = null;
      if (wakeSession === wakeWithHostPath) wakeSession = null;
    }, `${NS}: trigger wake scope`);

    const created = new LoopResumeScheduler({
      config: resolved,
      now: Date.now,
      log: ctx.logger,
      resolveAgent: (sessionId) => index.get(sessionId),
      // The heartbeat's fast check: targets in parallel, one attempt each, so a
      // check is bounded by a single timeout. `probeRetries`/`probeBackoff*` are
      // deliberately NOT used here — a retry ladder inside a 10 s heartbeat is
      // what made one pass last ~137 s and swallow recovery edges.
      probe: () => probeReachable({
        urls: resolved.probeUrls,
        timeoutMs: resolved.probeTimeoutMs,
      }),
      deliver: async (agent, text, meta) => {
        const message = await buildResumeMessage(text);
        // withoutInitiator: a resume is not some other agent's child task.
        scope.agents.withoutInitiator(() => { agent.followup(message); });
        if (resolved.verbose) {
          ctx.logger.info(`${NS}: followup 已投递（${meta.auto ? '自动' : '手动'}，第 ${meta.attempt} 次）`);
        }
      },
      /**
       * Reopen a session nothing is driving — the ONLY way a session from a
       * previous process ever comes back, because no turn and no status edge
       * exists until an agent does.
       *
       * ⚠️ EXACTLY ONE ARGUMENT. There are two `resume` functions in the harness
       * and only one of them is reachable from here:
       *   · `AgentLoop.resume(ownerCtx, options)` — the loop's own method.
       *   · `agents.resume(options)` — the SERVICE facade (AgentRegistry), which
       *     supplies `ownerCtx = this.ctx` itself and forwards `[ownerCtx, options]`
       *     to the loop.
       * `ctx.agents` is the facade, so passing a context first hands the CONTEXT
       * over as `options`, `options.resumeSessionId` is `undefined`, and the
       * resume dies on a schema check before it ever touches the log. The call
       * then looks like a plain failure and the session silently never comes
       * back. It also repairs an orphan turn on the way (`interruptedTurnClosers`),
       * which is how a crash-killed turn gets closed.
       */
      wake: wakeWithHostPath,
    });
    core = created;

    scope.effect(() => () => {
      created.dispose();
      index.clear();
      if (core === created) core = null;
    }, `${NS}: core teardown`);

    // The retry edge for a failed probe. A link that comes back emits no event
    // anywhere, so without this timer an episode could sit waiting forever.
    scope.effect(() => {
      const timer = setInterval(() => created.sweep(), SWEEP_INTERVAL_MS);
      return () => clearInterval(timer);
    }, `${NS}: resume sweep`);

    // ── the standing network monitor ──
    // Runs from mount, whether or not anything is waiting, because "not
    // connected" and "connected but the upstream is unreachable" share one symptom
    // (a dead turn) and emit no dependable event. The first check is immediate so
    // the plugin knows the link's state before any failure needs it, rather than
    // only after a probe has already failed — that lag is what let the browser's
    // "the link is back" edge be discarded.
    scope.effect(() => {
      let stopped = false;
      void created.checkNetwork('mount');
      const timer = setInterval(() => {
        if (stopped) return;
        void created.checkNetwork('timer');
      }, resolved.netCheckIntervalMs);
      return () => { stopped = true; clearInterval(timer); };
    }, `${NS}: network monitor`);

    // Seed from whatever is already live: `agent/created` only fires for agents
    // born after this plugin loaded, and a profile reload has live agents.
    for (const agent of listAgents(scope)) index.add(agent);

    scope.on('agent/created', ({ agent }) => {
      index.add(agent);
      // An agent that just appeared is idle, and its arrival is the moment a
      // seeded episode becomes actionable. Without this the episode stayed
      // unreachable until something else happened to poke the scheduler — a
      // status edge may never arrive if the agent is published already idle.
      const id = sessionIdOf(agent?.session);
      if (id !== undefined) created.observeIdle(id);
    });
    scope.on('agent/disposed', ({ agent }) => {
      const id = sessionIdOf(agent?.session);
      if (id !== undefined) created.clearEpisode(id, 'agent-disposed');
      index.remove(agent);
    });
    scope.on('agent/status', ({ agent, status }) => {
      const id = sessionIdOf(agent?.session);
      if (id === undefined) return;
      if (String(status).toLowerCase() === 'idle') created.observeIdle(id);
    });
    scope.on('agent/error', ({ agent, error }) => {
      const id = sessionIdOf(agent?.session);
      if (id === undefined) return;
      const record = errorRecordOf(error) ?? { message: String(error?.message ?? error) };
      const reason = isTransportError(record) ? 'network.stream' : 'error';
      created.observeInterrupt(id, reason, record, undefined);
    });
    scope.on('agent/inbox/inserted', ({ agent, message }) => {
      const id = sessionIdOf(agent?.session);
      if (id === undefined) return;
      created.observeInput(id, message);
    });

    /**
     * Startup recovery, once, after the index is seeded and the listeners are
     * attached — so a seeded episode immediately has the idle/status edges it
     * needs to fire. Deferred as a microtask-free async IIFE because `apply()`
     * must return promptly.
     */
    scope.effect(() => {
      let cancelled = false;
      // Close the gate SYNCHRONOUSLY, before the first await: the scan seeds
      // episodes through `observeInterrupt`, which calls `evaluate` → `revive`
      // immediately. Closing it inside the async body would leave a microtask-wide
      // hole where that seeding wakes a session into a half-mounted profile.
      created.startupGateClosed = true;
      void (async () => {
        const startedAt = Date.now();
        // Published BEFORE the scan finishes, so `/list` can tell "still scanning"
        // from "scanned and found nothing" — the difference between slow and broken.
        created.startup = { at: startedAt, done: false, scanned: 0, resumed: 0, woken: 0, skipped: [], items: [], error: null };
        try {
          const summary = await recoverInterruptedSessions({
            config: resolved,
            core: created,
            log: ctx.logger,
            resolveAgent: (sessionId) => index.get(sessionId),
            // The supported crash-recovery path: `agents.resume` repairs the
            // interrupted turn (its own `interruptedTurnClosers`) and publishes an
            // agent for an otherwise dormant session. The single-argument
            // contract and its failure mode are documented on `wake` above; one
            // implementation, so the retry path and the scan cannot drift apart.
            wake: async (sessionId) => {
              await created.wake(sessionId);
              // The published agent may already be idle, in which case no status
              // edge will arrive to arm the delay.
              created.observeIdle(sessionId);
            },
            /**
             * Readiness gate, and the reason this exists.
             *
             * 2026-12-05: every DSH boot woke its interrupted sessions ~6 s after
             * launch, while the profile's preset rows were still mounting. The
             * agent created then carried an EMPTY tool layer (2 tools: the
             * memory plugin's), and it is never rebuilt — `read`, `pwsh`, `grep`,
             * `edit`… all answered `Error: unknown tool` for that session until
             * the app was restarted, and the restart simply replayed the race.
             *
             * So: sleep a short grace, then poll the preset registry until it
             * reports at least one preset, capped by `startupReadyTimeoutMs`.
             * An empty registry is exactly "the profile's preset rows are not
             * loaded yet", which is the condition that must not be woken into.
             */
            isReady: async (entry) => {
              // A context with no service lookup cannot expose a registry, so
              // there is nothing to wait for (minimal hosts, mount harnesses).
              if (typeof scope.get !== 'function') return true;
              const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
              // Creation-time preset lives in the first frame (`session.agentPreset`);
              // any later switch (`agent-preset/selected`) lives in the tail.
              let expected;
              try {
                const head = parseLogLines(readSessionLogHead(entry?.file));
                const tail = parseLogLines(readSessionLogTail(entry?.file, { minLines: 4 }));
                expected = presetOfSession([...head, ...tail], entry);
              } catch {
                expected = undefined; // diagnostic read only: never block recovery on it
              }
              // 2026-12-17：除了注册表非空，还要看这次要恢复的会话自己选的 preset
              // 是否已经挂上并可用。旧实现只等 rows.length > 0，可预设是按声明顺序
              // 逐个 eager-load 的：注册表里 standard 一出现就放行，此时排在后面的
              // work 可能还没注册，或者注册了但这一代 launch/生成还没就绪、随后被
              // 卸载重建。被唤醒的 agent 绑定在这一代上，工具层随它一起没了——
              // 日志里就是 work 会话的 subagent/read/sh 等被 tool-removal 后
              // unknown tool。等目标 preset 出现在 list() 且没有 broken，才放行。
              let lastSeen = null; // 诊断用：超时后打出来是哪一步没过
              const registryReady = async () => {
                const registry = typeof scope.get === 'function' ? scope.get('agentPresets') : undefined;
                if (registry === undefined || registry === null || typeof registry.list !== 'function') {
                  lastSeen = 'registry-unavailable';
                  return false;
                }
                try {
                  const rows = await registry.list();
                  if (!Array.isArray(rows) || rows.length === 0) {
                    lastSeen = 'rows-empty';
                    return false;
                  }
                  if (expected === undefined) {
                    lastSeen = 'rows=' + rows.map((row) => row && row.id).join(',');
                    return true;
                  }
                  const row = rows.find((candidate) => candidate && candidate.id === expected);
                  if (row === undefined) {
                    lastSeen = 'rows=' + rows.map((candidate) => candidate && candidate.id).join(',') + ' expected-missing:' + expected;
                    return false;
                  }
                  if (row.broken !== undefined && row.broken !== null) {
                    lastSeen = expected + ' broken:' + String(row.broken);
                    return false;
                  }
                  lastSeen = 'rows=' + rows.map((candidate) => candidate && candidate.id).join(',') + ' ' + expected + '-ok';
                  return true;
                } catch (error) {
                  lastSeen = 'list-threw:' + String(error && error.message || error);
                  /* the registry is up but not answering yet */
                }
                return false;
              };
              // Fast path first: a host whose preset rows are already mounted
              // (a reload, a warm boot, the mount tests) wakes with no delay.
              if (await registryReady()) return true;
              const deadline = Date.now() + resolved.startupReadyTimeoutMs;
              for (;;) {
                if (Date.now() >= deadline) {
                  ctx.logger.info(`${NS}: 等预设${expected === undefined ? '注册表' : ` ${expected} `}超时（${resolved.startupReadyTimeoutMs}ms，最后看到 ${lastSeen}），照常唤醒`);
                  return false;
                }
                await sleep(resolved.startupReadyPollMs);
                if (await registryReady()) return true;
              }
            },
            /**
             * Watchdog: read the tool count of the request the wake produced.
             * A healthy resume carries the whole preset catalog; ≤2 means the
             * agent was born without one, and the session is about to fail every
             * tool call, so say so once instead of waiting for the person to
             * notice.
             */
            watchTools: async (entry) => {
              if (!(resolved.startupToolWatchdogMs > 0)) return null;
              await new Promise((resolve) => setTimeout(resolve, resolved.startupToolWatchdogMs));
              const events = parseLogLines(readSessionLogTail(entry.file, { minLines: 4 }));
              let last = null;
              for (const event of events) {
                if (event !== null && typeof event === 'object' && event.type === 'request/header') last = event;
              }
              if (last === null) return null;
              const tools = last?.data?.header?.tools;
              const count = Array.isArray(tools) ? tools.length : 0;
              return {
                tools: count,
                warning: count <= 2
                  ? `唤醒后首个请求只带 ${count} 个工具：预设插件未挂载，该会话的工具调用会全部报 unknown tool`
                  : null,
              };
            },
          });
          if (cancelled) return;
          created.startup = { at: startedAt, ms: Date.now() - startedAt, done: true, ...summary };
          if (resolved.verbose || summary.resumed > 0) {
            ctx.logger.info(
              `${NS}: 启动扫描完成（查看 ${summary.scanned} 个会话，判定中断 ${summary.resumed}，唤醒 ${summary.woken}`
              + `${summary.deferred > 0 ? `，排队待唤醒 ${summary.deferred}` : ''}）`,
            );
          }
          // A wake that failed inside the scan has already asked `revive` for a
          // retry (see `recoverInterruptedSessions`), so there is nothing to mop up
          // here: a second request from this side would only be a duplicate.
        } catch (error) {
          // Recovery is a convenience: a failure here must never take the
          // plugin (or the boot) down with it.
          created.startup = {
            at: startedAt, ms: Date.now() - startedAt, done: true, scanned: 0, resumed: 0, woken: 0, skipped: [], items: [],
            error: String(error?.message ?? error),
          };
          ctx.logger.info(`${NS}: 启动扫描失败：${error?.message ?? error}`);
        } finally {
          // Open the gate no matter how the scan ended: the profile is as mounted
          // as it is going to get, and a closed gate would strand every episode
          // (including the ones the scan deliberately deferred).
          created.startupGateClosed = false;
          created.pumpStartupQueue();
        }
      })();
      return () => {
        cancelled = true;
      };
    }, `${NS}: startup recovery`);

    ctx.logger.info(
      `${NS}: 续跑核心已挂载（自动续跑 ${resolved.autoResume ? '开' : '关'}，延时 ${resolved.resumeDelayMs}ms，上限 ${resolved.maxAutoResumes} 次，探测 ${resolved.probeUrls.length} 个目标）`,
    );
  });

  // ── model-facing trigger tools ──────────────────────────────────────────────
  // `tools` is deferred like `agents`: a profile without a tool registry still
  // mounts the panel and the pill, it simply has no trigger tools. The tools act
  // for the calling agent's own session only; a call without a caller agent is
  // refused instead of guessed at.
  ctx.inject(['tools'], (scope) => {
    registerTriggerTools(scope, triggers, {
      env: process.env,
      now: () => triggers.now(),
    });
  });

  ctx.logger.info(`${NS}: 已挂载（HTTP 路由 ${ROUTE_BASE} 已注册）`);
}

export const name = NS;

/**
 * `webServer` is a HARD dependency, declared statically so the Loader waits for
 * the HTTP server before calling `apply()` and `ctx.webServer` is usable here.
 *
 * `agents` is deliberately NOT in this list: it is absent in profiles without a
 * loop driver, and a static dependency on it would leave the whole plugin —
 * including the pill's HTTP surface — pending forever there. It is requested
 * with a deferred `ctx.inject` inside `apply()` instead.
 */
export const inject = ['webServer'];
