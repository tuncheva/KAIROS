/**
 * The ws-server's own database connection.
 *
 * This process doesn't import `~/env` (it runs outside the Next build), so it
 * validates for itself rather than silently falling back to a hardcoded
 * localhost connection string — which would mean authorizing room joins and
 * presence against the wrong database.
 */

import postgres from "postgres";

import { createLogger } from "./logger";

const log = createLogger("ws:db");

const DATABASE_URL = process.env.DATABASE_URL;

if (!DATABASE_URL) {
  log.error("FATAL: DATABASE_URL is not set; room joins cannot be authorized");
  process.exit(1);
}

export const sql = postgres(DATABASE_URL, {
  max: 3,
  idle_timeout: 20,
  max_lifetime: 60 * 30,
  prepare: false,
});
