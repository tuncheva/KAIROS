import { beforeAll, afterAll, expect, it } from "vitest";
import type postgres from "postgres";
import { eq } from "drizzle-orm";

import * as schema from "~/server/db/schema";

import { createPresenceAudience, type PresenceAudience } from "../../ws-server/audience";

import {
  addMember,
  createHarness,
  describeIntegration,
  makeOrganization,
  makeProject,
  makeUser,
  type Harness,
} from "./harness";

/**
 * The ws-server's presence audience, against the real schema: the raw SQL in
 * `ws-server/audience.ts` names real tables and columns, and a wrong identifier
 * would only show up here.
 */

let h: Harness;
let audience: PresenceAudience;

beforeAll(async () => {
  h = await createHarness("presence");
  // The harness connection has its search_path pinned to the scratch schema.
  audience = createPresenceAudience((h.db as unknown as { $client: postgres.Sql }).$client);
}, 120_000);

afterAll(async () => {
  await h?.cleanup();
});

describeIntegration("ws-server presence audience", () => {
  it("does not let two people without anything in common see each other", async () => {
    const a = await makeUser(h.db);
    const b = await makeUser(h.db);

    await expect(audience.watchersOf(a.id)).resolves.not.toContain(b.id);
    await expect(audience.visibleTo(b.id, [a.id, b.id])).resolves.toEqual([b.id]);
  });

  it("lets members of one organization see each other", async () => {
    const a = await makeUser(h.db);
    const b = await makeUser(h.db);
    const org = await makeOrganization(h.db, a.id);
    await addMember(h.db, org.id, a.id, "admin");
    await addMember(h.db, org.id, b.id, "guest");

    await expect(audience.watchersOf(a.id)).resolves.toEqual([b.id]);
    await expect(audience.visibleTo(b.id, [a.id])).resolves.toEqual([a.id]);
  });

  it("counts a project owner and collaborator, and a direct conversation", async () => {
    const owner = await makeUser(h.db);
    const collaborator = await makeUser(h.db);
    const friend = await makeUser(h.db);
    const project = await makeProject(h.db, owner.id, null);
    await h.db.insert(schema.projectCollaborators).values({
      projectId: project.id,
      collaboratorId: collaborator.id,
      permission: "read",
    });
    await h.db.insert(schema.directConversations).values({
      userOneId: owner.id,
      userTwoId: friend.id,
    });

    const watchers = await audience.watchersOf(owner.id);
    expect(watchers.sort()).toEqual([collaborator.id, friend.id].sort());
    await expect(audience.watchersOf(collaborator.id)).resolves.toEqual([owner.id]);
  });

  it("shows nobody a user who turned off their online status", async () => {
    const a = await makeUser(h.db);
    const b = await makeUser(h.db);
    const org = await makeOrganization(h.db, a.id);
    await addMember(h.db, org.id, a.id, "admin");
    await addMember(h.db, org.id, b.id, "member");
    await h.db
      .update(schema.users)
      .set({ showOnlineStatus: false })
      .where(eq(schema.users.id, a.id));

    await expect(audience.watchersOf(a.id)).resolves.toEqual([]);
    await expect(audience.visibleTo(b.id, [a.id, b.id])).resolves.toEqual([b.id]);
    // Hiding your own status does not hide others from you.
    await expect(audience.visibleTo(a.id, [b.id])).resolves.toEqual([b.id]);
  });
});
