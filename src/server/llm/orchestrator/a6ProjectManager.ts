/**
 * A6 — Project Manager: draft, confirm and apply project lifecycle changes.
 *
 * Same lifecycle as A2–A5 — a persisted draft, a hash, an HMAC confirmation
 * token, an audit row — with per-operation authorization at apply time.
 *
 * Authorization follows the same split the data model does:
 * - Personal projects (no org): the caller must be the creator.
 * - Org projects: the caller's live org membership flags govern each operation.
 *
 * Refusals do not abort the apply. If the plan asks for three things and the
 * caller may do two, two happen and the third comes back in `refused` with a reason.
 */

import "server-only";

import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";

import type { TRPCContext } from "~/server/api/trpc";
import {
  agentProjectManagerApplies,
  agentProjectManagerDrafts,
  organizationMembers,
  projects,
  users,
} from "~/server/db/schema";
import { buildA6Context } from "~/server/llm/context/a6ContextBuilder";
import { completeJson } from "~/server/llm/core/jsonRepair";
import { getA6SystemPrompt } from "~/server/llm/prompts/a6Prompts";
import { handoffContextMessages } from "~/server/llm/prompts/handoffContext";
import { replyLanguageMessages } from "~/server/llm/prompts/replyLanguage";
import { fixedReplyLanguage } from "~/server/llm/prompts/languageRules";
import { localized, type LocalizedText } from "~/server/llm/locale";
import {
  ProjectManagerDraftSchema,
  type ProjectManagerApplyOutput,
  type ProjectManagerDraft,
} from "~/server/llm/schemas/a6ProjectManagerSchemas";
import { createLogger } from "~/server/logger";
import { namesOffPattern } from "~/server/llm/agents/defaults";
import { agentSetting, inProjectScope } from "~/lib/agentSettings";
import { loadAgentConfigSource } from "~/server/llm/agents/config";
import { notifyProjectLifecycle } from "~/server/notifications/workNotices";

import {
  computePlanHash,
  createDraftId,
  mintConfirmationToken,
  readConfirmationToken,
  requireUserId,
  withDraftClaim,
} from "./shared";

const log = createLogger("agent.a6");

async function loadDraft(ctx: TRPCContext, draftId: string, userId: string) {
  const [draft] = await ctx.db
    .select({
      id: agentProjectManagerDrafts.id,
      userId: agentProjectManagerDrafts.userId,
      planJson: agentProjectManagerDrafts.planJson,
      planHash: agentProjectManagerDrafts.planHash,
      status: agentProjectManagerDrafts.status,
      confirmationToken: agentProjectManagerDrafts.confirmationToken,
    })
    .from(agentProjectManagerDrafts)
    .where(eq(agentProjectManagerDrafts.id, draftId))
    .limit(1);

  if (!draft) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Draft not found" });
  }
  if (draft.userId !== userId) throw new TRPCError({ code: "FORBIDDEN" });
  return draft;
}

function hashPlan(plan: ProjectManagerDraft): string {
  const { planHash: _embedded, ...rest } = plan;
  return computePlanHash(rest);
}

const NO_PROJECTS_SUMMARY: LocalizedText = {
  en: "You don't have any projects yet, and I couldn't find any organizations to create a project in. Create a personal project or join an organization first.",
  bg: "Все още нямате проекти и не намерих организации, в които да създадете такъв. Първо създайте личен проект или се присъединете към организация.",
};

/** Shown on a draft when a project name does not follow the workspace's pattern. */
const OFF_PATTERN_WARNING: LocalizedText = {
  en: "“{name}” doesn’t follow this workspace’s naming pattern “{pattern}”.",
  bg: "„{name}“ не следва шаблона за имена в това работно пространство „{pattern}“.",
  de: "„{name}“ folgt nicht dem Namensmuster dieses Arbeitsbereichs „{pattern}“.",
  es: "«{name}» no sigue el patrón de nombres de este espacio de trabajo «{pattern}».",
  fr: "« {name} » ne suit pas le modèle de nom de cet espace de travail « {pattern} ».",
};

