import { beforeAll, afterAll, it, expect } from "vitest";
import { and, eq } from "drizzle-orm";

import {
  addMember,
  createHarness,
  describeIntegration,
  makeOrganization,
  makeUser,
  type Harness,
} from "./harness";
import type { TRPCContext } from "~/server/api/trpc";
import { agentOrgAdminDrafts, organizationMembers, users } from "~/server/db/schema";
import { a5OrgAdmin } from "~/server/llm/orchestrator/a5OrgAdmin";
import { computePlanHash } from "~/server/llm/orchestrator/shared";
import { OrgAdminDraftSchema } from "~/server/llm/schemas/a5OrgAdminSchemas";

/**
 * A5 applies what `organization.*` would allow, and nothing more.
 *
 * No model: each plan is stored as the draft step leaves it and goes through
 * the real confirm and apply, so what is checked is the apply's own rules
 * against the router's.
 */
describeIntegration("A5 org admin apply follows the organization router", () => {
  let h: Harness;
  let adminId: string;
  let moderatorId: string;
  let orgId: number;

  const ctx = (userId: string) =>
    ({
      db: h.db,
      session: { user: { id: userId }, expires: "2099-01-01T00:00:00.000Z" },
      headers: new Headers(),
    }) as unknown as TRPCContext;

  const uniq = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

  async function applyAs(userId: string, plan: Record<string, unknown>) {
    const parsed = OrgAdminDraftSchema.parse({ summary: "Change the team.", ...plan });
    const { planHash: _ignored, ...unhashed } = parsed;
    const planHash = computePlanHash(unhashed);
    const draftId = `a5_apply_${uniq()}`;
    await h.db.insert(agentOrgAdminDrafts).values({
      id: draftId,
      userId,
      message: "change",
      planJson: JSON.stringify({ ...parsed, planHash }),
      planHash,
      status: "draft",
    });
    const { confirmationToken } = await a5OrgAdmin.orgAdminConfirm({ ctx: ctx(userId), draftId });
    return a5OrgAdmin.orgAdminApply({ ctx: ctx(userId), draftId, confirmationToken });
  }

  async function membership(userId: string) {
    const [row] = await h.db
      .select({ role: organizationMembers.role })
      .from(organizationMembers)
      .where(and(eq(organizationMembers.organizationId, orgId), eq(organizationMembers.userId, userId)));
    return row ?? null;
  }

  async function newMember(name: string) {
    const id = (await makeUser(h.db, { name })).id;
    await addMember(h.db, orgId, id, "member");
    await h.db
      .update(users)
      .set({ usageMode: "organization", activeOrganizationId: orgId })
      .where(eq(users.id, id));
    return id;
  }

  const removal = (targetUserId: string) => ({
    removals: [{ organizationId: orgId, targetUserId, targetName: "Target", rationale: "Left the team." }],
  });

  beforeAll(async () => {
    h = await createHarness("a5apply");
    adminId = (await makeUser(h.db, { name: "Admin" })).id;
    moderatorId = (await makeUser(h.db, { name: "Moderator" })).id;
    orgId = (await makeOrganization(h.db, adminId)).id;
    await addMember(h.db, orgId, adminId, "admin");
    // A custom role: may remove members, but the role itself stays "member".
    await addMember(h.db, orgId, moderatorId, "member", { canKickMembers: true });
  }, 180_000);

  afterAll(async () => {
    await h?.cleanup();
  });

  it("refuses a removal by a member who holds the flag without the admin role", async () => {
    const targetId = await newMember("Kept");
    const res = await applyAs(moderatorId, removal(targetId));

    expect(res.results.membersRemoved).toBe(0);
    expect(res.results.refused.join(" ")).toMatch(/permission to remove members/);
    expect(await membership(targetId)).not.toBeNull();
  });

  it("moves a removed member off the organization they were working in", async () => {
    const targetId = await newMember("Removed");
    const res = await applyAs(adminId, removal(targetId));

    expect(res.results.membersRemoved).toBe(1);
    expect(await membership(targetId)).toBeNull();
    const [user] = await h.db
      .select({ activeOrganizationId: users.activeOrganizationId, usageMode: users.usageMode })
      .from(users)
      .where(eq(users.id, targetId));
    expect(user).toEqual({ activeOrganizationId: null, usageMode: "personal" });
  });
});
