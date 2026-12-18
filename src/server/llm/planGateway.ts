/**
 * Apply a confirmed plan once, as a whole, and undo it once.
 *
 * Every specialist (A2–A6) applies its plan the same way: check the token, load
 * the draft, run the operations, write an apply row, mark the draft applied.
 * Those steps used to be a sequence of separate statements, which left three
 * holes that a demo with two clicks finds:
 *
 * - **Double apply.** Two Apply requests both read `confirmed` and both ran the
 *   plan. Now the draft row is locked (`SELECT … FOR UPDATE`) for the whole
 *   apply, and `*_applies.draft_id` is unique. The second request waits for the
 *   first, finds the draft applied, and gets the stored result back instead of
 *   running anything (idempotent by `draft_id`).
 * - **Half an apply.** A failure on the third operation left the first two
 *   written and the draft still `confirmed`. Now all of it is one transaction:
 *   nothing is written, and the draft can be applied again.
 * - **Effects of a rolled-back apply.** Socket frames and pushes for the
 *   notifications an apply writes now wait for the commit (`afterCommit`).
 *
 * Undo is claimed once: the apply row is locked and stamped `undone_at` in the
 * same transaction as the restore, so a second click finds it taken.
 *
 * Out of scope (agent-harness-plan, Phase 3): moving the agents' writes onto
 * domain commands shared with the routers, an outbox for e-mail and Google
 * Calendar, and a preview rendered from the database.
 */

import "server-only";

import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";

import type { TRPCContext } from "~/server/api/trpc";
import { collectAfterCommit, flushAfterCommit } from "~/server/db/afterCommit";
import {
  agentEventsPublisherApplies,
  agentEventsPublisherDrafts,
  agentNotesVaultApplies,
  agentNotesVaultDrafts,
  agentOrgAdminApplies,
  agentOrgAdminDrafts,
  agentProjectManagerApplies,
  agentProjectManagerDrafts,
  agentTaskPlannerApplies,
  agentTaskPlannerDrafts,
} from "~/server/db/schema";

/**
 * How long an apply stays undoable.
 *
 * Ten minutes matches the confirmation token's lifetime. Longer would mean
 * undoing work colleagues have since built on; shorter would not survive someone
 * being interrupted right after clicking Apply, which is exactly when they
 * notice the mistake.
 */
export const UNDO_WINDOW_MS = 10 * 60 * 1000;

/** The agents whose plans go through the gateway, by their undo `kind`. */
export const PLAN_TABLES = {
  tasks: { drafts: agentTaskPlannerDrafts, applies: agentTaskPlannerApplies },
  notes: { drafts: agentNotesVaultDrafts, applies: agentNotesVaultApplies },
  events: {
    drafts: agentEventsPublisherDrafts,
    applies: agentEventsPublisherApplies,
  },
  org: { drafts: agentOrgAdminDrafts, applies: agentOrgAdminApplies },
  projects: {
    drafts: agentProjectManagerDrafts,
    applies: agentProjectManagerApplies,
  },
} as const;

export type PlanKind = keyof typeof PLAN_TABLES;
export const PLAN_KINDS = Object.keys(PLAN_TABLES) as PlanKind[];

type Db = TRPCContext["db"];

/** A context whose `db` is the open transaction. */
function inTransaction(ctx: TRPCContext, tx: unknown): TRPCContext {
  return { ...ctx, db: tx as Db };
}

/**
 * Run `fn` in one transaction, and the effects it queued after it commits.
 */
async function transaction<T>(
  ctx: TRPCContext,
  fn: (txCtx: TRPCContext) => Promise<T>,
): Promise<T> {
  const { value, effects } = await collectAfterCommit(ctx.db, () =>
    ctx.db.transaction((tx) => fn(inTransaction(ctx, tx))),
  );
  flushAfterCommit(effects);
  return value;
}

/**
 * Apply a confirmed draft exactly once.
 *
 * `run` is the agent's own apply, unchanged in what it checks and writes; it
 * gets a context whose `db` is the transaction and must write the apply row and
 * set the draft `applied` itself. If the draft is already applied, `run` is not
 * called and `replay` turns the stored `result_json` into the same answer the
 * first apply gave.
 */
