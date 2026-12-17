import { describe, it, expect } from "vitest";
import { TRPCError, initTRPC } from "@trpc/server";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import fs from "fs";
import path from "path";

import {
  GENERIC_INTERNAL_ERROR_MESSAGE,
  clientErrorMessage,
  isUnexpectedInternalError,
} from "~/server/api/errorMasking";

/**
 * Production returned the raw Postgres driver error, Supabase pooler user name
 * included, to an unauthenticated caller of a public procedure. Unexpected
 * errors are masked in production now; deliberate `TRPCError`s keep the message
 * written for the user.
 */

const driverError = () =>
  new Error("(ENOTFOUND) tenant/user postgres.example-ref not found");

describe("isUnexpectedInternalError", () => {
  it("flags an exception tRPC wrapped", () => {
    // What tRPC's getTRPCErrorFromUnknown builds for a non-TRPCError.
    const wrapped = new TRPCError({ code: "INTERNAL_SERVER_ERROR", cause: driverError() });
    expect(isUnexpectedInternalError(wrapped)).toBe(true);
  });

  it("keeps a deliberate INTERNAL_SERVER_ERROR with its own message", () => {
    expect(
      isUnexpectedInternalError(
        new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Could not start checkout." }),
      ),
    ).toBe(false);
    expect(
      isUnexpectedInternalError(
        new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Failed to create organization",
          cause: driverError(),
        }),
      ),
    ).toBe(false);
  });

  it("never touches other codes", () => {
    for (const code of ["BAD_REQUEST", "UNAUTHORIZED", "FORBIDDEN", "NOT_FOUND"] as const) {
      expect(isUnexpectedInternalError(new TRPCError({ code, cause: driverError() }))).toBe(false);
    }
  });
});

describe("clientErrorMessage", () => {
  const wrapped = new TRPCError({ code: "INTERNAL_SERVER_ERROR", cause: driverError() });

  it("masks an unexpected error in production", () => {
    expect(clientErrorMessage(wrapped, true)).toBe(GENERIC_INTERNAL_ERROR_MESSAGE);
  });

  it("shows the raw message in development", () => {
    expect(clientErrorMessage(wrapped, false)).toContain("tenant/user");
  });
});

/** Over HTTP, the way a browser sees it, with the same formatter as the app. */
describe("a tRPC response in production", () => {
  const t = initTRPC.create({
    // What tRPC defaults to under NODE_ENV=production: no stack in responses.
    isDev: false,
    errorFormatter: ({ shape, error }) => ({ ...shape, message: clientErrorMessage(error, true) }),
  });
  const router = t.router({
    crashes: t.procedure.query(() => {
      throw driverError();
    }),
    refuses: t.procedure.query(() => {
      throw new TRPCError({ code: "NOT_FOUND", message: "Event not found" });
    }),
  });
  const call = async (name: string) => {
    const res = await fetchRequestHandler({
      endpoint: "/api/trpc",
      req: new Request(`http://localhost/api/trpc/${name}`),
      router,
      createContext: () => ({}),
    });
    return (await res.json()) as { error: { message: string } };
  };

  it("does not leak a thrown driver error", async () => {
    const body = await call("crashes");
    expect(body.error.message).toBe(GENERIC_INTERNAL_ERROR_MESSAGE);
    expect(JSON.stringify(body)).not.toContain("tenant/user");
  });

  it("keeps a deliberate error's message", async () => {
    expect((await call("refuses")).error.message).toBe("Event not found");
  });

  it("is the formatter the app actually uses", () => {
    const source = fs.readFileSync(path.resolve(__dirname, "../../src/server/api/trpc.ts"), "utf-8");
    expect(source).toMatch(/message:\s*clientErrorMessage\(error, process\.env\.NODE_ENV === "production"\)/);
  });
});
