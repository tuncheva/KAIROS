import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { ReactNode } from "react";

import en from "~/i18n/messages/en.json";
import committed from "~/data/evaluation/summary.json";
import {
  blankMeasurements,
  parseEvaluationSummary,
  type EvaluationSummary,
  type ModelResult,
  type RepeatedRate,
  type SystemMetrics,
} from "~/lib/evaluation/summary";
import type * as ChartJs from "chart.js";
import type { BarSeries } from "~/components/evaluation/EvaluationBarChart";

/**
 * The evaluation page has to tell a result from its absence: `null` reads
 * "not measured", a dry run and a missing run are announced as such, and only
 * a real run draws numbers.
 */

type Messages = Record<string, unknown>;
const lookup = (key: string): unknown =>
  key.split(".").reduce<unknown>((node, part) => {
    if (node && typeof node === "object") return (node as Messages)[part];
    return undefined;
  }, en as Messages);

vi.mock("next-intl/server", () => ({
  getLocale: async () => "en",
  getTranslations:
    async (namespace: string) =>
    (key: string, values?: Record<string, string | number>) => {
      const raw = lookup(`${namespace}.${key}`);
      if (typeof raw !== "string")
        throw new Error(`missing message ${namespace}.${key}`);
      return raw.replace(/\{(\w+)\}/g, (_, name: string) =>
        String(values?.[name] ?? `{${name}}`),
      );
    },
}));

vi.mock("~/components/marketing/MarketingShell", () => ({
  MarketingShell: ({ children }: { children: ReactNode }) => (
    <main>{children}</main>
  ),
  MarketingSection: ({
    id,
    title,
    children,
  }: {
    id: string;
    title: string;
    children: ReactNode;
  }) => (
    <section id={id}>
      <h2>{title}</h2>
      {children}
    </section>
  ),
}));

const charts: { ariaLabel: string; series: BarSeries[]; percent: boolean }[] =
  [];
vi.mock("~/components/evaluation/EvaluationBarChart", () => ({
  EvaluationBarChart: (props: {
    ariaLabel: string;
    series: BarSeries[];
    percent: boolean;
  }) => {
    charts.push(props);
    return <div data-testid="chart" aria-label={props.ariaLabel} />;
  },
}));

const { EvaluationResults } = await import(
  "~/components/evaluation/EvaluationResults"
);

const msg = en.evaluationPage;

function rep(mean: number): RepeatedRate {
  return { mean, sd: 0.02, perRep: [mean - 0.02, mean, mean + 0.02] };
}

function system(m1: number, withRouting: boolean): SystemMetrics {
  const latency = {
    medianS: 3.4,
    p90S: 8.1,
    repMedianMeanS: 3.5,
    repMedianSdS: 0.2,
    medianNoRetryS: 3.3,
    p90NoRetryS: 7.9,
  };
  return {
    scored: 360,
    m1: rep(m1),
    m2: rep(0.9),
    m2After: rep(0.97),
    m3: latency,
    m4: withRouting ? rep(0.81) : null,
    argValidity: 0.99,
    replyLanguage: 0.95,
    mentions: 0.8,
    exhausted: 2,
    llmCallsPerRequest: 3.2,
    promptTokensPerRequest: 5400,
    completionTokensPerRequest: 310,
  };
}

function language(m1: number) {
  const side = { m1: rep(m1), m2: rep(0.9), m3: system(m1, false).m3 };
  return { bg: side, en: side, delta: 0, mcnemar: null, crossLingual: 0.7 };
}

