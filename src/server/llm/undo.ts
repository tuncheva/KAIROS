/**
 * G-5 — undo an applied plan.
 *
 * The confidence to press **Apply** comes from knowing you can take it back. That
 * is the whole argument for this module: the draft/confirm/apply lifecycle makes
 * a plan *reviewable*, but reviewing thirty proposed tasks properly is real work,
 * and most people will skim. Undo is what makes skimming safe.
 *
 * What it can and cannot reverse, stated plainly because the UI must not promise
 * more than this:
 *
 * - **Creates are reversible.** The apply row records exactly which ids were
 *   inserted, and deleting those ids restores the previous state exactly.
 * - **Edits are now reversible too.** The before-image the apply stores
 *   (`beforeJson`, see `beforeImage.ts`) holds the affected rows as they were, so
 *   an update or a status change can be written back. This is what the comment
 *   here used to describe as impossible; the schema change it called for is done.
 * - **Deletes are still not reversible.** A deleted row's *contents* are in the
 *   before-image, but its id is gone and re-inserting under a new one would
 *   silently break every reference to it — task comments, activity log,
 *   findings. Reported rather than faked.
 * - **A truncated image restores nothing.** Past the snapshot cap the image holds
 *   a count instead of rows. Restoring the stored half and reporting success
 *   would be the worst available outcome, so it refuses and says why.
 * - **Nothing changed since is reverted.** The apply records each row's version
 *   as it left it (a task's `updatedAt`, a note's text hash), and undo writes a
 *   row only while it still holds that version. A row somebody edited after the
 *   plan keeps the edit, and the user is told which ones were left alone.
 * - **Comments and dependencies the plan added are taken back**; ones that
 *   already existed are not the plan's to remove.
 * - **Once.** The apply row is claimed (`undoneAt`) before anything is written,
 *   so a second undo — a double click, another tab — is refused rather than
 *   restoring the same snapshot again.
 */

import "server-only";

import { TRPCError } from "@trpc/server";
import { appError } from "~/server/api/appError";
import { and, eq, inArray, isNull, notInArray } from "drizzle-orm";

import type { PermissionFlag } from "~/lib/permissions";
import type { TRPCContext } from "~/server/api/trpc";
import { assertProjectAccess, assertProjectPermission } from "~/server/api/authz";
import {
  agentTaskPlannerApplies,
  agentNotesVaultApplies,
  stickyNotes,
  taskComments,
  taskDependencies,
  tasks,
} from "~/server/db/schema";
import { createLogger } from "~/server/logger";

import { parseBeforeImage } from "./beforeImage";
import { noteContentHashIs } from "./orchestrator/noteVersion";

const log = createLogger("llm.undo");

/**
 * How long an apply stays undoable.
 *
 * Ten minutes matches the confirmation token's lifetime. Longer would mean
 * undoing work colleagues have since built on; shorter would not survive someone
 * being interrupted right after clicking Apply, which is exactly when they
 * notice the mistake.
 */
export const UNDO_WINDOW_MS = 10 * 60 * 1000;

export interface UndoResult {
  undone: {
    tasksDeleted: number;
    notesDeleted: number;
    /** Rows written back to their previous contents. */
    tasksRestored: number;
    notesRestored: number;
    /** Comments and dependencies the plan had added, taken back. */
    commentsDeleted: number;
    dependenciesRemoved: number;
  };
  /** Operations that cannot be reversed, as English sentences (logs, callers). */
  notReversed: string[];
  /**
   * The same, as data the client words in the user's language: the English
   * sentences above were rendered verbatim in a Bulgarian interface.
   */
  notReversedItems: NotReversedItem[];
}

export interface NotReversedItem {
  reason: "changedSince" | "truncated" | "noHistory" | "locked" | "deleted";
  noun: "tasks" | "notes";
  count: number;
}

interface TaskApplyResults {
  createdTaskIds?: number[];
  updatedTaskIds?: number[];
  statusChangedTaskIds?: number[];
  deletedTaskIds?: number[];
  createdCommentIds?: number[];
  createdDependencies?: Array<{ blockedTaskId: number; blockingTaskId: number }>;
  /** Each created or changed task's `updatedAt` as the apply left it. */
  versions?: Record<string, string>;
}

