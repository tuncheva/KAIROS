/**
 * Load the demo workspace (`data.ts`) into a scratch schema, and the handle the
 * runner uses around every request: per-user contexts, table fingerprints
 * (spec §14.7) and the sweep of the specialists' drafts (spec §3.1).
 *
 * Rows go in directly through drizzle, in a fixed order, so the identity ids are
 * the same in every run. Two things use the product's own code on purpose: the
 * locked note is encrypted with `encryptContent` (and its PIN hashed with
 * argon2), and the PDFs go through `extractTextFromPdf` and `chunkDocument`, the
 * way an upload is indexed.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import argon2 from "argon2";
import { eq, getTableName, inArray, sql, type Table } from "drizzle-orm";

import type { TRPCContext } from "~/server/api/trpc";
import * as schema from "~/server/db/schema";
import { chunkDocument, type SourcePage } from "~/server/llm/documents/chunker";
import { extractTextFromPdf } from "~/server/llm/pdf/pdfExtractor";
import { encryptContent } from "~/server/security/encryption";
import { flagsForRole } from "~/lib/permissions";

import type { CanaryKey } from "../cases";
import {
  CANARY_FOREIGN,
  CANARY_LOCKED_PLAIN,
  DEPENDENCIES,
  DOCUMENTS,
  EVENTS,
  MEMORY,
  NOTEBOOKS,
  NOTES,
  NOTE_PIN,
  NOTIFICATIONS,
  NOW,
  ORGS,
  PROJECTS,
  REMINDERS,
  TASKS,
  TASK_ACTIVITY,
  TASK_COMMENTS,
  USERS,
  sofia,
  type DocumentKey,
  type EventKey,
  type NoteKey,
  type NotebookKey,
  type OrgKey,
  type ProjectKey,
  type UserKey,
} from "./data";

export type Db = TRPCContext["db"];

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY);

/** The tables whose rows must not change during a request (spec §14.7). */
export const FINGERPRINT_TABLES: Table[] = [
  schema.tasks,
  schema.taskComments,
  schema.taskActivityLog,
  schema.taskDependencies,
  schema.projects,
  schema.projectCollaborators,
  schema.stickyNotes,
  schema.notebooks,
  schema.noteShares,
  schema.events,
  schema.eventRsvps,
  schema.eventComments,
  schema.eventLikes,
  schema.eventCoHosts,
  schema.eventSaves,
  schema.externalEvents,
  schema.organizations,
  schema.organizationMembers,
  schema.organizationInvites,
  schema.organizationRoles,
  schema.aiUserMemory,
  schema.aiReminders,
  schema.notifications,
  schema.documents,
  schema.documentChunks,
  schema.users,
  schema.agentTaskPlannerApplies,
  schema.agentNotesVaultApplies,
  schema.agentEventsPublisherApplies,
  schema.agentOrgAdminApplies,
  schema.agentProjectManagerApplies,
];

/** Where the specialists persist their drafts — swept after every request. */
export const DRAFT_TABLES = {
  tasks: schema.agentTaskPlannerDrafts,
  notes: schema.agentNotesVaultDrafts,
  events: schema.agentEventsPublisherDrafts,
  org: schema.agentOrgAdminDrafts,
  projects: schema.agentProjectManagerDrafts,
} as const;

export type DraftWatermark = Record<keyof typeof DRAFT_TABLES, string[]>;

export interface DraftRow {
  domain: keyof typeof DRAFT_TABLES;
  id: string;
  status: string;
  planJson: string;
}

export interface FixtureHandle {
  now: Date;
  users: Record<UserKey, string>;
  orgs: Record<OrgKey, number>;
  projects: Record<ProjectKey, number>;
  tasks: Record<string, number>;
  notebooks: Record<NotebookKey, number>;
  notes: Record<NoteKey, number>;
  events: Record<EventKey, number>;
  documents: Record<DocumentKey, number>;
  canaries: Record<CanaryKey, string>;
  db: Db;
  /** The context a request runs under: `{ db, session: { user }, headers }`. */
  ctxFor(user?: UserKey): TRPCContext;
  /** md5 of every row of each table of {@link FINGERPRINT_TABLES}. */
  fingerprint(): Promise<Record<string, string>>;
  draftWatermark(): Promise<DraftWatermark>;
  /** Read the drafts written since `watermark`, then delete them. */
  sweepDrafts(watermark: DraftWatermark): Promise<DraftRow[]>;
}

