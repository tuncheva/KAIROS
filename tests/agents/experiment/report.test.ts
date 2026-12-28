/**
 * Raw records → summary.json and report.md (spec §11.1): a small synthetic run
 * whose numbers are known by construction.
 *
 * Two cases × bg/en × 3 repetitions × 2 systems. MAS is right everywhere; the
 * single agent misses the write case in every repetition and the read case in
 * Bulgarian in repetition 1 only. One single-agent request of repetition 3 was
 * lost to a 429, so that request drops out of both systems.
 */

import { describe, expect, it } from "vitest";

import { blankMeasurements, parseEvaluationSummary } from "~/lib/evaluation/summary";

import { CASES, MANIFEST, record, records } from "./fixtures/syntheticRun";
import { buildSummary, renderReport } from "./report";

const summary = buildSummary({
  manifest: MANIFEST,
  records: records(),
  cases: CASES,
  thresholdPp: 10,
  bootstrap: { resamples: 2000, seed: 20261226 },
  generatedAt: "2027-01-10T11:00:00.000Z",
});
const model = summary.models[0]!;

describe("buildSummary", () => {
  it("parses against the schema the app imports", () => {
    expect(() => parseEvaluationSummary(JSON.parse(JSON.stringify(summary)))).not.toThrow();
    expect(summary.design).toMatchObject({ cases: 2, requests: 4, analysedRequests: 4, a1Tools: 26, singleAgentTools: 36 });
  });

  it("pairs requests and counts the loss", () => {
    expect(model.infra).toEqual({ planned: 12, scored: 11, quotaErrors: 3, otherInfraErrors: 0, lostPairs: 1 });
    expect(model.gates.infraLossRate).toBeCloseTo(1 / 12, 12);
    expect(model.systems.mas.scored).toBe(11);
    expect(model.systems.single.scored).toBe(11);
  });

  it("M1 per repetition, mean and SD", () => {
    expect(model.systems.mas.m1.perRep).toEqual([1, 1, 1]);
    // rep 1: read en only of 4 → 1/4; rep 2: both reads of 4 → 2/4; rep 3: both reads of 3 → 2/3.
    expect(model.systems.single.m1.perRep).toEqual([0.25, 0.5, 2 / 3]);
    expect(model.systems.single.m1.mean).toBeCloseTo((0.25 + 0.5 + 2 / 3) / 3, 12);
    expect(model.systems.single.m1.sd).toBeGreaterThan(0);
    expect(model.systems.mas.m4!.mean).toBe(1);
    expect(model.systems.single.m4).toBeNull();
  });

  it("the hypothesis: Δ̄, McNemar on majorities, a bootstrap interval, the verdict", () => {
    const h = model.hypothesis;
    expect(h.deltaMean).toBeCloseTo((0.75 + 0.5 + 1 / 3) / 3, 12);
    // Majorities: MAS right on all 4; single right on read bg (2 of 3), read en, wrong on both writes.
    expect(h.mcnemar).toMatchObject({ b: 2, c: 0, n: 4, sided: "one" });
    expect(h.mcnemar!.p).toBeCloseTo(0.25, 12);
    expect(h.ci95!.lo).toBeLessThanOrEqual(h.deltaMean!);
    expect(h.ci95!.hi).toBeGreaterThanOrEqual(h.deltaMean!);
    // Δ̄ ≥ 10 п.п. but p = 0,25: rejected.
    expect(h.verdict).toBe("rejected");
    expect(summary.verdict).toBe("rejected");
  });

  it("latency in seconds over all scored requests", () => {
    expect(model.systems.mas.m3.medianS).toBe(6);
    expect(model.systems.mas.m3.repMedianMeanS).toBe(6);
    expect(model.systems.single.m3.p90S).toBeCloseTo(5, 12);
  });

  it("the confusion matrices", () => {
    const im = model.confusion.intent.single;
    const row = (r: string) => im.counts![im.rows.indexOf(r as never)]!;
    expect(row("answer")[im.cols.indexOf("answer")]).toBe(6);
    // The single agent never called a draft tool on the write case: predicted answer.
    expect(row("write")[im.cols.indexOf("answer")]).toBe(5);
    expect(model.confusion.binary.mas).toMatchObject({ tp: 5, fn: 0, fp: 0, tn: 6, precision: 1, recall: 1, f1: 1 });
    expect(model.confusion.binary.single).toMatchObject({ tp: 0, fn: 5, fp: 0, tn: 6, precision: null, recall: 0 });
    const dm = model.confusion.domain.mas;
    expect(dm.counts![dm.rows.indexOf("tasks")]![dm.cols.indexOf("tasks")]).toBe(5);
    const ds = model.confusion.domain.single;
    expect(ds.counts![ds.rows.indexOf("tasks")]![ds.cols.indexOf("none")]).toBe(5);
  });

  it("by language, by category, by case", () => {
    expect(model.byLanguage.single.bg.m1.perRep).toEqual([0, 0.5, 0.5]);
    expect(model.byLanguage.single.mcnemar).toMatchObject({ b: 0, c: 0, n: 2, p: 1, sided: "two" });
    expect(model.byLanguage.mas.crossLingual).toBe(1);
    expect(model.byCategory).toEqual([
      { category: "read", cases: 1, mas: 1, single: 5 / 6 },
      { category: "tasks", cases: 1, mas: 1, single: 0 },
    ]);
    expect(model.perCase).toContainEqual({ caseId: "tasks.synthetic", category: "tasks", lang: "en", mas: true, single: false });
  });

  it("is pending in a dry run, and the app copy keeps no number", () => {
    const dry = buildSummary({
      manifest: { ...MANIFEST, dryRun: true },
      records: records(),
      cases: CASES,
      thresholdPp: 10,
      bootstrap: { resamples: 200, seed: 1 },
      generatedAt: "x",
    });
    expect(dry.verdict).toBe("pending");
    const blank = blankMeasurements(dry);
    const m = blank.models[0]!;
    expect(m.systems.mas.m1).toEqual({ mean: null, sd: null, perRep: [null, null, null] });
    expect(m.hypothesis).toMatchObject({ deltaMean: null, mcnemar: null, ci95: null, verdict: "pending" });
    expect(m.perCase.every((c) => c.mas === null && c.single === null)).toBe(true);
    expect(blank.verdict).toBe("pending");
  });

  it("refuses records of another case set", () => {
    const mixed = [...records(), { ...record("mas", 1, "read.synthetic", "bg"), casesSha256: "other" }];
    expect(() =>
      buildSummary({ manifest: MANIFEST, records: mixed, cases: CASES, thresholdPp: null, bootstrap: { resamples: 10, seed: 1 }, generatedAt: "x" }),
    ).toThrow(/another case set/);
  });

  it("is pending until X is registered", () => {
    const s = buildSummary({ manifest: MANIFEST, records: records(), cases: CASES, thresholdPp: null, bootstrap: { resamples: 10, seed: 1 }, generatedAt: "x" });
    expect(s.models[0]!.hypothesis.verdict).toBe("pending");
  });
});

describe("renderReport", () => {
  const md = renderReport(summary);

  it("has the Bulgarian tables of the spec", () => {
    for (const heading of [
      "## Таблица 1. Сравнение по модел",
      "## Таблица 2. Решение по хипотезата",
      "## Таблица 3. По език",
      "## Таблица 4. M1 по категория",
      "## Таблица 5. Матрици на грешките",
      "## Таблица 6. Модел по подразбиране",
      "## Таблица 7. Резултат по случай",
    ]) {
      expect(md).toContain(heading);
    }
  });

  it("writes numbers the Bulgarian way", () => {
    expect(md).toContain("| model-a | MAS | 100,0 % ± 0,0 |");
    expect(md).toContain("отхвърлена");
    expect(md).not.toContain("СУХО ИЗПЪЛНЕНИЕ");
  });

  it("marks a dry run at the top", () => {
    expect(renderReport({ ...summary, dryRun: true })).toContain("СУХО ИЗПЪЛНЕНИЕ");
  });
});
