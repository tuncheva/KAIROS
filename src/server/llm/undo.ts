/**
 * Undo an applied plan, for every agent that writes (A2–A6).
 *
 * The confidence to press **Apply** comes from knowing you can take it back. That
 * is the whole argument for this module: the draft/confirm/apply lifecycle makes
 * a plan *reviewable*, but reviewing a long plan properly is real work, and most
 * people will skim. Undo is what makes skimming safe. It is free on every plan
 * (ADR-0021).
 *
 * What it can and cannot reverse, stated plainly because the UI must not promise
 * more than this:
 *
 * - **Creates are reversible.** The apply row records which ids were inserted;
 *   undo deletes those. An event someone else has already answered or commented
 *   on, and a project that has tasks in it now, are kept and reported.
 * - **Edits are reversible.** The before-image (`beforeImage.ts`) holds the rows
 *   as they were, and is written back.
 * - **A row changed by someone after the apply is left alone** and reported.
 *   The after-image holds each row as the apply left it; a row that no longer
 *   matches has a colleague's change on top, and writing the before-image over
 *   it would silently destroy that (APPLY-7).
 * - **Membership changes** (ADR-0018): a role or permission change is reversed
 *   from the image, an invite still pending is cancelled. A removal is not
 *   reversible: the person has been told, and adding them back does not take
 *   that back.
 * - **Deletes are not reversible.** A deleted row's contents may be in the
 *   before-image, but its id is gone and re-inserting under a new one would
 *   silently break every reference to it — comments, activity log, findings.
 * - **A truncated image restores nothing.** Past the snapshot cap the image holds
 *   a count instead of rows. Restoring the stored half and reporting success
 *   would be the worst available outcome, so it refuses and says why.
 *
 * Every undo runs through `undoOnce` (`planGateway.ts`): one transaction, the
 * apply row locked and stamped `undone_at`, so it happens once. Every row is
 * re-authorized: an apply row is a record of what happened, not a licence to
 * touch those rows again later.
 */

import "server-only";

import { and, eq, inArray, ne, sql } from "drizzle-orm";

import {
  flagsForRole,
  PERMISSION_FLAG_KEYS,
  type PermissionFlag,
} from "~/lib/permissions";
import type { OrgRole } from "~/lib/permissions";
import { assertProjectAccess } from "~/server/api/authz";
import type { TRPCContext } from "~/server/api/trpc";
import {
  agentTaskPlannerApplies,
  eventComments,
  eventRsvps,
  events as eventsTable,
  organizationInvites,
  organizationMembers,
  projects,
  stickyNotes,
  tasks,
} from "~/server/db/schema";
import { createLogger } from "~/server/logger";
import { eventSubscribers } from "~/server/notifications/audience";
import { notifyEventChanged } from "~/server/notifications/eventNotices";
import {
  noticeInviteCancelled,
  noticePermissionsChanged,
  noticeRoleChanged,
} from "~/server/notifications/orgNotices";
import { notifyProjectLifecycle } from "~/server/notifications/workNotices";
import type { EventsPublisherApplyOutput } from "~/server/llm/schemas/a4EventsPublisherSchemas";
import type { OrgAdminApplyOutput } from "~/server/llm/schemas/a5OrgAdminSchemas";
import type { ProjectManagerApplyOutput } from "~/server/llm/schemas/a6ProjectManagerSchemas";

import {
  changedSince,
  parseBeforeImage,
  type BeforeImage,
  type RowSnapshot,
} from "./beforeImage";
import { eventUndoColumns } from "./orchestrator/a4EventsPublisher";
import { memberUndoColumns } from "./orchestrator/a5OrgAdmin";
import { undoOnce, type PlanKind } from "./planGateway";

export { UNDO_WINDOW_MS, undoAvailability } from "./planGateway";

const log = createLogger("llm.undo");

