import { beforeAll, afterAll, it, expect, vi } from "vitest";

// The summarizer's model call is stubbed: it records what it was asked to fold.
const { chatCompletion } = vi.hoisted(() => ({ chatCompletion: vi.fn() }));
vi.mock("~/server/llm/core/modelClient", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  chatCompletion,
}));

import { createHarness, describeIntegration, makeUser, type Harness } from "./harness";
import type { TRPCContext } from "~/server/api/trpc";
import { appendMessage, maybeSummarize, openConversation } from "~/server/llm/conversations";

/**
 * Every message of a long conversation reaches the model: either verbatim in
 * the replay window or folded into the running summary. Folding used to skip
 * the message at the previous watermark on each pass — every user turn after
 * the first fold.
 */
describeIntegration("conversation summary", () => {
  let h: Harness;
  let userId: string;

  const ctx = () =>
    ({
      db: h.db,
      session: { user: { id: userId }, expires: "2099-01-01T00:00:00.000Z" },
      headers: new Headers(),
    }) as unknown as TRPCContext;

  beforeAll(async () => {
    h = await createHarness("convsummary");
    userId = (await makeUser(h.db)).id;
  }, 180_000);

  afterAll(async () => {
    await h?.cleanup();
  });

  it("folds or replays every message of a 30-turn conversation", async () => {
    const folded: string[] = [];
    chatCompletion.mockImplementation(async (req: { messages: Array<{ content: string }> }) => {
      folded.push(req.messages[1]!.content);
      return { content: `summary ${folded.length}` };
    });

    const { conversationId } = await openConversation(ctx(), { userId });
    const sent: string[] = [];
    for (let turn = 1; turn <= 30; turn++) {
      for (const role of ["user", "assistant"] as const) {
        const content = `${role}-message-${turn}-end`;
        sent.push(content);
        await appendMessage(ctx(), { conversationId, role, content });
      }
      await maybeSummarize(ctx(), conversationId);
    }

    const replay = await openConversation(ctx(), { conversationId, userId });
    const seen = folded.join("\n") + "\n" + replay.messages.map((m) => m.content).join("\n");
    const lost = sent.filter((m) => !seen.includes(m));
    expect(lost).toEqual([]);
    expect(replay.summary).toBe(`summary ${folded.length}`);
  });
});
