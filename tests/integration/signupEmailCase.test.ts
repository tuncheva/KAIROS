import fs from "node:fs";
import path from "node:path";
import { beforeAll, afterAll, expect, it, vi } from "vitest";
import { TRPCError } from "@trpc/server";
import { eq, sql } from "drizzle-orm";

import * as schema from "~/server/db/schema";
import type * as EmailModule from "~/server/email/email";

import { createHarness, describeIntegration, makeUser, type Harness } from "./harness";

/**
 * An address typed with a capital letter.
 *
 * Signup stored it as typed, while the confirmation link and sign-in both work
 * on the lower-cased address — so the account could be neither confirmed nor
 * signed into. The confirmation link is captured from the mail it would send.
 */

const mail = vi.hoisted(() => ({ verifyTokens: new Map<string, string>() }));

vi.mock("~/server/email/email", async (importOriginal) => {
  const actual = await importOriginal<typeof EmailModule>();
  return {
    ...actual,
    sendEmailVerification: vi.fn((params: { email: string; verifyToken: string }) => {
      mail.verifyTokens.set(params.email, params.verifyToken);
      return Promise.resolve(null);
    }),
    sendWelcomeEmail: vi.fn(() => Promise.resolve(null)),
  };
});

let h: Harness;

beforeAll(async () => {
  h = await createHarness("emailcase");
}, 120_000);

afterAll(async () => {
  await h?.cleanup();
});

async function userByEmail(email: string) {
  const [row] = await h.db
    .select({ id: schema.users.id, email: schema.users.email, verified: schema.users.emailVerified })
    .from(schema.users)
    .where(eq(schema.users.email, email));
  return row;
}

describeIntegration("signup with a capital letter in the address", () => {
  it("stores the address lower-cased, so the confirmation link works", async () => {
    const res = await h.caller(null).auth.signup({
      email: "Owner.Case@Example.TEST",
      password: "correct horse battery",
    });
    expect(res.success).toBe(true);

    const row = await userByEmail("owner.case@example.test");
    expect(row?.id).toBe(res.userId);

    const token = mail.verifyTokens.get("owner.case@example.test");
    expect(token).toBeDefined();
    await expect(
      h.caller(null).auth.verifyEmail({ token: token! }),
    ).resolves.toMatchObject({ success: true, email: "owner.case@example.test" });

    expect((await userByEmail("owner.case@example.test"))?.verified).not.toBeNull();
  });

  it("treats the same address in another case as taken", async () => {
    await h.caller(null).auth.signup({
      email: "taken@example.test",
      password: "correct horse battery",
    });

    const err: unknown = await h
      .caller(null)
      .auth.signup({ email: "Taken@Example.Test", password: "correct horse battery" })
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(TRPCError);
    expect((err as TRPCError).code).toBe("CONFLICT");
  });
});

describeIntegration("migration 0056: existing mixed-case addresses", () => {
  it("lower-cases a unique address and leaves a clashing pair alone", async () => {
    const lone = await makeUser(h.db, { email: "Lone.Mixed@Example.Test" });
    const upper = await makeUser(h.db, { email: "Pair@Example.Test" });
    const lower = await makeUser(h.db, { email: "pair@example.test" });

    const migration = fs.readFileSync(
      path.resolve(process.cwd(), "src/server/db/migrations/0056_lowercase_user_emails.sql"),
      "utf8",
    );
    await h.db.execute(sql.raw(migration));

    const emails = new Map(
      (
        await h.db
          .select({ id: schema.users.id, email: schema.users.email })
          .from(schema.users)
      ).map((r) => [r.id, r.email]),
    );
    expect(emails.get(lone.id)).toBe("lone.mixed@example.test");
    expect(emails.get(upper.id)).toBe("Pair@Example.Test");
    expect(emails.get(lower.id)).toBe("pair@example.test");
  });
});
