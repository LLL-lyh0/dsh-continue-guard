/**
 * The one file this feature persists: `$DSH_HOME/storages/dsh-continue-guard/repos.json`.
 *
 * Settings and per-repository state live together on purpose. Splitting them
 * (config in `cordis.patch.yml`, state in a second file) creates a second source
 * of truth for the same knob, and then "the panel shows 10 minutes but it commits
 * every 30" becomes possible. The bundle patch therefore ships `config: {}` and
 * everything editable is edited here, through the panel.
 *
 * The file is NOT `<git-dir>/autosave-state.json`: that name belongs to
 * GitAutoManager and holds a Go struct (`lastAutoSHA`, `revertedFrom`, …). Sharing
 * it would have each implementation corrupt the other's parse.
 *
 * Writes are atomic (temp + rename) so a host killed mid-write leaves the previous
 * document intact rather than a truncated JSON that resets every chain.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_INTERVAL } from './interval.js';
import { DEFAULT_RULES } from './decide.js';

/** Bumped when a shape change would need a migration. */
export const STORE_VERSION = 1;

/** How many commit records the panel keeps. */
export const HISTORY_LIMIT = 200;

const NS = 'dsh-continue-guard';

/** `$DSH_HOME`, else `~/.dsh` — the same resolution the session scanner uses. */
export function dshHome(env = process.env) {
  const fromEnv = typeof env?.DSH_HOME === 'string' ? env.DSH_HOME.trim() : '';
  if (fromEnv !== '') return fromEnv;
  try {
    return join(homedir(), '.dsh');
  } catch {
    return '';
  }
}

/** Directory holding this plugin's state. */
export function storeDir(env = process.env) {
  const home = dshHome(env);
  return home === '' ? '' : join(home, 'storages', NS);
}

/** Absolute path of the state document. */
export function storeFile(env = process.env) {
  const dir = storeDir(env);
  return dir === '' ? '' : join(dir, 'repos.json');
}

/** A fresh document: feature OFF, so installing the plugin never commits alone. */
export function emptyStore() {
  return {
    version: STORE_VERSION,
    enabled: false,
    /** Empty provider = auto: walk the catalogue in order. */
    model: { provider: '', model: '' },
    /** Whether the model may rewrite the subject at all. */
    messageLlm: true,
    interval: { ...DEFAULT_INTERVAL },
    rules: { ...DEFAULT_RULES },
    repos: [],
    history: [],
    updatedAt: 0,
  };
}

/** One repository row, with the chain state the interval needs. */
export function normalizeRepo(input) {
  const repoRoot = String(input?.repoRoot ?? '').trim();
  const name = String(input?.name ?? '').trim();
  return {
    repoRoot,
    name: name === '' ? lastSegment(repoRoot) : name,
    enabled: input?.enabled !== false,
    /** Smoothed changed-line average; drives the interval. */
    emaLines: Number(input?.emaLines) || 0,
    /** Epoch ms the next snapshot is allowed. */
    nextDueAt: Number(input?.nextDueAt) || 0,
    /** Epoch ms of the last snapshot this plugin wrote. */
    lastCommitAt: Number(input?.lastCommitAt) || 0,
    /**
     * Epoch ms when the current batch of changes was first seen and not committed.
     *
     * `0` means "nothing pending". It exists only so the write-quiet gate can be
     * bounded: a repository that has never committed has no `lastCommitAt` to
     * measure a wait from, and without this the defer ceiling could never be
     * reached — which is exactly how a continuously edited repository used to go
     * forever without a snapshot.
     */
    pendingSince: Number(input?.pendingSince) || 0,
    /**
     * A commit that has been decided but not yet written, waiting out the notice
     * window so the user can postpone it.
     *
     * `null` means "nothing is being announced". The decision itself is not stored
     * here — it is recomputed on the next pass — only the window: without a stored
     * `expiresAt` every tick would restart the countdown and the commit would never
     * happen, which is the same failure the quiet-period ceiling just fixed.
     */
    hold: normalizeHold(input?.hold),
    /**
     * Epoch ms before which this repository must not be committed, set only by a
     * user postponing a notice.
     *
     * It is a separate field rather than a pushed `nextDueAt` because the deadline
     * is *recomputed* every pass — a growing change must pull it earlier — so writing
     * the postpone into that slot would be overwritten on the next tick. On a
     * repository that has never committed there is no deadline to push at all: the
     * timer answers "due now" every pass, which made postponing a no-op.
     */
    postponedUntil: Number(input?.postponedUntil) || 0,
    /**
     * Consecutive failed commit attempts, and the epoch ms before which an
     * automatic attempt must not be repeated. Both survive restarts: a locked
     * file fails identically after a restart, and without the persisted hold the
     * next beat announces the same doomed commit again.
     */
    failStreak: Math.max(0, Math.round(Number(input?.failStreak) || 0)),
    retryAt: Math.max(0, Number(input?.retryAt) || 0),
    /** Short SHA of that commit, for the panel. */
    lastSha: typeof input?.lastSha === 'string' ? input.lastSha : '',
    /** `{ at, reason, detail }` of the most recent verdict. */
    lastResult: input?.lastResult && typeof input.lastResult === 'object' ? input.lastResult : null,
  };
}

function lastSegment(path) {
  const normalized = String(path ?? '').replace(/[\\/]+$/, '');
  const at = Math.max(normalized.lastIndexOf('\\'), normalized.lastIndexOf('/'));
  return at >= 0 ? normalized.slice(at + 1) : normalized;
}

