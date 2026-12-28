/**
 * The statistics of the experiment (spec §7, §1.3, §6.3). Pure functions, no
 * dependencies: the environment has no scipy, and the numbers must be
 * reproducible from the JSONL alone. Random draws use a seeded mulberry32.
 */

// ---------------------------------------------------------------------------
// Descriptive
// ---------------------------------------------------------------------------

export function mean(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  return xs.reduce((s, x) => s + x, 0) / xs.length;
}

/** Sample SD, divisor n − 1; null for fewer than two values. */
export function sd(xs: readonly number[]): number | null {
  if (xs.length < 2) return null;
  const m = mean(xs)!;
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1));
}

/** Percentile with type-7 interpolation (R's default, numpy's "linear"); p in [0, 1]. */
export function percentile(xs: readonly number[], p: number): number | null {
  if (xs.length === 0) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  const h = (sorted.length - 1) * p;
  const lo = Math.floor(h);
  const hi = Math.ceil(h);
  return sorted[lo]! + (h - lo) * (sorted[hi]! - sorted[lo]!);
}

// ---------------------------------------------------------------------------
// McNemar, exact
// ---------------------------------------------------------------------------

function logChoose(n: number, k: number): number {
  let s = 0;
  for (let i = 1; i <= k; i++) s += Math.log(n - k + i) - Math.log(i);
  return s;
}

/** P(X ≥ k) for X ~ Binomial(n, ½), summed in log space. */
function upperTail(n: number, k: number): number {
  if (k <= 0) return 1;
  if (k > n) return 0;
  const logs: number[] = [];
  for (let i = k; i <= n; i++) logs.push(logChoose(n, i) - n * Math.LN2);
  const max = Math.max(...logs);
  return Math.min(1, Math.exp(max) * logs.reduce((s, l) => s + Math.exp(l - max), 0));
}

/**
 * One-sided exact McNemar: H₁ says the first system is right more often.
 * b = first right & second wrong, c = the reverse. p = P(X ≥ b), X ~ Bin(b + c, ½).
 */
export function mcnemarExact(b: number, c: number): number {
  if (b + c === 0) return 1;
  return upperTail(b + c, b);
}

/** Two-sided exact McNemar (for bg vs en): twice the smaller tail, capped at 1. */
export function mcnemarExactTwoSided(b: number, c: number): number {
  if (b + c === 0) return 1;
  return Math.min(1, 2 * upperTail(b + c, Math.max(b, c)));
}

/** b and c from per-request majorities of two systems (or languages). */
export function discordant(pairs: ReadonlyArray<readonly [boolean, boolean]>): { b: number; c: number; n: number } {
  let b = 0;
  let c = 0;
  for (const [x, y] of pairs) {
    if (x && !y) b++;
    else if (!x && y) c++;
  }
  return { b, c, n: pairs.length };
}

