import { describe, expect, it } from "vitest";

import { AGENTS } from "~/server/llm/agents/registry";
import { CONVERSATIONAL, SCHEDULED } from "~/components/homepage/Numbers";

/**
 * The landing page counts the agents. It said five conversational and two
 * scheduled while the registry had six and four; the lists the tiles count
 * now have to match the registry.
 */
describe("landing page numbers", () => {
  it("counts the conversational agents of the registry", () => {
    const ids = AGENTS.filter((a) => a.kind === "conversational").map((a) => a.id);
    expect([...CONVERSATIONAL].sort()).toEqual([...ids].sort());
  });

  it("counts the scheduled agents of the registry", () => {
    const ids = AGENTS.filter((a) => a.kind === "scheduled").map((a) => a.id);
    expect([...SCHEDULED].sort()).toEqual([...ids].sort());
  });
});
