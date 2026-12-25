/**
 * Autocommit gate: the lock, the two content gates, the interval and the message.
 *
 * Every check here runs against a real temporary git repository created by the
 * test itself, because the failures that matter are the ones only real git
 * produces: a rename in `--numstat -z`, an unborn HEAD, a conflict, a file whose
 * mtime is fresh. A fake git adapter would be more permissive than the real thing
 * and would therefore be unable to fail the way production fails — the lesson
 * `verify-mount.mjs` records about its own fake.
 *
 * Run: node scripts/verify-autocommit.mjs
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DAEMON_LOCK_NAME, PLUGIN_LOCK_NAME, acquireRepoLock, isProcessAlive, lockState, readLock, releaseRepoLock } from '../lib/autocommit/lock.js';
import { commitAll, errorSummary, parseNumstat, parseStatusEntries } from '../lib/autocommit/git.js';
import { measureChanges, settleState, newestChangeMtime, summarizeByArea } from '../lib/autocommit/measure.js';
import { DEFAULT_INTERVAL, RETRY_BACKOFF, nextIntervalMinutes, retryBackoffMs, updateEma } from '../lib/autocommit/interval.js';
import { DEFAULT_RULES, REASONS, decideCommit, nextDueAt } from '../lib/autocommit/decide.js';
import { MARKER, MESSAGE_MAX, applyRefinement, composeMessage, draftMessage, isOurCommit, normalizeSubject, parseModelReply } from '../lib/autocommit/message.js';
import { emptyStore, loadStore, normalizeStore, saveStore } from '../lib/autocommit/store.js';
import { createEngine } from '../lib/autocommit/engine.js';
import { findWorkspaceForSession, listWorkspaces } from '../lib/autocommit/workspaces.js';

let passed = 0;
const failures = [];
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok   ${name}`);
  } catch (error) {
    failures.push(`${name}\n    ${error.message}`);
    console.log(`  FAIL ${name}\n    ${error.message}`);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function equal(actual, expected, label) {
  if (actual !== expected) throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

// ── fixtures ────────────────────────────────────────────────────────────────

const scratch = [];
function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}
process.on('exit', () => {
  for (const dir of scratch) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

function gitIn(dir, args) {
  return execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd: dir,
    encoding: 'utf8',
    windowsHide: true,
  });
}

/** A repository with one commit, so HEAD exists and diffs are meaningful. */
function makeRepo() {
  const dir = tempDir('cg-repo-');
  gitIn(dir, ['init', '-b', 'main']);
  writeFileSync(join(dir, 'seed.txt'), 'seed\n', 'utf8');
  gitIn(dir, ['add', '-A']);
  gitIn(dir, ['commit', '-m', 'seed']);
  return dir;
}

