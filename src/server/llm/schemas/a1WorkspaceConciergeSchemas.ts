import { z } from "zod";

import { plainString } from "~/server/llm/core/plainText";

/**
 * A1's output contract.
 *
 * Three additions over the original answer/handoff pair:
 *
 * - **`clarify`** (E-1). There was no way for A1 to ask a question back, so an
 *   ambiguous request — "add the tasks we talked about", with two candidate
 *   projects — had to resolve into a guess, and a wrong guess costs the user a
 *   whole draft/confirm cycle to undo. Asking is cheaper than being wrong.
 * - **`handoffs`** (E-2). One handoff per turn meant "break down Alpha, note the
 *   risks, and schedule the kickoff" silently became whichever third of the
 *   request A1 picked. The array is capped at three: enough for a compound
 *   sentence, small enough that a turn stays bounded.
 * - **`followUps`** (G-4). Two or three next questions, produced in the same
 *   call, so continuing a conversation costs the user no typing.
 */

export const ConciergeIntentSchema = z
  .object({
    type: z.enum(["answer", "handoff", "clarify", "draft_plan"]),
    scope: z
      .object({
        orgId: z.union([z.string(), z.number()]).optional(),
        projectId: z.union([z.string(), z.number()]).optional(),
      })
      .default({}),
  })
  .strip();

export const TargetAgentSchema = z.enum([
  "task_planner",
  "notes_vault",
  "events_publisher",
  "org_admin",
  "project_manager",
]);

export type TargetAgent = z.infer<typeof TargetAgentSchema>;

export const HandoffPlanSchema = z
  .object({
    targetAgent: TargetAgentSchema,
    context: z.record(z.unknown()).default({}),
    userIntent: z.string().min(1),
  })
  .strip();

export type HandoffPlan = z.infer<typeof HandoffPlanSchema>;

/**
 * A question back to the user, with the answers worth offering as one tap.
 *
 * `options` is deliberately short: a clarification with eight choices is not a
 * clarification, it is a menu, and it means A1 should have narrowed first.
 */
export const ClarifySchema = z
  .object({
    question: plainString(z.string().min(1).max(300)),
    options: z.array(plainString(z.string().min(1).max(80))).max(4).default([]),
  })
  .strip();

export const ActionPlanDraftSchema = z
  .object({
    readQueries: z.array(
      z
        .object({
          tool: z.string().min(1),
          input: z.unknown(),
        })
        .strip(),
    ),
    proposedChanges: z.array(
      z
        .object({
          summary: z.string().min(1),
          affectedEntities: z.array(
            z
              .object({
                type: z.string().min(1),
                id: z.union([z.string(), z.number()]).optional(),
              })
              .strip(),
          ),
        })
        .strip(),
    ),
    applyCalls: z.array(
      z
        .object({
          tool: z.string().min(1),
          input: z.unknown(),
        })
        .strip(),
    ),
  })
  .strip();

/**
 * A citation the UI can turn into a link.
 *
 * `ref` was free-form and rendered nowhere. It now carries a `kind:id` pair when
 * the model is pointing at a record, which is what lets the client deep-link it —
 * the whole value of a citation is that the reader can go and check it.
 */
export const CitationSchema = z
  .object({
    label: plainString(z.string().min(1)),
    ref: z.string().min(1),
  })
  .strip();

/**
 * Fill in `intent.type` when the model leaves it out.
 *
 * The type only restates which payload key is present, and models do drop it —
 * `"intent": { "scope": {} }` next to a perfectly good `answer`. Failing the
 * turn over that sent it to the JSON repair prompt, which sees neither the
 * schema nor the conversation and so cannot know which type was meant. Reading
 * it off the payload is exact; anything without a payload still fails.
 */
