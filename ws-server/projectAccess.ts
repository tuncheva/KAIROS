/**
 * Who may join a `project:{id}` room — the same rule as `assertProjectAccess`
 * in `src/server/api/authz.ts`, in raw SQL because this process does not load
 * the app's Drizzle layer.
 *
 * - Personal project: its creator, or a collaborator.
 * - Organization project: a current member of the organization, or a
 *   collaborator. The creator counts only through the membership, so someone
 *   removed from the organization stops receiving the project's live events.
 *
 * Takes the client as an argument so the check runs against a test schema too.
 */

import type postgres from "postgres";

export type ProjectJoinRoute = "owner" | "collaborator" | "org-member";

/**
 * How `userId` reaches project `projectId`, or `null` when they may not join.
 * A missing project is `null` as well. Errors (a non-numeric id included)
 * propagate, and the caller disconnects.
 *
 * NOTE ON IDENTIFIERS: `projects.createdById` and
 * `project_collaborators.collaboratorId` are camelCase columns in this schema;
 * everything else here is snake_case.
 */
export async function projectJoinRoute(
  sql: postgres.Sql,
  userId: string,
  projectId: string,
): Promise<ProjectJoinRoute | null> {
  const rows = await sql<
    { personal: boolean; is_creator: boolean; is_member: boolean; is_collaborator: boolean }[]
  >`
    SELECT
      p."organization_id" IS NULL AS personal,
      p."createdById" = ${userId} AS is_creator,
      EXISTS (
        SELECT 1 FROM organization_members m
        WHERE m."organization_id" = p."organization_id"
          AND m."user_id" = ${userId}
      ) AS is_member,
      EXISTS (
        SELECT 1 FROM project_collaborators c
        WHERE c."project_id" = p.id
          AND c."collaboratorId" = ${userId}
      ) AS is_collaborator
    FROM projects p
    WHERE p.id = ${projectId}
    LIMIT 1
  `;

  const project = rows[0];
  if (!project) return null;

  if (project.personal) {
    if (project.is_creator) return "owner";
    return project.is_collaborator ? "collaborator" : null;
  }

  if (project.is_member) return "org-member";
  return project.is_collaborator ? "collaborator" : null;
}
