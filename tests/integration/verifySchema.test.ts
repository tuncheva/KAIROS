/**
 * `pnpm db:verify` (scripts/verify-schema.ts) against real schemas: a freshly
 * migrated one, the same with the search indexes, and an empty one.
 *
 * The check is what `pnpm bootstrap` and the CI smoke job rely on to say the
 * database is complete, so it has to fail when it is not. It used to print
 * "N missing." and exit 0, and its lookups were not scoped to a schema, so an
 * object in any other schema of the database answered for the one checked.
 */
import postgres from "postgres";
import { afterAll, beforeAll, expect, it } from "vitest";

import { verifySchema } from "../../scripts/verify-schema";
import { searchIndexStatements } from "../../scripts/setup.mjs";
import { INTEGRATION_DB_URL, createHarness, describeIntegration, type Harness } from "./harness";

describeIntegration("db:verify", () => {
  let harness: Harness;
  let sql: postgres.Sql;
  const empty = `kairos_test_verify_empty_${process.pid}`;

  beforeAll(async () => {
    harness = await createHarness("verify");
    sql = postgres(INTEGRATION_DB_URL!, {
      max: 1,
      prepare: false,
      onnotice: () => undefined,
      // So unqualified names in search-indexes.sql land in the scratch schema.
      connection: { search_path: `"${harness.schema}"` },
    });
    await sql.unsafe(`DROP SCHEMA IF EXISTS "${empty}" CASCADE`);
    await sql.unsafe(`CREATE SCHEMA "${empty}"`);
  });

  afterAll(async () => {
    await sql?.unsafe(`DROP SCHEMA IF EXISTS "${empty}" CASCADE`);
    await sql?.end({ timeout: 5 });
    await harness?.cleanup();
  });

  it("finds everything the migrations create, and asks for the search indexes", async () => {
    const report = await verifySchema(sql, harness.schema);
    const missing = report.lines.filter((line) => !line.endsWith(" OK") && !line.startsWith("option"));

    expect(missing.filter((line) => line.startsWith("search")).length).toBe(5);
    // Nothing else: tables, columns, enums, indexes, extension, triggers, constraints, widths.
    expect(report.missing).toBe(5);
    expect(missing.some((line) => line.includes("search-indexes.sql"))).toBe(true);
  });

  it("reports nothing missing once search-indexes.sql has run", async () => {
    // One statement at a time: CREATE INDEX CONCURRENTLY refuses a transaction.
    for (const statement of searchIndexStatements()) await sql.unsafe(statement).simple();

    const report = await verifySchema(sql, harness.schema);
    expect(report.lines.filter((line) => !line.endsWith(" OK"))).toEqual([]);
    expect(report.missing).toBe(0);
    expect(report.optionalMissing).toBe(0);
  });

  it("fails on a schema without migrations, whatever other schemas hold", async () => {
    const report = await verifySchema(sql, empty);
    expect(report.schema).toBe(empty);
    // Every table, column, index, trigger and constraint is reported; the
    // migrated scratch schema next to it must not answer for any of them.
    expect(report.missing).toBeGreaterThan(50);
    expect(report.lines.filter((line) => line.startsWith("table")).every((line) => line.endsWith("MISSING"))).toBe(
      true,
    );
  });
});
