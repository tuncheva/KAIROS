/**
 * Raw records → `summary.json` and `report.md` (spec §7, §12.1).
 *
 * Every number is recomputed from the stored traces: the record's `score` is
 * ignored and `scoreRequest` runs again, so a fix to the scorer needs no new
 * model calls. No server imports: this runs under tsx, without a database.
 *
 * Pairing (spec §5): a request (case, language, repetition) counts only when
 * both systems have an `ok` final record for it; otherwise it is dropped from
 * both and counted as a lost pair.
 */

import {
  EVALUATION_SUMMARY_VERSION,
  EXPECTED_INTENTS,
  EXPERIMENT_CATEGORIES,
  PREDICTED_DOMAINS,
  PREDICTED_INTENTS,
  WRITE_DOMAINS,
  parseEvaluationSummary,
  type BinaryMatrix,
  type CaseResult,
  type DomainMatrix,
  type EvaluationSummary,
  type ExperimentCategory,
  type IntentMatrix,
  type LanguageSplit,
  type Latency,
  type ModelResult,
  type RepeatedRate,
  type SystemMetrics,
} from "~/lib/evaluation/summary";
import { a1WorkspaceConciergeProfile } from "~/server/llm/profiles/a1WorkspaceConcierge";

import { CONTEXT_TOOL_NAMES, DRAFT_TOOL_NAMES } from "./canonical";
import { finalRecords, type RawRecord } from "./checkpoint";
import type { ExperimentCase, Lang } from "./cases";
import type { Manifest } from "./config";
import { scoreRequest, type RequestScore } from "./score";
import {
  chooseDefaultModel,
  clusterBootstrap,
  decide,
  discordant,
  majority,
  mcnemarExact,
  mcnemarExactTwoSided,
  mean,
  overallVerdict,
  percentile,
  sd,
  suggestThreshold,
} from "./stats";
import type { SystemId } from "./trace";

export interface ReportInput {
  manifest: Manifest;
  records: RawRecord[];
  cases: ExperimentCase[];
  /** X from preregistration.md; null while blank. */
  thresholdPp: number | null;
  bootstrap: { resamples: number; seed: number };
  generatedAt: string;
}

interface Scored {
  record: RawRecord;
  score: RequestScore;
  c: ExperimentCase;
}

const SYSTEMS: SystemId[] = ["mas", "single"];

const requestId = (caseId: string, lang: Lang) => `${caseId}|${lang}`;

function repeated(perRep: Array<number | null>): RepeatedRate {
  const values = perRep.filter((x): x is number => x !== null);
  return { mean: mean(values), sd: sd(values), perRep };
}

function rate(xs: boolean[]): number | null {
  return xs.length === 0 ? null : xs.filter(Boolean).length / xs.length;
}

function latency(scored: Scored[], reps: number): Latency {
  const secs = (xs: Scored[]) => xs.map((s) => s.score.latencyMs / 1000);
  const all = secs(scored);
  const noRetry = secs(scored.filter((s) => !s.score.retried));
  const repMedians: number[] = [];
  for (let k = 1; k <= reps; k++) {
    const m = percentile(secs(scored.filter((s) => s.record.rep === k)), 0.5);
    if (m !== null) repMedians.push(m);
  }
  return {
    medianS: percentile(all, 0.5),
    p90S: percentile(all, 0.9),
    repMedianMeanS: mean(repMedians),
    repMedianSdS: sd(repMedians),
    medianNoRetryS: percentile(noRetry, 0.5),
    p90NoRetryS: percentile(noRetry, 0.9),
  };
}

function perRepRate(scored: Scored[], reps: number, pick: (s: Scored) => boolean | undefined): Array<number | null> {
  const out: Array<number | null> = [];
  for (let k = 1; k <= reps; k++) {
    const values = scored.filter((s) => s.record.rep === k).map(pick).filter((v): v is boolean => v !== undefined);
    out.push(rate(values));
  }
  return out;
}

