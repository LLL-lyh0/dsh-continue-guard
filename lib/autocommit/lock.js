/**
 * Repository write lock: one committer per work tree, and a hard rule about WHY
 * the lock has to have its own name.
 *
 * ## The lock name is a safety boundary, not a convention
 *
 * `E:\GitAutoManager` ships a Unity bootstrap (`launcher/AutoSaveLauncher.cs`)
 * that reads `<git-dir>/autosave-daemon.lock`, parses `pid|unix`, and — once the
 * lock looks older than `MaxProcessLifetimeHours` (24 h) — calls
 * `KillQuietly(GetProcessById(pid))`.
 *
 * That is fine for a daemon the launcher started itself. It is NOT fine for this
 * plugin: we run inside the DSH host process, so writing our own pid into that
 * file would hand Unity a licence to kill DeepSeek Harness after it has been
 * open for a day. Measured against the source, not guessed.
 *
 * So this module writes `autosave-plugin.lock` and only ever *reads* the daemon
 * lock.
 *
 * ## What the four answers mean
 *
 * - `daemon-owned` — GitAutoManager holds the repo. We do not write at all; the
 *   panel reports who is committing. Two writers on one index is how you get
 *   `index.lock` contention and interleaved commits.
 * - `plugin` — we hold it. Commit.
 * - `other` — another process (or another copy of this plugin) holds ours.
 * - `free` — nobody holds it; acquire and commit.
 */

import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';

/** Our lock file, inside the git dir so it never enters the work tree. */
export const PLUGIN_LOCK_NAME = 'autosave-plugin.lock';
/** GitAutoManager's lock file. READ ONLY — see the module comment. */
export const DAEMON_LOCK_NAME = 'autosave-daemon.lock';

/**
 * Is `pid` a live process?
 *
 * `process.kill(pid, 0)` is the Node equivalent of the Unix existence probe and
 * works on Windows too. Verified on this machine: an absent pid answers ESRCH,
 * and a live pid owned by somebody else answers EPERM — which still proves the
 * process exists, so EPERM must count as alive. A non-positive pid is never
 * alive (pid 0 is the process-group sentinel and answers success).
 */
export function isProcessAlive(pid) {
  const value = Number(pid);
  if (!Number.isInteger(value) || value <= 0) return false;
  try {
    process.kill(value, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/**
 * Parse a `pid|unix` lock written by either implementation.
 *
 * Returns `null` for anything unparseable, including the empty or truncated file
 * a process killed mid-write leaves behind — the caller treats that as a stale
 * lock and takes over, which is what the Go original does.
 */
export function readLock(file) {
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const parts = String(raw).trim().split('|');
  const pid = Number(parts[0]);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const at = Number(parts[1]);
  return { pid, at: Number.isFinite(at) && at > 0 ? at * 1000 : 0, raw: String(raw).trim() };
}

/** Write our own lock. `wx` is `O_CREAT|O_EXCL`, so two processes cannot both win. */
function createLock(file) {
  const handle = openSync(file, 'wx');
  try {
    writeSync(handle, `${process.pid}|${Math.floor(Date.now() / 1000)}`);
  } finally {
    closeSync(handle);
  }
}

/** Remove a lock we know is stale. Missing is fine. */
function clearLock(file) {
  try {
    unlinkSync(file);
  } catch {
    /* somebody else already removed it */
  }
}

/** Injection seam so tests can claim a pid is alive without spawning one. */
function aliveCheck(options) {
  return typeof options?.isAlive === 'function' ? options.isAlive : isProcessAlive;
}

/**
 * Decide whether this repository may be written by us, acquiring our lock when
 * it is free.
 *
 * Never throws: a lock problem must degrade into "do not commit" with a reason
 * the panel can show, never into a failed tick.
 *
 * @param {string} gitDir absolute `.git` directory
 * @param {{isAlive?: (pid:number)=>boolean}} [options]
 * @returns {{owned: boolean, by: 'plugin'|'daemon'|'other'|'free', reason: string}}
 */
export function acquireRepoLock(gitDir, options = {}) {
  if (typeof gitDir !== 'string' || gitDir === '') {
    return { owned: false, by: 'other', reason: 'no-git-dir' };
  }
  const isAlive = aliveCheck(options);
  const daemonFile = join(gitDir, DAEMON_LOCK_NAME);
  const pluginFile = join(gitDir, PLUGIN_LOCK_NAME);

  // 1. GitAutoManager first. If it is alive the repository is simply not ours to
  //    touch — and we must not create our own lock, or the other implementation
  //    would see us as a competing writer.
  const daemon = readLock(daemonFile);
  if (daemon !== null && isAlive(daemon.pid)) {
    return { owned: false, by: 'daemon', reason: 'daemon-owned' };
  }

  // 2. Our own lock. Our own pid means an earlier load of this plugin in the same
  //    host process already owns it (a reload, or a second profile sharing the
  //    repo): that is us, so it stays ours. Any other live pid is a competitor.
  const mine = readLock(pluginFile);
  if (mine !== null) {
    if (mine.pid === process.pid) return { owned: true, by: 'plugin', reason: 'reentrant' };
    if (isAlive(mine.pid)) return { owned: false, by: 'other', reason: 'plugin-locked' };
    clearLock(pluginFile); // stale: the owner died without releasing
  } else if (existsSync(pluginFile)) {
    // Unparseable (empty, or truncated mid-write by a killed process). It must be
    // removed before the exclusive create below, or `wx` fails with EEXIST and the
    // repository is locked out forever by a file with no owner in it.
    clearLock(pluginFile);
  }

  try {
    createLock(pluginFile);
    return { owned: true, by: 'plugin', reason: 'acquired' };
  } catch (error) {
    // EEXIST here means two of our own workers raced between the read and the
    // create; the loser must not commit.
    return { owned: false, by: 'other', reason: error?.code === 'EEXIST' ? 'lock-race' : 'lock-failed' };
  }
}

/** Release our lock, but only if it is still ours. */
export function releaseRepoLock(gitDir) {
  if (typeof gitDir !== 'string' || gitDir === '') return;
  const file = join(gitDir, PLUGIN_LOCK_NAME);
  const holder = readLock(file);
  if (holder !== null && holder.pid !== process.pid) return;
  clearLock(file);
}

/**
 * Who is committing this repository right now, without acquiring anything.
 *
 * The panel uses this so "who owns this repo" is answerable for a repository
 * that is currently idle, instead of only during a tick.
 */
export function lockState(gitDir, options = {}) {
  if (typeof gitDir !== 'string' || gitDir === '') return { by: 'other', reason: 'no-git-dir' };
  const isAlive = aliveCheck(options);
  const daemon = readLock(join(gitDir, DAEMON_LOCK_NAME));
  if (daemon !== null && isAlive(daemon.pid)) return { by: 'daemon', pid: daemon.pid, reason: 'daemon-owned' };
  const mine = readLock(join(gitDir, PLUGIN_LOCK_NAME));
  if (mine !== null && isAlive(mine.pid)) {
    return { by: mine.pid === process.pid ? 'plugin' : 'other', pid: mine.pid, reason: 'plugin-locked' };
  }
  if (mine !== null) return { by: 'free', pid: mine.pid, reason: 'stale' };
  return { by: 'free', reason: 'none' };
}
