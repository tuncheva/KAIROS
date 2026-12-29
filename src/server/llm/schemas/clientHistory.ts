/**
 * Conversation history a tRPC caller sends with an A1 turn.
 *
 * The chat route reads the history from the database by conversation id; the
 * tRPC `agent.draft` and `agent.projectChatbot` take it from the client, and
 * took any length: sixteen entries of unbounded text could inflate one request
 * far past what a message may be, with the cost and the risk of truncation
 * that come with it.
 *
 * Bounded per entry like a message (20,000 characters) and in total (40,000).
 * The `assistant` role stays: these callers own their own thread, so a forged
 * "earlier reply" can only mislead the caller's own turn, never someone else's.
 */

import { z } from "zod";

export const MAX_HISTORY_ENTRIES = 16;
export const MAX_HISTORY_ENTRY_CHARS = 20_000;
export const MAX_HISTORY_TOTAL_CHARS = 40_000;

export const ClientHistorySchema = z
  .array(
    z.object({
      role: z.enum(["user", "assistant"]),
      content: z.string().max(MAX_HISTORY_ENTRY_CHARS),
    }),
  )
  .max(MAX_HISTORY_ENTRIES)
  .refine(
    (entries) =>
      entries.reduce((sum, e) => sum + e.content.length, 0) <= MAX_HISTORY_TOTAL_CHARS,
    { message: `History may hold at most ${String(MAX_HISTORY_TOTAL_CHARS)} characters.` },
  );
