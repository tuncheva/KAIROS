/**
 * One user message, one server-side turn.
 *
 * A1 decides whether it can answer or needs a sub-agent, and when it hands off,
 * that sub-agent runs here — in the same request — so the caller gets a single
 * result to render.
 *
 * The client used to do this: read A1's `handoff.targetAgent`, then fire a second
 * tRPC mutation, then reconstruct state from the rendered bubble text. It also
 * second-guessed A1 entirely, routing any message containing "note" or "event"
 * straight to a write agent on a substring match — so "what events are coming
 * up?" reached the events *publisher* rather than a read-only answer, and only in
 * English. Routing belongs to the agent that was built for it.
 *
 * E-2: a turn may now run up to three sub-agents. "Break down Alpha, note the
 * risks, and schedule the kickoff" is one sentence and three domains, and the
 * single-handoff version silently delivered whichever third A1 picked. They run
 * concurrently, bounded at three, and each one's failure is contained to itself.
 */

import { TRPCError } from "@trpc/server";

import { createLogger } from "~/server/logger";
import { aiErrorCode, type AiErrorCode } from "~/server/llm/core/errorCodes";
import { mayAutoApplyInRun, withRunTaint } from "~/server/llm/core/runTaint";
import { conversationExcerpt } from "~/server/llm/prompts/handoffContext";
import { pageHandoffContext } from "~/server/llm/prompts/pageContext";
import type {
  A1Output,
  HandoffPlan,
  TargetAgent,
} from "~/server/llm/schemas/a1WorkspaceConciergeSchemas";
import type { TaskPlanDraft } from "~/server/llm/schemas/a2TaskPlannerSchemas";
import type { NotesVaultDraft } from "~/server/llm/schemas/a3NotesVaultSchemas";
import type { EventsPublisherDraft } from "~/server/llm/schemas/a4EventsPublisherSchemas";
import type { OrgAdminDraft } from "~/server/llm/schemas/a5OrgAdminSchemas";
import type { ProjectManagerDraft } from "~/server/llm/schemas/a6ProjectManagerSchemas";

import { a1Concierge } from "./a1Concierge";
import { a2TaskPlanner } from "./a2TaskPlanner";
import { autoApplyNotesPlan, autoApplyTaskPlan, type AutoApplied } from "./autoApply";
import { a3NotesVault } from "./a3NotesVault";
import { a4EventsPublisher } from "./a4EventsPublisher";
import { a5OrgAdmin } from "./a5OrgAdmin";
import { a6ProjectManager } from "./a6ProjectManager";
import type { AgentDraftInput } from "./shared";

const log = createLogger("agent.handoff");

/** Hard ceiling on sub-agents per turn, independent of what the schema allowed. */
const MAX_SUB_AGENTS = 3;

export type AgentPlan =
  /**
   * `autoApplied` is set when a small plan was applied without waiting for
   * Confirm (see `autoApply.ts`); the chat shows a receipt with Undo instead of
   * the confirm card.
   */
  | { kind: "tasks"; draftId: string; plan: TaskPlanDraft; autoApplied?: AutoApplied }
  | { kind: "notes"; draftId: string; plan: NotesVaultDraft; autoApplied?: AutoApplied }
  | { kind: "events"; draftId: string; plan: EventsPublisherDraft }
  | { kind: "org"; draftId: string; plan: OrgAdminDraft }
  | { kind: "project_manager"; draftId: string; plan: ProjectManagerDraft };

/** What one sub-agent said to the user in a turn, as kept in the history. */
export interface HandoffReply {
  agent: TargetAgent;
  summary?: string;
  /** Questions it asked. The user's next message is usually the answer. */
  questions?: string[];
}

const AGENT_FOR_KIND: Record<AgentPlan["kind"], TargetAgent> = {
  tasks: "task_planner",
  notes: "notes_vault",
  events: "events_publisher",
  org: "org_admin",
  project_manager: "project_manager",
};

/**
 * The sub-agents' side of a turn, for the stored history.
 *
 * The history used to keep only A1's output, which on a handoff turn says
 * "passed this to Daedalus" and nothing more. When Daedalus then asked for the
 * project's name, the user's answer reached A1, which had no record of the
 * question and read the answer as a new request. Storing what each sub-agent
 * said lets the next turn see the question it is answering.
 */
