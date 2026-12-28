import { describe, it, expect, vi } from "vitest";

vi.mock("server-only", () => ({}));

import type { TRPCContext } from "~/server/api/trpc";
import { getA1SystemPrompt } from "~/server/llm/prompts/a1Prompts";
import { A1_READ_TOOLS } from "~/server/llm/tools/a1/readTools";

/** The user's email never goes to the model provider (ADR-0015). */
describe("A1 and the user's email", () => {
  const EMAIL = "alice@example.com";

  it("is not returned by getSessionContext", async () => {
    const ctx = {
      session: { user: { id: "u1", email: EMAIL, name: "Alice", image: null }, expires: "2099-01-01" },
      db: {
        select: () => ({
          from: () => ({ where: () => ({ limit: () => Promise.resolve([{ activeOrganizationId: 3 }]) }) }),
        }),
      },
      headers: new Headers(),
    } as unknown as TRPCContext;

    const out = await A1_READ_TOOLS.getSessionContext.execute(ctx, {} as never);
    expect(JSON.stringify(out)).not.toContain(EMAIL);
    expect(out).toMatchObject({ userId: "u1", name: "Alice", activeOrganizationId: 3 });
  });

  it("is not in the system prompt", () => {
    const prompt = getA1SystemPrompt({
      session: { userId: "u1", name: "Alice", activeOrganizationId: 1 },
      projects: [],
      scopedProjectId: null,
      locale: "en",
      memory: [],
      now: new Date().toISOString(),
    });
    expect(prompt).not.toMatch(/"email"/);
  });
});