interface NoteApplyResults {
  createdNoteIds?: number[];
  updatedNoteIds?: number[];
  deletedNoteIds?: number[];
  /** The hash of the text each create or update wrote. */
  versions?: Record<string, string>;
}

const ALREADY_UNDONE = "This change has already been undone.";

/**
 * Claim an apply for this undo, in one statement: two undos racing for the
 * same apply cannot both find `undoneAt` empty. Returns a release for when the
 * undo fails before it is done, so a failure does not use the undo up.
 */
async function claimApply(
  ctx: TRPCContext,
  table: typeof agentTaskPlannerApplies | typeof agentNotesVaultApplies,
  id: number,
): Promise<() => Promise<void>> {
  const claimed = await ctx.db
    .update(table)
    .set({ undoneAt: new Date() })
    .where(and(eq(table.id, id), isNull(table.undoneAt)))
    .returning({ id: table.id });
  if (claimed.length === 0) {
    throw appError("CONFLICT", "UNDO_ALREADY_DONE", ALREADY_UNDONE);
  }
  return async () => {
    await ctx.db.update(table).set({ undoneAt: null }).where(eq(table.id, id));
  };
}

function withinWindow(createdAt: Date): boolean {
  return Date.now() - createdAt.getTime() <= UNDO_WINDOW_MS;
}

/**
 * What could not be put back, in the user's terms.
 *
 * `unrestoredEdits` counts edits with no recorded history — an apply from
 * before the column existed, or a plan too large to snapshot. Edits left alone
 * for a reason (`locked`, `changedSince`) are counted there instead.
 * Distinguished from deletes because the two have different remedies: an
 * unrestorable edit can be fixed by hand, where a deleted row is gone.
 */
function describeIrreversible(input: {
  unrestoredEdits: number;
  deleted: number;
  truncated: boolean;
  noun: "tasks" | "notes";
  /** Notes left alone because they were locked after the change. */
  locked?: number;
  /** Rows left alone because they were changed after the plan. */
  changedSince?: number;
}): NotReversedItem[] {
  const out: NotReversedItem[] = [];
  const { noun } = input;
  const locked = input.locked ?? 0;
  const changedSince = input.changedSince ?? 0;

  if (changedSince > 0) out.push({ reason: "changedSince", noun, count: changedSince });

  if (input.truncated) {
    out.push({ reason: "truncated", noun, count: 0 });
  } else if (input.unrestoredEdits > 0) {
    out.push({ reason: "noHistory", noun, count: input.unrestoredEdits });
  }

  if (locked > 0) out.push({ reason: "locked", noun, count: locked });

  if (input.deleted > 0) out.push({ reason: "deleted", noun, count: input.deleted });

  return out;
}

/** The English sentence for one item, for logs and server-side callers. */
function notReversedSentence(item: NotReversedItem): string {
  const n = String(item.count);
  switch (item.reason) {
    case "changedSince":
      return `${n} ${item.noun} were changed after the plan was applied, so I left them as they are.`;
    case "truncated":
      return `This plan changed too many ${item.noun} to record their previous contents, so the edits can't be rolled back.`;
    case "noHistory":
      return `${n} ${item.noun} were edited before change history was kept, so I can't restore them.`;
    case "locked":
      return `${n} ${item.noun} were locked with a password after the change, so I left them as they are. Unlock them in Notes to edit them.`;
    case "deleted":
      return `${n} ${item.noun} were deleted. I have their contents but not their identity, so re-creating them would break anything that referred to them.`;
  }
}

/** Both forms of what could not be put back: the items and their sentences. */
function irreversible(input: Parameters<typeof describeIrreversible>[0]): {
  notReversed: string[];
  notReversedItems: NotReversedItem[];
} {
  const items = describeIrreversible(input);
  return { notReversed: items.map(notReversedSentence), notReversedItems: items };
}

/**
 * Re-authorize every project an undo would write to, before it writes anything.
 *
 * Undoing a change needs the capability the change itself needed: removing
 * tasks the plan created reverses a create (`canAssignTasks`, as `task.create`
 * and the apply require), writing an edit back is an edit (`canEditProjects`,
 * as `task.update`), and so is taking back a comment or a dependency (what the
 * apply asked for them). The coarse "write" access is not enough on its own —
 * every organization member has it, including a mentor or guest, and so does
 * someone demoted since the apply. All or nothing: one project the caller may
 * no longer change refuses the whole undo, rather than leaving the plan half
 * reverted.
 */