export interface UndoResult {
  undone: {
    /** Rows this plan created that undo deleted, and invites it cancelled. */
    removed: number;
    /** Rows written back to their previous contents. */
    restored: number;
  };
  /** What was left as it is, and why, phrased for the user. */
  notReversed: string[];
}

interface TaskApplyResults {
  createdTaskIds?: number[];
  updatedTaskIds?: number[];
  statusChangedTaskIds?: number[];
  deletedTaskIds?: number[];
}

interface NoteApplyResults {
  createdNoteIds?: number[];
  updatedNoteIds?: number[];
  deletedNoteIds?: number[];
}

type ImageKind = "tasks" | "notes" | "projects" | "events" | "members";

/**
 * Whether a row has been changed since the apply left it.
 *
 * False when the apply kept no after-image (it predates them, or was too large):
 * undo then behaves as it did before they existed, rather than refusing
 * everything it cannot verify.
 */
function changedAfterApply(
  image: BeforeImage | null,
  kind: ImageKind,
  current: { id: number } & Record<string, unknown>,
): boolean {
  const after = image?.after?.[kind]?.find((row) => row.id === current.id);
  return after ? changedSince(after, current).length > 0 : false;
}

/**
 * What could not be put back, in the user's terms.
 *
 * `unrestoredEdits` is non-zero only when the before-image was missing or
 * truncated — an apply from before the column existed, or a plan too large to
 * snapshot. Distinguished from deletes because the two have different remedies:
 * an unrestorable edit can be fixed by hand, where a deleted row is gone.
 */
function describeIrreversible(input: {
  unrestoredEdits: number;
  deleted: number;
  changed: number;
  truncated: boolean;
  noun: string;
}): string[] {
  const out: string[] = [];

  if (input.truncated) {
    out.push(
      `This plan changed too many ${input.noun} to record their previous contents, so the edits can't be rolled back.`,
    );
  } else if (input.unrestoredEdits > 0) {
    out.push(
      `${String(input.unrestoredEdits)} ${input.noun} were edited before change history was kept, so I can't restore them.`,
    );
  }

  if (input.changed > 0) {
    out.push(
      `${String(input.changed)} ${input.noun} were changed by someone after this plan, so I left them as they are.`,
    );
  }

  if (input.deleted > 0) {
    out.push(
      `${String(input.deleted)} ${input.noun} were deleted. I have their contents but not their identity, so re-creating them would break anything that referred to them.`,
    );
  }

  return out;
}

/** A stored ISO date (or a missing one) back as a column value. */
function dateOrNull(
  value: string | number | boolean | null | undefined,
): Date | null {
  return typeof value === "string" || typeof value === "number"
    ? new Date(value)
    : null;
}

// ---------------------------------------------------------------------------
// A2 — tasks
// ---------------------------------------------------------------------------

const taskUndoColumns = {
  id: tasks.id,
  title: tasks.title,
  description: tasks.description,
  status: tasks.status,
  priority: tasks.priority,
  assignedToId: tasks.assignedToId,
  dueDate: tasks.dueDate,
  orderIndex: tasks.orderIndex,
  completedAt: tasks.completedAt,
  completedById: tasks.completedById,
  completionNote: tasks.completionNote,
};

/**
 * Undo a task-planner apply.
 *
 * Deletes and restores are scoped by project as well as by id, and the project
 * is re-authorized.
 */
