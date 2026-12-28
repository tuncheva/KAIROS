/**
 * Context for A6 — Project Manager.
 *
 * Loads the user's visible projects and their org membership flags so the agent
 * can propose create/update/archive operations against what is actually reachable.
 */

import "server-only";

import { eq } from "drizzle-orm";

import type { TRPCContext } from "~/server/api/trpc";
import {
  organizationMembers,
  projects,
} from "~/server/db/schema";
import { resolveUserLocale, type SupportedLocale } from "~/server/llm/locale";
import { resolveAgentConfig } from "~/server/llm/agents/config";
import type { AgentNameOverrides } from "~/lib/agentNames";
import { inProjectScope, type ResolvedAgentSettings } from "~/lib/agentSettings";
import { loadUserMemory, type MemoryFact } from "~/server/llm/memory";
import {
  loadVisibleScope,
  visibleProjectsWhere,
  requireUser,
} from "~/server/llm/tools/a1/scope";

export interface A6Project {
  id: number;
  title: string;
  description: string | null;
  status: string;
  organizationId: number | null;
  /** Only the owner may rename, archive or reopen a project. */
  ownedByYou: boolean;
}

export interface A6OrgMembership {
  orgId: number;
  canCreateProjects: boolean;
  canEditProjects: boolean;
  canDeleteTasks: boolean;
}

export interface A6ContextPack {
  userId: string;
  projects: A6Project[];
  orgMemberships: A6OrgMembership[];
  locale: SupportedLocale;
  memory: MemoryFact[];
  /** What this workspace calls its agents; empty means the defaults. */
  agentNames?: AgentNameOverrides;
  /** Agent settings in force for this user; absent means the defaults. */
  agentSettings?: ResolvedAgentSettings;
  now: string;
}

export async function buildA6Context(input: {
  ctx: TRPCContext;
  organizationId?: number;
}): Promise<A6ContextPack> {
  const { ctx } = input;
  const userId = requireUser(ctx);

  const scope = await loadVisibleScope(ctx, userId);

  const visibleProjects = await ctx.db
    .select({
      id: projects.id,
      title: projects.title,
      description: projects.description,
      status: projects.status,
      organizationId: projects.organizationId,
      createdById: projects.createdById,
    })
    .from(projects)
    .where(visibleProjectsWhere(scope))
    .limit(200);

  // Load org membership flags for all orgs the user belongs to
  const memberships = scope.orgIds.length
    ? await ctx.db
        .select({
          organizationId: organizationMembers.organizationId,
          canCreateProjects: organizationMembers.canCreateProjects,
          canEditProjects: organizationMembers.canEditProjects,
          canDeleteTasks: organizationMembers.canDeleteTasks,
        })
        .from(organizationMembers)
        .where(eq(organizationMembers.userId, userId))
    : [];

  const orgMemberships: A6OrgMembership[] = memberships.map((m) => ({
    orgId: m.organizationId,
    canCreateProjects: m.canCreateProjects,
    canEditProjects: m.canEditProjects,
    canDeleteTasks: m.canDeleteTasks,
  }));

  const [memory, locale, agentConfig] = await Promise.all([
    loadUserMemory(ctx, userId, "project_manager"),
    resolveUserLocale(ctx, userId),
    resolveAgentConfig(ctx, userId),
  ]);

  return {
    userId,
    // Only projects inside Daedalus's scope. Creating new projects is not
    // limited by it — scope is about which existing projects it may change.
    projects: visibleProjects
      .filter((p) => inProjectScope(agentConfig.settings["project_manager.scope"], p.id))
      .map(({ createdById, ...p }) => ({ ...p, ownedByYou: createdById === userId })),
    orgMemberships,
    locale,
    memory,
    agentNames: agentConfig.names,
    agentSettings: agentConfig.settings,
    now: new Date().toISOString(),
  };
}