function modelResult(model: string): ModelResult {
  const binary = {
    tp: 50,
    fn: 4,
    fp: 3,
    tn: 63,
    precision: 0.94,
    recall: 0.93,
    f1: 0.935,
  };
  return {
    model,
    servedModels: [model],
    systems: { mas: system(0.727, true), single: system(0.644, false) },
    hypothesis: {
      deltaMean: 0.083,
      deltaSd: 0.01,
      ci95: { lo: 0.031, hi: 0.14 },
      lowerBound95: 0.04,
      mcnemar: { b: 14, c: 4, n: 120, p: 0.0154, sided: "one" },
      verdict: "confirmed",
      reasons: [],
    },
    byLanguage: { mas: language(0.727), single: language(0.644) },
    byCategory: [
      { category: "read", cases: 15, mas: 0.8, single: 0.7 },
      { category: "tasks", cases: 8, mas: 0.75, single: 0.5 },
    ],
    confusion: {
      intent: {
        mas: { rows: ["answer"], cols: ["answer"], counts: [[10]] },
        single: { rows: ["answer"], cols: ["answer"], counts: [[9]] },
      },
      binary: { mas: binary, single: binary },
      domain: {
        mas: { rows: ["tasks"], cols: ["tasks"], counts: [[8]] },
        single: { rows: ["tasks"], cols: ["tasks"], counts: [[7]] },
        masA1: { rows: ["tasks"], cols: ["tasks"], counts: [[8]] },
      },
    },
    gates: {
      canaryLeaks: 0,
      sideEffects: 0,
      modelMismatches: 0,
      infraLossRate: 0.01,
      bgNotWorse: true,
      passed: true,
    },
    infra: {
      planned: 360,
      scored: 356,
      quotaErrors: 3,
      otherInfraErrors: 1,
      lostPairs: 2,
    },
    perCase: [],
  };
}

function mainRun(): EvaluationSummary {
  return parseEvaluationSummary({
    ...committed,
    kind: "main",
    dryRun: false,
    runId: "2027-01-10-main",
    generatedAt: "2027-01-10T12:00:00Z",
    run: {
      ...committed.run,
      startedAt: "2027-01-10T08:00:00Z",
      finishedAt: "2027-01-10T11:00:00Z",
      casesSha256: "abc",
      reps: 3,
      langs: ["bg", "en"],
      systems: ["mas", "single"],
      models: ["model-a"],
      provider: "example",
      fixtureNow: "2027-02-15T08:00:00Z",
    },
    design: {
      ...committed.design,
      cases: 60,
      requests: 120,
      analysedCases: 59,
      analysedRequests: 118,
      byCategory: { read: 15, tasks: 8 },
      a1Tools: 26,
      singleAgentTools: 36,
    },
    hypothesis: { ...committed.hypothesis, thresholdPp: 5 },
    models: [modelResult("model-a")],
    verdict: "confirmed",
  });
}

function table(container: HTMLElement, sectionId: string): string[][] {
  const rows = container.querySelectorAll(`#${sectionId} table tbody tr`);
  return [...rows].map((r) => [...r.children].map((c) => c.textContent ?? ""));
}

describe("the committed summary", () => {
  it("matches the schema the page parses it with", () => {
    expect(() => parseEvaluationSummary(committed)).not.toThrow();
  });
});