export async function undoTaskApply(
  ctx: TRPCContext,
  userId: string,
  draftId: string,
): Promise<UndoResult> {
  return undoOnce({
    ctx,
    kind: "tasks",
    draftId,
    userId,
    expiredMessage:
      "That change is older than the undo window. Edit or delete the tasks directly instead.",
    run: async (tx, apply) => {
      const [row] = await tx.db
        .select({ projectId: agentTaskPlannerApplies.projectId })
        .from(agentTaskPlannerApplies)
        .where(eq(agentTaskPlannerApplies.draftId, draftId))
        .limit(1);
      const projectId = row?.projectId ?? null;

      // Cross-project applies (projectId === null) were authorized per-project at apply time.
      if (projectId !== null) await assertProjectAccess(tx, projectId, "write");
      const inProject =
        projectId !== null ? eq(tasks.projectId, projectId) : undefined;

      const results = JSON.parse(apply.resultJson) as TaskApplyResults;
      const image = parseBeforeImage(apply.beforeJson);
      let changed = 0;

      // Created tasks: deleted, unless someone has changed one since.
      let removed = 0;
      const created = results.createdTaskIds ?? [];
      if (created.length) {
        const current = await tx.db
          .select(taskUndoColumns)
          .from(tasks)
          .where(and(inArray(tasks.id, created), inProject))
          .for("update");
        const untouched = current.filter(
          (r) => !changedAfterApply(image, "tasks", r),
        );
        changed += current.length - untouched.length;
        if (untouched.length) {
          const gone = await tx.db
            .delete(tasks)
            .where(
              and(
                inArray(
                  tasks.id,
                  untouched.map((r) => r.id),
                ),
                inProject,
              ),
            )
            .returning({ id: tasks.id });
          removed = gone.length;
        }
      }

      // Edited tasks: put back. Deleted rows are excluded even though the image
      // holds them: re-inserting would take a new id and orphan every comment,
      // activity-log entry and finding that pointed at the old one.
      const editedIds = new Set([
        ...(results.updatedTaskIds ?? []),
        ...(results.statusChangedTaskIds ?? []),
      ]);
      const deletedIds = new Set(results.deletedTaskIds ?? []);
      for (const id of deletedIds) editedIds.delete(id);

      let restored = 0;
      let leftForColleague = 0;
      if (image && !image.truncated) {
        for (const snapshot of image.tasks ?? []) {
          if (!editedIds.has(snapshot.id)) continue;

          const [current] = await tx.db
            .select(taskUndoColumns)
            .from(tasks)
            .where(and(eq(tasks.id, snapshot.id), inProject))
            .for("update");
          // Gone or changed since: either way, someone else's doing.
          if (!current || changedAfterApply(image, "tasks", current)) {
            leftForColleague += 1;
            continue;
          }

          const updated = await tx.db
            .update(tasks)
            .set({
              title: snapshot.title ? String(snapshot.title) : undefined,
              description: snapshot.description as string | null,
              status: snapshot.status as never,
              priority: snapshot.priority as never,
              assignedToId: (snapshot.assignedToId as string | null) ?? null,
              dueDate: dateOrNull(snapshot.dueDate),
              orderIndex:
                typeof snapshot.orderIndex === "number"
                  ? snapshot.orderIndex
                  : undefined,
              completedAt: dateOrNull(snapshot.completedAt),
              completedById: (snapshot.completedById as string | null) ?? null,
              completionNote:
                (snapshot.completionNote as string | null) ?? null,
              lastEditedById: userId,
              lastEditedAt: new Date(),
              updatedAt: new Date(),
            })
            .where(and(eq(tasks.id, snapshot.id), inProject))
            .returning({ id: tasks.id });
          restored += updated.length;
        }
      }

      log.info("undid a task apply", {
        draftId,
        removed,
        restored,
        changed,
        leftForColleague,
      });

      return {
        undone: { removed, restored },
        notReversed: describeIrreversible({
          // Only edits that were neither restored nor left for a colleague's change.
          unrestoredEdits: editedIds.size - restored - leftForColleague,
          deleted: deletedIds.size,
          changed: changed + leftForColleague,
          truncated: Boolean(image?.truncated),
          noun: "tasks",
        }),
      };
    },
  });
}

// ---------------------------------------------------------------------------
// A3 — notes
// ---------------------------------------------------------------------------

