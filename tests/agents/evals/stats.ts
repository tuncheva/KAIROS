/**
 * The statistics behind the comparison: per-case majority over repeats, the
 * exact McNemar test for the paired hypothesis, and seeded bootstrap intervals.
 *
 * Pure and deterministic (the bootstrap takes a seed), so the same runs always
 * produce the same report, and every function here has a unit test with a value
 * worked out by hand.
 */

/** A case counts as correct when more than half of its repeats were. A tie is not a majority. */
export function majority(results: readonly boolean[]): boolean {
  const hits = results.filter(Boolean).length;
  return hits * 2 > results.length;
}

/** ln(n choose k), exact enough for n in the thousands. */
function logChoose(n: number, k: number): number {
  let sum = 0;
  for (let i = 1; i <= k; i++) sum += Math.log(n - k + i) - Math.log(i);
  return sum;
}

/**
 * Exact one-sided McNemar test.
 *
 * `b` = cases only the challenger got right, `c` = cases only the baseline got
 * right. Under H0 each discordant case is a fair coin, so the p-value is
 * P(X ≥ b) for X ~ Bin(b + c, ½). With no discordant case there is no evidence
 * either way and p = 1.
 */
export function mcnemarExactOneSided(b: number, c: number): number {
  const n = b + c;
  if (n === 0) return 1;
  let p = 0;
  for (let k = b; k <= n; k++) {
    p += Math.exp(logChoose(n, k) - n * Math.LN2);
  }
  return Math.min(1, p);
}

/** Discordant counts for paired outcomes (same cases, same order). */
export function discordant(
  baseline: readonly boolean[],
  challenger: readonly boolean[],
): { b: number; c: number; bothRight: number; bothWrong: number } {
  if (baseline.length !== challenger.length) {
    throw new Error("paired outcomes must have the same length");
  }
  let b = 0;
  let c = 0;
  let bothRight = 0;
  let bothWrong = 0;
  for (let i = 0; i < baseline.length; i++) {
    const x = baseline[i]!;
    const y = challenger[i]!;
    if (y && !x) b++;
    else if (x && !y) c++;
    else if (x && y) bothRight++;
    else bothWrong++;
  }
  return { b, c, bothRight, bothWrong };
}

/** mulberry32: a small seeded PRNG, uniform on [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Nearest-rank percentile of a sample (p in 0..100). */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))]!;
}

export function mean(values: readonly number[]): number {
  return values.length === 0
    ? 0
    : values.reduce((s, v) => s + v, 0) / values.length;
}

export const share = (values: readonly boolean[]) =>
  values.length === 0 ? 0 : values.filter(Boolean).length / values.length;

export interface Interval {
  low: number;
  high: number;
}

export const DEFAULT_SEED = 20261210;
export const DEFAULT_RESAMPLES = 10_000;

/**
 * Paired percentile bootstrap: resample cases with replacement, keeping each
 * case's two outcomes together, and read the 2.5th and 97.5th percentiles of
 * each share and of their difference (challenger − baseline).
 */
export function pairedBootstrap(
  baseline: readonly boolean[],
  challenger: readonly boolean[],
  options: { seed?: number; resamples?: number } = {},
): { baseline: Interval; challenger: Interval; difference: Interval } {
  if (baseline.length !== challenger.length) {
    throw new Error("paired outcomes must have the same length");
  }
  const n = baseline.length;
  const resamples = options.resamples ?? DEFAULT_RESAMPLES;
  const random = mulberry32(options.seed ?? DEFAULT_SEED);
  const a: number[] = [];
  const b: number[] = [];
  const d: number[] = [];
  for (let r = 0; r < resamples; r++) {
    let x = 0;
    let y = 0;
    for (let i = 0; i < n; i++) {
      const j = Math.floor(random() * n);
      if (baseline[j]) x++;
      if (challenger[j]) y++;
    }
    a.push(n ? x / n : 0);
    b.push(n ? y / n : 0);
    d.push(n ? (y - x) / n : 0);
  }
  const ci = (v: number[]): Interval => ({
    low: percentile(v, 2.5),
    high: percentile(v, 97.5),
  });
  return { baseline: ci(a), challenger: ci(b), difference: ci(d) };
}

/** Bootstrap interval for one share, e.g. a single model's accuracy. */
export function bootstrapShare(
  values: readonly boolean[],
  options: { seed?: number; resamples?: number } = {},
): Interval {
  return pairedBootstrap(values, values, options).baseline;
}

export function overlaps(x: Interval, y: Interval): boolean {
  return x.low <= y.high && y.low <= x.high;
}
