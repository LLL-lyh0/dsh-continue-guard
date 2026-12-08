/**
 * Measuring "how much changed", and whether the change has stopped moving.
 *
 * Two questions, both answered without touching the index:
 *
 * 1. **How many lines changed?** The threshold is expressed in changed lines, so
 *    the number has to include files git does not track yet — otherwise a brand
 *    new feature looks like "no change" and is never committed. Untracked files
 *    are counted under a hard byte budget, so a stray 2 GB log cannot stall the
 *    scan.
 *
 * 2. **Has the work tree stopped moving?** A commit taken while Unity is saving a
 *    scene captures half-written files. The settle detector answers that from
 *    mtimes alone: the newest changed file must be older than the quiet period.
 *    This is the only integrity gate left now that the compile gate is gone, and
 *    it is the one that matters for a game project — a compile failure is
 *    recoverable, a truncated `.unity` or `.prefab` is not.
 *
 * The settle rule is ported from `E:\GitAutoManager\internal\guard\guard.go`
 * (`WriteSettleDetector`), including the bug the Go author documented: an early
 * `return false` when several files shared the newest mtime made batch writes
 * (unzipping, `git checkout`, Unity reimporting) hang forever. Only the AGE of
 * the newest mtime may decide, never how many files tie for it.
 */