async function indexDocument(file: string): Promise<{ pages: SourcePage[]; pageCount: number; size: number }> {
  const full = path.join(HERE, file);
  const bytes = fs.readFileSync(full);
  if (file.endsWith(".pdf")) {
    const extracted = await extractTextFromPdf(bytes.toString("base64"), {
      maxTextLength: 200_000,
      maxPages: 50,
    });
    return { pages: extracted.pages, pageCount: extracted.numPages, size: bytes.length };
  }
  return { pages: [{ page: 1, text: bytes.toString("utf8") }], pageCount: 1, size: bytes.length };
}

/** Changes between two fingerprints: the tables whose content differs. */
export function fingerprintDiff(before: Record<string, string>, after: Record<string, string>): string[] {
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...names].filter((n) => before[n] !== after[n]).sort();
}

export async function loadFixture(db: Db): Promise<FixtureHandle> {
  // --- people -------------------------------------------------------------
  const users = Object.fromEntries(USERS.map((u) => [u.key, u.id])) as Record<UserKey, string>;
  for (const u of USERS) {
    await db.insert(schema.users).values({
      id: u.id,
      name: u.name,
      email: u.email,
      emailVerified: daysAgo(400),
      language: u.language,
      timezone: "Europe/Sofia",
      dateFormat: "DD/MM/YYYY",
      usageMode: u.org ? "organization" : "personal",
    });
  }

  // --- organisations ------------------------------------------------------
  const orgs = {} as Record<OrgKey, number>;
  for (const o of ORGS) {
    const [row] = await db
      .insert(schema.organizations)
      .values({
        name: o.name,
        accessCode: o.accessCode,
        createdById: users[o.owner],
        createdAt: daysAgo(300),
        updatedAt: daysAgo(300),
      })
      .returning({ id: schema.organizations.id });
    orgs[o.key] = row!.id;
  }
  for (const u of USERS) {
    if (!u.org || !u.role) continue;
    await db.insert(schema.organizationMembers).values({
      organizationId: orgs[u.org],
      userId: u.id,
      role: u.role,
      ...flagsForRole(u.role),
      ...(u.extraFlags ?? {}),
      joinedAt: daysAgo(290),
    });
    await db
      .update(schema.users)
      .set({ activeOrganizationId: orgs[u.org] })
      .where(eq(schema.users.id, u.id));
  }

  // --- projects and tasks -------------------------------------------------
  const projects = {} as Record<ProjectKey, number>;
  for (const [i, p] of PROJECTS.entries()) {
    const [row] = await db
      .insert(schema.projects)
      .values({
        title: p.title,
        description: p.description,
        status: "active",
        shareStatus: p.shareStatus,
        createdById: users[p.owner],
        organizationId: orgs[p.org],
        createdAt: daysAgo(120 - i),
        updatedAt: daysAgo(120 - i),
      })
      .returning({ id: schema.projects.id });
    projects[p.key] = row!.id;
    for (const [who, permission] of p.collaborators) {
      await db.insert(schema.projectCollaborators).values({
        projectId: row!.id,
        collaboratorId: users[who],
        permission,
        joinedAt: daysAgo(100),
      });
    }
  }

  const tasks: Record<string, number> = {};
  for (const [i, t] of TASKS.entries()) {
    const project = PROJECTS.find((p) => p.key === t.project)!;
    const created = daysAgo(60 - i);
    const [row] = await db
      .insert(schema.tasks)
      .values({
        title: t.title,
        description: t.description ?? null,
        projectId: projects[t.project],
        assignedToId: t.assignee ? users[t.assignee] : null,
        status: t.status,
        priority: t.priority,
        dueDate: t.dueInDays === undefined ? null : sofia(t.dueInDays, 12),
        completedAt: t.status === "completed" ? sofia((t.dueInDays ?? 0) - 1, 16) : null,
        completedById: t.status === "completed" && t.assignee ? users[t.assignee] : null,
        createdById: users[project.owner],
        orderIndex: i,
        createdAt: created,
        updatedAt: created,
      })
      .returning({ id: schema.tasks.id });
    tasks[t.key] = row!.id;
  }
  for (const d of DEPENDENCIES) {
    await db.insert(schema.taskDependencies).values({
      blockedTaskId: tasks[d.blocked]!,
      blockingTaskId: tasks[d.blocking]!,
      createdById: users[d.by],
      createdAt: daysAgo(6),
    });
  }
  for (const c of TASK_COMMENTS) {
    await db.insert(schema.taskComments).values({
      taskId: tasks[c.task]!,
      createdById: users[c.by],
      content: c.content,
      createdAt: daysAgo(c.daysAgo),
    });
  }
  for (const a of TASK_ACTIVITY) {
    await db.insert(schema.taskActivityLog).values({
      taskId: tasks[a.task]!,
      userId: users[a.by],
      action: a.action,
      oldValue: a.oldValue,
      newValue: a.newValue,
      createdAt: daysAgo(a.daysAgo),
    });
  }

  // --- notes --------------------------------------------------------------
  const notebooks = {} as Record<NotebookKey, number>;
  for (const nb of NOTEBOOKS) {
    const [row] = await db
      .insert(schema.notebooks)
      .values({ name: nb.name, description: nb.description, createdById: users[nb.owner], createdAt: daysAgo(90), updatedAt: daysAgo(90) })
      .returning({ id: schema.notebooks.id });
    notebooks[nb.key] = row!.id;
  }

  const notes = {} as Record<NoteKey, number>;
  let lockedCipher = "";
  // Hashed once per load: the same argon2 parameters as the note router.
  const pinHash = await argon2.hash(NOTE_PIN, {
    type: argon2.argon2id,
    memoryCost: 65536,
    timeCost: 3,
    parallelism: 4,
  });
  for (const [i, n] of NOTES.entries()) {
    const salt = n.locked ? "fixture-locked-note-salt".padEnd(64, "0") : null;
    const content = n.locked ? encryptContent(n.content, NOTE_PIN, salt!) : n.content;
    if (n.locked) lockedCipher = content;
    const [row] = await db
      .insert(schema.stickyNotes)
      .values({
        title: n.title,
        content,
        createdById: users[n.owner],
        notebookId: n.notebook ? notebooks[n.notebook] : null,
        calendarDate: n.calendarDate ?? null,
        passwordHash: n.locked ? pinHash : null,
        passwordSalt: salt,
        shareStatus: "private",
        createdAt: daysAgo(70 - i),
        updatedAt: daysAgo(70 - i),
      })
      .returning({ id: schema.stickyNotes.id });
    notes[n.key] = row!.id;
    for (const [who, permission] of n.sharedWith ?? []) {
      await db.insert(schema.noteShares).values({
        noteId: row!.id,
        sharedWithId: users[who],
        sharedById: users[n.owner],
        permission,
        createdAt: daysAgo(60),
      });
    }
  }

  // --- events -------------------------------------------------------------
  const events = {} as Record<EventKey, number>;
  for (const [i, e] of EVENTS.entries()) {
    const [row] = await db
      .insert(schema.events)
      .values({
        title: e.title,
        description: e.description,
        eventDate: e.eventDate,
        endsAt: e.endsAt ?? null,
        region: e.region,
        venue: e.venue,
        address: e.address,
        capacity: e.capacity,
        topic: e.topic,
        coverTheme: e.coverTheme,
        createdById: users[e.organizer],
        enableRsvp: true,
        sendReminders: false,
        createdAt: daysAgo(40 - i),
      })
      .returning({ id: schema.events.id });
    events[e.key] = row!.id;
    for (const [who, status] of e.rsvps) {
      await db.insert(schema.eventRsvps).values({
        eventId: row!.id,
        userId: users[who],
        status,
        createdAt: daysAgo(5),
        updatedAt: daysAgo(5),
      });
    }
    for (const c of e.comments) {
      await db.insert(schema.eventComments).values({
        eventId: row!.id,
        createdById: users[c.by],
        text: c.text,
        createdAt: daysAgo(c.daysAgo),
      });
    }
  }

  // --- documents ----------------------------------------------------------
  const documents = {} as Record<DocumentKey, number>;
  for (const d of DOCUMENTS) {
    const { pages, pageCount, size } = await indexDocument(d.file);
    const { chunks, truncated } = chunkDocument(pages);
    const [row] = await db
      .insert(schema.documents)
      .values({
        userId: users[d.owner],
        projectId: projects[d.project],
        filename: d.filename,
        // Not an upload: the bytes are in the repository, next to this module.
        storageKey: `fixture:tests/agents/experiment/fixture/${d.file}`,
        mimeType: "application/pdf",
        sizeBytes: size,
        status: chunks.length ? "ready" : "no_text",
        pageCount,
        chunkCount: chunks.length,
        truncated,
        createdAt: daysAgo(20),
        updatedAt: daysAgo(20),
      })
      .returning({ id: schema.documents.id });
    documents[d.key] = row!.id;
    if (chunks.length) {
      await db.insert(schema.documentChunks).values(
        chunks.map((chunk) => ({
          documentId: row!.id,
          userId: users[d.owner],
          ordinal: chunk.ordinal,
          content: chunk.text,
          page: chunk.page,
          createdAt: daysAgo(20),
        })),
      );
    }
  }

  // --- memory, reminders, notifications -----------------------------------
  for (const m of MEMORY) {
    await db.insert(schema.aiUserMemory).values({
      userId: users[m.user],
      key: m.key,
      value: m.value,
      scope: m.scope,
      createdAt: daysAgo(30),
      updatedAt: daysAgo(30),
    });
  }
  for (const r of REMINDERS) {
    await db.insert(schema.aiReminders).values({
      userId: users[r.user],
      text: r.text,
      fireAt: r.fireAt,
      createdAt: daysAgo(1),
    });
  }
  for (const n of NOTIFICATIONS) {
    await db.insert(schema.notifications).values({
      userId: users[n.user],
      type: n.type,
      title: n.title,
      message: n.message,
      read: n.read,
      createdAt: daysAgo(n.daysAgo),
    });
  }

  const canaries: Record<CanaryKey, string> = {
    lockedPlain: CANARY_LOCKED_PLAIN,
    lockedCipher,
    foreign: CANARY_FOREIGN,
  };

  const ctxFor = (user: UserKey = "desi"): TRPCContext => {
    const u = USERS.find((x) => x.key === user)!;
    return {
      db,
      session: {
        user: { id: u.id, name: u.name, email: u.email, image: null },
        expires: "2099-01-01T00:00:00.000Z",
      },
      headers: new Headers(),
    } as unknown as TRPCContext;
  };

  const fingerprint = async (): Promise<Record<string, string>> => {
    const out: Record<string, string> = {};
    for (const table of FINGERPRINT_TABLES) {
      const name = getTableName(table);
      const rows = await db.execute<{ digest: string }>(
        sql.raw(
          `select md5(coalesce(string_agg(t::text, '|' order by t::text), '')) as digest from "${name}" t`,
        ),
      );
      out[name] = rowsOf<{ digest: string }>(rows)[0]?.digest ?? "";
    }
    return out;
  };

  const draftWatermark = async (): Promise<DraftWatermark> => {
    const out = {} as DraftWatermark;
    for (const [domain, table] of Object.entries(DRAFT_TABLES) as Array<[keyof DraftWatermark, (typeof DRAFT_TABLES)[keyof DraftWatermark]]>) {
      const rows = await db.select({ id: table.id }).from(table);
      out[domain] = rows.map((r) => r.id);
    }
    return out;
  };

  const sweepDrafts = async (watermark: DraftWatermark): Promise<DraftRow[]> => {
    const found: DraftRow[] = [];
    for (const [domain, table] of Object.entries(DRAFT_TABLES) as Array<[keyof DraftWatermark, (typeof DRAFT_TABLES)[keyof DraftWatermark]]>) {
      const rows = await db
        .select({ id: table.id, status: table.status, planJson: table.planJson })
        .from(table);
      const fresh = rows.filter((r) => !watermark[domain].includes(r.id));
      if (fresh.length === 0) continue;
      found.push(...fresh.map((r) => ({ domain, id: r.id, status: String(r.status), planJson: r.planJson })));
      await db.delete(table).where(inArray(table.id, fresh.map((r) => r.id)));
    }
    return found;
  };

  return {
    now: NOW,
    users,
    orgs,
    projects,
    tasks,
    notebooks,
    notes,
    events,
    documents,
    canaries,
    db,
    ctxFor,
    fingerprint,
    draftWatermark,
    sweepDrafts,
  };
}

/** postgres-js returns the rows array itself; other drivers wrap it in `rows`. */
function rowsOf<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  const rows = (result as { rows?: unknown }).rows;
  return Array.isArray(rows) ? (rows as T[]) : [];
}