/** Majority over repetitions: right in at least ⌈K/2⌉ of K. */
export function majority(values: readonly boolean[]): boolean {
  return values.filter(Boolean).length >= Math.ceil(values.length / 2);
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

/** mulberry32: a small, fast, seeded PRNG returning [0, 1). */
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

/** A 32-bit seed from a string (FNV-1a), for the shuffles: seed = hash(runId, k). */
export function hashSeed(...parts: Array<string | number>): number {
  let h = 0x811c9dc5;
  for (const ch of parts.join("|")) {
    h ^= ch.codePointAt(0)!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export function shuffle<T>(items: readonly T[], seed: number): T[] {
  const rand = mulberry32(seed);
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

export interface PairedRequest {
  /** The cluster: both languages of a case are drawn together. */
  caseId: string;
  /** ȳ_MAS,r − ȳ_SA,r: the difference of the means over repetitions. */
  diff: number;
}

/**
 * Paired cluster bootstrap of Δ (spec §7.3): resample cases with replacement,
 * Δ* = mean of `diff` over the requests drawn. Percentile interval [2.5 %, 97.5 %]
 * and the one-sided 5 % lower bound.
 */
export function clusterBootstrap(
  pairs: readonly PairedRequest[],
  opts: { B: number; seed: number },
): { lo: number; hi: number; lo5: number } | null {
  if (pairs.length === 0) return null;
  const clusters = new Map<string, number[]>();
  for (const p of pairs) clusters.set(p.caseId, [...(clusters.get(p.caseId) ?? []), p.diff]);
  const groups = [...clusters.values()];
  const rand = mulberry32(opts.seed);
  const stats: number[] = [];
  for (let i = 0; i < opts.B; i++) {
    let sum = 0;
    let count = 0;
    // As many draws as there are cases; the index is not used.
    for (const _ of groups) {
      const g = groups[Math.floor(rand() * groups.length)]!;
      for (const d of g) sum += d;
      count += g.length;
    }
    stats.push(sum / count);
  }
  return { lo: percentile(stats, 0.025)!, hi: percentile(stats, 0.975)!, lo5: percentile(stats, 0.05)! };
}

// ---------------------------------------------------------------------------
// Power and the threshold X
// ---------------------------------------------------------------------------

const Z_95 = 1.6448536269514722;
const Z_80 = 0.8416212335729143;

/** The standard normal quantile (Acklam's approximation, |error| < 1.2e-9). */
export function normalQuantile(p: number): number {
  if (p <= 0 || p >= 1) throw new Error("p must be in (0, 1)");
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const q = p < 0.5 ? p : 1 - p;
  let x: number;
  if (q < 0.02425) {
    const r = Math.sqrt(-2 * Math.log(q));
    x = (((((c[0]! * r + c[1]!) * r + c[2]!) * r + c[3]!) * r + c[4]!) * r + c[5]!) / ((((d[0]! * r + d[1]!) * r + d[2]!) * r + d[3]!) * r + 1);
  } else {
    const r = q - 0.5;
    const s = r * r;
    x = ((((((a[0]! * s + a[1]!) * s + a[2]!) * s + a[3]!) * s + a[4]!) * s + a[5]!) * r) / (((((b[0]! * s + b[1]!) * s + b[2]!) * s + b[3]!) * s + b[4]!) * s + 1);
    return p < 0.5 ? x : -x;
  }
  return p < 0.5 ? x : -x;
}

/**
 * Minimum detectable difference of a paired one-sided McNemar test, in п.п.:
 * the smallest Δ with n·Δ² ≥ (z_{1−α}·√ψ + z_{power}·√(ψ − Δ²))², by bisection
 * (spec §1.3). ψ is the discordant share. Null when no Δ ≤ √ψ reaches the power.
 */
export function mcnemarMde(n: number, psi: number, alpha = 0.05, power = 0.8): number | null {
  if (n <= 0 || psi <= 0 || psi > 1) return null;
  const za = alpha === 0.05 ? Z_95 : normalQuantile(1 - alpha);
  const zb = power === 0.8 ? Z_80 : normalQuantile(power);
  const enough = (delta: number) => n * delta ** 2 >= (za * Math.sqrt(psi) + zb * Math.sqrt(Math.max(0, psi - delta ** 2))) ** 2;
  let hi = Math.sqrt(psi);
  if (!enough(hi)) return null;
  let lo = 0;
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    if (enough(mid)) hi = mid;
    else lo = mid;
  }
  return hi * 100;
}

export interface ThresholdSuggestion {
  mdePp: number | null;
  ceilingPp: number;
  suggestedPp: number | null;
  /** False when the ceiling is below the floor: the author decides (spec §1.3, step 5). */
  feasible: boolean;
}

/** X = min(⌈max(MDE(ψ), 5)⌉, ⌊½·(100 − p_SA)⌋), in whole п.п. */
export function suggestThreshold(input: { n: number; psi: number; pSingle: number }): ThresholdSuggestion {
  const mdePp = mcnemarMde(input.n, input.psi);
  const ceilingPp = Math.floor(0.5 * (100 - input.pSingle * 100));
  const floorPp = Math.ceil(Math.max(mdePp ?? Infinity, 5));
  const feasible = Number.isFinite(floorPp) && floorPp <= ceilingPp;
  return { mdePp, ceilingPp, suggestedPp: feasible ? floorPp : null, feasible };
}

// ---------------------------------------------------------------------------
// The decision (spec §1.2)
// ---------------------------------------------------------------------------

export type Verdict = "confirmed" | "rejected" | "partially_confirmed" | "inconclusive_infra" | "pending";

export interface DecisionInput {
  model: string;
  /** X in whole п.п.; null until registered. */
  thresholdPp: number | null;
  /** Δ̄ as a difference of rates. */
  deltaMean: number | null;
  /** One-sided McNemar p, MAS vs single. */
  p: number | null;
  /** Paired requests lost to infrastructure, over those planned. */
  lostShare: number | null;
  alpha?: number;
  /** Dry run or pilot: no decision is taken. */
  noDecision?: string;
}

const pp = (x: number) => `${(x * 100).toFixed(1).replace(".", ",")} п.п.`;

export function decide(input: DecisionInput): { verdict: Verdict; reasons: string[] } {
  const alpha = input.alpha ?? 0.05;
  if (input.noDecision) return { verdict: "pending", reasons: [input.noDecision] };
  if (input.thresholdPp === null) {
    return { verdict: "pending", reasons: ["Прагът X не е регистриран (preregistration.md)."] };
  }
  if (input.lostShare !== null && input.lostShare > 0.1) {
    return {
      verdict: "inconclusive_infra",
      reasons: [`Загубени заради инфраструктурата: ${(input.lostShare * 100).toFixed(1).replace(".", ",")} % от сдвоените заявки (> 10 %).`],
    };
  }
  if (input.deltaMean === null || input.p === null) {
    return { verdict: "pending", reasons: ["Няма оценени заявки."] };
  }
  const reasons: string[] = [];
  const bigEnough = input.deltaMean * 100 >= input.thresholdPp;
  const significant = input.p < alpha;
  reasons.push(
    bigEnough
      ? `Δ̄ = ${pp(input.deltaMean)} ≥ X = ${input.thresholdPp} п.п.`
      : `Δ̄ = ${pp(input.deltaMean)} < X = ${input.thresholdPp} п.п.`,
  );
  reasons.push(
    significant
      ? `McNemar p = ${input.p.toFixed(4).replace(".", ",")} < ${String(alpha).replace(".", ",")}.`
      : `McNemar p = ${input.p.toFixed(4).replace(".", ",")} ≥ ${String(alpha).replace(".", ",")}.`,
  );
  return { verdict: bigEnough && significant ? "confirmed" : "rejected", reasons };
}

/**
 * Across models (spec §1.2): confirmed only when every model is and there are
 * at least two; confirmed for some, or for a single model, is partial.
 */
export function overallVerdict(perModel: readonly Verdict[]): Verdict {
  if (perModel.length === 0 || perModel.includes("pending")) return "pending";
  const confirmed = perModel.filter((v) => v === "confirmed").length;
  if (confirmed === perModel.length && perModel.length >= 2) return "confirmed";
  if (confirmed > 0) return "partially_confirmed";
  if (perModel.includes("inconclusive_infra")) return "inconclusive_infra";
  return "rejected";
}

// ---------------------------------------------------------------------------
// The default model (spec §6.3)
// ---------------------------------------------------------------------------

export interface ModelCandidate {
  model: string;
  gatesPassed: boolean;
  /** MAS M1 mean and SD over repetitions. */
  m1: number | null;
  m1Sd: number | null;
  /** MAS M2 mean. */
  m2: number | null;
  /** MAS p90 latency, seconds. */
  p90S: number | null;
  /** Free requests per day, when known. */
  rpd: number | null;
}

/** The registered rule: gates, then MAS M1; a tie goes to M2, then p90, then the daily quota. */
export function chooseDefaultModel(candidates: readonly ModelCandidate[]): { model: string | null; reasons: string[] } {
  const eligible = candidates.filter((c) => c.gatesPassed && c.m1 !== null);
  const reasons: string[] = candidates
    .filter((c) => !eligible.includes(c))
    .map((c) => `${c.model}: не минава портите или няма измерено M1.`);
  if (eligible.length === 0) return { model: null, reasons: [...reasons, "Няма модел, който минава портите."] };
  const sorted = [...eligible].sort((a, b) => b.m1! - a.m1!);
  let best = sorted[0]!;
  for (const other of sorted.slice(1)) {
    const tieWidth = Math.max(best.m1Sd ?? 0, other.m1Sd ?? 0, 0.03);
    if (best.m1! - other.m1! >= tieWidth) continue;
    const key: Array<[string, (c: ModelCandidate) => number | null, 1 | -1]> = [
      ["M2", (c) => c.m2, 1],
      ["p90", (c) => c.p90S, -1],
      ["RPD", (c) => c.rpd, 1],
    ];
    for (const [name, get, sign] of key) {
      const x = get(best);
      const y = get(other);
      if (x === null || y === null || x === y) continue;
      if ((y - x) * sign > 0) {
        reasons.push(`${other.model} и ${best.model} са равни по M1; решава ${name}.`);
        best = other;
      } else {
        reasons.push(`${best.model} и ${other.model} са равни по M1; решава ${name}.`);
      }
      break;
    }
  }
  reasons.push(`Избран: ${best.model} (най-високо M1 на MAS сред моделите, които минават портите).`);
  return { model: best.model, reasons };
}