import { open, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { git, headInfo, isUnmerged, parseNumstat, parseStatusEntries } from './git.js';

/** Refuse to read more untracked content than this while counting. */
const UNTRACKED_BYTE_BUDGET = 48 * 1024 * 1024;
/** Refuse to open more than this many untracked files. */
const UNTRACKED_FILE_BUDGET = 4000;

/** True when the first chunk looks like binary content. */
function looksBinary(buffer) {
  const limit = Math.min(buffer.length, 8000);
  for (let i = 0; i < limit; i += 1) if (buffer[i] === 0) return true;
  return false;
}

/** Count lines in a text buffer, treating a final newline as a terminator. */
export function countLines(buffer) {
  if (buffer.length === 0) return 0;
  let lines = 0;
  for (let i = 0; i < buffer.length; i += 1) if (buffer[i] === 10) lines += 1;
  if (buffer[buffer.length - 1] !== 10) lines += 1;
  return lines;
}

/** Untracked, non-ignored paths (NUL separated, so CJK names survive). */
export async function untrackedFiles(dir) {
  const result = await git(dir, ['ls-files', '--others', '--exclude-standard', '-z']);
  if (!result.ok) return [];
  return result.stdout.split('\0').filter((item) => item !== '');
}

/**
 * Every path a first commit would contain: staged additions plus untracked.
 * With no HEAD there is nothing to diff, and `git add` already moved a file out
 * of the untracked list, so both sets are needed or a staged file counts as 0.
 */
export async function unbornPaths(dir) {
  const result = await git(dir, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']);
  if (!result.ok) return [];
  const seen = new Set();
  const out = [];
  for (const path of result.stdout.split('\0')) {
    if (path === '' || seen.has(path)) continue;
    seen.add(path);
    out.push(path);
  }
  return out;
}

/**
 * Count added lines of untracked files, honouring the byte/file budget.
 * @returns {Promise<{files: Array<object>, bytes:number, truncated:boolean}>}
 */
export async function measureUntracked(dir, paths) {
  const files = [];
  let bytes = 0;
  let truncated = false;
  for (const path of paths) {
    if (files.length >= UNTRACKED_FILE_BUDGET || bytes >= UNTRACKED_BYTE_BUDGET) {
      truncated = true;
      break;
    }
    const absolute = join(dir, path);
    let handle;
    try {
      const info = await stat(absolute);
      // A directory or a symlink git reports as untracked is not a text edit.
      if (!info.isFile()) continue;
      handle = await open(absolute, 'r');
      const size = Math.min(info.size, 4 * 1024 * 1024);
      const buffer = Buffer.alloc(size);
      const { bytesRead } = await handle.read(buffer, 0, size, 0);
      const slice = buffer.subarray(0, bytesRead);
      bytes += bytesRead;
      if (looksBinary(slice)) {
        files.push({ path, added: 0, deleted: 0, binary: true, untracked: true, mtimeMs: info.mtimeMs });
        continue;
      }
      files.push({ path, added: countLines(slice), deleted: 0, binary: false, untracked: true, mtimeMs: info.mtimeMs });
    } catch {
      // An unreadable untracked file (locked, permissions) is skipped rather than
      // aborting the whole measurement; it still shows up as a status path.
      continue;
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
  }
  return { files, bytes, truncated };
}

/**
 * Full change measurement for `dir`.
 *
 * @returns {Promise<{
 *   ok: boolean, error?: string, unborn: boolean,
 *   files: Array<{path:string,added:number,deleted:number,binary:boolean,untracked:boolean,mtimeMs?:number}>,
 *   added: number, deleted: number, changedLines: number, changedFiles: number,
 *   untrackedCount: number, truncated: boolean,
 *   statusEntries: Array<object>, unmerged: boolean,
 * }>}
 */
export async function measureChanges(dir) {
  const empty = {
    files: [], added: 0, deleted: 0, changedLines: 0, changedFiles: 0, binaryFiles: 0,
    untrackedCount: 0, truncated: false, statusEntries: [], unmerged: false,
  };
  const head = await headInfo(dir);
  const unborn = !head.exists;

  const statusResult = await git(dir, ['status', '--porcelain=v1', '-z', '-uall']);
  if (!statusResult.ok) {
    return { ok: false, error: statusResult.error || 'git status 失败', unborn, ...empty };
  }
  const statusEntries = parseStatusEntries(statusResult.stdout);
  const unmerged = statusEntries.some(isUnmerged);

  let files = [];
  if (!unborn) {
    const diff = await git(dir, ['diff', 'HEAD', '--numstat', '-z']);
    if (!diff.ok) {
      // Detached, corrupt or shallow-broken HEAD: report instead of guessing.
      return { ok: false, error: diff.error || 'git diff HEAD 失败', unborn, ...empty, statusEntries, unmerged };
    }
    files = parseNumstat(diff.stdout);
  }

  const untracked = await untrackedFiles(dir);
  let truncated = false;

  if (unborn) {
    // Nothing to diff against; count the work tree itself. Staged files are
    // included because `git add` removes them from the untracked list.
    const measured = await measureUntracked(dir, await unbornPaths(dir));
    files = measured.files;
    truncated = measured.truncated;
  } else {
    const measured = await measureUntracked(dir, untracked);
    files = files.concat(measured.files);
    truncated = measured.truncated;
  }

  // Paths that carry no line counts (mode change, empty file, deletion) are still
  // a change, so they are added with zero lines rather than dropped.
  const counted = new Set(files.map((item) => item.path));
  for (const entry of statusEntries) {
    if (entry.origPath !== null && entry.origPath !== undefined) continue;
    if (counted.has(entry.path)) continue;
    files.push({ path: entry.path, added: 0, deleted: 0, binary: false, untracked: entry.x === '?' });
  }

  const added = files.reduce((sum, item) => sum + item.added, 0);
  const deleted = files.reduce((sum, item) => sum + item.deleted, 0);
  return {
    ok: true,
    unborn,
    files,
    added,
    deleted,
    changedLines: added + deleted,
    changedFiles: files.length,
    /**
     * How many changed files carry no line count.
     *
     * A texture, a model or an audio clip reports `-` for added/deleted, so it
     * contributes ZERO to `changedLines`. Without this count, the line threshold
     * would make a binary-only change uncommittable forever — which in a game
     * project is not an edge case, it is most art changes.
     */
    binaryFiles: files.filter((item) => item.binary === true).length,
    untrackedCount: untracked.length,
    truncated,
    statusEntries,
    unmerged,
  };
}

/**
 * Newest mtime among the changed paths.
 *
 * Deleted files are "stable" by definition and are skipped: `stat` fails for
 * them, and their absence says nothing about whether a save is in progress.
 * Tracked files need a `stat` here because `git diff --numstat` does not carry
 * mtimes; untracked ones already have theirs from the measurement pass.
 *
 * @returns {Promise<{newest: number, hottest: string, tied: number}>} `newest` is
 *   `0` when nothing stat-able remains, which the settle rule reads as settled.
 */
export async function newestChangeMtime(dir, files) {
  let newest = 0;
  let hottest = '';
  let tied = 0;
  for (const item of files) {
    let mtimeMs = Number(item.mtimeMs) || 0;
    if (mtimeMs === 0) {
      try {
        const info = await stat(join(dir, item.path));
        mtimeMs = info.mtimeMs;
      } catch {
        continue; // deleted, or vanished mid-scan
      }
    }
    if (mtimeMs > newest) {
      newest = mtimeMs;
      hottest = item.path;
      tied = 1;
    } else if (mtimeMs === newest) {
      tied += 1;
    }
  }
  return { newest, hottest, tied };
}

/**
 * Has the work tree stopped moving for `quietSeconds`?
 *
 * Only the AGE of the newest mtime decides. A pile of files written in the same
 * millisecond (an unzip, a Unity reimport) is one batch, not a reason to wait
 * forever — that early-return is the bug the Go original documents.
 *
 * @returns {{settled: boolean, ageSeconds: number, hottest: string, tied: number}}
 */
export function settleState(newest, hottest, tied, quietSeconds, now = Date.now()) {
  const quietMs = Math.max(0, Number(quietSeconds) || 0) * 1000;
  if (newest <= 0) return { settled: true, ageSeconds: 0, hottest: '', tied: 0 };
  const ageMs = Math.max(0, now - newest);
  return { settled: ageMs >= quietMs, ageSeconds: ageMs / 1000, hottest, tied };
}

/** Aggregate counts by top-level directory, for a compact message and panel. */
export function summarizeByArea(files) {
  const areas = new Map();
  for (const item of files) {
    const normalized = String(item.path).replace(/\\/g, '/');
    const slash = normalized.indexOf('/');
    const area = slash < 0 ? '（仓库根）' : normalized.slice(0, slash);
    const current = areas.get(area) ?? { area, added: 0, deleted: 0, files: 0 };
    current.added += item.added;
    current.deleted += item.deleted;
    current.files += 1;
    areas.set(area, current);
  }
  return [...areas.values()].sort(
    (left, right) => (right.added + right.deleted) - (left.added + left.deleted),
  );
}