async function authorizeTaskUndo(
  ctx: TRPCContext,
  needs: ReadonlyMap<number, ReadonlySet<PermissionFlag>>,
): Promise<void> {
  try {
    for (const [projectId, flags] of needs) {
      await assertProjectAccess(ctx, projectId, "write");
      for (const flag of flags) await assertProjectPermission(ctx, projectId, flag);
    }
  } catch (err) {
    if (err instanceof TRPCError && err.code === "FORBIDDEN") {
      throw appError("FORBIDDEN", "UNDO_FORBIDDEN", "You can no longer change tasks in a project this plan touched, so nothing was undone.");
    }
    throw err;
  }
}

/**
 * Undo a task-planner apply.
 *
 * Every row is scoped by project as well as by id, and every project it lives
 * in is re-authorized — a cross-project plan included, project by project: an
 * apply row is a record of what happened, not a licence to touch those rows
 * again later.
 */
export async function undoTaskApply(
  ctx: TRPCContext,
  userId: string,
  draftId: string,
): Promise<UndoResult> {
  const [applyRow] = await ctx.db
    .select({
      id: agentTaskPlannerApplies.id,
      userId: agentTaskPlannerApplies.userId,
      projectId: agentTaskPlannerApplies.projectId,
      resultJson: agentTaskPlannerApplies.resultJson,
      beforeJson: agentTaskPlannerApplies.beforeJson,
      undoneAt: agentTaskPlannerApplies.undoneAt,
      createdAt: agentTaskPlannerApplies.createdAt,
    })
    .from(agentTaskPlannerApplies)
    .where(eq(agentTaskPlannerApplies.draftId, draftId))
    .limit(1);

  if (!applyRow) {
    throw appError("NOT_FOUND", "UNDO_NOTHING_APPLIED", "Nothing was applied for that plan.");
  }
  if (applyRow.userId !== userId) {
    throw new TRPCError({ code: "FORBIDDEN" });
  }
  if (applyRow.undoneAt) {
    throw appError("CONFLICT", "UNDO_ALREADY_DONE", ALREADY_UNDONE);
  }
  if (!withinWindow(applyRow.createdAt)) {
    throw appError("BAD_REQUEST", "UNDO_WINDOW_PASSED", "That change is older than the undo window. Edit or delete the tasks directly instead.");
  }

  const results = JSON.parse(applyRow.resultJson) as TaskApplyResults;
  const createdIds = new Set(results.createdTaskIds ?? []);
  const versions = results.versions ?? {};
  const versionOf = (id: number) => {
    const v = versions[String(id)];
    return v ? new Date(v) : null;
  };

  // Put edited rows back.
  //
  // Deleted rows are deliberately excluded even though the image holds them: the
  // row is gone and re-inserting it would take a new id, silently orphaning every
  // comment, activity-log entry and finding that pointed at the old one.
  const editedIds = new Set([
    ...(results.updatedTaskIds ?? []),
    ...(results.statusChangedTaskIds ?? []),
  ]);
  const deletedIds = new Set(results.deletedTaskIds ?? []);
  for (const id of deletedIds) editedIds.delete(id);

  const projectScoped =
    applyRow.projectId !== null ? eq(tasks.projectId, applyRow.projectId) : undefined;

  // The comments and dependencies the plan added, as they are now.
  const commentRows = results.createdCommentIds?.length
    ? await ctx.db
        .select({ id: taskComments.id, taskId: taskComments.taskId })
        .from(taskComments)
        .where(
          and(
            inArray(taskComments.id, results.createdCommentIds),
            eq(taskComments.createdById, userId),
          ),
        )
    : [];
  const dependencies = results.createdDependencies ?? [];

  // Where the rows live now. A cross-project apply (`projectId === null`)
  // records no project of its own, so its projects are read off the rows —
  // that is what used to be skipped: such an undo was never re-authorized.
  const touchedIds = [
    ...new Set([
      ...createdIds,
      ...editedIds,
      ...commentRows.map((c) => c.taskId),
      ...dependencies.map((d) => d.blockedTaskId),
    ]),
  ];
  const rows = touchedIds.length
    ? await ctx.db
        .select({ id: tasks.id, projectId: tasks.projectId })
        .from(tasks)
        .where(and(inArray(tasks.id, touchedIds), projectScoped))
    : [];
  const projectOf = new Map(rows.map((r) => [r.id, r.projectId]));

  const needs = new Map<number, Set<PermissionFlag>>();
  const need = (taskId: number, flag: PermissionFlag) => {
    const projectId = projectOf.get(taskId);
    if (projectId === undefined) return;
    const flags = needs.get(projectId) ?? new Set<PermissionFlag>();
    flags.add(flag);
    needs.set(projectId, flags);
  };
  for (const id of createdIds) need(id, "canAssignTasks");
  for (const id of editedIds) need(id, "canEditProjects");
  for (const c of commentRows) need(c.taskId, "canEditProjects");
  for (const d of dependencies) need(d.blockedTaskId, "canEditProjects");
  await authorizeTaskUndo(ctx, needs);

  const authorizedProjects = [...needs.keys()];
  const inAuthorizedProject = authorizedProjects.length
    ? inArray(tasks.projectId, authorizedProjects)
    : undefined;

  const release = await claimApply(ctx, agentTaskPlannerApplies, applyRow.id);
  try {
    // Comments and dependencies first: a created task they hang off can then
    // be judged on what others did to it, not on what this plan did.
    let commentsDeleted = 0;
    const ownComments = commentRows.filter((c) => projectOf.has(c.taskId)).map((c) => c.id);
    if (ownComments.length) {
      const removed = await ctx.db
        .delete(taskComments)
        .where(and(inArray(taskComments.id, ownComments), eq(taskComments.createdById, userId)))
        .returning({ id: taskComments.id });
      commentsDeleted = removed.length;
    }

    let dependenciesRemoved = 0;
    for (const dep of dependencies) {
      if (!projectOf.has(dep.blockedTaskId)) continue;
      const removed = await ctx.db
        .delete(taskDependencies)
        .where(
          and(
            eq(taskDependencies.blockedTaskId, dep.blockedTaskId),
            eq(taskDependencies.blockingTaskId, dep.blockingTaskId),
            eq(taskDependencies.createdById, userId),
          ),
        )
        .returning({ id: taskDependencies.id });
      dependenciesRemoved += removed.length;
    }

    let changedSince = 0;

    // A created task goes only while it is as the plan left it: edited since,
    // or commented on by somebody, it is somebody's work now.
    const candidates = [...createdIds].filter((id) => projectOf.has(id));
    const discussed = new Set(
      candidates.length
        ? (
            await ctx.db
              .select({ taskId: taskComments.taskId })
              .from(taskComments)
              .where(
                and(
                  inArray(taskComments.taskId, candidates),
                  ownComments.length ? notInArray(taskComments.id, ownComments) : undefined,
                ),
              )
          ).map((r) => r.taskId)
        : [],
    );

    let tasksDeleted = 0;
    for (const id of candidates) {
      const version = versionOf(id);
      if (!version || discussed.has(id)) {
        changedSince += 1;
        continue;
      }
      const removed = await ctx.db
        .delete(tasks)
        .where(
          and(
            eq(tasks.id, id),
            inAuthorizedProject,
            // Only what this user created. The apply records a task it found by
            // its request id as "created" too; somebody else's task is not this
            // undo's to remove.
            eq(tasks.createdById, userId),
            eq(tasks.updatedAt, version),
          ),
        )
        .returning({ id: tasks.id });
      if (removed.length) tasksDeleted += 1;
      else changedSince += 1;
    }

    const before = parseBeforeImage(applyRow.beforeJson);
    let tasksRestored = 0;
    let withoutHistory = 0;
    const restorable = [...editedIds].filter((id) => projectOf.has(id));
    const snapshots = new Map((before?.tasks ?? []).map((t) => [t.id, t]));

    if (before && !before.truncated) {
      for (const id of restorable) {
        const snapshot = snapshots.get(id);
        if (!snapshot) {
          withoutHistory += 1;
          continue;
        }
        const version = versionOf(id);
        if (!version) {
          changedSince += 1;
          continue;
        }

        const restored = await ctx.db
          .update(tasks)
          .set({
            title: snapshot.title ? String(snapshot.title) : undefined,
            description: snapshot.description as string | null,
            status: snapshot.status as never,
            priority: snapshot.priority as never,
            assignedToId: (snapshot.assignedToId as string | null) ?? null,
            dueDate: snapshot.dueDate ? new Date(String(snapshot.dueDate)) : null,
            orderIndex:
              typeof snapshot.orderIndex === "number"
                ? snapshot.orderIndex
                : undefined,
            completedAt: snapshot.completedAt
              ? new Date(String(snapshot.completedAt))
              : null,
            completedById: (snapshot.completedById as string | null) ?? null,
            completionNote: (snapshot.completionNote as string | null) ?? null,
            lastEditedById: userId,
            lastEditedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(tasks.id, id),
              // Re-scoped, like the delete above. The apply row is a record of what
              // happened, not a licence to write to those ids later.
              inAuthorizedProject,
              // Still exactly as the plan left it. Otherwise somebody has worked
              // on it since, and their edit wins.
              eq(tasks.updatedAt, version),
            ),
          )
          .returning({ id: tasks.id });

        if (restored.length) tasksRestored += 1;
        else changedSince += 1;
      }
    } else if (!before) {
      withoutHistory = restorable.length;
    }

    log.info("undid a task apply", {
      draftId,
      tasksDeleted,
      tasksRestored,
      commentsDeleted,
      dependenciesRemoved,
      changedSince,
    });

    return {
      undone: {
        tasksDeleted,
        notesDeleted: 0,
        tasksRestored,
        notesRestored: 0,
        commentsDeleted,
        dependenciesRemoved,
      },
      ...irreversible({
        unrestoredEdits: before?.truncated ? restorable.length : withoutHistory,
        deleted: deletedIds.size,
        truncated: Boolean(before?.truncated),
        noun: "tasks",
        changedSince,
      }),
    };
  } catch (err) {
    await release();
    throw err;
  }
}

