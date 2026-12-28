import { beforeAll, afterAll, expect, it } from "vitest";
import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";

import * as schema from "~/server/db/schema";

import {
  addMember,
  createHarness,
  describeIntegration,
  makeOrganization,
  makeUser,
  type Harness,
} from "./harness";

/**
 * The organization's permanent access code.
 *
 * It is a standing key — `organization.join` with it makes the caller a
 * contributor — so it must not reach members who may not invite, and an admin
 * must be able to withdraw it.
 */

let h: Harness;

beforeAll(async () => {
  h = await createHarness("accesscode");
}, 120_000);

afterAll(async () => {
  await h?.cleanup();
});

async function expectCode(promise: Promise<unknown>, code: TRPCError["code"]) {
  const err: unknown = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(TRPCError);
  expect((err as TRPCError).code).toBe(code);
}

describeIntegration("user.getProfile and the organization's secrets", () => {
  it("does not send a guest the access code or the Stripe ids", async () => {
    const owner = await makeUser(h.db);
    const guest = await makeUser(h.db);
    const org = await makeOrganization(h.db, owner.id);
    await addMember(h.db, org.id, owner.id, "admin");
    await addMember(h.db, org.id, guest.id, "guest");
    await h.db
      .update(schema.organizations)
      .set({ stripeCustomerId: "cus_secret_1", stripeSubscriptionId: "sub_secret_1" })
      .where(eq(schema.organizations.id, org.id));
    await h.db
      .update(schema.users)
      .set({ usageMode: "organization", activeOrganizationId: org.id })
      .where(eq(schema.users.id, guest.id));

    const profile = await h.caller(guest.id).user.getProfile();
    const payload = JSON.stringify(profile);

    expect(profile?.organization?.id).toBe(org.id);
    expect(payload).not.toContain(org.accessCode);
    expect(payload).not.toContain("cus_secret_1");
    expect(payload).not.toContain("sub_secret_1");
  });
});

describeIntegration("organization.rotateAccessCode", () => {
  it("retires the old code: it no longer joins, the new one does", async () => {
    const owner = await makeUser(h.db);
    const outsider = await makeUser(h.db);
    const org = await makeOrganization(h.db, owner.id);
    await addMember(h.db, org.id, owner.id, "admin");

    const { accessCode } = await h
      .caller(owner.id)
      .organization.rotateAccessCode({ organizationId: org.id });
    expect(accessCode).not.toBe(org.accessCode);
    expect(accessCode).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);

    await expectCode(
      h.caller(outsider.id).organization.join({ code: org.accessCode }),
      "NOT_FOUND",
    );
    await expect(
      h.caller(outsider.id).organization.join({ code: accessCode }),
    ).resolves.toMatchObject({ success: true });
  });

  it("refuses a member who may not invite", async () => {
    const owner = await makeUser(h.db);
    const mentor = await makeUser(h.db);
    const org = await makeOrganization(h.db, owner.id);
    await addMember(h.db, org.id, owner.id, "admin");
    await addMember(h.db, org.id, mentor.id, "mentor");

    await expectCode(
      h.caller(mentor.id).organization.rotateAccessCode({ organizationId: org.id }),
      "FORBIDDEN",
    );
    const [row] = await h.db
      .select({ accessCode: schema.organizations.accessCode })
      .from(schema.organizations)
      .where(eq(schema.organizations.id, org.id));
    expect(row?.accessCode).toBe(org.accessCode);
  });
});
