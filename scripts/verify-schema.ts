/**
 * Confirm that migrations reached the database.
 *
 * Not paranoia. `drizzle-kit migrate` reports success for a migration it
 * *skipped* — which is exactly the failure this project hit on every migration
 * before `fix-migration-journal.ts` existed. "Applied successfully" and "the
 * column is there" were different facts, and only one of them was checked.
 *
 * Run after a migrate against a database that matters. Exits 1 when anything
 * required is missing, so `pnpm bootstrap` and CI can rely on it; it used to
 * print "N missing." and exit 0, which read as success everywhere.
 *
 * Every lookup is scoped to one schema (the connection's current schema by
 * default). Unscoped, an object left in another schema — a scratch schema from
 * an interrupted integration run, say — answered for the one being checked.
 */

import fs from "node:fs";
import { fileURLToPath } from "node:url";

import postgres from "postgres";

const TABLES = [
  "ai_custom_schedules",
  "api_keys",
  "webhooks",
  "webhook_deliveries",
  "documents",
  "verification_code",
  "document_chunks",
  "calendar_connections",
  "external_events",
  "ai_embedding_state",
];

const COLUMNS: Array<[string, string]> = [
  ["ai_schedules", "day_of_week"],
  ["ai_schedules", "channel"],
  ["ai_schedules", "channel_failures"],
  ["agent_task_planner_applies", "before_json"],
  ["agent_notes_vault_applies", "before_json"],
  ["agent_events_publisher_applies", "before_json"],
  ["agent_org_admin_applies", "before_json"],
  // Notification preferences. Every one of these gates a category in
  // `~/server/notifications/dispatch`; a missing column means the dispatcher's
  // SELECT throws and no notification of any kind is delivered.
  ["user", "in_app_notifications"],
  ["user", "direct_message_notifications"],
  ["user", "task_assignment_notifications"],
  ["user", "event_updates_notifications"],
  ["user", "event_rsvp_notifications"],
  ["user", "social_notifications"],
  ["user", "invite_notifications"],
  ["user", "workspace_notifications"],
  // Where the on-screen notifications go. Missing, `settings.get` returns a row
  // without it, the picker falls back to the default, and the user's choice
  // silently stops sticking rather than failing.
  ["user", "notification_position"],
  // The subscribable calendar feed's credential. Missing, every subscription
  // URL a user has already given to Google or Apple stops resolving.
  ["user", "calendar_feed_token"],
  // Idempotency for the task due-reminder sweep. Without it the sweep cannot
  // tell a reminder it already sent from one it has not, so it sends every tick.
  ["tasks", "due_reminder_sent_at"],
  // Meeting prep's idempotence key: without it an hourly sweep briefs the same
  // meeting on every tick inside the horizon.
  ["external_events", "prepped_at"],
  // The pgvector columns from 0044_pgvector_embeddings. These are the reason this
  // section exists: they live in raw SQL rather than the Drizzle schema, so
  // `db:push` cannot create them and their absence is invisible to every other
  // check. All three were missing from the live database for the entire life of
  // the feature. Their width is asserted separately below.
  ["document_chunks", "embedding"],
  ["tasks", "embedding"],
  ["sticky_notes", "embedding"],
];

/**
 * Foreign keys and unique constraints that only a migration creates.
 *
 * `task_dependencies`, `ai_reminders` and the two A6 tables were found in
 * production carrying a primary key and nothing else — no FKs, so deleting a user
 * or task left orphan rows behind where the code assumes ON DELETE CASCADE, and
 * no `task_dep_unique`, so a dependency edge could be inserted twice.
 */
const CONSTRAINTS = [
  "agent_project_manager_drafts_user_id_user_id_fk",
  "agent_project_manager_applies_draft_id_fk",
  "agent_project_manager_applies_user_id_user_id_fk",
  "task_dependencies_blocked_task_id_tasks_id_fk",
  "task_dependencies_blocking_task_id_tasks_id_fk",
  "task_dependencies_created_by_id_user_id_fk",
  "ai_reminders_user_id_user_id_fk",
];

