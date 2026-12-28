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
import {
  agentOrgAdminDrafts,
  organizationInvites,
  organizationMembers,
  organizations,
  users,
} from "~/server/db/schema";
import { flagsForRole } from "~/lib/permissions";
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

  const invite = (email: string, role = "member") => ({
    organizationId: orgId,
    email,
    role,
    rationale: "Joining the team.",
  });

  async function invitesTo(email: string) {
    return h.db
      .select({ role: organizationInvites.role, permissions: organizationInvites.permissions })
      .from(organizationInvites)
      .where(and(eq(organizationInvites.organizationId, orgId), eq(organizationInvites.email, email)));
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

  it("invites as an admin only for an admin who manages roles", async () => {
    // An admin role whose role management was taken away.
    const adminLite = (await makeUser(h.db, { name: "Admin lite" })).id;
    await addMember(h.db, orgId, adminLite, "admin", { canManageRoles: false });

    const email = `second-owner-${uniq()}@example.test`;
    const res = await applyAs(adminLite, { invites: [invite(email, "admin")] });
    expect(res.results.invitesSent).toBe(0);
    expect(res.results.refused.join(" ")).toMatch(/role management/);
    expect(await invitesTo(email)).toHaveLength(0);
  });

  it("refuses an invite that grants more than the inviter holds", async () => {
    // Delegated: may invite, and nothing else.
    const delegate = (await makeUser(h.db, { name: "Delegate" })).id;
    await addMember(h.db, orgId, delegate, "guest", { canAddMembers: true });

    const email = `colleague-${uniq()}@example.test`;
    const res = await applyAs(delegate, { invites: [invite(email, "member")] });
    expect(res.results.invitesSent).toBe(0);
    expect(res.results.refused.join(" ")).toMatch(/permissions you don't have/);
    expect(await invitesTo(email)).toHaveLength(0);
  });

  it("invites nobody twice, and nobody already in", async () => {
    const memberEmail = `member-${uniq()}@example.test`;
    const member = (await makeUser(h.db, { name: "Already here", email: memberEmail })).id;
    await addMember(h.db, orgId, member, "member");
    const email = `new-${uniq()}@example.test`;

    const res = await applyAs(adminId, {
      invites: [invite(memberEmail), invite(email), invite(email.toUpperCase())],
    });
    expect(res.results.invitesSent).toBe(1);
    expect(res.results.refused).toHaveLength(2);
    expect(res.results.refused.join(" ")).toMatch(/already a member/);
    expect(res.results.refused.join(" ")).toMatch(/pending invitation/);
    // Stored as the dialog stores it: the resolved grant, not only the role.
    expect(await invitesTo(email)).toEqual([{ role: "member", permissions: flagsForRole("member") }]);
  });

  it("refuses an invite when every seat is taken", async () => {
    const seatsOrg = (await makeOrganization(h.db, adminId)).id;
    await addMember(h.db, seatsOrg, adminId, "admin");
    await h.db
      .update(organizations)
      .set({ plan: "team", seats: 1, currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000) })
      .where(eq(organizations.id, seatsOrg));

    const res = await applyAs(adminId, {
      invites: [{ ...invite(`full-${uniq()}@example.test`), organizationId: seatsOrg }],
    });
    expect(res.results.invitesSent).toBe(0);
    expect(res.results.refused.join(" ")).toMatch(/seats/);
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
