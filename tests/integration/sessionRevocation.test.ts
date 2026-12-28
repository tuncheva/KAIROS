import { beforeAll, afterAll, it, expect } from "vitest";
import { eq } from "drizzle-orm";

import { createHarness, describeIntegration, makeUser, type Harness } from "./harness";
import { authConfig, SESSION_MAX_AGE_SECONDS } from "~/server/auth/config";
import { users } from "~/server/db/schema";
import { issueVerificationCode } from "~/server/email/verificationCodes";

/**
 * A session token issued before a password reset stops working after it.
 *
 * Sessions are JWTs, so this rests on the `jwt` callback comparing the token's
 * session version with the account's: a reset raises the version, and a token
 * for an account that was deleted has nothing to compare with.
 */
describeIntegration("session revocation", () => {
  let h: Harness;

  type Jwt = (params: unknown) => Promise<Record<string, unknown> | null>;
  const jwt: Jwt = (params) => (authConfig.callbacks as unknown as { jwt: Jwt }).jwt(params);

  const issue = (id: string, email: string) =>
    jwt({ token: {}, user: { id, email, name: id }, trigger: "signIn" });

  beforeAll(async () => {
    h = await createHarness("sessionrevoke");
  }, 180_000);

  afterAll(async () => {
    await h?.cleanup();
  });

  it("keeps a token valid until the password is reset, then refuses it", async () => {
    const u = await makeUser(h.db);
    const token = await issue(u.id, u.email);
    expect(token).not.toBeNull();
    await expect(jwt({ token })).resolves.toMatchObject({ id: u.id });

    const code = await issueVerificationCode(h.db, "password_reset", u.email);
    await h.caller(null).auth.resetPassword({ email: u.email, code, newPassword: "a-new-passphrase" });

    await expect(jwt({ token })).resolves.toBeNull();

    // Signing in again issues a token under the new version.
    const fresh = await issue(u.id, u.email);
    await expect(jwt({ token: fresh })).resolves.toMatchObject({ id: u.id });
  });

  it("accepts a token from before versions existed while the account is unchanged", async () => {
    const u = await makeUser(h.db);
    await expect(jwt({ token: { id: u.id, email: u.email } })).resolves.toMatchObject({ id: u.id });
  });

  it("refuses a token for an account that was deleted", async () => {
    const u = await makeUser(h.db);
    const token = await issue(u.id, u.email);
    await h.caller(u.id).settings.deleteAllData();
    const gone = !(await h.db.query.users.findFirst({ where: eq(users.id, u.id) }));
    expect(gone).toBe(true);
    await expect(jwt({ token })).resolves.toBeNull();
  });

  it("lasts two weeks, not thirty days", () => {
    expect(SESSION_MAX_AGE_SECONDS).toBe(14 * 24 * 60 * 60);
    expect(authConfig.session.maxAge).toBe(SESSION_MAX_AGE_SECONDS);
  });
});
