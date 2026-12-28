import { describe, it, expect, vi } from "vitest";

vi.mock("~/env", () => ({ env: { AUTH_SECRET: "x".repeat(32) } }));

const { DraftClaim, withDraftClaim } = await import("~/server/llm/orchestrator/shared");
const { agentTaskPlannerDrafts } = await import("~/server/db/schema");

/** Records every `update … set` and answers the claim with `claimed` rows. */
function fakeCtx(claimed: number) {
  const sets: Array<Record<string, unknown>> = [];
  const db = {
    update: () => ({
      set: (values: Record<string, unknown>) => {
        sets.push(values);
        return {
          where: () => ({
            returning: () => Promise.resolve(Array.from({ length: claimed }, () => ({ id: "d1" }))),
            then: (resolve: (v: unknown) => unknown) => Promise.resolve([]).then(resolve),
          }),
        };
      },
    }),
  };
  return { ctx: { db } as never, sets };
}

const DRAFT = { id: "d1", userId: "u1", confirmationToken: "t1" };

describe("claiming a draft for one apply", () => {
  it("refuses a draft another apply already holds", async () => {
    const { ctx } = fakeCtx(0);
    await expect(new DraftClaim().take(ctx, agentTaskPlannerDrafts, DRAFT)).rejects.toMatchObject({
      code: "CONFLICT",
    });
  });

  it("gives the draft back when the apply fails after taking it", async () => {
    const { ctx, sets } = fakeCtx(1);
    const apply = withDraftClaim(async (_input: { ctx: typeof ctx }, claim) => {
      await claim.take(ctx, agentTaskPlannerDrafts, DRAFT);
      throw new Error("the second write failed");
    });

    await expect(apply({ ctx })).rejects.toThrow("the second write failed");
    expect(sets.map((s) => s.status)).toEqual(["applied", "confirmed"]);
  });

  it("leaves a draft alone when the apply failed before taking it", async () => {
    const { ctx, sets } = fakeCtx(1);
    const apply = withDraftClaim(async (_input: { ctx: typeof ctx }) => {
      throw new Error("token expired");
    });
    await expect(apply({ ctx })).rejects.toThrow("token expired");
    expect(sets).toEqual([]);
  });
});
