import fs from "fs";
import path from "path";
import { describe, expect, it } from "vitest";

/** CI fails on a critical advisory in a production dependency. */
describe("CI dependency audit", () => {
  it("runs pnpm audit on production dependencies at the critical level", () => {
    const ci = fs.readFileSync(path.resolve(__dirname, "../../.github/workflows/ci.yml"), "utf8");
    expect(ci).toContain("run: pnpm audit --prod --audit-level=critical");
  });
});
