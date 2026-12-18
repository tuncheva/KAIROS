/**
 * From runs to results: one mode's summary, the paired single-vs-multi
 * comparison, the default-model rule, and the Markdown the thesis reads.
 *
 * Pure: it takes the JSON a comparison run writes (`compare.live.test.ts`) and
 * returns numbers and text, so the summary script and the unit tests share it
 * and a report can be rebuilt from stored runs at any time. Headline numbers
 * are per case (the majority of a case's repeats), not per run, so a case run
 * three times weighs the same as a case run once. The definitions are fixed in
 * `docs/diploma/evals/protocol.md`.
 */

import {
  FAILURE_LABELS,
  type FailureClass,
  type Mode,
  type TurnObservation,
  type TurnScore,
} from "./scoring";
import {
  bootstrapShare,
  discordant,
  majority,
  mcnemarExactOneSided,
  mean,
  overlaps,
  pairedBootstrap,
  percentile,
  type Interval,
} from "./stats";

/** Significance level of the hypothesis test, fixed in the protocol. */
export const ALPHA = 0.05;

// ---------------------------------------------------------------------------
// What a run stores
// ---------------------------------------------------------------------------

export interface CaseRun {
  id: string;
  pair?: string;
  lang: "bg" | "en" | "other";
  split: "dev" | "test" | "demo";
  category: string;
  /** 0-based repeat index. */
  repeat: number;
  expected: string;
  actual: string;
  observation: TurnObservation;
  score: TurnScore;
  latencyMs: number;
  calls: number;
  promptTokens: number;
  completionTokens: number;
  byPurpose: Record<string, number>;
  servedModels: string[];
  finalRepairs: number;
  specialists?: Array<{
    agent: string;
    ok: boolean;
    repairCount: number;
    error?: string;
  }>;
  draftCalls?: Array<{ domain: string; ok: boolean }>;
  /** The final reply, kept only for failed runs, truncated. */
  raw?: string;
}

export interface RunMeta {
  /** The id in `models.json`. */
  modelId: string;
  model: string;
  provider: string | null;
  mode: Mode;
  split: "dev" | "test" | "all" | "demo";
  repeat: number;
  /** `test-split.lock.json`'s hash at the time of the run. */
  testSetHash: string;
  /** Git tree of `src/server/llm`, with `-dirty` when it had local changes. */
  agentTree: string;
  /** The commit the run started on (short hash). */
  commit?: string;
  /** sha256 of `docs/diploma/evals/protocol.md` the run was started under. */
  protocolHash?: string;
  startedAt: string;
  updatedAt: string;
  /** `done/total` runs. */
  completed: string;
}

export interface RunFile {
  meta: RunMeta;
  runs: CaseRun[];
}

// ---------------------------------------------------------------------------
// One mode
// ---------------------------------------------------------------------------

export interface Rate {
  hit: number;
  of: number;
  pct: number;
}

const rate = (values: readonly boolean[]): Rate => {
  const hit = values.filter(Boolean).length;
  return {
    hit,
    of: values.length,
    pct: values.length ? hit / values.length : 0,
  };
};

export const METRICS = [
  "toolCorrect",
  "toolExact",
  "routing",
  "validFirstPass",
  "validFinal",
] as const;
export type Metric = (typeof METRICS)[number];

export const METRIC_LABELS: Record<Metric, string> = {
  toolCorrect: "Правилно избран инструмент",
  toolExact: "Точно съвпадение на действията",
  routing: "Точност на маршрутизирането",
  validFirstPass: "Валиден структуриран изход, от първия път",
  validFinal: "Валиден структуриран изход, след поправка",
};

/** A case's outcome: the majority of its repeats, per metric. */
export interface CaseOutcome {
  id: string;
  pair?: string;
  lang: CaseRun["lang"];
  category: string;
  repeats: number;
  metrics: Record<Metric, boolean>;
  /** Every repeat agreed on `toolCorrect`. */
  consistent: boolean;
}

