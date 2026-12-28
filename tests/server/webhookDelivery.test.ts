import { afterEach, describe, expect, it, vi } from "vitest";

// `webhooks.ts` imports the database client; these tests never reach it.
vi.mock("~/server/db", () => ({ db: {} }));

import { isPublicAddress } from "~/server/api/webhookSecurity";
import { __attemptWebhook, __setWebhookResolver } from "~/server/api/webhooks";

const attempt = (url: string) =>
  __attemptWebhook({ url, secret: "s", event: "task.created", body: "{}" });

describe("isPublicAddress", () => {
  it("refuses loopback, private, link-local, CGNAT and mapped addresses", () => {
    for (const ip of [
      "127.0.0.1",
      "10.1.2.3",
      "172.20.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "224.0.0.1",
      "::1",
      "::",
      "fd00::1",
      "fe80::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:a00:1",
      "not-an-ip",
    ]) {
      expect(isPublicAddress(ip), ip).toBe(false);
    }
  });

  it("allows ordinary public addresses", () => {
    for (const ip of ["93.184.216.34", "1.1.1.1", "2606:4700:4700::1111", "::ffff:5db8:d822"]) {
      expect(isPublicAddress(ip), ip).toBe(true);
    }
  });
});

describe("webhook delivery", () => {
  afterEach(() => __setWebhookResolver(null));

  it("refuses a public-looking host that resolves to 127.0.0.1, before connecting", async () => {
    const resolver = vi.fn(async () => [{ address: "127.0.0.1", family: 4 }]);
    __setWebhookResolver(resolver);
    const result = await attempt("https://rebind.example.com/hook");
    expect(resolver).toHaveBeenCalledWith("rebind.example.com");
    expect(result).toMatchObject({ ok: false, statusCode: null });
    expect(result.detail).toMatch(/private or internal address/);
  });

  it("refuses when any one of the answers is private", async () => {
    __setWebhookResolver(async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.5", family: 4 },
    ]);
    const result = await attempt("https://mixed.example.com/hook");
    expect(result.detail).toMatch(/private or internal address/);
  });

  it("refuses a literal address the URL rule lets through, such as CGNAT", async () => {
    const result = await attempt("https://100.64.1.1/hook");
    expect(result.detail).toMatch(/private or internal address/);
  });
});
