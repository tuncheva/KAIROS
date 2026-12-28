/**
 * Shared project authorization.
 *
 * Before this module existed, the "can this user touch this project?" check was
 * re-implemented inline at every call site (four times in `routers/task.ts`
 * alone, again as a private helper in `routers/chat.ts`, and again in raw SQL in
 * `ws-server/rooms.ts`). The copies drifted, and the LLM agent layer — which
 * reaches `ctx.db` directly rather than through a router — never got one at all.
 *
 * Everything that resolves a project from caller-supplied input should go
 * through `assertProjectAccess`.
 *
 * Access model (deliberately matching the loosest pre-existing router check, so
 * that consolidating here does not silently change product behaviour):
 *
 *   read   — project owner, any member of the project's organization, or any
 *            project collaborator (read or write).
 *   write  — in a personal project, its owner or a collaborator whose
 *            permission is "write"; in an organization project, an outside
 *            collaborator with "write", or a member holding at least one of the
 *            flags that change a project's content (create/assign, edit or
 *            delete tasks). The view-only templates (`mentor`, `guest`) hold
 *            none, so they read and do not write — owner or not, because inside
 *            an organization the columns are the authority.
 *
 * "Owner" means the creator of a personal project, or the creator of an
 * organization project *while still a member of that organization*. A project
 * made inside an organization belongs to it: someone removed from the
 * organization keeps nothing there through having created it. An explicit
 * collaborator grant is separate and outlives a membership.
 *
 * `assertProjectAccess` answers "may this caller see or touch the project at
 * all". It is deliberately coarse. Individual mutations additionally require a
 * specific capability, which is what `assertProjectPermission` is for:
 *
 *   assertProjectAccess(ctx, id, "write")            → is this your project?
 *   assertProjectPermission(ctx, id, "canDeleteTasks") → …and may you delete in it?
 *
 * The capability comes from the eight boolean columns on `organization_members`,
 * which `~/lib/permissions` establishes as the single source of truth. Before
 * this, those columns were written at membership creation and then never read,
 * and the `mentor` view-only role was enforced only in the browser — any org
 * member could create, edit and delete anything by calling tRPC directly.
 *
 * Personal projects (`organizationId === null`) have no membership row and
 * therefore no flags. There, ownership and the collaborator permission remain
 * the authority; capability checks apply only to organization-scoped projects.
 */

import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";

// `flagsForRole` is deliberately not imported here any more: role templates apply
// when a membership row is written, and every authorization decision reads the
// columns. Deriving flags from the role at *check* time was the fail-open path
// removed from `membershipHasFlag`.
import type { MemberPermissionFlags, PermissionFlag } from "~/lib/permissions";
import type { TRPCContext } from "~/server/api/trpc";
import {
  organizationMembers,
  organizations,
  projectCollaborators,
  projects,
  type Project,
} from "~/server/db/schema";

export type ProjectAction = "read" | "write";

/**
 * The membership columns authorization depends on. Selected explicitly so that
 * adding a column to the table does not silently widen what these queries pull.
 */
const MEMBERSHIP_COLUMNS = {
  role: organizationMembers.role,
  canAddMembers: organizationMembers.canAddMembers,
  canAssignTasks: organizationMembers.canAssignTasks,
  canCreateProjects: organizationMembers.canCreateProjects,
  canDeleteTasks: organizationMembers.canDeleteTasks,
  canKickMembers: organizationMembers.canKickMembers,
  canManageRoles: organizationMembers.canManageRoles,
  canEditProjects: organizationMembers.canEditProjects,
  canViewAnalytics: organizationMembers.canViewAnalytics,
} as const;

export interface Membership extends MemberPermissionFlags {
  role: string;
}

export interface ProjectAccess {
  project: Project;
  /**
   * The caller created the project and that still counts: always for a
   * personal project, and for an organization project only while the caller
   * is a member of the organization.
   */
  isOwner: boolean;
  isOrgMember: boolean;
  /**
   * The caller's membership row in the project's organization, or `null` for a
   * personal project or a non-member.
   */
  membership: Membership | null;
  /** `null` when the caller is not a collaborator on this project. */
  collaboratorPermission: "read" | "write" | null;
}

function requireUserId(ctx: TRPCContext): string {
  const userId = ctx.session?.user?.id;
  if (!userId) {
    throw new TRPCError({ code: "UNAUTHORIZED" });
  }
  return userId;
}

/**
 * Resolve how the current caller relates to a project, without deciding whether
 * that is sufficient. Use `assertProjectAccess` unless you need the detail.
 *
 * Throws NOT_FOUND when the project does not exist, so that callers cannot
 * distinguish "no such project" from "exists but forbidden" by timing alone
 * beyond what the subsequent access decision already reveals.
 */