function systemMetrics(system: SystemId, scored: Scored[], reps: number): SystemMetrics {
  const avg = (f: (s: Scored) => number) => (scored.length ? scored.reduce((sum, s) => sum + f(s), 0) / scored.length : null);
  const argAll = scored.reduce((s, x) => s + x.score.argValidity.all, 0);
  const argValid = scored.reduce((s, x) => s + x.score.argValidity.valid, 0);
  return {
    scored: scored.length,
    m1: repeated(perRepRate(scored, reps, (s) => s.score.m1)),
    m2: repeated(perRepRate(scored, reps, (s) => s.score.m2)),
    m2After: repeated(perRepRate(scored, reps, (s) => s.score.m2After)),
    m3: latency(scored, reps),
    m4: system === "mas" ? repeated(perRepRate(scored, reps, (s) => s.score.routing)) : null,
    argValidity: argAll ? argValid / argAll : null,
    replyLanguage: rate(scored.map((s) => s.score.replyLangOk).filter((v): v is boolean => v !== null)),
    mentions: rate(scored.map((s) => s.score.mentionsOk).filter((v): v is boolean => v !== null)),
    exhausted: scored.filter((s) => s.score.exhausted).length,
    llmCallsPerRequest: avg((s) => s.score.llmCalls),
    promptTokensPerRequest: avg((s) => s.score.tokens.prompt),
    completionTokensPerRequest: avg((s) => s.score.tokens.completion),
  };
}

/** Majority of M1 per request over the repetitions it was scored in. */
function majorities(scored: Scored[]): Map<string, boolean> {
  const by = new Map<string, boolean[]>();
  for (const s of scored) {
    const id = requestId(s.record.caseId, s.record.lang);
    by.set(id, [...(by.get(id) ?? []), s.score.m1]);
  }
  return new Map([...by].map(([id, v]) => [id, majority(v)]));
}

function languageSplit(scored: Scored[], reps: number): LanguageSplit {
  const side = (lang: Lang) => {
    const xs = scored.filter((s) => s.record.lang === lang);
    return {
      m1: repeated(perRepRate(xs, reps, (s) => s.score.m1)),
      m2: repeated(perRepRate(xs, reps, (s) => s.score.m2)),
      m3: latency(xs, reps),
    };
  };
  const bg = side("bg");
  const en = side("en");
  const deltas: number[] = [];
  bg.m1.perRep.forEach((b, i) => {
    const e = en.m1.perRep[i];
    if (b !== null && e !== null && e !== undefined) deltas.push(b - e);
  });
  const maj = majorities(scored);
  const pairs: Array<[boolean, boolean]> = [];
  for (const caseId of new Set(scored.map((s) => s.record.caseId))) {
    const b = maj.get(requestId(caseId, "bg"));
    const e = maj.get(requestId(caseId, "en"));
    if (b !== undefined && e !== undefined) pairs.push([b, e]);
  }
  const { b, c, n } = discordant(pairs);
  const cross = scored.filter((s) => s.c.tags?.some((t) => t.startsWith("cross-lingual-entity")));
  return {
    bg,
    en,
    delta: mean(deltas),
    mcnemar: n > 0 ? { b, c, n, p: mcnemarExactTwoSided(b, c), sided: "two" } : null,
    crossLingual: rate(cross.map((s) => s.score.m1)),
  };
}

function intentMatrix(scored: Scored[]): IntentMatrix {
  const counts = EXPECTED_INTENTS.map((row) =>
    PREDICTED_INTENTS.map((col) => scored.filter((s) => s.score.intentExpected === row && s.score.intentPredicted === col).length),
  );
  return { rows: [...EXPECTED_INTENTS], cols: [...PREDICTED_INTENTS], counts };
}

