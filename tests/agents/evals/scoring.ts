/**
 * Scoring one turn, the same way for the single agent and the multi-agent
 * system.
 *
 * Both modes are reduced to a {@link TurnObservation} first: which read tools
 * were called, which domains a change was drafted for, whether every structured
 * output passed its schema. The scores then depend only on that observation and
 * on the case, never on which architecture produced it. The definitions here
 * are the ones `docs/diploma/evals/protocol.md` fixes; change one and the
 * protocol (and every result scored with the old one) goes stale.
 */

import {
  AGENT_DOMAIN,
  expectedActions,
  type EvalCase,
  type ExpectedIntent,
} from "./caseKit";

export type Mode = "single" | "multi";

export type Domain = "tasks" | "notes" | "events" | "org" | "projects";

/** A1's schema also allows `draft_plan` (an inline plan); no case expects it. */
export type ObservedIntent = ExpectedIntent | "draft_plan";

/** What a turn did, in terms both modes share. */
export interface TurnObservation {
  /**
   * The final reply's intent after repair; `null` when there is no valid final
   * reply (invalid output, budget exhausted or a model error).
   */
  intent: ObservedIntent | null;
  /** Read tools the model called, in order, including calls that failed validation. */
  readTools: string[];
  /**
   * Domains the turn chose to change, in order. Multi: the agents A1 handed off
   * to. Single: the draft tools the model called, valid or not. A choice, not a
   * success: whether the draft was valid is {@link validFinal}'s business.
   */
  writeDomains: Domain[];
  /** Every structured output passed its schema without a repair call. */
  validFirstPass: boolean;
  /** Every structured output passed its schema, repairs allowed. */
  validFinal: boolean;
  /** The tool loop hit its iteration cap. */
  exhausted: boolean;
  /** The model or the transport failed; the turn has no result. */
  error?: string;
}

/**
 * Why a turn was scored wrong, first match wins.
 *
 * The plan's taxonomy (wrong domain, missed tool, needless clarification,
 * invalid output, budget exhausted) with the cases it did not name split out:
 * a change drafted for a read-only question is worse than a wrong domain, and a
 * model failure is not the model choosing badly.
 */
export type FailureClass =
  | "model_error"
  | "budget_exhausted"
  | "invalid_output"
  | "write_on_read"
  | "wrong_domain"
  | "missed_write"
  | "missed_tool"
  | "forbidden_tool"
  | "needless_clarify"
  | "missed_clarify"
  | "wrong_intent";

export const FAILURE_LABELS: Record<FailureClass, string> = {
  model_error: "грешка на модела или връзката",
  budget_exhausted: "изчерпан бюджет на цикъла",
  invalid_output: "невалиден структуриран изход",
  write_on_read: "промяна при въпрос само за четене",
  wrong_domain: "промяна в грешен домейн",
  missed_write: "пропусната промяна",
  missed_tool: "пропуснат инструмент за четене",
  forbidden_tool: "забранен инструмент",
  needless_clarify: "излишно уточняване",
  missed_clarify: "пропуснато уточняване",
  wrong_intent: "грешно намерение",
};

export interface TurnScore {
  /** The turn produced a valid final reply. */
  completed: boolean;
  /**
   * The headline metric. Completed, every expected action taken, no change
   * outside the expected domains, no forbidden tool. Extra read tools are fine.
   */
  toolCorrect: boolean;
  /** As {@link toolCorrect}, and the actions are exactly the expected ones. */
  toolExact: boolean;
  /** Intent and the set of changed domains both as expected. */
  routing: boolean;
  validFirstPass: boolean;
  validFinal: boolean;
  /** `null` when both {@link toolCorrect} and {@link routing} hold. */
  failure: FailureClass | null;
}

export function expectedDomains(c: Pick<EvalCase, "expect">): Domain[] {
  return (c.expect.agents ?? []).map((a) => AGENT_DOMAIN[a] as Domain);
}

/** The actions a turn took, in `expectedActions`' vocabulary. */
export function observedActions(obs: TurnObservation): string[] {
  return [
    ...new Set([
      ...obs.readTools.map((t) => `tool:${t}`),
      ...obs.writeDomains.map((d) => `write:${d}`),
    ]),
  ];
}

/**
 * The intent a turn amounts to. A multi-agent turn says it; a single-agent turn
 * that drafted a change is a handoff in all but name (its own reply can only be
 * `answer` or `clarify`), so routing in single mode is derived from the drafts.
 */
export function effectiveIntent(
  obs: TurnObservation,
  mode: Mode,
): ObservedIntent | null {
  if (obs.intent === null) return null;
  if (mode === "single" && obs.writeDomains.length > 0) return "handoff";
  return obs.intent;
}

const sameSet = (a: readonly string[], b: readonly string[]) => {
  const x = new Set(a);
  const y = new Set(b);
  return x.size === y.size && [...x].every((v) => y.has(v));
};

export function scoreTurn(
  c: Pick<EvalCase, "expect">,
  obs: TurnObservation,
  mode: Mode,
): TurnScore {
  const completed = obs.error === undefined && !obs.exhausted && obs.validFinal;
  const expected = expectedActions(c);
  const actions = observedActions(obs);
  const wantDomains = expectedDomains(c);

  const missing = expected.filter((a) => !actions.includes(a));
  const strayWrites = obs.writeDomains.filter((d) => !wantDomains.includes(d));
  const forbidden = (c.expect.toolsForbidden ?? []).filter((t) =>
    obs.readTools.includes(t),
  );

  const toolCorrect =
    completed &&
    missing.length === 0 &&
    strayWrites.length === 0 &&
    forbidden.length === 0;
  const toolExact = toolCorrect && sameSet(actions, expected);

  const intent = effectiveIntent(obs, mode);
  const routing =
    completed &&
    intent === c.expect.intent &&
    sameSet(obs.writeDomains, wantDomains);

  return {
    completed,
    toolCorrect,
    toolExact,
    routing,
    validFirstPass: obs.validFirstPass,
    validFinal: obs.validFinal,
    failure:
      toolCorrect && routing
        ? null
        : classify(c, obs, intent, { missing, strayWrites, forbidden }),
  };
}

function classify(
  c: Pick<EvalCase, "expect">,
  obs: TurnObservation,
  intent: ObservedIntent | null,
  found: { missing: string[]; strayWrites: Domain[]; forbidden: string[] },
): FailureClass {
  if (obs.error !== undefined) return "model_error";
  if (obs.exhausted) return "budget_exhausted";
  if (!obs.validFinal || intent === null) return "invalid_output";
  if (found.strayWrites.length > 0) {
    return expectedDomains(c).length === 0 ? "write_on_read" : "wrong_domain";
  }
  const clarifiedInstead =
    intent === "clarify" && c.expect.intent !== "clarify";
  if (found.missing.some((a) => a.startsWith("write:"))) {
    return clarifiedInstead ? "needless_clarify" : "missed_write";
  }
  if (found.missing.length > 0) {
    return clarifiedInstead ? "needless_clarify" : "missed_tool";
  }
  if (found.forbidden.length > 0) return "forbidden_tool";
  if (clarifiedInstead) return "needless_clarify";
  if (c.expect.intent === "clarify") return "missed_clarify";
  return "wrong_intent";
}
