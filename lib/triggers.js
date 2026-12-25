/**
 * Session-bound automatic triggers for dsh-continue-guard.
 *
 * A trigger is a one-shot instruction a user (through the management panel) or
 * the model (through the continue_trigger_* tools) binds to ONE session. When
 * its trigger condition is met, the stored prompt is delivered to that same
 * session as a plugin-attributed user message — never as a real user message
 * and never as a fabricated host attestation.
 *
 * Two trigger kinds:
 *   - `timer`    — fires once at `dueAt` (epoch ms).
 *   - `turn_end` — fires once right after the next successfully completed model
 *                  turn of the bound session.
 *
 * Node builtins only: this module is reached from a `link:`-installed bundle
 * whose real path has no node_modules/@deepseek-ai, the same constraint the
 * host half documents at the top of index.js.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dshHome } from './autocommit/store.js';

export const NS = 'dsh-continue-guard';
export const TRIGGER_STORE_VERSION = 1;
export const TRIGGER_HISTORY_LIMIT = 20;
export const MAX_PROMPT_CHARS = 8000;
export const MAX_LABEL_CHARS = 120;
export const MAX_SESSION_ID_CHARS = 200;
export const MAX_TASKS_TOTAL = 200;
export const MAX_TASKS_PER_SESSION = 30;
export const MAX_DELIVERY_ATTEMPTS = 4;
export const RETRY_BASE_MS = 5000;
export const RETRY_MAX_MS = 60000;
/** setTimeout overflows past 2^31-1 ms (~24.8 days); longer waits are re-armed in chunks. */
export const MAX_TIMER_CHUNK_MS = 0x7fffffff;
export const MAX_AFTER_SECONDS = 365 * 24 * 60 * 60;

/** Directory holding this plugin's state; same root as the autocommit store. */
export function triggersDir(env = process.env) {
  const home = dshHome(env);
  return home === '' ? '' : join(home, 'storages', NS);
}

/** Absolute path of the trigger store document. */
export function triggersFile(env = process.env) {
  const dir = triggersDir(env);
  return dir === '' ? '' : join(dir, 'triggers.json');
}

export function emptyTriggerStore() {
  return { version: TRIGGER_STORE_VERSION, tasks: [], history: [] };
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Normalize one persisted/incoming task. Returns null for anything that cannot
 * be delivered safely (bad kind, empty prompt, timer without a due time...).
 */
export function normalizeTask(input) {
  if (input === null || typeof input !== 'object') return null;
  const kind = input.kind === 'timer' ? 'timer' : input.kind === 'turn_end' ? 'turn_end' : null;
  if (kind === null) return null;
  const id = typeof input.id === 'string' && input.id.trim() !== '' ? input.id.trim().slice(0, 120) : randomUUID();
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
  if (sessionId === '' || sessionId.length > MAX_SESSION_ID_CHARS) return null;
  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
  if (prompt === '' || prompt.length > MAX_PROMPT_CHARS) return null;
  const label = typeof input.label === 'string' ? input.label.trim().slice(0, MAX_LABEL_CHARS) : '';
  const createdAt = finiteNumber(input.createdAt) ?? Date.now();
  const dueAt = finiteNumber(input.dueAt);
  if (kind === 'timer' && (dueAt === undefined || dueAt <= 0)) return null;
  const attempts = Number.isInteger(input.attempts) && input.attempts > 0 ? input.attempts : 0;
  const notBefore = finiteNumber(input.notBefore) ?? 0;
  const lastError = typeof input.lastError === 'string' ? input.lastError : null;
  const createdBy = input.createdBy === 'panel' ? 'panel' : 'tool';
  return {
    id, sessionId, kind, prompt, label, createdAt,
    ...(kind === 'timer' ? { dueAt } : {}),
    attempts, notBefore, lastError, createdBy,
  };
}

/** Read the trigger document; a missing or corrupt file yields an empty store. */
export function loadTriggerStore(file) {
  if (file === '' || !existsSync(file)) return emptyTriggerStore();
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    if (raw === null || typeof raw !== 'object') return emptyTriggerStore();
    const tasks = Array.isArray(raw.tasks) ? raw.tasks.map(normalizeTask).filter((task) => task !== null) : [];
    const history = Array.isArray(raw.history)
      ? raw.history.filter((row) => row !== null && typeof row === 'object').slice(0, TRIGGER_HISTORY_LIMIT)
      : [];
    return { version: TRIGGER_STORE_VERSION, tasks, history };
  } catch {
    // Corrupt JSON reads as an empty store; the old file stays on disk for
    // inspection until the next successful save replaces it.
    return emptyTriggerStore();
  }
}