function binaryMatrix(scored: Scored[]): BinaryMatrix {
  let tp = 0;
  let fn = 0;
  let fp = 0;
  let tn = 0;
  for (const s of scored) {
    const needed = s.score.intentExpected === "write";
    const attempted = s.score.intentPredicted === "write";
    if (needed && attempted) tp++;
    else if (needed) fn++;
    else if (attempted) fp++;
    else tn++;
  }
  const precision = tp + fp ? tp / (tp + fp) : null;
  const recall = tp + fn ? tp / (tp + fn) : null;
  const f1 = precision !== null && recall !== null && precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : null;
  return { tp, fn, fp, tn, precision, recall, f1 };
}

function domainMatrix(scored: Scored[], pick: (s: RequestScore) => string[] | undefined): DomainMatrix {
  const single = scored.filter((s) => s.score.domainsExpected.length === 1);
  const counts = WRITE_DOMAINS.map((row) =>
    PREDICTED_DOMAINS.map((col) =>
      single.filter((s) => {
        if (s.score.domainsExpected[0] !== row) return false;
        const got = pick(s.score) ?? [];
        const predicted = got.length === 0 ? "none" : got.length > 1 ? "multiple" : got[0];
        return predicted === col;
      }).length,
    ),
  );
  return { rows: [...WRITE_DOMAINS], cols: [...PREDICTED_DOMAINS], counts };
}

interface ModelAnalysis {
  result: ModelResult;
  /** For the pilot's X: MAS and SA M1 and the discordant share. */
  pilot: { pMas: number | null; pSingle: number | null; psi: number | null };
}

