/**
 * Demo workspace: a small, believable organisation to click through, take
 * screenshots of and point the agents at.
 *
 * Everything goes through the real tRPC procedures where one exists, so the data
 * obeys the same rules as data a person would create: memberships carry the
 * role's permission flags, a locked note is encrypted with its PIN, and an event
 * is validated like any other. Only what has no procedure (task comments, a
 * stored AI conversation, the indexed demo document) is inserted directly.
 *
 * All names and content are invented. Every account's password is
 * {@link DEMO_PASSWORD}; the locked note's PIN is {@link DEMO_NOTE_PIN}.
 *
 * Деси's daily brief and risk radar are switched on, and the radar's detection
 * has run once, so the dashboard shows findings from the first sign-in. Nothing
 * here calls a language model.
 *
 *   pnpm db:seed            # refuses if the demo accounts already exist
 *   pnpm db:seed --reset    # deletes the demo accounts (and what they own) first
 *
 * It refuses to run with NODE_ENV=production, or against a database that is not
 * on this machine, unless --allow-remote is passed. `seedDemo` is exported for
 * the integration test; the command line runs only when this file is executed.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import argon2 from "argon2";
import { and, eq, inArray } from "drizzle-orm";

import { appRouter } from "~/server/api/root";
import { createCallerFactory, type TRPCContext } from "~/server/api/trpc";
import { db } from "~/server/db";
import {
  aiConversations,
  aiMessages,
  documentChunks,
  documents,
  events,
  organizations,
  taskComments,
  tasks,
  users,
} from "~/server/db/schema";
import { chunkDocument } from "~/server/llm/documents/chunker";
import { extractTextFromPdf } from "~/server/llm/pdf/pdfExtractor";
import { detectFindings, persistFindings } from "~/server/llm/scheduled/riskRadar";

export const DEMO_PASSWORD = "KairosDemo2026!";
export const DEMO_NOTE_PIN = "2027";
const DEMO_DOMAIN = "demo.kairos.local";

export interface SeedOptions {
  /** Delete the demo accounts, and what they own, first (`--reset`). */
  reset?: boolean;
  /** Allow a database that is not on this machine (`--allow-remote`). */
  allowRemote?: boolean;
  log?: (line: string) => void;
}

export type SeedResult =
  | { created: false }
  | {
      created: true;
      organizationId: number;
      userIds: Record<DemoUser["key"], string>;
      /** Findings the first radar pass stored for Деси. */
      findings: number;
    };

function assertSafeTarget(allowRemote: boolean): void {
  if (process.env.NODE_ENV === "production") {
    throw new Error("Refusing to seed demo data with NODE_ENV=production.");
  }
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set. Copy .env.example to .env first.");
  const host = new URL(url).hostname;
  const local = ["localhost", "127.0.0.1", "::1", "[::1]", "db", "postgres"];
  if (!local.includes(host) && !allowRemote) {
    throw new Error(
      `DATABASE_URL points at ${host}, not this machine. Pass --allow-remote if that is really where the demo belongs.`,
    );
  }
}

const createCaller = createCallerFactory(appRouter);

/** Procedures type their insert results as possibly undefined; here a miss is a bug. */
function must<T>(value: T | undefined | null, what: string): T {
  if (value === undefined || value === null) throw new Error(`Seeding failed: no ${what} returned`);
  return value;
}

/**
 * Each demo person's client address: their own, as each would sign in from their
 * own machine. Shared, the whole demo counted as one client against the per-IP
 * limits — five organisation joins in 15 minutes — and a second `--reset` within
 * that window stopped half-way wherever the limits outlive the process (Redis).
 */
const clientIps = new Map<string, string>();

/** The context a signed-in browser request as `userId` gets. */
function contextFor(userId: string): TRPCContext {
  return {
    db,
    session: { user: { id: userId }, expires: "2099-01-01T00:00:00.000Z" },
    headers: new Headers({ "x-forwarded-for": clientIps.get(userId) ?? "127.0.0.1" }),
  } as unknown as TRPCContext;
}

/** A tRPC caller acting as `userId`, the way a signed-in browser would. */
function as(userId: string) {
  return createCaller(contextFor(userId));
}

const DAY = 24 * 60 * 60 * 1000;
/** Midday `n` days from now, so due dates stay sensible whenever this runs. */
function daysFromNow(n: number, hour = 12): Date {
  const d = new Date(Date.now() + n * DAY);
  d.setHours(hour, 0, 0, 0);
  return d;
}