export function handoffReplies(plans: AgentPlan[]): HandoffReply[] {
  return plans.flatMap((p) => {
    const plan = p.plan as { summary?: unknown; questions?: unknown };
    const summary = typeof plan.summary === "string" ? plan.summary : undefined;
    const questions = Array.isArray(plan.questions)
      ? plan.questions.filter((q): q is string => typeof q === "string" && q.length > 0)
      : [];
    if (!summary && questions.length === 0) return [];
    return [
      {
        agent: AGENT_FOR_KIND[p.kind],
        ...(summary ? { summary } : {}),
        ...(questions.length > 0 ? { questions } : {}),
      },
    ];
  });
}

export type AgentTurnResult = {
  /** A1's own draft id, always present. */
  draftId: string;
  /** Whatever A1 produced, including its handoff decisions. */
  a1: A1Output;
  /** Every plan produced this turn, in the order A1 asked for them. */
  plans: AgentPlan[];
  /**
   * The first plan, for callers that only ever render one.
   *
   * Kept so the existing chat UI keeps working unchanged while `plans` becomes
   * the thing to read.
   */
  plan?: AgentPlan;
  /**
   * One entry per handoff that failed, as text for the log and the
   * evaluation. Never shown to a user: it carries upstream messages.
   */
  handoffErrors: string[];
  /** The same failures as the user may see them: which agent, and a code. */
  handoffFailures: HandoffFailure[];
};

/** A failed handoff, safe to show: the agent and a code the client translates. */
export interface HandoffFailure {
  agent: TargetAgent;
  code: AiErrorCode;
}

export interface AgentTurnInput extends Omit<AgentDraftInput, "agentId"> {
  /** Fires when a sub-agent starts, so a streaming caller can show progress. */
  onSubAgent?: (agent: string) => void;
  /**
   * E-3 — the task plan currently on screen, if the user is refining it.
   *
   * The client sends this whenever an unapplied plan is still rendered, so
   * "actually, make the third one urgent" revises that plan instead of drafting
   * a second one beside it.
   */
  priorTaskDraftId?: string;
  /**
   * A sub-agent the user chose explicitly, bypassing A1's routing.
   *
   * Unset means Auto, which is the default and the path every existing caller
   * takes. Validate with `isPinnable` before setting it: the value reaches
   * `runHandoff`'s switch, and that switch is exhaustive over `TargetAgent`
   * rather than defensive.
   */
  pinnedAgent?: TargetAgent;
}

function errorText(err: unknown): string {
  if (err instanceof TRPCError || err instanceof Error) {
    // A plan that did not parse keeps its schema detail on `cause`; the
    // evaluation and the log want it, a user never sees this text.
    const cause = err.cause instanceof Error ? `: ${err.cause.message}` : "";
    return `${err.message}${cause}`;
  }
  return "The sub-agent failed to produce a plan.";
}

/** How {@link dispatchHandoffs} runs the sub-agents. */
export interface DispatchOptions {
  /**
   * `false` drafts only: a small plan is never applied on its own, whatever the
   * user's settings say. For the evaluation, which must not write. Unset (the
   * product's path) keeps auto-apply as the user configured it.
   */
  autoApply?: boolean;
}

/**
 * Run one handoff.
 *
 * Returns a plan or throws; the caller decides what a failure means for the turn
 * as a whole.
 */