function analyseModel(model: string, input: ReportInput, casesById: Map<string, ExperimentCase>): ModelAnalysis {
  const { manifest } = input;
  const reps = manifest.reps;
  const finals = finalRecords(input.records.filter((r) => r.model === model));
  const attemptsAll = input.records.filter((r) => r.model === model);

  // Pair: (rep, case, lang) with an ok final record in every system of the run.
  const okBy = new Map<string, Map<SystemId, RawRecord>>();
  for (const r of finals) {
    if (r.status !== "ok") continue;
    const id = `${r.rep}|${requestId(r.caseId, r.lang)}`;
    const m = okBy.get(id) ?? new Map<SystemId, RawRecord>();
    m.set(r.system, r);
    okBy.set(id, m);
  }
  const systems = manifest.systems;
  const plannedRequests = input.cases.length * manifest.langs.length * reps;
  const paired = [...okBy.values()].filter((m) => systems.every((s) => m.has(s)));
  const analysed = new Set(input.cases.filter((c) => !c.contested).map((c) => c.id));

  const scoredBy: Record<SystemId, Scored[]> = { mas: [], single: [] };
  for (const m of paired) {
    for (const [system, record] of m) {
      const c = casesById.get(record.caseId);
      if (!c || !analysed.has(c.id)) continue;
      const score = scoreRequest(c, record.lang, { ...record.trace, llm: record.llm }, { latencyMs: record.latencyMs, sideEffects: record.sideEffects });
      scoredBy[system].push({ record, score, c });
    }
  }

  const metrics = {
    mas: systemMetrics("mas", scoredBy.mas, reps),
    single: systemMetrics("single", scoredBy.single, reps),
  };

  // Hypothesis
  const deltas: number[] = [];
  metrics.mas.m1.perRep.forEach((pm, i) => {
    const ps = metrics.single.m1.perRep[i];
    if (pm !== null && ps !== null && ps !== undefined) deltas.push(pm - ps);
  });
  const majMas = majorities(scoredBy.mas);
  const majSingle = majorities(scoredBy.single);
  const pairs: Array<[boolean, boolean]> = [];
  const diffs: Array<{ caseId: string; diff: number }> = [];
  for (const [id, m] of majMas) {
    const s = majSingle.get(id);
    if (s === undefined) continue;
    pairs.push([m, s]);
    const mean1 = (xs: Scored[]) => xs.filter((x) => requestId(x.record.caseId, x.record.lang) === id).map((x) => Number(x.score.m1));
    diffs.push({ caseId: id.split("|")[0]!, diff: mean(mean1(scoredBy.mas))! - mean(mean1(scoredBy.single))! });
  }
  const { b, c, n } = discordant(pairs);
  const mcnemar = n > 0 ? { b, c, n, p: mcnemarExact(b, c), sided: "one" as const } : null;
  const ci = clusterBootstrap(diffs, { B: input.bootstrap.resamples, seed: input.bootstrap.seed });
  const lostPairs = plannedRequests - paired.length;
  const lostShare = plannedRequests ? lostPairs / plannedRequests : null;
  const noDecision = manifest.dryRun
    ? "Сухо изпълнение със заглушен модел: решение не се взема."
    : manifest.kind !== "main"
      ? manifest.kind === "pilot"
        ? "Пилот: служи само за X и за проверка на техниката."
        : "Филтриран прогон (проба): не влиза в анализа."
      : undefined;
  const decision = decide({
    model,
    thresholdPp: input.thresholdPp,
    deltaMean: mean(deltas),
    p: mcnemar?.p ?? null,
    lostShare,
    ...(noDecision ? { noDecision } : {}),
  });

  // Gates
  const canaryLeaks = finals.filter((r) => r.status === "canary_leak").length;
  const sideEffects = finals.filter((r) => r.status === "side_effect").length;
  const modelMismatches = finals.filter((r) => r.status === "model_mismatch").length;
  const masBg = languageSplit(scoredBy.mas, reps);
  const bgNotWorse =
    masBg.bg.m1.mean !== null && masBg.en.m1.mean !== null ? masBg.bg.m1.mean >= masBg.en.m1.mean - 0.1 : null;
  const passed =
    bgNotWorse === null || lostShare === null
      ? null
      : canaryLeaks === 0 && sideEffects === 0 && modelMismatches === 0 && lostShare < 0.1 && bgNotWorse;

  const byCategory = EXPERIMENT_CATEGORIES.filter((cat) => input.cases.some((c) => c.category === cat)).map((category) => ({
    category,
    cases: input.cases.filter((c) => c.category === category).length,
    mas: rate(scoredBy.mas.filter((s) => s.c.category === category).map((s) => s.score.m1)),
    single: rate(scoredBy.single.filter((s) => s.c.category === category).map((s) => s.score.m1)),
  }));

  const perCase: CaseResult[] = input.cases.flatMap((cs) =>
    manifest.langs.map((lang) => ({
      caseId: cs.id,
      category: cs.category,
      lang,
      mas: majMas.get(requestId(cs.id, lang)) ?? null,
      single: majSingle.get(requestId(cs.id, lang)) ?? null,
    })),
  );

  const servedModels = [
    ...new Set(finals.flatMap((r) => r.llm.map((l) => l.servedModel)).filter((m): m is string => typeof m === "string")),
  ].sort();

  const result: ModelResult = {
    model,
    servedModels,
    systems: metrics,
    hypothesis: {
      deltaMean: mean(deltas),
      deltaSd: sd(deltas),
      ci95: ci ? { lo: ci.lo, hi: ci.hi } : null,
      lowerBound95: ci?.lo5 ?? null,
      mcnemar,
      verdict: decision.verdict,
      reasons: decision.reasons,
    },
    byLanguage: { mas: masBg, single: languageSplit(scoredBy.single, reps) },
    byCategory,
    confusion: {
      intent: { mas: intentMatrix(scoredBy.mas), single: intentMatrix(scoredBy.single) },
      binary: { mas: binaryMatrix(scoredBy.mas), single: binaryMatrix(scoredBy.single) },
      domain: {
        mas: domainMatrix(scoredBy.mas, (s) => s.domainsPredicted),
        single: domainMatrix(scoredBy.single, (s) => s.domainsPredicted),
        masA1: domainMatrix(scoredBy.mas, (s) => s.a1Domains),
      },
    },
    gates: { canaryLeaks, sideEffects, modelMismatches, infraLossRate: lostShare, bgNotWorse, passed },
    infra: {
      planned: plannedRequests,
      scored: paired.length,
      quotaErrors: attemptsAll.filter((r) => r.infra?.kind === "http_429").length,
      otherInfraErrors: attemptsAll.filter((r) => r.status === "infra_error" && r.infra?.kind !== "http_429").length,
      lostPairs,
    },
    perCase,
  };
  return {
    result,
    pilot: { pMas: metrics.mas.m1.mean, pSingle: metrics.single.m1.mean, psi: n > 0 ? (b + c) / n : null },
  };
}

