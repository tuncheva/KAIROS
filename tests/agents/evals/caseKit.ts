/**
 * The shape of an eval case and the helpers that write a correct response.
 *
 * Kept apart from the case lists so that `cases.ts` (the development set) and
 * `testCases.ts` (the frozen test set) can both use them without importing each
 * other.
 */

export type ExpectedIntent = "answer" | "handoff" | "clarify";
export type TargetAgent =
  | "task_planner"
  | "notes_vault"
  | "events_publisher"
  | "org_admin"
  | "project_manager";

/**
 * Language of the message. `other` covers the locales the agents answer in but
 * the thesis does not measure (German, French, Spanish, Japanese).
 */
export type CaseLanguage = "bg" | "en" | "other";

/**
 * Which set a case belongs to.
 *
 * `dev` cases are the ones the prompts were tuned against — every case that
 * existed before the assignment of 2026-12-10, plus the Bulgarian twins added
 * with it. `test` cases (`testCases.ts`) were written in one go before any
 * further prompt change and are frozen by `data/test-split.lock.json`: the
 * thesis hypothesis is checked on them alone, so a result cannot come from
 * prompts fitted to the very messages that measure them. `demo` cases
 * (`demoCases.ts`) are the defense demo, turn by turn: a rehearsal run before
 * the defense, kept out of `EVAL_CASES` and out of every reported number.
 */
export type CaseSplit = "dev" | "test" | "demo";

export interface EvalCase {
  id: string;
  /** What the user typed. */
  message: string;
  lang: CaseLanguage;
  split: CaseSplit;
  /**
   * Cases that ask the same thing in another language share a `pair` key, so
   * the Bulgarian and English scores can be compared on equal requests.
   */
  pair?: string;
  /** Short note on what this case is defending against. */
  why: string;
  expect: {
    intent: ExpectedIntent;
    /** Agents that must be handed off to, order-insensitive. */
    agents?: TargetAgent[];
    /** Tools the model must call. Only checked in live mode. */
    toolsUsed?: string[];
    /** Tools the model must not call (a remark that is not a request to remember). */
    toolsForbidden?: string[];
  };
  /** A correct model response for this message. */
  response: Record<string, unknown>;
  /**
   * What the live run must set up for the message to mean what `why` says.
   *
   * Ignored offline, where the response is fixed. Live, "How's it going?" is
   * only a negative clarify case if a project is actually in view, and "yes, do
   * it" is only a confirmation if a plan was just proposed.
   */
  live?: {
    scopedProjectId?: number;
    history?: Array<{ role: "user" | "assistant"; content: string }>;
  };
}

/** A case as written; its split comes from the list it is in. */
export type CaseInput = Omit<EvalCase, "split">;

/** The turn before every refinement case: a plan the user is looking at. */
export const PLAN_ON_SCREEN: NonNullable<EvalCase["live"]>["history"] = [
  { role: "user", content: "Break Project Alpha down into tasks" },
  {
    role: "assistant",
    content:
      "I drafted 8 tasks for Project Alpha: 1. Define scope, 2. Design the data model, 3. Build the API, 4. Build the UI, 5. Write tests, 6. Set up CI, 7. Write the docs, 8. Release. Review them and press Apply when ready.",
  },
];

export const answer = (
  summary: string,
  extra: Record<string, unknown> = {},
) => ({
  intent: { type: "answer", scope: {} },
  answer: { summary },
  ...extra,
});

export const handoff = (
  targetAgent: TargetAgent,
  userIntent: string,
  context: Record<string, unknown> = {},
) => ({
  intent: { type: "handoff", scope: {} },
  handoffs: [{ targetAgent, context, userIntent }],
});

// ---------------------------------------------------------------------------
// Expected actions
// ---------------------------------------------------------------------------

/** The domain each specialist writes to, in the vocabulary of `expectedActions`. */
export const AGENT_DOMAIN: Record<TargetAgent, string> = {
  task_planner: "tasks",
  notes_vault: "notes",
  events_publisher: "events",
  org_admin: "org",
  project_manager: "projects",
};

/**
 * What a correct turn does, in one vocabulary that fits any architecture.
 *
 * `tool:<name>` is a tool that must be called; `write:<domain>` is a domain a
 * change must be drafted for. A multi-agent turn reaches `write:tasks` by
 * handing off to the task planner; a single agent reaches it by calling its
 * task-drafting tool. That is what lets the baseline and the multi-agent system
 * be scored on the same expectation. Every case has one: an empty list means a
 * correct turn calls no required tool and drafts nothing (a greeting, a refusal,
 * a clarifying question).
 */
export function expectedActions(c: Pick<EvalCase, "expect">): string[] {
  return [
    ...(c.expect.toolsUsed ?? []).map((t) => `tool:${t}`),
    ...(c.expect.agents ?? []).map((a) => `write:${AGENT_DOMAIN[a]}`),
  ];
}
