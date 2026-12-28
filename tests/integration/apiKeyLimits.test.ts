import { beforeAll, afterAll, it, expect } from "vitest";

import { createHarness, describeIntegration, makeUser, type Harness } from "./harness";
import { createCallerFactory, type TRPCContext } from "~/server/api/trpc";
import { appRouter } from "~/server/api/root";
import { mintApiKey, verifyApiKey } from "~/server/api/apiKeys";

/**
 * A request made with an API key is not a full sign-in.
 *
 * It reaches the owner's work, but not their account (settings, deleting all
 * data, key management, billing), and only while the plan includes API access.
 * The per-key rate limit is covered in tests/server/apiKeyGuard.test.ts.
 */
describeIntegration("API key limits", () => {
  let h: Harness;
  const createCaller = createCallerFactory(appRouter);

  /** A caller exactly as `createTRPCContext` builds one for a valid key. */
  async function keyCaller(plaintext: string) {
    const keyed = await verifyApiKey(plaintext);
    expect(keyed).not.toBeNull();
    return createCaller({
      db: h.db,
      apiKeyId: keyed!.keyId,
      session: {
        user: { id: keyed!.userId, name: null, email: null, image: null },
        expires: new Date(Date.now() + 60_000).toISOString(),
      },
      headers: new Headers(),
    } as unknown as TRPCContext);
  }

  beforeAll(async () => {
    h = await createHarness("apikeylimits");
  }, 180_000);

  afterAll(async () => {
    await h?.cleanup();
  });

  it("works for a Pro owner, but not on account-level procedures", async () => {
    const owner = await makeUser(h.db, { plan: "pro" });
    const key = await mintApiKey({ userId: owner.id, label: "ci" });
    const caller = await keyCaller(key.plaintext);

    await expect(caller.project.getMyProjects()).resolves.toBeDefined();
    await expect(caller.settings.deleteAllData()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller.integration.createKey({ label: "another" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(caller.integration.keys()).rejects.toMatchObject({ code: "FORBIDDEN" });

    // The account is still there.
    const row = await h.db.query.users.findFirst({ where: (u, { eq }) => eq(u.id, owner.id) });
    expect(row).toBeDefined();
  });

  it("stops working once the plan no longer includes API access", async () => {
    const owner = await makeUser(h.db, { plan: "free" });
    const key = await mintApiKey({ userId: owner.id, label: "old" });
    const caller = await keyCaller(key.plaintext);
    await expect(caller.project.getMyProjects()).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});
