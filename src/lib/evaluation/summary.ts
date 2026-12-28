/**
 * The machine-readable result of the MAS-vs-single-agent experiment.
 *
 * Written by `pnpm eval:experiment:report` (tests/agents/experiment/report.ts)
 * into the run folder (`docs/diploma/evals/experiment/<runId>/summary.json`) and,
 * for the run the thesis reports, copied to `src/data/evaluation/summary.json`,
 * which the results page imports statically. This module is the contract between
 * the two: zod only, no server imports, so a client component can use it.
 *
 * Units, everywhere:
 * - a **rate** is a proportion in [0, 1] — multiply by 100 for a percentage;
 * - a **delta** is a difference of rates, in [-1, 1] — multiply by 100 for п.п.;
 * - `thresholdPp` (X) is the one value stored in whole percentage points, because
 *   that is how the hypothesis states it;
 * - times are seconds.
 *
 * Every measured number is nullable. `null` means "not measured": the run had no
 * scored request for it, or it is a dry run, whose app copy is written with all
 * measured values blanked so a scripted model's numbers can never be read as a
 * result (see `blankMeasurements`).
 */

import { z } from "zod";

export const EVALUATION_SUMMARY_VERSION = 1 as const;

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

export const EXPERIMENT_SYSTEMS = ["mas", "single"] as const;
export const EXPERIMENT_LANGS = ["bg", "en"] as const;
export const EXPERIMENT_CATEGORIES = [
  "read",
  "tasks",
  "notes",
  "events",
  "org",
  "projects",
  "multi",
  "clarify",
  "refusal",
  "assistant",
] as const;
export const WRITE_DOMAINS = ["tasks", "notes", "events", "org", "projects"] as const;
export const EXPECTED_INTENTS = ["answer", "clarify", "write"] as const;
export const PREDICTED_INTENTS = ["answer", "clarify", "write", "none"] as const;
/** Domain matrix columns: one of the five, nothing drafted, or more than one domain. */
export const PREDICTED_DOMAINS = [...WRITE_DOMAINS, "none", "multiple"] as const;
export const VERDICTS = [
  "confirmed",
  "rejected",
  "partially_confirmed",
  "inconclusive_infra",
  /** No decision possible yet: dry run, pilot, or X not registered. */
  "pending",
] as const;

export const SystemIdSchema = z.enum(EXPERIMENT_SYSTEMS);
export const LangSchema = z.enum(EXPERIMENT_LANGS);
export const CategorySchema = z.enum(EXPERIMENT_CATEGORIES);
export const VerdictSchema = z.enum(VERDICTS);

// ---------------------------------------------------------------------------
// Building blocks
// ---------------------------------------------------------------------------

const Rate = z.number().min(0).max(1).nullable();
const Delta = z.number().min(-1).max(1).nullable();
const Seconds = z.number().min(0).nullable();
const Count = z.number().int().min(0);

/** A rate measured once per repetition, then summarised (SD with divisor K − 1). */
export const RepeatedRateSchema = z.object({
  mean: Rate,
  sd: z.number().min(0).nullable(),
  /** One value per repetition k = 1..K, in order. */
  perRep: z.array(Rate),
});

/** M3 — response time, net of throttle waits. */
export const LatencySchema = z.object({
  /** Over all K × n requests. Type-7 interpolation. */
  medianS: Seconds,
  p90S: Seconds,
  /** Mean ± SD of the per-repetition medians. */
  repMedianMeanS: Seconds,
  repMedianSdS: Seconds,
  /** The same, leaving out requests that saw an HTTP retry (429/5xx). */
  medianNoRetryS: Seconds,
  p90NoRetryS: Seconds,
});

/** Exact McNemar on the per-request majority over repetitions. */
export const McNemarSchema = z.object({
  /** First system (or bg) right, second wrong. */
  b: Count,
  /** First system (or bg) wrong, second right. */
  c: Count,
  /** Paired requests the test was computed over. */
  n: Count,
  p: z.number().min(0).max(1),
  sided: z.enum(["one", "two"]),
});

