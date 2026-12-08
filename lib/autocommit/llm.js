/**
 * The model catalogue and the one model call this feature makes.
 *
 * ## The catalogue must be the composer's catalogue
 *
 * The panel's model picker is not allowed to have its own opinion about which
 * models exist. `ctx.get('sessionController').modelCatalog()` is the same list the
 * chat input box offers, so "pick the model here" and "pick it there" cannot
 * disagree.
 *
 * When that service is absent (headless host, a test double) the fallback walks
 * `llm.listProviders()` and asks EVERY provider for ALL of its models. The
 * archived-digest plugin learned this the expensive way: its old fallback took
 * only the first model of each provider, capped at four providers, and on this
 * machine the four turned out to be "two out of balance, one rate-limited, one
 * 400" while the usable model sat second in the fifth provider's list.
 *
 * ## Reasoning deltas are not the answer
 *
 * The stream is read by the chunk's OWN declared type — only `text-delta`
 * accumulates. The shipped assembler keys partials by stream index alone, so a
 * reasoning delta sharing an index with an already-open text partial gets
 * appended to the answer. Classifying here keeps the thinking out of the subject
 * line even when the assembler's view says otherwise.
 */

import { loadHarnessModule } from '../harness.js';

/** How many catalogue models to try before giving up. */
const ROUTE_LIMIT = 6;
const MAX_TOKENS = 400;
const CALL_TIMEOUT_MS = 60_000;

export const SYSTEM_PROMPT = [
  '你是 git 提交信息生成器。输入是一次改动的统计与文件清单。',
  '只输出 JSON：{"subject": string, "bullets": string[]}。不要解释，不要 Markdown 代码块。',
  'subject 必须是 Conventional Commits 形式：`<type>(<scope>): <摘要>`。',
  'type 只能取 feat / fix / refactor / perf / test / docs / build / ci / chore / style 之一；看不出语义时用 feat。',
  'scope 用仓库名。摘要写清「做了什么」而不是「改了几个文件」，整行不超过 72 字。',
  '禁止用日期或时间开头（时间已记录在提交末尾）。',
  'bullets 最多 3 条，每条一句具体改动，各自对应一处改动。不要编造清单里没有的内容。',
  '用改动描述本身的语言作答（中文改动就用中文）。',
].join('\n');

/**
 * The catalogue the chat composer lists.
 *
 * @returns {Promise<{available:boolean, default:object|null, groups:Array<{id:string,name:string,models:Array<{id:string,name:string}>}>, failures:Array<{id:string,name?:string,message:string}>}>}
 */
export async function modelCatalog(ctx) {
  const groups = [];
  const failures = [];
  let fallback = null;
  let available = false;

  const push = (id, name, models) => {
    const rows = (models ?? [])
      .filter((model) => model && model.id !== undefined && model.id !== null && String(model.id) !== '')
      .map((model) => ({ id: String(model.id), name: String(model.name ?? model.id) }));
    if (rows.length === 0) return;
    groups.push({ id: String(id), name: String(name ?? id), models: rows });
  };

  try {
    const service = typeof ctx?.get === 'function' ? ctx.get('sessionController') : null;
    if (service && typeof service.modelCatalog === 'function') {
      const catalog = await service.modelCatalog();
      available = true;
      fallback = catalog?.default ?? null;
      for (const group of catalog?.groups ?? []) {
        if (!group || group.id === undefined) continue;
        push(group.id, group.name, group.models);
      }
      for (const row of catalog?.failures ?? []) {
        failures.push({
          id: String(row?.id ?? ''),
          name: row?.name === undefined ? undefined : String(row.name),
          message: String(row?.message ?? ''),
        });
      }
    }
  } catch (error) {
    failures.push({ id: 'sessionController', message: String(error?.message ?? error) });
  }

  if (groups.length > 0) return { available, default: fallback, groups, failures };

  // Fallback: every provider, every model it advertises.
  const llm = typeof ctx?.get === 'function' ? ctx.get('llm') : null;
  if (!llm || typeof llm.listProviders !== 'function') {
    return { available: false, default: null, groups, failures };
  }
  let providers = [];
  try {
    providers = llm.listProviders() ?? [];
  } catch (error) {
    failures.push({ id: 'llm', message: String(error?.message ?? error) });
    return { available: false, default: null, groups, failures };
  }
  for (const provider of providers) {
    if (!provider || typeof provider.id !== 'string' || provider.id === '') continue;
    let models = [];
    try {
      models = (await llm.listModels?.(provider.id)) ?? [];
      if (!Array.isArray(models)) models = [];
    } catch (error) {
      failures.push({ id: provider.id, name: provider.name, message: String(error?.message ?? error) });
      models = [];
    }
    push(provider.id, provider.name, models);
  }
  return { available: groups.length > 0, default: null, groups, failures };
}

/**
 * Ordered routes to try, the pinned one first.
 *
 * Deduplicated by `provider|model`, not by provider: taking only a provider's
 * first model is the bug described in the module comment.
 */
