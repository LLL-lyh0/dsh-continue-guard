/**
 * The adaptive interval: how long to wait between snapshots.
 *
 * Ported unchanged from `E:\GitAutoManager\internal\state\state.go` (`IntervalPolicy`)
 * and its JS twin in `dsh-archived-digest/lib/autocommit.js`. Kept as pure
 * functions so the whole curve is testable without a clock or a repository.
 *
 * The shape: a little change waits the longest, a lot of change waits the least,
 * and the middle is a squared log ramp so the interval hugs the maximum through
 * the first half of the range and only collapses near `busyLines`. An EMA damps
 * a single large file from yanking the cadence to its floor.
 */

/** 10 min when busy, 60 min when idle, damped by an EMA with alpha 0.8. */
export const DEFAULT_INTERVAL = Object.freeze({
  minMinutes: 10,
  maxMinutes: 60,
  emaAlpha: 0.8,
  littleLines: 50,
  busyLines: 300,
});

function clamp01(value) {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

/**
 * Minutes to wait before the next snapshot, given the smoothed change size.
 *
 * The curve is `max * (min/max)^(t^2)` with `t` the log-scaled position between
 * `littleLines` and `busyLines` — the Go original's "二次缓降". `t^2` is what
 * keeps the first half of the range near the maximum instead of drifting linearly
 * downward.
 */
export function nextIntervalMinutes(ema, interval = DEFAULT_INTERVAL) {
  const policy = { ...DEFAULT_INTERVAL, ...(interval ?? {}) };
  const lo = Number(policy.littleLines) || 0;
  const hi = Number(policy.busyLines) || 0;
  const minM = Number(policy.minMinutes) || 0;
  const maxM = Number(policy.maxMinutes) || 0;
  const value = Number(ema) || 0;
  if (value <= lo) return maxM;
  if (value >= hi) return minM;
  // A degenerate range would produce 0/0 here; the Go version guards it too.
  if (!(hi > lo)) return minM;
  const t = clamp01(Math.log(value / lo) / Math.log(hi / lo)) ** 2;
  return maxM * (minM / maxM) ** t;
}

/**
 * Update the exponential moving average of changed lines.
 *
 * `alpha` is the weight of the HISTORY: `prev*alpha + sample*(1-alpha)`. With
 * `alpha = 0.8` a one-off spike is mostly absorbed, while a sustained trend is
 * followed within a few samples. The first sample is taken verbatim — damping
 * against a value that does not exist yet is how a cold start ends up at 0 and
 * sits at the maximum interval forever.
 */
export function updateEma(previous, sample, alpha = DEFAULT_INTERVAL.emaAlpha, primed = true) {
  const value = Number(previous) || 0;
  const next = Number(sample) || 0;
  const weight = clamp01(Number(alpha) || 0);
  if (!primed || value === 0) return next;
  return value * weight + next * (1 - weight);
}

/** Milliseconds for one interval, floored at one minute so a typo cannot flood. */
export function intervalMs(minutes) {
  return Math.max(60_000, Math.round((Number(minutes) || 0) * 60_000));
}

/**
 * Backoff after a FAILED commit attempt.
 *
 * The adaptive cadence above answers "when does this work deserve a snapshot";
 * this answers "how long before retrying something that just refused to
 * commit". They are different clocks: on a busy repository the cadence is
 * already due, so without a separate, persisted hold a deterministic failure
 * (a locked file, an `index.lock` left by another git process) makes every
 * beat re-announce and re-fail the same commit forever. The first retry waits
 * baseMs; each further consecutive failure doubles it, capped at maxMs. A
 * successful commit (or an empty work tree) resets the streak.
 */
export const RETRY_BACKOFF = Object.freeze({
  baseMs: 3 * 60_000,
  maxMs: 60 * 60_000,
});

/** Delay before retry number `streak` (1-based) after consecutive failures. */
export function retryBackoffMs(streak, policy = RETRY_BACKOFF) {
  const times = Math.max(1, Math.floor(Number(streak) || 1));
  const base = Math.max(60_000, Number(policy?.baseMs) || RETRY_BACKOFF.baseMs);
  const max = Math.max(base, Number(policy?.maxMs) || RETRY_BACKOFF.maxMs);
  // Cap the exponent so a corrupted streak cannot produce Infinity.
  return Math.min(max, base * 2 ** Math.min(times - 1, 20));
}