/** Undo a notes-vault apply. Own notes only, which is all A3 can create. */
export async function undoNoteApply(
  ctx: TRPCContext,
  userId: string,
  draftId: string,
): Promise<UndoResult> {
  return undoOnce({
    ctx,
    kind: "notes",
    draftId,
    userId,
    expiredMessage:
      "That change is older than the undo window. Delete the notes directly instead.",
    run: async (tx, apply) => {
      const results = JSON.parse(apply.resultJson) as NoteApplyResults;
      const image = parseBeforeImage(apply.beforeJson);
      const own = eq(stickyNotes.createdById, userId);
      const noteColumns = {
        id: stickyNotes.id,
        title: stickyNotes.title,
        content: stickyNotes.content,
      };
      let changed = 0;

      let removed = 0;
      const created = results.createdNoteIds ?? [];
      if (created.length) {
        const current = await tx.db
          .select(noteColumns)
          .from(stickyNotes)
          .where(and(inArray(stickyNotes.id, created), own))
          .for("update");
        const untouched = current.filter(
          (r) => !changedAfterApply(image, "notes", r),
        );
        changed += current.length - untouched.length;
        if (untouched.length) {
          const gone = await tx.db
            .delete(stickyNotes)
            // Ownership in the same statement — no read-then-delete window.
            .where(
              and(
                inArray(
                  stickyNotes.id,
                  untouched.map((r) => r.id),
                ),
                own,
              ),
            )
            .returning({ id: stickyNotes.id });
          removed = gone.length;
        }
      }

      // Notes follow the same rule as tasks: edits are restorable from the image,
      // deletes are not, because the id is what other rows point at.
      const editedIds = new Set(results.updatedNoteIds ?? []);
      const deletedIds = new Set(results.deletedNoteIds ?? []);
      for (const id of deletedIds) editedIds.delete(id);

      let restored = 0;
      let leftForColleague = 0;
      if (image && !image.truncated) {
        for (const snapshot of image.notes ?? []) {
          if (!editedIds.has(snapshot.id)) continue;

          const [current] = await tx.db
            .select(noteColumns)
            .from(stickyNotes)
            .where(and(eq(stickyNotes.id, snapshot.id), own))
            .for("update");
          // Gone or changed since: either way, someone else's doing.
          if (!current || changedAfterApply(image, "notes", current)) {
            leftForColleague += 1;
            continue;
          }

          const updated = await tx.db
            .update(stickyNotes)
            .set({
              title: snapshot.title,
              content: snapshot.content ?? "",
              updatedAt: new Date(),
            })
            .where(and(eq(stickyNotes.id, snapshot.id), own))
            .returning({ id: stickyNotes.id });
          restored += updated.length;
        }
      }

      return {
        undone: { removed, restored },
        notReversed: describeIrreversible({
          unrestoredEdits: editedIds.size - restored - leftForColleague,
          deleted: deletedIds.size,
          changed: changed + leftForColleague,
          truncated: Boolean(image?.truncated),
          noun: "notes",
        }),
      };
    },
  });
}

// ---------------------------------------------------------------------------
// A6 — projects
// ---------------------------------------------------------------------------

const projectUndoColumns = {
  id: projects.id,
  title: projects.title,
  description: projects.description,
  status: projects.status,
  createdById: projects.createdById,
  organizationId: projects.organizationId,
};

/**
 * Whether the user may still change this project: their own personal project,
 * or one in an organization where they can edit projects. The same split A6
 * applies with.
 */
async function canEditProject(
  tx: TRPCContext,
  userId: string,
  project: { createdById: string; organizationId: number | null },
): Promise<boolean> {
  if (project.organizationId === null) return project.createdById === userId;
  const [member] = await tx.db
    .select({ canEditProjects: organizationMembers.canEditProjects })
    .from(organizationMembers)
    .where(
      and(
        eq(organizationMembers.organizationId, project.organizationId),
        eq(organizationMembers.userId, userId),
      ),
    )
    .limit(1);
  return Boolean(member?.canEditProjects);
}

