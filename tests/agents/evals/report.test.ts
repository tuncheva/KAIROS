import { describe, expect, it } from "vitest";

import {
  caseOutcomes,
  chooseDefaultModel,
  compareModes,
  runMarkdown,
  summarizeMode,
  summaryMarkdown,
  type CaseRun,
  type ModeSummary,
  type RunFile,
} from "./report";
import type { FailureClass, TurnScore } from "./scoring";

function run(
  id: string,
  ok: boolean,
  over: Partial<CaseRun> & { failure?: FailureClass } = {},
): CaseRun {
  const { failure, ...rest } = over;
  const score: TurnScore = {
    completed: ok,
    toolCorrect: ok,
    toolExact: ok,
    routing: ok,
    validFirstPass: ok,
    validFinal: ok,
    failure: ok ? null : (failure ?? "missed_tool"),
  };
  return {
    id,
    lang: id.endsWith(".bg") ? "bg" : "en",
    split: "test",
    category: id.split(".")[1] ?? "x",
    repeat: 0,
    expected: "answer",
    actual: ok ? "answer" : "clarify",
    observation: {
      intent: "answer",
      readTools: [],
      writeDomains: [],
      validFirstPass: ok,
      validFinal: ok,
      exhausted: false,
    },
    score,
    latencyMs: 2000,
    calls: 2,
    promptTokens: 100,
    completionTokens: 20,
    byPurpose: {},
    servedModels: ["m"],
    finalRepairs: 0,
    ...rest,
  };
}

/** Three repeats of a case with the given outcomes. */
const repeats = (
  id: string,
  outcomes: boolean[],
  over: Partial<CaseRun> = {},
) => outcomes.map((ok, repeat) => run(id, ok, { repeat, ...over }));

describe("caseOutcomes", () => {
  it("takes the majority of repeats and notes disagreement", () => {
    const [a, b] = caseOutcomes([
      ...repeats("test.read.a.en", [true, true, false]),
      ...repeats("test.read.b.en", [false, false, false]),
    ]);
    expect(a).toMatchObject({ repeats: 3, consistent: false });
    expect(a!.metrics.toolCorrect).toBe(true);
    expect(b).toMatchObject({ consistent: true });
    expect(b!.metrics.toolCorrect).toBe(false);
  });
});

describe("summarizeMode", () => {
  const runs = [
    ...repeats("test.read.a.en", [true, true, true], { pair: "test.read.a" }),
    ...repeats("test.read.a.bg", [false, false, true], { pair: "test.read.a" }),
    ...repeats("test.tasks.b.en", [true, true, true], { pair: "test.tasks.b" }),
    ...repeats("test.tasks.b.bg", [true, true, true], { pair: "test.tasks.b" }),
  ];
  const s = summarizeMode(runs);

  it("counts per case and per run", () => {
    expect(s.cases).toBe(4);
    expect(s.perCase.toolCorrect).toEqual({ hit: 3, of: 4, pct: 0.75 });
    expect(s.perRun.toolCorrect).toEqual({ hit: 10, of: 12, pct: 10 / 12 });
  });

  it("measures the language gap on pairs", () => {
    expect(s.byLang.en.toolCorrect.pct).toBe(1);
    expect(s.byLang.bg.toolCorrect.pct).toBe(0.5);
    expect(s.pairGap).toEqual({ pairs: 2, enOnly: 1, bgOnly: 0, gap: 0.5 });
  });

  it("reports latency in seconds, categories and failures", () => {
    expect(s.latencyS).toEqual({ p50: 2, p95: 2, mean: 2 });
    expect(s.byCategory.read).toEqual({ hit: 1, of: 2, pct: 0.5 });
    expect(s.failures).toEqual({ missed_tool: 2 });
    expect(s.meanTokens).toBe(120);
  });
});

