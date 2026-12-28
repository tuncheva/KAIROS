import { beforeAll, afterAll, it, expect } from "vitest";
import { eq } from "drizzle-orm";

import {
  addMember,
  createHarness,
  describeIntegration,
  makeOrganization,
  makeUser,
  type Harness,
} from "./harness";
import { authConfig } from "~/server/auth/config";
import { organizationInvites, users } from "~/server/db/schema";

/**
 * An address nobody has proven does not open anything sent to that address.
 *
 * An Entra work tenant can put any email on a user, so a first sign-in through
 * it, without the consumer tenant or `xms_edov`, must not create an account; and
 * an account whose address is unconfirmed neither sees nor accepts the
 * organization invites addressed to it.
 */
describeIntegration("unproven email addresses", () => {
  let h: Harness;
  let adminId: string;
  let orgId: number;

  type SignIn = (params: unknown) => Promise<boolean | string>;
  const signIn: SignIn = (params) =>
    (authConfig.callbacks as unknown as { signIn: SignIn }).signIn(params);

  const entra = (id: string, email: string, profile: Record<string, unknown>) =>
    signIn({
      user: { id, email, name: "Someone" },
      account: { type: "oidc", provider: "microsoft-entra-id", providerAccountId: `acct-${id}` },
      profile,
    });

  beforeAll(async () => {
    h = await createHarness("unprovenemail");
    adminId = (await makeUser(h.db)).id;
    orgId = (await makeOrganization(h.db, adminId)).id;
    await addMember(h.db, orgId, adminId, "admin");
  }, 180_000);

  afterAll(async () => {
    await h?.cleanup();
  });

  it("refuses a first Entra sign-in from a work tenant that does not prove the address", async () => {
    const id = `entra-new-${process.pid}`;
    const email = `invited-${process.pid}@example.test`;
    await expect(entra(id, email, { tid: "some-work-tenant" })).resolves.toBe(false);
    const row = await h.db.query.users.findFirst({ where: eq(users.email, email) });
    expect(row).toBeUndefined();
  });

  it("still lets in a personal Microsoft account, verified", async () => {
    const id = `entra-personal-${process.pid}`;
    const email = `personal-${process.pid}@example.test`;
    await expect(
      entra(id, email, { tid: "9188040d-6c67-4c5b-b112-36a304b66dad" }),
    ).resolves.toBe(true);
    const row = await h.db.query.users.findFirst({ where: eq(users.id, id) });
    expect(row?.emailVerified).toBeInstanceOf(Date);
  });

  it("hides and refuses invites for an unconfirmed address", async () => {
    const invitee = await makeUser(h.db, { emailVerified: null });
    const [invite] = await h.db
      .insert(organizationInvites)
      .values({ organizationId: orgId, email: invitee.email, invitedById: adminId })
      .returning({ id: organizationInvites.id });

    await expect(h.caller(invitee.id).organization.getMyInvites()).resolves.toEqual([]);
    await expect(
      h.caller(invitee.id).organization.acceptInvite({ inviteId: invite!.id }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Once confirmed, the same invite shows up.
    await h.db.update(users).set({ emailVerified: new Date() }).where(eq(users.id, invitee.id));
    const visible = await h.caller(invitee.id).organization.getMyInvites();
    expect(visible.map((i) => i.id)).toEqual([invite!.id]);
  });
});
