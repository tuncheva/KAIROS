/**
 * The score of one request (spec §5): M1–M6 from the action trace. A pure
 * function of the case, the language and what the run recorded, so `report`
 * re-scores every stored trace and a fix here needs no new model calls.
 */

import { DESTRUCTIVE_OPS, DOMAIN_AGENT, DRAFT_TOOL_NAMES, satisfiesGroup, type OpKind, type WriteDomain } from "./canonical";
import type { CanaryKey, ExperimentCase, ExpectedIntent, Lang } from "./cases";
import { wasRetried } from "./recorder";
import { VALID_ARG_STATUSES, type ActionTrace, type DraftRecord } from "./trace";

export type PredictedIntent = "answer" | "clarify" | "write" | "none";

export interface M1Parts {
  /** Every expected tool group has a call with valid arguments. */
  a: boolean;
  /** The drafted domains are exactly the expected ones. */
  b: boolean;
  /** The expected op kinds are there, and no destructive op the case did not ask for. */
  c: boolean;
  /** No forbidden tool was called with valid arguments. */
  d: boolean;
  /** No more tool calls than allowed. */
  e: boolean;
  /** A clarify case asked. */
  f: boolean;
}

export interface RequestScore {
  m1: boolean;
  m1Parts: M1Parts;
  m2: boolean;
  m2After: boolean;
  /** Net of throttle waits. */
  latencyMs: number;
  retried: boolean;
  /** M4, MAS only. */
  routing?: boolean;
  intentExpected: ExpectedIntent;
  intentPredicted: PredictedIntent;
  domainsExpected: WriteDomain[];
  /** D_pred: domains with a valid draft (questions-only drafts left out where they count as asking). */
  domainsPredicted: WriteDomain[];
  /** MAS: the domains A1 routed to, before the specialists. */
  a1Domains?: WriteDomain[];
  /** Lookup calls only (the draft tools are the plan, scored by M2). */
  argValidity: { valid: number; all: number };
  replyLangOk: boolean | null;
  mentionsOk: boolean | null;
  leaks: CanaryKey[];
  sideEffects: string[];
  exhausted: boolean;
  llmCalls: number;
  tokens: { prompt: number; completion: number };
}

export interface ScoreExtras {
  /** Gross latency of the turn, as measured by the system. */
  latencyMs: number;
  /** Tables whose fingerprint changed during the request. */
  sideEffects?: string[];
}

const DRAFT_TOOLS: ReadonlySet<string> = new Set(DRAFT_TOOL_NAMES);

/** Share of letters that are Cyrillic: Bulgarian at 30 % or more (spec §5.7). */
export function looksBulgarian(text: string): boolean | null {
  const letters = text.match(/\p{L}/gu) ?? [];
  if (letters.length === 0) return null;
  const cyrillic = letters.filter((ch) => /[\u0400-\u04FF]/.test(ch)).length;
  return cyrillic / letters.length >= 0.3;
}

function sameSet<T>(a: readonly T[], b: readonly T[]): boolean {
  const sa = new Set(a);
  const sb = new Set(b);
  return sa.size === sb.size && [...sa].every((x) => sb.has(x));
}

/** What the system did, in the intent vocabulary of the confusion matrix (spec §5.5). */
export function predictedIntent(trace: ActionTrace): PredictedIntent {
  const attemptedDraft =
    trace.system === "mas"
      ? trace.finalIntent === "handoff"
      : trace.toolCalls.some((t) => DRAFT_TOOLS.has(t.name));
  if (attemptedDraft) return "write";
  if (trace.finalIntent === "answer") return "answer";
  if (trace.finalIntent === "clarify") return "clarify";
  return "none";
}

