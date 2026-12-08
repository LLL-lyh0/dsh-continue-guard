/**
 * The user's workspaces, read from DSH's own store.
 *
 * ## Why this exists
 *
 * The sidebar's workspace row (the `⋯` menu with 重命名 / 在文件夹显示 / 删除工作区)
 * has NO plugin extension point. Verified against the shipped client:
 *
 *   - the only registrable positions under `sidebar.workspaces` are
 *     `session.menu.item`, `session.row.action` and `directoryFlow` —
 *     all of them belong to SESSION rows, not workspace rows;
 *   - the workspace row's menu is built from fixed verbs gated by the
 *     `useWorkspaceAccess` hook (create / rename / delete / reorder), so a
 *     contribution cannot be appended to it at all.
 *
 * The plugin therefore offers the one-click add/remove on its own settings page and
 * reads the SAME file the sidebar renders, so the list can never disagree with what
 * the user sees on the left.
 *
 * `storages/workspace.json` keeps `tables.workspaces[<uuid>] = { path, title,
 * sessionIds }`. The path is the only field this feature needs, and the title is
 * what the sidebar shows.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dshHome } from './store.js';

/** Absolute path of the workspace store. */
export function workspaceStoreFile(env = process.env) {
  const home = dshHome(env);
  return home === '' ? '' : join(home, 'storages', 'workspace.json');
}

/**
 * Canonical comparison key for a directory.
 *
 * Unifies the separator direction as well as case: the same workspace can be
 * written `E:\A\B`, `E:/A/B` or with a trailing slash depending on which code path
 * produced it, and two entries for one directory would show up twice in the panel.
 */
export function workspaceKey(path) {
  return String(path ?? '').trim().replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
}

/**
 * Which workspace a session belongs to.
 *
 * This is what the handoff needs: `uiWorkspace.startSession(workspaceId, …)` on the
 * client creates a blank in a specific workspace, so the button has to know the id
 * — and the id is the key of this store, not something the session carries.
 *
 * `sessionIds` is read here rather than shipped with the panel list: seventeen
 * workspaces with up to thirty ids each is a payload the panel never renders.
 *
 * @returns {{id:string, path:string, title:string}|null}
 */
export function findWorkspaceForSession(env, sessionId) {
  const want = String(sessionId ?? '').trim();
  if (want === '') return null;
  const file = workspaceStoreFile(env);
  if (file === '') return null;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  const tables = parsed?.tables?.workspaces;
  if (tables === null || typeof tables !== 'object') return null;
  for (const [id, row] of Object.entries(tables)) {
    const ids = Array.isArray(row?.sessionIds) ? row.sessionIds : [];
    if (!ids.includes(want)) continue;
    const path = typeof row?.path === 'string' ? row.path.trim() : '';
    if (path === '') continue;
    return {
      id,
      path,
      title: typeof row?.title === 'string' && row.title.trim() !== ''
        ? row.title.trim()
        : path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path,
    };
  }
  return null;
}

/**
 * Every workspace the sidebar lists, newest-agnostic but path-deduplicated.
 *
 * Never throws: a missing or half-written store yields an empty list, and the panel
 * then simply offers the manual path box. Refusing to render would be worse than
 * showing nothing.
 *
 * @returns {Array<{id:string, path:string, title:string, sessions:number}>}
 */
export function listWorkspaces(env = process.env) {
  return readWorkspaces(env).workspaces;
}

/**
 * The list plus WHERE it came from.
 *
 * The panel needs the provenance, not just the rows: an empty list has two very
 * different causes — "you have no workspaces" and "I looked in the wrong file" —
 * and showing the same sentence for both is how a bug hides. Measured on this
 * machine: the route is correct in-process but the panel showed nothing, so the
 * panel now says which path it read.
 *
 * @returns {{workspaces: Array<object>, home: string, file: string, exists: boolean, error: string|null}}
 */
export function readWorkspaces(env = process.env) {
  const home = dshHome(env);
  const file = workspaceStoreFile(env);
  const empty = { workspaces: [], home, file, exists: false, error: null };
  if (file === '') return { ...empty, error: 'no-dsh-home' };

  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    // ENOENT is "no workspaces yet", not a failure; anything else is.
    const missing = error?.code === 'ENOENT';
    return { ...empty, error: missing ? null : String(error?.message ?? error) };
  }
  const tables = parsed?.tables?.workspaces;
  if (tables === null || typeof tables !== 'object') {
    return { ...empty, exists: true, error: 'no-tables' };
  }

  const seen = new Set();
  const out = [];
  for (const [id, row] of Object.entries(tables)) {
    const path = typeof row?.path === 'string' ? row.path.trim() : '';
    if (path === '') continue;
    const key = workspaceKey(path);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id,
      path,
      title: typeof row?.title === 'string' && row.title.trim() !== ''
        ? row.title.trim()
        : path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path,
      sessions: Array.isArray(row?.sessionIds) ? row.sessionIds.length : 0,
    });
  }
  // Stable order for the panel: the ones with more sessions first, then by title.
  const workspaces = out.sort(
    (left, right) => (right.sessions - left.sessions) || left.title.localeCompare(right.title),
  );
  return { workspaces, home, file, exists: true, error: null };
}