export function caseOutcomes(runs: readonly CaseRun[]): CaseOutcome[] {
  const byId = new Map<string, CaseRun[]>();
  for (const r of runs) byId.set(r.id, [...(byId.get(r.id) ?? []), r]);
  return [...byId.values()]
    .map((rs) => {
      const first = rs[0]!;
      const metrics = Object.fromEntries(
        METRICS.map((m) => [m, majority(rs.map((r) => r.score[m]))]),
      ) as Record<Metric, boolean>;
      const tool = rs.map((r) => r.score.toolCorrect);
      return {
        id: first.id,
        pair: first.pair,
        lang: first.lang,
        category: first.category,
        repeats: rs.length,
        metrics,
        consistent: tool.every((t) => t === tool[0]),
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

export interface ModeSummary {
  runs: number;
  cases: number;
  /** Per case, majority of repeats. The headline. */
  perCase: Record<Metric, Rate>;
  /** Per run, for reference. */
  perRun: Record<Metric, Rate>;
  toolCorrectCI: Interval;
  latencyS: { p50: number; p95: number; mean: number };
  meanCalls: number;
  meanTokens: number;
  byLang: Record<"bg" | "en", { toolCorrect: Rate; routing: Rate }>;
  /**
   * On EN/BG pairs where both halves ran: EN share minus BG share of
   * `toolCorrect`, and the pairs only one language got right.
   */
  pairGap: { pairs: number; enOnly: number; bgOnly: number; gap: number };
  byCategory: Record<string, Rate>;
  failures: Partial<Record<FailureClass, number>>;
  consistency: Rate;
  modelErrors: number;
  servedModels: string[];
}

export function summarizeMode(runs: readonly CaseRun[]): ModeSummary {
  const outcomes = caseOutcomes(runs);
  const perCase = Object.fromEntries(
    METRICS.map((m) => [m, rate(outcomes.map((o) => o.metrics[m]))]),
  ) as Record<Metric, Rate>;
  const perRun = Object.fromEntries(
    METRICS.map((m) => [m, rate(runs.map((r) => r.score[m]))]),
  ) as Record<Metric, Rate>;

  const lang = (l: "bg" | "en") => {
    const os = outcomes.filter((o) => o.lang === l);
    return {
      toolCorrect: rate(os.map((o) => o.metrics.toolCorrect)),
      routing: rate(os.map((o) => o.metrics.routing)),
    };
  };

  const pairs = new Map<string, Partial<Record<"bg" | "en", boolean>>>();
  for (const o of outcomes) {
    if (!o.pair || (o.lang !== "bg" && o.lang !== "en")) continue;
    pairs.set(o.pair, {
      ...pairs.get(o.pair),
      [o.lang]: o.metrics.toolCorrect,
    });
  }
  const complete = [...pairs.values()].filter(
    (p): p is Record<"bg" | "en", boolean> =>
      p.bg !== undefined && p.en !== undefined,
  );
  const enShare = rate(complete.map((p) => p.en)).pct;
  const bgShare = rate(complete.map((p) => p.bg)).pct;

  const categories = [...new Set(outcomes.map((o) => o.category))].sort();
  const failures: Partial<Record<FailureClass, number>> = {};
  for (const r of runs) {
    if (r.score.failure)
      failures[r.score.failure] = (failures[r.score.failure] ?? 0) + 1;
  }
  const latencies = runs.map((r) => r.latencyMs / 1000);

  return {
    runs: runs.length,
    cases: outcomes.length,
    perCase,
    perRun,
    toolCorrectCI: bootstrapShare(outcomes.map((o) => o.metrics.toolCorrect)),
    latencyS: {
      p50: percentile(latencies, 50),
      p95: percentile(latencies, 95),
      mean: mean(latencies),
    },
    meanCalls: mean(runs.map((r) => r.calls)),
    meanTokens: mean(runs.map((r) => r.promptTokens + r.completionTokens)),
    byLang: { bg: lang("bg"), en: lang("en") },
    pairGap: {
      pairs: complete.length,
      enOnly: complete.filter((p) => p.en && !p.bg).length,
      bgOnly: complete.filter((p) => p.bg && !p.en).length,
      gap: enShare - bgShare,
    },
    byCategory: Object.fromEntries(
      categories.map((c) => [
        c,
        rate(
          outcomes
            .filter((o) => o.category === c)
            .map((o) => o.metrics.toolCorrect),
        ),
      ]),
    ),
    failures,
    consistency: rate(outcomes.map((o) => o.consistent)),
    modelErrors: runs.filter((r) => r.score.failure === "model_error").length,
    servedModels: [...new Set(runs.flatMap((r) => r.servedModels))].sort(),
  };
}

// ---------------------------------------------------------------------------
// Single against multi
// ---------------------------------------------------------------------------

export interface ModeComparison {
  /** Cases both modes ran, the pairs every number below is computed on. */
  cases: number;
  metrics: Record<
    Metric,
    { single: number; multi: number; difference: number; ci: Interval }
  >;
  /** On `toolCorrect`: b = only multi right, c = only single right. */
  mcnemar: {
    b: number;
    c: number;
    bothRight: number;
    bothWrong: number;
    p: number;
  };
  hypothesisSupported: boolean;
  latencyS: {
    single: { mean: number; p95: number };
    multi: { mean: number; p95: number };
  };
}

export function compareModes(
  single: readonly CaseRun[],
  multi: readonly CaseRun[],
): ModeComparison {
  const s = new Map(caseOutcomes(single).map((o) => [o.id, o]));
  const m = new Map(caseOutcomes(multi).map((o) => [o.id, o]));
  const ids = [...s.keys()].filter((id) => m.has(id)).sort();

  const vectors = (metric: Metric) => ({
    a: ids.map((id) => s.get(id)!.metrics[metric]),
    b: ids.map((id) => m.get(id)!.metrics[metric]),
  });

  const metrics = Object.fromEntries(
    METRICS.map((metric) => {
      const { a, b } = vectors(metric);
      const single = rate(a).pct;
      const multiShare = rate(b).pct;
      return [
        metric,
        {
          single,
          multi: multiShare,
          difference: multiShare - single,
          ci: pairedBootstrap(a, b).difference,
        },
      ];
    }),
  ) as ModeComparison["metrics"];

  const { a, b } = vectors("toolCorrect");
  const d = discordant(a, b);
  const p = mcnemarExactOneSided(d.b, d.c);

  const lat = (runs: readonly CaseRun[]) => {
    const v = runs
      .filter((r) => ids.includes(r.id))
      .map((r) => r.latencyMs / 1000);
    return { mean: mean(v), p95: percentile(v, 95) };
  };

  return {
    cases: ids.length,
    metrics,
    mcnemar: { ...d, p },
    hypothesisSupported: ids.length > 0 && p < ALPHA,
    latencyS: { single: lat(single), multi: lat(multi) },
  };
}

// ---------------------------------------------------------------------------
// The default model
// ---------------------------------------------------------------------------

export interface ModelEntry {
  id: string;
  personalDataAllowed: boolean;
  multi: ModeSummary;
}

/**
 * The rule fixed before any test run (plan WP3.6): among models whose terms
 * allow real personal data, the highest per-case `toolCorrect` in multi mode
 * on the test set wins. Models whose interval overlaps the leader's count as
 * tied; among them the lower p95 latency wins, then the higher validity after
 * repair, then the id, so the choice is never left open.
 */
export function chooseDefaultModel(entries: readonly ModelEntry[]): {
  chosen: string | null;
  tied: string[];
  reason: string;
} {
  const allowed = entries.filter((e) => e.personalDataAllowed);
  if (allowed.length === 0) {
    return {
      chosen: null,
      tied: [],
      reason:
        "Нито един от сравнените модели няма условия, които позволяват лични данни.",
    };
  }
  const byScore = [...allowed].sort(
    (x, y) => y.multi.perCase.toolCorrect.pct - x.multi.perCase.toolCorrect.pct,
  );
  const leader = byScore[0]!;
  const tied = byScore.filter((e) =>
    overlaps(e.multi.toolCorrectCI, leader.multi.toolCorrectCI),
  );
  const chosen = [...tied].sort(
    (x, y) =>
      x.multi.latencyS.p95 - y.multi.latencyS.p95 ||
      y.multi.perCase.validFinal.pct - x.multi.perCase.validFinal.pct ||
      x.id.localeCompare(y.id),
  )[0]!;
  const reason =
    tied.length === 1
      ? `Най-висок дял правилно избран инструмент в режим multi (${pct(chosen.multi.perCase.toolCorrect.pct)}), без припокриване на интервалите с другите модели.`
      : `Интервалите на ${tied.map((t) => t.id).join(", ")} се припокриват; решава по-ниското p95 време (${sec(chosen.multi.latencyS.p95)}), после валидният изход след поправка.`;
  return { chosen: chosen.id, tied: tied.map((t) => t.id), reason };
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

export const pct = (x: number) => `${(x * 100).toFixed(1).replace(".", ",")}%`;
export const pp = (x: number) =>
  `${x >= 0 ? "+" : "−"}${Math.abs(x * 100)
    .toFixed(1)
    .replace(".", ",")} пп`;
export const sec = (x: number) => `${x.toFixed(1).replace(".", ",")} s`;
const ci = (i: Interval) => `[${pct(i.low)}; ${pct(i.high)}]`;
const ciPp = (i: Interval) => `[${pp(i.low)}; ${pp(i.high)}]`;
const rateText = (r: Rate) =>
  `${pct(r.pct)} (${String(r.hit)}/${String(r.of)})`;
const pValue = (p: number) =>
  p < 0.001 ? "< 0,001" : p.toFixed(3).replace(".", ",");

const MODE_LABEL: Record<Mode, string> = {
  single: "единичен агент (базов)",
  multi: "мултиагентна система",
};

/** The report for one run file: one model, one mode, one split. */
export function runMarkdown(file: RunFile): string {
  const { meta, runs } = file;
  const s = summarizeMode(runs);
  const failed = caseOutcomes(runs).filter((o) => !o.metrics.toolCorrect);
  const lastFailure = (id: string) =>
    runs.filter((r) => r.id === id && r.score.failure).at(-1);
  const total = Number(meta.completed.split("/")[1] ?? runs.length);
  return [
    `# Сравнителна оценка — ${meta.modelId}, ${MODE_LABEL[meta.mode]}, ${meta.split}`,
    "",
    `Модел: \`${meta.model}\` · доставчик: ${meta.provider ?? "—"} · повторения: ${String(meta.repeat)} · случаи: ${String(s.cases)} · ходове: ${meta.completed}`,
    `Commit: \`${meta.commit ?? "—"}\` · код на агентите: \`${meta.agentTree}\` · test множество: \`${meta.testSetHash.slice(0, 12)}\` · протокол: \`${(meta.protocolHash ?? "—").slice(0, 12)}\` · от ${meta.startedAt.slice(0, 10)} до ${meta.updatedAt.slice(0, 10)}`,
    ...(runs.length < total
      ? ["", `_Непълен прогон: ${meta.completed} хода._`]
      : []),
    "",
    "| Метрика | На случай (мнозинство) | На ход |",
    "|---|---:|---:|",
    ...METRICS.map(
      (m) =>
        `| ${METRIC_LABELS[m]} | ${rateText(s.perCase[m])} | ${rateText(s.perRun[m])} |`,
    ),
    `| 95% ДИ, правилен инструмент | ${ci(s.toolCorrectCI)} | |`,
    `| Време p50 / p95 / средно | ${sec(s.latencyS.p50)} / ${sec(s.latencyS.p95)} / ${sec(s.latencyS.mean)} | |`,
    `| Извиквания на модела на ход (средно) | ${s.meanCalls.toFixed(1).replace(".", ",")} | |`,
    `| Токени на ход (средно) | ${String(Math.round(s.meanTokens))} | |`,
    `| Еднакъв резултат във всички повторения | ${rateText(s.consistency)} | |`,
    `| Грешки на модела | ${String(s.modelErrors)} | |`,
    "",
    "## По език",
    "",
    "| Език | Правилен инструмент | Маршрутизиране |",
    "|---|---:|---:|",
    `| Български | ${rateText(s.byLang.bg.toolCorrect)} | ${rateText(s.byLang.bg.routing)} |`,
    `| Английски | ${rateText(s.byLang.en.toolCorrect)} | ${rateText(s.byLang.en.routing)} |`,
    "",
    `Двойки EN/BG: ${String(s.pairGap.pairs)}; разлика EN − BG: ${pp(s.pairGap.gap)}; вярно само на английски: ${String(s.pairGap.enOnly)}, само на български: ${String(s.pairGap.bgOnly)}.`,
    "",
    "## По категория",
    "",
    "| Категория | Правилен инструмент |",
    "|---|---:|",
    ...Object.entries(s.byCategory).map(
      ([c, r]) => `| ${c} | ${rateText(r)} |`,
    ),
    "",
    "## Видове грешки (на ход)",
    "",
    ...failureLines(s.failures),
    "",
    "## Грешни случаи",
    "",
    ...(failed.length === 0
      ? ["Няма."]
      : [
          "| Случай | Очаквано | Получено | Грешка |",
          "|---|---|---|---|",
          ...failed.map((o) => {
            const r = lastFailure(o.id);
            return `| \`${o.id}\` | ${r?.expected ?? ""} | ${r?.actual ?? ""} | ${r?.score.failure ? FAILURE_LABELS[r.score.failure] : ""} |`;
          }),
        ]),
    "",
  ].join("\n");
}

function failureLines(
  failures: Partial<Record<FailureClass, number>>,
): string[] {
  const entries = Object.entries(failures).sort((a, b) => b[1] - a[1]);
  if (entries.length === 0) return ["Няма."];
  return [
    "| Вид | Ходове |",
    "|---|---:|",
    ...entries.map(
      ([k, n]) => `| ${FAILURE_LABELS[k as FailureClass]} | ${String(n)} |`,
    ),
  ];
}

export interface SummaryModel {
  id: string;
  label: string;
  personalDataAllowed: boolean;
  single?: RunFile;
  multi?: RunFile;
}

/** The summary across models: the thesis' Chapter 4 table, test, and model choice. */
export function summaryMarkdown(input: {
  date: string;
  split: string;
  models: SummaryModel[];
}): { markdown: string; data: unknown } {
  const lines: string[] = [
    `# Сравнение: единичен агент срещу мултиагентна система — ${input.date}`,
    "",
    `Множество: \`${input.split}\`. Числата са на случай (мнозинство от повторенията). Дефинициите са в [protocol.md](protocol.md).`,
    "",
  ];
  const data: Record<string, unknown> = {};
  const entries: ModelEntry[] = [];

  for (const m of input.models) {
    const single = m.single ? summarizeMode(m.single.runs) : undefined;
    const multi = m.multi ? summarizeMode(m.multi.runs) : undefined;
    const cmp =
      m.single && m.multi
        ? compareModes(m.single.runs, m.multi.runs)
        : undefined;
    data[m.id] = { single, multi, comparison: cmp };
    if (multi)
      entries.push({
        id: m.id,
        personalDataAllowed: m.personalDataAllowed,
        multi,
      });

    lines.push(`## ${m.label} (\`${m.id}\`)`, "");
    if (!single || !multi || !cmp) {
      lines.push(
        `_Липсва прогон: ${!single ? "single" : ""}${!single && !multi ? " и " : ""}${!multi ? "multi" : ""}._`,
        "",
      );
      continue;
    }
    lines.push(
      `Сдвоени случаи: ${String(cmp.cases)}.`,
      "",
      "| Метрика | Единичен агент | Мултиагентна | Разлика | 95% ДИ на разликата |",
      "|---|---:|---:|---:|---|",
      ...METRICS.map((k) => {
        const r = cmp.metrics[k];
        return `| ${METRIC_LABELS[k]} | ${pct(r.single)} | ${pct(r.multi)} | ${pp(r.difference)} | ${ciPp(r.ci)} |`;
      }),
      `| Време, средно | ${sec(cmp.latencyS.single.mean)} | ${sec(cmp.latencyS.multi.mean)} | | |`,
      `| Време, p95 | ${sec(cmp.latencyS.single.p95)} | ${sec(cmp.latencyS.multi.p95)} | | |`,
      `| Извиквания на модела на ход | ${single.meanCalls.toFixed(1).replace(".", ",")} | ${multi.meanCalls.toFixed(1).replace(".", ",")} | | |`,
      "",
      `**Хипотеза** (мултиагентната система избира правилния инструмент по-често): точен тест на McNemar, едностранен, α = 0,05. Само мултиагентната е права в ${String(cmp.mcnemar.b)} случая, само единичният агент — в ${String(cmp.mcnemar.c)}; p = ${pValue(cmp.mcnemar.p)}. ${cmp.hypothesisSupported ? "Хипотезата се потвърждава." : "Хипотезата не се потвърждава при това ниво на значимост."}`,
      "",
      `Езикова разлика (EN − BG, правилен инструмент, по двойки): единичен агент ${pp(single.pairGap.gap)}, мултиагентна ${pp(multi.pairGap.gap)}.`,
      "",
      "| Вид грешка (на ход) | Единичен агент | Мултиагентна |",
      "|---|---:|---:|",
      ...(Object.keys(FAILURE_LABELS) as FailureClass[])
        .filter((k) => (single.failures[k] ?? 0) + (multi.failures[k] ?? 0) > 0)
        .map(
          (k) =>
            `| ${FAILURE_LABELS[k]} | ${String(single.failures[k] ?? 0)} | ${String(multi.failures[k] ?? 0)} |`,
        ),
      "",
    );
  }

  if (entries.length > 0) {
    const choice = chooseDefaultModel(entries);
    data.choice = choice;
    lines.push(
      "## Модел по подразбиране",
      "",
      "| Модел | Лични данни | Правилен инструмент (multi) | 95% ДИ | p95 | Валиден изход след поправка |",
      "|---|---|---:|---|---:|---:|",
      ...entries.map(
        (e) =>
          `| \`${e.id}\` | ${e.personalDataAllowed ? "да" : "не"} | ${pct(e.multi.perCase.toolCorrect.pct)} | ${ci(e.multi.toolCorrectCI)} | ${sec(e.multi.latencyS.p95)} | ${pct(e.multi.perCase.validFinal.pct)} |`,
      ),
      "",
      choice.chosen
        ? `**Избран: \`${choice.chosen}\`.** ${choice.reason}`
        : `**Не е избран модел.** ${choice.reason}`,
      "",
    );
  }

  return { markdown: lines.join("\n"), data };
}