async function runHandoff(
  input: AgentTurnInput,
  handoff: HandoffPlan,
  fallbackMessage: string,
  opts?: DispatchOptions,
): Promise<AgentPlan> {
  // ADR-0012: a run that read other users' public content or a fetched
  // document applies nothing on its own; every plan waits for Confirm.
  const mayAutoApply = opts?.autoApply !== false && mayAutoApplyInRun();
  const message = handoff.userIntent || fallbackMessage;
  // The page goes along with whatever A1 collected, so a sub-agent knows which
  // note "this" is even when A1's paraphrase did not repeat it — and on a
  // pinned turn, where A1 never ran, it is the only way the page arrives at all.
  // A1's own `currentPage`, should it ever write one, wins.
  //
  // The last turns go along too (`recentConversation`): what A1 did not
  // repeat — a date given two turns ago, the answer to the specialist's own
  // question — was otherwise lost on the way.
  const recentConversation = conversationExcerpt(input.conversationHistory);
  const handoffContext = {
    ...pageHandoffContext(input.pageContext),
    ...(recentConversation.length > 0 ? { recentConversation } : {}),
    ...handoff.context,
  };

  // The sub-agent detects its reply language from the message it is given, and
  // that message is A1's paraphrase — so a paraphrase normalized to English
  // silently answered a Bulgarian request in English. Every sub-agent also gets
  // the user's own words, for language only. `undefined` when the paraphrase
  // already *is* the user's words, so nothing is added where nothing is needed.
  const originalMessage = message === fallbackMessage ? undefined : fallbackMessage;

  switch (handoff.targetAgent) {
    case "task_planner": {
      input.onSubAgent?.("task_planner");
      const res = await a2TaskPlanner.taskPlannerDraft({
        ctx: input.ctx,
        message,
        scope: {
          orgId: input.scope?.orgId,
          projectId:
            typeof input.scope?.projectId === "number"
              ? input.scope.projectId
              : undefined,
        },
        handoffContext,
        originalMessage,
        priorDraftId: input.priorTaskDraftId,
      });
      const autoApplied = mayAutoApply
        ? await autoApplyTaskPlan(input.ctx, res.draftId, res.plan)
        : null;
      return {
        kind: "tasks",
        draftId: res.draftId,
        plan: res.plan,
        ...(autoApplied ? { autoApplied } : {}),
      };
    }

    case "notes_vault": {
      input.onSubAgent?.("notes_vault");
      const res = await a3NotesVault.notesVaultDraft({
        ctx: input.ctx,
        message,
        handoffContext,
        originalMessage,
      });
      const autoApplied = mayAutoApply
        ? await autoApplyNotesPlan(input.ctx, res.draftId, res.plan)
        : null;
      return {
        kind: "notes",
        draftId: res.draftId,
        plan: res.plan,
        ...(autoApplied ? { autoApplied } : {}),
      };
    }

    case "events_publisher": {
      input.onSubAgent?.("events_publisher");
      const res = await a4EventsPublisher.eventsPublisherDraft({
        ctx: input.ctx,
        message,
        handoffContext,
        originalMessage,
      });
      return { kind: "events", draftId: res.draftId, plan: res.plan };
    }

    case "org_admin": {
      input.onSubAgent?.("org_admin");
      const res = await a5OrgAdmin.orgAdminDraft({
        ctx: input.ctx,
        message,
        handoffContext,
        originalMessage,
      });
      return { kind: "org", draftId: res.draftId, plan: res.plan };
    }

    case "project_manager": {
      input.onSubAgent?.("project_manager");
      const res = await a6ProjectManager.projectManagerDraft({
        ctx: input.ctx,
        message,
        handoffContext,
        originalMessage,
      });
      return { kind: "project_manager", draftId: res.draftId, plan: res.plan };
    }
  }
}

/**
 * Run one sub-agent directly, because the user asked for it by name.
 *
 * A1 is skipped entirely rather than asked to route to a foregone conclusion:
 * that is a model call whose answer is already known, and it could disagree.
 *
 * The synthetic `A1Output` is what keeps every caller working. `AgentTurnResult`
 * promises an `a1` field, and the chat renders a plan the same way whether A1
 * chose the agent or the user did. It carries no `answer` — inventing prose
 * here would put words in A1's mouth that A1 never produced, and the UI already
 * treats `answer` as optional and renders the plan instead.
 *
 * A failure is *not* swallowed the way it is in the Auto path. There, A1's answer
 * is still worth delivering alongside "I couldn't draft that"; here the requested
 * agent is the entire turn, so its failure is the turn's failure and the caller
 * should see the real error.
 */