describe("compareModes", () => {
  // 10 paired cases: multi right on 8, single on 3, single-only right on 1.
  const ids = Array.from(
    { length: 10 },
    (_, i) => `test.read.c${String(i)}.en`,
  );
  const singleOk = [
    true,
    true,
    false,
    false,
    false,
    false,
    false,
    false,
    true,
    false,
  ];
  const multiOk = [
    true,
    true,
    true,
    true,
    true,
    true,
    true,
    true,
    false,
    false,
  ];
  const single = ids.map((id, i) => run(id, singleOk[i]!));
  const multi = ids.map((id, i) => run(id, multiOk[i]!, { latencyMs: 4000 }));
  const cmp = compareModes(single, multi);

  it("pairs cases and runs McNemar on tool choice", () => {
    expect(cmp.cases).toBe(10);
    expect(cmp.mcnemar).toMatchObject({
      b: 6,
      c: 1,
      bothRight: 2,
      bothWrong: 1,
    });
    // P(X >= 6 | Bin(7, 1/2)) = (7 + 1) / 128
    expect(cmp.mcnemar.p).toBeCloseTo(8 / 128, 12);
    expect(cmp.hypothesisSupported).toBe(false);
    expect(cmp.metrics.toolCorrect).toMatchObject({
      single: 0.3,
      multi: 0.8,
    });
    expect(cmp.metrics.toolCorrect.difference).toBeCloseTo(0.5, 12);
    expect(cmp.metrics.toolCorrect.ci.low).toBeGreaterThan(0);
    expect(cmp.latencyS.multi.mean).toBe(4);
  });

  it("ignores cases only one mode ran", () => {
    const extra = compareModes(single, [
      ...multi,
      run("test.only.multi.en", true),
    ]);
    expect(extra.cases).toBe(10);
  });
});

describe("chooseDefaultModel", () => {
  const summary = (
    toolCorrect: number,
    low: number,
    high: number,
    p95: number,
  ): ModeSummary =>
    ({
      perCase: {
        toolCorrect: { hit: 0, of: 0, pct: toolCorrect },
        validFinal: { hit: 0, of: 0, pct: 0.9 },
      },
      toolCorrectCI: { low, high },
      latencyS: { p50: 1, p95, mean: 1 },
    }) as unknown as ModeSummary;

  it("never picks a model whose terms forbid personal data", () => {
    const out = chooseDefaultModel([
      {
        id: "best-but-no",
        personalDataAllowed: false,
        multi: summary(0.95, 0.9, 1, 5),
      },
      {
        id: "allowed",
        personalDataAllowed: true,
        multi: summary(0.7, 0.6, 0.8, 9),
      },
    ]);
    expect(out.chosen).toBe("allowed");
  });

  it("breaks an overlap on p95 latency", () => {
    const out = chooseDefaultModel([
      {
        id: "a",
        personalDataAllowed: true,
        multi: summary(0.85, 0.75, 0.95, 20),
      },
      { id: "b", personalDataAllowed: true, multi: summary(0.8, 0.7, 0.9, 8) },
      { id: "c", personalDataAllowed: true, multi: summary(0.5, 0.4, 0.6, 1) },
    ]);
    expect(out).toMatchObject({ chosen: "b", tied: ["a", "b"] });
  });

  it("says so when no model qualifies", () => {
    expect(
      chooseDefaultModel([
        { id: "x", personalDataAllowed: false, multi: summary(1, 1, 1, 1) },
      ]).chosen,
    ).toBeNull();
  });
});

describe("markdown", () => {
  const file = (mode: "single" | "multi", ok: boolean[]): RunFile => ({
    meta: {
      modelId: "m",
      model: "vendor/m",
      provider: "gemini",
      mode,
      split: "test",
      repeat: 1,
      testSetHash: "f82c60a49e17ef0ea309",
      agentTree: "abc123",
      startedAt: "2026-12-18T10:00:00Z",
      updatedAt: "2026-12-18T11:00:00Z",
      completed: `${String(ok.length)}/${String(ok.length)}`,
    },
    runs: ok.map((o, i) => run(`test.read.c${String(i)}.en`, o)),
  });

  it("writes a run report with every metric and the failed cases", () => {
    const md = runMarkdown(file("multi", [true, false]));
    expect(md).toContain("Правилно избран инструмент | 50,0% (1/2)");
    expect(md).toContain("`test.read.c1.en`");
    expect(md).toContain("пропуснат инструмент за четене");
  });

  it("writes the summary with the test and the model choice", () => {
    const { markdown, data } = summaryMarkdown({
      date: "2026-12-18",
      split: "test",
      models: [
        {
          id: "m",
          label: "Model M",
          personalDataAllowed: true,
          single: file("single", [false, false, true]),
          multi: file("multi", [true, true, true]),
        },
        { id: "n", label: "Model N", personalDataAllowed: false },
      ],
    });
    expect(markdown).toContain("McNemar");
    expect(markdown).toContain("+66,7 пп");
    expect(markdown).toContain("_Липсва прогон: single и multi._");
    expect(markdown).toContain("**Избран: `m`.**");
    expect(data).toHaveProperty("choice.chosen", "m");
  });
});
