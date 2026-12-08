/**
 * The commit message: a template that always works, a model that may improve it.
 *
 * ## Why a template first, not the model first
 *
 * A snapshot must never be lost because the model was rate-limited, signed out or
 * simply wrong. So the template is the *draft*, and the model only gets to
 * rewrite the subject line. The body (area breakdown) and the trailer always come
 * from the actual diff, never from the model — that is what keeps the history
 * honest when the model hallucinates.
 *
 * This is the one place the design deliberately departs from GitAutoManager,
 * whose subject was a timestamp (`2026-10-21 21:30 [autosave]`): the user's
 * stated reason for this whole port is that `git log` should say WHAT changed.
 *
 * ## The trailer
 *
 * `autosave: dsh-continue-guard · <iso>` sits on its own line at the end. The
 * marker is deliberately NOT in the subject:
 *
 *   - a `[autosave]` prefix would eat the 72 characters the model needs;
 *   - squash is gone, so nothing needs to recognise our own commits to decide
 *     whether to amend them;
 *   - it still lets a human (and the panel's history) tell machine commits apart
 *     from their own with `git log --format=%B`.
 */

import { summarizeByArea } from './measure.js';

/** Longest subject we accept, matching git's own convention. */
export const MESSAGE_MAX = 72;
/** Marks a commit as machine-written, in the body rather than the subject. */
export const MARKER = 'autosave:';
/** The tool name that appears in the trailer and the committer line. */
export const TOOL = 'dsh-continue-guard';

/**
 * The only subject forms this plugin writes.
 *
 * A snapshot is a Conventional Commit: `<type>(<scope>): <summary>`, then a body
 * of one bullet per changed area. The model may pick a type from this list; it may
 * not invent one, and a subject that arrives without a type is repaired into
 * `feat` rather than committed raw. `git log --oneline` over a year of snapshots
 * is then one consistent shape instead of a pile of prose.
 */
export const COMMIT_TYPES = Object.freeze([
  'feat', 'fix', 'refactor', 'perf', 'test', 'docs', 'build', 'ci', 'chore', 'style',
]);

/** Type used whenever the model does not supply a recognised one. */
export const DEFAULT_TYPE = 'feat';

/** `type(scope)!: ` — the prefix this issue enforces. */
const TYPE_PREFIX = /^([A-Za-z]+)(\([^)]*\))?(!)?:\s*/;

/**
 * A subject that is only a date is exactly what this port exists to stop.
 * Rejected whether it comes from the template or from the model.
 */
const DATE_SUBJECT = /^\s*\d{4}[-/年.]\d{1,2}[-/月.]\d{1,2}/;