async function runPinnedTurn(
  input: AgentTurnInput,
  targetAgent: TargetAgent,
): Promise<AgentTurnResult> {
  log.debug("pinned turn, bypassing A1 routing", { targetAgent });

  const handoff: HandoffPlan = {
    targetAgent,
    context: {},
    userIntent: input.message,
  };

  const plan = await runHandoff(input, handoff, input.message);

  const a1 = {
    intent: { type: "handoff" as const, scope: {} },
    handoff,
    handoffs: [handoff],
  } as A1Output;

  return {
    draftId: plan.draftId,
    a1,
    plans: [plan],
    plan,
    handoffErrors: [],
    handoffFailures: [],
  };
}

/**
 * Run A1, then whichever sub-agents it hands off to.
 *
 * A failing sub-agent does not fail the turn: A1's answer is already useful, and
 * "I couldn't draft that" beats a 500 that discards both. With several handoffs,
 * one failing does not stop the others either — two plans and one apology is a
 * better turn than nothing.
 */
export function runAgentTurn(input: AgentTurnInput): Promise<AgentTurnResult> {
  // One run: what A1 reads decides what the specialists may apply on their own.
  return withRunTaint(() => runTrackedTurn(input));
}

async function runTrackedTurn(input: AgentTurnInput): Promise<AgentTurnResult> {
  if (input.pinnedAgent) return runPinnedTurn(input, input.pinnedAgent);

  const { draftId, outputJson } = await a1Concierge.draft({
    ...input,
    agentId: "workspace_concierge",
  });

  const a1 = outputJson;

  if (a1.intent.type !== "handoff" || a1.handoffs.length === 0) {
    return { draftId, a1, plans: [], handoffErrors: [], handoffFailures: [] };
  }

  const { plans, handoffErrors, handoffFailures } = await dispatchHandoffs(
    input,
    a1.handoffs,
  );
  return { draftId, a1, plans, plan: plans[0], handoffErrors, handoffFailures };
}

/**
 * Run the sub-agents A1 handed off to, and collect what they produced.
 *
 * Split out of {@link runAgentTurn} so the evaluation can run A1 and the
 * specialists exactly as the product does, with `autoApply: false` so nothing
 * is written. At most {@link MAX_SUB_AGENTS} run; a failure is contained to its
 * own handoff and reported in `handoffErrors`.
 */
export async function dispatchHandoffs(
  input: AgentTurnInput,
  requested: HandoffPlan[],
  opts?: DispatchOptions,
): Promise<{
  plans: AgentPlan[];
  handoffErrors: string[];
  handoffFailures: HandoffFailure[];
}> {
  const handoffs = requested.slice(0, MAX_SUB_AGENTS);

  // Concurrently, bounded by `MAX_SUB_AGENTS`.
  //
  // These used to run one after another, on the reasoning that parallel
  // sub-agents would multiply a turn's peak load. They do — by at most three,
  // and every call is still charged: the turn's usage meter settles each
  // sub-agent's calls against the daily limit, and the run budget bounds them
  // (ADR-0010, ADR-0011). Running them in turn cost the user three model calls
  // end to end for a request they wrote as one sentence.
  //
  // The agents are independent by construction: the schema merges two handoffs
  // to one agent into one, so no two here write the same kind of draft, and
  // none sees another's result — the prompt says so, and a dependent request
  // waits for the next turn (ADR-0017). A small plan may be applied on its own
  // (`autoApply.ts`); the rest are drafts for review.
  const settled = await Promise.allSettled(
    handoffs.map((handoff) => runHandoff(input, handoff, input.message, opts)),
  );

  // Rebuilt in A1's order rather than completion order: `plans[0]` is the one a
  // single-plan client renders, and that has to stay the plan A1 asked for first.
  const plans: AgentPlan[] = [];
  const handoffErrors: string[] = [];
  const handoffFailures: HandoffFailure[] = [];

  settled.forEach((outcome, i) => {
    if (outcome.status === "fulfilled") {
      plans.push(outcome.value);
      return;
    }
    log.error("handoff sub-agent failed", {
      targetAgent: handoffs[i]?.targetAgent,
      err: outcome.reason,
    });
    handoffErrors.push(errorText(outcome.reason));
    handoffFailures.push({
      agent: handoffs[i]!.targetAgent,
      code: aiErrorCode(outcome.reason),
    });
  });

  return { plans, handoffErrors, handoffFailures };
}