/** Write `lines` lines into `name`, with an mtime `ageSeconds` in the past. */
function writeLines(dir, name, lines, ageSeconds = 0) {
  const path = join(dir, name);
  const body = Array.from({ length: lines }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
  writeFileSync(path, body, 'utf8');
  if (ageSeconds > 0) {
    const when = new Date(Date.now() - ageSeconds * 1000);
    utimesSync(path, when, when);
  }
  return path;
}

function makeHome() {
  const home = tempDir('cg-home-');
  mkdirSync(join(home, 'storages'), { recursive: true });
  return home;
}

// ── lock ────────────────────────────────────────────────────────────────────

console.log('\n== repository lock ==');

await check('a live daemon lock makes the repository daemon-owned', () => {
  const dir = tempDir('cg-lock-');
  writeFileSync(join(dir, DAEMON_LOCK_NAME), `${process.pid}|${Math.floor(Date.now() / 1000)}`, 'utf8');
  const state = acquireRepoLock(dir);
  equal(state.owned, false, 'owned');
  equal(state.by, 'daemon', 'by');
  equal(state.reason, 'daemon-owned', 'reason');
  // It must NOT create our own lock while the daemon owns the repo.
  assert(!existsSync(join(dir, PLUGIN_LOCK_NAME)), 'plugin lock must not be created');
});

await check('a dead daemon lock is ignored and we take the repo', () => {
  const dir = tempDir('cg-lock-');
  writeFileSync(join(dir, DAEMON_LOCK_NAME), '999999|1', 'utf8');
  const state = acquireRepoLock(dir);
  equal(state.owned, true, 'owned');
  equal(state.reason, 'acquired', 'reason');
  releaseRepoLock(dir);
});

await check('our own lock is re-entrant within one process', () => {
  const dir = tempDir('cg-lock-');
  const first = acquireRepoLock(dir);
  const second = acquireRepoLock(dir);
  equal(first.owned, true, 'first');
  equal(second.owned, true, 'second');
  equal(second.reason, 'reentrant', 'reason');
  releaseRepoLock(dir);
});

await check('another live pid holds the lock and we stand down', () => {
  const dir = tempDir('cg-lock-');
  // Inject liveness instead of borrowing a real system pid: pid numbers differ
  // between machines (Windows ids start at 4), and a test that picks one is a
  // test of the machine, not of the rule.
  writeFileSync(join(dir, PLUGIN_LOCK_NAME), '4242|1', 'utf8');
  const state = acquireRepoLock(dir, { isAlive: (pid) => pid === 4242 });
  equal(state.owned, false, 'owned');
  equal(state.reason, 'plugin-locked', 'reason');
});

await check('a stale lock left by a dead process is taken over', () => {
  const dir = tempDir('cg-lock-');
  writeFileSync(join(dir, PLUGIN_LOCK_NAME), '999999|1', 'utf8');
  const state = acquireRepoLock(dir);
  equal(state.owned, true, 'owned');
  equal(state.reason, 'acquired', 'reason');
  releaseRepoLock(dir);
});

await check('a truncated lock file counts as stale', () => {
  const dir = tempDir('cg-lock-');
  writeFileSync(join(dir, PLUGIN_LOCK_NAME), '', 'utf8');
  const state = acquireRepoLock(dir);
  equal(state.owned, true, 'owned');
  releaseRepoLock(dir);
});

await check('release leaves somebody else\'s lock alone', () => {
  const dir = tempDir('cg-lock-');
  writeFileSync(join(dir, PLUGIN_LOCK_NAME), '4242|1', 'utf8');
  releaseRepoLock(dir);
  assert(existsSync(join(dir, PLUGIN_LOCK_NAME)), 'a foreign lock must survive our release');
});

await check('lockState reports ownership without acquiring', () => {
  const dir = tempDir('cg-lock-');
  equal(lockState(dir).by, 'free', 'empty');
  acquireRepoLock(dir);
  equal(lockState(dir).by, 'plugin', 'after acquire');
  releaseRepoLock(dir);
  equal(lockState(dir).by, 'free', 'after release');
});

await check('isProcessAlive treats a non-positive pid as dead', () => {
  equal(isProcessAlive(0), false, 'pid 0');
  equal(isProcessAlive(-1), false, 'pid -1');
  equal(isProcessAlive('nope'), false, 'garbage');
  equal(isProcessAlive(process.pid), true, 'self');
});

await check('readLock parses the shared pid|unix format', () => {
  const dir = tempDir('cg-lock-');
  const file = join(dir, 'x.lock');
  writeFileSync(file, '4242|1700000000', 'utf8');
  const parsed = readLock(file);
  equal(parsed.pid, 4242, 'pid');
  equal(parsed.at, 1700000000000, 'at ms');
});

// ── git parsing ─────────────────────────────────────────────────────────────

console.log('\n== git parsing ==');

await check('a rename in numstat -z yields the NEW path, not an empty one', async () => {
  const dir = makeRepo();
  gitIn(dir, ['mv', 'seed.txt', 'renamed.txt']);
  const raw = execFileSync('git', ['diff', '--numstat', '-z', 'HEAD'], { cwd: dir, encoding: 'utf8' });
  const files = parseNumstat(raw);
  assert(files.length >= 1, `expected at least one file, got ${files.length}`);
  assert(files.every((file) => file.path !== ''), 'no empty path may be produced');
  assert(files.some((file) => file.path === 'renamed.txt'), `new path missing: ${JSON.stringify(files.map((f) => f.path))}`);
});

await check('status -z survives a rename without swallowing the next entry', () => {
  const raw = 'R  new.txt\0old.txt\0 M other.txt\0';
  const entries = parseStatusEntries(raw);
  equal(entries.length, 2, 'entries');
  equal(entries[0].path, 'new.txt', 'renamed path');
  equal(entries[0].origPath, 'old.txt', 'original path');
  equal(entries[1].path, 'other.txt', 'following entry survives');
});

await check('errorSummary skips warnings and reports the real git error', () => {
  // The exact shape that hid the WordWorld failure (2026-12-17): autocrlf's LF
  // warning is printed FIRST, the Permission denied line comes after it.
  const stderr = [
    "warning: in the working copy of 'android/build.sh', LF will be replaced by CRLF the next time Git touches it",
    'error: open(".dsh/tmp/chrome-prof-9333/Default/Network/Cookies"): Permission denied',
    'error: unable to index file \'.dsh/tmp/chrome-prof-9333/Default/Network/Cookies\'',
    'fatal: adding files failed',
  ].join('\n');
  const summary = errorSummary(stderr);
  assert(!/LF will be replaced/.test(summary), `a warning must never be the failure text: ${summary}`);
  assert(/Permission denied/.test(summary), `the real error should be surfaced: ${summary}`);
  // `On branch master` is commit plumbing, not the reason a commit was refused.
  equal(errorSummary('On branch master\nnothing to commit, working tree clean'), 'nothing to commit, working tree clean', 'commit plumbing skipped');
  equal(errorSummary(''), '', 'empty input');
});

await check('commitAll surfaces the real git error, not a prefix warning', async () => {
  // End-to-end with real git: autocrlf makes `git add` print the LF warning
  // first; an unreadable untracked file then makes the add fail. The returned
  // error must name the real failure (this is what the panel shows and what
  // the retry state is keyed on). Skipped only where the OS gives us no way to
  // make a file unreadable to the current user.
  const repo = makeRepo();
  gitIn(repo, ['config', 'core.autocrlf', 'true']);
  // Rewrite an existing tracked file with LF endings: this triggers the warning.
  writeFileSync(join(repo, 'seed.txt'), 'seed\nchanged line with LF\n', 'utf8');
  const unreadable = join(repo, 'locked.bin');
  writeFileSync(unreadable, 'not readable by git', 'utf8');
  let locked = false;
  if (process.platform === 'win32') {
    execFileSync('icacls', [unreadable, '/deny', '*S-1-1-0:(R)'], { windowsHide: true, stdio: 'ignore' });
    locked = true;
  } else {
    try {
      const { chmodSync } = await import('node:fs');
      chmodSync(unreadable, 0o000);
      locked = typeof process.getuid === 'function' ? process.getuid() !== 0 : true;
    } catch { locked = false; }
  }
  if (!locked) {
    rmSync(unreadable, { force: true });
    return;
  }
  try {
    const result = await commitAll(repo, 'feat: should fail\n');
    equal(result.ok, false, `commitAll must fail (${JSON.stringify(result)})`);
    assert(!/LF will be replaced/.test(result.error), `warning must not be the error: ${result.error}`);
    assert(/Permission denied|permission/i.test(result.error) || /EACCES|EPERM/.test(result.error), `real error expected: ${result.error}`);
    equal(gitIn(repo, ['rev-list', '--count', 'HEAD']).trim(), '1', 'no commit may be created on failure');
  } finally {
    if (process.platform === 'win32') {
      execFileSync('icacls', [unreadable, '/remove:d', '*S-1-1-0'], { windowsHide: true, stdio: 'ignore' });
    } else {
      const { chmodSync } = await import('node:fs');
      chmodSync(unreadable, 0o644);
    }
    rmSync(unreadable, { force: true });
  }
});

// ── measurement ─────────────────────────────────────────────────────────────

console.log('\n== measurement ==');

await check('a clean tree measures as no change', async () => {
  const dir = makeRepo();
  const measurement = await measureChanges(dir);
  equal(measurement.ok, true, 'ok');
  equal(measurement.changedFiles, 0, 'files');
  equal(measurement.changedLines, 0, 'lines');
});

await check('untracked files are counted, or a new feature looks empty', async () => {
  const dir = makeRepo();
  writeLines(dir, 'feature.cs', 120);
  const measurement = await measureChanges(dir);
  equal(measurement.ok, true, 'ok');
  equal(measurement.changedLines, 120, 'lines');
  equal(measurement.untrackedCount, 1, 'untracked');
});

await check('a binary file counts as a binary file and zero lines', async () => {
  const dir = makeRepo();
  writeFileSync(join(dir, 'art.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x01]), 'binary');
  const measurement = await measureChanges(dir);
  equal(measurement.changedLines, 0, 'lines');
  equal(measurement.binaryFiles, 1, 'binary files');
});

await check('summarizeByArea groups by top-level directory, biggest first', () => {
  const areas = summarizeByArea([
    { path: 'Assets/Scripts/A.cs', added: 10, deleted: 0 },
    { path: 'Assets/Scripts/B.cs', added: 5, deleted: 0 },
    { path: 'ProjectSettings/x.asset', added: 1, deleted: 1 },
  ]);
  equal(areas[0].area, 'Assets', 'first area');
  equal(areas[0].added, 15, 'area added');
  equal(areas[0].files, 2, 'area files');
  equal(areas[1].area, 'ProjectSettings', 'second area');
});

// ── interval ────────────────────────────────────────────────────────────────

console.log('\n== interval ==');

await check('a tiny change waits the maximum, a huge one the minimum', () => {
  equal(nextIntervalMinutes(0), DEFAULT_INTERVAL.maxMinutes, 'zero');
  equal(nextIntervalMinutes(10), DEFAULT_INTERVAL.maxMinutes, 'below littleLines');
  equal(nextIntervalMinutes(5000), DEFAULT_INTERVAL.minMinutes, 'above busyLines');
});

await check('the curve is monotonic between the two thresholds', () => {
  let previous = Infinity;
  for (let ema = 50; ema <= 300; ema += 10) {
    const minutes = nextIntervalMinutes(ema);
    assert(minutes <= previous, `interval must not rise with more change: ema=${ema} ${minutes} > ${previous}`);
    previous = minutes;
  }
});

await check('a degenerate threshold range does not produce NaN', () => {
  const value = nextIntervalMinutes(100, { littleLines: 100, busyLines: 100 });
  assert(Number.isFinite(value), `expected a finite interval, got ${value}`);
});

await check('failure backoff starts at three minutes, doubles and is capped', () => {
  equal(RETRY_BACKOFF.baseMs, 3 * 60_000, 'base');
  equal(retryBackoffMs(1), 3 * 60_000, 'first retry');
  equal(retryBackoffMs(2), 6 * 60_000, 'second retry doubles');
  equal(retryBackoffMs(3), 12 * 60_000, 'third retry doubles again');
  equal(retryBackoffMs(100), RETRY_BACKOFF.maxMs, 'capped at one hour');
  equal(retryBackoffMs(1e9), RETRY_BACKOFF.maxMs, 'a corrupted streak cannot overflow');
});

await check('the EMA primes on the first sample instead of damping toward zero', () => {
  equal(updateEma(0, 200, 0.8, false), 200, 'primed sample');
  equal(updateEma(100, 200, 0.8, true), 120, 'damped');
});

// ── decision ────────────────────────────────────────────────────────────────

console.log('\n== decision ==');

const OWNED = { owned: true, by: 'plugin', reason: 'acquired' };
const SETTLED = { settled: true, ageSeconds: 600, hottest: 'a.cs', tied: 1 };
function measurementOf(lines, extra = {}) {
  return { ok: true, unborn: false, files: [], added: lines, deleted: 0, changedLines: lines, changedFiles: 1, binaryFiles: 0, untrackedCount: 0, truncated: false, statusEntries: [], unmerged: false, ...extra };
}
function rulesOf(extra = {}) {
  return { ...DEFAULT_RULES, enabled: true, ...extra };
}

await check('the switch off refuses before anything else', () => {
  const verdict = decideCommit({ rules: rulesOf({ enabled: false }), measurement: measurementOf(500), settle: SETTLED, lock: OWNED, dueAt: 0 });
  equal(verdict.commit, false, 'commit');
  equal(verdict.reason, 'disabled', 'reason');
});

await check('a daemon-owned repository is never written', () => {
  const verdict = decideCommit({
    rules: rulesOf(), measurement: measurementOf(500), settle: SETTLED,
    lock: { owned: false, by: 'daemon', reason: 'daemon-owned' }, dueAt: 0,
  });
  equal(verdict.reason, 'daemon-owned', 'reason');
});

await check('an unmerged tree is refused even when everything else passes', () => {
  const verdict = decideCommit({
    rules: rulesOf(), measurement: measurementOf(500, { unmerged: true }), settle: SETTLED, lock: OWNED, dueAt: 0,
  });
  equal(verdict.reason, 'unmerged', 'reason');
});

await check('fewer lines than the threshold is refused, with the number shown', () => {
  const verdict = decideCommit({ rules: rulesOf(), measurement: measurementOf(99), settle: SETTLED, lock: OWNED, dueAt: 0 });
  equal(verdict.reason, 'too-few-lines', 'reason');
  assert(String(verdict.detail).includes('99'), `detail should carry the count: ${verdict.detail}`);
});

await check('exactly the threshold is enough', () => {
  const verdict = decideCommit({ rules: rulesOf(), measurement: measurementOf(100), settle: SETTLED, lock: OWNED, dueAt: 0 });
  equal(verdict.commit, true, 'commit');
});

await check('a binary-only change passes the line threshold on its own', () => {
  // Zero lines but one binary file: without the binary escape hatch an art-only
  // change would be frozen out of every snapshot forever.
  const verdict = decideCommit({
    rules: rulesOf(), measurement: measurementOf(0, { binaryFiles: 1, changedFiles: 1 }), settle: SETTLED, lock: OWNED, dueAt: 0,
  });
  equal(verdict.commit, true, 'commit');
});

await check('a huge diff is committed — the diff is the unit, not the project size', () => {
  // The measurement is already "HEAD → work tree", so it is a difference, not a
  // project size. Measured on this machine: E:\UnityHub\First had 69 changed
  // files and 229 833 changed lines of ordinary Unity YAML (prefabs, animations,
  // .asset data). Any ceiling on that number turns a real working day into
  // "never snapshotted", so there is no ceiling.
  const big = decideCommit({
    rules: rulesOf(), measurement: measurementOf(229_833), settle: SETTLED, lock: OWNED, dueAt: 0,
  });
  equal(big.commit, true, 'a 230k-line game change must pass');
  const enormous = decideCommit({
    rules: rulesOf(),
    measurement: measurementOf(5_000_000, { changedFiles: 40_000 }),
    settle: SETTLED, lock: OWNED, dueAt: 0,
  });
  equal(enormous.commit, true, 'even an absurd diff is allowed: git add -A is the user\'s .gitignore');
});

await check('a fresh file write blocks the commit until the quiet period passes', () => {
  const verdict = decideCommit({
    rules: rulesOf(), measurement: measurementOf(500), lock: OWNED, dueAt: 0,
    settle: { settled: false, ageSeconds: 12, hottest: 'Assets/Scenes/Main.unity', tied: 1 },
  });
  equal(verdict.reason, 'not-settled', 'reason');
  assert(String(verdict.detail).includes('Main.unity'), `detail should name the hot file: ${verdict.detail}`);
});

await check('the quiet period is bounded: past the ceiling the commit goes out anyway', () => {
  // The reported bug: on a machine that is edited continuously the newest file is
  // always "written 3 seconds ago", so every tick re-armed `not-settled` and the
  // snapshot never landed. Measured: hours of work, zero commits.
  const young = decideCommit({
    rules: rulesOf(), measurement: measurementOf(500), lock: OWNED, dueAt: 0,
    settle: { settled: false, ageSeconds: 3, hottest: 'a.cs', tied: 1 },
    deferMs: 5 * 60_000, // 5 min of waiting, ceiling is 15
  });
  equal(young.reason, 'not-settled', 'still inside the ceiling: postpone');
  assert(String(young.detail).includes('15'), `detail should name the ceiling: ${young.detail}`);

  const overdue = decideCommit({
    rules: rulesOf(), measurement: measurementOf(500), lock: OWNED, dueAt: 0,
    settle: { settled: false, ageSeconds: 3, hottest: 'a.cs', tied: 1 },
    deferMs: 16 * 60_000, // past the 15-minute ceiling
  });
  equal(overdue.commit, true, 'past the ceiling: commit');
  equal(overdue.forced, true, 'and the verdict must say it was forced');
  assert(String(overdue.detail).includes('强制'), `detail should say forced: ${overdue.detail}`);
});

await check('a forced commit still refuses conflicts and a held lock', () => {
  // The ceiling relaxes the quiet period, nothing else. A conflicted tree or a
  // repository owned by another writer is still not ours to touch.
  const conflicted = decideCommit({
    rules: rulesOf(), measurement: measurementOf(500, { unmerged: true }), lock: OWNED, dueAt: 0,
    settle: { settled: false, ageSeconds: 3, hottest: 'a.cs', tied: 1 },
    deferMs: 999 * 60_000,
  });
  equal(conflicted.reason, 'unmerged', 'conflicts are never waived');
  const locked = decideCommit({
    rules: rulesOf(), measurement: measurementOf(500),
    lock: { owned: false, by: 'daemon', reason: 'daemon-owned' }, dueAt: 0,
    settle: { settled: false, ageSeconds: 3, hottest: 'a.cs', tied: 1 },
    deferMs: 999 * 60_000,
  });
  equal(locked.reason, 'daemon-owned', 'ownership is never waived');
});

await check('a zero ceiling forces immediately, and a huge one never does', () => {
  const never = decideCommit({
    rules: rulesOf({ maxDeferMinutes: 100000 }), measurement: measurementOf(500), lock: OWNED, dueAt: 0,
    settle: { settled: false, ageSeconds: 1, hottest: 'a.cs', tied: 1 },
    deferMs: 60 * 60_000,
  });
  equal(never.reason, 'not-settled', 'a ceiling of a hundred thousand minutes means "wait"');
  const now = decideCommit({
    rules: rulesOf({ maxDeferMinutes: 0 }), measurement: measurementOf(500), lock: OWNED, dueAt: 0,
    settle: { settled: false, ageSeconds: 1, hottest: 'a.cs', tied: 1 },
    deferMs: 0,
  });
  equal(now.commit, true, 'a zero ceiling disables the quiet gate entirely');
  equal(now.forced, true, 'still recorded as forced');
});

await check('the timer is reported as waiting, not as a fault', () => {
  const verdict = decideCommit({
    rules: rulesOf(), measurement: measurementOf(500), settle: SETTLED, lock: OWNED,
    dueAt: 9_000, now: 1_000,
  });
  equal(verdict.reason, 'waiting', 'reason');
});

await check('a failed attempt waits out its backoff even when the tree is already due', () => {
  // dueAt is in the past (work deserves a snapshot) but the previous attempt
  // failed and its retry clock has not run out: this must be a quiet wait, not
  // another announcement that fails again.
  const waiting = decideCommit({
    rules: rulesOf(), measurement: measurementOf(500), settle: SETTLED, lock: OWNED,
    dueAt: 1_000, now: 2_000, retryAt: 182_000,
  });
  equal(waiting.commit, false, 'must not retry inside the backoff');
  equal(waiting.reason, 'retrying', 'reason');
  assert(typeof waiting.detail === 'string' && waiting.detail.includes('分钟'), `detail should say when: ${waiting.detail}`);
  const ready = decideCommit({
    rules: rulesOf(), measurement: measurementOf(500), settle: SETTLED, lock: OWNED,
    dueAt: 1_000, now: 182_000, retryAt: 182_000,
  });
  equal(ready.commit, true, 'allowed once the backoff has elapsed');
  const manual = decideCommit({
    rules: rulesOf(), measurement: measurementOf(500), settle: SETTLED, lock: OWNED,
    dueAt: 1_000, now: 2_000, retryAt: 182_000, manual: true,
  });
  equal(manual.commit, true, 'a manual click waives the retry backoff');
});

await check('a manual click ignores the timer but keeps the conflicts gate', () => {
  const timed = decideCommit({
    rules: rulesOf(), measurement: measurementOf(500), settle: SETTLED, lock: OWNED, dueAt: 9_000, now: 1_000, manual: true,
  });
  equal(timed.commit, true, 'timer bypassed');
  const conflicted = decideCommit({
    rules: rulesOf(), measurement: measurementOf(500, { unmerged: true }), settle: SETTLED, lock: OWNED, dueAt: 9_000, now: 1_000, manual: true,
  });
  equal(conflicted.reason, 'unmerged', 'conflicts still refused');
});

await check('a manual click also waives the line threshold and the quiet period', () => {
  const thin = decideCommit({
    rules: rulesOf(), measurement: measurementOf(5), settle: SETTLED, lock: OWNED, dueAt: 0, manual: true, now: 1,
  });
  equal(thin.commit, true, 'threshold waived');
  const fresh = decideCommit({
    rules: rulesOf(), measurement: measurementOf(500), lock: OWNED, dueAt: 0, now: 1, manual: true,
    settle: { settled: false, ageSeconds: 1, hottest: 'x.cs', tied: 1 },
  });
  equal(fresh.commit, true, 'quiet period waived');
  const conflict = decideCommit({
    rules: rulesOf(), measurement: measurementOf(500, { unmerged: true }), settle: SETTLED, lock: OWNED, dueAt: 0, manual: true, now: 1,
  });
  equal(conflict.reason, 'unmerged', 'conflicts are NOT waived');
});

await check('every documented reason has human text', () => {
  for (const key of Object.keys(REASONS)) {
    assert(typeof REASONS[key] === 'string' && REASONS[key] !== '', `missing text for ${key}`);
  }
});

await check('the first commit is due immediately', () => {
  equal(nextDueAt({ lastCommitAt: 0, intervalMinutes: 30, now: 5_000 }), 5_000, 'due');
});

await check('the deadline is anchored on the last commit, not on now', () => {
  // A repository quiet for two hours must be due now, not two hours from now.
  const due = nextDueAt({ lastCommitAt: 1_000, intervalMinutes: 10, now: 100_000_000 });
  equal(due, 1_000 + 600_000, 'anchored');
  assert(due < 100_000_000, 'must already be in the past');
});

// ── settle ──────────────────────────────────────────────────────────────────

console.log('\n== settle ==');

await check('the newest mtime decides, and a missing stat is settled', async () => {
  const dir = makeRepo();
  writeLines(dir, 'a.cs', 10, 300);
  writeLines(dir, 'b.cs', 10, 5);
  const measurement = await measureChanges(dir);
  const mtime = await newestChangeMtime(dir, measurement.files);
  assert(mtime.hottest.endsWith('b.cs'), `hottest should be b.cs, got ${mtime.hottest}`);
  const state = settleState(mtime.newest, mtime.hottest, mtime.tied, 90);
  equal(state.settled, false, 'fresh file must not be settled');
});

await check('a batch of files sharing one mtime still settles on age, not on count', () => {
  // The Go original returned false early when several files tied for newest,
  // which made an unzip or a Unity reimport hang forever.
  const newest = Date.now() - 600_000;
  const state = settleState(newest, 'batch', 12, 90);
  equal(state.settled, true, 'settled');
  equal(state.tied, 12, 'tied count preserved for the panel');
});

await check('no stat-able file at all counts as settled', () => {
  equal(settleState(0, '', 0, 90).settled, true, 'settled');
});

// ── message ─────────────────────────────────────────────────────────────────

console.log('\n== message ==');

await check('the template names the repo, the counts and the areas', () => {
  const draft = draftMessage({
    repoName: 'First',
    measurement: { added: 120, deleted: 7, changedFiles: 3, files: [{ path: 'Assets/A.cs', added: 100, deleted: 7 }, { path: 'Assets/B.cs', added: 20, deleted: 0 }] },
    now: 1_700_000_000_000,
  });
  const lines = draft.split('\n');
  assert(lines[0].includes('First'), `subject should name the repo: ${lines[0]}`);
  assert(lines[0].includes('+120/-7'), `subject should carry the counts: ${lines[0]}`);
  assert(draft.includes('- Assets:'), `body should carry the area: ${draft}`);
  assert(draft.includes(MARKER), 'trailer missing');
});

await check('a date-only subject is rejected — that is the whole point of the port', () => {
  equal(normalizeSubject('2026-12-06 15:30 [autosave]'), '', 'date subject');
  equal(normalizeSubject('2026/12/06 更新'), '', 'slashed date');
  equal(normalizeSubject('2026年12月6日'), '', 'CJK date');
});

await check('the subject is capped and one line', () => {
  const subject = normalizeSubject('x'.repeat(200));
  assert(subject.length <= MESSAGE_MAX, `subject too long: ${subject.length}`);
  // A bare line is repaired into the house form, so "no newlines" now also means
  // "exactly one conventional prefix".
  equal(normalizeSubject('a\nb'), 'feat: a', 'newlines collapsed and the type repaired');
});

await check('every subject is a Conventional Commit', () => {
  // The whole point of the convention: one shape across a year of snapshots.
  equal(normalizeSubject('更新舰炮中枢', { scope: 'First' }), 'feat(First): 更新舰炮中枢',
    'a bare summary adopts the default type and the given scope');
  equal(normalizeSubject('fix(First): 修准星抖动'), 'fix(First): 修准星抖动', 'a valid subject is left alone');
  equal(normalizeSubject('improve(First): 加聚能'), 'feat(First): 加聚能',
    'an unknown type is a fumbled word, not a new convention');
  equal(normalizeSubject('FEAT(First): 大写'), 'feat(First): 大写', 'the type is lowercased');
  equal(normalizeSubject('2026-12-08 21:30'), '', 'a date is still refused');
  equal(normalizeSubject('feat: '), '', 'a type with no summary is refused');
});

await check('the committer line is appended and omitted when unknown', () => {
  const message = composeMessage({
    subject: 'feat(First): 更新 Assets',
    bullets: ['- Assets: 1 个文件 +10/-2'],
    now: 1_700_000_000_000,
    committer: { name: 'TGL', email: 'tgl@example.com', tool: 'dsh-continue-guard' },
  });
  const lines = message.split('\n');
  equal(lines[lines.length - 1], '提交者: TGL <tgl@example.com> · dsh-continue-guard', 'committer is the last line');
  assert(message.indexOf(MARKER) < message.indexOf('提交者:'), 'the trailer stays above the committer');

  const anonymous = composeMessage({ subject: 'feat: x', now: 1_700_000_000_000 });
  assert(!anonymous.includes('提交者'), `no identity, no line: ${anonymous}`);
});

await check('the template names what moved, not just how many files', () => {
  const message = draftMessage({
    repoName: 'First',
    measurement: {
      added: 120, deleted: 7, changedFiles: 2,
      files: [
        { path: 'Assets/Scripts/A.cs', added: 100, deleted: 5 },
        { path: 'Assets/Scripts/B.cs', added: 20, deleted: 2 },
      ],
    },
    now: 1_700_000_000_000,
    committer: { name: 'TGL', email: 'tgl@example.com' },
  });
  const [subject] = message.split('\n');
  assert(subject.startsWith('feat(First): '), `subject must carry the house form: ${subject}`);
  assert(subject.includes('Assets'), `subject must name the area: ${subject}`);
  assert(message.includes('- Assets: 2 个文件 +120/-7'), `body lists each change: ${message}`);
});

await check('a model rewrite applies to the subject and keeps our trailer', () => {
  const draft = draftMessage({ repoName: 'First', measurement: { added: 10, deleted: 2, changedFiles: 1, files: [{ path: 'Assets/A.cs', added: 10, deleted: 2 }] }, now: 1_700_000_000_000 });
  const final = applyRefinement(draft, { subject: 'feat: 舰炮中枢支持聚束', bullets: ['- 438 改成开关型加成'] }, 1_700_000_000_000);
  assert(final.startsWith('feat: 舰炮中枢支持聚束'), final);
  assert(final.includes(MARKER), 'trailer must survive refinement');
});

await check('an unusable rewrite leaves the draft untouched', () => {
  const draft = draftMessage({ repoName: 'First', measurement: { added: 10, deleted: 2, changedFiles: 1, files: [] }, now: 1 });
  equal(applyRefinement(draft, { subject: '2026-12-06 自动' }, 1), draft, 'date rewrite rejected');
  equal(applyRefinement(draft, null, 1), draft, 'null rewrite');
  equal(applyRefinement(draft, { subject: '' }, 1), draft, 'empty rewrite');
});

await check('the JSON reply shape and the plain-text shape both parse', () => {
  const json = parseModelReply('```json\n{"subject":"feat: x","bullets":["- a"]}\n```');
  equal(json.subject, 'feat: x', 'json subject');
  equal(json.bullets.length, 1, 'json bullets');
  const plain = parseModelReply('feat: y\n- one\n- two');
  equal(plain.subject, 'feat: y', 'plain subject');
  equal(plain.bullets.length, 2, 'plain bullets');
});

await check('isOurCommit recognises the trailer, not a subject prefix', () => {
  const message = composeMessage({ subject: 'feat: x', bullets: [], now: 1 });
  equal(isOurCommit(message), true, 'our message');
  equal(isOurCommit('[autosave] 2026-01-01'), false, 'no trailer');
});

// ── store ───────────────────────────────────────────────────────────────────

console.log('\n== store ==');

await check('a fresh store has the feature OFF', () => {
  equal(emptyStore().enabled, false, 'enabled');
});

await check('a corrupt document degrades to defaults instead of throwing', () => {
  const home = makeHome();
  mkdirSync(join(home, 'storages', 'dsh-continue-guard'), { recursive: true });
  writeFileSync(join(home, 'storages', 'dsh-continue-guard', 'repos.json'), '{not json', 'utf8');
  equal(loadStore({ DSH_HOME: home }).enabled, false, 'enabled');
});

await check('the store round-trips and clamps a hostile document', () => {
  const home = makeHome();
  const saved = saveStore({
    ...emptyStore(),
    enabled: true,
    interval: { minMinutes: 500, maxMinutes: 1, emaAlpha: 9, littleLines: 50, busyLines: 300 },
    rules: { minChangedLines: -5, writeQuietSeconds: 99999 },
    repos: [{ repoRoot: 'E:/x', name: 'x' }, { repoRoot: 'e:/x', name: 'dupe' }],
  }, { DSH_HOME: home });
  equal(saved.ok, true, `save failed: ${saved.error}`);
  const loaded = loadStore({ DSH_HOME: home });
  equal(loaded.enabled, true, 'enabled');
  assert(loaded.interval.maxMinutes >= loaded.interval.minMinutes, 'min/max must be ordered');
  equal(loaded.rules.minChangedLines, 0, 'negative clamped to 0');
  equal(loaded.repos.length, 1, 'duplicate repo dropped');
});

await check('the document-level switch wins over a stale per-rule copy', () => {
  const normalized = normalizeStore({ enabled: false, rules: { enabled: true }, repos: [] });
  equal(normalized.rules.enabled, false, 'rules.enabled follows the document');
});

// ── engine, against real repositories ───────────────────────────────────────

console.log('\n== engine (real repositories) ==');

function engineFor(home, extra = {}) {
  return createEngine({ env: { DSH_HOME: home }, now: extra.now ?? Date.now, log: { info() {}, warn() {} }, summarize: extra.summarize });
}

function storeWith(home, repos, extra = {}) {
  const store = {
    ...emptyStore(),
    enabled: true,
    ...extra,
    // These tests are about the GATES. The notice window would hold every commit
    // for one pass and every assertion below would be testing the notice instead,
    // so it is off unless a test turns it back on on purpose.
    rules: { noticeSeconds: 0, ...(extra.rules ?? {}) },
    repos: repos.map((repo) => ({ name: 'r', ...repo })),
  };
  const saved = saveStore(store, { DSH_HOME: home });
  if (!saved.ok) throw new Error(`seed store failed: ${saved.error}`);
}

await check('a disabled feature commits nothing', async () => {
  const repo = makeRepo();
  writeLines(repo, 'a.cs', 500, 600);
  const home = makeHome();
  storeWith(home, [{ repoRoot: repo }], { enabled: false });
  const result = await engineFor(home).tick();
  equal(result.disabled, true, 'disabled');
  assert(gitIn(repo, ['status', '--porcelain']).trim() !== '', 'work tree must be untouched');
});

await check('a clean tree is reported as no-changes', async () => {
  const repo = makeRepo();
  const home = makeHome();
  storeWith(home, [{ repoRoot: repo }]);
  const result = await engineFor(home).tick();
  equal(result.results[0].reason, 'no-changes', 'reason');
});

await check('fewer than the threshold lines is refused', async () => {
  const repo = makeRepo();
  writeLines(repo, 'a.cs', 40, 600);
  const home = makeHome();
  storeWith(home, [{ repoRoot: repo }]);
  const result = await engineFor(home).tick();
  equal(result.results[0].reason, 'too-few-lines', 'reason');
});

await check('enough lines but a fresh mtime waits for the quiet period', async () => {
  const repo = makeRepo();
  writeLines(repo, 'a.cs', 500, 0); // just written
  const home = makeHome();
  storeWith(home, [{ repoRoot: repo }]);
  const result = await engineFor(home).tick();
  equal(result.results[0].reason, 'not-settled', `reason (${JSON.stringify(result.results[0])})`);
});

await check('enough settled lines are committed, with our trailer', async () => {
  const repo = makeRepo();
  writeLines(repo, 'a.cs', 500, 600);
  const home = makeHome();
  storeWith(home, [{ repoRoot: repo }]);
  const result = await engineFor(home).tick();
  equal(result.results[0].action, 'committed', `action (${JSON.stringify(result.results[0])})`);
  const body = gitIn(repo, ['log', '-1', '--format=%B']);
  assert(body.includes(MARKER), `commit body should carry the trailer: ${body}`);
  assert(!body.includes('[autosave]'), 'the old subject marker must be gone');
});

await check('after committing, the same tree reads as clean', async () => {
  const repo = makeRepo();
  writeLines(repo, 'a.cs', 500, 600);
  const home = makeHome();
  storeWith(home, [{ repoRoot: repo }]);
  const engine = engineFor(home);
  await engine.tick();
  const second = await engine.tick();
  equal(second.results[0].reason, 'no-changes', 'second pass');
});

await check('the interval holds the next snapshot back', async () => {
  const repo = makeRepo();
  writeLines(repo, 'a.cs', 500, 600);
  const home = makeHome();
  storeWith(home, [{ repoRoot: repo }]);
  const engine = engineFor(home);
  await engine.tick();
  writeLines(repo, 'b.cs', 500, 600);
  const second = await engine.tick();
  equal(second.results[0].reason, 'waiting', `reason (${JSON.stringify(second.results[0])})`);
});

await check('a binary-only change still commits', async () => {
  const repo = makeRepo();
  writeFileSync(join(repo, 'art.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 1]), 'binary');
  const when = new Date(Date.now() - 600_000);
  utimesSync(join(repo, 'art.png'), when, when);
  const home = makeHome();
  storeWith(home, [{ repoRoot: repo }]);
  const result = await engineFor(home).tick();
  equal(result.results[0].action, 'committed', `action (${JSON.stringify(result.results[0])})`);
});

await check('a continuously edited repository still commits once the wait is capped', async () => {
  // The regression this whole change exists for. The file is rewritten right now,
  // so the quiet gate would refuse on every tick forever; twenty minutes of pending
  // work past a fifteen-minute ceiling means the snapshot must go out.
  const repo = makeRepo();
  writeLines(repo, 'a.cs', 500, 0);
  const home = makeHome();
  storeWith(home, [{ repoRoot: repo, pendingSince: Date.now() - 20 * 60_000 }]);
  const result = await engineFor(home).tick();
  equal(result.results[0].action, 'committed', `action (${JSON.stringify(result.results[0])})`);
  equal(result.results[0].forced, true, 'the verdict must say it was forced');
});

await check('the same repository is still held back inside the ceiling', async () => {
  const repo = makeRepo();
  writeLines(repo, 'a.cs', 500, 0);
  const home = makeHome();
  storeWith(home, [{ repoRoot: repo, pendingSince: Date.now() - 2 * 60_000 }]);
  const result = await engineFor(home).tick();
  equal(result.results[0].reason, 'not-settled', `reason (${JSON.stringify(result.results[0])})`);
  assert(String(result.results[0].detail).includes('15'), 'the detail must name the ceiling so the wait is not a mystery');
});

await check('the pending clock starts on first sight and clears after a commit', async () => {
  const repo = makeRepo();
  writeLines(repo, 'a.cs', 500, 600); // already settled, so it commits
  const home = makeHome();
  storeWith(home, [{ repoRoot: repo }]);
  const result = await engineFor(home).tick();
  equal(result.results[0].action, 'committed', 'first commit');
  const after = loadStore({ DSH_HOME: home });
  equal(after.repos[0].pendingSince, 0, 'a committed batch is no longer pending');
});

await check('a failed commit backs off instead of re-announcing every beat', async () => {
  const repo = makeRepo();
  writeLines(repo, 'a.cs', 500, 600);
  const home = makeHome();
  storeWith(home, [{ repoRoot: repo }], { rules: { noticeSeconds: 10 } });
  let clock = Date.now();
  const engine = engineFor(home, { now: () => clock });
  const first = await engine.tick();
  equal(first.results[0].action, 'held', 'the first pass announces once');

  // Another git process holding the index lock makes both add and commit fail
  // for as long as it exists — a deterministic, real-git failure.
  const indexLock = join(repo, '.git', 'index.lock');
  writeFileSync(indexLock, '', 'utf8');
  clock += 11_000; // the notice window elapsed
  const failed = await engine.tick();
  equal(failed.results[0].action, 'failed', `expected failure (${JSON.stringify(failed.results[0])})`);
  const afterFail = loadStore({ DSH_HOME: home });
  equal(afterFail.repos[0].hold, null, 'a failed attempt drops the hold');
  equal(afterFail.repos[0].failStreak, 1, 'the failure is recorded');
  equal(afterFail.repos[0].retryAt, clock + RETRY_BACKOFF.baseMs, 'retry is three minutes out');
  assert(afterFail.history.length === 0, 'a failed attempt must never enter history');
  rmSync(indexLock, { force: true });

  // The next normal beat is inside the backoff: quiet, no hold, no attempt.
  clock += 30_000;
  const quiet = await engine.tick();
  equal(quiet.results[0].action, 'skip', `must not retry inside backoff (${JSON.stringify(quiet.results[0])})`);
  equal(quiet.results[0].reason, 'retrying', 'reason');
  const quietStore = loadStore({ DSH_HOME: home });
  equal(quietStore.repos[0].hold, null, 'no notice is armed during backoff');
  assert(quietStore.repos[0].lastResult.detail.includes('分钟'), 'the panel says when the retry happens');
  equal(gitIn(repo, ['rev-list', '--count', 'HEAD']).trim(), '1', 'still one commit');

  // A host restart inside the backoff must not lose the retry clock.
  const restarted = engineFor(home, { now: () => clock });
  const afterRestart = await restarted.tick();
  equal(afterRestart.results[0].reason, 'retrying', 'backoff survives a restart');

  // Still failing after the wait: the next wait doubles.
  writeFileSync(indexLock, '', 'utf8');
  clock = afterFail.repos[0].retryAt;
  const failedAgain = await restarted.tick();
  equal(failedAgain.results[0].action, 'failed', `second failure (${JSON.stringify(failedAgain.results[0])})`);
  const afterSecond = loadStore({ DSH_HOME: home });
  equal(afterSecond.repos[0].failStreak, 2, 'streak grows');
  equal(afterSecond.repos[0].retryAt, clock + 2 * RETRY_BACKOFF.baseMs, 'second retry waits six minutes');
  rmSync(indexLock, { force: true });

  // Once git works again the retry lands the snapshot directly (no second popup)
  // and the failure state is cleared.
  clock = afterSecond.repos[0].retryAt;
  const recovered = await restarted.tick();
  equal(recovered.results[0].action, 'committed', `retry should commit (${JSON.stringify(recovered.results[0])})`);
  const end = loadStore({ DSH_HOME: home });
  equal(end.repos[0].failStreak, 0, 'success clears the streak');
  equal(end.repos[0].retryAt, 0, 'success clears the retry clock');
  equal(end.repos[0].hold, null, 'no hold is left behind');
  equal(end.history.length, 1, 'exactly one commit is in history');
});

// ── the notice window ───────────────────────────────────────────────────────
//
// A decided commit is announced first so the user can postpone it. These tests
// pin the three things that make that safe: the commit still happens on its own,
// postponing really cancels THIS one, and nothing about it blocks the tick loop.

await check('a decided commit is announced before it is written', async () => {
  const repo = makeRepo();
  writeLines(repo, 'a.cs', 500, 600);
  const before = gitIn(repo, ['rev-parse', 'HEAD']).trim();
  const home = makeHome();
  storeWith(home, [{ repoRoot: repo }], { rules: { noticeSeconds: 10 } });
  const result = await engineFor(home).tick();
  equal(result.results[0].action, 'held', `action (${JSON.stringify(result.results[0]?.action)})`);
  equal(result.results[0].hold.files, 1, 'the notice carries the file count');
  equal(result.results[0].hold.lines, 500, 'and the line count');
  equal(gitIn(repo, ['rev-parse', 'HEAD']).trim(), before, 'nothing may be written yet');
});

await check('the notice closes on its own when nobody answers', async () => {
  const repo = makeRepo();
  writeLines(repo, 'a.cs', 500, 600);
  const home = makeHome();
  storeWith(home, [{ repoRoot: repo }], { rules: { noticeSeconds: 10 } });
  let clock = Date.now();
  const engine = engineFor(home, { now: () => clock });
  const first = await engine.tick();
  equal(first.results[0].action, 'held', 'announced first');

  clock += 11_000; // past the window
  const second = await engine.tick();
  equal(second.results[0].action, 'committed', `second pass (${JSON.stringify(second.results[0])})`);
  assert(gitIn(repo, ['log', '--oneline']).trim() !== '', 'the commit may not be lost to a closed popup');
});

await check('postponing cancels this commit and restarts its clock', async () => {
  const repo = makeRepo();
  writeLines(repo, 'a.cs', 500, 600);
  const home = makeHome();
  storeWith(home, [{ repoRoot: repo }], { rules: { noticeSeconds: 10 } });
  let clock = Date.now();
  const engine = engineFor(home, { now: () => clock });
  await engine.tick();
  const before = gitIn(repo, ['rev-parse', 'HEAD']).trim();

  const answer = await engine.holdAction(repo, 'postpone');
  equal(answer.ok, true, JSON.stringify(answer));
  const status = await engine.status();
  equal(status.repos[0].hold, null, 'the hold must be gone, or the popup would keep showing');

  // Even after the original window would have closed, nothing is written: the
  // restart also resets the deferral ceiling, or postponing would be overridden
  // on the very next pass and the button would look broken.
  clock += 11_000;
  const after = await engine.tick();
  equal(after.results[0].action, 'skip', `after postpone (${JSON.stringify(after.results[0]?.reason)})`);
  equal(gitIn(repo, ['rev-parse', 'HEAD']).trim(), before, 'a postponed commit must not be written');
});

await check('a seen notice restarts the window exactly once', async () => {
  const repo = makeRepo();
  writeLines(repo, 'a.cs', 500, 600);
  const home = makeHome();
  storeWith(home, [{ repoRoot: repo }], { rules: { noticeSeconds: 10 } });
  let clock = Date.now();
  const engine = engineFor(home, { now: () => clock });
  await engine.tick();
  // The popup appeared 4s into the original window: restart from that moment.
  clock += 4_000;
  const ack = await engine.holdAction(repo, 'seen');
  equal(ack.ok, true, JSON.stringify(ack));
  equal(ack.value.hold.seen, true, 'the hold is marked acknowledged');
  const restarted = ack.value.hold.expiresAt;
  // A second ack (re-render / second tab) must NOT push the deadline again —
  // otherwise the card could keep the commit pending forever.
  clock += 3_000;
  const again = await engine.holdAction(repo, 'seen');
  equal(again.value.hold.expiresAt, restarted, 'a repeated seen must not extend the deadline');
  // The commit lands 10s after the popup was seen, not 10s after the decision.
  clock += 10_000;
  const later = await engine.tick();
  equal(later.results[0].action, 'committed', `commit after seen window (${JSON.stringify(later.results[0])})`);
});

await check('a hold carries the top change areas', async () => {
  const repo = makeRepo();
  mkdirSync(join(repo, 'Assets'), { recursive: true });
  writeLines(repo, 'Assets/a.cs', 500, 600);
  const home = makeHome();
  storeWith(home, [{ repoRoot: repo }], { rules: { noticeSeconds: 10 } });
  const result = await engineFor(home).tick();
  const areas = result.results[0]?.hold?.areas;
  assert(Array.isArray(areas) && areas.length > 0, `areas missing: ${JSON.stringify(result.results[0]?.hold)}`);
  equal(areas[0].area, 'Assets', 'the busiest directory is summarised');
});

await check('answering a notice that already fired is harmless', async () => {
  const repo = makeRepo();
  writeLines(repo, 'a.cs', 500, 600);
  const home = makeHome();
  storeWith(home, [{ repoRoot: repo }], { rules: { noticeSeconds: 10 } });
  const engine = engineFor(home);
  // No tick at all: nothing is pending. A stale popup in another tab must not error.
  const answer = await engine.holdAction(repo, 'postpone');
  equal(answer.ok, true, 'idempotent, not an error');
  equal(answer.value?.pending, false, 'nothing was pending');
});

await check('an unknown notice action is refused', async () => {
  const repo = makeRepo();
  const home = makeHome();
  storeWith(home, [{ repoRoot: repo }], { rules: { noticeSeconds: 10 } });
  const answer = await engineFor(home).holdAction(repo, 'whatever');
  equal(answer.ok, false, 'must not silently do something');
});

await check('a manual commit skips the notice', async () => {
  // "立即提交" on the popup, and the panel's own button: the user already said yes.
  const repo = makeRepo();
  writeLines(repo, 'a.cs', 500, 600);
  const home = makeHome();
  storeWith(home, [{ repoRoot: repo }], { rules: { noticeSeconds: 10 } });
  const result = await engineFor(home).commitNow(repo);
  equal(result.action, 'committed', `action (${JSON.stringify(result)})`);
});

await check('a clean tree never leaves a hold behind', async () => {
  const repo = makeRepo();
  const home = makeHome();
  storeWith(home, [{ repoRoot: repo }], { rules: { noticeSeconds: 10 }, repos: [] });
  storeWith(home, [{ repoRoot: repo, hold: { at: 1, expiresAt: 9_999_999_999_999 } }], {
    rules: { noticeSeconds: 10 },
  });
  const engine = engineFor(home);
  const result = await engine.tick();
  equal(result.results[0].reason, 'no-changes', 'nothing to commit');
  const status = await engine.status();
  equal(status.repos[0].hold, null, 'a hold against an empty tree must be dropped');
});

await check('a daemon-owned repository is skipped and left untouched', async () => {
  const repo = makeRepo();
  writeLines(repo, 'a.cs', 500, 600);
  writeFileSync(join(repo, '.git', DAEMON_LOCK_NAME), `${process.pid}|${Math.floor(Date.now() / 1000)}`, 'utf8');
  const home = makeHome();
  storeWith(home, [{ repoRoot: repo }]);
  const result = await engineFor(home).tick();
  equal(result.results[0].reason, 'daemon-owned', `reason (${JSON.stringify(result.results[0])})`);
  assert(gitIn(repo, ['status', '--porcelain']).trim() !== '', 'work tree must be untouched');
});

await check('a conflicted tree is refused', async () => {
  const repo = makeRepo();
  const base = gitIn(repo, ['rev-parse', 'HEAD']).trim();
  writeFileSync(join(repo, 'conflict.txt'), 'base\n', 'utf8');
  gitIn(repo, ['add', '-A']);
  gitIn(repo, ['commit', '-m', 'base']);
  gitIn(repo, ['checkout', '-b', 'side', base]);
  writeFileSync(join(repo, 'conflict.txt'), 'side\n', 'utf8');
  gitIn(repo, ['add', '-A']);
  gitIn(repo, ['commit', '-m', 'side']);
  gitIn(repo, ['checkout', 'main']);
  writeFileSync(join(repo, 'conflict.txt'), 'main\n', 'utf8');
  gitIn(repo, ['add', '-A']);
  gitIn(repo, ['commit', '-m', 'main']);
  try { gitIn(repo, ['merge', 'side']); } catch { /* expected conflict */ }
  const home = makeHome();
  storeWith(home, [{ repoRoot: repo }]);
  const result = await engineFor(home).tick();
  equal(result.results[0].reason, 'unmerged', `reason (${JSON.stringify(result.results[0])})`);
});

await check('a model failure falls back to the template and still commits', async () => {
  const repo = makeRepo();
  writeLines(repo, 'a.cs', 500, 600);
  const home = makeHome();
  storeWith(home, [{ repoRoot: repo }], { messageLlm: true });
  const engine = createEngine({
    env: { DSH_HOME: home },
    log: { info() {}, warn() {} },
    summarize: async () => { throw new Error('model offline'); },
  });
  const result = await engine.tick();
  equal(result.results[0].action, 'committed', 'must still commit');
  const body = gitIn(repo, ['log', '-1', '--format=%B']);
  assert(/^feat\(r\): /m.test(body), `template should have been used: ${body}`);
  assert(body.includes('提交者:'), `the committer line must be there even on the template path: ${body}`);
});

await check('a model success replaces the subject but keeps the trailer', async () => {
  const repo = makeRepo();
  writeLines(repo, 'a.cs', 500, 600);
  const home = makeHome();
  storeWith(home, [{ repoRoot: repo }], { messageLlm: true });
  const engine = createEngine({
    env: { DSH_HOME: home },
    log: { info() {}, warn() {} },
    summarize: async () => ({ subject: 'feat: 舰炮中枢支持聚束', bullets: ['- 438 改成开关型加成'] }),
  });
  const result = await engine.tick();
  equal(result.results[0].action, 'committed', 'committed');
  const body = gitIn(repo, ['log', '-1', '--format=%B']);
  assert(body.startsWith('feat: 舰炮中枢支持聚束'), body);
  assert(body.includes(MARKER), 'trailer kept');
});

await check('a dry run decides without writing anything', async () => {
  const repo = makeRepo();
  writeLines(repo, 'a.cs', 500, 600);
  const home = makeHome();
  storeWith(home, [{ repoRoot: repo }]);
  const result = await engineFor(home).tick({ dryRun: true });
  equal(result.results[0].action, 'dry-run', `action (${JSON.stringify(result.results[0])})`);
  assert(gitIn(repo, ['status', '--porcelain']).trim() !== '', 'work tree must be untouched');
  equal(gitIn(repo, ['rev-list', '--count', 'HEAD']).trim(), '1', 'no commit may be created');
});

await check('commitNow ignores the timer but still refuses a clean tree', async () => {
  const repo = makeRepo();
  const home = makeHome();
  storeWith(home, [{ repoRoot: repo }]);
  const engine = engineFor(home);
  const clean = await engine.commitNow(repo);
  equal(clean.reason, 'no-changes', 'clean tree');
  writeLines(repo, 'a.cs', 500, 0); // fresh mtime: the timer is not the issue
  const forced = await engine.commitNow(repo);
  equal(forced.action, 'committed', `forced (${JSON.stringify(forced)})`);
});

await check('status reports ownership and pending work without committing', async () => {
  const repo = makeRepo();
  writeLines(repo, 'a.cs', 500, 600);
  const home = makeHome();
  storeWith(home, [{ repoRoot: repo }]);
  const status = await engineFor(home).status();
  equal(status.repos.length, 1, 'rows');
  equal(status.repos[0].owner.by, 'free', 'owner');
  equal(status.repos[0].pending.lines, 500, 'pending lines');
  equal(status.repos[0].branch, 'main', 'branch');
  assert(gitIn(repo, ['status', '--porcelain']).trim() !== '', 'status must not commit');
});

await check('a repository that is not a repo is reported, not crashed on', async () => {
  const dir = tempDir('cg-plain-');
  const home = makeHome();
  storeWith(home, [{ repoRoot: dir }]);
  const result = await engineFor(home).tick();
  equal(result.results[0].reason, 'not-a-repo', 'reason');
});

await check('the plugin lock is released after a pass', async () => {
  const repo = makeRepo();
  writeLines(repo, 'a.cs', 500, 600);
  const home = makeHome();
  storeWith(home, [{ repoRoot: repo }]);
  await engineFor(home).tick();
  assert(!existsSync(join(repo, '.git', PLUGIN_LOCK_NAME)), 'lock must not outlive the pass');
});

await check('history records the commit it made', async () => {
  const repo = makeRepo();
  writeLines(repo, 'a.cs', 500, 600);
  const home = makeHome();
  storeWith(home, [{ repoRoot: repo }]);
  await engineFor(home).tick();
  const store = loadStore({ DSH_HOME: home });
  equal(store.history.length, 1, 'history length');
  assert(/^feat\(r\): /.test(String(store.history[0].subject)), `history subject: ${store.history[0].subject}`);
  assert(store.history[0].sha !== '', 'history sha');
});

// ── the sidebar's workspaces ────────────────────────────────────────────────

console.log('\n== workspaces ==');

await check('the sidebar workspace list is read from DSH\'s own store', () => {
  const home = makeHome();
  mkdirSync(join(home, 'storages'), { recursive: true });
  writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({
    tables: {
      workspaces: {
        'uuid-a': { path: 'E:\\UnityHub\\First', title: 'First', sessionIds: ['s1', 's2', 's3'] },
        'uuid-b': { path: 'D:\\DeepSeekHarness', title: '', sessionIds: [] },
        'uuid-c': { path: 'E:/UnityHub/First/', title: 'dupe', sessionIds: [] },
        'uuid-d': { title: 'no path' },
      },
    },
  }), 'utf8');
  const rows = listWorkspaces({ DSH_HOME: home });
  equal(rows.length, 2, `deduplicated by path (got ${JSON.stringify(rows.map((r) => r.path))})`);
  equal(rows[0].path, 'E:\\UnityHub\\First', 'most sessions first');
  equal(rows[0].title, 'First', 'title from the store');
  equal(rows[0].sessions, 3, 'session count');
  equal(rows[1].title, 'DeepSeekHarness', 'a blank title falls back to the folder name');
});

await check('a missing or corrupt workspace store yields an empty list, not a throw', () => {
  const home = makeHome();
  equal(listWorkspaces({ DSH_HOME: home }).length, 0, 'missing file');
  mkdirSync(join(home, 'storages'), { recursive: true });
  writeFileSync(join(home, 'storages', 'workspace.json'), '{broken', 'utf8');
  equal(listWorkspaces({ DSH_HOME: home }).length, 0, 'corrupt file');
});

await check('a handoff finds the workspace that owns the session', () => {
  const home = makeHome();
  mkdirSync(join(home, 'storages'), { recursive: true });
  writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({
    tables: {
      workspaces: {
        'uuid-first': { path: 'E:\\UnityHub\\First', title: 'First', sessionIds: ['s-a', 's-b'] },
        'uuid-other': { path: 'D:\\Other', title: 'Other', sessionIds: ['s-c'] },
        'uuid-blank': { path: 'E:/Empty/', sessionIds: [] },
      },
    },
  }), 'utf8');
  const env = { DSH_HOME: home };
  const hit = findWorkspaceForSession(env, 's-b');
  equal(hit?.id, 'uuid-first', 'workspace id');
  equal(hit?.path, 'E:\\UnityHub\\First', 'workspace path');
  equal(findWorkspaceForSession(env, 's-nope'), null, 'an ungrouped session has no workspace');
  equal(findWorkspaceForSession(env, ''), null, 'an empty id never matches');
});

// ── summary ─────────────────────────────────────────────────────────────────

console.log(`\n${failures.length === 0 ? 'All' : failures.length + ' of'} ${passed + failures.length} autocommit checks ${failures.length === 0 ? 'passed' : 'failed'}.`);
if (failures.length > 0) {
  for (const failure of failures) console.error(`\n${failure}`);
  process.exit(1);
}