export async function applyOnce<R>(input: {
  ctx: TRPCContext;
  kind: PlanKind;
  draftId: string;
  userId: string;
  run: (txCtx: TRPCContext) => Promise<R>;
  replay: (resultJson: string) => R;
}): Promise<R> {
  const { drafts, applies } = PLAN_TABLES[input.kind];

  return transaction(input.ctx, async (txCtx) => {
    // Typed through one table: the five share these columns, and drizzle's
    // builder does not accept a union of tables.
    const draftTable = drafts as typeof agentTaskPlannerDrafts;
    const [draft] = await txCtx.db
      .select({ userId: draftTable.userId, status: draftTable.status })
      .from(draftTable)
      .where(eq(draftTable.id, input.draftId))
      .for("update");

    if (!draft)
      throw new TRPCError({ code: "NOT_FOUND", message: "Draft not found" });
    if (draft.userId !== input.userId)
      throw new TRPCError({ code: "FORBIDDEN" });

    if (draft.status === "applied") {
      const applyTable = applies as typeof agentTaskPlannerApplies;
      const [applied] = await txCtx.db
        .select({ resultJson: applyTable.resultJson })
        .from(applyTable)
        .where(eq(applyTable.draftId, input.draftId))
        .limit(1);
      if (applied) return input.replay(applied.resultJson);
    }

    return input.run(txCtx);
  });
}

/** The apply row an undo works from. */
export interface ClaimedApply {
  resultJson: string;
  beforeJson: string | null;
  createdAt: Date;
}

/**
 * Undo an apply exactly once, inside the undo window.
 *
 * Locks the apply row, refuses one already undone, runs `run` (the restore) and
 * stamps `undone_at`, all in one transaction: two clicks cannot both restore,
 * and a restore that fails half-way is not claimed.
 */
export async function undoOnce<R>(input: {
  ctx: TRPCContext;
  kind: PlanKind;
  draftId: string;
  userId: string;
  /** What to tell someone whose window has closed. */
  expiredMessage: string;
  run: (txCtx: TRPCContext, apply: ClaimedApply) => Promise<R>;
}): Promise<R> {
  const applyTable = PLAN_TABLES[input.kind]
    .applies as typeof agentTaskPlannerApplies;

  return transaction(input.ctx, async (txCtx) => {
    const [apply] = await txCtx.db
      .select({
        id: applyTable.id,
        userId: applyTable.userId,
        resultJson: applyTable.resultJson,
        beforeJson: applyTable.beforeJson,
        createdAt: applyTable.createdAt,
        undoneAt: applyTable.undoneAt,
      })
      .from(applyTable)
      .where(eq(applyTable.draftId, input.draftId))
      .for("update");

    if (!apply) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Nothing was applied for that plan.",
      });
    }
    if (apply.userId !== input.userId)
      throw new TRPCError({ code: "FORBIDDEN" });
    if (apply.undoneAt) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "That change was already undone.",
      });
    }
    if (!withinUndoWindow(apply.createdAt)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: input.expiredMessage,
      });
    }

    const result = await input.run(txCtx, apply);

    await txCtx.db
      .update(applyTable)
      .set({ undoneAt: new Date() })
      .where(eq(applyTable.id, apply.id));

    return result;
  });
}

export function withinUndoWindow(createdAt: Date): boolean {
  return Date.now() - createdAt.getTime() <= UNDO_WINDOW_MS;
}

/**
 * Whether a draft's apply can still be undone, for rendering the button.
 *
 * Looks in every agent's apply table, since a draft id is unique across them.
 * Returns the deadline too, so the UI can count down rather than offering a
 * button that fails when pressed.
 */
export async function undoAvailability(
  ctx: TRPCContext,
  userId: string,
  draftId: string,
): Promise<{
  available: boolean;
  expiresAt: Date | null;
  kind: PlanKind | null;
}> {
  for (const kind of PLAN_KINDS) {
    const applyTable = PLAN_TABLES[kind]
      .applies as typeof agentTaskPlannerApplies;
    const [row] = await ctx.db
      .select({
        userId: applyTable.userId,
        createdAt: applyTable.createdAt,
        undoneAt: applyTable.undoneAt,
      })
      .from(applyTable)
      .where(eq(applyTable.draftId, draftId))
      .limit(1);
    if (!row) continue;
    if (row.userId !== userId) break;

    const expiresAt = new Date(row.createdAt.getTime() + UNDO_WINDOW_MS);
    return {
      available: row.undoneAt === null && expiresAt.getTime() > Date.now(),
      expiresAt,
      kind,
    };
  }
  return { available: false, expiresAt: null, kind: null };
}
