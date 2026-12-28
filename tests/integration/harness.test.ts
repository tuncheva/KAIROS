/**
 * The harness itself: which database it runs against, and what it says when that
 * database cannot host the scratch schemas.
 *
 * `pnpm test:integration` loads `.env`, whose `DATABASE_URL` is the development
 * database. Once migrated, that database has pgvector in `public`, and the harness
 * used to fail deep in a migration with "type halfvec does not exist".
 */
import postgres from "postgres";
import { describe, expect, it } from "vitest";

import { INTEGRATION_DB_URL, createHarness, describeIntegration, integrationDatabaseUrl } from "./harness";

describe("integrationDatabaseUrl", () => {
  it("prefers TEST_DATABASE_URL to the development database", () => {
    expect(
      integrationDatabaseUrl({
        TEST_DATABASE_URL: "postgresql://kairos:kairos@localhost:5432/kairos_test",
        DATABASE_URL: "postgresql://kairos:kairos@localhost:5432/kairos",
      }),
    ).toBe("postgresql://kairos:kairos@localhost:5432/kairos_test");
  });

  it("falls back to DATABASE_URL, which is how CI and older .env files set it", () => {
    const dev = "postgresql://kairos:kairos@localhost:5432/kairos";
    expect(integrationDatabaseUrl({ DATABASE_URL: dev })).toBe(dev);
    expect(integrationDatabaseUrl({ TEST_DATABASE_URL: "", DATABASE_URL: dev })).toBe(dev);
    expect(integrationDatabaseUrl({})).toBeUndefined();
  });
});

describeIntegration("createHarness on a database that already has pgvector", () => {
  it("names the schema holding it and leaves nothing behind", async () => {
    const holder = `kairos_test_vectorholder_${process.pid}`;
    const scratch = `kairos_test_preflight_${process.pid}`;
    const sql = postgres(INTEGRATION_DB_URL!, { max: 1, prepare: false, onnotice: () => undefined });
    try {
      await sql.unsafe(`CREATE SCHEMA "${holder}"`);
      // Fails loudly if the database already has pgvector somewhere: then every
      // other file in the suite fails the same preflight.
      await sql.unsafe(`CREATE EXTENSION vector SCHEMA "${holder}"`);

      await expect(createHarness("preflight")).rejects.toThrow(
        `pgvector is already installed in schema "${holder}"`,
      );
      await expect(createHarness("preflight")).rejects.toThrow(`DROP SCHEMA "${holder}" CASCADE`);

      const left = await sql`SELECT 1 FROM pg_namespace WHERE nspname = ${scratch}`;
      expect(left).toHaveLength(0);
    } finally {
      await sql.unsafe(`DROP SCHEMA IF EXISTS "${scratch}" CASCADE`);
      await sql.unsafe(`DROP SCHEMA IF EXISTS "${holder}" CASCADE`);
      await sql.end({ timeout: 5 });
    }
  });
});