/** Strip the decorations a model likes to add around a bare answer. */
function unwrap(text) {
  let value = String(text ?? '').trim();
  if (value === '') return '';
  value = value.replace(/^```[a-z]*\s*/i, '').replace(/```\s*$/, '');
  value = value.replace(/^["'「『]/, '').replace(/["'」』]$/, '');
  return value.trim();
}

/**
 * Coerce a subject into `<type>(<scope>): <summary>`.
 *
 * Repairs rather than rejects, because a model that answers "更新舰炮中枢" is
 * giving a correct summary with the wrong wrapper — dropping it would fall back to
 * a template that says less. Only two things are refused outright: a date-only
 * subject (the format this plugin was written to replace) and an empty one.
 *
 * @param {string} text raw subject
 * @param {{scope?: string, defaultType?: string}} [options] `scope` is supplied
 *   only when the text carries none, so `feat: x` becomes `feat(First): x`.
 */
export function normalizeSubject(text, options = {}) {
  const value = unwrap(text).split(/\r?\n/, 1)[0].replace(/\s+/g, ' ').trim();
  if (value === '') return '';
  if (DATE_SUBJECT.test(value)) return '';
  if (value.startsWith(MARKER)) return '';

  const matched = TYPE_PREFIX.exec(value);
  let type = String(options.defaultType ?? DEFAULT_TYPE).toLowerCase();
  let scope = options.scope ? `(${options.scope})` : '';
  let breaking = '';
  let rest = value;

  if (matched !== null) {
    const declared = matched[1].toLowerCase();
    // An unknown type is a fumbled word, not a new convention: keep the summary,
    // adopt the default type.
    type = COMMIT_TYPES.includes(declared) ? declared : type;
    if (matched[2]) scope = matched[2];
    breaking = matched[3] ?? '';
    rest = value.slice(matched[0].length).trim();
  }

  if (rest === '') return '';
  const head = `${type}${scope}${breaking}: ${rest}`;
  return head.length > MESSAGE_MAX ? `${head.slice(0, MESSAGE_MAX - 1)}…` : head;
}

/** `提交者: Name <mail> · tool` — one line, omitted when nothing is known. */
export function committerLine(committer) {
  const name = String(committer?.name ?? '').trim();
  const email = String(committer?.email ?? '').trim();
  const tool = String(committer?.tool ?? TOOL).trim() || TOOL;
  const who = name !== '' && email !== '' ? `${name} <${email}>` : (name || email);
  if (who === '') return '';
  return `提交者: ${who} · ${tool}`;
}

/**
 * The always-available draft, built from the measurement.
 *
 * The subject names what moved (the biggest area), not what the plugin did: a log
 * full of `chore(First): 自动快照 5 个文件` says nothing about the repository, which
 * is the exact complaint that started this port.
 *
 * @param {{repoName:string, measurement:object, now?:number, committer?:object}} input
 * @returns {string} a complete multi-line message (subject, body, trailer, committer)
 */
export function draftMessage(input) {
  const measurement = input?.measurement ?? {};
  const name = String(input?.repoName ?? '').trim() || 'repo';
  const files = Array.isArray(measurement.files) ? measurement.files : [];
  const added = Number(measurement.added) || 0;
  const deleted = Number(measurement.deleted) || 0;
  const count = Number(measurement.changedFiles) || files.length;

  const areas = summarizeByArea(files);
  const top = areas[0];
  const summary = top
    ? (areas.length > 1
      ? `更新 ${top.area} 等 ${areas.length} 个目录（+${added}/-${deleted}）`
      : `更新 ${top.area} 中的 ${top.files} 个文件（+${added}/-${deleted}）`)
    : `更新 ${count} 个文件（+${added}/-${deleted}）`;

  const subject = normalizeSubject(summary, { scope: name }) || `${DEFAULT_TYPE}(${name}): 更新 ${count} 个文件`;
  return composeMessage({
    subject,
    bullets: areas.slice(0, 4).map(
      (area) => `- ${area.area}: ${area.files} 个文件 +${area.added}/-${area.deleted}`,
    ),
    now: input?.now,
    committer: input?.committer,
  });
}

/**
 * Assemble the final message: subject, bullets, trailer, committer.
 *
 * Bullets are capped so a 400-file change does not produce a 400-line message;
 * the full breakdown lives in the panel's history instead. The committer line
 * goes last: `git log --format=%B` then answers "who wrote this" without opening
 * the commit object.
 */
export function composeMessage({ subject, bullets = [], now = Date.now(), committer = null }) {
  const head = normalizeSubject(subject) || `${DEFAULT_TYPE}: 更新`;
  const body = (Array.isArray(bullets) ? bullets : [])
    .map((line) => String(line ?? '').trim())
    .filter((line) => line !== '')
    .slice(0, 5);
  const trailer = `${MARKER} ${TOOL} · ${new Date(now).toISOString()}`;
  const who = committerLine(committer);
  const lines = [head];
  if (body.length > 0) lines.push('', ...body);
  lines.push('', trailer);
  if (who !== '') lines.push(who);
  return lines.join('\n').trimEnd();
}

/**
 * Take the model's rewrite if it is usable, otherwise keep the draft.
 *
 * The draft's body and trailer are preserved verbatim in both cases: the model
 * only ever contributes a subject and (optionally) bullets.
 *
 * @param {string} draft full draft message
 * @param {{subject?:string, bullets?:string[]}|null} refined model output
 * @param {{now?:number, committer?:object}} [options]
 * @returns {string} the message to commit with
 */
export function applyRefinement(draft, refined, options = {}) {
  const now = Number(options?.now) || Date.now();
  const committer = options?.committer ?? null;
  if (refined === null || refined === undefined) return draft;
  // No scope here: the model's own scope wins, and when it omits one the repair
  // adds no scope rather than guessing the repository name into every subject.
  const subject = normalizeSubject(refined.subject);
  if (subject === '') return draft; // unusable rewrite: the draft still stands
  const bullets = (Array.isArray(refined.bullets) ? refined.bullets : [])
    .map((line) => String(line ?? '').trim())
    .filter((line) => line !== '')
    .map((line) => (line.startsWith('- ') ? line : `- ${line}`));
  const draftBullets = draft.split('\n').filter((line) => line.startsWith('- '));
  return composeMessage({
    subject,
    bullets: bullets.length > 0 ? bullets : draftBullets,
    now,
    committer,
  });
}

/**
 * Does this commit message carry our trailer? Used by the panel to label history,
 * not by any decision — squash is gone, so nothing depends on recognising it.
 */
export function isOurCommit(message) {
  return new RegExp(`^${MARKER}`, 'm').test(String(message ?? ''));
}

/**
 * Parse a model reply into `{subject, bullets}`.
 *
 * Accepts either the JSON shape we ask for or plain text where the first line is
 * the subject and the rest are bullets. Being lenient here is safe precisely
 * because {@link normalizeSubject} is strict afterwards.
 */
export function parseModelReply(text) {
  const raw = unwrap(text);
  if (raw === '') return null;
  const braceStart = raw.indexOf('{');
  const braceEnd = raw.lastIndexOf('}');
  if (braceStart !== -1 && braceEnd > braceStart) {
    try {
      const parsed = JSON.parse(raw.slice(braceStart, braceEnd + 1));
      if (parsed && typeof parsed === 'object') {
        return {
          subject: typeof parsed.subject === 'string' ? parsed.subject : '',
          bullets: Array.isArray(parsed.bullets)
            ? parsed.bullets.filter((line) => typeof line === 'string')
            : [],
        };
      }
    } catch {
      /* fall through to the line-based shape */
    }
  }
  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
  if (lines.length === 0) return null;
  return {
    subject: lines[0],
    bullets: lines.slice(1).filter((line) => line.startsWith('-')),
  };
}
