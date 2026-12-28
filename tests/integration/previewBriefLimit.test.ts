import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { TRPCError } from "@trpc/server";

const { runBriefNow, consumeRateLimit } = vi.hoisted(() => ({
  runBriefNow: vi.fn(async () => 1),
  consumeRateLimit: vi.fn(async () => undefined),
}));
vi.mock("~/server/llm/scheduled/runner", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runBriefNow,
}));
vi.mock("~/server/security/rateLimit", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  consumeRateLimit,
}));

import { createHarness, describeIntegration, makeUser, type Harness } from "./harness";

/** Previewing the brief draws on the user's own AI quota, and stops at it. */
describeIntegration("previewBrief rate limit", () => {
  let h: Harness;
  let userId: string;

  beforeAll(async () => {
    h = await createHarness("previewbrief");
    userId = (await makeUser(h.db)).id;
  }, 180_000);

  afterAll(async () => {
    await h?.cleanup();
  });

  it("counts a preview against the quota and sends nothing once it is spent", async () => {
    await h.caller(userId).agent.previewBrief();
    expect(consumeRateLimit).toHaveBeenCalledTimes(1);
    expect(runBriefNow).toHaveBeenCalledTimes(1);

    consumeRateLimit.mockRejectedValueOnce(new TRPCError({ code: "TOO_MANY_REQUESTS" }));
    await expect(h.caller(userId).agent.previewBrief()).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    expect(runBriefNow).toHaveBeenCalledTimes(1);
  });
});
