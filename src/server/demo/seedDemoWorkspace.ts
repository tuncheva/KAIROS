/**
 * The demo workspace: the same fictional workspace every agent eval runs
 * against (`tests/agents/evals/data/workspace.json`), written into a real
 * database so the agents can be shown working on it live.
 *
 * Every row this writes hangs off a user whose id starts with
 * `DEMO_ID_PREFIX`, so seeding again first deletes those users and the
 * database's `ON DELETE CASCADE` takes everything they own with them. Nothing
 * else is touched: an account whose id does not carry the prefix is never
 * deleted, and if one already holds a demo email address the seed refuses
 * rather than take it over.
 *
 * Dates move with the calendar. The workspace is pinned to `meta.now`; the
 * seed shifts every date by the whole number of days between that day and
 * today, so "overdue", "this week" and "next month" mean the same thing on
 * the day of the demo as they do in the eval.
 *
 * What the database cannot hold the way the workspace describes it:
 * - RSVP counts are rows, one per person. The pool is the seven members plus
 *   as many fictional guests ("Гост 001" …) as the largest event needs.
 * - Documents have no bytes behind them (`storageKey` points nowhere), only
 *   their chunks. Search and citations work; opening the file does not.
 * - Chunk embeddings are not written here: `pnpm db:embed` fills them, with
 *   whichever embedding model is configured.
 */

import argon2 from "argon2";
import crypto from "node:crypto";
import { inArray, like } from "drizzle-orm";

import type { db as Database } from "~/server/db";
import {
  documentChunks,
  documents,
  eventRsvps,
  events,
  notebooks,
  notifications,
  organizationMembers,
  organizations,
  projectCollaborators,
  projects,
  stickyNotes,
  taskActivityLog,
  taskComments,
  taskDependencies,
  tasks,
  users,
} from "~/server/db/schema";
import { flagsForRole, isOrgRole } from "~/lib/permissions";
import { encryptContent } from "~/server/security/encryption";

type Db = typeof Database;

/** Every demo user's id starts with this; nothing else does. */
export const DEMO_ID_PREFIX = "kairos-demo-";
/** The address the presenter signs in with. */
export const DEMO_LOGIN_EMAIL = "demo@kairos.example";
export const DEMO_ACCESS_CODE = "DEMO-KAIR-2026";
const DEMO_EMAIL_DOMAIN = "demo.kairos.example";
const DAY_MS = 24 * 60 * 60 * 1000;

// Same parameters as signup and note locking, so the hashes verify the same way.
const ARGON2_OPTS = {
  type: argon2.argon2id,
  memoryCost: 65536,
  timeCost: 3,
  parallelism: 4,
} as const;

/** The parts of `workspace.json` the seed reads. */
export interface DemoWorkspace {
  meta: { now: string; timezone: string };
  user: { id: string; name: string };
  organization: { name: string };
  members: Array<{ userId: string; name: string; email: string; role: string }>;
  projects: Array<{
    id: number;
    title: string;
    description: string;
    status: string;
    collaborators: Array<{ userId: string; canEdit: boolean }>;
  }>;
  tasks: Array<{
    id: number;
    projectId: number;
    title: string;
    status: string;
    priority: string;
    assigneeId: string | null;
    dueDate: string | null;
    blockedBy: number[];
  }>;
  taskComments: Array<{
    taskId: number;
    authorId: string;
    body: string;
    createdAt: string;
  }>;
  taskActivity: Array<{
    taskId: number;
    at: string;
    byId: string;
    change: string;
  }>;
  notes: Array<{
    id: number;
    title: string;
    content: string;
    notebook: string;
    locked: boolean;
    updatedAt: string;
  }>;
  events: Array<{
    id: number;
    title: string;
    description: string;
    startsAt: string;
    region: string;
    rsvps: { going: number; maybe: number; notGoing: number };
  }>;
  notifications: Array<{
    kind: string;
    text: string;
    createdAt: string;
    read: boolean;
  }>;
  documents: Array<{
    filename: string;
    projectId: number;
    chunks: Array<{ page: number; text: string }>;
  }>;
}