export async function getProjectAccess(
  ctx: TRPCContext,
  projectId: number,
): Promise<ProjectAccess> {
  const userId = requireUserId(ctx);

  const [project] = await ctx.db
    .select()
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);

  if (!project) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });
  }

  let membership: Membership | null = null;
  if (project.organizationId !== null) {
    const [row] = await ctx.db
      .select(MEMBERSHIP_COLUMNS)
      .from(organizationMembers)
      .where(
        and(
          eq(organizationMembers.organizationId, project.organizationId),
          eq(organizationMembers.userId, userId),
        ),
      )
      .limit(1);
    membership = row ?? null;
  }

  // Ownership of an organization project lapses with the membership.
  const isOwner =
    project.createdById === userId &&
    (project.organizationId === null || membership !== null);

  const [collaboration] = await ctx.db
    .select({ permission: projectCollaborators.permission })
    .from(projectCollaborators)
    .where(
      and(
        eq(projectCollaborators.projectId, projectId),
        eq(projectCollaborators.collaboratorId, userId),
      ),
    )
    .limit(1);

  return {
    project,
    isOwner,
    isOrgMember: membership !== null,
    membership,
    collaboratorPermission: collaboration?.permission ?? null,
  };
}

/**
 * The flags that let a member change an existing project's content. A member
 * holding none of them only reads.
 */
const PROJECT_WRITE_FLAGS = [
  "canAssignTasks",
  "canEditProjects",
  "canDeleteTasks",
] as const satisfies readonly PermissionFlag[];

/**
 * Whether an already-resolved access allows `action` — the decision
 * `assertProjectAccess` enforces, for callers that also report it to the UI.
 */
export function projectAccessAllows(
  access: ProjectAccess,
  action: ProjectAction,
): boolean {
  if (action === "read") {
    return (
      access.isOwner || access.isOrgMember || access.collaboratorPermission !== null
    );
  }

  if (access.project.organizationId === null) {
    return access.isOwner || access.collaboratorPermission === "write";
  }

  // An outside collaborator's write grant is its own authorization, as in
  // `accessAllowsFlag`.
  if (!access.isOrgMember) return access.collaboratorPermission === "write";

  // For members the columns decide. Coarse `write` used to accept any member,
  // so a mentor or guest could add documents to a project, write A2 comments
  // and dependencies, and undo applied plans.
  return PROJECT_WRITE_FLAGS.some((flag) => membershipHasFlag(access.membership, flag));
}

/**
 * Assert that the caller may perform `action` on `projectId`, and return the
 * project so callers don't need a second query.
 *
 * @throws TRPCError NOT_FOUND when the project does not exist.
 * @throws TRPCError FORBIDDEN when the caller lacks the required access.
 */
export async function assertProjectAccess(
  ctx: TRPCContext,
  projectId: number,
  action: ProjectAction = "read",
): Promise<Project> {
  const access = await getProjectAccess(ctx, projectId);

  if (!projectAccessAllows(access, action)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        action === "write"
          ? "You don't have write access to this project"
          : "You don't have access to this project",
    });
  }

  return access.project;
}

// ---------------------------------------------------------------------------
// Capability checks
// ---------------------------------------------------------------------------

/**
 * Human-readable names for the flags, used in error messages. Members see *which*
 * capability they lack, which is actionable ("ask an admin for it") in a way that
 * a bare "forbidden" is not.
 */
const FLAG_LABELS: Record<PermissionFlag, string> = {
  canAddMembers: "invite members",
  canAssignTasks: "create and assign tasks",
  canCreateProjects: "create projects",
  canDeleteTasks: "delete tasks",
  canKickMembers: "remove members",
  canManageRoles: "manage roles and permissions",
  canEditProjects: "edit projects",
  canViewAnalytics: "view analytics",
};

/**
 * Read a capability off a membership row. The columns are the source of truth.
 *
 * This used to carry a fallback: when *every* flag on the row was false it
 * derived the answer from the role template instead, because `join` and
 * `acceptInvite` once inserted memberships with all flags false regardless of
 * role, and such a row was indistinguishable from a deliberate revocation.
 *
 * That fallback was transitional and is now removed. Migration
 * 0020_backfill_member_permissions populated those rows from their roles, and no
 * row in the database has an all-false flag set for a write-capable role — so
 * the fallback no longer changes any answer for real data, while it does make
 * "revoke every capability from this member" silently restore the role's
 * defaults. Reading the columns plainly fails closed instead.
 */
export function membershipHasFlag(
  membership: Membership | null,
  flag: PermissionFlag,
): boolean {
  if (!membership) return false;
  return membership[flag];
}

function denyMissingFlag(flag: PermissionFlag): never {
  throw new TRPCError({
    code: "FORBIDDEN",
    message: `You don't have permission to ${FLAG_LABELS[flag]} in this organization`,
  });
}

/**
 * Assert that the caller may perform a specific capability on `projectId`.
 *
 * Layered on top of `assertProjectAccess`, so it also covers project existence
 * and basic access. The capability is only required for organization-scoped
 * projects: a personal project has no membership row, and its owner (or a
 * write-collaborator) is the authority there.
 *
 * @throws TRPCError NOT_FOUND when the project does not exist.
 * @throws TRPCError FORBIDDEN when the caller lacks access or the capability.
 */