/**
 * Undo a project-manager apply: delete created projects that are still empty,
 * restore edited and archived ones (an archive is undone by restoring the
 * status it had).
 */
export async function undoProjectApply(
  ctx: TRPCContext,
  userId: string,
  draftId: string,
): Promise<UndoResult> {
  return undoOnce({
    ctx,
    kind: "projects",
    draftId,
    userId,
    expiredMessage:
      "That change is older than the undo window. Edit the projects directly instead.",
    run: async (tx, apply) => {
      const results = JSON.parse(
        apply.resultJson,
      ) as ProjectManagerApplyOutput["results"];
      const image = parseBeforeImage(apply.beforeJson);
      const notReversed: string[] = [];
      let changed = 0;
      let notAllowed = 0;

      let removed = 0;
      let notEmpty = 0;
      for (const id of results.createdProjectIds ?? []) {
        const [current] = await tx.db
          .select(projectUndoColumns)
          .from(projects)
          .where(eq(projects.id, id))
          .for("update");
        if (!current) continue;
        if (!(await canEditProject(tx, userId, current))) {
          notAllowed += 1;
          continue;
        }
        if (changedAfterApply(image, "projects", current)) {
          changed += 1;
          continue;
        }
        // Deleting a project deletes its tasks. One that has any now is no
        // longer only what this plan made.
        const [inUse] = await tx.db
          .select({ n: sql<number>`count(*)::int` })
          .from(tasks)
          .where(eq(tasks.projectId, id));
        if ((inUse?.n ?? 0) > 0) {
          notEmpty += 1;
          continue;
        }
        const gone = await tx.db
          .delete(projects)
          .where(eq(projects.id, id))
          .returning({ id: projects.id });
        removed += gone.length;
      }

      const editedIds = new Set([
        ...(results.updatedProjectIds ?? []),
        ...(results.archivedProjectIds ?? []),
      ]);
      let restored = 0;
      if (image && !image.truncated) {
        for (const snapshot of image.projects ?? []) {
          if (!editedIds.has(snapshot.id)) continue;
          const [current] = await tx.db
            .select(projectUndoColumns)
            .from(projects)
            .where(eq(projects.id, snapshot.id))
            .for("update");
          if (!current) continue;
          if (!(await canEditProject(tx, userId, current))) {
            notAllowed += 1;
            continue;
          }
          if (changedAfterApply(image, "projects", current)) {
            changed += 1;
            continue;
          }

          const status = snapshot.status === "archived" ? "archived" : "active";
          await tx.db
            .update(projects)
            .set({
              title: String(snapshot.title),
              description: (snapshot.description as string | null) ?? null,
              status,
              updatedAt: new Date(),
            })
            .where(eq(projects.id, snapshot.id));
          restored += 1;

          // The audience heard about the archive; they hear about the reopen.
          if (status !== current.status) {
            await notifyProjectLifecycle(tx.db, {
              actorId: userId,
              projectId: snapshot.id,
              projectTitle: String(snapshot.title),
              change: status === "archived" ? "archived" : "reopened",
            });
          }
        }
      }

      notReversed.push(
        ...describeIrreversible({
          unrestoredEdits: image ? 0 : editedIds.size,
          deleted: 0,
          changed,
          truncated: Boolean(image?.truncated),
          noun: "projects",
        }),
      );
      if (notEmpty > 0) {
        notReversed.push(
          `${String(notEmpty)} new projects already have tasks in them, so I kept them. Archive them if they are not needed.`,
        );
      }
      if (notAllowed > 0) {
        notReversed.push(
          `${String(notAllowed)} projects are no longer yours to change, so I left them as they are.`,
        );
      }

      log.info("undid a project apply", {
        draftId,
        removed,
        restored,
        changed,
      });
      return { undone: { removed, restored }, notReversed };
    },
  });
}

