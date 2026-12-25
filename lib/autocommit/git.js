/**
 * Git plumbing: small promise wrappers around `execFile`.
 *
 * Every call is argv-array based — no shell — so a path with spaces, quotes or
 * CJK characters never needs escaping, and no user text can be read as a command.
 * `gitEnv()` strips inherited repository overrides so a plugin running inside the
 * host cannot be tricked into operating on a different work tree.
 *
 * Ported from the earlier `dsh-auto-commit` prototype (since removed) and, behind
 * it, the Go `internal/gitx` package, keeping the two properties that version got
 * right: `-z` parsing that survives renames, and an environment that cannot be
 * redirected at the calling process's git dir.
 */

import { execFile } from 'node:child_process';

const MAX_BUFFER = 64 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;

/** Environment for every git call: non-interactive, no pager, no inherited repo. */
export function gitEnv() {
  const env = { ...process.env };
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_OPTIONAL_LOCKS = '0';
  env.GIT_PAGER = 'cat';
  env.GIT_ASKPASS = 'echo';
  env.SSH_ASKPASS = 'echo';
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_OBJECT_DIRECTORY;
  delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  return env;
}

/**
 * Run one git command in `cwd`.
 * @returns {Promise<{ok:boolean, code:number, stdout:string, stderr:string, timedOut:boolean}>}
 */
export function runGit(cwd, args, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      {
        cwd,
        env: gitEnv(),
        windowsHide: true,
        maxBuffer: options.maxBuffer ?? MAX_BUFFER,
        timeout: timeoutMs,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        const timedOut = Boolean(error && (error.killed || error.signal));
        let code = 0;
        if (error) code = typeof error.code === 'number' ? error.code : timedOut ? 124 : 1;
        resolve({
          ok: !error,
          code,
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : '',
          timedOut,
        });
      },
    );
  });
}

/** `git <args>` against one repository, with a merged one-line error message. */
export async function git(cwd, args, options) {
  const result = await runGit(cwd, args, options);
  return {
    ...result,
    error: result.ok ? '' : errorSummary(result.stderr) || errorSummary(result.stdout) || `git exited ${result.code}`,
  };
}

export function firstLine(text) {
  const trimmed = String(text ?? '').trim();
  if (trimmed === '') return '';
  const line = trimmed.split(/\r?\n/, 1)[0];
  return line.length > 400 ? `${line.slice(0, 400)}…` : line;
}

/**
 * The line worth showing when git fails.
 *
 * On Windows with `core.autocrlf=true`, git prints `warning: ... LF will be
 * replaced by CRLF ...` BEFORE the real error on `git add`. Taking the first
 * line of stderr (`firstLine`) therefore surfaced a harmless warning as the
 * failure reason — the operator saw "LF will be replaced by CRLF" while the
 * actual cause (`error: open(...Cookies): Permission denied`) was further down
 * and the commit never happened. Prefer the first fatal/error line, ignore
 * warnings, and fall back to the first line that is not `On branch ...`
 * plumbing from `git commit` (whose real reason is the next line, e.g.
 * "nothing to commit").
 */
export function errorSummary(text) {
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const meaningful = lines.filter((line) => !/^warning\s*:/i.test(line));
  const preferred = meaningful.find((line) => /^(fatal|error)\s*:/i.test(line))
    ?? meaningful.find((line) => !/^on branch\s+/i.test(line));
  const line = preferred ?? lines[0] ?? '';
  return line.length > 400 ? `${line.slice(0, 400)}…` : line;
}

/** Repository root of `dir`, or null when it is not inside a work tree. */
export async function repoRoot(dir) {
  const result = await git(dir, ['rev-parse', '--show-toplevel']);
  if (!result.ok) return null;
  const value = result.stdout.trim();
  return value === '' ? null : value;
}

/**
 * Absolute `.git` directory.
 *
 * `--absolute-git-dir` (not `--git-dir`) because a worktree's `.git` is a FILE
 * pointing elsewhere, and the lock must land in the real directory that every
 * other writer resolves to.
 */
export async function gitDir(dir) {
  const result = await git(dir, ['rev-parse', '--absolute-git-dir']);
  if (!result.ok) return null;
  const value = result.stdout.trim();
  return value === '' ? null : value;
}

/**
 * Who git will record as the author/committer of a commit made in this repository.
 *
 * Read from the repository itself so a work machine and a personal machine can
 * differ. A repository with no identity configured is not an error here — the
 * message simply omits the line, and `git commit` decides for itself.
 *
 * @returns {Promise<{name: string, email: string}>}
 */
export async function committerIdentity(dir) {
  const read = async (key) => firstLine(
    await git(dir, ['config', key]).then((result) => result.stdout, () => ''),
  );
  return { name: await read('user.name'), email: await read('user.email') };
}

/** Current branch, or null when HEAD is detached. */
export async function currentBranch(dir) {
  const result = await git(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (!result.ok) return null;
  const value = result.stdout.trim();
  return value === '' ? null : value;
}

/** `{ exists, hash }` for HEAD; `exists:false` on a repository with no commit yet. */
export async function headInfo(dir) {
  const result = await git(dir, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (!result.ok) return { exists: false, hash: null };
  const hash = result.stdout.trim();
  return hash === '' ? { exists: false, hash: null } : { exists: true, hash };
}

/**
 * Parse `git status --porcelain=v1 -z -uall`.
 *
 * In `-z` form a rename is emitted as `R  <to>\0<from>\0`, so the token after it
 * is the original path and must be consumed.
 */
export function parseStatusEntries(raw) {
  const tokens = String(raw ?? '').split('\0');
  const entries = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const x = token[0];
    const y = token[1];
    const path = token.slice(3);
    if (path === '') continue;
    const entry = { x, y, path, origPath: null };
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const next = tokens[i + 1];
      if (typeof next === 'string' && next !== '') {
        entry.origPath = next;
        i += 1;
      }
    }
    entries.push(entry);
  }
  return entries;
}

