import { describe, expect, it, vi } from "vitest";
import { initTRPC } from "@trpc/server";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import fs from "fs";
import path from "path";

import bg from "~/i18n/messages/bg.json";
import en from "~/i18n/messages/en.json";
import {
  AGENT_ACTION_ERROR_CODES,
  AGENT_ACTION_ERROR_KEYS,
  agentActionErrorKey,
} from "~/lib/agentActionErrors";

vi.mock("~/env", () => ({ env: { AUTH_SECRET: "x".repeat(32) } }));

const { appCodeOf, appError } = await import("~/server/api/appError");
const { draftStatusError } = await import("~/server/llm/orchestrator/shared");

/** What a `TRPCClientError` carries once the error formatter has run. */
function clientError(data: Record<string, unknown> | null, message = "Draft not found") {
  return Object.assign(new Error(message), { data });
}

describe("agent action error codes", () => {
  it("reads the code the server attached, not the English message", () => {
    const err = clientError(
      { code: "BAD_REQUEST", appCode: "CONFIRMATION_EXPIRED" },
      "Confirmation token expired",
    );
    expect(agentActionErrorKey(err)).toBe("CONFIRMATION_EXPIRED");
  });

  it("falls back on the tRPC code when there is no app code", () => {
    expect(agentActionErrorKey(clientError({ code: "FORBIDDEN", appCode: null }))).toBe(
      "FORBIDDEN",
    );
    expect(agentActionErrorKey(clientError({ code: "TOO_MANY_REQUESTS" }))).toBe(
      "TOO_MANY_REQUESTS",
    );
  });

  it("never passes raw text through: unknown codes, network failures and strings are generic", () => {
    expect(agentActionErrorKey(clientError({ code: "BAD_REQUEST", appCode: "SOMETHING_NEW" }))).toBe(
      "GENERIC",
    );
    expect(agentActionErrorKey(new TypeError("Failed to fetch"))).toBe("GENERIC");
    expect(agentActionErrorKey("Draft is not applicable (status=applied)")).toBe("GENERIC");
    expect(agentActionErrorKey(null)).toBe("GENERIC");
  });

  it("has a Bulgarian and an English line for every key, and they differ", () => {
    const bgLines = (bg as unknown as Record<string, Record<string, string>>).agentActionErrors!;
    const enLines = (en as unknown as Record<string, Record<string, string>>).agentActionErrors!;
    for (const key of AGENT_ACTION_ERROR_KEYS) {
      expect(bgLines[key], `bg ${key}`).toBeTruthy();
      expect(enLines[key], `en ${key}`).toBeTruthy();
      expect(bgLines[key]).not.toBe(enLines[key]);
      expect(bgLines[key]).toMatch(/[а-я]/i);
    }
  });

  it("round-trips through the server helper", () => {
    for (const code of AGENT_ACTION_ERROR_CODES) {
      const error = appError("BAD_REQUEST", code, "English for the log");
      expect(error.message).toBe("English for the log");
      expect(appCodeOf(error)).toBe(code);
    }
    expect(appCodeOf(new Error("plain"))).toBeNull();
  });

  it("tells a stale Confirm or Apply apart by the draft's status", () => {
    expect(appCodeOf(draftStatusError("confirm", "applied"))).toBe("DRAFT_ALREADY_APPLIED");
    expect(appCodeOf(draftStatusError("apply", "applied"))).toBe("DRAFT_ALREADY_APPLIED");
    expect(appCodeOf(draftStatusError("apply", "draft"))).toBe("DRAFT_NOT_CONFIRMED");
    expect(appCodeOf(draftStatusError("confirm", "expired"))).toBe("CONFIRMATION_EXPIRED");
    expect(appCodeOf(draftStatusError("confirm", "rejected"))).toBe("DRAFT_NOT_CONFIRMABLE");
    // The status stays in the message, for the log.
    expect(draftStatusError("apply", "draft").message).toBe(
      "Draft is not applicable (status=draft)",
    );
  });
});

describe("the code on the wire", () => {
  // The same formatter shape as `trpc.ts`, which imports the database and auth.
  const t = initTRPC.create({
    errorFormatter: ({ shape, error }) => ({
      ...shape,
      data: { ...shape.data, appCode: appCodeOf(error) },
    }),
  });
  const router = t.router({
    expired: t.procedure.query(() => {
      throw appError("BAD_REQUEST", "CONFIRMATION_EXPIRED", "Confirmation token expired");
    }),
  });

  it("reaches the client as data.appCode, which the chat translates", async () => {
    const res = await fetchRequestHandler({
      endpoint: "/api/trpc",
      req: new Request("http://localhost/api/trpc/expired"),
      router,
      createContext: () => ({}),
    });
    const body = (await res.json()) as { error: { message: string; data: Record<string, unknown> } };
    expect(body.error.message).toBe("Confirmation token expired");
    expect(body.error.data.appCode).toBe("CONFIRMATION_EXPIRED");
    expect(agentActionErrorKey(body.error)).toBe("CONFIRMATION_EXPIRED");
  });

  it("is in the formatter the app actually uses", () => {
    const source = fs.readFileSync(path.resolve(__dirname, "../../src/server/api/trpc.ts"), "utf-8");
    expect(source).toMatch(/appCode:\s*appCodeOf\(error\)/);
  });
});