/**
 * Whether an already-resolved access would satisfy a flag — the same decision
 * `assertProjectPermission` makes, as a question rather than a demand.
 *
 * Split out so the UI can ask before it paints. A client that guesses the rule
 * gets it subtly wrong and shows a button that always fails; a client that
 * cannot ask at all shows the button to everyone, which is what the task list
 * did — every write collaborator saw a delete control that the server refused.
 */
export function accessAllowsFlag(
  access: ProjectAccess,
  flag: PermissionFlag,
): boolean {
  const hasBaseAccess =
    access.isOwner ||
    access.isOrgMember ||
    access.collaboratorPermission === "write";

  if (!hasBaseAccess) return false;

  // Personal project: no organization, so no flags to consult.
  if (access.project.organizationId === null) return true;

  // An outside collaborator granted write access is not governed by the
  // organization's role flags — the grant itself is the authorization.
  if (!access.isOrgMember && access.collaboratorPermission === "write") {
    return true;
  }

  return membershipHasFlag(access.membership, flag);
}

/**
 * Ask the same question against a project id, loading the access itself.
 */
export async function projectPermissionAllows(
  ctx: TRPCContext,
  projectId: number,
  flag: PermissionFlag,
): Promise<boolean> {
  return accessAllowsFlag(await getProjectAccess(ctx, projectId), flag);
}

export async function assertProjectPermission(
  ctx: TRPCContext,
  projectId: number,
  flag: PermissionFlag,
): Promise<Project> {
  const access = await getProjectAccess(ctx, projectId);

  const hasBaseAccess =
    access.isOwner ||
    access.isOrgMember ||
    access.collaboratorPermission === "write";

  // Base access and the flag are refused differently on purpose: "you cannot
  // write here at all" and "you can write but not delete" are different facts,
  // and collapsing them into one message made the second unactionable.
  if (!hasBaseAccess) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "You don't have write access to this project",
    });
  }

  if (!accessAllowsFlag(access, flag)) {
    denyMissingFlag(flag);
  }

  return access.project;
}

/**
 * Assert that the caller owns `projectId` (see `ProjectAccess.isOwner`) and,
 * inside an organization, also holds `flag`: the columns are the authority
 * there, ownership included.
 *
 * For actions only the owner may take, such as managing collaborators. A raw
 * `createdById` comparison here let someone removed from the organization keep
 * adding people to a project the organization owns.
 *
 * @throws TRPCError NOT_FOUND when the project does not exist.
 * @throws TRPCError FORBIDDEN with `notOwnerMessage` when the caller is not the
 *   owner, or the missing-flag message when the flag is lacking.
 */
export async function assertProjectOwner(
  ctx: TRPCContext,
  projectId: number,
  flag: PermissionFlag,
  notOwnerMessage: string,
): Promise<Project> {
  const access = await getProjectAccess(ctx, projectId);

  if (!access.isOwner) {
    throw new TRPCError({ code: "FORBIDDEN", message: notOwnerMessage });
  }
  if (!accessAllowsFlag(access, flag)) {
    denyMissingFlag(flag);
  }

  return access.project;
}

/**
 * The owner-or-admin override some task actions allow beside the flags (hard
 * removal from the timeline, rewriting a completion note): the project's owner,
 * or an admin of its organization — its creator counts as one — who is still a
 * member.
 */
export async function hasOwnerOverride(
  ctx: TRPCContext,
  access: ProjectAccess,
): Promise<boolean> {
  if (access.isOwner) return true;

  const membership = access.membership;
  const organizationId = access.project.organizationId;
  if (!membership || organizationId === null) return false;
  if (membership.role === "admin") return true;

  const [organization] = await ctx.db
    .select({ createdById: organizations.createdById })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1);
  return organization?.createdById === requireUserId(ctx);
}

/**
 * Load the caller's membership in an organization, or throw.
 *
 * For organization-level mutations that have no project to hang off — inviting
 * members, changing roles, editing workspace settings.
 */
export async function requireMembership(
  ctx: TRPCContext,
  organizationId: number,
): Promise<Membership> {
  const userId = requireUserId(ctx);

  const [membership] = await ctx.db
    .select(MEMBERSHIP_COLUMNS)
    .from(organizationMembers)
    .where(
      and(
        eq(organizationMembers.organizationId, organizationId),
        eq(organizationMembers.userId, userId),
      ),
    )
    .limit(1);

  if (!membership) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "You are not a member of this organization",
    });
  }

  return membership;
}

/**
 * Assert an organization-level capability and return the membership row.
 *
 * @throws TRPCError FORBIDDEN when the caller is not a member or lacks the flag.
 */
export async function assertOrgPermission(
  ctx: TRPCContext,
  organizationId: number,
  flag: PermissionFlag,
): Promise<Membership> {
  const membership = await requireMembership(ctx, organizationId);
  if (!membershipHasFlag(membership, flag)) denyMissingFlag(flag);
  return membership;
}