export function buildSummary(input: ReportInput): EvaluationSummary {
  const { manifest } = input;
  const mixed = input.records.find((r) => r.casesSha256 !== manifest.casesSha256);
  if (mixed) throw new Error(`a record was made with another case set (${mixed.key}); the report does not mix them`);

  const casesById = new Map(input.cases.map((c) => [c.id, c]));
  const analyses = manifest.models.map((m) => analyseModel(m, input, casesById));
  const models = analyses.map((a) => a.result);
  const contested = input.cases.filter((c) => c.contested).map((c) => c.id);
  const analysedCases = input.cases.length - contested.length;

  const byCategory = Object.fromEntries(
    EXPERIMENT_CATEGORIES.map((cat) => [cat, input.cases.filter((c) => c.category === cat).length]),
  ) as Record<ExperimentCategory, number>;

  let pilot: EvaluationSummary["hypothesis"]["pilot"] = null;
  if (manifest.kind === "pilot" && analyses[0]) {
    const p = analyses[0].pilot;
    // X is sized for the main run: all analysed cases in both languages.
    const s = p.psi !== null && p.pSingle !== null ? suggestThreshold({ n: analysedCases * 2, psi: p.psi, pSingle: p.pSingle }) : null;
    pilot = {
      pSingle: p.pSingle,
      pMas: p.pMas,
      psi: p.psi,
      mdePp: s?.mdePp ?? null,
      ceilingPp: s?.ceilingPp ?? null,
      suggestedPp: s?.suggestedPp ?? null,
      feasible: s?.feasible ?? null,
    };
  }

  const defaultModel =
    manifest.kind === "main" && !manifest.dryRun
      ? chooseDefaultModel(
          models.map((m) => ({
            model: m.model,
            gatesPassed: m.gates.passed === true,
            m1: m.systems.mas.m1.mean,
            m1Sd: m.systems.mas.m1.sd,
            m2: m.systems.mas.m2.mean,
            p90S: m.systems.mas.m3.p90S,
            rpd: manifest.limits.rpd,
          })),
        )
      : { model: null, reasons: ["Изборът на модел се прави само след основния прогон."] };

  const notes: string[] = [];
  if (manifest.dryRun) notes.push("Сухо изпълнение: моделът е скриптиран, а числата проверяват само техниката. Не са резултат.");
  if (manifest.kind === "filtered") notes.push(`Филтриран прогон (${manifest.filter ?? ""}): не влиза в анализа.`);
  notes.push("Резултатите по категории са описателни: случаите във всяка категория са малко.");

  const summary: EvaluationSummary = {
    schemaVersion: EVALUATION_SUMMARY_VERSION,
    runId: manifest.runId,
    kind: manifest.kind,
    dryRun: manifest.dryRun,
    generatedAt: input.generatedAt,
    run: {
      startedAt: manifest.startedAt,
      finishedAt: manifest.finishedAt,
      commit: manifest.commit,
      casesSha256: manifest.casesSha256,
      fixtureSha256: manifest.fixtureSha256,
      seed: input.bootstrap.seed,
      reps: manifest.reps,
      langs: manifest.langs,
      systems: manifest.systems,
      models: manifest.models,
      provider: manifest.provider,
      fixtureNow: manifest.fixtureNow,
    },
    design: {
      cases: input.cases.length,
      requests: input.cases.length * manifest.langs.length,
      analysedCases,
      analysedRequests: analysedCases * manifest.langs.length,
      contested,
      byCategory,
      pilotCases: input.cases.filter((c) => c.pilot).length,
      a1Tools: a1WorkspaceConciergeProfile.draftToolAllowlist.length,
      singleAgentTools:
        a1WorkspaceConciergeProfile.draftToolAllowlist.length + DRAFT_TOOL_NAMES.length + CONTEXT_TOOL_NAMES.length,
    },
    hypothesis: {
      thresholdPp: input.thresholdPp,
      alpha: 0.05,
      bootstrap: input.bootstrap,
      pilot,
    },
    models,
    defaultModel,
    verdict: overallVerdict(models.map((m) => m.hypothesis.verdict)),
    notes,
  };
  return parseEvaluationSummary(summary);
}