export interface SeedDemoOptions {
  /** The password every demo member signs in with. */
  password: string;
  /** The digits that open the locked note. */
  notePassword: string;
  /** "Today" for the date shift. Defaults to the current time. */
  now?: Date;
  /** The presenter's display name. Defaults to the workspace user's name. */
  presenterName?: string;
}

export interface SeedDemoResult {
  organizationId: number;
  loginEmail: string;
  accessCode: string;
  dayShift: number;
  counts: Record<string, number>;
}

/** The plaintext of the locked note — fictional, like everything else here. */
const LOCKED_NOTE_TEXT =
  "Демо: тук стоят достъпите до хостинга. В демото няма реални пароли.";

const NOTIFICATION_TYPES: Record<
  string,
  "task" | "comment" | "event" | "project" | "system"
> = {
  task_assigned: "task",
  comment: "comment",
  event: "event",
  project: "project",
};

const NOTIFICATION_TITLES: Record<string, string> = {
  task: "Task assigned",
  comment: "New comment",
  event: "Event update",
  project: "Project update",
  system: "KAIROS",
};

const MIME_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  md: "text/markdown",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  txt: "text/plain",
};

const REGIONS = new Set([
  "sofia",
  "plovdiv",
  "varna",
  "burgas",
  "ruse",
  "stara_zagora",
  "pleven",
  "sliven",
  "dobrich",
  "shumen",
]);

/** Whole days from the workspace's day to today's, so times of day stay put. */
export function demoDayShift(workspaceNow: string, now: Date): number {
  const from = Date.parse(workspaceNow.slice(0, 10) + "T00:00:00Z");
  const to = Date.parse(now.toISOString().slice(0, 10) + "T00:00:00Z");
  return Math.round((to - from) / DAY_MS);
}

export function demoUserId(workspaceUserId: string): string {
  return DEMO_ID_PREFIX + workspaceUserId;
}

function demoEmail(
  member: { userId: string; email: string },
  presenterId: string,
): string {
  if (member.userId === presenterId) return DEMO_LOGIN_EMAIL;
  return `${member.email.split("@")[0]}@${DEMO_EMAIL_DOMAIN}`;
}

/** `"status: in_progress → blocked"` → the activity-log row the app writes. */
function parseActivity(change: string): {
  action: string;
  oldValue: string | null;
  newValue: string | null;
} {
  const match = /^(\w+):\s*(.*?)\s*→\s*(.*)$/.exec(change);
  if (!match) return { action: change.trim(), oldValue: null, newValue: null };
  const [, field, from, to] = match;
  const action = field === "status" ? "status_changed" : `${field}_changed`;
  return { action, oldValue: from ?? null, newValue: to ?? null };
}

/**
 * Write the demo workspace, replacing any earlier copy. One transaction: a
 * failure leaves the previous demo (or nothing) in place.
 */