/**
 * Triggers from 0048_embedding_invalidation. Absent, an edited task or note keeps
 * the embedding of its old text forever, and semantic search keeps matching what
 * the row used to say — with nothing failing anywhere.
 */
const TRIGGERS = ["task_embedding_invalidate", "note_embedding_invalidate"];

/** Extensions a migration installs. Absent, every vector query fails outright. */
const EXTENSIONS = ["vector"];

/** Must match DEFAULT_EMBEDDING_DIMS in ~/server/llm/core/embeddings.ts. */
const EMBEDDING_DIMS = 2048;

/** Enum values added alongside a feature are as skippable as a column. */
const ENUM_VALUES: Array<[string, string]> = [
  ["notification_type", "message"],
  ["notification_type", "event_reminder"],
  ["verification_code_purpose", "email_verify"],
];

const INDEXES = [
  "ai_message_content_fts_idx",
  "document_chunk_fts_idx",
  "verification_code_lookup_idx",
  // From 0041. `task_dep_unique` is the only thing stopping a dependency edge
  // being inserted twice, and `ai_reminder_fire_at_idx` is what keeps the
  // reminder sweep off a sequential scan on every tick. Both were missing.
  "task_dep_blocked_idx",
  "task_dep_blocking_idx",
  "task_dep_unique",
  "ai_reminder_user_idx",
  "ai_reminder_fire_at_idx",
  "a6_draft_user_idx",
  "a6_draft_status_idx",
  "a6_draft_plan_hash_idx",
  "a6_apply_draft_idx",
  "a6_apply_user_idx",
  // The HNSW indexes from 0044. Without them vector search still returns correct
  // results, by exhaustive scan — correct and unusably slow, which is the kind of
  // regression no test notices.
  "document_chunk_embedding_idx",
  "task_embedding_idx",
  "note_embedding_idx",
];

/**
 * The full-text indexes from `scripts/sql/search-indexes.sql`, which live outside
 * the migrations. Search is correct without them and slow, which no test notices;
 * `pnpm bootstrap` creates them, and any other database needs that file run once.
 */
const SEARCH_INDEXES = [
  "tasks_fts_idx",
  "projects_fts_idx",
  "sticky_notes_fts_idx",
  "event_fts_idx",
  "task_comments_fts_idx",
];

/** The pg_trgm block of the same file is optional: reported, never counted as missing. */
const OPTIONAL_INDEXES = ["tasks_title_trgm_idx", "projects_title_trgm_idx"];

export interface SchemaReport {
  schema: string;
  /** Required objects that are absent or wrong. Non-zero fails the check. */
  missing: number;
  /** Optional objects that are absent. Reported only. */
  optionalMissing: number;
  lines: string[];
}

/**
 * Check `schema` (default: the connection's current schema) for everything the
 * migrations and the search-index script create.
 */
