import { beforeAll, afterAll, it, expect } from "vitest";
import { eq } from "drizzle-orm";

import { addMember, createHarness, describeIntegration, makeOrganization, makeProject, makeUser, type Harness } from "./harness";
import type { TRPCContext } from "~/server/api/trpc";
import { users } from "~/server/db/schema";
import { visibleProjectIds } from "~/server/llm/tools/a1/scope";

/**
 * What the workspace assistant may read: the workspace the user has open, and
 * in an organization only through a current membership — creating a project
 * there does not keep it readable after the member is removed.
 */
describeIntegration("A1 visible scope", () => {
  let h: Harness;
  let userId: string;
  let orgA: number;
  let orgB: number;
  let personal: number;
  let inA: number;
  let inB: number;

  const ctx = () =>
    ({
      db: h.db,
      session: { user: { id: userId }, expires: "2099-01-01T00:00:00.000Z" },
      headers: new Headers(),
    }) as unknown as TRPCContext;

  beforeAll(async () => {
    h = await createHarness("a1scope");
    userId = (await makeUser(h.db)).id;
    const ownerId = (await makeUser(h.db)).id;
    orgA = (await makeOrganization(h.db, ownerId)).id;
    orgB = (await makeOrganization(h.db, ownerId)).id;
    await addMember(h.db, orgA, userId, "member");
    personal = (await makeProject(h.db, userId, null)).id;
    inA = (await makeProject(h.db, userId, orgA)).id;
    // Created by the user while a member of B; they are no longer one.
    inB = (await makeProject(h.db, userId, orgB)).id;
  }, 180_000);

  afterAll(async () => {
    await h?.cleanup();
  });

  it("keeps to the open workspace", async () => {
    await h.db.update(users).set({ activeOrganizationId: orgA }).where(eq(users.id, userId));
    expect(await visibleProjectIds(ctx(), userId)).toEqual([inA]);

    await h.db.update(users).set({ activeOrganizationId: null }).where(eq(users.id, userId));
    expect(await visibleProjectIds(ctx(), userId)).toEqual([personal]);
  });

  it("drops an organization's projects the user created once they are no longer a member", async () => {
    await h.db.update(users).set({ activeOrganizationId: orgB }).where(eq(users.id, userId));
    expect(await visibleProjectIds(ctx(), userId)).toEqual([]);

    const all = await visibleProjectIds(ctx(), userId, { workspaces: "all" });
    expect(all.sort((a, b) => a - b)).toEqual([personal, inA].sort((a, b) => a - b));
    expect(all).not.toContain(inB);
  });
});
