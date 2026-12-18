-- Apply integrity (WP4, ADR-0018, ADR-0021).
--
-- * One apply per draft. The apply runs in one transaction that locks the draft
--   row (`src/server/llm/planGateway.ts`); a unique `draft_id` makes a second
--   apply row impossible as well.
-- * `undone_at` lets undo be claimed once.
-- * `before_json` on A6 applies, so a project edit can be restored.
--
-- Before the unique index: a draft applied twice by the old, unlocked path has
-- two apply rows. The earliest is the record undo has always read
-- (`limit 1` by draft), so the later duplicates are removed.

DELETE FROM "agent_task_planner_applies" AS a USING "agent_task_planner_applies" AS b WHERE a."draft_id" = b."draft_id" AND a."id" > b."id";--> statement-breakpoint
DELETE FROM "agent_notes_vault_applies" AS a USING "agent_notes_vault_applies" AS b WHERE a."draft_id" = b."draft_id" AND a."id" > b."id";--> statement-breakpoint
DELETE FROM "agent_events_publisher_applies" AS a USING "agent_events_publisher_applies" AS b WHERE a."draft_id" = b."draft_id" AND a."id" > b."id";--> statement-breakpoint
DELETE FROM "agent_org_admin_applies" AS a USING "agent_org_admin_applies" AS b WHERE a."draft_id" = b."draft_id" AND a."id" > b."id";--> statement-breakpoint
DELETE FROM "agent_project_manager_applies" AS a USING "agent_project_manager_applies" AS b WHERE a."draft_id" = b."draft_id" AND a."id" > b."id";--> statement-breakpoint
DROP INDEX IF EXISTS "a2_apply_draft_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "a3_apply_draft_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "a4_apply_draft_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "a5_apply_draft_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "a6_apply_draft_idx";--> statement-breakpoint
ALTER TABLE "agent_task_planner_applies" ADD COLUMN IF NOT EXISTS "undone_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_notes_vault_applies" ADD COLUMN IF NOT EXISTS "undone_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_events_publisher_applies" ADD COLUMN IF NOT EXISTS "undone_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_org_admin_applies" ADD COLUMN IF NOT EXISTS "undone_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_project_manager_applies" ADD COLUMN IF NOT EXISTS "undone_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_project_manager_applies" ADD COLUMN IF NOT EXISTS "before_json" text;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "a2_apply_draft_unique" ON "agent_task_planner_applies" USING btree ("draft_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "a3_apply_draft_unique" ON "agent_notes_vault_applies" USING btree ("draft_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "a4_apply_draft_unique" ON "agent_events_publisher_applies" USING btree ("draft_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "a5_apply_draft_unique" ON "agent_org_admin_applies" USING btree ("draft_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "a6_apply_draft_unique" ON "agent_project_manager_applies" USING btree ("draft_id");