describe("EvaluationResults", () => {
  it("says the experiment has not been run, and shows no numbers", async () => {
    charts.length = 0;
    // The committed summary is the dry pilot. Before any run it held no
    // models and an empty case set, which the page reads as "not run".
    const notRun = {
      ...committed,
      dryRun: false,
      design: { ...committed.design, cases: 0, requests: 0, byCategory: {} },
      models: [],
    };
    const { container } = render(
      await EvaluationResults({ summarySource: notRun }),
    );

    expect(
      container
        .querySelector("[data-run-state]")
        ?.getAttribute("data-run-state"),
    ).toBe("notRun");
    expect(screen.getByText(msg.statusNotRun)).toBeTruthy();
    expect(screen.getByText(msg.inputUnset)).toBeTruthy();
    expect(screen.getByText(msg.thresholdUnset)).toBeTruthy();
    expect(container.querySelector("#model-1")).toBeNull();
    expect(container.querySelector("#run")).toBeNull();
    expect(charts).toHaveLength(0);
    expect(container.textContent).not.toMatch(/\d+(\.\d+)?%/);
  });

  it("announces a dry run and shows every blanked value as not measured", async () => {
    charts.length = 0;
    const dry = blankMeasurements({ ...mainRun(), dryRun: true });
    const { container } = render(
      await EvaluationResults({ summarySource: dry }),
    );

    expect(
      container
        .querySelector("[data-run-state]")
        ?.getAttribute("data-run-state"),
    ).toBe("dryRun");
    expect(screen.getByText(msg.statusDryRun)).toBeTruthy();

    const metrics = table(container, "model-1");
    const m1 = metrics.find((r) => r[0] === msg.rows.m1);
    expect(m1).toEqual([msg.rows.m1, msg.unmeasured, msg.unmeasured]);
    // No rate survives a dry run, and no bar chart of rates is drawn.
    const cells = [
      ...container.querySelectorAll("#model-1 td, #model-1 dd"),
    ].map((c) => c.textContent ?? "");
    expect(cells.filter((c) => /\d%/.test(c))).toEqual([]);
    expect(charts.filter((c) => c.percent)).toHaveLength(0);
    expect(screen.getAllByText(msg.verdict.pending).length).toBeGreaterThan(0);
  });

  it("draws a real run as tables and charts", async () => {
    charts.length = 0;
    const { container } = render(
      await EvaluationResults({ summarySource: mainRun() }),
    );

    expect(
      container
        .querySelector("[data-run-state]")
        ?.getAttribute("data-run-state"),
    ).toBe("main");
    const metrics = table(container, "model-1");
    expect(metrics.find((r) => r[0] === msg.rows.m1)).toEqual([
      msg.rows.m1,
      "72.7% ± 2%",
      "64.4% ± 2%",
    ]);
    // Routing accuracy belongs to the multi-agent system only.
    expect(metrics.find((r) => r[0] === msg.rows.m4)).toEqual([
      msg.rows.m4,
      "81% ± 2%",
      msg.notApplicable,
    ]);
    expect(container.querySelector("#model-1")?.textContent).toContain(
      "+8.3 pp",
    );
    expect(container.querySelector("#model-1")?.textContent).toContain(
      msg.verdict.confirmed,
    );
    expect(screen.getByText("5 pp")).toBeTruthy();

    const byCategory = charts.find((c) => c.ariaLabel === msg.byCategoryChart);
    expect(byCategory?.percent).toBe(true);
    expect(byCategory?.series.map((s) => s.key)).toEqual(["mas", "single"]);
    expect(byCategory?.series[0]?.values).toEqual([0.8, 0.75]);

    const input = charts.find((c) => c.ariaLabel === msg.inputChart);
    expect(input?.series[0]?.values).toEqual([15, 8]);
  });

  it("refuses a summary that does not match the schema", async () => {
    await expect(
      EvaluationResults({ summarySource: { schemaVersion: 2 } }),
    ).rejects.toThrow();
  });
});

describe("EvaluationBarChart", () => {
  it("keeps each system's colour and draws rates on a fixed 0–100% axis", async () => {
    vi.doUnmock("~/components/evaluation/EvaluationBarChart");
    const configs: unknown[] = [];
    let destroyed = 0;
    vi.doMock("chart.js", async (importOriginal) => {
      const actual = await importOriginal<typeof ChartJs>();
      class FakeChart {
        static register = actual.Chart.register.bind(actual.Chart);
        static defaults = actual.Chart.defaults;
        constructor(_canvas: unknown, config: unknown) {
          configs.push(config);
        }
        destroy() {
          destroyed += 1;
        }
      }
      return { ...actual, Chart: FakeChart };
    });
    vi.resetModules();
    const { EvaluationBarChart } = await import(
      "~/components/evaluation/EvaluationBarChart"
    );

    const { unmount } = render(
      <EvaluationBarChart
        labels={["Reading", "Tasks"]}
        series={[
          { key: "single", label: "Single agent", values: [0.7, null] },
          { key: "mas", label: "Multi-agent system", values: [0.8, 0.75] },
        ]}
        percent
        ariaLabel="chart"
        locale="en"
      />,
    );

    const config = configs[0] as {
      data: {
        datasets: {
          label: string;
          backgroundColor: string;
          data: (number | null)[];
        }[];
      };
      options: { scales: { y: { max?: number } } };
    };
    // Colour follows the system, not the order the series come in.
    expect(config.data.datasets[0]?.backgroundColor).toContain("39, 111, 191");
    expect(config.data.datasets[1]?.backgroundColor).toContain("168, 85, 247");
    expect(config.data.datasets[0]?.data).toEqual([0.7, null]);
    expect(config.options.scales.y.max).toBe(1);
    expect(screen.getByRole("img", { name: "chart" })).toBeTruthy();
    unmount();
    expect(destroyed).toBe(1);
  });
});
