import "server-only";

import { TRPCError } from "@trpc/server";
import { eq, inArray } from "drizzle-orm";

import type { db as Database } from "~/server/db";
import { organizationMembers, projectCollaborators, projects, users } from "~/server/db/schema";

type Db = typeof Database;

export interface Assignee {
  id: string;
  name: string | null;
  email: string | null;
  image: string | null;
}

/**
 * Who a task in this project may be assigned to: the project's owner, its
 * collaborators, and — for an organisation's project — the organisation's
 * members.
 *
 * One rule for the server and the picker. The picker used to offer the owner
 * and collaborators only, so in an organisation nobody could be picked without
 * first being added to the team by hand; the server checked nothing, so the
 * API accepted any user id at all and sent that stranger a notification with
 * the task's title.
 */
async function assignableIds(db: Db, projectId: number): Promise<Set<string>> {
  const [project] = await db
    .select({ createdById: projects.createdById, organizationId: projects.organizationId })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  if (!project) throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });

  const [collaborators, members] = await Promise.all([
    db
      .select({ id: projectCollaborators.collaboratorId })
      .from(projectCollaborators)
      .where(eq(projectCollaborators.projectId, projectId)),
    project.organizationId === null
      ? Promise.resolve([] as { id: string }[])
      : db
          .select({ id: organizationMembers.userId })
          .from(organizationMembers)
          .where(eq(organizationMembers.organizationId, project.organizationId)),
  ]);

  const ids = new Set<string>([...collaborators, ...members].map((r) => r.id));
  if (project.createdById) ids.add(project.createdById);
  return ids;
}

/** The people the task picker offers, ordered by name. */
export async function listAssignees(db: Db, projectId: number): Promise<Assignee[]> {
  const ids = [...(await assignableIds(db, projectId))];
  if (ids.length === 0) return [];
  const rows = await db
    .select({ id: users.id, name: users.name, email: users.email, image: users.image })
    .from(users)
    .where(inArray(users.id, ids));
  return rows.sort((a, b) =>
    (a.name ?? a.email ?? "").localeCompare(b.name ?? b.email ?? ""),
  );
}

/** Refuse an assignee outside the project. `null` (unassign) is always allowed. */
export async function assertAssignable(
  db: Db,
  projectId: number,
  userId: string | null | undefined,
): Promise<void> {
  if (!userId) return;
  const ids = await assignableIds(db, projectId);
  if (!ids.has(userId)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "The assignee is not on this project",
    });
  }
}
