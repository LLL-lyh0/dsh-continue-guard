/**
 * The orchestration: one repository, one verdict, at most one commit.
 *
 * ## Two entry points, two honest contracts
 *
 * - {@link createEngine}`.tick()` — the automatic pass. Every gate applies: the
 *   two switches, repository ownership, conflicts, the line threshold, the size
 *   guard, the adaptive timer, and the write-quiet period.
 *
 * - {@link createEngine}`.commitNow()` — a person clicked "commit now". The timer
 *   and the write-quiet period are theirs to override; conflicts, size and the
 *   repository lock are NOT. This mirrors GitAutoManager's `ManualCommit`, which
 *   also treated a click as the human's decision — while keeping the two guards
 *   that prevent damage rather than prevent noise.
 *
 * ## Single flight per repository
 *
 * A tick and a manual click can land together, and two `git add -A` on one index
 * is how `index.lock` contention starts. Every operation on a repository is
 * serialised through an in-memory promise chain keyed by the normalised path. The
 * on-disk lock covers OTHER processes; this covers ourselves.
 */

import { acquireRepoLock, releaseRepoLock, lockState } from './lock.js';
import { committerIdentity, commitAll, currentBranch, gitDir as resolveGitDir, headInfo, initRepo, isRepo, lastCommit, repoRoot } from './git.js';
import { measureChanges, newestChangeMtime, settleState, summarizeByArea } from './measure.js';
import { intervalMs, nextIntervalMinutes, retryBackoffMs, updateEma } from './interval.js';
import { decideCommit, nextDueAt, reasonText } from './decide.js';
import { applyRefinement, draftMessage } from './message.js';
import { loadStore, normalizeRepo, saveStore, storeDir, HISTORY_LIMIT } from './store.js';

const NS = 'dsh-continue-guard';

/** Normalise a repository path into the key used for serialisation and dedupe. */
function repoKey(path) {
  return String(path ?? '').replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
}

/**
 * @param {object} [options]
 * @param {object} [options.env]        environment for the store path
 * @param {() => number} [options.now]  injectable clock
 * @param {{info?:Function, warn?:Function}} [options.log]
 * @param {(input:{repo:object, measurement:object, draft:string}) => Promise<{subject?:string,bullets?:string[]}|null>} [options.summarize]
 *   optional model rewrite; a null answer keeps the template draft
 */