export function routeCandidates(catalog, selection = {}, limit = ROUTE_LIMIT) {
  const out = [];
  const seen = new Set();
  const push = (provider, model) => {
    if (!provider || !model || out.length >= limit) return;
    const key = `${provider}|${model}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ provider, model });
  };

  const wantProvider = String(selection?.provider ?? '').trim();
  const wantModel = String(selection?.model ?? '').trim();
  const groups = Array.isArray(catalog?.groups) ? catalog.groups : [];

  if (wantProvider !== '') {
    const group = groups.find((row) => row.id === wantProvider);
    const model = wantModel !== '' ? wantModel : (group?.models?.[0]?.id ?? '');
    if (model !== '') push(wantProvider, model);
  }
  for (const group of groups) {
    for (const model of group.models ?? []) push(group.id, model.id);
  }
  return out;
}

/**
 * One streamed call. Returns the answer text or a classified failure.
 *
 * @returns {Promise<{ok:true, text:string} | {ok:false, code:string, message:string}>}
 */
async function callOnce(llm, route, request) {
  const mod = await loadHarnessModule('@deepseek-ai/dsh-llm');
  const factory = mod?.createUserMessage ?? mod?.default?.createUserMessage;
  const content = [{ type: 'text', text: request.user }];
  const message = typeof factory === 'function'
    ? factory({ content, source: { kind: 'plugin', plugin: 'dsh-continue-guard' } })
    : { role: 'user', content };

  const options = {
    provider: route.provider,
    model: route.model,
    system: request.system,
    messages: [message],
    maxTokens: request.maxTokens ?? MAX_TOKENS,
    purpose: 'autocommit-message',
    signal: AbortSignal.timeout(request.timeoutMs ?? CALL_TIMEOUT_MS),
  };

  let text = '';
  let finish = null;
  try {
    for await (const chunk of llm.stream(options)) {
      if (chunk === null || typeof chunk !== 'object') continue;
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text;
      else if (chunk.type === 'finish') finish = chunk.reason ?? null;
    }
  } catch (error) {
    return { ok: false, code: 'error.llm.stream', message: String(error?.message ?? error) };
  }

  const kind = finish?.kind;
  if (kind === 'error' || kind === 'aborted') {
    return {
      ok: false,
      code: String(finish?.failure?.code ?? finish?.failure?.kind ?? kind),
      message: String(finish?.failure?.message ?? finish?.failure?.detail ?? '模型调用失败'),
    };
  }
  if (kind === 'max-tokens') {
    return { ok: false, code: 'MAX_TOKENS', message: '提交信息被 maxTokens 截断' };
  }
  const answer = text.trim();
  if (answer === '') return { ok: false, code: 'EMPTY_OUTPUT', message: '模型没有返回正文（可能全部花在思考上）' };
  return { ok: true, text: answer };
}

/**
 * Ask the model to name one snapshot.
 *
 * Walks the candidate routes until one answers. Any failure returns `null`, and
 * the caller keeps the template draft — losing the snapshot because a model was
 * unavailable would be the worst possible trade.
 *
 * @param {object} input
 * @param {object} input.ctx        plugin context (for `get`)
 * @param {{provider:string, model:string}} input.selection pinned route, may be empty
 * @param {object} input.measurement `measureChanges()` result
 * @param {string} input.draft      the template message, offered as a starting point
 * @returns {Promise<{subject:string, bullets:string[]}|null>}
 */
export async function summarizeCommit({ ctx, selection, measurement, draft }) {
  const llm = typeof ctx?.get === 'function' ? ctx.get('llm') : null;
  if (!llm || typeof llm.stream !== 'function') return null;

  const catalog = await modelCatalog(ctx);
  const routes = routeCandidates(catalog, selection);
  if (routes.length === 0) return null;

  const files = (measurement?.files ?? []).slice(0, 60)
    .map((file) => `${file.path} +${file.added}/-${file.deleted}${file.binary ? '（二进制）' : ''}`)
    .join('\n');
  const user = [
    `本次改动：+${measurement?.added ?? 0}/-${measurement?.deleted ?? 0} 行，${measurement?.changedFiles ?? 0} 个文件`,
    '',
    '模板草稿（已经正确，你可以改进 subject）：',
    draft,
    '',
    '文件清单：',
    files,
  ].join('\n');

  for (const route of routes) {
    const result = await callOnce(llm, route, { system: SYSTEM_PROMPT, user });
    if (result.ok !== true) continue; // try the next route
    const parsed = parseReply(result.text);
    if (parsed !== null) return parsed;
  }
  return null;
}

/**
 * Parse the model's JSON answer, tolerating a code fence or surrounding prose.
 * `subject` is validated later by `normalizeSubject`, which is where the strict
 * rules (no date, one line, length cap) live.
 */
export function parseReply(text) {
  const raw = String(text ?? '').trim();
  if (raw === '') return null;
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1));
    if (parsed === null || typeof parsed !== 'object') return null;
    const subject = typeof parsed.subject === 'string' ? parsed.subject : '';
    if (subject.trim() === '') return null;
    const bullets = Array.isArray(parsed.bullets)
      ? parsed.bullets.filter((line) => typeof line === 'string' && line.trim() !== '').slice(0, 3)
      : [];
    return { subject, bullets };
  } catch {
    return null;
  }
}
