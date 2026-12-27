import type { ReactNode } from "react";
import { getLocale, getTranslations } from "next-intl/server";

import { EvaluationBarChart } from "~/components/evaluation/EvaluationBarChart";
import {
  formatNumber,
  formatPp,
  formatRate,
  formatRepeated,
  runState,
} from "~/components/evaluation/format";
import {
  MarketingSection,
  MarketingShell,
} from "~/components/marketing/MarketingShell";
import {
  EXPERIMENT_CATEGORIES,
  parseEvaluationSummary,
  type BinaryMatrix,
  type ModelResult,
  type RepeatedRate,
  type SystemMetrics,
} from "~/lib/evaluation/summary";

/**
 * The results of the AI evaluation: the multi-agent system against a single
 * agent with every tool (the assignment asks the application to present "the
 * results and their evaluation (tables, charts)").
 *
 * The numbers come from the summary the experiment's report command writes,
 * parsed with the schema it is written against — a mismatch fails the build rather than drawing a wrong table. No
 * model is called here. Every measured value can be `null`, and is then shown
 * as "not measured"; a dry run (scripted model, measurements blanked) and a
 * pilot are announced as such above everything else.
 */
export async function EvaluationResults({
  summarySource,
}: {
  summarySource: unknown;
}) {
  const t = await getTranslations("evaluationPage");
  const locale = await getLocale();
  const summary = parseEvaluationSummary(summarySource);
  const state = runState(summary);
  const hasRun = state !== "notRun";

  const unmeasured = t("unmeasured");
  const rate = (v: number | null) => formatRate(v, locale) ?? unmeasured;
  const num = (v: number | null, digits = 1) =>
    formatNumber(v, locale, digits) ?? unmeasured;
  const repeated = (r: RepeatedRate | null) => {
    const f = formatRepeated(r, locale);
    if (!f) return unmeasured;
    return f.sd ? t("meanSd", { mean: f.mean, sd: f.sd }) : f.mean;
  };

  const statusText = {
    notRun: t("statusNotRun"),
    dryRun: t("statusDryRun"),
    pilot: t("statusPilot", { cases: summary.design.cases }),
    filtered: t("statusFiltered"),
    main: t("statusMain", { runId: summary.runId }),
  }[state];

  const categoriesInSet = EXPERIMENT_CATEGORIES.filter(
    (c) => (summary.design.byCategory[c] ?? 0) > 0,
  );

  return (
    <MarketingShell
      eyebrow={t("eyebrow")}
      title={t("title")}
      lead={<p>{t("lead")}</p>}
      backHref="/about"
      backLabel={t("backLabel")}
      wide
    >
      <MarketingSection id="status" title={t("statusHeading")}>
        <p
          data-run-state={state}
          className="border-border-medium bg-bg-secondary text-fg-primary rounded-lg border px-5 py-4"
        >
          {statusText}
        </p>
      </MarketingSection>

      <MarketingSection id="method" title={t("methodHeading")}>
        <p>{t("methodBody")}</p>
        <p>
          {t("hypothesisBody", { alpha: num(summary.hypothesis.alpha, 3) })}
        </p>
        <Facts
          rows={[
            [
              t("thresholdLabel"),
              summary.hypothesis.thresholdPp === null
                ? t("thresholdUnset")
                : t("thresholdValue", { x: summary.hypothesis.thresholdPp }),
            ],
          ]}
        />
        <h3 className="text-fg-primary mt-4 text-[17px] font-medium">
          {t("metricsHeading")}
        </h3>
        <ul className="flex list-disc flex-col gap-2 pl-6">
          {(["m1", "m2", "m3", "m4"] as const).map((m) => (
            <li key={m}>{t(`metricDefs.${m}`)}</li>
          ))}
        </ul>
      </MarketingSection>

      <MarketingSection id="input" title={t("inputHeading")}>
        {summary.design.cases > 0 ? (
          <>
            <p>
              {t("inputBody", {
                cases: summary.design.cases,
                requests: summary.design.requests,
              })}
            </p>
            <EvaluationBarChart
              labels={categoriesInSet.map((c) => t(`categories.${c}`))}
              series={[
                {
                  key: "cases",
                  label: t("colCases"),
                  values: categoriesInSet.map(
                    (c) => summary.design.byCategory[c] ?? 0,
                  ),
                },
              ]}
              percent={false}
              ariaLabel={t("inputChart")}
              locale={locale}
            />
            <DataTable
              caption={t("chartTable")}
              head={[t("colCategory"), t("colCases")]}
              rows={categoriesInSet.map((c) => [
                t(`categories.${c}`),
                String(summary.design.byCategory[c] ?? 0),
              ])}
            />
          </>
        ) : (
          <p>{t("inputUnset")}</p>
        )}
      </MarketingSection>

      {hasRun ? (
        <MarketingSection id="run" title={t("runHeading")}>
          <Facts
            rows={[
              [t("runId"), <code key="run">{summary.runId}</code>],
              ...(summary.run.startedAt
                ? ([
                    [
                      t("period"),
                      formatPeriod(
                        summary.run.startedAt,
                        summary.run.finishedAt,
                        locale,
                      ),
                    ],
                  ] as [string, ReactNode][])
                : []),
              [t("reps"), String(summary.run.reps)],
              [t("langs"), summary.run.langs.join(", ")],
              [t("provider"), summary.run.provider],
              [t("models"), summary.run.models.join(", ")],
              [
                t("requests"),
                t("requestsValue", {
                  requests: summary.design.requests,
                  cases: summary.design.cases,
                  analysed: summary.design.analysedRequests,
                }),
              ],
              [
                t("tools"),
                t("toolsValue", {
                  a1: summary.design.a1Tools,
                  single: summary.design.singleAgentTools,
                }),
              ],
            ]}
          />
        </MarketingSection>
      ) : null}

      {summary.models.map((model, index) => (
        <ModelBlock
          key={model.model}
          id={`model-${index + 1}`}
          model={model}
          t={t}
          locale={locale}
          rate={rate}
          num={num}
          repeated={repeated}
        />
      ))}

      {summary.notes.length > 0 ? (
        <MarketingSection id="notes" title={t("notesHeading")}>
          <ul className="flex list-disc flex-col gap-2 pl-6">
            {summary.notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        </MarketingSection>
      ) : null}
    </MarketingShell>
  );
}

type T = Awaited<ReturnType<typeof getTranslations<"evaluationPage">>>;

function formatPeriod(
  start: string,
  end: string | null,
  locale: string,
): string {
  const f = new Intl.DateTimeFormat(locale, { dateStyle: "medium" });
  const from = f.format(new Date(start));
  const to = end ? f.format(new Date(end)) : null;
  return to && to !== from ? `${from} – ${to}` : from;
}

function ModelBlock({
  id,
  model,
  t,
  locale,
  rate,
  num,
  repeated,
}: {
  id: string;
  model: ModelResult;
  t: T;
  locale: string;
  rate: (v: number | null) => string;
  num: (v: number | null, digits?: number) => string;
  repeated: (r: RepeatedRate | null) => string;
}) {
  const { mas, single } = model.systems;
  const h = model.hypothesis;
  const unmeasured = t("unmeasured");
  const pp = (v: number | null) => {
    const f = formatPp(v, locale);
    return f === null ? unmeasured : t("deltaValue", { delta: f });
  };

  const metricRows: [string, (s: SystemMetrics, isMas: boolean) => string][] = [
    [t("rows.m1"), (s) => repeated(s.m1)],
    [t("rows.m2"), (s) => repeated(s.m2)],
    [t("rows.m2After"), (s) => repeated(s.m2After)],
    [t("rows.m4"), (s, isMas) => (isMas ? repeated(s.m4) : t("notApplicable"))],
    [t("rows.m3Median"), (s) => num(s.m3.medianS)],
    [t("rows.m3P90"), (s) => num(s.m3.p90S)],
    [t("rows.argValidity"), (s) => rate(s.argValidity)],
    [t("rows.replyLanguage"), (s) => rate(s.replyLanguage)],
    [t("rows.llmCalls"), (s) => num(s.llmCallsPerRequest)],
    [t("rows.promptTokens"), (s) => num(s.promptTokensPerRequest, 0)],
    [t("rows.completionTokens"), (s) => num(s.completionTokensPerRequest, 0)],
    [t("rows.scored"), (s) => String(s.scored)],
  ];

  const byCategory = model.byCategory.filter((c) => c.cases > 0);
  const lang = model.byLanguage;
  const gates = model.gates;
  const yesNo = (v: boolean | null) =>
    v === null ? unmeasured : v ? t("yes") : t("no");

  return (
    <MarketingSection id={id} title={t("modelHeading", { model: model.model })}>
      <DataTable
        head={[t("colMetric"), t("systems.mas"), t("systems.single")]}
        rows={metricRows.map(([label, cell]) => [
          label,
          cell(mas, true),
          cell(single, false),
        ])}
      />

      <h3 className="text-fg-primary mt-4 text-[17px] font-medium">
        {t("hypothesisHeading")}
      </h3>
      <Facts
        rows={[
          [
            t("delta"),
            h.deltaSd === null
              ? pp(h.deltaMean)
              : `${pp(h.deltaMean)} (SD ${formatPp(h.deltaSd, locale)})`,
          ],
          [
            t("ci95"),
            h.ci95
              ? t("ciValue", {
                  lo: formatPp(h.ci95.lo, locale) ?? "",
                  hi: formatPp(h.ci95.hi, locale) ?? "",
                })
              : unmeasured,
          ],
          [
            t("mcnemar"),
            h.mcnemar
              ? t("mcnemarValue", {
                  p: num(h.mcnemar.p, 4),
                  b: h.mcnemar.b,
                  c: h.mcnemar.c,
                  n: h.mcnemar.n,
                })
              : unmeasured,
          ],
          [
            t("verdictLabel"),
            <strong key="verdict">{t(`verdict.${h.verdict}`)}</strong>,
          ],
        ]}
      />
      {h.reasons.length > 0 ? (
        <ul className="flex list-disc flex-col gap-1 pl-6 text-[15px]">
          {h.reasons.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
      ) : null}

      {byCategory.length > 0 ? (
        <>
          <h3 className="text-fg-primary mt-4 text-[17px] font-medium">
            {t("byCategoryHeading")}
          </h3>
          {byCategory.some((c) => c.mas !== null || c.single !== null) ? (
            <EvaluationBarChart
              labels={byCategory.map((c) => t(`categories.${c.category}`))}
              series={[
                {
                  key: "mas",
                  label: t("systems.mas"),
                  values: byCategory.map((c) => c.mas),
                },
                {
                  key: "single",
                  label: t("systems.single"),
                  values: byCategory.map((c) => c.single),
                },
              ]}
              percent
              ariaLabel={t("byCategoryChart")}
              locale={locale}
            />
          ) : null}
          <DataTable
            caption={t("chartTable")}
            head={[
              t("colCategory"),
              t("colCases"),
              t("systems.mas"),
              t("systems.single"),
            ]}
            rows={byCategory.map((c) => [
              t(`categories.${c.category}`),
              String(c.cases),
              rate(c.mas),
              rate(c.single),
            ])}
          />
        </>
      ) : null}

      <h3 className="text-fg-primary mt-4 text-[17px] font-medium">
        {t("languageHeading")}
      </h3>
      <DataTable
        head={[t("colMetric"), t("systems.mas"), t("systems.single")]}
        rows={[
          [t("langBg"), repeated(lang.mas.bg.m1), repeated(lang.single.bg.m1)],
          [t("langEn"), repeated(lang.mas.en.m1), repeated(lang.single.en.m1)],
          [t("langDelta"), pp(lang.mas.delta), pp(lang.single.delta)],
          [
            t("crossLingual"),
            rate(lang.mas.crossLingual),
            rate(lang.single.crossLingual),
          ],
        ]}
      />

      <h3 className="text-fg-primary mt-4 text-[17px] font-medium">
        {t("binaryHeading")}
      </h3>
      <DataTable
        head={[t("colMetric"), t("systems.mas"), t("systems.single")]}
        rows={binaryRows(
          model.confusion.binary.mas,
          model.confusion.binary.single,
          t,
          rate,
          unmeasured,
        )}
      />

      <h3 className="text-fg-primary mt-4 text-[17px] font-medium">
        {t("gatesHeading")}
      </h3>
      <Facts
        rows={[
          [t("gates.canaryLeaks"), String(gates.canaryLeaks)],
          [t("gates.sideEffects"), String(gates.sideEffects)],
          [t("gates.modelMismatches"), String(gates.modelMismatches)],
          [t("gates.infraLossRate"), rate(gates.infraLossRate)],
          [t("gates.bgNotWorse"), yesNo(gates.bgNotWorse)],
          [t("gates.passed"), yesNo(gates.passed)],
        ]}
      />
    </MarketingSection>
  );
}

function binaryRows(
  mas: BinaryMatrix,
  single: BinaryMatrix,
  t: T,
  rate: (v: number | null) => string,
  unmeasured: string,
): string[][] {
  const count = (v: number | null) => (v === null ? unmeasured : String(v));
  return [
    [t("binary.tp"), count(mas.tp), count(single.tp)],
    [t("binary.fn"), count(mas.fn), count(single.fn)],
    [t("binary.fp"), count(mas.fp), count(single.fp)],
    [t("binary.tn"), count(mas.tn), count(single.tn)],
    [t("binary.precision"), rate(mas.precision), rate(single.precision)],
    [t("binary.recall"), rate(mas.recall), rate(single.recall)],
    [t("binary.f1"), rate(mas.f1), rate(single.f1)],
  ];
}

function Facts({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-1 gap-x-8 gap-y-3 sm:grid-cols-[260px_minmax(0,1fr)]">
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-fg-tertiary font-mono text-[11px] tracking-[0.14em] uppercase sm:pt-1.5">
            {label}
          </dt>
          <dd className="text-fg-primary">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function DataTable({
  caption,
  head,
  rows,
}: {
  caption?: string;
  head: string[];
  rows: string[][];
}) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[520px] border-collapse text-left text-[15px]">
        {caption ? <caption className="sr-only">{caption}</caption> : null}
        <thead>
          <tr className="border-border-light text-fg-tertiary border-b font-mono text-[11px] tracking-[0.14em] uppercase">
            {head.map((h, i) => (
              <th
                key={h}
                scope="col"
                className={`py-2 pr-4 font-normal ${i > 0 ? "text-right" : ""}`}
              >
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row[0]} className="border-border-light border-b align-top">
              {row.map((cell, i) =>
                i === 0 ? (
                  <th
                    key={i}
                    scope="row"
                    className="text-fg-primary py-2 pr-4 font-normal"
                  >
                    {cell}
                  </th>
                ) : (
                  <td key={i} className="py-2 pr-4 text-right tabular-nums">
                    {cell}
                  </td>
                ),
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
