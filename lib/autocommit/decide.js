/**
 * The commit decision: an ordered list of refusals, each with a machine reason.
 *
 * Now that the compile gate is gone, the two gates the user asked for are:
 *
 *   1. **够多** — at least `minChangedLines` lines changed (default 100). A
 *      one-line typo fix is not worth a commit; a session's afternoon of work is.
 *   2. **静下来了** — the newest changed file has not been touched for
 *      `writeQuietSeconds` (default 90). This is the only integrity gate left,
 *      and for a game project it is the load-bearing one: a truncated `.unity`
 *      or `.prefab` is unrecoverable in a way a compile error is not.
 *
 * Everything before those two is a *safety* refusal (switches, ownership,
 * conflicts), and everything after them is a *timing* answer. Keeping the order
 * fixed is what makes "why was this not committed?" a single, printable reason
 * instead of a guess — the same discipline the earlier prototype's committer used.
 *
 * Pure: no clock, no filesystem, no git. The caller supplies the measurements.
 */

/** Ordered so the panel can group refusals; the order is not a priority. */
export const REASONS = Object.freeze({
  disabled: '自动提交总开关关闭',
  'repo-disabled': '这个仓库被单独关闭',
  'not-a-repo': '路径不是 git 仓库',
  'daemon-owned': 'GitAutoManager 正在托管这个仓库（它持有仓库锁）',
  locked: '另一个提交者正持有仓库锁',
  error: '统计改动失败',
  unmerged: '存在未解决的冲突文件，先解决再提交',
  'no-changes': '工作区干净，没有改动',
  'too-few-lines': '改动太少',
  'not-settled': '文件仍在写入',
  waiting: '还没到下一次快照时间',
  retrying: '上次提交失败，退避等待中',
  commit: '提交',
});

/** Defaults the decision needs. The caller merges its stored settings over this. */
export const DEFAULT_RULES = Object.freeze({
  enabled: false,
  /** Lines changed (added + deleted) below which nothing is committed. */
  minChangedLines: 100,
  /**
   * How many binary files changed are enough on their own.
   *
   * A texture/model/audio change counts as 0 lines, so without this the line
   * threshold would freeze every art-only change out of the snapshot. One is
   * enough because the interval already rate-limits commits.
   */
  minBinaryFiles: 1,
  /** Newest changed file must be this old, in seconds. */
  writeQuietSeconds: 90,
  /**
   * How long the write-quiet gate may keep postponing a commit.
   *
   * The quiet period exists so a commit never captures a half-written file. Left
   * unbounded it turns into the opposite failure: a machine that is continuously
   * edited never has a quiet moment, every tick re-reads "written 3 seconds ago",
   * and the snapshot never lands at all. Measured on the reporting session: hours
   * of work, zero commits.
   *
   * So the gate postpones, it does not veto: once a commit is this many minutes
   * past due, it goes out anyway and the record says it was forced.
   */
  maxDeferMinutes: 15,
  /**
   * How long a decided commit is announced before it is written.
   *
   * The commit still happens if nobody answers — the notice is a chance to stop it,
   * not a permission prompt. `0` disables it.
   */
  noticeSeconds: 10,
});

/**
 * Decide for one repository.
 *
 * `manual` is "a person clicked commit here". It waives everything that only
 * exists to reduce noise or to guess timing — the switch, the line threshold, the
 * adaptive timer and the write-quiet period — and keeps everything that exists to
 * prevent damage: conflicts, the absurd-size guard and the repository lock. That
 * split is the whole point: a click is a decision, not a licence.
 *
 * @param {object} input
 * @param {object} input.rules       merged over {@link DEFAULT_RULES}
 * @param {object|null} input.measurement  `measureChanges()` result, or null when
 *   it could not run
 * @param {{settled:boolean, ageSeconds:number, hottest:string, tied:number}} input.settle
 * @param {{owned:boolean, by:string, reason:string}} input.lock
 * @param {number} input.dueAt       epoch ms the next snapshot is allowed
 * @param {number} input.now         epoch ms
 * @param {boolean} [input.manual]   a human asked for THIS one
 * @param {number} [input.retryAt]   epoch ms before which a previous FAILED attempt must not be repeated
 * @returns {{commit:boolean, reason:string, detail?:string, dueAt:number}}
 */
