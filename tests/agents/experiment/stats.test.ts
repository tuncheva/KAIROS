/**
 * The statistics (spec §7, §11.1), against known values.
 *
 * - McNemar: (10, 2) → 79/4096; (15, 5) → 21 700/1 048 576 (binomial tails).
 * - MDE: (118; 0,15) → 8,8 п.п. and (118; 0,25) → 11,3 п.п. (spec §1.3).
 * - Type-7 percentile: p90 of [1, 2, 3, 4] = 3,7 (R `quantile(type = 7)`).
 * - Normal quantiles: z₀.₉₅ = 1,644854, z₀.₈ = 0,841621, z₀.₀₁ = −2,326348.
 */

import { describe, expect, it } from "vitest";

import {
  chooseDefaultModel,
  clusterBootstrap,
  decide,
  discordant,
  hashSeed,
  majority,
  mcnemarExact,
  mcnemarExactTwoSided,
  mcnemarMde,
  mean,
  mulberry32,
  normalQuantile,
  overallVerdict,
  percentile,
  sd,
  shuffle,
  suggestThreshold,
} from "./stats";

describe("descriptive", () => {
  it("mean and sample SD", () => {
    expect(mean([1, 2, 3, 4])).toBe(2.5);
    expect(sd([1, 2, 3, 4])).toBeCloseTo(Math.sqrt(5 / 3), 12);
    expect(sd([0.8])).toBeNull();
    expect(mean([])).toBeNull();
  });

  it("type-7 percentile", () => {
    expect(percentile([1, 2, 3, 4], 0.9)).toBeCloseTo(3.7, 12);
    expect(percentile([4, 1, 3, 2], 0.5)).toBe(2.5);
    expect(percentile([7], 0.9)).toBe(7);
    expect(percentile([], 0.5)).toBeNull();
  });
});

describe("McNemar", () => {
  it("one-sided exact p", () => {
    expect(mcnemarExact(10, 2)).toBeCloseTo(0.019287, 6);
    expect(mcnemarExact(10, 2)).toBeCloseTo(79 / 4096, 12);
    expect(mcnemarExact(15, 5)).toBeCloseTo(0.020695, 6);
    expect(mcnemarExact(0, 0)).toBe(1);
    expect(mcnemarExact(0, 5)).toBe(1);
    expect(mcnemarExact(5, 0)).toBeCloseTo(1 / 32, 12);
  });

  it("stays finite in log space for large counts", () => {
    const p = mcnemarExact(700, 500);
    expect(p).toBeGreaterThan(0);
    expect(p).toBeLessThan(1e-6);
  });

  it("two-sided exact p", () => {
    expect(mcnemarExactTwoSided(10, 2)).toBeCloseTo(2 * (79 / 4096), 12);
    expect(mcnemarExactTwoSided(2, 10)).toBeCloseTo(2 * (79 / 4096), 12);
    expect(mcnemarExactTwoSided(3, 3)).toBe(1);
  });

  it("majority and discordant pairs", () => {
    expect(majority([true, false, true])).toBe(true);
    expect(majority([true, false, false])).toBe(false);
    expect(discordant([[true, false], [true, false], [false, true], [true, true]])).toEqual({ b: 2, c: 1, n: 4 });
  });
});

describe("bootstrap", () => {
  const pairs = Array.from({ length: 60 }, (_, i) => [
    { caseId: `c${i}`, diff: i % 3 === 0 ? 1 : 0 },
    { caseId: `c${i}`, diff: i % 5 === 0 ? -1 : 0 },
  ]).flat();

  it("is reproducible with the same seed", () => {
    const a = clusterBootstrap(pairs, { B: 2000, seed: 20261226 });
    const b = clusterBootstrap(pairs, { B: 2000, seed: 20261226 });
    expect(a).toEqual(b);
    expect(a!.lo).toBeLessThan(a!.lo5);
    expect(a!.lo5).toBeLessThan(a!.hi);
  });

  it("covers 0 when there is no difference", () => {
    const zero = Array.from({ length: 60 }, (_, i) => ({ caseId: `c${i % 30}`, diff: i % 2 === 0 ? 1 : -1 }));
    const ci = clusterBootstrap(zero, { B: 2000, seed: 7 })!;
    expect(ci.lo).toBeLessThanOrEqual(0);
    expect(ci.hi).toBeGreaterThanOrEqual(0);
  });

  it("draws the two languages of a case together", () => {
    // Every case has +1 in one language and −1 in the other: any resample of
    // whole cases gives exactly 0; resampling requests would not.
    const tied = Array.from({ length: 20 }, (_, i) => [
      { caseId: `c${i}`, diff: 1 },
      { caseId: `c${i}`, diff: -1 },
    ]).flat();
    expect(clusterBootstrap(tied, { B: 500, seed: 1 })).toEqual({ lo: 0, hi: 0, lo5: 0 });
  });

  it("the PRNG and the shuffle are seeded", () => {
    expect(mulberry32(1)()).toBe(mulberry32(1)());
    expect(shuffle([1, 2, 3, 4, 5], hashSeed("run", 1))).toEqual(shuffle([1, 2, 3, 4, 5], hashSeed("run", 1)));
    expect(shuffle([1, 2, 3, 4, 5], 3).sort()).toEqual([1, 2, 3, 4, 5]);
    expect(hashSeed("run", 1)).not.toBe(hashSeed("run", 2));
  });
});