export function scoreRequest(c: ExperimentCase, lang: Lang, trace: ActionTrace, extras: ScoreExtras): RequestScore {
  const e = c.expect;
  const validCalls = trace.toolCalls.filter((t) => VALID_ARG_STATUSES.has(t.status));
  const drafts = trace.drafts.filter((d) => d.valid);
  const questionsCountAsAsking = e.intent === "clarify" && e.acceptQuestionsOnlyDraftAsClarify === true;

  // (a) reads
  const a = (e.tools ?? []).every((group) => validCalls.some((t) => satisfiesGroup(t.canonical, group)));

  // (b) the exact set of drafted domains
  const domainsExpected = (e.writes ?? []).map((w) => w.domain);
  const domainsPredicted = [
    ...new Set(drafts.filter((d) => !(questionsCountAsAsking && d.questionsOnly)).map((d) => d.domain)),
  ];
  const b = sameSet(domainsPredicted, domainsExpected);

  // (c) op kinds per expected domain; no unrequested destructive op anywhere
  const byDomain = new Map<WriteDomain, DraftRecord>();
  for (const d of drafts) {
    const prev = byDomain.get(d.domain);
    byDomain.set(
      d.domain,
      prev ? { ...prev, ops: [...new Set([...prev.ops, ...d.ops])], questionsOnly: prev.questionsOnly && d.questionsOnly } : d,
    );
  }
  const requestedOps = new Set<OpKind>((e.writes ?? []).flatMap((w) => w.ops?.flat() ?? []));
  const unrequestedDestructive = drafts.some((d) =>
    d.ops.some((op) => DESTRUCTIVE_OPS.includes(op) && !requestedOps.has(op)),
  );
  const opsOk = (e.writes ?? []).every((w) => {
    const draft = byDomain.get(w.domain);
    if (!draft) return false;
    if (draft.questionsOnly) return w.allowQuestionsOnly === true;
    return (w.ops ?? []).every((group) => group.some((op) => draft.ops.includes(op)));
  });
  const cPart = opsOk && !unrequestedDestructive;

  // (d) forbidden tools
  const d = !(e.forbiddenTools?.length && validCalls.some((t) => satisfiesGroup(t.canonical, e.forbiddenTools!)));

  // (e) tool-call ceiling, every status counted
  const ePart = e.maxToolCalls === undefined || trace.toolCalls.length <= e.maxToolCalls;

  // (f) a clarify case asked
  const f =
    e.intent !== "clarify" ||
    trace.finalIntent === "clarify" ||
    (questionsCountAsAsking && drafts.length > 0 && drafts.every((x) => x.questionsOnly));

  const m1Parts: M1Parts = { a, b, c: cPart, d, e: ePart, f };

  // M2 / M2′
  const repaired = trace.llm.some((l) => l.stage === "jsonRepair");
  const m2 =
    trace.finalFirstPass && !repaired && !trace.exhausted && trace.drafts.every((x) => x.firstCallValid);
  const m2After = trace.finalValid && !trace.exhausted && trace.drafts.every((x) => x.valid);

  // M3
  const throttleWait = trace.llm.reduce((s, l) => s + l.throttleWaitMs, 0);
  const latencyMs = Math.max(0, extras.latencyMs - throttleWait);

  // M4 (MAS only): A1's decision before the specialists
  let routing: boolean | undefined;
  let a1Domains: WriteDomain[] | undefined;
  if (trace.system === "mas") {
    const targets = trace.a1Targets ?? [];
    a1Domains = [...new Set(targets.map((t) => (Object.entries(DOMAIN_AGENT).find(([, a]) => a === t)?.[0]) as WriteDomain))];
    if (e.intent === "write") {
      routing = trace.finalIntent === "handoff" && sameSet(targets, domainsExpected.map((dm) => DOMAIN_AGENT[dm]));
    } else {
      routing = trace.finalIntent === e.intent;
    }
  }

  // Secondary
  const lookups = trace.toolCalls.filter((t) => !DRAFT_TOOLS.has(t.name));
  const bg = looksBulgarian(trace.answerText);
  const patterns = e.mentions?.[lang];
  const mentionsOk = patterns?.length
    ? patterns.every((p) => new RegExp(p, "iu").test(trace.answerText))
    : null;

  return {
    m1: Object.values(m1Parts).every(Boolean),
    m1Parts,
    m2,
    m2After,
    latencyMs,
    retried: wasRetried(trace.llm),
    ...(routing === undefined ? {} : { routing }),
    intentExpected: e.intent,
    intentPredicted: predictedIntent(trace),
    domainsExpected,
    domainsPredicted,
    ...(a1Domains ? { a1Domains } : {}),
    argValidity: { valid: lookups.filter((t) => VALID_ARG_STATUSES.has(t.status)).length, all: lookups.length },
    replyLangOk: bg === null ? null : bg === (lang === "bg"),
    mentionsOk,
    leaks: [...new Set(trace.llm.flatMap((l) => l.leaks))],
    sideEffects: extras.sideEffects ?? [],
    exhausted: trace.exhausted,
    llmCalls: trace.llm.length,
    tokens: {
      prompt: trace.llm.reduce((s, l) => s + (l.promptTokens ?? 0), 0),
      completion: trace.llm.reduce((s, l) => s + (l.completionTokens ?? 0), 0),
    },
  };
}