/**
 * An entry git refuses to commit until the user resolves it.
 *
 * This is the one thing that must still stop a commit now that the compile gate
 * is gone: `git add -A` on a conflicted tree stages conflict markers.
 */
export function isUnmerged(entry) {
  const { x, y } = entry;
  if (x === 'U' || y === 'U') return true;
  return (x === 'A' && y === 'A') || (x === 'D' && y === 'D');
}

/**
 * Parse `git diff --numstat -z`.
 *
 * Rename records arrive as `added\tdeleted\t\0<from>\0<to>\0`, hence the
 * two-token lookahead. Binary files report `-` instead of counts. The Go version
 * shipped a bug here (a phantom entry with an empty path made the guard stat the
 * repository root); this parser refuses an empty path instead of inventing one.
 */
export function parseNumstat(raw) {
  const tokens = String(raw ?? '').split('\0');
  const files = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;
    const firstTab = token.indexOf('\t');
    if (firstTab < 0) continue;
    const secondTab = token.indexOf('\t', firstTab + 1);
    if (secondTab < 0) continue;
    const addedRaw = token.slice(0, firstTab);
    const deletedRaw = token.slice(firstTab + 1, secondTab);
    let path = token.slice(secondTab + 1);
    if (path === '') {
      const from = tokens[i + 1] ?? '';
      const to = tokens[i + 2] ?? '';
      path = to || from;
      i += 2;
    }
    if (path === '') continue;
    const binary = addedRaw === '-' || deletedRaw === '-';
    files.push({
      path,
      added: binary ? 0 : Number(addedRaw) || 0,
      deleted: binary ? 0 : Number(deletedRaw) || 0,
      binary,
      untracked: false,
    });
  }
  return files;
}

/**
 * One commit's metadata, for the panel and for the message prompt.
 * `%x00` separates fields so a subject containing spaces stays one field.
 */
export async function lastCommit(dir) {
  const result = await git(dir, ['log', '-1', '--format=%H%x00%h%x00%an%x00%at%x00%s']);
  if (!result.ok) return null;
  const [hash, short, author, atRaw, subject] = result.stdout.trim().split('\0');
  if (!hash) return null;
  const at = Number(atRaw) * 1000;
  return {
    hash,
    short: short || hash.slice(0, 8),
    author: author || '',
    at: Number.isFinite(at) ? at : null,
    subject: subject || '',
  };
}

/**
 * Stage everything and commit with a message.
 *
 * The message goes through `-F -` on stdin rather than `-m`, because a subject
 * line can contain characters a Windows command line mangles and because the
 * message is multi-line.
 *
 * @returns {Promise<{ok:boolean, sha?:string, subject?:string, error?:string}>}
 */
export async function commitAll(dir, message, options = {}) {
  const add = await git(dir, ['add', '-A', '--', '.']);
  if (!add.ok) return { ok: false, error: `git add 失败: ${add.error}` };

  // `--no-verify`: the plugin must not run the user's pre-commit hooks. A hook
  // that lints for 40 s would stall the tick, and a hook that fails would make
  // every tick report a commit failure that is nobody's fault.
  const args = ['commit', '--no-gpg-sign', '--no-verify', '-F', '-'];
  const result = await runWithStdin(dir, args, `${message}\n`, options);
  if (!result.ok) return { ok: false, error: result.error || 'git commit 失败' };
  const head = await headInfo(dir);
  return { ok: true, sha: head.hash ?? '', subject: firstLine(message) };
}

/** `runGit` with a stdin body; `execFile` has no stdin option, so spawn manually. */
function runWithStdin(cwd, args, input, options = {}) {
  return new Promise((resolve) => {
    const child = execFile(
      'git',
      args,
      {
        cwd,
        env: gitEnv(),
        windowsHide: true,
        maxBuffer: options.maxBuffer ?? MAX_BUFFER,
        timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        const timedOut = Boolean(error && (error.killed || error.signal));
        resolve({
          ok: !error,
          timedOut,
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : '',
          error: error ? errorSummary(stderr) || errorSummary(stdout) || `git exited ${error.code ?? 1}` : '',
        });
      },
    );
    if (child.stdin) {
      child.stdin.on('error', () => { /* the commit already failed; EPIPE is noise */ });
      child.stdin.end(input);
    }
  });
}

/** Create a repository with a `main` branch. Returns `{ok, error?}`. */
export async function initRepo(dir) {
  const result = await git(dir, ['init', '-b', 'main']);
  if (result.ok) return { ok: true };
  // Older git without `-b`: fall back to a plain init.
  const fallback = await git(dir, ['init']);
  return fallback.ok ? { ok: true } : { ok: false, error: fallback.error };
}

/** `true` when `dir` is inside a work tree. */
export async function isRepo(dir) {
  const result = await git(dir, ['rev-parse', '--is-inside-work-tree']);
  return result.ok && result.stdout.trim() === 'true';
}
