import type { TRPCContext } from "~/server/api/trpc";
import { stickyNotes } from "~/server/db/schema";
import { desc, eq, sql } from "drizzle-orm";
import { resolveUserLocale, type SupportedLocale } from "~/server/llm/locale";
import { resolveAgentConfig } from "~/server/llm/agents/config";
import type { AgentNameOverrides } from "~/lib/agentNames";
import type { ResolvedAgentSettings } from "~/lib/agentSettings";
import { loadUserMemory, type MemoryFact } from "~/server/llm/memory";

export type NotesVaultContextPack = {
  userId: string;
  notes: Array<{
    id: number;
    /**
     * Null for a locked note as well as an untitled one: a title like "Bank
     * card" or "Medical" says what the locked body holds, and the prompt goes to
     * an outside model provider.
     */
    title?: string | null;
    createdAt: string;
    shareStatus: string;
    isLocked: boolean;
    /**
     * The note's text — present only for a note without a password. A locked
     * note's body is ciphertext, and it is never read here at all.
     */
    unlockedContent?: string;
  }>;
  /**
   * The user's saved interface language — the fallback reply language when the
   * message itself gives nothing to detect from.
   */
  locale: SupportedLocale;
  /** Global facts plus any the user set for the Notes Vault specifically. */
  memory: MemoryFact[];
  /**
   * Notes this request points at — the one open on the page, a note id the
   * concierge resolved. Their text is the first to be shown to the model, so
   * "add a line to this note" works on a long notes list.
   */
  focusNoteIds?: number[];
  /** What this workspace calls its agents; empty means the defaults. */
  agentNames?: AgentNameOverrides;
  /** Agent settings in force for this user; absent means the defaults. */
  agentSettings?: ResolvedAgentSettings;
};

function positiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

/**
 * The note ids a handoff points at: the page's note (`currentPage`, set by the
 * handoff for every sub-agent) and whatever note id the concierge resolved.
 */
export function focusNoteIdsFrom(handoffContext?: Record<string, unknown>): number[] {
  if (!handoffContext || typeof handoffContext !== "object") return [];
  const ids: number[] = [];
  const page = handoffContext.currentPage as Record<string, unknown> | undefined;
  if (page && typeof page === "object" && page.kind === "note") {
    const id = positiveInt(page.id);
    if (id) ids.push(id);
  }
  const single = positiveInt(handoffContext.noteId);
  if (single) ids.push(single);
  if (Array.isArray(handoffContext.noteIds)) {
    for (const raw of handoffContext.noteIds) {
      const id = positiveInt(raw);
      if (id) ids.push(id);
    }
  }
  return [...new Set(ids)];
}

export async function buildA3Context(input: {
  ctx: TRPCContext;
  handoffContext?: Record<string, unknown>;
}): Promise<NotesVaultContextPack> {
  const userId = input.ctx.session?.user?.id;
  if (!userId) {
    // should be protectedProcedure, but keep this builder safe
    throw new Error("UNAUTHORIZED");
  }

  // Title and body come back only for notes without a password: a locked
  // note's ciphertext never leaves the database on this path, and neither do
  // its title and hash. Unlocking used to be something the *client* could
  // claim — any non-empty `handoffContext.unlockedNotes[].content` made a
  // locked note editable here, with no password checked anywhere. That input
  // is ignored now; a locked note is read and edited in Notes, behind its
  // password.
  const notes = await input.ctx.db
    .select({
      id: stickyNotes.id,
      title: sql<string | null>`case when ${stickyNotes.passwordHash} is null then ${stickyNotes.title} end`,
      createdAt: stickyNotes.createdAt,
      shareStatus: stickyNotes.shareStatus,
      isLocked: sql<boolean>`${stickyNotes.passwordHash} is not null`,
      content: sql<string | null>`case when ${stickyNotes.passwordHash} is null then ${stickyNotes.content} end`,
    })
    .from(stickyNotes)
    .where(eq(stickyNotes.createdById, userId))
    .orderBy(desc(stickyNotes.createdAt));

  const [memory, locale, agentConfig] = await Promise.all([
    loadUserMemory(input.ctx, userId, "notes_vault"),
    resolveUserLocale(input.ctx, userId),
    resolveAgentConfig(input.ctx, userId),
  ]);

  return {
    userId,
    locale,
    memory,
    agentNames: agentConfig.names,
    agentSettings: agentConfig.settings,
    focusNoteIds: focusNoteIdsFrom(input.handoffContext),
    notes: notes.map((n) => ({
      id: n.id,
      title: n.title,
      createdAt: n.createdAt.toISOString(),
      shareStatus: n.shareStatus,
      isLocked: Boolean(n.isLocked),
      ...(!n.isLocked ? { unlockedContent: n.content ?? "" } : {}),
    })),
  };
}