/**
 * When each completed demo task was finished, in days before today.
 *
 * `task.create` stores a task created as completed without `completedAt` (only
 * a status change sets it). The radar reads that as "nothing finished lately",
 * so every demo project came out stalled. Chosen to agree with the due dates.
 */
const COMPLETED_DAYS_AGO: Record<string, number> = {
  "Наем на павилиона и техниката": 11,
  "План при лошо време": 2,
  "Избор на хостинг": 7,
};

interface DemoUser {
  key: "desi" | "ivan" | "elena" | "petar" | "maria";
  name: string;
  email: string;
}

const PEOPLE: DemoUser[] = [
  { key: "desi", name: "Деси Петрова", email: `desi@${DEMO_DOMAIN}` },
  { key: "ivan", name: "Иван Георгиев", email: `ivan@${DEMO_DOMAIN}` },
  { key: "elena", name: "Елена Николова", email: `elena@${DEMO_DOMAIN}` },
  { key: "petar", name: "Петър Стоянов", email: `petar@${DEMO_DOMAIN}` },
  // Works alone, without an organisation: the personal workspace.
  { key: "maria", name: "Мария Димитрова", email: `maria@${DEMO_DOMAIN}` },
];

async function reset(log: (line: string) => void): Promise<void> {
  const emails = PEOPLE.map((p) => p.email);
  const existing = await db
    .select({ id: users.id })
    .from(users)
    .where(inArray(users.email, emails));
  if (!existing.length) return;
  const ids = existing.map((u) => u.id);
  // Organisations first: their projects, tasks and memberships hang off them.
  await db.delete(organizations).where(inArray(organizations.createdById, ids));
  await db.delete(users).where(inArray(users.id, ids));
  log(`  removed ${ids.length} demo accounts and what they owned`);
}

async function createUsers(): Promise<Record<DemoUser["key"], string>> {
  const hash = await argon2.hash(DEMO_PASSWORD, {
    type: argon2.argon2id,
    memoryCost: 65536,
    timeCost: 3,
    parallelism: 4,
  });
  const ids = {} as Record<DemoUser["key"], string>;
  for (const [index, person] of PEOPLE.entries()) {
    const [row] = await db
      .insert(users)
      .values({
        email: person.email,
        name: person.name,
        password: hash,
        // Demo accounts stand in for established users, not for the signup flow.
        emailVerified: new Date(),
        // Light, because the thesis screenshots are taken from these accounts.
        theme: "light",
        language: "bg",
      })
      .returning({ id: users.id });
    ids[person.key] = row!.id;
    clientIps.set(row!.id, `127.0.0.${String(index + 1)}`);
  }
  return ids;
}

async function indexDemoDocument(input: {
  userId: string;
  projectId: number;
}): Promise<number> {
  const file = path.resolve(process.cwd(), "scripts/demo/festival-brief.pdf");
  const bytes = fs.readFileSync(file);
  const extracted = await extractTextFromPdf(bytes.toString("base64"), {
    maxTextLength: 200_000,
    maxPages: 50,
  });
  const { chunks } = chunkDocument(extracted.pages);

  const [doc] = await db
    .insert(documents)
    .values({
      userId: input.userId,
      projectId: input.projectId,
      filename: "Задание и правила — Фестивал на науката 2027.pdf",
      // Not an upload: the bytes are in the repository. Ingest is never re-run
      // on this row, so the key only has to be unique and honest.
      storageKey: "demo:scripts/demo/festival-brief.pdf",
      mimeType: "application/pdf",
      sizeBytes: bytes.length,
      status: chunks.length ? "ready" : "no_text",
      pageCount: extracted.numPages,
      chunkCount: chunks.length,
    })
    .returning({ id: documents.id });

  if (chunks.length) {
    await db.insert(documentChunks).values(
      chunks.map((chunk) => ({
        documentId: doc!.id,
        userId: input.userId,
        ordinal: chunk.ordinal,
        content: chunk.text,
        page: chunk.page,
      })),
    );
  }
  return chunks.length;
}

