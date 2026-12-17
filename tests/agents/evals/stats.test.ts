import { describe, expect, it } from "vitest";

import {
  bootstrapShare,
  discordant,
  majority,
  mcnemarExactOneSided,
  mean,
  mulberry32,
  overlaps,
  pairedBootstrap,
  percentile,
} from "./stats";

describe("majority", () => {
  it("needs more than half", () => {
    expect(majority([true, true, false])).toBe(true);
    expect(majority([true, false, false])).toBe(false);
    expect(majority([true])).toBe(true);
  });

  it("does not count a tie", () => {
    expect(majority([true, false])).toBe(false);
    expect(majority([])).toBe(false);
  });
});

describe("mcnemarExactOneSided", () => {
  it("matches the binomial tail worked out by hand", () => {
    // P(X >= 8 | Bin(10, 1/2)) = (45 + 10 + 1) / 1024
    expect(mcnemarExactOneSided(8, 2)).toBeCloseTo(56 / 1024, 12);
    // P(X >= 5 | Bin(5, 1/2)) = 1 / 32
    expect(mcnemarExactOneSided(5, 0)).toBeCloseTo(1 / 32, 12);
  });

  it("is 1 when the challenger wins nothing or nothing differs", () => {
    expect(mcnemarExactOneSided(0, 5)).toBeCloseTo(1, 12);
    expect(mcnemarExactOneSided(0, 0)).toBe(1);
  });

  it("is one-sided: a baseline lead gives a large p", () => {
    expect(mcnemarExactOneSided(2, 8)).toBeGreaterThan(0.9);
  });

  it("stays finite for large samples", () => {
    const p = mcnemarExactOneSided(600, 400);
    expect(p).toBeGreaterThan(0);
    expect(p).toBeLessThan(1e-9);
  });
});

describe("discordant", () => {
  it("counts each kind of pair", () => {
    expect(
      discordant([true, true, false, false], [true, false, true, false]),
    ).toEqual({ b: 1, c: 1, bothRight: 1, bothWrong: 1 });
  });

  it("refuses unpaired input", () => {
    expect(() => discordant([true], [])).toThrow(/same length/);
  });
});

describe("mulberry32", () => {
  it("is deterministic per seed and uniform-ish on [0, 1)", () => {
    const a = mulberry32(7);
    const b = mulberry32(7);
    const xs = Array.from({ length: 1000 }, () => a());
    expect(Array.from({ length: 1000 }, () => b())).toEqual(xs);
    expect(Math.min(...xs)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...xs)).toBeLessThan(1);
    expect(mean(xs)).toBeGreaterThan(0.45);
    expect(mean(xs)).toBeLessThan(0.55);
  });
});

describe("percentile", () => {
  it("uses the nearest rank", () => {
    const v = [10, 1, 9, 2, 8, 3, 7, 4, 6, 5];
    expect(percentile(v, 50)).toBe(5);
    expect(percentile(v, 95)).toBe(10);
    expect(percentile(v, 0)).toBe(1);
    expect(percentile([], 50)).toBe(0);
  });
});

describe("pairedBootstrap", () => {
  it("gives a zero-width difference for identical outcomes", () => {
    const v = [true, false, true, true, false];
    const ci = pairedBootstrap(v, v, { resamples: 500 });
    expect(ci.difference).toEqual({ low: 0, high: 0 });
  });

  it("gives −1 when the challenger loses every case", () => {
    const ci = pairedBootstrap([true, true, true], [false, false, false], {
      resamples: 200,
    });
    expect(ci.difference).toEqual({ low: -1, high: -1 });
    expect(ci.baseline).toEqual({ low: 1, high: 1 });
  });

  it("brackets the observed share and is reproducible", () => {
    const v = Array.from({ length: 40 }, (_, i) => i % 4 !== 0); // 75%
    const one = bootstrapShare(v, { resamples: 2000 });
    expect(one.low).toBeLessThan(0.75);
    expect(one.high).toBeGreaterThan(0.75);
    expect(bootstrapShare(v, { resamples: 2000 })).toEqual(one);
  });
});

describe("overlaps", () => {
  it("treats touching intervals as overlapping", () => {
    expect(overlaps({ low: 0, high: 0.5 }, { low: 0.5, high: 1 })).toBe(true);
    expect(overlaps({ low: 0, high: 0.4 }, { low: 0.5, high: 1 })).toBe(false);
  });
});