export const a6ProjectManager = {
  async projectManagerDraft(input: {
    ctx: TRPCContext;
    message: string;
    organizationId?: number;
    handoffContext?: Record<string, unknown>;
    originalMessage?: string;
  }): Promise<{ draftId: string; plan: ProjectManagerDraft }> {
    const userId = requireUserId(input.ctx);
    const draftId = createDraftId();

    const contextPack = await buildA6Context({
      ctx: input.ctx,
      organizationId: input.organizationId,
    });

    if (contextPack.projects.length === 0 && contextPack.orgMemberships.length === 0) {
      const plan: ProjectManagerDraft = {
        summary: localized(NO_PROJECTS_SUMMARY, contextPack.locale),
        creates: [],
        updates: [],
        archives: [],
        warnings: [],
        questions: [],
      };
      const planHash = hashPlan(plan);
      const stored = { ...plan, planHash };

      await input.ctx.db.insert(agentProjectManagerDrafts).values({
        id: draftId,
        userId,
        message: input.message,
        planJson: JSON.stringify(stored),
        planHash,
        status: "draft",
      });

      return { draftId, plan: stored };
    }

    const systemPrompt = getA6SystemPrompt(
      contextPack,
      input.originalMessage,
      input.message,
    );

    const parseResult = await completeJson({
      messages: [
        { role: "system", content: systemPrompt },
        ...replyLanguageMessages({
          locale: contextPack.locale,
          fixed: fixedReplyLanguage(contextPack.agentSettings),
          message: input.message,
          originalMessage: input.originalMessage,
        }),
        ...handoffContextMessages(input.handoffContext),
        { role: "user", content: input.message },
      ],
      schema: ProjectManagerDraftSchema,
      temperature: 0.2,
      purpose: "a6.draft",
      userId,
    });

    if (!parseResult.success) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `Invalid A6 plan JSON: ${parseResult.error}`,
      });
    }

    const raw = parseResult.data;

    // Draft-time guardrails: strip operations on projects the user cannot see.
    const visibleProjectIds = new Set(contextPack.projects.map((p) => p.id));
    const orgMembershipMap = new Map(
      contextPack.orgMemberships.map((m) => [m.orgId, m]),
    );

    // Get visible projects map for ownership checks
    const visibleProjectMap = new Map(contextPack.projects.map((p) => [p.id, p]));

    // The apply's rule (see `changeRefusal` there), checked early so the user
    // is not shown a change that would only be refused: renaming, re-describing,
    // archiving and reopening are all for the project's owner, and in an
    // organization only with `canEditProjects`.
    const canChangeProject = (projectId: number): boolean => {
      const project = visibleProjectMap.get(projectId);
      if (!project?.ownedByYou) return false;
      if (project.organizationId === null) return true;
      const membership = orgMembershipMap.get(project.organizationId);
      return membership?.canEditProjects ?? false;
    };

    const canCreateInOrg = (organizationId: number | undefined): boolean => {
      if (!organizationId) return true; // personal project, always allowed
      const membership = orgMembershipMap.get(organizationId);
      return membership?.canCreateProjects ?? false;
    };

    const guarded: ProjectManagerDraft = {
      ...raw,
      creates: raw.creates.filter((op) => canCreateInOrg(op.organizationId)),
      updates: raw.updates.filter(
        (op) => visibleProjectIds.has(op.projectId) && canChangeProject(op.projectId),
      ),
      archives: raw.archives.filter(
        (op) => visibleProjectIds.has(op.projectId) && canChangeProject(op.projectId),
      ),
    };

    // Names that do not follow the workspace pattern are kept — the user may have
    // a reason — but the draft says so before anything is created or renamed.
    const offPattern = namesOffPattern(
      [
        ...guarded.creates.map((op) => op.title),
        ...guarded.updates.flatMap((op) => (op.patch.title ? [op.patch.title] : [])),
      ],
      contextPack.agentSettings,
    );
    if (offPattern.length) {
      const pattern = agentSetting(contextPack.agentSettings, "project_manager.namingPattern");
      const language = fixedReplyLanguage(contextPack.agentSettings) ?? contextPack.locale;
      guarded.warnings = [
        ...offPattern.map((title) =>
          localized(OFF_PATTERN_WARNING, language)
            .replace("{name}", title)
            .replace("{pattern}", pattern),
        ),
        ...guarded.warnings,
      ].slice(0, 10);
    }

    const planHash = hashPlan(guarded);
    const plan: ProjectManagerDraft = { ...guarded, planHash };

    await input.ctx.db.insert(agentProjectManagerDrafts).values({
      id: draftId,
      userId,
      message: input.message,
      planJson: JSON.stringify(plan),
      planHash,
      status: "draft",
    });

    return { draftId, plan };
  },

  async projectManagerConfirm(input: {
    ctx: TRPCContext;
    draftId: string;
  }): Promise<{
    confirmationToken: string;
    summary: {
      creates: number;
      updates: number;
      archives: number;
    };
  }> {
    const userId = requireUserId(input.ctx);
    const draft = await loadDraft(input.ctx, input.draftId, userId);

    if (draft.status === "applied" || draft.status === "expired") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `Draft is not confirmable (status=${draft.status})`,
      });
    }

    const plan = ProjectManagerDraftSchema.parse(
      JSON.parse(draft.planJson) as unknown,
    );

    const total = plan.creates.length + plan.updates.length + plan.archives.length;

    if (total === 0) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "There is nothing to apply in this plan.",
      });
    }

    const token = mintConfirmationToken({
      userId,
      draftId: input.draftId,
      planHash: draft.planHash,
      expiresAt: Date.now() + 10 * 60 * 1000,
    });

    await input.ctx.db
      .update(agentProjectManagerDrafts)
      .set({
        status: "confirmed",
        confirmationToken: token,
        confirmedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(agentProjectManagerDrafts.id, input.draftId));

    return {
      confirmationToken: token,
      summary: {
        creates: plan.creates.length,
        updates: plan.updates.length,
        archives: plan.archives.length,
      },
    };
  },

  projectManagerApply: withDraftClaim(async (input: {
    ctx: TRPCContext;
    draftId: string;
    confirmationToken: string;
  }, claim): Promise<ProjectManagerApplyOutput> => {
    const userId = requireUserId(input.ctx);
    const tokenPayload = readConfirmationToken(input.confirmationToken);

    if (tokenPayload.userId !== userId) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Token user mismatch",
      });
    }
    if (tokenPayload.draftId !== input.draftId) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Token/draft mismatch",
      });
    }
    if (Date.now() > tokenPayload.expiresAt) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Confirmation token expired",
      });
    }

    const draft = await loadDraft(input.ctx, input.draftId, userId);
    if (draft.status !== "confirmed") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `Draft is not applicable (status=${draft.status})`,
      });
    }
    if (draft.planHash !== tokenPayload.planHash) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Plan was modified after confirmation",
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
    await claim.take(input.ctx, agentProjectManagerDrafts, {
      id: draft.id,
      userId,
      confirmationToken: input.confirmationToken,
    });

    const plan = ProjectManagerDraftSchema.parse(
      JSON.parse(draft.planJson) as unknown,
    );
    if (hashPlan(plan) !== draft.planHash) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Plan was modified after confirmation",
      });
    }

    const db = input.ctx.db;
    const results: ProjectManagerApplyOutput["results"] = {
      created: 0,
      updated: 0,
      archived: 0,
      refused: [],
    };

    /** Live org membership, read once and cached per org. */
    const membershipCache = new Map<
      number,
      {
        canCreateProjects: boolean;
        canEditProjects: boolean;
        canDeleteTasks: boolean;
      } | null
    >();

    const getOrgMembership = async (orgId: number) => {
      if (!membershipCache.has(orgId)) {
        const [row] = await db
          .select({
            canCreateProjects: organizationMembers.canCreateProjects,
            canEditProjects: organizationMembers.canEditProjects,
            canDeleteTasks: organizationMembers.canDeleteTasks,
          })
          .from(organizationMembers)
          .where(
            and(
              eq(organizationMembers.organizationId, orgId),
              eq(organizationMembers.userId, userId),
            ),
          )
          .limit(1);
        membershipCache.set(orgId, row ?? null);
      }
      return membershipCache.get(orgId) ?? null;
    };

    /**
     * Why the caller may not rename, re-describe, archive or reopen a project,
     * or `null` when they may.
     *
     * The rule `project.archiveProject` and `project.reopenProject` apply: only
     * the project's owner, and in an organization only while they still hold
     * `canEditProjects` there. No router renames a project, so a rename follows
     * the same rule rather than a looser one — this agent is the only way to
     * do it, and it must not be the way to change somebody else's project.
     */
    const changeRefusal = async (project: {
      createdById: string;
      organizationId: number | null;
    }): Promise<string | null> => {
      if (project.createdById !== userId) {
        return "only the project's owner can rename, archive or reopen it.";
      }
      if (project.organizationId !== null) {
        const membership = await getOrgMembership(project.organizationId);
        if (!membership?.canEditProjects) {
          return "you don't have permission to edit projects in that organization.";
        }
      }
      return null;
    };

    // Scope as it is now, read with the throwing loader: if it cannot be read,
    // nothing is changed. Creates are not limited by it.
    const projectScope = (await loadAgentConfigSource(input.ctx, userId)).settings[
      "project_manager.scope"
    ];

    // A create that names no organization lands where `project.create` would
    // put it: the caller's active organization, if they still belong to it.
    // Without this the project is personal, and the project list — which shows
    // only the active organization's projects — never displays it.
    let activeOrgId: number | null = null;
    if (plan.creates.some((op) => op.organizationId === undefined)) {
      const [user] = await db
        .select({ activeOrganizationId: users.activeOrganizationId })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      const candidate = user?.activeOrganizationId ?? null;
      if (candidate !== null && (await getOrgMembership(candidate))) {
        activeOrgId = candidate;
      }
    }

    // ---- creates
    for (const op of plan.creates) {
      const organizationId = op.organizationId ?? activeOrgId ?? undefined;
      if (organizationId !== undefined) {
        const membership = await getOrgMembership(organizationId);
        if (!membership?.canCreateProjects) {
          results.refused.push(
            `"${op.title}": you don't have permission to create projects in that organization.`,
          );
          continue;
        }
      }

      await db.insert(projects).values({
        title: op.title,
        description: op.description ?? null,
        createdById: userId,
        organizationId: organizationId ?? null,
        status: "active",
      });

      results.created += 1;
      log.info("A6 created project", { title: op.title });
      // No notice: a project that did not exist a moment ago has no audience
      // besides its creator — the same reason `project.create` sends none.
    }

    // ---- updates
    for (const op of plan.updates) {
      const [project] = await db
        .select({
          id: projects.id,
          title: projects.title,
          status: projects.status,
          createdById: projects.createdById,
          organizationId: projects.organizationId,
        })
        .from(projects)
        .where(eq(projects.id, op.projectId))
        .limit(1);

      if (!project) {
        results.refused.push(`"${op.projectTitle}": project not found.`);
        continue;
      }

      if (!inProjectScope(projectScope, project.id)) {
        results.refused.push(
          `"${op.projectTitle}": outside the projects this agent may change.`,
        );
        continue;
      }

      const denied = await changeRefusal(project);
      if (denied) {
        results.refused.push(`"${op.projectTitle}": ${denied}`);
        continue;
      }

      const patch: Partial<{
        title: string;
        description: string | null;
        status: "active" | "archived";
        updatedAt: Date;
      }> = { updatedAt: new Date() };
      if (op.patch.title !== undefined) patch.title = op.patch.title;
      if (op.patch.description !== undefined) patch.description = op.patch.description;
      if (op.patch.status !== undefined) patch.status = op.patch.status;

      await db.update(projects).set(patch).where(eq(projects.id, op.projectId));

      results.updated += 1;

      // A status patch is an archive or a reopen by another name; the audience
      // hears about it exactly as they would from `project.archiveProject` /
      // `project.reopenProject`.
      if (patch.status !== undefined && patch.status !== project.status) {
        await notifyProjectLifecycle(db, {
          actorId: userId,
          projectId: op.projectId,
          projectTitle: patch.title ?? project.title,
          change: patch.status === "archived" ? "archived" : "reopened",
        });
      }
    }

    // ---- archives
    for (const op of plan.archives) {
      const [project] = await db
        .select({
          id: projects.id,
          title: projects.title,
          status: projects.status,
          createdById: projects.createdById,
          organizationId: projects.organizationId,
        })
        .from(projects)
        .where(eq(projects.id, op.projectId))
        .limit(1);

      if (!project) {
        results.refused.push(`"${op.projectTitle}": project not found.`);
        continue;
      }

      if (!inProjectScope(projectScope, project.id)) {
        results.refused.push(
          `"${op.projectTitle}": outside the projects this agent may change.`,
        );
        continue;
      }

      // The same rule as an update: archiving through `archives` and through
      // a status patch used to ask for different flags.
      const denied = await changeRefusal(project);
      if (denied) {
        results.refused.push(`"${op.projectTitle}": ${denied}`);
        continue;
      }

      await db
        .update(projects)
        .set({ status: "archived", updatedAt: new Date() })
        .where(eq(projects.id, op.projectId));

      results.archived += 1;

      if (project.status !== "archived") {
        await notifyProjectLifecycle(db, {
          actorId: userId,
          projectId: op.projectId,
          projectTitle: project.title,
          change: "archived",
        });
      }
    }

    await db.insert(agentProjectManagerApplies).values({
      draftId: draft.id,
      userId,
      planHash: draft.planHash,
      resultJson: JSON.stringify(results),
    });

    await db
      .update(agentProjectManagerDrafts)
      .set({ status: "applied", appliedAt: new Date(), updatedAt: new Date() })
      .where(eq(agentProjectManagerDrafts.id, draft.id));

    if (results.refused.length) {
      log.warn("A6 refused part of an approved plan", {
        draftId: draft.id,
        refused: results.refused.length,
      });
    }

    return { applied: true as const, results };
  }, { transaction: true }),
};
