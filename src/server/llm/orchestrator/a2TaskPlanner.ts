/**
 * A2 — Task Planner: draft, confirm and apply a plan of task changes.
 *
 * Apply is the security-critical path: it binds to `draft.projectId` (the value this
 * server wrote) rather than `plan.scope.projectId` (which round-trips through the
 * model), and requires a capability per operation kind so the agent cannot launder
 * a permission the caller lacks.
 */

import { TRPCError } from "@trpc/server";
import crypto from "node:crypto";

import { buildBeforeImage } from "~/server/llm/beforeImage";
import { and, eq, inArray } from "drizzle-orm";

import type { TRPCContext } from "~/server/api/trpc";
import {
  assertProjectAccess,
  assertProjectPermission,
  projectPermissionAllows,
} from "~/server/api/authz";

import {
  TaskPlanDraftSchema,
  TaskPlanModelOutputSchema,
  type TaskPlanDraft,
} from "~/server/llm/schemas/a2TaskPlannerSchemas";

import { buildA2Context } from "~/server/llm/context/a2ContextBuilder";

import { getA2SystemPrompt } from "~/server/llm/prompts/a2Prompts";

import { A1_READ_TOOLS } from "~/server/llm/tools/a1/readTools";

import { completeJson } from "~/server/llm/core/jsonRepair";

import { replyLanguageMessages } from "~/server/llm/prompts/replyLanguage";
import { fixedReplyLanguage } from "~/server/llm/prompts/languageRules";
import { applyTaskDefaults } from "~/server/llm/agents/defaults";

import { localized, resolveUserLocale, type LocalizedText } from "~/server/llm/locale";
import { loadAgentConfigSource } from "~/server/llm/agents/config";
import { agentNameFor } from "~/lib/agentNames";
import { inProjectScope } from "~/lib/agentSettings";

import {
  tasks,
  taskActivityLog,
  taskComments,
  taskDependencies,
  agentTaskPlannerDrafts,
  agentTaskPlannerApplies,
  organizationMembers,
} from "~/server/db/schema";
import {
  createDraftId,
  requireUserId,
  computePlanHash,
  mintConfirmationToken,
  readConfirmationToken,
  tokenStillUsable,
  withDraftClaim,
} from "./shared";
import {
  notifyTaskAssignmentChanged,
  notifyTaskCreated,
  notifyTaskDeleted,
  notifyTaskDetailsChanged,
  notifyTaskStatusChanged,
} from "~/server/notifications/workNotices";

type TaskRowForNotice = {
  id: number;
  title: string;
  status: "pending" | "in_progress" | "completed" | "blocked";
  priority: "low" | "medium" | "high" | "urgent";
  dueDate: Date | null;
  assignedToId: string | null;
  createdById: string | null;
};

/**
 * The rows an apply is about to touch, as the notices need them, read *before*
 * the writes — a deleted task cannot be named afterwards, and "reassigned away
 * from you" needs to know who had it.
 */
async function loadTasksForNotice(
  ctx: TRPCContext,
  projectId: number,
  plan: Pick<TaskPlanDraft, "updates" | "statusChanges" | "deletes">,
): Promise<Map<number, TaskRowForNotice>> {
  const ids = [
    ...plan.updates.map((u) => u.taskId),
    ...plan.statusChanges.map((s) => s.taskId),
    ...plan.deletes.filter((d) => d.dangerous).map((d) => d.taskId),
  ];
  if (ids.length === 0) return new Map();

  const rows = await ctx.db
    .select({
      id: tasks.id,
      title: tasks.title,
      status: tasks.status,
      priority: tasks.priority,
      dueDate: tasks.dueDate,
      assignedToId: tasks.assignedToId,
      createdById: tasks.createdById,
    })
    .from(tasks)
    .where(and(inArray(tasks.id, [...new Set(ids)]), eq(tasks.projectId, projectId)));

  return new Map(rows.map((r) => [r.id, r]));
}

/**
 * The same notices `task.create` / `task.update` / `task.updateStatus` /
 * `task.delete` send, for the writes an approved plan just made. Without this
 * the assistant was a way to assign, reschedule or delete someone's work without
 * them ever hearing about it.
 *
 * `actorId` is the user the agent acted for, so their own changes stay silent
 * for them exactly as they would from the UI.
 */
async function notifyAppliedTaskOps(
  ctx: TRPCContext,
  input: {
    actorId: string;
    projectId: number;
    before: Map<number, TaskRowForNotice>;
    created: Array<{ title: string; assignedToId: string | null }>;
    updates: TaskPlanDraft["updates"];
    statusChanges: TaskPlanDraft["statusChanges"];
    deletes: TaskPlanDraft["deletes"];
  },
): Promise<void> {
  const { actorId, projectId, before } = input;

  for (const task of input.created) {
    await notifyTaskCreated(ctx.db, { actorId, projectId, task });
  }

  for (const u of input.updates) {
    const prev = before.get(u.taskId);
    if (!prev) continue;
    const taskTitle = u.patch.title ?? prev.title;
    const nextAssignee =
      "assignedToId" in u.patch ? (u.patch.assignedToId ?? null) : prev.assignedToId;

    if (nextAssignee !== prev.assignedToId) {
      await notifyTaskAssignmentChanged(ctx.db, {
        actorId,
        projectId,
        taskTitle,
        previousAssigneeId: prev.assignedToId,
        newAssigneeId: nextAssignee,
      });
    } else {
      await notifyTaskDetailsChanged(ctx.db, {
        actorId,
        projectId,
        taskTitle,
        assigneeId: prev.assignedToId,
        dueDate:
          "dueDate" in u.patch
            ? { from: prev.dueDate, to: u.patch.dueDate ? new Date(u.patch.dueDate) : null }
            : undefined,
        priority:
          u.patch.priority !== undefined
            ? { from: prev.priority, to: u.patch.priority }
            : undefined,
      });
    }
  }

  for (const s of input.statusChanges) {
    const prev = before.get(s.taskId);
    if (!prev) continue;
    await notifyTaskStatusChanged(ctx.db, {
      actorId,
      projectId,
      task: prev,
      oldStatus: prev.status,
      newStatus: s.status,
    });
  }

  for (const d of input.deletes) {
    if (!d.dangerous) continue;
    const prev = before.get(d.taskId);
    if (!prev) continue;
    await notifyTaskDeleted(ctx.db, { actorId, projectId, task: prev });
  }
}

