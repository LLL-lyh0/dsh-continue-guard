/**
 * Reaching the harness's own `@deepseek-ai/*` packages from a plugin that is
 * installed as a `link:` directory.
 *
 * ## Why a bare import is not enough
 *
 * A workspace bundle is installed into the profile as `link:`, so Node resolves
 * this file from its REAL path in the workspace — and the workspace has no
 * `node_modules/@deepseek-ai/*`. A module-scope `import ... from '@deepseek-ai/x'`
 * therefore throws `ERR_MODULE_NOT_FOUND` while the profile is being composed, and
 * the whole plugin fails to mount (measured, not assumed).
 *
 * The anchor that does work is `createRequire(process.execPath)`: it resolves
 * from the running harness binary, which is the one place those packages are
 * guaranteed to exist — including inside `app.asar`, which Electron's fs can read.
 *
 * ## Why there is always a local fallback
 *
 * A profile can be composed by a harness build that does not expose the package
 * we wanted (a headless host, a test double, a future rename). Returning `null`
 * lets every caller degrade instead of taking the plugin down with it.
 */

import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

/** Cache for the lazily reached harness modules; `null` means "tried and failed". */
const harnessModules = new Map();

/**
 * Load one `@deepseek-ai/*` module from the harness, not from this file.
 *
 * @param specifier - bare package name.
 * @returns the module namespace, or `null` when it cannot be reached. Never throws.
 */
export async function loadHarnessModule(specifier) {
  if (harnessModules.has(specifier)) return harnessModules.get(specifier);
  const bases = [];
  if (process.argv[1]) bases.push(process.argv[1]);
  bases.push(process.execPath);
  let found = null;
  // A bare import first: it costs nothing and covers a normal (non-asar) install
  // where the profile or the workspace CAN see the package.
  try {
    found = await import(specifier);
  } catch {
    /* fall through to the anchored attempts */
  }
  if (found === null) {
    for (const base of bases) {
      try {
        const resolved = createRequire(base).resolve(specifier);
        found = await import(pathToFileURL(resolved).href);
        break;
      } catch {
        /* try the next anchor */
      }
    }
  }
  harnessModules.set(specifier, found);
  return found;
}

/** Drop the cache. Only tests need this. */
export function resetHarnessModules() {
  harnessModules.clear();
}