/** Undo a notes-vault apply. Own notes only, which is all A3 can create. */
export async function undoNoteApply(
  ctx: TRPCContext,
  userId: string,
  draftId: string,
): Promise<UndoResult> {
  const [applyRow] = await ctx.db
    .select({
      id: agentNotesVaultApplies.id,
      userId: agentNotesVaultApplies.userId,
      resultJson: agentNotesVaultApplies.resultJson,
      beforeJson: agentNotesVaultApplies.beforeJson,
      undoneAt: agentNotesVaultApplies.undoneAt,
      createdAt: agentNotesVaultApplies.createdAt,
    })
    .from(agentNotesVaultApplies)
    .where(eq(agentNotesVaultApplies.draftId, draftId))
    .limit(1);

  if (!applyRow) {
    throw appError("NOT_FOUND", "UNDO_NOTHING_APPLIED", "Nothing was applied for that plan.");
  }
  if (applyRow.userId !== userId) throw new TRPCError({ code: "FORBIDDEN" });
  if (applyRow.undoneAt) {
    throw appError("CONFLICT", "UNDO_ALREADY_DONE", ALREADY_UNDONE);
  }
  if (!withinWindow(applyRow.createdAt)) {
    throw appError("BAD_REQUEST", "UNDO_WINDOW_PASSED", "That change is older than the undo window. Delete the notes directly instead.");
  }

  const results = JSON.parse(applyRow.resultJson) as NoteApplyResults;
  const created = results.createdNoteIds ?? [];
  const versions = results.versions ?? {};

  // Notes follow the same rule as tasks: edits are restorable from the image,
  // deletes are not, because the id is what other rows point at.
  const editedNoteIds = new Set(results.updatedNoteIds ?? []);
  const deletedNoteIds = new Set(results.deletedNoteIds ?? []);
  for (const id of deletedNoteIds) editedNoteIds.delete(id);

  const release = await claimApply(ctx, agentNotesVaultApplies, applyRow.id);
  try {
    let notesDeleted = 0;
    let notesLocked = 0;
    let lockedEdits = 0;
    let changedSince = 0;

    // Did a note the plan wrote get locked since? Then it was left alone on
    // purpose, and the user hears that rather than "changed".
    const isLockedNow = async (id: number) => {
      const [row] = await ctx.db
        .select({ passwordHash: stickyNotes.passwordHash })
        .from(stickyNotes)
        .where(and(eq(stickyNotes.id, id), eq(stickyNotes.createdById, userId)))
        .limit(1);
      return Boolean(row?.passwordHash);
    };

    for (const id of created) {
      const version = versions[String(id)];
      const removed = version
        ? await ctx.db
            .delete(stickyNotes)
            .where(
              and(
                eq(stickyNotes.id, id),
                // Ownership in the same statement — no read-then-delete window.
                eq(stickyNotes.createdById, userId),
                // Still the text the plan wrote, and never a note locked since:
                // either way it holds something the plan did not put there.
                isNull(stickyNotes.passwordHash),
                noteContentHashIs(version),
              ),
            )
            .returning({ id: stickyNotes.id })
        : [];
      if (removed.length) notesDeleted += 1;
      else if (await isLockedNow(id)) notesLocked += 1;
      else changedSince += 1;
    }

    const before = parseBeforeImage(applyRow.beforeJson);
    let notesRestored = 0;

    if (before && !before.truncated) {
      for (const snapshot of before.notes ?? []) {
        if (!editedNoteIds.has(snapshot.id)) continue;
        const version = versions[String(snapshot.id)];

        // Only the text: that is all the plan changed, and a title set since
        // is the user's.
        const restored = version
          ? await ctx.db
              .update(stickyNotes)
              .set({
                content: snapshot.content ?? "",
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(stickyNotes.id, snapshot.id),
                  eq(stickyNotes.createdById, userId),
                  // The snapshot is plaintext. A note locked since the apply holds
                  // ciphertext now, and writing the snapshot over it would strip the
                  // encryption and leave a row every read path fails to decrypt.
                  isNull(stickyNotes.passwordHash),
                  // Still the text the plan wrote; an edit made since wins.
                  noteContentHashIs(version),
                ),
              )
              .returning({ id: stickyNotes.id })
          : [];

        if (restored.length) notesRestored += 1;
        else if (await isLockedNow(snapshot.id)) lockedEdits += 1;
        else if (version) changedSince += 1;
      }
    }

    return {
      undone: {
        tasksDeleted: 0,
        notesDeleted,
        tasksRestored: 0,
        notesRestored,
        commentsDeleted: 0,
        dependenciesRemoved: 0,
      },
      ...irreversible({
        // Neither restored nor left alone for a reason: there was no history.
        unrestoredEdits: Math.max(0, editedNoteIds.size - notesRestored - lockedEdits - changedSince),
        deleted: deletedNoteIds.size,
        truncated: Boolean(before?.truncated),
        noun: "notes",
        locked: notesLocked + lockedEdits,
        changedSince,
      }),
    };
  } catch (err) {
    await release();
    throw err;
  }
}

