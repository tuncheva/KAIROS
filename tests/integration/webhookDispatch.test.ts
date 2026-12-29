import { beforeAll, afterAll, afterEach, it, expect } from "vitest";
import { eq } from "drizzle-orm";

import { createHarness, describeIntegration, makeProject, makeUser, type Harness } from "./harness";
import { webhookDeliveries, webhooks } from "~/server/db/schema";
import { __setWebhookResolver } from "~/server/api/webhooks";

/**
 * Workspace changes reach the actor's webhooks.
 *
 * Before, `dispatchEvent` had no caller at all, so webhooks never fired. The
 * receiver here resolves to a private address, so every delivery is refused
 * before a connection is made; what is checked is that the delivery happened
 * and was logged, and that a disabled webhook is skipped.
 */
describeIntegration("webhook dispatch", () => {
  let h: Harness;
  let userId: string;
  let projectId: number;

  async function deliveriesFor(webhookId: number, atLeast: number) {
    // Dispatch is fire-and-forget, so wait for it to land.
    for (let i = 0; i < 50; i++) {
      const rows = await h.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.webhookId, webhookId));
      if (rows.length >= atLeast) return rows;
      await new Promise((r) => setTimeout(r, 100));
    }
    return h.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.webhookId, webhookId));
  }

  beforeAll(async () => {
    h = await createHarness("webhookdispatch");
    userId = (await makeUser(h.db, { plan: "pro" })).id;
    projectId = (await makeProject(h.db, userId, null)).id;
    __setWebhookResolver(async () => [{ address: "10.0.0.7", family: 4 }]);
  }, 180_000);

  afterEach(async () => {
    await h.db.delete(webhooks).where(eq(webhooks.userId, userId));
  });

  afterAll(async () => {
    __setWebhookResolver(null);
    await h?.cleanup();
  });

  it("delivers task.created and task.status_changed, keeping no response body", async () => {
    const [hook] = await h.db
      .insert(webhooks)
      .values({ userId, url: "https://hooks.example.com/in", secret: "s", events: "" })
      .returning({ id: webhooks.id });

    const task = await h.caller(userId).task.create({ projectId, title: "Ship it", priority: "medium" });
    await h.caller(userId).task.updateStatus({ taskId: task!.id, status: "completed" });

    const rows = await deliveriesFor(hook!.id, 2);
    expect(rows.map((r) => r.event).sort()).toEqual(["task.created", "task.status_changed"]);
    for (const row of rows) {
      expect(row.ok).toBe(false);
      expect(row.attempts).toBe(1);
      expect(row.detail).toMatch(/private or internal address/);
    }
  });

  it("skips a disabled webhook and honours the event filter", async () => {
    const [off] = await h.db
      .insert(webhooks)
      .values({ userId, url: "https://off.example.com/in", secret: "s", events: "", enabled: false })
      .returning({ id: webhooks.id });
    const [onlyProjects] = await h.db
      .insert(webhooks)
      .values({ userId, url: "https://p.example.com/in", secret: "s", events: "project.created" })
      .returning({ id: webhooks.id });

    await h.caller(userId).task.create({ projectId, title: "Another", priority: "low" });
    await h.caller(userId).project.create({ title: "New one", description: "", shareStatus: "private" });

    const filtered = await deliveriesFor(onlyProjects!.id, 1);
    expect(filtered.map((r) => r.event)).toEqual(["project.created"]);
    expect(await deliveriesFor(off!.id, 1)).toEqual([]);
  });
});