export function createEngine(options = {}) {
  const env = options.env ?? process.env;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const log = options.log ?? { info() {}, warn() {} };
  const summarize = typeof options.summarize === 'function' ? options.summarize : null;

  /** repositoryKey -> promise tail, so concurrent operations queue instead of racing. */
  const chains = new Map();
  /** Set while an automatic pass is in flight, so two sweeps cannot overlap. */
  let ticking = null;

  function serialize(key, work) {
    const previous = chains.get(key) ?? Promise.resolve();
    const next = previous.then(work, work);
    // Keep the chain alive but never let a rejection poison the next caller.
    chains.set(key, next.catch(() => {}));
    return next;
  }

  /**
   * Evaluate one repository.
   *
   * @param {object} repo stored row
   * @param {object} store the document (mutated in place by the caller's save)
   * @param {{dryRun?:boolean, manual?:boolean}} flags
   */
  async function evaluateRepo(repo, store, flags = {}) {
    const root = repo.repoRoot;
    const at = now();
    const base = { repoRoot: root, name: repo.name, at };

    if (typeof root !== 'string' || root === '') {
      return { ...base, action: 'skip', reason: 'not-a-repo', detail: '路径为空' };
    }
    if (!(await isRepo(root))) {
      return { ...base, action: 'skip', reason: 'not-a-repo', detail: '路径不存在或不是 git 仓库' };
    }
    const dir = await resolveGitDir(root);
    if (dir === null) {
      return { ...base, action: 'skip', reason: 'not-a-repo', detail: '拿不到 .git 目录' };
    }

    const lock = acquireRepoLock(dir);
    if (!lock.owned) {
      const reason = lock.by === 'daemon' ? 'daemon-owned' : 'locked';
      return { ...base, action: 'skip', reason, detail: reasonText(reason) };
    }

    try {
      const measurement = await measureChanges(root);
      if (measurement.ok !== true) {
        return { ...base, action: 'skip', reason: 'error', detail: String(measurement.error ?? '') };
      }

      const mtime = await newestChangeMtime(root, measurement.files);
      const settle = settleState(
        mtime.newest, mtime.hottest, mtime.tied, store.rules.writeQuietSeconds, at,
      );

      // The interval is recomputed on EVERY pass, not read from storage: a change
      // that keeps growing must pull the deadline earlier, and a repository that
      // went quiet for two hours must become due immediately rather than two
      // hours from now.
      const ema = updateEma(repo.emaLines, measurement.changedLines, store.interval.emaAlpha, repo.emaLines > 0);
      const minutes = nextIntervalMinutes(ema, store.interval);
      // A postpone outranks the recomputed deadline: the user pressed "later", and
      // the interval curve must not quietly overrule that on the next pass.
      const scheduled = nextDueAt({ lastCommitAt: repo.lastCommitAt, intervalMinutes: minutes, now: at });
      const dueAt = Math.max(scheduled, Number(repo.postponedUntil) || 0);

      // How long this snapshot has been owed.
      //
      // After a commit that is "time past due". Before the first commit there is no
      // due date to measure from — `nextDueAt` answers `now` every tick — so the
      // clock starts when the change was first seen. Without that anchor the
      // deferral ceiling could never be reached, and a repository that had never
      // committed while being edited continuously would never commit at all.
      //
      // The clock only runs while something is pending: a clean tree clears it, or
      // the next unrelated edit would inherit however long the repository sat idle.
      if (measurement.changedFiles > 0) {
        if (repo.pendingSince === 0) repo.pendingSince = at;
      } else {
        repo.pendingSince = 0;
      }

      const deferStart = repo.lastCommitAt > 0
        ? dueAt
        : (Number(repo.pendingSince) || at);
      const deferMs = Math.max(0, at - deferStart);

      const verdict = decideCommit({
        rules: { ...store.rules, enabled: store.enabled === true && repo.enabled !== false },
        measurement,
        settle,
        lock,
        dueAt,
        now: at,
        deferMs,
        retryAt: Number(repo.retryAt) || 0,
        manual: flags.manual === true,
      });

      const verdictOut = {
        ...base,
        action: verdict.commit ? 'commit' : 'skip',
        reason: verdict.reason,
        detail: verdict.detail,
        forced: verdict.forced === true,
        dueAt,
        deferMinutes: Math.round(deferMs / 60_000),
        intervalMinutes: Math.round(minutes * 10) / 10,
        ema: Math.round(ema * 10) / 10,
        changedLines: measurement.changedLines,
        changedFiles: measurement.changedFiles,
        binaryFiles: measurement.binaryFiles,
        added: measurement.added,
        deleted: measurement.deleted,
        untracked: measurement.untrackedCount,
        truncated: measurement.truncated === true,
        settle: { settled: settle.settled, ageSeconds: Math.round(settle.ageSeconds), hottest: settle.hottest },
        areas: summarizeByArea(measurement.files).slice(0, 6),
        branch: await currentBranch(root),
        lastSha: repo.lastSha,
      };

      if (!verdict.commit) {
        // The EMA still moves even when nothing is committed: the next interval
        // has to reflect how much work is pending, or a burst would never shorten
        // the wait.
        repo.emaLines = ema;
        repo.nextDueAt = dueAt;
        // A clean tree can never finish a hold: drop it, or the next announcement
        // would resume against a change that no longer exists.
        if (measurement.changedFiles === 0) {
          repo.hold = null;
          // The work is gone (typically somebody else committed it): there is
          // nothing left to retry, so the next real change starts fresh.
          repo.failStreak = 0;
          repo.retryAt = 0;
        }
        if (flags.dryRun === true) return verdictOut;
        return verdictOut;
      }

      if (flags.dryRun === true) {
        return { ...verdictOut, action: 'dry-run', detail: '演练：不会提交' };
      }

      // ── notice window ───────────────────────────────────────────────────────
      //
      // The decision is already made; this only decides WHEN it lands. A commit that
      // is about to happen is announced for `noticeSeconds` so the user can postpone
      // it, and it still happens if nobody answers — a notice is a chance to stop it,
      // not a permission prompt. Nothing here blocks the tick loop or holds the repo
      // lock: the window lives in the store and the next pass closes it.
      const noticeSeconds = Math.max(0, Number(store.rules.noticeSeconds) || 0);
      // A failed attempt is already known to the user: re-announcing a notice
      // on every retry would reproduce the "即将提交" popup loop that the
      // backoff above exists to stop. The notice is armed once per new batch;
      // retrying the same failed batch proceeds straight to the commit attempt.
      const isRetry = (Number(repo.failStreak) || 0) > 0;
      if (flags.manual !== true && noticeSeconds > 0 && !isRetry) {
        const hold = repo.hold;
        if (hold === null || hold === undefined) {
          repo.hold = {
            at,
            expiresAt: at + noticeSeconds * 1000,
            files: measurement.changedFiles,
            lines: measurement.changedLines,
            added: measurement.added,
            deleted: measurement.deleted,
            forced: verdict.forced === true,
            areas: verdictOut.areas,
          };
          return {
            ...verdictOut,
            action: 'held',
            reason: 'notice',
            detail: `${noticeSeconds} 秒后提交，可延后`,
            hold: repo.hold,
          };
        }
        if (at < hold.expiresAt) {
          return {
            ...verdictOut,
            action: 'held',
            reason: 'notice',
            detail: `已通知，${Math.max(1, Math.ceil((hold.expiresAt - at) / 1000))} 秒后提交`,
            hold,
          };
        }
        // The window closed unanswered: commit.
        repo.hold = null;
      }

      // ── message ────────────────────────────────────────────────────────────
      // The committer is resolved before the text is built: it is part of the
      // message now, and asking git twice (draft and refinement) would let the two
      // disagree.
      const committer = { ...(await committerIdentity(root)), tool: 'dsh-continue-guard' };
      const draft = draftMessage({ repoName: repo.name, measurement, now: at, committer });
      let message = draft;
      let refined = null;
      if (store.messageLlm === true && summarize !== null) {
        try {
          refined = await summarize({ repo, measurement, draft, env, selection: store.model });
        } catch (error) {
          // A model failure must never lose the snapshot: the template stands.
          log.warn?.(`${NS}: ${repo.name} 提交信息模型失败（${error?.message ?? error}），改用模板`);
          refined = null;
        }
      }
      if (refined !== null && refined !== undefined) {
        message = applyRefinement(draft, refined, { now: at, committer });
      }

      // ── commit ─────────────────────────────────────────────────────────────
      const result = await commitAll(root, message);
      if (result.ok !== true) {
        // A failed attempt is retried on its OWN persisted clock, not on the
        // adaptive deadline: `dueAt` is recomputed from the last successful
        // commit every pass, so writing only `nextDueAt` here let the next beat
        // decide "still due" and re-announce/re-fail the same commit in a loop.
        // The streak survives restarts along with the hold.
        const streak = Math.max(0, Number(repo.failStreak) || 0) + 1;
        const wait = retryBackoffMs(streak);
        repo.emaLines = ema;
        repo.hold = null;
        repo.failStreak = streak;
        repo.retryAt = at + wait;
        repo.nextDueAt = repo.retryAt;
        return {
          ...verdictOut,
          action: 'failed',
          reason: 'error',
          detail: String(result.error ?? '提交失败'),
          failStreak: streak,
          retryAt: repo.retryAt,
        };
      }

      repo.emaLines = 0; // the cycle is over: the next interval reflects new work only
      repo.lastCommitAt = at;
      repo.pendingSince = 0; // this batch of work is now on disk
      repo.hold = null; // whatever was announced has now happened
      repo.postponedUntil = 0; // the commit settled it: no longer postponed
      repo.failStreak = 0; // success clears the failure backoff
      repo.retryAt = 0;
      repo.lastSha = result.sha ?? '';
      repo.nextDueAt = at + intervalMs(minutes);

      const record = {
        at,
        repoRoot: root,
        name: repo.name,
        sha: result.sha ?? '',
        short: String(result.sha ?? '').slice(0, 8),
        subject: String(message).split('\n', 1)[0],
        message,
        added: measurement.added,
        deleted: measurement.deleted,
        files: measurement.changedFiles,
        branch: verdictOut.branch,
        sampled: refined !== null && refined !== undefined,
        // True when the quiet period had waited as long as it may. Recorded so a
        // snapshot that may include a file caught mid-write is identifiable later.
        forced: verdictOut.forced === true,
        areas: verdictOut.areas,
      };
      store.history = [record, ...(Array.isArray(store.history) ? store.history : [])].slice(0, HISTORY_LIMIT);

      return { ...verdictOut, action: 'committed', reason: 'commit', sha: result.sha, message, sampled: record.sampled };
    } finally {
      // Always release: a rhythm that keeps the lock forever would make the panel
      // show "locked" for a repository nobody is working on.
      releaseRepoLock(dir);
    }
  }

  /**
   * Run one automatic pass over every enabled repository.
   *
   * @param {{dryRun?:boolean, only?:string}} [options] `only` limits the pass to
   *   one repository path (the panel's per-row "check now").
   * @returns {Promise<{at:number, dryRun:boolean, results:Array<object>, totals:object}>}
   */
  async function tick(options = {}) {
    if (ticking !== null) return ticking;
    const run = (async () => {
      const store = loadStore(env);
      const at = now();
      const only = typeof options.only === 'string' && options.only !== '' ? repoKey(options.only) : null;
      const targets = store.repos.filter((repo) => {
        if (!only) return true;
        return repoKey(repo.repoRoot) === only;
      });
      if (store.enabled !== true) {
        return { at, dryRun: options.dryRun === true, disabled: true, results: [], totals: { committed: 0, skipped: 0 } };
      }

      const results = [];
      for (const repo of targets) {
        const key = repoKey(repo.repoRoot);
        const outcome = await serialize(key, () => evaluateRepo(repo, store, {
          dryRun: options.dryRun === true,
        }).catch((error) => ({
          repoRoot: repo.repoRoot,
          name: repo.name,
          action: 'failed',
          reason: 'error',
          detail: String(error?.message ?? error),
        })));
        repo.lastResult = {
          at: outcome.at ?? at,
          action: outcome.action,
          reason: outcome.reason,
          detail: outcome.detail ?? '',
        };
        results.push(outcome);
      }

      if (options.dryRun !== true) {
        const saved = saveStore(store, env);
        if (saved.ok !== true) log.warn?.(`${NS}: 保存快照状态失败：${saved.error}`);
      }
      const committed = results.filter((row) => row.action === 'committed').length;
      return {
        at,
        dryRun: options.dryRun === true,
        results,
        totals: { committed, skipped: results.length - committed },
      };
    })().finally(() => { ticking = null; });
    ticking = run;
    return run;
  }

  /**
   * Commit one repository because a person asked.
   *
   * Ignores the timer and the write-quiet period (that is what the click means);
   * keeps conflicts, the size guard and the repository lock (those prevent damage
   * rather than prevent noise).
   *
   * @returns {Promise<object>} the outcome, with `action: 'committed'|'skip'|'failed'`
   */
  async function commitNow(repoRoot) {
    const key = repoKey(repoRoot);
    return serialize(key, async () => {
      const store = loadStore(env);
      const repo = store.repos.find((row) => repoKey(row.repoRoot) === key);
      if (repo === undefined) {
        return { repoRoot, action: 'skip', reason: 'not-a-repo', detail: '这个仓库不在列表里' };
      }
      const outcome = await evaluateRepo(repo, store, { manual: true });
      repo.lastResult = {
        at: outcome.at ?? now(),
        action: outcome.action,
        reason: outcome.reason,
        detail: outcome.detail ?? '',
      };
      const saved = saveStore(store, env);
      if (saved.ok !== true) log.warn?.(`${NS}: 保存快照状态失败：${saved.error}`);
      return outcome;
    });
  }

  /**
   * Answer a commit notice.
   *
   * - `postpone` cancels this one and restarts the clock, so the next announcement
   *   comes after a normal interval rather than immediately (and the deferral
   *   ceiling restarts too — otherwise postponing would be overridden on the very
   *   next pass and the button would look broken).
   * - `commit` writes it now through the manual path, which waives the timer, the
   *   threshold and the quiet period but still refuses conflicts and a held lock.
   * - `seen` acknowledges that the popup appeared: the notice window restarts from
   *   THIS moment so the user always gets a full `noticeSeconds`, even if the card
   *   was discovered late by the 4s poll. The commit still happens on its own.
   *
   * @param {string} repoRoot
   * @param {'postpone'|'commit'|'seen'} action
   */
  async function holdAction(repoRoot, action) {
    const key = repoKey(repoRoot);
    return serialize(key, async () => {
      const store = loadStore(env);
      const repo = store.repos.find((row) => repoKey(row.repoRoot) === key);
      if (repo === undefined) {
        return { ok: false, error: '这个仓库不在列表里' };
      }
      if (action !== 'postpone' && action !== 'commit' && action !== 'seen') {
        return { ok: false, error: `不认识的动作：${action}` };
      }
      if (repo.hold === null || repo.hold === undefined) {
        // Idempotent: the notice may have already fired (or been answered in another
        // tab). Answering "nothing pending" is better than an error the panel shows.
        return { ok: true, value: { action, pending: false, repoRoot: repo.repoRoot } };
      }
      const at = now();
      if (action === 'seen') {
        // Restart the window from the moment the card actually appeared. Guard with
        // `seen` so repeated polls/renders do not push the deadline forever (which
        // would postpone the commit indefinitely as long as the card stays open).
        if (repo.hold.seen !== true) {
          const seconds = Math.max(0, Number(store.rules.noticeSeconds) || 0);
          // Keep `at` as the stable hold identity (the client keys its "already
          // handled" guard on repoRoot|at). Only the deadline moves.
          repo.hold.expiresAt = at + seconds * 1000;
          repo.hold.seen = true;
          const saved = saveStore(store, env);
          if (saved.ok !== true) return { ok: false, error: saved.error };
        }
        return { ok: true, value: { action, pending: true, repoRoot: repo.repoRoot, hold: repo.hold } };
      }
      if (action === 'postpone') {
        const minutes = nextIntervalMinutes(Number(repo.emaLines) || 0, store.interval);
        repo.hold = null;
        repo.pendingSince = at;
        repo.postponedUntil = at + intervalMs(minutes);
        repo.nextDueAt = repo.postponedUntil;
        repo.lastResult = { at, action: 'skip', reason: 'postponed', detail: '用户延后了本次提交' };
        const saved = saveStore(store, env);
        if (saved.ok !== true) return { ok: false, error: saved.error };
        return { ok: true, value: { action, pending: false, repoRoot: repo.repoRoot, nextDueAt: repo.postponedUntil } };
      }
      repo.hold = null;
      const outcome = await evaluateRepo(repo, store, { manual: true });
      repo.lastResult = {
        at: outcome.at ?? at,
        action: outcome.action,
        reason: outcome.reason,
        detail: outcome.detail ?? '',
      };
      const saved = saveStore(store, env);
      if (saved.ok !== true) return { ok: false, error: saved.error };
      return { ok: true, value: { action, pending: false, repoRoot: repo.repoRoot, result: outcome } };
    });
  }

  /**
   * Everything the panel needs, computed fresh.
   *
   * Ownership and measurement are read live rather than cached: the panel is the
   * only place a person can answer "why is nothing being committed", and a stale
   * cache would answer with yesterday's reason.
   */
  async function status() {
    const store = loadStore(env);
    const rows = [];
    for (const repo of store.repos) {
      const row = {
        repoRoot: repo.repoRoot,
        name: repo.name,
        enabled: repo.enabled !== false,
        ema: Math.round((Number(repo.emaLines) || 0) * 10) / 10,
        nextDueAt: Number(repo.nextDueAt) || 0,
        lastCommitAt: Number(repo.lastCommitAt) || 0,
        failStreak: Number(repo.failStreak) || 0,
        retryAt: Number(repo.retryAt) || 0,
        /**
         * How long the current batch has been waiting, in minutes.
         *
         * The panel needs this to answer "why has nothing been committed" without
         * reading code: a high number means the quiet period is holding a commit
         * back, which is exactly the state that used to last forever.
         */
        deferMinutes: (Number(repo.pendingSince) || 0) > 0
          ? Math.round((Date.now() - Number(repo.pendingSince)) / 60_000)
          : 0,
        /**
         * The announced commit, if one is waiting out the notice window. The panel
         * renders this as a popup; `expiresAt` lets it count down without asking.
         */
        hold: repo.hold === null || repo.hold === undefined ? null : {
          at: repo.hold.at,
          expiresAt: repo.hold.expiresAt,
          secondsLeft: Math.max(0, Math.ceil((repo.hold.expiresAt - Date.now()) / 1000)),
          seen: repo.hold.seen === true,
          files: repo.hold.files,
          lines: repo.hold.lines,
          added: repo.hold.added,
          deleted: repo.hold.deleted,
          forced: repo.hold.forced === true,
          areas: Array.isArray(repo.hold.areas) ? repo.hold.areas : [],
        },
        lastSha: repo.lastSha ?? '',
        lastResult: repo.lastResult ?? null,
        branch: null,
        head: null,
        owner: null,
        pending: null,
        error: '',
      };
      try {
        if (!(await isRepo(repo.repoRoot))) {
          row.error = '不是 git 仓库';
          rows.push(row);
          continue;
        }
        row.branch = await currentBranch(repo.repoRoot);
        const head = await headInfo(repo.repoRoot);
        row.head = head.hash ?? null;
        const dir = await resolveGitDir(repo.repoRoot);
        if (dir !== null) row.owner = lockState(dir);
        const measurement = await measureChanges(repo.repoRoot);
        if (measurement.ok === true) {
          row.pending = {
            files: measurement.changedFiles,
            added: measurement.added,
            deleted: measurement.deleted,
            lines: measurement.changedLines,
            binaryFiles: measurement.binaryFiles,
            untracked: measurement.untrackedCount,
            unmerged: measurement.unmerged === true,
            truncated: measurement.truncated === true,
          };
        } else {
          row.error = String(measurement.error ?? '统计失败');
        }
        const last = await lastCommit(repo.repoRoot);
        row.last = last;
      } catch (error) {
        row.error = String(error?.message ?? error);
      }
      rows.push(row);
    }
    return {
      enabled: store.enabled === true,
      dryRun: false,
      model: store.model,
      messageLlm: store.messageLlm,
      interval: store.interval,
      rules: store.rules,
      repos: rows,
      history: store.history.slice(0, 60),
      updatedAt: store.updatedAt,
      totals: {
        repos: rows.length,
        owned: rows.filter((row) => row.owner?.by === 'daemon').length,
        pending: rows.reduce((sum, row) => sum + (row.pending?.lines ?? 0), 0),
      },
    };
  }

  /**
   * Add one repository.
   *
   * `init` is only honoured when the directory exists and is NOT already a
   * repository — creating a git repo inside the user's folder is a side effect
   * that must be asked for, which is why the default is `false` here even though
   * the panel offers the checkbox.
   *
   * @returns {Promise<{ok:boolean, error?:string, repo?:object}>}
   */
  async function addRepo(input = {}) {
    const raw = String(input.repoRoot ?? '').trim();
    if (raw === '') return { ok: false, error: '路径为空' };
    const store = loadStore(env);
    const key = repoKey(raw);
    if (store.repos.some((row) => repoKey(row.repoRoot) === key)) {
      return { ok: false, error: '这个仓库已经在列表里' };
    }
    let root = raw;
    if (!(await isRepo(root))) {
      if (input.init !== true) return { ok: false, error: '不是 git 仓库（可以勾选「顺便 git init」）' };
      const made = await initRepo(root);
      if (made.ok !== true) return { ok: false, error: made.error ?? 'git init 失败' };
      // `git init` resolves symlinks and trailing slashes; trust git's answer.
      const resolved = await repoRoot(root);
      if (resolved !== null) root = resolved;
    } else {
      const resolved = await repoRoot(root);
      if (resolved !== null) root = resolved;
    }
    const repo = normalizeRepo({ repoRoot: root, name: input.name });
    store.repos.push(repo);
    const saved = saveStore(store, env);
    if (saved.ok !== true) return { ok: false, error: saved.error ?? '保存失败' };
    return { ok: true, repo };
  }

  /** Remove one repository from the list. The work tree is never touched. */
  async function removeRepo(repoRoot) {
    const store = loadStore(env);
    const key = repoKey(repoRoot);
    const before = store.repos.length;
    store.repos = store.repos.filter((row) => repoKey(row.repoRoot) !== key);
    if (store.repos.length === before) return { ok: false, error: '这个仓库不在列表里' };
    const saved = saveStore(store, env);
    return saved.ok === true ? { ok: true } : { ok: false, error: saved.error ?? '保存失败' };
  }

  /** Turn one repository's own switch on or off. */
  async function toggleRepo(input = {}) {
    const store = loadStore(env);
    const key = repoKey(input.repoRoot);
    const repo = store.repos.find((row) => repoKey(row.repoRoot) === key);
    if (repo === undefined) return { ok: false, error: '这个仓库不在列表里' };
    repo.enabled = input.enabled !== false;
    const saved = saveStore(store, env);
    return saved.ok === true ? { ok: true, repo } : { ok: false, error: saved.error ?? '保存失败' };
  }

  /**
   * Patch the document's switches and knobs.
   *
   * Every field is optional; only what the caller sent changes. The whole document
   * goes back through `normalizeStore` on save, so a hostile value is clamped
   * rather than stored — the panel is not trusted to be the validator.
   */
  async function updateSettings(patch = {}) {
    const store = loadStore(env);
    if (typeof patch.enabled === 'boolean') store.enabled = patch.enabled;
    if (typeof patch.messageLlm === 'boolean') store.messageLlm = patch.messageLlm;
    if (patch.model && typeof patch.model === 'object') {
      if (typeof patch.model.provider === 'string') store.model.provider = patch.model.provider;
      if (typeof patch.model.model === 'string') store.model.model = patch.model.model;
    }
    for (const key of ['minMinutes', 'maxMinutes', 'emaAlpha', 'littleLines', 'busyLines']) {
      if (patch.interval && patch.interval[key] !== undefined) store.interval[key] = patch.interval[key];
    }
    for (const key of ['minChangedLines', 'minBinaryFiles', 'writeQuietSeconds', 'maxDeferMinutes', 'noticeSeconds']) {
      if (patch.rules && patch.rules[key] !== undefined) store.rules[key] = patch.rules[key];
    }
    const saved = saveStore(store, env);
    if (saved.ok !== true) return { ok: false, error: saved.error ?? '保存失败' };
    const fresh = loadStore(env);
    return { ok: true, settings: { enabled: fresh.enabled, messageLlm: fresh.messageLlm, model: fresh.model, interval: fresh.interval, rules: fresh.rules } };
  }

  return {
    tick, commitNow, holdAction, status, addRepo, removeRepo, toggleRepo, updateSettings,
    storePath: () => storeDir(env),
  };
}
