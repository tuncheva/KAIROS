import { describe, it, expect, vi } from "vitest";

// No Redis: the limiter's in-memory window, which is what these assert against.
vi.mock("~/env", () => ({ env: { AI_RATE_LIMIT: 50 } }));

const {
  checkRateLimit,
  checkSystemRateLimit,
  recordExtraAiCall,
  settleTurnCalls,
  withSettledAiCalls,
  withSystemAiBudget,
} = await import("~/server/security/rateLimit");
const { withUsageMeter, recordModelCall } = await import("~/server/llm/core/usageMeter");

let seq = 0;
const freshUser = () => `budget-user-${String(seq++)}`;

const call = (model = "m") => ({
  model,
  promptTokens: 1,
  completionTokens: 1,
  cachedPromptTokens: 0,
  purpose: "test",
});

/**
 * ADR-0010: every model call counts against the plan's daily ceiling. Only the
 * door, the tool loop's later iterations and JSON repairs did; a turn in Auto
 * with sub-agents, a title and a summary cost several uncounted calls.
 */
describe("AI budget accounting", () => {
  it("charges the calls of a turn that nobody charged on the way", async () => {
    const userId = freshUser();
    // A1 answered in one call and handed off to two sub-agents.
    const { usage } = await withUsageMeter(async () => {
      recordModelCall(call());
      recordModelCall(call());
      recordModelCall(call());
    });

    const charged = await settleTurnCalls(userId, usage, 1);

    expect(charged).toBe(2);
    expect((await checkRateLimit(userId, 50)).remaining).toBe(48);
  });

  it("does not charge twice what the tool loop already charged", async () => {
    const userId = freshUser();
    const { usage } = await withUsageMeter(async () => {
      recordModelCall(call()); // iteration 1: paid at the door
      recordModelCall(call()); // iteration 2: the loop charges it
      await recordExtraAiCall(userId);
    });

    expect(usage.paidExtraCalls).toBe(1);
    expect(await settleTurnCalls(userId, usage, 1)).toBe(0);
    expect((await checkRateLimit(userId, 50)).remaining).toBe(49);
  });

  it("settles a tRPC request's uncounted calls, also when it fails", async () => {
    // A draft procedure whose sub-agent made three calls paid only the door.
    const userId = freshUser();
    await withSettledAiCalls(userId, async () => {
      recordModelCall(call());
      recordModelCall(call());
      recordModelCall(call());
    });
    expect((await checkRateLimit(userId, 50)).remaining).toBe(48);

    const failing = freshUser();
    await expect(
      withSettledAiCalls(failing, async () => {
        recordModelCall(call());
        recordModelCall(call());
        throw new Error("plan did not parse");
      }),
    ).rejects.toThrow("plan did not parse");
    expect((await checkRateLimit(failing, 50)).remaining).toBe(49);
  });

  it("charges nothing for a turn that made no call", async () => {
    const userId = freshUser();
    const { usage } = await withUsageMeter(async () => undefined);

    expect(await settleTurnCalls(userId, usage, 1)).toBe(0);
    expect((await checkRateLimit(userId, 50)).remaining).toBe(50);
  });

  /**
   * A personal schedule runs the same tool loop as the chat, and its extra
   * iterations were charged to the interactive window — the one the system
   * window exists to keep scheduled work out of.
   */
  it("charges extra calls of a scheduled run to the system window", async () => {
    const userId = freshUser();

    await withSystemAiBudget(() => recordExtraAiCall(userId));

    expect((await checkRateLimit(userId, 50)).remaining).toBe(50);
    expect((await checkSystemRateLimit(userId)).remaining).toBe(
      (await checkSystemRateLimit(freshUser())).remaining - 1,
    );
  });
});
