import { describe, it, expect, vi } from "vitest";

// See tests/server/authRateLimit.test.ts: no Redis, so the in-process window.
vi.mock("~/env", () => ({ env: { REDIS_NATIVE_URL: undefined } }));

import {
  API_KEY_REQUESTS_PER_MINUTE,
  apiKeyMayCall,
  enforceApiKeyLimits,
} from "~/server/api/apiKeyGuard";

describe("API key guard", () => {
  it("keeps account-level procedures behind a real sign-in", () => {
    expect(apiKeyMayCall("settings.deleteAllData")).toBe(false);
    expect(apiKeyMayCall("auth.resetPassword")).toBe(false);
    expect(apiKeyMayCall("billing.createCheckout")).toBe(false);
    expect(apiKeyMayCall("integration.createKey")).toBe(false);
    expect(apiKeyMayCall("integration.revokeKey")).toBe(false);
    expect(apiKeyMayCall("integration.keys")).toBe(false);

    expect(apiKeyMayCall("task.getByProject")).toBe(true);
    expect(apiKeyMayCall("integration.webhooks")).toBe(true);
  });

  it("refuses a key whose owner's plan has no API access", async () => {
    await expect(
      enforceApiKeyLimits({ path: "task.getByProject", apiKeyId: 1, hasApiAccess: async () => false }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("limits each key on its own", async () => {
    const now = Date.now();
    const call = (apiKeyId: number, at = now) =>
      enforceApiKeyLimits({ path: "task.getByProject", apiKeyId, hasApiAccess: async () => true, now: at });

    for (let i = 0; i < API_KEY_REQUESTS_PER_MINUTE; i++) await call(2);
    await expect(call(2)).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    // Another key of the same owner has its own budget.
    await expect(call(3)).resolves.toBeUndefined();
    // A minute later the window has moved on.
    await expect(call(2, now + 61_000)).resolves.toBeUndefined();
  });
});