export const SystemMetricsSchema = z.object({
  /** Requests scored for this system, summed over repetitions. */
  scored: Count,
  /** M1 — right tool (the hypothesis metric). */
  m1: RepeatedRateSchema,
  /** M2 — valid structured output on the first attempt, no JSON repair. */
  m2: RepeatedRateSchema,
  /** M2′ — valid in the end, repairs allowed. */
  m2After: RepeatedRateSchema,
  m3: LatencySchema,
  /** M4 — routing accuracy of A1 (MAS only; null for the single agent). */
  m4: RepeatedRateSchema.nullable(),
  /** Share of tool calls whose arguments validated. */
  argValidity: Rate,
  /** Share of answers written in the request's language. */
  replyLanguage: Rate,
  /** Share of `mentions` checks that matched, over the cases that have one. */
  mentions: Rate,
  /** Requests whose loop ran out of iterations. */
  exhausted: Count.nullable(),
  llmCallsPerRequest: z.number().min(0).nullable(),
  promptTokensPerRequest: z.number().min(0).nullable(),
  completionTokensPerRequest: z.number().min(0).nullable(),
});

export const LanguageSplitSchema = z.object({
  bg: z.object({ m1: RepeatedRateSchema, m2: RepeatedRateSchema, m3: LatencySchema }),
  en: z.object({ m1: RepeatedRateSchema, m2: RepeatedRateSchema, m3: LatencySchema }),
  /** M1 bg − en, mean over repetitions. */
  delta: Delta,
  /** bg vs en, paired by case, two-sided. */
  mcnemar: McNemarSchema.nullable(),
  /** M1 over the requests tagged `cross-lingual-entity`. */
  crossLingual: Rate,
});

export const IntentMatrixSchema = z.object({
  /** Rows: expected intent; columns: predicted intent. */
  rows: z.array(z.enum(EXPECTED_INTENTS)),
  cols: z.array(z.enum(PREDICTED_INTENTS)),
  /** counts[row][col], summed over repetitions; null when not measured. */
  counts: z.array(z.array(Count)).nullable(),
});

/** "Action needed?" against "action attempted?" — the format of the thesis's Table 9. */
export const BinaryMatrixSchema = z.object({
  tp: Count.nullable(),
  fn: Count.nullable(),
  fp: Count.nullable(),
  tn: Count.nullable(),
  precision: Rate,
  recall: Rate,
  f1: Rate,
});

export const DomainMatrixSchema = z.object({
  rows: z.array(z.enum(WRITE_DOMAINS)),
  cols: z.array(z.enum(PREDICTED_DOMAINS)),
  counts: z.array(z.array(Count)).nullable(),
});

export const HypothesisResultSchema = z.object({
  /** Δ̄ = p̄_MAS − p̄_SA over repetitions. */
  deltaMean: Delta,
  deltaSd: z.number().min(0).nullable(),
  /** Paired cluster bootstrap (cluster = case), percentile 95 % interval. */
  ci95: z.object({ lo: z.number(), hi: z.number() }).nullable(),
  /** One-sided 95 % lower bound (the 5th percentile). Reported, not a criterion. */
  lowerBound95: z.number().nullable(),
  /** MAS vs single, one-sided. */
  mcnemar: McNemarSchema.nullable(),
  verdict: VerdictSchema,
  /** Why, in plain words (Bulgarian, for the report). */
  reasons: z.array(z.string()),
});

export const GatesSchema = z.object({
  canaryLeaks: Count,
  sideEffects: Count,
  modelMismatches: Count,
  /** Requests lost to infrastructure after retries, over requests planned. */
  infraLossRate: Rate,
  /** MAS M1 on bg ≥ MAS M1 on en − 10 п.п. (null when not measured). */
  bgNotWorse: z.boolean().nullable(),
  passed: z.boolean().nullable(),
});

export const InfraSchema = z.object({
  planned: Count,
  scored: Count,
  /** Attempts that failed on HTTP 429 — the quota, not the model. */
  quotaErrors: Count,
  /** Attempts that failed on 5xx, timeouts or an exhausted chain. */
  otherInfraErrors: Count,
  /** Requests excluded from both systems after the last retry. */
  lostPairs: Count,
});

export const CategoryResultSchema = z.object({
  category: CategorySchema,
  cases: Count,
  mas: Rate,
  single: Rate,
});