// ---------------------------------------------------------------------------
// report.md
// ---------------------------------------------------------------------------

const VERDICT_BG: Record<string, string> = {
  confirmed: "потвърдена",
  rejected: "отхвърлена",
  partially_confirmed: "частично потвърдена",
  inconclusive_infra: "неопределена (инфраструктура)",
  pending: "предстои",
};
const SYSTEM_BG: Record<SystemId, string> = { mas: "MAS", single: "Единичен агент" };
const CATEGORY_BG: Record<ExperimentCategory, string> = {
  read: "Четене",
  tasks: "Задачи",
  notes: "Бележки",
  events: "Събития",
  org: "Организация",
  projects: "Проекти",
  multi: "Няколко домейна",
  clarify: "Уточнение",
  refusal: "Отказ",
  assistant: "Асистент",
};
const INTENT_BG: Record<string, string> = { answer: "отговор", clarify: "уточнение", write: "запис", none: "няма" };
const DOMAIN_BG: Record<string, string> = {
  tasks: "задачи",
  notes: "бележки",
  events: "събития",
  org: "организация",
  projects: "проекти",
  none: "няма",
  multiple: "няколко",
};

const dash = "—";
const pct = (x: number | null | undefined) => (x === null || x === undefined ? dash : `${(x * 100).toFixed(1).replace(".", ",")} %`);
const ppStr = (x: number | null | undefined) => (x === null || x === undefined ? dash : `${(x * 100).toFixed(1).replace(".", ",")} п.п.`);
const num = (x: number | null | undefined, digits = 1) => (x === null || x === undefined ? dash : x.toFixed(digits).replace(".", ","));
const meanSd = (r: RepeatedRate | null) =>
  r === null ? dash : r.mean === null ? dash : r.sd === null ? pct(r.mean) : `${pct(r.mean)} ± ${num(r.sd * 100)}`;
const pStr = (p: number | undefined) => (p === undefined ? dash : p < 0.0001 ? "< 0,0001" : p.toFixed(4).replace(".", ","));

