/**
 * Who may see whom online.
 *
 * Presence used to go to every connected socket, and `presence:query` answered
 * with every online user on the platform: anyone signed in could watch when
 * anyone else came and went, across organizations, including people who had
 * turned off "show that I'm online" (`user.show_online_status`). The setting was
 * honoured only on the profile drawer.
 *
 * The audience is now the people a user already works with — a shared
 * organization, a shared project (owner or collaborator), or a direct
 * conversation — and nobody at all when the user hides their status. The
 * relation is symmetric, so the same query answers both directions.
 *
 * NOTE ON IDENTIFIERS: `projects."createdById"` and
 * `project_collaborators."collaboratorId"` are camelCase in the database (see
 * `rooms.ts`); everything else is snake_case.
 */

import type postgres from "postgres";

export interface PresenceAudience {
  /** The users who may see `userId` come and go; empty when `userId` hides it. */
  watchersOf(userId: string): Promise<string[]>;
  /** Which of `candidates` (online right now) `viewerId` may see. */
  visibleTo(viewerId: string, candidates: string[]): Promise<string[]>;
}

/** Everyone `userId` works with, as a subquery yielding one `id` column. */
function peersOf(sql: postgres.Sql, userId: string) {
  return sql`
    SELECT other.user_id AS id
    FROM organization_members mine
    JOIN organization_members other ON other.organization_id = mine.organization_id
    WHERE mine.user_id = ${userId}
    UNION
    SELECT CASE WHEN dc.user_one_id = ${userId} THEN dc.user_two_id ELSE dc.user_one_id END
    FROM direct_conversations dc
    WHERE dc.user_one_id = ${userId} OR dc.user_two_id = ${userId}
    UNION
    SELECT p."createdById" FROM projects p
    WHERE p.id IN (
      SELECT p1.id FROM projects p1 WHERE p1."createdById" = ${userId}
      UNION
      SELECT pc1.project_id FROM project_collaborators pc1 WHERE pc1."collaboratorId" = ${userId}
    )
    UNION
    SELECT pc."collaboratorId" FROM project_collaborators pc
    WHERE pc.project_id IN (
      SELECT p1.id FROM projects p1 WHERE p1."createdById" = ${userId}
      UNION
      SELECT pc1.project_id FROM project_collaborators pc1 WHERE pc1."collaboratorId" = ${userId}
    )
  `;
}

export function createPresenceAudience(sql: postgres.Sql): PresenceAudience {
  return {
    async watchersOf(userId) {
      const rows = await sql<{ id: string }[]>`
        SELECT peers.id
        FROM (${peersOf(sql, userId)}) AS peers
        JOIN "user" self ON self.id = ${userId} AND self.show_online_status
        WHERE peers.id <> ${userId}
      `;
      return rows.map((r) => r.id);
    },

    async visibleTo(viewerId, candidates) {
      const others = candidates.filter((id) => id !== viewerId);
      const self = candidates.includes(viewerId) ? [viewerId] : [];
      if (others.length === 0) return self;

      const rows = await sql<{ id: string }[]>`
        SELECT u.id
        FROM "user" u
        WHERE u.id IN ${sql(others)}
          AND u.show_online_status
          AND u.id IN (${peersOf(sql, viewerId)})
      `;
      return [...self, ...rows.map((r) => r.id)];
    },
  };
}