export const CaseResultSchema = z.object({
  caseId: z.string(),
  category: CategorySchema,
  lang: LangSchema,
  /** Majority over repetitions of M1; null when the request was never scored. */
  mas: z.boolean().nullable(),
  single: z.boolean().nullable(),
});

export const ModelResultSchema = z.object({
  /** The model id as requested. */
  model: z.string(),
  /** What the provider reported serving; must equal `model` for a valid run. */
  servedModels: z.array(z.string()),
  systems: z.object({ mas: SystemMetricsSchema, single: SystemMetricsSchema }),
  hypothesis: HypothesisResultSchema,
  byLanguage: z.object({ mas: LanguageSplitSchema, single: LanguageSplitSchema }),
  byCategory: z.array(CategoryResultSchema),
  confusion: z.object({
    intent: z.object({ mas: IntentMatrixSchema, single: IntentMatrixSchema }),
    binary: z.object({ mas: BinaryMatrixSchema, single: BinaryMatrixSchema }),
    /** Single-domain write cases only. `masA1` is A1's routing before the specialists. */
    domain: z.object({
      mas: DomainMatrixSchema,
      single: DomainMatrixSchema,
      masA1: DomainMatrixSchema,
    }),
  }),
  gates: GatesSchema,
  infra: InfraSchema,
  perCase: z.array(CaseResultSchema),
});

// ---------------------------------------------------------------------------
// The summary
// ---------------------------------------------------------------------------

export const EvaluationSummarySchema = z.object({
  schemaVersion: z.literal(EVALUATION_SUMMARY_VERSION),
  runId: z.string().min(1),
  /** main: the preregistered run; pilot: the 12-case pilot; filtered: a probe, never analysed. */
  kind: z.enum(["main", "pilot", "filtered"]),
  /** True when the model was the scripted fake (`--dry`): nothing here is a result. */
  dryRun: z.boolean(),
  generatedAt: z.string(),
  run: z.object({
    startedAt: z.string().nullable(),
    finishedAt: z.string().nullable(),
    commit: z.string().nullable(),
    casesSha256: z.string(),
    fixtureSha256: z.string().nullable(),
    seed: z.number().int(),
    /** K. */
    reps: z.number().int().min(1),
    langs: z.array(LangSchema),
    systems: z.array(SystemIdSchema),
    models: z.array(z.string()),
    provider: z.string(),
    /** The fixture's fixed clock. */
    fixtureNow: z.string(),
  }),
  design: z.object({
    cases: Count,
    requests: Count,
    /** Cases in the hypothesis test (contested ones are left out). */
    analysedCases: Count,
    analysedRequests: Count,
    contested: z.array(z.string()),
    byCategory: z.record(CategorySchema, Count),
    pilotCases: Count,
    /** Tools the concierge sees (A1) and the single agent sees. */
    a1Tools: Count,
    singleAgentTools: Count,
  }),
  hypothesis: z.object({
    /** X in whole п.п.; null until `preregistration.md` is committed. */
    thresholdPp: z.number().int().nullable(),
    alpha: z.number(),
    bootstrap: z.object({ resamples: z.number().int(), seed: z.number().int() }),
    /** From a pilot: the inputs of the rule for X (spec §1.3). */
    pilot: z
      .object({
        pSingle: Rate,
        pMas: Rate,
        /** Discordant share ψ = (b + c) / n. */
        psi: Rate,
        mdePp: z.number().nullable(),
        ceilingPp: z.number().nullable(),
        suggestedPp: z.number().int().nullable(),
        feasible: z.boolean().nullable(),
      })
      .nullable(),
  }),
  models: z.array(ModelResultSchema),
  defaultModel: z.object({
    model: z.string().nullable(),
    reasons: z.array(z.string()),
  }),
  /** Across models: confirmed only when every model (≥ 2) is. */
  verdict: VerdictSchema,
  notes: z.array(z.string()),
});