/**
 * Whether an apply is still undoable, for rendering the button.
 *
 * Returns the deadline too, so the UI can count down rather than offering a
 * button that fails when pressed.
 */
export async function undoAvailability(
  ctx: TRPCContext,
  userId: string,
  draftId: string,
): Promise<{ available: boolean; expiresAt: Date | null }> {
  const [taskApply] = await ctx.db
    .select({
      userId: agentTaskPlannerApplies.userId,
      createdAt: agentTaskPlannerApplies.createdAt,
      undoneAt: agentTaskPlannerApplies.undoneAt,
    })
    .from(agentTaskPlannerApplies)
    .where(eq(agentTaskPlannerApplies.draftId, draftId))
    .limit(1);

  const [noteApply] = taskApply
    ? [undefined]
    : await ctx.db
        .select({
          userId: agentNotesVaultApplies.userId,
          createdAt: agentNotesVaultApplies.createdAt,
          undoneAt: agentNotesVaultApplies.undoneAt,
        })
        .from(agentNotesVaultApplies)
        .where(eq(agentNotesVaultApplies.draftId, draftId))
        .limit(1);

  const row = taskApply ?? noteApply;
  if (row?.userId !== userId) return { available: false, expiresAt: null };
  // Undone already: the button would only meet "already undone".
  if (row.undoneAt) return { available: false, expiresAt: null };

  const expiresAt = new Date(row.createdAt.getTime() + UNDO_WINDOW_MS);
  return { available: expiresAt.getTime() > Date.now(), expiresAt };
}
