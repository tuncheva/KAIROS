/**
 * What the caller is allowed to see, as a reusable predicate.
 *
 * `listProjects` worked out the visible project set inline: owned, plus every
 * project in an organization the user belongs to, plus every project they
 * collaborate on. Search, workload and my-work all need exactly that same set —
 * and a search tool that computes it even slightly differently is a
 * cross-tenant leak, because it returns rows the model then quotes verbatim.
 *
 * So it is computed once, here, and the definition matches what
 * `assertProjectAccess` will subsequently allow for "read", narrowed by default
 * to the workspace the user has open.
 */

import "server-only";

import { TRPCError } from "@trpc/server";
import { and, eq, inArray, isNull, or, type SQL } from "drizzle-orm";

import type { TRPCContext } from "~/server/api/trpc";
import {
  organizationMembers,
  projectCollaborators,
  projects,
  users,
} from "~/server/db/schema";

export function requireUser(ctx: TRPCContext): string {
  const userId = ctx.session?.user?.id;
  if (!userId) throw new TRPCError({ code: "UNAUTHORIZED" });
  return userId;
}

export interface VisibleScope {
  userId: string;
  /** Organizations the caller is a member of. */
  orgIds: number[];
  /** Projects the caller collaborates on directly. */
  collabProjectIds: number[];
  /**
   * The one workspace to stay inside: an organization id, or `null` for the
   * personal workspace. Absent means every workspace the caller can read.
   */
  workspace?: number | null;
}

export interface ScopeOptions {
  /**
   * `"active"` (the default) keeps to the workspace the user has open, the
   * same set the project list in the UI shows. `"all"` is for the scheduled
   * agents, which write one brief across every workspace.
   */
  workspaces?: "active" | "all";
}

export async function loadVisibleScope(
  ctx: TRPCContext,
  userId: string,
  opts: ScopeOptions = {},
): Promise<VisibleScope> {
  const activeOnly = (opts.workspaces ?? "active") === "active";
  const [memberships, collaborations, active] = await Promise.all([
    ctx.db
      .select({ organizationId: organizationMembers.organizationId })
      .from(organizationMembers)
      .where(eq(organizationMembers.userId, userId)),
    ctx.db
      .select({ projectId: projectCollaborators.projectId })
      .from(projectCollaborators)
      .where(eq(projectCollaborators.collaboratorId, userId)),
    activeOnly
      ? ctx.db
          .select({ activeOrganizationId: users.activeOrganizationId })
          .from(users)
          .where(eq(users.id, userId))
          .limit(1)
      : Promise.resolve([]),
  ]);

  return {
    userId,
    orgIds: memberships.map((m) => m.organizationId),
    collabProjectIds: collaborations.map((c) => c.projectId),
    ...(activeOnly ? { workspace: active[0]?.activeOrganizationId ?? null } : {}),
  };
}

/**
 * A `where` fragment selecting the projects this caller may read.
 *
 * Creating a project is not membership: an organization's project is read
 * through a current membership (or an explicit collaboration), so a member
 * who was removed loses the projects they created there. Owning a project
 * alone counts only in the personal workspace.
 *
 * Never returns undefined: `or()` with a single clause still narrows to
 * ownership, so a user with no memberships sees only their own projects rather
 * than an unfiltered table.
 */
export function visibleProjectsWhere(scope: VisibleScope): SQL {
  const readable = or(
    and(eq(projects.createdById, scope.userId), isNull(projects.organizationId)),
    ...(scope.orgIds.length
      ? [inArray(projects.organizationId, scope.orgIds)]
      : []),
    ...(scope.collabProjectIds.length
      ? [inArray(projects.id, scope.collabProjectIds)]
      : []),
  )!;
  if (scope.workspace === undefined) return readable;
  return and(
    readable,
    scope.workspace === null
      ? isNull(projects.organizationId)
      : eq(projects.organizationId, scope.workspace),
  )!;
}

/**
 * The concrete ids the caller may read.
 *
 * Search needs ids rather than a join predicate, because it filters child rows
 * (tasks, comments) by their parent project.
 */
export async function visibleProjectIds(
  ctx: TRPCContext,
  userId: string,
  opts: ScopeOptions = {},
): Promise<number[]> {
  const scope = await loadVisibleScope(ctx, userId, opts);
  const rows = await ctx.db
    .select({ id: projects.id })
    .from(projects)
    .where(visibleProjectsWhere(scope));
  return rows.map((r) => r.id);
}