/** Write the trigger document atomically (temp beside target + rename). */
export function saveTriggerStore(file, document) {
  if (file === '') return { ok: false, error: 'no DSH home' };
  try {
    mkdirSync(join(file, '..'), { recursive: true });
    const payload = {
      version: TRIGGER_STORE_VERSION,
      tasks: Array.isArray(document?.tasks) ? document.tasks : [],
      history: Array.isArray(document?.history) ? document.history.slice(0, TRIGGER_HISTORY_LIMIT) : [],
    };
    const temp = `${file}.tmp-${process.pid}`;
    writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    renameSync(temp, file);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}

/** A public copy of one task (never hands out internal references). */
export function publicTask(task) {
  return { ...task };
}

/** Human label used when no explicit label was given. */
export function taskLabel(task) {
  if (typeof task.label === 'string' && task.label.trim() !== '') return task.label.trim();
  const firstLine = String(task.prompt ?? '').split(/\r?\n/)[0].trim();
  return firstLine.length > 48 ? `${firstLine.slice(0, 47)}…` : firstLine;
}

/** When a task is next eligible for delivery (epoch ms). */
export function readyAt(task, fallback = Number.POSITIVE_INFINITY) {
  const base = task.kind === 'timer' ? task.dueAt : 0;
  const notBefore = task.notBefore ?? 0;
  return Math.max(base, notBefore, 0) || fallback;
}

/**
 * Owns the persisted tasks, their single shared timer, and delivery.
 *
 * Options:
 *   env, file, now, setTimeout, clearTimeout — injectable for tests;
 *   resolveAgent(sessionId) → live agent | undefined;
 *   wake(sessionId) → Promise<agent> — reopen a session with no live agent;
 *   buildMessage(text) → Promise<UserMessage> — plugin-sourced message;
 *   deliver(agent, message) — enqueue/wake exactly like auto-resume;
 *   log — logger with warn/info.
 */
export class TriggerManager {
  constructor(options = {}) {
    this.env = options.env ?? process.env;
    this.file = options.file ?? triggersFile(this.env);
    this.now = options.now ?? Date.now;
    this.setTimeout = options.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimeout = options.clearTimeout ?? ((handle) => clearTimeout(handle));
    this.resolveAgent = options.resolveAgent ?? (() => undefined);
    this.wake = options.wake ?? null;
    this.deliver = options.deliver ?? null;
    this.buildMessage = options.buildMessage ?? null;
    this.log = options.log ?? { info() {}, warn() {} };
    this.tasks = new Map();
    this.history = [];
    this.timer = null;
    this.disposed = false;
    const loaded = loadTriggerStore(this.file);
    for (const task of loaded.tasks) {
      if (!this.tasks.has(task.id)) this.tasks.set(task.id, task);
    }
    this.history = loaded.history;
    this.scheduleNext();
  }

  /** Persist the current task map and history. */
  save() {
    const result = saveTriggerStore(this.file, { tasks: [...this.tasks.values()], history: this.history });
    if (result.ok !== true) this.log.warn(`${NS}: 触发任务保存失败（${result.error}）`);
    return result;
  }

  /** Pending tasks and recent delivery history plus the host clock. */
  list() {
    return {
      tasks: [...this.tasks.values()].map(publicTask).sort((a, b) => a.createdAt - b.createdAt),
      history: this.history.map((row) => ({ ...row })),
      now: this.now(),
    };
  }

  /** Pending tasks bound to one session. */
  listForSession(sessionId) {
    return [...this.tasks.values()].filter((task) => task.sessionId === sessionId).map(publicTask).sort((a, b) => a.createdAt - b.createdAt);
  }

  /**
   * Add one trigger. Returns { ok:true, task } or a structured refusal.
   * The caller is responsible for parsing wall-clock inputs into `dueAt`.
   */
  create(input = {}) {
    if (this.disposed) return { ok: false, code: 'disposed', error: 'the trigger manager is disposed' };
    const task = normalizeTask({
      id: randomUUID(),
      sessionId: input.sessionId,
      kind: input.kind,
      prompt: input.prompt,
      label: input.label,
      createdAt: this.now(),
      dueAt: input.dueAt,
      attempts: 0,
      notBefore: 0,
      createdBy: input.createdBy === 'panel' ? 'panel' : 'tool',
    });
    if (task === null) {
      if (input.kind !== 'timer' && input.kind !== 'turn_end') return { ok: false, code: 'invalid_trigger', error: 'trigger must be "timer" or "turn_end"' };
      if (typeof input.sessionId !== 'string' || input.sessionId.trim() === '') return { ok: false, code: 'invalid_session', error: 'sessionId is required' };
      const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
      if (prompt === '') return { ok: false, code: 'invalid_prompt', error: 'prompt must not be empty' };
      if (prompt.length > MAX_PROMPT_CHARS) return { ok: false, code: 'invalid_prompt', error: `prompt must not exceed ${MAX_PROMPT_CHARS} characters` };
      return { ok: false, code: 'invalid_time', error: 'a timer trigger needs a finite positive dueAt' };
    }
    if (this.tasks.size >= MAX_TASKS_TOTAL) {
      return { ok: false, code: 'too_many_triggers', error: `at most ${MAX_TASKS_TOTAL} pending triggers are allowed` };
    }
    if (this.listForSession(task.sessionId).length >= MAX_TASKS_PER_SESSION) {
      return { ok: false, code: 'too_many_triggers', error: `at most ${MAX_TASKS_PER_SESSION} pending triggers per session are allowed` };
    }
    this.tasks.set(task.id, task);
    const saved = this.save();
    if (saved.ok !== true) {
      this.tasks.delete(task.id);
      return { ok: false, code: 'store_unwritable', error: saved.error ?? 'could not save triggers' };
    }
    this.scheduleNext();
    return { ok: true, task: publicTask(task) };
  }

  /**
   * Cancel one pending task by id. With `sessionId`, only a task bound to that
   * session may be cancelled (the model-facing tool's tenant fence).
   */
  cancel(id, options = {}) {
    const key = typeof id === 'string' ? id.trim() : '';
    if (key === '') return { ok: false, code: 'invalid_id', error: 'id is required' };
    const task = this.tasks.get(key);
    if (task === undefined) return { ok: false, code: 'trigger_not_found', error: `no pending trigger with id "${key}"` };
    if (typeof options.sessionId === 'string' && options.sessionId !== '' && task.sessionId !== options.sessionId) {
      return { ok: false, code: 'trigger_not_found', error: `no pending trigger with id "${key}" in this session` };
    }
    this.tasks.delete(key);
    this.save();
    this.scheduleNext();
    return { ok: true, task: publicTask(task) };
  }

  /**
   * A completed model turn just ended in `sessionId`. Every pending turn_end
   * trigger of that session fires once, in creation order, and is removed
   * synchronously so a second turn/end cannot deliver it again.
   */
  onTurnEnd(sessionId) {
    if (this.disposed) return 0;
    const now = this.now();
    const due = [...this.tasks.values()]
      .filter((task) => task.kind === 'turn_end' && task.sessionId === sessionId && (task.notBefore ?? 0) <= now)
      .sort((a, b) => a.createdAt - b.createdAt);
    if (due.length === 0) return 0;
    for (const task of due) this.tasks.delete(task.id);
    this.save();
    // Defer one microtask so the loop finishes its own turn/end bookkeeping
    // first; followup() then either joins the live driver's next-turn inbox or
    // wakes an idle agent. Both are the normal delivery path.
    for (const task of due) {
      Promise.resolve().then(() => this.deliverTask(task));
    }
    return due.length;
  }

  /** One-shot timer tick: take everything ready right now and deliver it. */
  onTimer() {
    if (this.disposed) return;
    const now = this.now();
    const due = [...this.tasks.values()]
      .filter((task) => readyAt(task) <= now)
      .sort((a, b) => readyAt(a) - readyAt(b) || a.createdAt - b.createdAt);
    for (const task of due) this.tasks.delete(task.id);
    if (due.length > 0) this.save();
    for (const task of due) void this.deliverTask(task);
    this.scheduleNext();
  }

  /** Arm one shared timer for the earliest eligible task; re-arms when nothing is due. */
  scheduleNext() {
    if (this.timer !== null) {
      try { this.clearTimeout(this.timer); } catch { /* already fired */ }
      this.timer = null;
    }
    if (this.disposed) return;
    let next = Number.POSITIVE_INFINITY;
    for (const task of this.tasks.values()) {
      const at = readyAt(task);
      if (at < next) next = at;
    }
    if (!Number.isFinite(next)) return;
    const delay = Math.max(0, Math.min(next - this.now(), MAX_TIMER_CHUNK_MS));
    const handle = this.setTimeout(() => {
      this.onTimer();
    }, delay);
    this.timer = handle ?? 1;
    try {
      if (handle !== null && typeof handle === 'object' && typeof handle.unref === 'function') handle.unref();
    } catch { /* fake timers may return primitives */ }
  }

  async deliverTask(task) {
    if (this.disposed) return;
    try {
      if (typeof this.buildMessage !== 'function' || typeof this.deliver !== 'function') {
        throw new Error('trigger delivery is unavailable in this profile');
      }
      let agent = this.resolveAgent(task.sessionId);
      if (agent === undefined || agent === null) {
        if (typeof this.wake !== 'function') throw new Error('the bound session has no live agent and cannot be reopened');
        agent = await this.wake(task.sessionId);
        if (agent === undefined || agent === null) throw new Error('reopening the bound session returned no agent');
      }
      const message = await this.buildMessage(task.prompt);
      this.deliver(agent, message);
      this.record(task, 'sent', null);
    } catch (error) {
      this.handleFailure(task, String(error?.message ?? error));
    }
  }

  handleFailure(task, message) {
    if (this.disposed) return;
    const attempts = (task.attempts ?? 0) + 1;
    if (attempts < MAX_DELIVERY_ATTEMPTS) {
      const delay = Math.min(RETRY_BASE_MS * 2 ** (attempts - 1), RETRY_MAX_MS);
      const retry = { ...task, attempts, lastError: message, notBefore: this.now() + delay };
      this.tasks.set(task.id, retry);
      this.log.warn(`${NS}: 触发 ${task.id} 投递失败（${message}），${Math.round(delay / 1000)} 秒后重试（第 ${attempts} 次）`);
      this.save();
      this.scheduleNext();
      return;
    }
    this.log.warn(`${NS}: 触发 ${task.id} 投递失败，已放弃：${message}`);
    this.record(task, 'failed', message);
  }

  record(task, outcome, error) {
    this.history.unshift({
      id: task.id,
      sessionId: task.sessionId,
      kind: task.kind,
      label: taskLabel(task),
      prompt: task.prompt,
      at: this.now(),
      outcome,
      ...(error === null ? {} : { error }),
    });
    this.history = this.history.slice(0, TRIGGER_HISTORY_LIMIT);
    this.save();
  }

  dispose() {
    this.disposed = true;
    if (this.timer !== null) {
      try { this.clearTimeout(this.timer); } catch { /* ignore */ }
      this.timer = null;
    }
  }
}