/**
 * The plan a refinement is revising, as JSON, or null.
 *
 * Never throws. A stale or foreign draft id means "no prior plan", so the turn
 * degrades to a normal draft rather than failing — the user asked for a change,
 * and answering with a fresh plan beats answering with an error.
 */
async function loadRefinablePlan(
  ctx: TRPCContext,
  draftId: string,
  userId: string,
): Promise<string | null> {
  const [row] = await ctx.db
    .select({
      planJson: agentTaskPlannerDrafts.planJson,
      status: agentTaskPlannerDrafts.status,
      userId: agentTaskPlannerDrafts.userId,
    })
    .from(agentTaskPlannerDrafts)
    .where(eq(agentTaskPlannerDrafts.id, draftId))
    .limit(1);

  if (row?.userId !== userId) return null;
  if (row.status === "applied" || row.status === "expired") return null;

  return row.planJson;
}

/**
 * The last resort when the model drafted tasks with no project to put them in.
 *
 * Injected by this server, so it is the one sentence in an A2 reply the model did
 * not write — and it used to be English regardless of who was reading it.
 * Only used when the model asked nothing of its own; its own question is already
 * in the right language.
 */
/** Shown instead of a plan when the project is outside the scope a workspace admin set. */
const OUT_OF_SCOPE: LocalizedText = {
  en: "In this workspace, {name} can only work in the projects chosen for it in Settings → AI, and this project isn’t one of them.",
  bg: "В това работно пространство {name} може да работи само в проектите, избрани за него в Настройки → AI, а този проект не е сред тях.",
  de: "In diesem Arbeitsbereich darf {name} nur in den unter Einstellungen → KI ausgewählten Projekten arbeiten, und dieses Projekt gehört nicht dazu.",
  es: "En este espacio de trabajo, {name} solo puede trabajar en los proyectos elegidos para él en Ajustes → IA, y este proyecto no es uno de ellos.",
  fr: "Dans cet espace de travail, {name} ne peut travailler que dans les projets choisis pour lui dans Paramètres → IA, et ce projet n’en fait pas partie.",
};

const NEEDS_PROJECT_QUESTION: LocalizedText = {
  en: "Which project should I add these tasks to? Please specify the project name.",
  bg: "В кой проект да добавя тези задачи? Моля, укажете името на проекта.",
};