export function decideCommit(input) {
  const rules = { ...DEFAULT_RULES, ...(input?.rules ?? {}) };
  const now = Number(input?.now) || Date.now();
  const dueAt = Number(input?.dueAt) || 0;
  const manual = input?.manual === true;

  // ── safety: never waived ──────────────────────────────────────────────────
  const lock = input?.lock ?? { owned: false, by: 'free', reason: 'none' };
  if (lock.by === 'daemon') {
    return finish(false, 'daemon-owned', {
      dueAt,
      detail: '退出 GitAutoManager（或删掉该 git 目录下的 autosave-daemon.lock）后由本插件接管',
    });
  }
  if (!lock.owned) {
    return finish(false, 'locked', { dueAt, detail: `锁状态：${lock.reason}` });
  }

  const measurement = input?.measurement;
  if (measurement === null || measurement === undefined) {
    return finish(false, 'error', { dueAt, detail: '拿不到改动统计' });
  }
  if (measurement.ok !== true) {
    return finish(false, 'error', { dueAt, detail: String(measurement.error ?? '') });
  }
  // A conflicted tree must never be auto-staged: `git add -A` turns the conflict
  // markers into the committed content.
  if (measurement.unmerged === true) return finish(false, 'unmerged', { dueAt });

  if (measurement.changedFiles <= 0) return finish(false, 'no-changes', { dueAt });

  // ── noise: waived by a manual click ───────────────────────────────────────
  if (!manual && rules.enabled !== true) return finish(false, 'disabled', { dueAt });

  // A binary file has no line count, so the line threshold alone would make an
  // art-only change uncommittable forever. Either enough text lines, or enough
  // binary files, satisfies "this is real work".
  const binaryFiles = Number(measurement.binaryFiles) || 0;
  const enoughLines = measurement.changedLines >= rules.minChangedLines;
  const enoughBinaries = binaryFiles >= rules.minBinaryFiles;
  if (!manual && !enoughLines && !enoughBinaries) {
    return finish(false, 'too-few-lines', {
      dueAt,
      detail: `${measurement.changedLines} 行 / ${binaryFiles} 个二进制文件，门槛 ${rules.minChangedLines} 行或 ${rules.minBinaryFiles} 个二进制文件`,
    });
  }

  // ── timing ────────────────────────────────────────────────────────────────
  if (!manual && now < dueAt) return finish(false, 'waiting', { dueAt });
  // A failed ATTEMPT is not the same clock as "does this work deserve a commit".
  // The adaptive deadline is anchored on the last successful commit, so on a
  // repository that is already due a deterministic failure (locked file, index
  // contention) would otherwise be retried on every single beat — each time
  // re-announcing a notice that can never land. Retry only after the backoff
  // persisted by the engine; a manual click waives it like the other timing gates.
  const retryAt = Number(input?.retryAt) || 0;
  if (!manual && now < retryAt) {
    const seconds = Math.max(1, Math.ceil((retryAt - now) / 1000));
    return finish(false, 'retrying', {
      dueAt,
      detail: `上次提交失败，${seconds >= 60 ? `${Math.ceil(seconds / 60)} 分钟后` : `${seconds} 秒后`}再试`,
    });
  }
  // ── integrity ─────────────────────────────────────────────────────────────
  // Checked only when a commit is actually allowed to happen. Reporting
  // "still writing" while the timer says "20 minutes to go" would make the most
  // common healthy state look like a fault.
  //
  // The gate postpones, never vetoes: `deferMs` is how long this commit has been
  // waiting (past due, or since the change was first seen on a repository that has
  // never committed). Once that passes `maxDeferMinutes` the quiet period stops
  // holding it back — a snapshot that might catch a half-written file is still far
  // better than no snapshot at all, and a machine edited continuously would
  // otherwise never have a quiet 90 seconds and never commit anything.
  const settle = input?.settle ?? { settled: true, ageSeconds: 0, hottest: '', tied: 0 };
  if (!manual && settle.settled !== true) {
    const deferMs = Math.max(0, Number(input?.deferMs) || 0);
    const ceilingMs = Math.max(0, Number(rules.maxDeferMinutes) || 0) * 60_000;
    if (deferMs < ceilingMs) {
      return finish(false, 'not-settled', {
        dueAt,
        detail: `${settle.hottest || '文件'} 在 ${Math.round(settle.ageSeconds)} 秒前还在写（静默期 ${rules.writeQuietSeconds} 秒）；已等 ${Math.round(deferMs / 60_000)} 分钟，最多等到 ${rules.maxDeferMinutes} 分钟`,
      });
    }
    return finish(true, 'commit', {
      dueAt,
      forced: true,
      detail: `静默期已等到上限（${rules.maxDeferMinutes} 分钟），强制提交；${settle.hottest || '文件'} 在 ${Math.round(settle.ageSeconds)} 秒前还在写`,
    });
  }

  return finish(true, 'commit', { dueAt });
}

function finish(commit, reason, extra = {}) {
  return {
    commit,
    reason,
    detail: extra.detail,
    dueAt: Number(extra.dueAt) || 0,
    /**
     * The quiet period was overridden because it had waited as long as it may.
     * Carried out of the decision so the history record and the panel can say so:
     * a forced commit is not a normal one, and the user should be able to see that
     * the snapshot may include a file that was mid-write.
     */
    forced: extra.forced === true,
  };
}

/** Human sentence for a reason code, for the panel and for logs. */
export function reasonText(reason) {
  return REASONS[reason] ?? reason;
}

/**
 * When the next snapshot becomes allowed.
 *
 * Anchored on the LAST COMMIT plus the interval the change size implies, not on
 * "now plus interval": a work tree that went quiet for two hours should commit on
 * the next tick, not two hours from now. This is the Go original's "期限锚定在
 * 上次提交 + 当前改动量对应间隔".
 */
export function nextDueAt({ lastCommitAt, intervalMinutes, now }) {
  const base = Number(lastCommitAt) || 0;
  const span = Math.max(60_000, Math.round((Number(intervalMinutes) || 0) * 60_000));
  if (base <= 0) return Number(now) || Date.now();
  const due = base + span;
  return due;
}