// ---------------------------------------------------------------------------
// A4 — events
// ---------------------------------------------------------------------------

/**
 * Undo an events-publisher apply: delete created events nobody else has
 * answered or commented on yet, restore updated ones.
 */
export async function undoEventApply(
  ctx: TRPCContext,
  userId: string,
  draftId: string,
): Promise<UndoResult> {
  return undoOnce({
    ctx,
    kind: "events",
    draftId,
    userId,
    expiredMessage:
      "That change is older than the undo window. Edit the events directly instead.",
    run: async (tx, apply) => {
      const results = JSON.parse(
        apply.resultJson,
      ) as EventsPublisherApplyOutput["results"];
      const image = parseBeforeImage(apply.beforeJson);
      const own = eq(eventsTable.createdById, userId);
      const notReversed: string[] = [];
      let changed = 0;

      let removed = 0;
      let answered = 0;
      for (const id of results.createdEventIds) {
        const [current] = await tx.db
          .select(eventUndoColumns)
          .from(eventsTable)
          .where(and(eq(eventsTable.id, id), own))
          .for("update");
        if (!current) continue;
        if (changedAfterApply(image, "events", current)) {
          changed += 1;
          continue;
        }
        // Someone has already replied: deleting the event would delete their
        // answer or comment with it.
        const [rsvp] = await tx.db
          .select({ id: eventRsvps.id })
          .from(eventRsvps)
          .where(and(eq(eventRsvps.eventId, id), ne(eventRsvps.userId, userId)))
          .limit(1);
        const [comment] = await tx.db
          .select({ id: eventComments.id })
          .from(eventComments)
          .where(
            and(
              eq(eventComments.eventId, id),
              ne(eventComments.createdById, userId),
            ),
          )
          .limit(1);
        if (rsvp ?? comment) {
          answered += 1;
          continue;
        }
        const gone = await tx.db
          .delete(eventsTable)
          .where(and(eq(eventsTable.id, id), own))
          .returning({ id: eventsTable.id });
        removed += gone.length;
      }

      const updatedIds = new Set(results.updatedEventIds);
      let restored = 0;
      if (image && !image.truncated) {
        for (const snapshot of image.events ?? []) {
          if (!updatedIds.has(snapshot.id)) continue;
          const [current] = await tx.db
            .select(eventUndoColumns)
            .from(eventsTable)
            .where(and(eq(eventsTable.id, snapshot.id), own))
            .for("update");
          if (!current) continue;
          if (changedAfterApply(image, "events", current)) {
            changed += 1;
            continue;
          }

          const eventDate = new Date(String(snapshot.eventDate));
          await tx.db
            .update(eventsTable)
            .set({
              title: String(snapshot.title),
              description: String(snapshot.description ?? ""),
              eventDate,
              region: snapshot.region as never,
              enableRsvp: Boolean(snapshot.enableRsvp),
              sendReminders: Boolean(snapshot.sendReminders),
            })
            .where(and(eq(eventsTable.id, snapshot.id), own));
          restored += 1;

          // Moving it back is a move like any other: reminders re-arm and the
          // guests are told, as the apply told them.
          const dateMoved = eventDate.getTime() !== current.eventDate.getTime();
          const regionMoved = snapshot.region !== current.region;
          if (dateMoved) {
            await tx.db
              .update(eventRsvps)
              .set({ reminderSent: false })
              .where(eq(eventRsvps.eventId, snapshot.id));
          }
          if (dateMoved || regionMoved) {
            await notifyEventChanged(tx.db, {
              eventId: snapshot.id,
              eventTitle: String(snapshot.title),
              actorId: userId,
              subscribers: await eventSubscribers(tx.db, snapshot.id),
              dateMoved,
              locationMoved: regionMoved,
            });
          }
        }
      }

      notReversed.push(
        ...describeIrreversible({
          unrestoredEdits: image ? 0 : updatedIds.size,
          deleted: results.deletedEventIds.length,
          changed,
          truncated: Boolean(image?.truncated),
          noun: "events",
        }),
      );
      if (answered > 0) {
        notReversed.push(
          `${String(answered)} new events already have replies or comments from others, so I kept them.`,
        );
      }
      const interactions =
        results.commentsAdded +
        results.commentsRemoved +
        results.rsvpsSet +
        results.likesToggled;
      if (interactions > 0) {
        notReversed.push(
          "Comments, replies and likes from this plan are not undone.",
        );
      }
      if (results.calendarCreated + results.calendarDeleted > 0) {
        notReversed.push(
          "Changes to your Google Calendar are not undone. Edit them there.",
        );
      }

      log.info("undid an events apply", {
        draftId,
        removed,
        restored,
        changed,
      });
      return { undone: { removed, restored }, notReversed };
    },
  });
}