/**
 * Coerce a stored hold, dropping anything that could not have been written by this
 * plugin (a half-written document must not freeze a repository forever).
 */
function normalizeHold(value) {
  if (value === null || typeof value !== 'object') return null;
  const at = Number(value.at) || 0;
  const expiresAt = Number(value.expiresAt) || 0;
  if (at <= 0 || expiresAt <= 0) return null;
  return {
    at,
    expiresAt,
    files: Number(value.files) || 0,
    lines: Number(value.lines) || 0,
    added: Number(value.added) || 0,
    deleted: Number(value.deleted) || 0,
    forced: value.forced === true,
    // True once the popup has acknowledged the notice and the window was
    // restarted from that moment, so a late-arriving card still gets a full
    // `noticeSeconds`. Reset by re-arming the hold on the next decision.
    seen: value.seen === true,
    // Brief change summary for the notification card (top directories). Kept
    // bounded so a hostile/half-written store cannot inflate the popup.
    areas: Array.isArray(value.areas) ? value.areas.slice(0, 6).map((a) => ({
      area: String(a?.area ?? ''),
      added: Number(a?.added) || 0,
      deleted: Number(a?.deleted) || 0,
      files: Number(a?.files) || 0,
    })).filter((a) => a.area !== '') : [],
  };
}

function clampNumber(value, fallback, min, max) {  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(Math.max(number, min), max);
}

/**
 * Coerce whatever is on disk into a usable document.
 *
 * Never throws and never drops a repository for being weird: a typo in the file
 * must degrade a field to its default, not wipe the list the user built.
 */
export function normalizeStore(parsed) {
  const base = emptyStore();
  const raw = parsed && typeof parsed === 'object' ? parsed : {};

  const interval = raw.interval && typeof raw.interval === 'object' ? raw.interval : {};
  const rules = raw.rules && typeof raw.rules === 'object' ? raw.rules : {};
  const minMinutes = clampNumber(interval.minMinutes, DEFAULT_INTERVAL.minMinutes, 1, 1440);
  const maxMinutes = clampNumber(interval.maxMinutes, DEFAULT_INTERVAL.maxMinutes, minMinutes, 1440);

  const repos = Array.isArray(raw.repos) ? raw.repos.map(normalizeRepo) : [];
  const seen = new Set();
  const unique = [];
  for (const repo of repos) {
    if (repo.repoRoot === '') continue;
    const key = repo.repoRoot.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(repo);
  }

  return {
    version: STORE_VERSION,
    enabled: raw.enabled === true,
    model: {
      provider: typeof raw.model?.provider === 'string' ? raw.model.provider : '',
      model: typeof raw.model?.model === 'string' ? raw.model.model : '',
    },
    messageLlm: raw.messageLlm !== false,
    interval: {
      minMinutes,
      maxMinutes,
      emaAlpha: clampNumber(interval.emaAlpha, DEFAULT_INTERVAL.emaAlpha, 0.01, 1),
      littleLines: clampNumber(interval.littleLines, DEFAULT_INTERVAL.littleLines, 0, 1e6),
      busyLines: clampNumber(interval.busyLines, DEFAULT_INTERVAL.busyLines, 0, 1e7),
    },
    rules: {
      enabled: raw.enabled === true, // the document-level switch is authoritative
      minChangedLines: Math.round(clampNumber(rules.minChangedLines, DEFAULT_RULES.minChangedLines, 0, 1e6)),
      minBinaryFiles: Math.round(clampNumber(rules.minBinaryFiles, DEFAULT_RULES.minBinaryFiles, 0, 1000)),
      writeQuietSeconds: Math.round(clampNumber(rules.writeQuietSeconds, DEFAULT_RULES.writeQuietSeconds, 0, 3600)),
      maxDeferMinutes: Math.round(clampNumber(rules.maxDeferMinutes, DEFAULT_RULES.maxDeferMinutes, 0, 1440)),
      /**
       * How long a decided commit is announced before it is written, in seconds.
       * `0` turns the notice off and commits immediately when the gates pass.
       */
      noticeSeconds: Math.round(clampNumber(rules.noticeSeconds, DEFAULT_RULES.noticeSeconds, 0, 600)),
    },
    repos: unique,
    history: Array.isArray(raw.history) ? raw.history.slice(0, HISTORY_LIMIT) : [],
    updatedAt: Number(raw.updatedAt) || 0,
  };
}

/** Read the document; a missing or corrupt file yields a fresh one. */
export function loadStore(env = process.env) {
  const file = storeFile(env);
  if (file === '' || !existsSync(file)) return emptyStore();
  try {
    return normalizeStore(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    // Corrupt JSON: start clean rather than wedging the feature. The previous
    // document is left on disk untouched so it can be inspected.
    return emptyStore();
  }
}

/**
 * Write the document atomically.
 *
 * The temp file sits beside the target and the rename is the commit point, so a
 * crash leaves either the old document or the new one, never a half-written one.
 *
 * @returns {{ok:boolean, error?:string}}
 */
export function saveStore(store, env = process.env) {
  const dir = storeDir(env);
  const file = storeFile(env);
  if (file === '') return { ok: false, error: 'no DSH home' };
  try {
    mkdirSync(dir, { recursive: true });
    const document = { ...normalizeStore(store), updatedAt: Date.now() };
    const temp = `${file}.tmp`;
    writeFileSync(temp, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
    renameSync(temp, file);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}

/** Take a defensive copy so a caller cannot mutate the loaded document in place. */
export function cloneStore(store) {
  return JSON.parse(JSON.stringify(store));
}