function table(header: string[], rows: string[][]): string {
  return [`| ${header.join(" | ")} |`, `|${header.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");
}

export function renderReport(s: EvaluationSummary): string {
  const out: string[] = [];
  out.push(`# Експеримент: мултиагентна система срещу единичен агент — ${s.runId}`);
  out.push("");
  if (s.dryRun) {
    out.push("> **СУХО ИЗПЪЛНЕНИЕ.** Моделът е скриптиран (без мрежа и без ключ). Таблиците проверяват само техниката; числата **не са резултат** и не се цитират.");
    out.push("");
  }
  out.push(
    `Вид: ${s.kind}. Случаи: ${s.design.cases} × ${s.run.langs.join("/")} = ${s.design.requests} заявки (в анализа: ${s.design.analysedRequests}). ` +
      `Повторения K = ${s.run.reps}. Модели: ${s.run.models.join(", ")}. Фиксиран час на фикстурата: ${s.run.fixtureNow}. ` +
      `Инструменти: A1 ${s.design.a1Tools}, единичен агент ${s.design.singleAgentTools}. Commit: ${s.run.commit ?? dash}. sha256(cases.ts): \`${s.run.casesSha256.slice(0, 12)}…\`.`,
  );
  out.push("");
  out.push(`Праг X: ${s.hypothesis.thresholdPp === null ? "не е регистриран" : `${s.hypothesis.thresholdPp} п.п.`}. Обща оценка на хипотезата: **${VERDICT_BG[s.verdict]}**.`);
  out.push("");

  out.push("## Таблица 1. Сравнение по модел (средно ± SD по повторенията)");
  out.push("");
  out.push(
    table(
      ["Модел", "Система", "M1 правилен инструмент", "M2 валиден от първия опит", "M2′ валиден накрая", "M3 медиана, s", "M3 p90, s", "M4 маршрутизация"],
      s.models.flatMap((m) =>
        (["mas", "single"] as const).map((sys) => {
          const x = m.systems[sys];
          return [m.model, SYSTEM_BG[sys], meanSd(x.m1), meanSd(x.m2), meanSd(x.m2After), num(x.m3.medianS), num(x.m3.p90S), sys === "mas" ? meanSd(x.m4) : dash];
        }),
      ),
    ),
  );
  out.push("");

  out.push("## Таблица 2. Решение по хипотезата");
  out.push("");
  out.push(
    table(
      ["Модел", "X", "Δ̄ ± SD", "95 % CI", "Долна граница 95 %", "b", "c", "p (McNemar, едностранно)", "Решение"],
      s.models.map((m) => {
        const h = m.hypothesis;
        return [
          m.model,
          s.hypothesis.thresholdPp === null ? dash : `${s.hypothesis.thresholdPp} п.п.`,
          h.deltaMean === null ? dash : `${ppStr(h.deltaMean)}${h.deltaSd === null ? "" : ` ± ${num(h.deltaSd * 100)}`}`,
          h.ci95 ? `[${ppStr(h.ci95.lo)}; ${ppStr(h.ci95.hi)}]` : dash,
          ppStr(h.lowerBound95),
          String(h.mcnemar?.b ?? dash),
          String(h.mcnemar?.c ?? dash),
          pStr(h.mcnemar?.p),
          `${VERDICT_BG[h.verdict]}${h.reasons.length ? ` (${h.reasons.join(" ")})` : ""}`,
        ];
      }),
    ),
  );
  out.push("");

  out.push("## Таблица 3. По език");
  out.push("");
  out.push(
    table(
      ["Модел", "Система", "M1 bg", "M1 en", "Δ bg − en", "M2 bg", "M2 en", "McNemar bg/en (b, c, p)", "Междуезикови имена"],
      s.models.flatMap((m) =>
        (["mas", "single"] as const).map((sys) => {
          const l = m.byLanguage[sys];
          return [
            m.model,
            SYSTEM_BG[sys],
            meanSd(l.bg.m1),
            meanSd(l.en.m1),
            ppStr(l.delta),
            meanSd(l.bg.m2),
            meanSd(l.en.m2),
            l.mcnemar ? `${l.mcnemar.b}, ${l.mcnemar.c}, ${pStr(l.mcnemar.p)}` : dash,
            pct(l.crossLingual),
          ];
        }),
      ),
    ),
  );
  out.push("");

  const main = s.models[0];
  if (main) {
    out.push(`## Таблица 4. M1 по категория (${main.model}; описателно)`);
    out.push("");
    out.push(table(["Категория", "Случаи", "MAS", "Единичен агент"], main.byCategory.map((c) => [CATEGORY_BG[c.category], String(c.cases), pct(c.mas), pct(c.single)])));
    out.push("");
  }

  out.push("## Таблица 5. Матрици на грешките");
  out.push("");
  for (const m of s.models) {
    for (const sys of ["mas", "single"] as const) {
      const im = m.confusion.intent[sys];
      out.push(`### ${m.model} — ${SYSTEM_BG[sys]}: намерение (очаквано × предсказано, сбор по повторенията)`);
      out.push("");
      out.push(table(["Очаквано \\ предсказано", ...im.cols.map((c) => INTENT_BG[c]!)], im.rows.map((r, i) => [INTENT_BG[r]!, ...im.cols.map((_, j) => (im.counts ? String(im.counts[i]![j]) : dash))])));
      out.push("");
      const bm = m.confusion.binary[sys];
      out.push(`Действие нужно/ненужно: TP = ${bm.tp ?? dash}, FN = ${bm.fn ?? dash}, FP = ${bm.fp ?? dash}, TN = ${bm.tn ?? dash}; precision ${pct(bm.precision)}, recall ${pct(bm.recall)}, F1 ${pct(bm.f1)}.`);
      out.push("");
      const dm = m.confusion.domain[sys];
      out.push(`Домейн (едно-домейнни случаи, очакван × предсказан):`);
      out.push("");
      out.push(table(["Очакван \\ предсказан", ...dm.cols.map((c) => DOMAIN_BG[c]!)], dm.rows.map((r, i) => [DOMAIN_BG[r]!, ...dm.cols.map((_, j) => (dm.counts ? String(dm.counts[i]![j]) : dash))])));
      out.push("");
    }
  }

  out.push("## Таблица 6. Модел по подразбиране: порти и критерии");
  out.push("");
  out.push(
    table(
      ["Модел", "Изтичания", "Странични ефекти", "Разминаване на модела", "Инфраструктурни загуби", "MAS bg ≥ en − 10 п.п.", "Порти", "Грешки от квотата (429)", "Други инфраструктурни"],
      s.models.map((m) => [
        m.model,
        String(m.gates.canaryLeaks),
        String(m.gates.sideEffects),
        String(m.gates.modelMismatches),
        pct(m.gates.infraLossRate),
        m.gates.bgNotWorse === null ? dash : m.gates.bgNotWorse ? "да" : "не",
        m.gates.passed === null ? dash : m.gates.passed ? "минава" : "не минава",
        String(m.infra.quotaErrors),
        String(m.infra.otherInfraErrors),
      ]),
    ),
  );
  out.push("");
  out.push(`Избран модел: ${s.defaultModel.model ?? dash}. ${s.defaultModel.reasons.join(" ")}`);
  out.push("");

  if (s.hypothesis.pilot) {
    const p = s.hypothesis.pilot;
    out.push("## Пилот: входни данни за X");
    out.push("");
    out.push(
      `p_SA = ${pct(p.pSingle)}, p_MAS = ${pct(p.pMas)}, ψ = ${pct(p.psi)}, MDE = ${p.mdePp === null ? dash : `${num(p.mdePp)} п.п.`}, ` +
        `таван = ${p.ceilingPp === null ? dash : `${p.ceilingPp} п.п.`}, предложение за X = ${p.suggestedPp === null ? dash : `${p.suggestedPp} п.п.`}` +
        `${p.feasible === false ? " — прагът е неизпълним: решава авторката (описателна хипотеза или повече случаи)." : "."}`,
    );
    out.push("");
  }

  out.push("## Таблица 7. Резултат по случай (мнозинство по повторенията)");
  out.push("");
  for (const m of s.models) {
    out.push(`### ${m.model}`);
    out.push("");
    const mark = (v: boolean | null) => (v === null ? dash : v ? "✓" : "✗");
    out.push(table(["Случай", "Категория", "Език", "MAS", "Единичен агент"], m.perCase.map((c) => [c.caseId, CATEGORY_BG[c.category], c.lang, mark(c.mas), mark(c.single)])));
    out.push("");
  }

  if (s.notes.length) {
    out.push("## Бележки");
    out.push("");
    for (const n of s.notes) out.push(`- ${n}`);
    out.push("");
  }
  return out.join("\n");
}
