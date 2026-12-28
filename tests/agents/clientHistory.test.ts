import { describe, expect, it } from "vitest";

import {
  ClientHistorySchema,
  MAX_HISTORY_ENTRY_CHARS,
} from "~/server/llm/schemas/clientHistory";

/** The history a tRPC caller sends is bounded like the messages it holds. */
describe("client-sent conversation history", () => {
  it("accepts an ordinary thread", () => {
    expect(
      ClientHistorySchema.safeParse([
        { role: "user", content: "Break Alpha down" },
        { role: "assistant", content: "{\"intent\":{\"type\":\"answer\"}}" },
      ]).success,
    ).toBe(true);
  });

  it("refuses an entry longer than a message may be", () => {
    expect(
      ClientHistorySchema.safeParse([
        { role: "assistant", content: "x".repeat(MAX_HISTORY_ENTRY_CHARS + 1) },
      ]).success,
    ).toBe(false);
  });

  it("refuses a history that is too long in total", () => {
    const entry = { role: "user" as const, content: "x".repeat(15_000) };
    expect(ClientHistorySchema.safeParse([entry, entry, entry]).success).toBe(false);
  });

  it("refuses more than sixteen entries", () => {
    const entry = { role: "user" as const, content: "hi" };
    expect(ClientHistorySchema.safeParse(Array.from({ length: 17 }, () => entry)).success).toBe(
      false,
    );
  });
});