export const a2TaskPlanner = {
  async taskPlannerDraft(input: {
    ctx: TRPCContext;
    message: string;
    scope?: { orgId?: string | number; projectId?: number };
    handoffContext?: Record<string, unknown>;
    /**
     * The user's own words this turn, when `message` is another agent's
     * paraphrase of them. Used to pin the reply language, nothing else.
     */
    originalMessage?: string;
    /**
     * E-3 — the plan this message is refining.
     *
     * "Change the third one's due date to Friday and drop the seventh" used to
     * produce a brand-new plan from the original request, losing every edit the
     * user had already accepted and often renumbering the items they were
     * referring to. With the prior plan in context the model revises it instead,
     * and the resulting hash is recomputed so the confirmation token binds to
     * what the user actually last saw.
     */
    priorDraftId?: string;
  }): Promise<{ draftId: string; plan: TaskPlanDraft }> {
    const userId = requireUserId(input.ctx);

    // Allow draft calls without projectId. A2 will respond with questionsForUser.
    // Try to resolve projectId from handoffContext (A1 may pass it there) or from project name.
    const hc = input.handoffContext ?? {};
    const requestedNameRaw = hc.projectName;
    const requestedName =
      typeof requestedNameRaw === "string" ? requestedNameRaw.trim() : "";

    let resolvedProjectId: number | undefined = input.scope?.projectId;

    // A1 may include projectId directly in the handoff context
    if (!resolvedProjectId && typeof hc.projectId === "number") {
      resolvedProjectId = hc.projectId;
    }
    if (!resolvedProjectId && typeof hc.projectId === "string") {
      const parsed = parseInt(hc.projectId, 10);
      if (!isNaN(parsed) && parsed > 0) resolvedProjectId = parsed;
    }

    if (!resolvedProjectId && requestedName) {
      // Every project the caller can reach, not just the ones they created.
      // Filtering on `createdById` made A2 blind to org and collaborator
      // projects — so A1, whose `listProjects` sees them, would hand off a
      // shared project by name and A2 would answer "which project?" forever.
      // Reusing the tool keeps the two agents on one definition of visibility.
      const userProjects = await A1_READ_TOOLS.listProjects.execute(input.ctx, {
        limit: 50,
      });

      const norm = (s: string) => s.trim().toLowerCase();
      // Exact match first
      let matches = userProjects.filter(
        (p) => norm(p.title) === norm(requestedName),
      );
      // Fallback: partial/includes match (e.g. "Test" matches "Test project")
      if (matches.length === 0) {
        matches = userProjects.filter(
          (p) =>
            norm(p.title).includes(norm(requestedName)) ||
            norm(requestedName).includes(norm(p.title)),
        );
      }

      if (matches.length === 1) {
        resolvedProjectId = matches[0]!.id;
      } else if (matches.length > 1) {
        // Ambiguous title; let A2 ask a clarifying question.
        resolvedProjectId = undefined;
        input.handoffContext = {
          ...(input.handoffContext ?? {}),
          projectNameAmbiguous: true,
          projectNameCandidates: matches.map((m) => ({
            id: m.id,
            title: m.title,
          })),
        };
      } else {
        // Not found; let A2 ask for a valid project name.
        input.handoffContext = {
          ...(input.handoffContext ?? {}),
          projectNameNotFound: true,
          projectName: requestedName,
        };
      }
    }

    // `resolvedProjectId` originates from caller-supplied scope or handoff
    // context, so it must be authorized before A2 reads the project's tasks and
    // collaborators into the prompt — and before a draft is persisted against it.
    // Name-based resolution above is already constrained to the caller's own
    // projects; this covers the id-supplied paths.
    if (typeof resolvedProjectId === "number") {
      // The agent is a client of the same permission model as the UI, not a way
      // around it: drafting a task plan requires the capability to create tasks.
      await assertProjectPermission(
        input.ctx,
        resolvedProjectId,
        "canAssignTasks",
      );
    }

    // The workspace may have narrowed which projects Odysseus works in. Checked
    // before the context is built, so an out-of-scope project's tasks never
    // reach the prompt and no model call is spent on a plan that would be refused.
    const agentSource = await loadAgentConfigSource(input.ctx, userId);
    const taskScope = agentSource.settings["task_planner.scope"];
    if (typeof resolvedProjectId === "number" && !inProjectScope(taskScope, resolvedProjectId)) {
      const locale = await resolveUserLocale(input.ctx, userId);
      const language = fixedReplyLanguage(agentSource.settings) ?? locale;
      return {
        draftId: createDraftId(),
        plan: TaskPlanDraftSchema.parse({
          agentId: "task_planner",
          scope: { projectId: resolvedProjectId },
          questionsForUser: [
            localized(OUT_OF_SCOPE, language).replace(
              "{name}",
              agentNameFor("task_planner", agentSource.names),
            ),
          ],
        }),
      };
    }

    // Cross-project mode: verify the user is actually a member of the org
    const resolvedOrgId = input.scope?.orgId
      ? typeof input.scope.orgId === "string"
        ? parseInt(input.scope.orgId, 10)
        : input.scope.orgId
      : undefined;

    if (resolvedOrgId && !resolvedProjectId) {
      const [membership] = await input.ctx.db
        .select({ canAssignTasks: organizationMembers.canAssignTasks })
        .from(organizationMembers)
        .where(
          and(
            eq(organizationMembers.organizationId, resolvedOrgId),
            eq(organizationMembers.userId, userId),
          ),
        )
        .limit(1);

      if (!membership) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "You are not a member of that organization",
        });
      }
      // The same bar as a plan for one project above: membership alone is
      // what a mentor or a guest has too, and they may not change tasks.
      if (!membership.canAssignTasks) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "You don't have permission to create and assign tasks in this organization",
        });
      }
    }

    const draftId = createDraftId();

    const contextPack = await buildA2Context({
      ctx: input.ctx,
      scope: { orgId: input.scope?.orgId, projectId: resolvedProjectId },
      handoffContext: input.handoffContext,
    });

    const systemPrompt = getA2SystemPrompt(
      contextPack,
      input.originalMessage,
      input.message,
    );

    // E-3: load the plan being refined, if any. Scoped to the caller and to
    // drafts that have not been applied — refining something already written to
    // the database is not a refinement, it is a second change, and it should go
    // through a fresh plan so the diff the user approves is honest.
    const priorPlanJson = input.priorDraftId
      ? await loadRefinablePlan(input.ctx, input.priorDraftId, userId)
      : null;

    const parseResult = await completeJson({
      messages: [
        { role: "system", content: systemPrompt },
        ...(priorPlanJson
          ? [
              {
                role: "system" as const,
                content: `The user is refining this existing plan. Return the COMPLETE revised plan — every item they did not ask you to change must survive unchanged, with the same wording. Do not start over.\n\n${priorPlanJson}`,
              },
            ]
          : []),
        ...replyLanguageMessages({
          locale: contextPack.locale,
          fixed: fixedReplyLanguage(contextPack.agentSettings),
          message: input.message,
          originalMessage: input.originalMessage,
        }),
        { role: "user", content: input.message },
      ],
      schema: TaskPlanModelOutputSchema,
      temperature: 0.2,
      purpose: input.priorDraftId ? "a2.refine" : "a2.draft",
      userId,
    });

    if (!parseResult.success) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `Invalid A2 plan JSON: ${parseResult.error}`,
      });
    }

    // Everything the model must not be trusted to produce is filled in here:
    // the project the plan applies to (already resolved and authorized above),
    // the workspace's task defaults for whatever the model left open, and one
    // idempotency key per created task.
    const now = new Date();
    const draftPlan: TaskPlanDraft = {
      ...parseResult.data,
      scope: {
        orgId: input.scope?.orgId,
        projectId: resolvedProjectId,
      },
      creates: parseResult.data.creates.map((c) => ({
        ...applyTaskDefaults(c, contextPack.agentSettings, { requesterId: userId, now }),
        clientRequestId: crypto.randomUUID(),
      })),
    };

    // Cross-project plans name a project per operation; anything aimed outside
    // the scope is dropped here so the draft the user reviews is the one that
    // can actually be applied.
    if (taskScope.mode === "only") {
      const inScope = (op: { projectId?: number }) =>
        op.projectId === undefined || inProjectScope(taskScope, op.projectId);
      draftPlan.creates = draftPlan.creates.filter(inScope);
      draftPlan.updates = draftPlan.updates.filter(inScope);
      draftPlan.statusChanges = draftPlan.statusChanges.filter(inScope);
      draftPlan.deletes = draftPlan.deletes.filter(inScope);
    }

    const planHash = computePlanHash(draftPlan);
    const plan: TaskPlanDraft = { ...draftPlan, planHash };

    // Check if the plan has actual operations that require a project
    const hasOperations =
      (plan.creates?.length ?? 0) +
        (plan.updates?.length ?? 0) +
        (plan.statusChanges?.length ?? 0) +
        (plan.deletes?.length ?? 0) >
      0;

    if (typeof resolvedProjectId !== "number" && hasOperations) {
      // The LLM generated tasks but we have no project to put them in.
      // Return the plan with a questionsForUser entry so the frontend stops the pipeline.
      const modelQuestions = plan.questionsForUser ?? [];
      const planWithQuestion: TaskPlanDraft = {
        ...plan,
        creates: [],
        updates: [],
        statusChanges: [],
        deletes: [],
        // The model's own question, when it asked one, is already in the user's
        // language. Only fall back to the canned sentence when there is nothing.
        questionsForUser: modelQuestions.length
          ? modelQuestions
          : [localized(NEEDS_PROJECT_QUESTION, contextPack.locale)],
      };
      return { draftId, plan: planWithQuestion };
    }

    // Persist the draft: for cross-project (orgId set, no projectId) we store
    // projectId as null and orgId set. For normal drafts, projectId is set.
    if (typeof resolvedProjectId === "number" || resolvedOrgId) {
      await input.ctx.db.insert(agentTaskPlannerDrafts).values({
        id: draftId,
        userId,
        projectId: resolvedProjectId ?? null,
        orgId: resolvedOrgId ?? null,
        message: input.message,
        planJson: JSON.stringify(plan),
        planHash,
        status: "draft",
      });
    }

    return { draftId, plan };
  },

  async taskPlannerConfirm(input: {
    ctx: TRPCContext;
    draftId: string;
  }): Promise<{
    confirmationToken: string;
    summary: {
      creates: number;
      updates: number;
      statusChanges: number;
      deletes: number;
    };
  }> {
    const userId = requireUserId(input.ctx);

    const [draft] = await input.ctx.db
      .select({
        id: agentTaskPlannerDrafts.id,
        userId: agentTaskPlannerDrafts.userId,
        planJson: agentTaskPlannerDrafts.planJson,
        planHash: agentTaskPlannerDrafts.planHash,
        status: agentTaskPlannerDrafts.status,
        confirmationToken: agentTaskPlannerDrafts.confirmationToken,
      })
      .from(agentTaskPlannerDrafts)
      .where(eq(agentTaskPlannerDrafts.id, input.draftId))
      .limit(1);

    if (!draft)
      throw new TRPCError({ code: "NOT_FOUND", message: "Draft not found" });
    if (draft.userId !== userId) throw new TRPCError({ code: "FORBIDDEN" });
    if (draft.status === "confirmed") {
      // A confirmed draft that was never applied (a second click, or an
      // auto-apply that failed and rolled back) can be confirmed again: the
      // stored token while it lasts, a fresh one once it has run out.
      const plan = TaskPlanDraftSchema.parse(
        JSON.parse(draft.planJson) as unknown,
      );
      let confirmationToken = draft.confirmationToken;
      if (!tokenStillUsable(confirmationToken)) {
        confirmationToken = mintConfirmationToken({
          userId,
          draftId: draft.id,
          planHash: draft.planHash,
          expiresAt: Date.now() + 10 * 60 * 1000,
        });
        await input.ctx.db
          .update(agentTaskPlannerDrafts)
          .set({ confirmationToken, updatedAt: new Date() })
          .where(
            and(
              eq(agentTaskPlannerDrafts.id, draft.id),
              eq(agentTaskPlannerDrafts.status, "confirmed"),
            ),
          );
      }
      return {
        confirmationToken,
        summary: {
          creates: plan.creates.length,
          updates: plan.updates.length,
          statusChanges: plan.statusChanges.length,
          deletes: plan.deletes.length,
        },
      };
    }
    if (draft.status !== "draft") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `Draft is not confirmable (status=${draft.status})`,
      });
    }

    const plan = TaskPlanDraftSchema.parse(
      JSON.parse(draft.planJson) as unknown,
    );
    const confirmationToken = mintConfirmationToken({
      userId,
      draftId: draft.id,
      planHash: draft.planHash,
      expiresAt: Date.now() + 10 * 60 * 1000,
    });

    await input.ctx.db
      .update(agentTaskPlannerDrafts)
      .set({
        status: "confirmed",
        confirmationToken,
        confirmedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(agentTaskPlannerDrafts.id, draft.id));

    return {
      confirmationToken,
      summary: {
        creates: plan.creates.length,
        updates: plan.updates.length,
        statusChanges: plan.statusChanges.length,
        deletes: plan.deletes.length,
      },
    };
  },

  taskPlannerApply: withDraftClaim(async (input: {
    ctx: TRPCContext;
    draftId: string;
    confirmationToken: string;
  }, claim): Promise<{
    applied: true;
    results: {
      createdTaskIds: number[];
      updatedTaskIds: number[];
      statusChangedTaskIds: number[];
      deletedTaskIds: number[];
    };
  }> => {
    const userId = requireUserId(input.ctx);

    const payload = readConfirmationToken(input.confirmationToken);
    if (payload.userId !== userId || payload.draftId !== input.draftId) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Confirmation token does not match user/draft",
      });
    }
    if (Date.now() > payload.expiresAt) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Confirmation token expired",
      });
    }

    const [draft] = await input.ctx.db
      .select({
        id: agentTaskPlannerDrafts.id,
        userId: agentTaskPlannerDrafts.userId,
        projectId: agentTaskPlannerDrafts.projectId,
        orgId: agentTaskPlannerDrafts.orgId,
        planJson: agentTaskPlannerDrafts.planJson,
        planHash: agentTaskPlannerDrafts.planHash,
        status: agentTaskPlannerDrafts.status,
        confirmationToken: agentTaskPlannerDrafts.confirmationToken,
      })
      .from(agentTaskPlannerDrafts)
      .where(eq(agentTaskPlannerDrafts.id, input.draftId))
      .limit(1);

    if (!draft)
      throw new TRPCError({ code: "NOT_FOUND", message: "Draft not found" });
    if (draft.userId !== userId) throw new TRPCError({ code: "FORBIDDEN" });
    if (draft.status !== "confirmed") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `Draft is not applicable (status=${draft.status})`,
      });
    }
    if (draft.planHash !== payload.planHash) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Plan hash mismatch",
      });
    }
    if (draft.confirmationToken !== input.confirmationToken) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Confirmation token mismatch",
      });
    }

    // The checks above read the draft; this takes it, in one statement, so a
    // second apply with the same token — another tab, a retry — finds it gone.
    await claim.take(input.ctx, agentTaskPlannerDrafts, {
      id: draft.id,
      userId,
      confirmationToken: input.confirmationToken,
    });

    const plan = TaskPlanDraftSchema.parse(
      JSON.parse(draft.planJson) as unknown,
    );

    // Determine if this is a cross-project draft (orgId is set, projectId is null).
    const isCrossProject = draft.orgId !== null && draft.projectId === null;

    // Scope is enforced again here, against the settings as they are now — an
    // admin may have narrowed it after the draft was made. Loaded with the
    // throwing variant: if the scope cannot be read, nothing is written.
    const taskScope = (await loadAgentConfigSource(input.ctx, userId)).settings[
      "task_planner.scope"
    ];

    // `plan.scope.projectId` round-trips through the LLM's JSON output, so it is
    // not a trusted value. `draft.projectId` is the column this server wrote at
    // draft time and is the only authority for where writes may land. They should
    // always agree (for single-project plans); a mismatch means the plan was
    // tampered with or the model rewrote the scope, and either way we refuse.
    const targetProjectId = draft.projectId;
    if (!isCrossProject && plan.scope.projectId !== targetProjectId) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "Plan scope does not match the project this draft was created for",
      });
    }

    const createdTaskIds: number[] = [];
    const updatedTaskIds: number[] = [];
    const statusChangedTaskIds: number[] = [];
    const deletedTaskIds: number[] = [];
    /** Operations that were refused because the user lacks project permission. */
    const refused: Array<{ kind: string; taskId?: number; reason: string }> = [];
    /** Captured before-image for undo support, for both kinds of draft. */
    let storedBeforeImage = buildBeforeImage({ tasks: [] });
    /**
     * Each created or changed row's `updatedAt` as this apply left it. Undo
     * touches a row only while it still holds this version, so it never
     * reverts on top of an edit somebody made after the plan.
     */
    const versions: Record<number, string> = {};
    /** What else this apply added, so undo can take exactly that back. */
    const createdCommentIds: number[] = [];
    const createdDependencies: Array<{ blockedTaskId: number; blockingTaskId: number }> = [];

    // Read the rows a plan is about to change, *before* changing them.
    //
    // This is the whole of what makes undo a rollback rather than a delete of
    // whatever was created: the apply row previously recorded which ids were
    // touched and never what they held, so an edit had nothing to restore from.
    //
    // Not inside a transaction, because the apply below is not one either. The
    // consequence is bounded and worth stating: if the process dies mid-apply the
    // image describes rows that were only partly changed. That is still strictly
    // better than the nothing that was recorded before, and making the whole
    // apply transactional is a separate change with its own failure modes.
    const snapshotTasks = async (projectId: number, ids: number[]) => {
      if (!ids.length) return [];
      const rows = await input.ctx.db
        .select({
          id: tasks.id,
          title: tasks.title,
          description: tasks.description,
          status: tasks.status,
          priority: tasks.priority,
          assignedToId: tasks.assignedToId,
          dueDate: tasks.dueDate,
          orderIndex: tasks.orderIndex,
          completedAt: tasks.completedAt,
          completedById: tasks.completedById,
          completionNote: tasks.completionNote,
        })
        .from(tasks)
        .where(
          and(
            inArray(tasks.id, [...new Set(ids)]),
            // Scoped to the project being applied to, like every other
            // statement here. An apply row must not become a way to read a task
            // from somewhere else.
            eq(tasks.projectId, projectId),
          ),
        );
      return rows.map((r) => ({
        ...r,
        dueDate: r.dueDate ? r.dueDate.toISOString() : null,
        completedAt: r.completedAt ? r.completedAt.toISOString() : null,
      }));
    };
    const touchedBy = (ops: {
      updates: Array<{ taskId: number }>;
      statusChanges: Array<{ taskId: number }>;
      deletes: Array<{ taskId: number; dangerous: boolean }>;
    }) => [
      ...ops.updates.map((u) => u.taskId),
      ...ops.statusChanges.map((c) => c.taskId),
      ...ops.deletes.filter((d) => d.dangerous).map((d) => d.taskId),
    ];

    if (isCrossProject) {
      // Cross-project apply: group operations by their per-operation projectId field,
      // check permissions per group, and skip refused groups rather than aborting all.
      const projectGroups = new Map<number, {
        creates: typeof plan.creates;
        updates: typeof plan.updates;
        statusChanges: typeof plan.statusChanges;
        deletes: typeof plan.deletes;
      }>();

      const getGroup = (pid: number) => {
        let g = projectGroups.get(pid);
        if (!g) {
          g = { creates: [], updates: [], statusChanges: [], deletes: [] };
          projectGroups.set(pid, g);
        }
        return g;
      };

      for (const c of plan.creates) {
        if (c.projectId) getGroup(c.projectId).creates.push(c);
      }
      for (const u of plan.updates) {
        if (u.projectId) getGroup(u.projectId).updates.push(u);
      }
      for (const s of plan.statusChanges) {
        if (s.projectId) getGroup(s.projectId).statusChanges.push(s);
      }
      for (const d of plan.deletes) {
        if (d.projectId) getGroup(d.projectId).deletes.push(d);
      }

      const crossBefore: Awaited<ReturnType<typeof snapshotTasks>> = [];
      for (const [pid, group] of projectGroups) {
        if (!inProjectScope(taskScope, pid)) {
          const reason = `Project ${pid} is outside the projects this agent may change`;
          for (const _create of group.creates) refused.push({ kind: "create", reason });
          for (const u of group.updates) refused.push({ kind: "update", taskId: u.taskId, reason });
          for (const s of group.statusChanges) {
            refused.push({ kind: "statusChange", taskId: s.taskId, reason });
          }
          for (const d of group.deletes) refused.push({ kind: "delete", taskId: d.taskId, reason });
          continue;
        }

        // Per-project permission check
        try {
          if (group.creates.length > 0) {
            await assertProjectPermission(input.ctx, pid, "canAssignTasks");
          }
          if (group.updates.length > 0 || group.statusChanges.length > 0) {
            await assertProjectPermission(input.ctx, pid, "canEditProjects");
          }
          if (group.deletes.length > 0) {
            await assertProjectPermission(input.ctx, pid, "canDeleteTasks");
          }
          await assertProjectAccess(input.ctx, pid, "write");
        } catch {
          // Permission denied for this project — refuse all ops in this group
          for (const c of group.creates) {
            refused.push({ kind: "create", reason: `No permission on project ${pid}` });
          }
          for (const u of group.updates) {
            refused.push({ kind: "update", taskId: u.taskId, reason: `No permission on project ${pid}` });
          }
          for (const s of group.statusChanges) {
            refused.push({ kind: "statusChange", taskId: s.taskId, reason: `No permission on project ${pid}` });
          }
          for (const d of group.deletes) {
            refused.push({ kind: "delete", taskId: d.taskId, reason: `No permission on project ${pid}` });
          }
          continue;
        }

        crossBefore.push(...(await snapshotTasks(pid, touchedBy(group))));
        const noticeBefore = await loadTasksForNotice(input.ctx, pid, group);
        const noticeCreated: Array<{ title: string; assignedToId: string | null }> = [];

        // Apply creates for this project
        for (const c of group.creates) {
          const existing = await input.ctx.db
            .select({ id: tasks.id })
            .from(tasks)
            .where(
              and(
                eq(tasks.projectId, pid),
                eq(tasks.clientRequestId, c.clientRequestId),
              ),
            )
            .limit(1);

          if (existing[0]?.id) {
            createdTaskIds.push(existing[0].id);
            continue;
          }

          const inserted = await input.ctx.db
            .insert(tasks)
            .values({
              title: c.title,
              description: c.description,
              projectId: pid,
              priority: c.priority,
              assignedToId: c.assignedToId ?? null,
              dueDate: c.dueDate ? new Date(c.dueDate) : null,
              orderIndex: c.orderIndex ?? 0,
              createdById: userId,
              lastEditedById: userId,
              lastEditedAt: new Date(),
              // Written here rather than by the column default, so the version
              // undo compares against has the precision it is read back with.
              updatedAt: new Date(),
              clientRequestId: c.clientRequestId,
            })
            .returning({ id: tasks.id, updatedAt: tasks.updatedAt });

          if (inserted[0]?.id) {
            createdTaskIds.push(inserted[0].id);
            versions[inserted[0].id] = inserted[0].updatedAt.toISOString();
            noticeCreated.push({ title: c.title, assignedToId: c.assignedToId ?? null });
            await input.ctx.db.insert(taskActivityLog).values({
              taskId: inserted[0].id,
              userId,
              action: "created",
              newValue: "Task created",
            });
          }
        }

        // What was really applied, for the notices below.
        const appliedUpdates: typeof group.updates = [];
        const appliedStatusChanges: typeof group.statusChanges = [];
        const appliedDeletes: typeof group.deletes = [];

        // Apply updates for this project
        for (const u of group.updates) {
          const changed = await input.ctx.db
            .update(tasks)
            .set({
              ...u.patch,
              assignedToId: "assignedToId" in u.patch ? (u.patch.assignedToId ?? null) : undefined,
              dueDate: "dueDate" in u.patch ? (u.patch.dueDate ? new Date(u.patch.dueDate) : null) : undefined,
              lastEditedById: userId,
              lastEditedAt: new Date(),
              updatedAt: new Date(),
            })
            .where(and(eq(tasks.id, u.taskId), eq(tasks.projectId, pid)))
            .returning({ id: tasks.id, updatedAt: tasks.updatedAt });
          // Only a row that was really changed is reported and logged: a task id
          // from another project, or one deleted since the draft, touches nothing.
          if (!changed[0]) {
            refused.push({ kind: "update", taskId: u.taskId, reason: `Task not found in project ${pid}` });
            continue;
          }
          appliedUpdates.push(u);
          updatedTaskIds.push(u.taskId);
          versions[u.taskId] = changed[0].updatedAt.toISOString();
          await input.ctx.db.insert(taskActivityLog).values({
            taskId: u.taskId,
            userId,
            action: "updated",
            newValue: "Task updated",
          });
        }

        // Apply status changes for this project
        for (const s of group.statusChanges) {
          const changed = await input.ctx.db
            .update(tasks)
            .set({
              status: s.status,
              completedAt: s.status === "completed" ? new Date() : null,
              completedById: s.status === "completed" ? userId : null,
              completionNote: s.status === "completed" ? undefined : null,
              lastEditedById: userId,
              lastEditedAt: new Date(),
              updatedAt: new Date(),
            })
            .where(and(eq(tasks.id, s.taskId), eq(tasks.projectId, pid)))
            .returning({ id: tasks.id, updatedAt: tasks.updatedAt });
          if (!changed[0]) {
            refused.push({ kind: "statusChange", taskId: s.taskId, reason: `Task not found in project ${pid}` });
            continue;
          }
          appliedStatusChanges.push(s);
          statusChangedTaskIds.push(s.taskId);
          versions[s.taskId] = changed[0].updatedAt.toISOString();
          await input.ctx.db.insert(taskActivityLog).values({
            taskId: s.taskId,
            userId,
            action: "status_changed",
            newValue: s.status,
          });
        }

        // Apply deletes for this project
        for (const d of group.deletes) {
          if (!d.dangerous) continue;
          const removed = await input.ctx.db
            .delete(tasks)
            .where(and(eq(tasks.id, d.taskId), eq(tasks.projectId, pid)))
            .returning({ id: tasks.id });
          if (!removed[0]) {
            refused.push({ kind: "delete", taskId: d.taskId, reason: `Task not found in project ${pid}` });
            continue;
          }
          appliedDeletes.push(d);
          deletedTaskIds.push(d.taskId);
        }

        await notifyAppliedTaskOps(input.ctx, {
          actorId: userId,
          projectId: pid,
          before: noticeBefore,
          created: noticeCreated,
          updates: appliedUpdates,
          statusChanges: appliedStatusChanges,
          deletes: appliedDeletes,
        });
      }
      storedBeforeImage = buildBeforeImage({ tasks: crossBefore });
    } else {
      // Single-project apply — original path

      // A non-cross-project draft must have a projectId.
      if (targetProjectId === null || targetProjectId === undefined) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Draft has no project — cannot apply",
        });
      }
      // Safe to narrow after the guard above.
      const singleProjectId: number = targetProjectId;

    if (!inProjectScope(taskScope, singleProjectId)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "This project is outside the projects this agent may change.",
      });
    }

    // Re-check access at apply time: membership or collaborator permission may
    // have been revoked between draft and apply.
    //
    // Checked per operation kind rather than as a single "write" grant, so a plan
    // that includes deletions needs `canDeleteTasks` exactly as `task.delete`
    // does. Otherwise the agent would be a way to launder a capability the caller
    // does not have.
    if (plan.creates.length > 0) {
      await assertProjectPermission(
        input.ctx,
        singleProjectId,
        "canAssignTasks",
      );
    }
    if (plan.updates.length > 0 || plan.statusChanges.length > 0) {
      await assertProjectPermission(
        input.ctx,
        singleProjectId,
        "canEditProjects",
      );
    }
    if (plan.deletes.length > 0) {
      await assertProjectPermission(
        input.ctx,
        singleProjectId,
        "canDeleteTasks",
      );
    }
    // No router writes comments, so there is no rule to mirror; they are a
    // change to the task's record, and take what editing it takes. The coarse
    // "write" below is held by every organization member, mentors included.
    if ((plan.comments ?? []).length > 0) {
      await assertProjectPermission(
        input.ctx,
        singleProjectId,
        "canEditProjects",
      );
    }
    // An empty plan still needs basic write access to be a legitimate request.
    await assertProjectAccess(input.ctx, singleProjectId, "write");

    storedBeforeImage = buildBeforeImage({
      tasks: await snapshotTasks(singleProjectId, touchedBy(plan)),
    });

    const noticeBefore = await loadTasksForNotice(input.ctx, singleProjectId, plan);
    const noticeCreated: Array<{ title: string; assignedToId: string | null }> = [];

    // Apply creates with idempotency.
    for (const c of plan.creates) {
      // idempotency: if a task already exists with this clientRequestId, skip create.
      const existing = await input.ctx.db
        .select({ id: tasks.id })
        .from(tasks)
        .where(
          and(
            eq(tasks.projectId, singleProjectId),
            eq(tasks.clientRequestId, c.clientRequestId),
          ),
        )
        .limit(1);

      if (existing[0]?.id) {
        createdTaskIds.push(existing[0].id);
        continue;
      }

      const inserted = await input.ctx.db
        .insert(tasks)
        .values({
          title: c.title,
          description: c.description,
          projectId: singleProjectId,
          priority: c.priority,
          assignedToId: c.assignedToId ?? null,
          dueDate: c.dueDate ? new Date(c.dueDate) : null,
          orderIndex: c.orderIndex ?? 0,
          createdById: userId,
          lastEditedById: userId,
          lastEditedAt: new Date(),
          // Written here rather than by the column default, so the version
          // undo compares against has the precision it is read back with.
          updatedAt: new Date(),
          clientRequestId: c.clientRequestId,
        })
        .returning({ id: tasks.id, updatedAt: tasks.updatedAt });

      if (inserted[0]?.id) {
        createdTaskIds.push(inserted[0].id);
        versions[inserted[0].id] = inserted[0].updatedAt.toISOString();
        noticeCreated.push({ title: c.title, assignedToId: c.assignedToId ?? null });
        await input.ctx.db.insert(taskActivityLog).values({
          taskId: inserted[0].id,
          userId,
          action: "created",
          newValue: "Task created",
        });
      }
    }

    // What was really applied, for the notices below.
    const appliedUpdates: typeof plan.updates = [];
    const appliedStatusChanges: typeof plan.statusChanges = [];
    const appliedDeletes: typeof plan.deletes = [];

    // Apply updates/status changes/deletes (best-effort). These operations are not idempotent via clientRequestId
    // right now; they rely on taskId.
    //
    // Each one reports and logs only the row it really changed. A task id from
    // another project, or one deleted since the draft, matches nothing here: it
    // used to be counted as changed and given an activity entry anyway — on a
    // task in somebody else's project, in this user's name.
    for (const u of plan.updates) {
      const changed = await input.ctx.db
        .update(tasks)
        .set({
          ...u.patch,
          assignedToId:
            "assignedToId" in u.patch
              ? (u.patch.assignedToId ?? null)
              : undefined,
          dueDate:
            "dueDate" in u.patch
              ? u.patch.dueDate
                ? new Date(u.patch.dueDate)
                : null
              : undefined,
          lastEditedById: userId,
          lastEditedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(
          and(eq(tasks.id, u.taskId), eq(tasks.projectId, singleProjectId)),
        )
        .returning({ id: tasks.id, updatedAt: tasks.updatedAt });
      if (!changed[0]) {
        refused.push({ kind: "update", taskId: u.taskId, reason: "Task not found in this project" });
        continue;
      }
      appliedUpdates.push(u);
      updatedTaskIds.push(u.taskId);
      versions[u.taskId] = changed[0].updatedAt.toISOString();
      await input.ctx.db.insert(taskActivityLog).values({
        taskId: u.taskId,
        userId,
        action: "updated",
        newValue: "Task updated",
      });
    }

    for (const s of plan.statusChanges) {
      const changed = await input.ctx.db
        .update(tasks)
        .set({
          status: s.status,
          completedAt: s.status === "completed" ? new Date() : null,
          completedById: s.status === "completed" ? userId : null,
          // When a task is un-completed by the planner, clear any completion note.
          completionNote: s.status === "completed" ? undefined : null,
          lastEditedById: userId,
          lastEditedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(
          and(eq(tasks.id, s.taskId), eq(tasks.projectId, singleProjectId)),
        )
        .returning({ id: tasks.id, updatedAt: tasks.updatedAt });
      if (!changed[0]) {
        refused.push({ kind: "statusChange", taskId: s.taskId, reason: "Task not found in this project" });
        continue;
      }
      appliedStatusChanges.push(s);
      statusChangedTaskIds.push(s.taskId);
      versions[s.taskId] = changed[0].updatedAt.toISOString();
      await input.ctx.db.insert(taskActivityLog).values({
        taskId: s.taskId,
        userId,
        action: "status_changed",
        newValue: s.status,
      });
    }

    for (const d of plan.deletes) {
      if (!d.dangerous) continue;
      const removed = await input.ctx.db
        .delete(tasks)
        .where(
          and(eq(tasks.id, d.taskId), eq(tasks.projectId, singleProjectId)),
        )
        .returning({ id: tasks.id });
      if (!removed[0]) {
        refused.push({ kind: "delete", taskId: d.taskId, reason: "Task not found in this project" });
        continue;
      }
      appliedDeletes.push(d);
      deletedTaskIds.push(d.taskId);
    }

    await notifyAppliedTaskOps(input.ctx, {
      actorId: userId,
      projectId: singleProjectId,
      before: noticeBefore,
      created: noticeCreated,
      updates: appliedUpdates,
      statusChanges: appliedStatusChanges,
      deletes: appliedDeletes,
    });

    // Apply comments. Each comment is verified to belong to the target project
    // before insertion — the model should only reference task ids it was shown in
    // the context pack, but we re-check to prevent a hallucinated id from
    // landing a comment on a task in a different project.
    for (const c of plan.comments ?? []) {
      const [belongs] = await input.ctx.db
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.id, c.taskId), eq(tasks.projectId, singleProjectId)))
        .limit(1);

      if (!belongs) continue;

      const [comment] = await input.ctx.db
        .insert(taskComments)
        .values({
          taskId: c.taskId,
          content: c.content,
          createdById: userId,
        })
        .returning({ id: taskComments.id });
      if (comment) createdCommentIds.push(comment.id);
    }
    } // end else (single-project path)

    // Apply task dependencies — shared across both single and cross-project paths.
    //
    // A dependency changes the blocked task: it now waits on another one. So it
    // takes what editing that task takes — `canEditProjects` in its project,
    // and the project inside this agent's scope — while the blocking task only
    // has to be visible. Read access on both used to be enough, which let a
    // mentor or a read-only collaborator rewire somebody else's plan.
    const canRead = async (projectId: number) => {
      try {
        await assertProjectAccess(input.ctx, projectId, "read");
        return true;
      } catch {
        return false;
      }
    };
    for (const dep of plan.dependencies ?? []) {
      const taskRows = await input.ctx.db
        .select({ id: tasks.id, projectId: tasks.projectId })
        .from(tasks)
        .where(inArray(tasks.id, [dep.blockedTaskId, dep.blockingTaskId]));

      const blocked = taskRows.find((r) => r.id === dep.blockedTaskId);
      const blocking = taskRows.find((r) => r.id === dep.blockingTaskId);
      if (!blocked || !blocking || blocked.id === blocking.id) continue;

      const allowed =
        inProjectScope(taskScope, blocked.projectId) &&
        (await projectPermissionAllows(input.ctx, blocked.projectId, "canEditProjects")) &&
        (await canRead(blocking.projectId));
      if (!allowed) {
        refused.push({
          kind: "dependency",
          taskId: dep.blockedTaskId,
          reason: `No permission to edit tasks in project ${blocked.projectId}`,
        });
        continue;
      }

      // Only a dependency this apply added is recorded: one that already
      // existed is not this plan's to take back.
      const added = await input.ctx.db
        .insert(taskDependencies)
        .values({
          blockedTaskId: dep.blockedTaskId,
          blockingTaskId: dep.blockingTaskId,
          createdById: userId,
        })
        .onConflictDoNothing()
        .returning({
          blockedTaskId: taskDependencies.blockedTaskId,
          blockingTaskId: taskDependencies.blockingTaskId,
        });
      createdDependencies.push(...added);
    }

    const resultJson = JSON.stringify({
      createdTaskIds,
      updatedTaskIds,
      statusChangedTaskIds,
      deletedTaskIds,
      createdCommentIds,
      createdDependencies,
      versions,
      ...(refused.length ? { refused } : {}),
    });

    await input.ctx.db.insert(agentTaskPlannerApplies).values({
      draftId: draft.id,
      userId,
      projectId: draft.projectId,
      planHash: draft.planHash,
      resultJson,
      beforeJson: JSON.stringify(storedBeforeImage),
    });

    await input.ctx.db
      .update(agentTaskPlannerDrafts)
      .set({ status: "applied", appliedAt: new Date(), updatedAt: new Date() })
      .where(eq(agentTaskPlannerDrafts.id, draft.id));

    return {
      applied: true as const,
      results: {
        createdTaskIds,
        updatedTaskIds,
        statusChangedTaskIds,
        deletedTaskIds,
      },
    };
  }, { transaction: true }),

  /**
   * General A1 draft — answers workspace questions with LLM.
   */
};