export type EvaluationSummary = z.infer<typeof EvaluationSummarySchema>;
export type ModelResult = z.infer<typeof ModelResultSchema>;
export type SystemMetrics = z.infer<typeof SystemMetricsSchema>;
export type RepeatedRate = z.infer<typeof RepeatedRateSchema>;
export type Latency = z.infer<typeof LatencySchema>;
export type McNemarResult = z.infer<typeof McNemarSchema>;
export type LanguageSplit = z.infer<typeof LanguageSplitSchema>;
export type IntentMatrix = z.infer<typeof IntentMatrixSchema>;
export type BinaryMatrix = z.infer<typeof BinaryMatrixSchema>;
export type DomainMatrix = z.infer<typeof DomainMatrixSchema>;
export type HypothesisResult = z.infer<typeof HypothesisResultSchema>;
export type CaseResult = z.infer<typeof CaseResultSchema>;
export type Verdict = z.infer<typeof VerdictSchema>;
export type ExperimentSystem = z.infer<typeof SystemIdSchema>;
export type ExperimentLang = z.infer<typeof LangSchema>;
export type ExperimentCategory = z.infer<typeof CategorySchema>;

/** Parse an imported `summary.json`; throws with the zod path on a mismatch. */
export function parseEvaluationSummary(raw: unknown): EvaluationSummary {
  return EvaluationSummarySchema.parse(raw);
}

// ---------------------------------------------------------------------------
// Dry runs
// ---------------------------------------------------------------------------

function blankRepeated(r: RepeatedRate): RepeatedRate {
  return { mean: null, sd: null, perRep: r.perRep.map(() => null) };
}

function blankLatency(): Latency {
  return {
    medianS: null,
    p90S: null,
    repMedianMeanS: null,
    repMedianSdS: null,
    medianNoRetryS: null,
    p90NoRetryS: null,
  };
}

function blankSystem(s: SystemMetrics): SystemMetrics {
  return {
    scored: s.scored,
    m1: blankRepeated(s.m1),
    m2: blankRepeated(s.m2),
    m2After: blankRepeated(s.m2After),
    m3: blankLatency(),
    m4: s.m4 ? blankRepeated(s.m4) : null,
    argValidity: null,
    replyLanguage: null,
    mentions: null,
    exhausted: null,
    llmCallsPerRequest: null,
    promptTokensPerRequest: null,
    completionTokensPerRequest: null,
  };
}

function blankLanguage(l: LanguageSplit): LanguageSplit {
  const side = (s: LanguageSplit["bg"]) => ({
    m1: blankRepeated(s.m1),
    m2: blankRepeated(s.m2),
    m3: blankLatency(),
  });
  return { bg: side(l.bg), en: side(l.en), delta: null, mcnemar: null, crossLingual: null };
}

const BLANK_BINARY: BinaryMatrix = {
  tp: null,
  fn: null,
  fp: null,
  tn: null,
  precision: null,
  recall: null,
  f1: null,
};

/**
 * The same summary with every measured value set to `null`.
 *
 * What a dry run writes for the app: the structure (models, systems, the case
 * set, the categories) is real and lets the page render; the numbers come from a
 * scripted model and would read as results, so none of them survive.
 */
export function blankMeasurements(summary: EvaluationSummary): EvaluationSummary {
  return {
    ...summary,
    hypothesis: { ...summary.hypothesis, pilot: null },
    models: summary.models.map((m) => ({
      ...m,
      systems: { mas: blankSystem(m.systems.mas), single: blankSystem(m.systems.single) },
      hypothesis: {
        deltaMean: null,
        deltaSd: null,
        ci95: null,
        lowerBound95: null,
        mcnemar: null,
        verdict: "pending",
        reasons: [],
      },
      byLanguage: { mas: blankLanguage(m.byLanguage.mas), single: blankLanguage(m.byLanguage.single) },
      byCategory: m.byCategory.map((c) => ({ ...c, mas: null, single: null })),
      confusion: {
        intent: {
          mas: { ...m.confusion.intent.mas, counts: null },
          single: { ...m.confusion.intent.single, counts: null },
        },
        binary: { mas: BLANK_BINARY, single: BLANK_BINARY },
        domain: {
          mas: { ...m.confusion.domain.mas, counts: null },
          single: { ...m.confusion.domain.single, counts: null },
          masA1: { ...m.confusion.domain.masA1, counts: null },
        },
      },
      gates: {
        ...m.gates,
        infraLossRate: null,
        bgNotWorse: null,
        passed: null,
      },
      perCase: m.perCase.map((c) => ({ ...c, mas: null, single: null })),
    })),
    defaultModel: { model: null, reasons: [] },
    verdict: "pending",
  };
}