function inferIntentType(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
  const out = raw as Record<string, unknown>;
  const intent =
    typeof out.intent === "object" && out.intent !== null && !Array.isArray(out.intent)
      ? (out.intent as Record<string, unknown>)
      : out.intent === undefined
        ? {}
        : null;
  if (intent === null || intent.type !== undefined) return raw;

  const type = out.handoffs || out.handoff
    ? "handoff"
    : out.clarify
      ? "clarify"
      : out.draftPlan
        ? "draft_plan"
        : out.answer
          ? "answer"
          : undefined;
  if (!type) return raw;

  return { ...out, intent: { ...intent, type } };
}

/**
 * Remove payloads the model emitted as empty placeholders.
 *
 * Small models fill in every key they have seen: a correct handoff arrives with
 * `"answer": {}` and `"clarify": {}` beside it. The empty `answer` then fails
 * `summary`'s min length and sinks a turn that had everything it needed. An
 * empty payload says nothing, so it is dropped rather than repaired. One with
 * content is kept, because an answer beside a handoff is a real shape.
 */
function dropEmptyPayloads(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
  const out = { ...(raw as Record<string, unknown>) };
  const blank = (v: unknown) => typeof v !== "string" || v.trim().length === 0;
  const isEmptyObject = (v: unknown) =>
    typeof v === "object" && v !== null && !Array.isArray(v) && Object.keys(v).length === 0;

  const answer = out.answer as Record<string, unknown> | undefined;
  if (isEmptyObject(answer) || (answer && typeof answer === "object" && blank(answer.summary) && !answer.details)) {
    delete out.answer;
  }
  const clarify = out.clarify as Record<string, unknown> | undefined;
  if (isEmptyObject(clarify) || (clarify && typeof clarify === "object" && blank(clarify.question))) {
    delete out.clarify;
  }
  if (isEmptyObject(out.draftPlan)) delete out.draftPlan;
  return out;
}

const A1BaseSchema = z.preprocess(
  (raw) => inferIntentType(dropEmptyPayloads(raw)),
  z
  .object({
    intent: ConciergeIntentSchema,
    answer: z
      .object({
        summary: plainString(z.string().min(1)),
        details: z.array(plainString(z.string())).optional(),
      })
      .strip()
      .optional(),
    handoff: HandoffPlanSchema.optional(),
    /** Preferred over `handoff` when the request needs more than one agent. */
    handoffs: z.array(HandoffPlanSchema).max(3).optional(),
    clarify: ClarifySchema.optional(),
    draftPlan: ActionPlanDraftSchema.optional(),
    citations: z.array(CitationSchema).optional(),
    followUps: z.array(plainString(z.string().min(1).max(120))).max(3).optional(),
  })
  .strip(),
);

/**
 * Normalize the two handoff shapes into one.
 *
 * Models emit whichever of `handoff` / `handoffs` the prompt most recently
 * mentioned, and sometimes both. Rather than make every caller handle that,
 * validation collapses them: `handoffs` is always the authoritative list, and
 * `handoff` always mirrors its first entry so existing call sites keep working.
 */
export const A1OutputSchema = A1BaseSchema.transform((out) => {
  const list = out.handoffs?.length
    ? out.handoffs
    : out.handoff
      ? [out.handoff]
      : [];

  // Two handoffs to the same agent become one: the sub-agent would otherwise
  // draft twice against the same domain, and two confirm cards would stand for
  // one request. They are merged rather than the second dropped — "add a task
  // and move Ivan's to Maria" is two asks of the planner, and dropping the
  // second lost half the request without a word.
  const deduped: typeof list = [];
  for (const h of list) {
    const i = deduped.findIndex((d) => d.targetAgent === h.targetAgent);
    if (i === -1) {
      deduped.push(h);
      continue;
    }
    const first = deduped[i]!;
    deduped[i] = {
      targetAgent: first.targetAgent,
      context: { ...h.context, ...first.context },
      userIntent:
        first.userIntent === h.userIntent
          ? first.userIntent
          : `${first.userIntent}\n${h.userIntent}`,
    };
  }

  return {
    ...out,
    handoff: deduped[0],
    handoffs: deduped,
  };
});

export type A1Output = z.infer<typeof A1OutputSchema>;