// ---------------------------------------------------------------------------
// A5 — organization (ADR-0018)
// ---------------------------------------------------------------------------

/** The caller's own membership, for re-authorizing each reversal. */
async function callerIn(
  tx: TRPCContext,
  organizationId: number,
  userId: string,
) {
  const [row] = await tx.db
    .select({
      role: organizationMembers.role,
      canAddMembers: organizationMembers.canAddMembers,
      canManageRoles: organizationMembers.canManageRoles,
    })
    .from(organizationMembers)
    .where(
      and(
        eq(organizationMembers.organizationId, organizationId),
        eq(organizationMembers.userId, userId),
      ),
    )
    .limit(1);
  return row ?? null;
}

/**
 * Undo an org-admin apply: put roles and permissions back, cancel invites still
 * pending. Removals stay as they are (ADR-0018).
 */
export async function undoOrgApply(
  ctx: TRPCContext,
  userId: string,
  draftId: string,
): Promise<UndoResult> {
  return undoOnce({
    ctx,
    kind: "org",
    draftId,
    userId,
    expiredMessage:
      "That change is older than the undo window. Change the roles or invites in the organization settings instead.",
    run: async (tx, apply) => {
      const results = JSON.parse(
        apply.resultJson,
      ) as OrgAdminApplyOutput["results"];
      const image = parseBeforeImage(apply.beforeJson);
      const notReversed: string[] = [];
      let changed = 0;
      let notAllowed = 0;
      let restored = 0;

      const changedIds = new Set(results.changedMemberIds ?? []);
      if (image && !image.truncated) {
        for (const snapshot of image.members ?? []) {
          if (!changedIds.has(snapshot.id)) continue;
          const [current] = await tx.db
            .select(memberUndoColumns)
            .from(organizationMembers)
            .where(eq(organizationMembers.id, snapshot.id))
            .for("update");
          if (!current) {
            // Removed since: there is no membership to put back.
            changed += 1;
            continue;
          }

          // The same rule as the apply: an admin who can manage roles.
          const me = await callerIn(tx, current.organizationId, userId);
          if (me?.role !== "admin" || !me.canManageRoles) {
            notAllowed += 1;
            continue;
          }
          if (changedAfterApply(image, "members", current)) {
            changed += 1;
            continue;
          }

          const previous = restoreMember(snapshot);
          await tx.db
            .update(organizationMembers)
            .set(previous)
            .where(eq(organizationMembers.id, snapshot.id));
          restored += 1;

          // Each member was told what changed; they are told it changed back.
          if (
            previous.role !== current.role ||
            previous.displayRole !== current.displayRole
          ) {
            await noticeRoleChanged({
              db: tx.db,
              organizationId: current.organizationId,
              userId: current.userId,
              actorId: userId,
              from: { role: current.role, displayRole: current.displayRole },
              to: { role: previous.role, displayRole: previous.displayRole },
            });
          } else {
            const granted: PermissionFlag[] = PERMISSION_FLAG_KEYS.filter(
              (flag) => previous[flag] && !current[flag],
            );
            const revoked: PermissionFlag[] = PERMISSION_FLAG_KEYS.filter(
              (flag) => !previous[flag] && current[flag],
            );
            await noticePermissionsChanged({
              db: tx.db,
              organizationId: current.organizationId,
              userId: current.userId,
              actorId: userId,
              granted,
              revoked,
            });
          }
        }
      }

      let cancelled = 0;
      let accepted = 0;
      for (const inviteId of results.inviteIds ?? []) {
        const [invite] = await tx.db
          .select({
            id: organizationInvites.id,
            organizationId: organizationInvites.organizationId,
            email: organizationInvites.email,
            status: organizationInvites.status,
          })
          .from(organizationInvites)
          .where(eq(organizationInvites.id, inviteId))
          .for("update");
        if (!invite) continue;
        if (invite.status !== "pending") {
          accepted += invite.status === "accepted" ? 1 : 0;
          continue;
        }
        const me = await callerIn(tx, invite.organizationId, userId);
        if (!me?.canAddMembers) {
          notAllowed += 1;
          continue;
        }
        await tx.db
          .update(organizationInvites)
          .set({ status: "cancelled" })
          .where(
            and(
              eq(organizationInvites.id, invite.id),
              eq(organizationInvites.status, "pending"),
            ),
          );
        cancelled += 1;
        await noticeInviteCancelled({
          db: tx.db,
          organizationId: invite.organizationId,
          email: invite.email,
          actorId: userId,
        });
      }

      notReversed.push(
        ...describeIrreversible({
          unrestoredEdits: image ? 0 : changedIds.size,
          deleted: 0,
          changed,
          truncated: Boolean(image?.truncated),
          noun: "memberships",
        }),
      );
      if (accepted > 0) {
        notReversed.push(
          `${String(accepted)} invites were already accepted, so those people stay. Remove them in the organization settings if needed.`,
        );
      }
      if (results.membersRemoved > 0) {
        notReversed.push(
          `${String(results.membersRemoved)} members were removed. A removal can't be undone; invite them again if it was a mistake.`,
        );
      }
      if (notAllowed > 0) {
        notReversed.push(
          `You no longer have permission for ${String(notAllowed)} of these changes, so I left them as they are.`,
        );
      }

      log.info("undid an org apply", { draftId, restored, cancelled, changed });
      return { undone: { removed: cancelled, restored }, notReversed };
    },
  });
}