describe("MDE and X", () => {
  it("matches the spec's table", () => {
    expect(mcnemarMde(118, 0.15)!).toBeCloseTo(8.8, 0);
    expect(Math.abs(mcnemarMde(118, 0.15)! - 8.8)).toBeLessThanOrEqual(0.1);
    expect(Math.abs(mcnemarMde(118, 0.25)! - 11.3)).toBeLessThanOrEqual(0.1);
    expect(Math.abs(mcnemarMde(118, 0.1)! - 7.2)).toBeLessThanOrEqual(0.1);
    expect(Math.abs(mcnemarMde(100, 0.2)! - 11.0)).toBeLessThanOrEqual(0.1);
  });

  it("normal quantiles", () => {
    expect(normalQuantile(0.95)).toBeCloseTo(1.644854, 5);
    expect(normalQuantile(0.8)).toBeCloseTo(0.841621, 5);
    expect(normalQuantile(0.01)).toBeCloseTo(-2.326348, 5);
    expect(mcnemarMde(118, 0.15, 0.05, 0.8)).toBeCloseTo(mcnemarMde(118, 0.15, 0.0500000001, 0.8000000001)!, 4);
  });

  it("suggests X from the pilot, or says it is infeasible", () => {
    // ψ = 0,15 → MDE 8,8 → floor 9; SA at 70 % → ceiling 15.
    expect(suggestThreshold({ n: 118, psi: 0.15, pSingle: 0.7 })).toMatchObject({ suggestedPp: 9, ceilingPp: 15, feasible: true });
    // SA at 90 % → ceiling 5 < floor 9.
    expect(suggestThreshold({ n: 118, psi: 0.15, pSingle: 0.9 })).toMatchObject({ suggestedPp: null, ceilingPp: 5, feasible: false });
    // A tiny MDE is lifted to 5.
    expect(suggestThreshold({ n: 10_000, psi: 0.05, pSingle: 0.5 }).suggestedPp).toBe(5);
  });
});

describe("decision", () => {
  const base = { model: "m", thresholdPp: 9, lostShare: 0.02 };

  it("confirms only with Δ̄ ≥ X and p < α", () => {
    expect(decide({ ...base, deltaMean: 0.12, p: 0.01 }).verdict).toBe("confirmed");
    expect(decide({ ...base, deltaMean: 0.05, p: 0.01 }).verdict).toBe("rejected");
    expect(decide({ ...base, deltaMean: 0.12, p: 0.2 }).verdict).toBe("rejected");
    expect(decide({ ...base, deltaMean: 0.09, p: 0.049 }).verdict).toBe("confirmed");
  });

  it("is pending without X or in a dry run, and inconclusive above 10 % lost", () => {
    expect(decide({ ...base, thresholdPp: null, deltaMean: 0.2, p: 0 }).verdict).toBe("pending");
    expect(decide({ ...base, deltaMean: 0.2, p: 0, noDecision: "dry run" })).toEqual({ verdict: "pending", reasons: ["dry run"] });
    expect(decide({ ...base, lostShare: 0.11, deltaMean: 0.2, p: 0 }).verdict).toBe("inconclusive_infra");
  });

  it("combines models", () => {
    expect(overallVerdict(["confirmed", "confirmed"])).toBe("confirmed");
    expect(overallVerdict(["confirmed"])).toBe("partially_confirmed");
    expect(overallVerdict(["confirmed", "rejected"])).toBe("partially_confirmed");
    expect(overallVerdict(["rejected", "inconclusive_infra"])).toBe("inconclusive_infra");
    expect(overallVerdict(["rejected", "rejected"])).toBe("rejected");
    expect(overallVerdict(["confirmed", "pending"])).toBe("pending");
  });
});

describe("default model", () => {
  const c = (model: string, over: Partial<Parameters<typeof chooseDefaultModel>[0][number]> = {}) => ({
    model,
    gatesPassed: true,
    m1: 0.8,
    m1Sd: 0.01,
    m2: 0.9,
    p90S: 10,
    rpd: 500,
    ...over,
  });

  it("takes the highest MAS M1 among the models that pass the gates", () => {
    expect(chooseDefaultModel([c("a", { m1: 0.7 }), c("b", { m1: 0.85 })]).model).toBe("b");
    expect(chooseDefaultModel([c("a", { m1: 0.7 }), c("b", { m1: 0.95, gatesPassed: false })]).model).toBe("a");
    expect(chooseDefaultModel([c("a", { gatesPassed: false })]).model).toBeNull();
  });

  it("breaks a tie by M2, then p90, then the daily quota", () => {
    expect(chooseDefaultModel([c("a", { m1: 0.8 }), c("b", { m1: 0.79, m2: 0.95 })]).model).toBe("b");
    expect(chooseDefaultModel([c("a", { p90S: 12 }), c("b", { p90S: 8 })]).model).toBe("b");
    expect(chooseDefaultModel([c("a", { rpd: 20 }), c("b", { rpd: 500 })]).model).toBe("b");
  });
});