export async function seedDemoWorkspace(
  db: Db,
  workspace: DemoWorkspace,
  options: SeedDemoOptions,
): Promise<SeedDemoResult> {
  if (!/^\d+$/.test(options.notePassword)) {
    throw new Error(
      "The demo note password must be digits only, like every note password.",
    );
  }

  const now = options.now ?? new Date();
  const dayShift = demoDayShift(workspace.meta.now, now);
  const shift = (iso: string): Date =>
    new Date(Date.parse(iso) + dayShift * DAY_MS);
  // A due date is a day; noon UTC keeps it on that day in every European timezone.
  const shiftDay = (day: string): Date => shift(`${day}T12:00:00Z`);
  const workspaceNow = shift(workspace.meta.now);
  const daysBefore = (days: number): Date =>
    new Date(workspaceNow.getTime() - days * DAY_MS);

  const presenterId = workspace.user.id;
  const idOf = (workspaceUserId: string): string => {
    if (!workspace.members.some((m) => m.userId === workspaceUserId)) {
      throw new Error(
        `workspace.json refers to an unknown member "${workspaceUserId}".`,
      );
    }
    return demoUserId(workspaceUserId);
  };
  const presenter = demoUserId(presenterId);

  // How many people the busiest event needs, beyond the members themselves.
  const rsvpPool = Math.max(
    0,
    ...workspace.events.map(
      (e) => e.rsvps.going + e.rsvps.maybe + e.rsvps.notGoing,
    ),
  );
  const guestCount = Math.max(0, rsvpPool - workspace.members.length);

  // Hashing is slow on purpose; do it once, outside the transaction.
  const passwordHash = await argon2.hash(options.password, ARGON2_OPTS);
  const notePasswordHash = await argon2.hash(options.notePassword, ARGON2_OPTS);

  const memberRows = workspace.members.map((m) => ({
    id: demoUserId(m.userId),
    name: m.userId === presenterId ? (options.presenterName ?? m.name) : m.name,
    email: demoEmail(m, presenterId),
  }));
  const guestRows = Array.from({ length: guestCount }, (_, i) => {
    const n = String(i + 1).padStart(3, "0");
    return {
      id: `${DEMO_ID_PREFIX}guest-${n}`,
      name: `Гост ${n}`,
      email: `guest-${n}@${DEMO_EMAIL_DOMAIN}`,
    };
  });

  return db.transaction(async (tx) => {
    // Refuse to take over an address that belongs to someone who is not a demo user.
    const emails = [...memberRows, ...guestRows].map((u) => u.email);
    const taken = await tx
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(inArray(users.email, emails));
    const foreign = taken.filter((u) => !u.id.startsWith(DEMO_ID_PREFIX));
    if (foreign.length > 0) {
      throw new Error(
        `A non-demo account already uses ${foreign.map((u) => u.email).join(", ")}; not seeding over it.`,
      );
    }

    await tx.delete(users).where(like(users.id, `${DEMO_ID_PREFIX}%`));

    const verifiedAt = daysBefore(60);
    await tx.insert(users).values([
      ...memberRows.map((u) => ({
        ...u,
        password: passwordHash,
        emailVerified: verifiedAt,
        usageMode: "organization" as const,
        language: "bg" as const,
        timezone: workspace.meta.timezone,
        dateFormat: "DD/MM/YYYY" as const,
      })),
      ...guestRows.map((u) => ({ ...u, usageMode: "personal" as const })),
    ]);

    const [org] = await tx
      .insert(organizations)
      .values({
        name: workspace.organization.name,
        accessCode: DEMO_ACCESS_CODE,
        createdById: presenter,
      })
      .returning({ id: organizations.id });
    if (!org) throw new Error("Could not create the demo organization.");

    await tx.insert(organizationMembers).values(
      workspace.members.map((m) => {
        if (!isOrgRole(m.role))
          throw new Error(`Unknown role "${m.role}" for ${m.userId}.`);
        return {
          organizationId: org.id,
          userId: demoUserId(m.userId),
          role: m.role,
          ...flagsForRole(m.role),
          joinedAt: daysBefore(60),
        };
      }),
    );
    await tx
      .update(users)
      .set({ activeOrganizationId: org.id })
      .where(like(users.id, `${DEMO_ID_PREFIX}%`));

    // Projects and their collaborators.
    const projectIds = new Map<number, number>();
    for (const p of workspace.projects) {
      const [row] = await tx
        .insert(projects)
        .values({
          title: p.title,
          description: p.description,
          status: p.status === "archived" ? "archived" : "active",
          createdById: presenter,
          shareStatus: "shared_write",
          organizationId: org.id,
          createdAt: daysBefore(45),
          updatedAt: daysBefore(2),
        })
        .returning({ id: projects.id });
      if (!row) throw new Error(`Could not create project "${p.title}".`);
      projectIds.set(p.id, row.id);
      const collaborators = p.collaborators.filter(
        (c) => c.userId !== presenterId,
      );
      if (collaborators.length > 0) {
        await tx.insert(projectCollaborators).values(
          collaborators.map((c) => ({
            projectId: row.id,
            collaboratorId: idOf(c.userId),
            permission: c.canEdit ? ("write" as const) : ("read" as const),
          })),
        );
      }
    }
    const projectOf = (workspaceProjectId: number): number => {
      const id = projectIds.get(workspaceProjectId);
      if (id === undefined)
        throw new Error(
          `workspace.json refers to an unknown project ${workspaceProjectId}.`,
        );
      return id;
    };

    // Tasks, then what hangs off them.
    const taskIds = new Map<number, number>();
    for (const [index, t] of workspace.tasks.entries()) {
      const assignee = t.assigneeId ? idOf(t.assigneeId) : null;
      const completed = t.status === "completed";
      const [row] = await tx
        .insert(tasks)
        .values({
          title: t.title,
          projectId: projectOf(t.projectId),
          assignedToId: assignee,
          status: t.status as
            | "pending"
            | "in_progress"
            | "completed"
            | "blocked",
          priority: t.priority as "low" | "medium" | "high" | "urgent",
          dueDate: t.dueDate ? shiftDay(t.dueDate) : null,
          completedAt: completed ? daysBefore(1) : null,
          completedById: completed ? (assignee ?? presenter) : null,
          createdById: presenter,
          createdAt: daysBefore(14),
          updatedAt: daysBefore(1),
          orderIndex: index,
        })
        .returning({ id: tasks.id });
      if (!row) throw new Error(`Could not create task "${t.title}".`);
      taskIds.set(t.id, row.id);
    }
    const taskOf = (workspaceTaskId: number): number => {
      const id = taskIds.get(workspaceTaskId);
      if (id === undefined)
        throw new Error(
          `workspace.json refers to an unknown task ${workspaceTaskId}.`,
        );
      return id;
    };

    const dependencies = workspace.tasks.flatMap((t) =>
      t.blockedBy.map((blocking) => ({
        blockedTaskId: taskOf(t.id),
        blockingTaskId: taskOf(blocking),
        createdById: presenter,
      })),
    );
    if (dependencies.length > 0)
      await tx.insert(taskDependencies).values(dependencies);

    if (workspace.taskComments.length > 0) {
      await tx.insert(taskComments).values(
        workspace.taskComments.map((c) => ({
          taskId: taskOf(c.taskId),
          content: c.body,
          createdById: idOf(c.authorId),
          createdAt: shift(c.createdAt),
        })),
      );
    }

    if (workspace.taskActivity.length > 0) {
      await tx.insert(taskActivityLog).values(
        workspace.taskActivity.map((a) => ({
          taskId: taskOf(a.taskId),
          userId: idOf(a.byId),
          ...parseActivity(a.change),
          createdAt: shift(a.at),
        })),
      );
    }

    // Notebooks and notes, all the presenter's. The locked note is encrypted
    // exactly as the app encrypts one, so it opens with the demo note password.
    const notebookIds = new Map<string, number>();
    for (const name of new Set(workspace.notes.map((n) => n.notebook))) {
      const [row] = await tx
        .insert(notebooks)
        .values({ name, createdById: presenter, createdAt: daysBefore(60) })
        .returning({ id: notebooks.id });
      if (!row) throw new Error(`Could not create notebook "${name}".`);
      notebookIds.set(name, row.id);
    }
    for (const n of workspace.notes) {
      const updatedAt = shift(n.updatedAt);
      const salt = n.locked ? crypto.randomBytes(32).toString("hex") : null;
      await tx.insert(stickyNotes).values({
        title: n.title,
        content: salt
          ? encryptContent(LOCKED_NOTE_TEXT, options.notePassword, salt)
          : n.content,
        createdById: presenter,
        notebookId: notebookIds.get(n.notebook) ?? null,
        shareStatus: "private",
        passwordHash: salt ? notePasswordHash : null,
        passwordSalt: salt,
        createdAt: updatedAt,
        updatedAt,
      });
    }

    // Events, with RSVPs from the members first and then the guests.
    const pool = [
      ...workspace.members.map((m) => demoUserId(m.userId)),
      ...guestRows.map((g) => g.id),
    ];
    let rsvpCount = 0;
    for (const e of workspace.events) {
      const region = e.region.trim().toLowerCase().replace(/\s+/g, "_");
      if (!REGIONS.has(region))
        throw new Error(
          `Event "${e.title}" has an unknown region "${e.region}".`,
        );
      const [row] = await tx
        .insert(events)
        .values({
          title: e.title,
          description: e.description,
          eventDate: shift(e.startsAt),
          region: region as "sofia",
          createdById: presenter,
          enableRsvp: true,
          createdAt: daysBefore(20),
        })
        .returning({ id: events.id });
      if (!row) throw new Error(`Could not create event "${e.title}".`);
      const statuses = [
        ...Array<"going">(e.rsvps.going).fill("going"),
        ...Array<"maybe">(e.rsvps.maybe).fill("maybe"),
        ...Array<"not_going">(e.rsvps.notGoing).fill("not_going"),
      ];
      if (statuses.length > 0) {
        await tx
          .insert(eventRsvps)
          .values(
            statuses.map((status, i) => ({
              eventId: row.id,
              userId: pool[i]!,
              status,
            })),
          );
        rsvpCount += statuses.length;
      }
    }

    if (workspace.notifications.length > 0) {
      await tx.insert(notifications).values(
        workspace.notifications.map((n) => {
          const type = NOTIFICATION_TYPES[n.kind] ?? "system";
          return {
            userId: presenter,
            type,
            title: NOTIFICATION_TITLES[type] ?? "KAIROS",
            message: n.text,
            read: n.read,
            createdAt: shift(n.createdAt),
          };
        }),
      );
    }

    // Documents: metadata and chunks only (see the header).
    let chunkCount = 0;
    for (const d of workspace.documents) {
      const extension = d.filename.split(".").pop()?.toLowerCase() ?? "";
      const [row] = await tx
        .insert(documents)
        .values({
          userId: presenter,
          projectId: projectOf(d.projectId),
          filename: d.filename,
          storageKey: `demo/${d.filename}`,
          mimeType: MIME_TYPES[extension] ?? "application/octet-stream",
          sizeBytes: d.chunks.reduce(
            (sum, c) => sum + Buffer.byteLength(c.text, "utf8"),
            0,
          ),
          status: "ready",
          pageCount: Math.max(1, ...d.chunks.map((c) => c.page)),
          chunkCount: d.chunks.length,
          createdAt: daysBefore(10),
          updatedAt: daysBefore(10),
        })
        .returning({ id: documents.id });
      if (!row) throw new Error(`Could not create document "${d.filename}".`);
      await tx.insert(documentChunks).values(
        d.chunks.map((c, ordinal) => ({
          documentId: row.id,
          userId: presenter,
          ordinal,
          content: c.text,
          page: c.page,
        })),
      );
      chunkCount += d.chunks.length;
    }

    return {
      organizationId: org.id,
      loginEmail: DEMO_LOGIN_EMAIL,
      accessCode: DEMO_ACCESS_CODE,
      dayShift,
      counts: {
        members: memberRows.length,
        guests: guestRows.length,
        projects: workspace.projects.length,
        tasks: workspace.tasks.length,
        dependencies: dependencies.length,
        comments: workspace.taskComments.length,
        activity: workspace.taskActivity.length,
        notebooks: notebookIds.size,
        notes: workspace.notes.length,
        events: workspace.events.length,
        rsvps: rsvpCount,
        notifications: workspace.notifications.length,
        documents: workspace.documents.length,
        chunks: chunkCount,
      },
    };
  });
}
