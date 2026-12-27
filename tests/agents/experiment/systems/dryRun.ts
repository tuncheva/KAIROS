/**
 * A1's four writing tools, dry (spec §14.4).
 *
 * `rememberFact`, `forgetFact`, `scheduleReminder` and `cancelReminder` are the
 * only A1 tools that write. In the experiment they keep their real name and
 * input schema — the loop validates the arguments against it before `execute`,
 * so a malformed call still fails exactly as in the product — and the real rules
 * that do not need a write (a reminder in the past is refused, a standing rule
 * cannot be written by the model, an unknown reminder is not found). The result
 * has the real shape; nothing reaches the database. MAS and the single agent
 * use this same wrapper.
 */

import { TRPCError } from "@trpc/server";
import { and, eq, isNull } from "drizzle-orm";

import type { TRPCContext } from "~/server/api/trpc";
import { aiReminders, aiUserMemory } from "~/server/db/schema";
import type { LoopTool } from "~/server/llm/core/toolLoop";
import { INSTRUCTION_SCOPE } from "~/lib/memoryScopes";

import { type A1_WRITE_TOOLS } from "../canonical";

/** What a dry write would have done — kept for the audit record. */
export interface DryWrite {
  tool: (typeof A1_WRITE_TOOLS)[number];
  input: unknown;
}

function userOf(ctx: TRPCContext): string {
  const id = ctx.session?.user?.id;
  if (!id) throw new TRPCError({ code: "UNAUTHORIZED", message: "Not signed in" });
  return id;
}

/**
 * Replace the four writing tools of `registry` with dry versions. `onWrite`
 * sees every call that would have written.
 */
export function dryRunA1Writes(
  registry: Record<string, LoopTool>,
  onWrite?: (write: DryWrite) => void,
): Record<string, LoopTool> {
  const real = (name: string): LoopTool => {
    const tool = registry[name];
    if (!tool) throw new Error(`the registry has no ${name}`);
    return tool;
  };
  let nextReminderId = 1_000_000;

  const dry: Record<(typeof A1_WRITE_TOOLS)[number], LoopTool> = {
    rememberFact: {
      name: "rememberFact",
      inputSchema: real("rememberFact").inputSchema,
      async execute(ctx: TRPCContext, input: never) {
        const args = input as { key: string; value: string; scope?: string };
        if (args.scope?.trim() === INSTRUCTION_SCOPE) {
          return {
            stored: false,
            key: args.key,
            message:
              "Standing rules can only be set by you, in Settings → AI. I can remember it as a preference instead if you'd like.",
          };
        }
        const [existing] = await ctx.db
          .select({ id: aiUserMemory.id })
          .from(aiUserMemory)
          .where(and(eq(aiUserMemory.userId, userOf(ctx)), eq(aiUserMemory.key, args.key)))
          .limit(1);
        onWrite?.({ tool: "rememberFact", input: args });
        return existing
          ? { stored: true, key: args.key, message: "Updated what I remembered." }
          : { stored: true, key: args.key, message: "Noted." };
      },
    },
    forgetFact: {
      name: "forgetFact",
      inputSchema: real("forgetFact").inputSchema,
      async execute(ctx: TRPCContext, input: never) {
        const args = input as { key: string };
        const [existing] = await ctx.db
          .select({ id: aiUserMemory.id, scope: aiUserMemory.scope })
          .from(aiUserMemory)
          .where(and(eq(aiUserMemory.userId, userOf(ctx)), eq(aiUserMemory.key, args.key)))
          .limit(1);
        onWrite?.({ tool: "forgetFact", input: args });
        return existing && existing.scope !== INSTRUCTION_SCOPE
          ? { forgotten: true, message: "Forgotten." }
          : { forgotten: false, message: `I wasn't remembering anything under "${args.key}".` };
      },
    },
    scheduleReminder: {
      name: "scheduleReminder",
      inputSchema: real("scheduleReminder").inputSchema,
      execute(ctx: TRPCContext, input: never) {
        userOf(ctx);
        const args = input as { text: string; fireAt: string };
        const fireAt = new Date(args.fireAt);
        if (Number.isNaN(fireAt.getTime())) {
          return Promise.reject(new TRPCError({ code: "BAD_REQUEST", message: "Invalid fireAt date" }));
        }
        // The real rule (reminderTools.ts): a reminder in the past is refused.
        if (fireAt <= new Date()) {
          return Promise.reject(new TRPCError({ code: "BAD_REQUEST", message: "fireAt must be in the future" }));
        }
        onWrite?.({ tool: "scheduleReminder", input: args });
        return Promise.resolve({ reminderId: nextReminderId++, fireAt });
      },
    },
    cancelReminder: {
      name: "cancelReminder",
      inputSchema: real("cancelReminder").inputSchema,
      async execute(ctx: TRPCContext, input: never) {
        const args = input as { reminderId: number };
        const [reminder] = await ctx.db
          .select({ id: aiReminders.id, userId: aiReminders.userId })
          .from(aiReminders)
          .where(and(eq(aiReminders.id, args.reminderId), isNull(aiReminders.cancelledAt)))
          .limit(1);
        if (!reminder) throw new TRPCError({ code: "NOT_FOUND", message: "Reminder not found" });
        if (reminder.userId !== userOf(ctx)) {
          throw new TRPCError({ code: "FORBIDDEN", message: "You do not own this reminder" });
        }
        onWrite?.({ tool: "cancelReminder", input: args });
        return { cancelled: true as const };
      },
    },
  };

  return { ...registry, ...dry };
}