export async function seedDemo(options: SeedOptions = {}): Promise<SeedResult> {
  const log = options.log ?? ((line: string) => console.log(line));
  assertSafeTarget(options.allowRemote ?? false);

  if (options.reset) await reset(log);

  const taken = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, PEOPLE[0]!.email));
  if (taken.length) {
    log("Demo accounts already exist. Run with --reset to recreate them.");
    return { created: false };
  }

  log("Seeding the KAIROS demo workspace…");
  const id = await createUsers();
  const desi = as(id.desi);

  // --- Organisation and roles ---------------------------------------------
  const org = await desi.organization.create({ name: "Сдружение „Наука за всички“" });
  for (const key of ["ivan", "elena", "petar"] as const) {
    await as(id[key]).organization.join({ code: org.accessCode, role: "worker" });
    await as(id[key]).organization.setActive({ organizationId: org.id });
  }
  // Петър follows the work without changing it.
  await desi.organization.updateMemberRole({
    organizationId: org.id,
    userId: id.petar,
    role: "mentor",
  });
  log(`  organisation #${org.id}, join code ${org.accessCode}`);

  // --- Projects and tasks --------------------------------------------------
  const festival = must(await desi.project.create({
    title: "Пролетен фестивал на науката 2027",
    description:
      "Два дни щандове с опити, лекции и състезание по роботика в Морската градина във Варна, 20–21 март 2027 г.",
    shareStatus: "shared_write",
  }), "project");
  const app = must(await desi.project.create({
    title: "Сайт за записване на доброволци",
    description: "Малък сайт, през който доброволците се записват за смени на фестивала.",
    shareStatus: "shared_write",
  }), "project");

  type NewTask = Parameters<typeof desi.task.create>[0];
  const festivalTasks: Omit<NewTask, "projectId">[] = [
    { title: "Потвърждение на лекторите", description: "Писмено потвърждение от всички шестима лектори.", priority: "high", status: "in_progress", assignedToId: id.desi, dueDate: daysFromNow(-3) },
    { title: "Наем на павилиона и техниката", description: "Договор с общината за павилиона, озвучаване и проектор.", priority: "urgent", status: "completed", assignedToId: id.ivan, dueDate: daysFromNow(-10) },
    { title: "Карта на щандовете", description: "Разпределение на 14 щанда; отговорник за всеки.", priority: "medium", status: "pending", assignedToId: id.elena, dueDate: daysFromNow(12) },
    { title: "Плакати и покани за училищата", description: "Дизайн, печат на 200 плаката и разпращане до 25 училища.", priority: "high", status: "pending", assignedToId: id.elena, dueDate: daysFromNow(20) },
    { title: "Регистрация на отборите по роботика", description: "Форма за регистрация; до четирима ученици в отбор.", priority: "medium", status: "blocked", assignedToId: id.ivan, dueDate: daysFromNow(5) },
    { title: "Поръчка на материали за опитите", description: "Бюджет 2 800 лв.; разход над 300 лв. се одобрява предварително.", priority: "high", status: "pending", assignedToId: id.desi, dueDate: daysFromNow(30) },
    { title: "График на доброволците", description: "Две смени на ден, по осем души.", priority: "low", status: "pending", dueDate: daysFromNow(40) },
    { title: "План при лошо време", description: "Преместване на програмата в залата на читалището.", priority: "low", status: "completed", assignedToId: id.ivan, dueDate: daysFromNow(-1) },
  ];
  const created: { id: number; title: string }[] = [];
  const completed: { id: number; title: string; by: string }[] = [];
  for (const t of festivalTasks) {
    const task = must(await desi.task.create({ projectId: festival.id, ...t }), "task");
    created.push({ id: task.id, title: t.title });
    if (t.status === "completed") completed.push({ id: task.id, title: t.title, by: t.assignedToId ?? id.desi });
  }

  const appTasks: Omit<NewTask, "projectId">[] = [
    { title: "Форма за записване за смяна", priority: "high", status: "in_progress", assignedToId: id.ivan, dueDate: daysFromNow(7) },
    { title: "Имейл с потвърждение", priority: "medium", status: "pending", assignedToId: id.ivan, dueDate: daysFromNow(14) },
    { title: "Списък със смените за координатора", priority: "medium", status: "pending", assignedToId: id.elena, dueDate: daysFromNow(18) },
    { title: "Избор на хостинг", priority: "low", status: "completed", assignedToId: id.desi, dueDate: daysFromNow(-6) },
  ];
  for (const t of appTasks) {
    const task = must(await desi.task.create({ projectId: app.id, ...t }), "task");
    if (t.status === "completed") completed.push({ id: task.id, title: t.title, by: t.assignedToId ?? id.desi });
  }
  for (const task of completed) {
    await db
      .update(tasks)
      .set({ completedAt: daysFromNow(-(COMPLETED_DAYS_AGO[task.title] ?? 1)), completedById: task.by })
      .where(and(eq(tasks.id, task.id), eq(tasks.status, "completed")));
  }

  const speakers = created.find((t) => t.title.startsWith("Потвърждение"))!;
  const robots = created.find((t) => t.title.startsWith("Регистрация"))!;
  await db.insert(taskComments).values([
    { taskId: speakers.id, createdById: id.desi, content: "Остават двама лектори. Пиша им отново днес." },
    { taskId: speakers.id, createdById: id.ivan, content: "Д-р Колева потвърди по телефона, чакаме имейл." },
    { taskId: robots.id, createdById: id.ivan, content: "Блокирано: формата чака одобрение на правилата от журито." },
  ]);
  log(`  2 projects, ${festivalTasks.length + appTasks.length} tasks`);

  // --- Notes ---------------------------------------------------------------
  const meetings = await desi.note.createNotebook({ name: "Срещи", description: "Бележки от срещите на екипа" });
  const ideas = await desi.note.createNotebook({ name: "Идеи" });
  const kickoff = await desi.note.create({
    title: "Среща на екипа — 18 декември",
    content:
      "Решения:\n- Фестивалът е на 20–21 март.\n- Елена поема плакатите.\n- Иван говори с общината за павилиона.\n\nОтворени въпроси: награди за роботиката, кетъринг за доброволците.",
    notebookId: meetings!.id,
    calendarDate: daysFromNow(-8, 10),
  });
  await desi.note.create({
    title: "Идеи за щандове",
    content: "Вулкан от сода, светеща слуз, мини метеорологична станция, микроскопи с капка вода от морето.",
    notebookId: ideas!.id,
  });
  await desi.note.create({
    title: "Следваща среща",
    content: "Дневен ред: карта на щандовете, бюджет за материали, доброволци.",
    notebookId: meetings!.id,
    calendarDate: daysFromNow(3, 17),
  });
  // Locked: encrypted with the PIN, never sent to the AI layer.
  await desi.note.create({
    title: "Достъп до залата",
    content: "Код на алармата: 4815. Ключът е при охраната на северния вход.",
    password: DEMO_NOTE_PIN,
  });
  await desi.note.shareNote({ noteId: kickoff.id, email: `ivan@${DEMO_DOMAIN}`, permission: "read" });
  await as(id.maria).note.create({
    title: "Списък за пазаруване",
    content: "Батерии AA, тиксо, маркери, кабел удължител 10 м.",
  });
  log("  notes and notebooks (one locked)");

  // --- Events --------------------------------------------------------------
  const eventSpecs = [
    {
      title: "Пролетен фестивал на науката",
      description:
        "Два дни опити, лекции и състезание по роботика за ученици и родители.\n\nВход свободен. Монтаж на щандовете на 19 март от 14:00 ч.",
      eventDate: new Date("2027-03-20T08:00:00Z"),
      endsAt: new Date("2027-03-21T16:00:00Z"),
      region: "varna" as const,
      venue: "Павилион в Морската градина",
      address: "бул. „Приморски“, Морска градина",
      capacity: 600,
      topic: "education" as const,
      coverTheme: "tide" as const,
      enableRsvp: true,
      sendReminders: true,
      point: { lat: 43.2056, lng: 27.9286 },
    },
    {
      title: "Среща на доброволците",
      description: "Разпределяме смените и минаваме през правилата за безопасност.",
      eventDate: daysFromNow(18, 18),
      region: "varna" as const,
      venue: "Читалище „Просвета“",
      address: "ул. „Цар Симеон I“ 12",
      capacity: 40,
      topic: "community" as const,
      coverTheme: "meadow" as const,
      enableRsvp: true,
      sendReminders: false,
      point: { lat: 43.2047, lng: 27.9105 },
    },
    {
      title: "Отворена лекция: ИИ в училище",
      description: "Как учители и ученици могат да ползват езикови модели честно и безопасно.",
      eventDate: daysFromNow(45, 18),
      region: "sofia" as const,
      venue: "Зала 2, Национален дворец на културата",
      address: "пл. „България“ 1",
      capacity: 120,
      topic: "tech" as const,
      coverTheme: "dusk" as const,
      enableRsvp: true,
      sendReminders: true,
      point: { lat: 42.6847, lng: 23.3190 },
    },
  ];
  const eventIds: number[] = [];
  for (const { point, ...spec } of eventSpecs) {
    const { eventId } = await desi.event.createEvent(spec);
    eventIds.push(eventId);
    // The geocoder needs the network; the demo should not.
    await db.update(events).set({ latitude: point.lat, longitude: point.lng }).where(eq(events.id, eventId));
  }
  const [festivalEvent, volunteers] = eventIds as [number, number, number];
  await as(id.ivan).event.updateRsvp({ eventId: festivalEvent, status: "going" });
  await as(id.elena).event.updateRsvp({ eventId: festivalEvent, status: "maybe" });
  await as(id.maria).event.updateRsvp({ eventId: festivalEvent, status: "going" });
  await as(id.ivan).event.updateRsvp({ eventId: volunteers, status: "going" });
  await as(id.elena).event.toggleLike({ eventId: festivalEvent });
  await as(id.maria).event.toggleLike({ eventId: festivalEvent });
  await as(id.maria).event.addComment({ eventId: festivalEvent, text: "Може ли да доведа и по-малкия си брат? Той е в 5. клас." });
  await desi.event.addComment({ eventId: festivalEvent, text: "Разбира се, входът е свободен за всички възрасти." });
  log(`  ${eventIds.length} events with RSVPs, likes and comments`);

  // --- Chat ----------------------------------------------------------------
  const { conversationId: projectChat } = await desi.chat.getOrCreateProjectConversation({
    projectId: festival.id,
    otherUserId: id.ivan,
  });
  await desi.chat.sendMessage({ conversationId: projectChat, body: "Иване, има ли новини от общината за павилиона?" });
  await as(id.ivan).chat.sendMessage({ conversationId: projectChat, body: "Да, договорът е подписан. Пращам го довечера." });
  const { conversationId: direct } = await as(id.elena).chat.getOrCreateDirectConversation({ otherUserId: id.desi });
  await as(id.elena).chat.sendMessage({ conversationId: direct, body: "Готов е първият вариант на плаката, ще го видиш ли?" });
  log("  chat messages");

  // --- Document for search -------------------------------------------------
  const chunkCount = await indexDemoDocument({ userId: id.desi, projectId: festival.id });
  log(`  demo document indexed (${chunkCount} passages, keyword search; embeddings follow when a model is configured)`);

  // --- A stored AI conversation, so the assistant screen is not empty ------
  const conversationId = `demo-${id.desi.slice(0, 8)}`;
  await db.insert(aiConversations).values({
    id: conversationId,
    userId: id.desi,
    projectId: festival.id,
    title: "Какво остава за фестивала",
  });
  await db.insert(aiMessages).values([
    { conversationId, role: "user", content: "Кои задачи по фестивала са просрочени?" },
    {
      conversationId,
      role: "assistant",
      agentId: "workspace_concierge",
      content:
        "Просрочена е една задача: „Потвърждение на лекторите“ (срок преди 3 дни, отговорник Деси Петрова, в процес). „Регистрация на отборите по роботика“ е блокирана и срокът ѝ е след 5 дни.",
    },
  ]);

  // --- Scheduled agents ----------------------------------------------------
  // Деси's morning brief and risk radar, at 7:00 like the defaults. The
  // scheduler in the ws-server (`pnpm ws:dev`) checks every five minutes and
  // runs a schedule once a day, from that hour on.
  await desi.agent.setSchedule({ kind: "daily_brief", enabled: true, hourLocal: 7 });
  await desi.agent.setSchedule({ kind: "risk_radar", enabled: true, hourLocal: 7 });
  // One radar pass now, so the dashboard has findings before the first
  // scheduled run. Only the detection: SQL over the tasks above, the part of a
  // scheduled run that needs no model. Later runs skip what is stored here.
  const { findings } = await detectFindings(contextFor(id.desi), id.desi);
  await persistFindings(contextFor(id.desi), id.desi, findings);
  log(`  daily brief and risk radar on for Деси; the radar found ${findings.length} thing(s)`);

  log("\nDone. Sign in at http://localhost:3000 with:");
  for (const p of PEOPLE) log(`  ${p.email}  /  ${DEMO_PASSWORD}`);
  log(`Locked note PIN: ${DEMO_NOTE_PIN}`);

  return { created: true, organizationId: org.id, userIds: id, findings: findings.length };
}

/** Run as a script (`pnpm db:seed`); imported by the integration test, it only exports. */
function invokedDirectly(): boolean {
  const script = process.argv[1];
  if (!script) return false;
  try {
    return fs.realpathSync(script) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  const args = new Set(process.argv.slice(2));
  seedDemo({ reset: args.has("--reset"), allowRemote: args.has("--allow-remote") })
    // Exit explicitly: the database client and the app's timers keep the loop alive.
    .then(() => process.exit(0))
    .catch((err: unknown) => {
      console.error(err);
      process.exit(1);
    });
}
