/**
 * Reverse-mutation gate for the standing network monitor.
 *
 * A new feature's tests prove nothing until you show they FAIL when the feature
 * is taken away. Each mutation below puts ONE specific defect back into the real
 * source, names the gate that is supposed to notice, and requires that gate to
 * go red WITH that check's name in the failure list. A mutation that survives is
 * either an untested behaviour or a gate that is merely decorative.
 *
 * The runner deliberately runs ONE named gate per mutation. An earlier runner
 * pointed every mutation at a single suite and reported five "MISSED" results
 * that were really just the wrong gate being asked.
 *
 * Run: node scripts/mutate-monitor.mjs   (or: npm run test:mutation)
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Repo-relative so this runs from anywhere: `fileURLToPath` also decodes the
// Windows drive-letter path that `URL.pathname` would leave as `/D:/...`.
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const INDEX = join(ROOT, 'index.js');
const MOUNT_GATE = join(ROOT, 'scripts', 'verify-mount.mjs');

const sha = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

const MUTATIONS = [
  {
    name: 'the plugin never asks at mount, only on its 10 s tick',
    file: INDEX,
    from: "      void created.checkNetwork('mount');",
    to: '      // mutation: no mount check',
    gate: 'verify-mount.mjs',
    catches: 'the monitor starts asking at mount',
  },
  {
    name: 'the heartbeat ignores the configured cadence',
    file: INDEX,
    from: '      }, resolved.netCheckIntervalMs);',
    to: '      }, 60 * 60 * 1000);',
    gate: 'verify-mount.mjs',
    catches: 'the heartbeat runs at the configured cadence',
  },
  {
    name: 'a second caller starts its own probe instead of joining the first',
    file: INDEX,
    from: '    if (this.netChecking !== null) return this.netChecking;',
    to: '    if (false) return this.netChecking;',
    gate: 'verify-host.mjs',
    catches: 'overlapping heartbeats share one check',
  },
  {
    name: 'the targets are probed one after another',
    file: INDEX,
    // A syntactically VALID serialisation: every fetch is gated behind the
    // previous one settling plus a delay, so the targets are no longer in flight
    // together. An earlier attempt spliced an `await` into the executor (which is
    // not an async function) and an unbalanced `for` loop; both made the module
    // fail to PARSE, so the gate went red for the wrong reason — a false CAUGHT
    // that would have hidden a genuine hole.
    from: '  const doFetch = options.fetchImpl ?? fetch;',
    to: [
      '  const rawFetch = options.fetchImpl ?? fetch;',
      '  let __chain = Promise.resolve();',
      '  const doFetch = (url, init) => {',
      '    const slot = __chain.then(() => rawFetch(url, init));',
      '    __chain = slot.then(() => new Promise((r) => setTimeout(r, 200)), () => new Promise((r) => setTimeout(r, 200)));',
      '    return slot;',
      '  };',
    ].join('\n'),
    gate: 'verify-host.mjs',
    catches: 'the fast check starts every target in parallel',
  },
  {
    name: 'a failed check no longer marks the link down',
    file: INDEX,
    from: '      this.networkDown = true;',
    to: '      // mutation: a failed check no longer marks the link down',
    gate: 'verify-host.mjs',
    catches: 'the monitor holds resumes when the link goes down',
  },
  {
    name: 'the false→true edge no longer wakes the waiting sessions',
    file: INDEX,
    from: '      if (wasReachable !== true) this.wakeWaitingSessions(`net:${trigger}`);',
    to: '      if (false) this.wakeWaitingSessions(`net:${trigger}`);',
    gate: 'verify-host.mjs',
    catches: 'the monitor resumes a waiting session when the link comes back',
  },
  {
    name: 'a transport-shaped interruption trusts a stale success',
    file: INDEX,
    from: "    if (reason === 'network.down' || reason === 'network.stream') this.lastProbe = null;",
    to: '    // mutation: keep the stale probe result',
    gate: 'verify-host.mjs',
    catches: 'a transport failure outranks a check',
  },
  {
    name: 'a completed turn is no longer treated as proof the link works',
    file: INDEX,
    from: "      if (endKind?.kind === 'completed') core.noteReachabilityWitness('turn/end');",
    to: '      if (false) core.noteReachabilityWitness(\'turn/end\');',
    gate: 'verify-mount.mjs',
    catches: 'a completed turn overrides a blocked probe',
  },
  {
    name: 'an empty probe list is read as "the internet is down"',
    file: INDEX,
    from: '  if (urls.length === 0) return { ok: true, url: null, status: 0, attempts: 0, ms: 0, skipped: true };',
    to: '  if (urls.length === 0) return { ok: false, url: null, status: 0, attempts: 0, ms: 0, skipped: true };',
    gate: 'verify-host.mjs',
    catches: 'an unconfigured probe cannot wedge',
  },
  {
    // The 5xx reading is the reported bug's root cause: a local proxy answers 502
    // while the real link is dead, and "something answered" is not "the wire works".
    name: 'a 5xx answer is treated as proof the wire works again',
    file: INDEX,
    from: "          if (typeof status === 'number' && status >= 200 && status < 500) {",
    to: "          if (typeof status === 'number') {",
    gate: 'verify-host.mjs',
    catches: 'the fast check refuses a 5xx',
  },
  {
    // Exactly the old implementation: stamp the hint as a success and wake, with
    // no probe in between. A reconnect event then authorises a send into a dead
    // wire and burns a budget slot.
    name: 'a browser online hint is trusted as evidence again',
    file: INDEX,
    from: [
      '    void this.checkNetwork(`recovered:${source}`).then((net) => {',
      '      if (this.disposed || !this.config.autoResume) return;',
      '      if (net?.reachable !== true) return;',
      '      this.wakeWaitingSessions(`recovered:${source}`);',
      '    });',
    ].join('\n'),
    to: [
      '    this.lastProbe = { at: this.now(), ok: true, via: source, hint: true };',
      '    this.wakeWaitingSessions(`recovered:${source}`);',
    ].join('\n'),
    gate: 'verify-host.mjs',
    catches: 'a browser online hint while the probe still fails',
  },
  {
    name: 'a proven recovery no longer hands the spent budget back',
    file: INDEX,
    from: '      if (state.stopped) state.attempts = 0;',
    to: '      // mutation: the spent budget is never handed back',
    gate: 'verify-host.mjs',
    catches: 'a proven recovery refills the auto-resume budget',
  },
  {
    // The reported bug's first half: an attempt that died on arrival is spent like
    // one that was fairly refused, so a dead link eats the whole budget in seconds.
    name: 'a resume that died on arrival spends its attempt anyway',
    file: INDEX,
    from: '    if (quickFail && networkCaused) {',
    to: '    if (false) {',
    gate: 'verify-host.mjs',
    catches: 'a resume that dies on arrival hands the attempt back',
  },
  {
    name: 'a resume that died on arrival is retried with no backoff at all',
    file: INDEX,
    from: '      state.retryNotBefore = this.now() + hold;',
    to: '      state.retryNotBefore = 0;',
    gate: 'verify-host.mjs',
    catches: 'a resume that dies on arrival hands the attempt back',
  },
  {
    // Without this stamp nothing can tell "it died immediately" from "it ran for a
    // minute and failed", and the refund above can never fire.
    name: 'the delivery time is not recorded, so a quick death looks like anything',
    file: INDEX,
    from: '    state.lastDeliveryAt = this.now();',
    to: '    state.lastDeliveryAt = 0;',
    gate: 'verify-host.mjs',
    catches: 'a resume that dies on arrival hands the attempt back',
  },
  {
    // The old behaviour: one lucky probe is reused as fresh evidence forever.
    name: 'an attempt reuses the measurement that already failed',
    file: INDEX,
    from: '    if (state.attemptProof !== null && state.attemptProof === this.net.proof) return;',
    to: '    if (false) return;',
    gate: 'verify-host.mjs',
    catches: 'an attempt cannot reuse the measurement',
  },
  {
    // Exactly the old filter: only `network.*` episodes get their budget back, so
    // the reported case (an outage logged as "Provider finish_reason: error")
    // reconnects with three spent attempts and nothing to show for it.
    name: 'a recovery refunds only the sessions classified as network',
    file: INDEX,
    from: '      if (state.stopped) state.attempts = 0;',
    to: "      if (state.stopped && typeof state.reason === 'string' && state.reason.startsWith('network.')) state.attempts = 0;",
    gate: 'verify-host.mjs',
    catches: 'a proven recovery refunds a session filed as a plain error',
  },
  {
    name: 'a recovery leaves the backoff hold in place',
    file: INDEX,
    from: [
      '      if (state.stopped) state.attempts = 0;',
      '      // A recovery is first-hand proof the wire works, so any hold built on the',
      '      // previous dead link is obsolete too.',
      '      state.failStreak = 0;',
      '      state.retryNotBefore = 0;',
    ].join('\n'),
    to: '      if (state.stopped) state.attempts = 0;',
    gate: 'verify-host.mjs',
    catches: 'a resume that dies on arrival hands the attempt back',
  },
  {
    // The consumer: the listener no longer asks the monitor whether the link was
    // measured dead, so a WiFi drop logged as a provider error stays an `error`
    // and needs the opt-in the user never set.
    name: 'an ambiguous error ignores the monitor and keeps its own wording',
    file: INDEX,
    from: '      || (ambiguous && (core.browserWasOffline() === true || core.linkWasDownWithin()));',
    to: '      || (ambiguous && core.browserWasOffline() === true);',
    gate: 'verify-mount.mjs',
    catches: 'an error the monitor measured as a dead link',
  },
  {
    // The producer: nothing stamps WHEN the link was last measured down, so there is
    // no evidence to correlate the failure with even if the consumer asks.
    name: 'the dead-link watermark is never stamped',
    file: INDEX,
    from: '      this.net.downAt = this.now();',
    to: '      this.net.downAt = 0;',
    gate: 'verify-mount.mjs',
    catches: 'an error the monitor measured as a dead link',
  },
  {
    // The production defect of 11-21: a turn that had run for hundreds of frames
    // kept its `turn/start` outside the 64-frame window, so the boot scan read a
    // tail with no boundary at all and reported "nothing to resume" — for exactly
    // the sessions that had lost the most work.
    name: 'the tail search stops at sixty-four frames again',
    file: INDEX,
    from: '    if (boundary && (lines >= minLines || frames >= maxFrames)) break;',
    to: '    if (frames >= maxFrames) break;',
    gate: 'verify-host.mjs',
    catches: 'a turn longer than the frame window still shows its boundary',
  },
  {
    // The boundary must be a real event, not a word in a payload.
    name: 'any mention of the boundary counts as one',
    file: INDEX,
    from: '    if (boundary === false) boundary = isTurnBoundaryLine(chunk);',
    to: "    if (boundary === false) boundary = decoded.includes('turn/end');",
    gate: 'verify-host.mjs',
    catches: 'a payload that merely mentions the boundary is not a boundary',
  },
  {
    name: 'a corrupt frame makes the search give up instead of looking further back',
    file: INDEX,
    from: '      misses += 1;\n      if (misses > 64) break;\n      continue;',
    to: '      break;',
    gate: 'verify-host.mjs',
    catches: 'a corrupt frame does not hide the boundary',
  },
  {
    // `resumed` counted every verdict, so episodes the policy refuses (an `error`
    // with the default `autoResumeOnError: false`) burned the whole cap and the
    // scan stopped before reaching a session that would really have resumed.
    name: 'the startup cap is spent on episodes the policy refuses',
    file: INDEX,
    from: '    if (counted) summary.resumed += 1;',
    to: '    summary.resumed += 1;',
    gate: 'verify-host.mjs',
    catches: 'only an episode the policy would resume takes a startup slot',
  },
  {
    name: 'a refused episode reopens its session anyway',
    file: INDEX,
    from: "    if (counted !== true) {\n      item.error = 'policy';\n      continue;\n    }",
    to: '    // mutation: reopen regardless of policy',
    gate: 'verify-host.mjs',
    catches: 'only an episode the policy would resume takes a startup slot',
  },
];

function runGate(name) {
  try {
    const out = execFileSync(process.execPath, [`${ROOT}/scripts/${name}`], {
      encoding: 'utf8',
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { text: out, red: false };
  } catch (error) {
    return { text: `${error.stdout ?? ''}\n${error.stderr ?? ''}`, red: true };
  }
}

// Held in memory, not shelled out to `.bak` copies beside the source: a backup
// file dropped into the package would ship with it, and restore-from-memory is
// what the byte-identical check at the end actually validates.
const originals = new Map();
const baseline = {};
for (const path of [INDEX, MOUNT_GATE]) {
  originals.set(path, readFileSync(path));
  baseline[path] = sha(path);
}

let missed = 0;
for (const mutation of MUTATIONS) {
  const source = originals.get(mutation.file).toString('utf8');
  if (!source.includes(mutation.from)) {
    console.log(`  ?? ANCHOR NOT FOUND  ${mutation.name}`);
    missed += 1;
    continue;
  }
  writeFileSync(mutation.file, source.replace(mutation.from, mutation.to), 'utf8');

  const result = runGate(mutation.gate);
  const caught = result.red && (mutation.catches === null || result.text.includes(mutation.catches));
  console.log(`  ${caught ? 'ok CAUGHT' : 'XX MISSED'}  ${mutation.name}  [${mutation.gate}]`);
  if (!caught) {
    missed += 1;
    console.log(`     red=${result.red} expected="${mutation.catches}"`);
    console.log(`     ${result.text.trim().split('\n').slice(-4).join('\n     ')}`);
  }

  // Restore immediately: the next iteration must mutate pristine source, and a
  // half-restored file would silently turn every later result into a lie.
  writeFileSync(mutation.file, originals.get(mutation.file));
}

let restored = true;
for (const path of [INDEX, MOUNT_GATE]) {
  if (sha(path) !== baseline[path]) { restored = false; console.log(`  !! NOT RESTORED: ${path}`); }
}
console.log(`\n${MUTATIONS.length - missed}/${MUTATIONS.length} caught; restored byte-identical: ${restored}`);
process.exit(missed === 0 && restored ? 0 : 1);