/** A membership snapshot as the columns to write back. */
function restoreMember(snapshot: RowSnapshot): {
  role: OrgRole;
  displayRole: string | null;
} & Record<PermissionFlag, boolean> {
  const role = snapshot.role as OrgRole;
  const flags = flagsForRole(role);
  const out = {
    role,
    displayRole: (snapshot.displayRole as string | null) ?? null,
  } as { role: OrgRole; displayRole: string | null } & Record<
    PermissionFlag,
    boolean
  >;
  for (const flag of PERMISSION_FLAG_KEYS) {
    // A flag missing from an old image falls back to the role's default.
    out[flag] =
      typeof snapshot[flag] === "boolean"
        ? Boolean(snapshot[flag])
        : flags[flag];
  }
  return out;
}

/** Undo any agent's apply, by the kind its plan carries. */
export function undoApply(
  ctx: TRPCContext,
  userId: string,
  draftId: string,
  kind: PlanKind,
): Promise<UndoResult> {
  switch (kind) {
    case "tasks":
      return undoTaskApply(ctx, userId, draftId);
    case "notes":
      return undoNoteApply(ctx, userId, draftId);
    case "projects":
      return undoProjectApply(ctx, userId, draftId);
    case "events":
      return undoEventApply(ctx, userId, draftId);
    case "org":
      return undoOrgApply(ctx, userId, draftId);
  }
}