export async function verifySchema(sql: postgres.Sql, schema?: string): Promise<SchemaReport> {
  const target =
    schema ?? (await sql<{ name: string }[]>`SELECT current_schema() AS name`)[0]?.name ?? "public";
  const lines: string[] = [];
  let missing = 0;
  let optionalMissing = 0;
  const record = (kind: string, name: string, ok: boolean, problem = "MISSING") => {
    if (!ok) missing += 1;
    lines.push(`${kind.padEnd(7)} ${name.padEnd(32)} ${ok ? "OK" : problem}`);
  };

  for (const table of TABLES) {
    const rows = await sql<{ present: boolean }[]>`
      SELECT to_regclass(format('%I.%I', ${target}::text, ${table}::text)) IS NOT NULL AS present`;
    record("table", table, rows[0]?.present ?? false);
  }

  for (const [table, column] of COLUMNS) {
    const rows = await sql`
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = ${target} AND table_name = ${table} AND column_name = ${column}`;
    record("column", `${table}.${column}`, rows.length > 0);
  }

  for (const [enumName, value] of ENUM_VALUES) {
    const rows = await sql`
      SELECT 1 FROM pg_enum e
      JOIN pg_type t ON t.oid = e.enumtypid
      JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = ${target} AND t.typname = ${enumName} AND e.enumlabel = ${value}`;
    record("enum", `${enumName}.${value}`, rows.length > 0);
  }

  const indexExists = async (index: string) =>
    (await sql`SELECT 1 FROM pg_indexes WHERE schemaname = ${target} AND indexname = ${index}`)
      .length > 0;

  for (const index of INDEXES) record("index", index, await indexExists(index));

  let searchMissing = 0;
  for (const index of SEARCH_INDEXES) {
    const ok = await indexExists(index);
    if (!ok) searchMissing += 1;
    record("search", index, ok);
  }
  if (searchMissing) {
    lines.push("        run scripts/sql/search-indexes.sql once on this database (pnpm bootstrap does)");
  }

  for (const index of OPTIONAL_INDEXES) {
    const ok = await indexExists(index);
    if (!ok) optionalMissing += 1;
    lines.push(`${"option".padEnd(7)} ${index.padEnd(32)} ${ok ? "OK" : "absent (optional, needs pg_trgm)"}`);
  }

  // Extensions are per database, not per schema.
  for (const extension of EXTENSIONS) {
    const rows = await sql`SELECT 1 FROM pg_extension WHERE extname = ${extension}`;
    record("ext", extension, rows.length > 0);
  }

  for (const trigger of TRIGGERS) {
    const rows = await sql`
      SELECT 1 FROM pg_trigger tg
      JOIN pg_class c ON c.oid = tg.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ${target} AND tg.tgname = ${trigger} AND NOT tg.tgisinternal`;
    record("trigger", trigger, rows.length > 0);
  }

  for (const constraint of CONSTRAINTS) {
    const rows = await sql`
      SELECT 1 FROM pg_constraint con
      JOIN pg_namespace n ON n.oid = con.connamespace
      WHERE n.nspname = ${target} AND con.conname = ${constraint}`;
    record("constr", constraint.slice(0, 32), rows.length > 0);
  }

  // A vector column of the wrong width is worse than a missing one: it passes
  // the column check above and then rejects every insert at runtime, because
  // pgvector fixes the dimension at the column rather than at query time.
  for (const table of ["document_chunks", "tasks", "sticky_notes"]) {
    const [row] = await sql<{ type: string }[]>`
      SELECT format_type(a.atttypid, a.atttypmod) AS type
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ${target} AND c.relname = ${table} AND a.attname = 'embedding'
        AND a.attnum > 0 AND NOT a.attisdropped`;
    const expected = `halfvec(${String(EMBEDDING_DIMS)})`;
    // format_type schema-qualifies a type whose schema is not on the search_path.
    const ok = row ? row.type.replace(/^.*\./, "") === expected : false;
    record("dims", `${table}.embedding`, ok, `EXPECTED ${expected}, GOT ${row?.type ?? "nothing"}`);
  }

  // The full-text index is only used if the query's configuration matches the
  // index's exactly. A mismatch is silent: correct results, sequential scan.
  const [fts] = await sql<{ def: string }[]>`
    SELECT indexdef AS def FROM pg_indexes
    WHERE schemaname = ${target} AND indexname = 'document_chunk_fts_idx'`;
  if (fts) record("config", "document FTS uses 'simple'", fts.def.includes("'simple'"), "MISMATCH");

  return { schema: target, missing, optionalMissing, lines };
}

async function main(): Promise<void> {
  const url = process.env.DATABASE_DIRECT_URL ?? process.env.DATABASE_URL;
  if (!url) throw new Error("No DATABASE_URL configured");

  const sql = postgres(url, { max: 1, prepare: false });
  try {
    const report = await verifySchema(sql);
    for (const line of report.lines) console.log(line);
    console.log(
      report.missing === 0
        ? `\nAll present (schema ${report.schema}).`
        : `\n${String(report.missing)} missing (schema ${report.schema}).`,
    );
    process.exitCode = report.missing === 0 ? 0 : 1;
  } finally {
    await sql.end();
  }
}

/** Run as a script (`pnpm db:verify`); imported by the integration test, it only exports. */
function invokedDirectly(): boolean {
  const script = process.argv[1];
  if (!script) return false;
  try {
    return fs.realpathSync(script) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) await main();
