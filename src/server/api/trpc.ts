/**
 * YOU PROBABLY DON'T NEED TO EDIT THIS FILE, UNLESS:
 * 1. You want to modify request context (see Part 1).
 * 2. You want to create a new middleware or type of procedure (see Part 3).
 *
 * TL;DR - This is where all the tRPC server stuff is created and plugged in. The pieces you will
 * need to use are documented accordingly near the end.
 */

import "server-only";

import { initTRPC, TRPCError } from "@trpc/server";
import type { inferAsyncReturnType } from "@trpc/server";
import superjson from "superjson";
import { ZodError } from "zod";

import { verifyApiKey } from "~/server/api/apiKeys";
import { enforceApiKeyLimits } from "~/server/api/apiKeyGuard";
import { entitlementsForUser } from "~/server/billing/entitlements";
import { appCodeOf } from "~/server/api/appError";
import { clientErrorMessage } from "~/server/api/errorMasking";
import { auth } from "~/server/auth";
import { db } from "~/server/db";
import { createLogger } from "~/server/logger";

const log = createLogger("trpc");

/**
 * 1. CONTEXT
 *
 * This section defines the "contexts" that are available in the backend API.
 *
 * These allow you to access things when processing a request, like the database, the session, etc.
 *
 * This helper generates the "internals" for a tRPC context. The API handler and RSC clients each
 * wrap this and provides the required context.
 *
 * @see https://trpc.io/docs/server/context
 */
export const createTRPCContext = async (opts: { headers: Headers }) => {
  const session = await auth();

  // An API key stands in for a cookie session, and only when there is no cookie.
  //
  // Two properties make this safe to bolt on here rather than in every procedure:
  //
  // 1. **The session shape is identical.** A key resolves to the same
  //    `{ user: { id } }` a browser would carry, so every `protectedProcedure`,
  //    every `assertProjectAccess` and every ownership `where` clause applies
  //    unchanged. A key grants what its owner has and nothing more.
  // 2. **A cookie always wins.** If both are present the cookie is used, so a
  //    stray header cannot escalate or impersonate inside a signed-in browser.
  //
  // `apiKeyId` is carried on the context so `protectedProcedure` can apply the
  // key's own limits — blocked procedures, the plan check and a per-key rate
  // limit, see `~/server/api/apiKeyGuard`.
  if (!session?.user?.id) {
    const keyed = await verifyApiKey(bearerFrom(opts.headers));
    if (keyed) {
      return {
        db,
        apiKeyId: keyed.keyId,
        session: {
          user: { id: keyed.userId, name: null, email: null, image: null },
          // Nominal, and never read for authorization — the key's own
          // `revokedAt` is what expiry means here.
          expires: new Date(Date.now() + 60_000).toISOString(),
        },
        ...opts,
      };
    }
  }

  return {
    db,
    apiKeyId: null as number | null,
    session,
    ...opts,
  };
};

/**
 * Read a key from the request.
 *
 * `Authorization: Bearer <key>` is the form every client already knows. The
 * bespoke `x-api-key` header is also accepted because it survives proxies that
 * strip `Authorization`, which is common enough to be worth two lines.
 */
function bearerFrom(headers: Headers): string | null {
  const auth = headers.get("authorization");
  if (auth?.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  return headers.get("x-api-key");
}

export type TRPCContext = inferAsyncReturnType<typeof createTRPCContext>;

/**
 * 2. INITIALIZATION
 *
 * This is where the tRPC API is initialized, connecting the context and transformer. We also parse
 * ZodErrors so that you get typesafety on the frontend if your procedure fails due to validation
 * errors on the backend.
 */
const t = initTRPC.context<typeof createTRPCContext>().create({
  transformer: superjson,
  errorFormatter({ shape, error }) {
    return {
      ...shape,
      // Unexpected exceptions (driver errors, bugs) reach the browser as a
      // generic message in production; see `~/server/api/errorMasking`.
      message: clientErrorMessage(error, process.env.NODE_ENV === "production"),
      data: {
        ...shape.data,
        zodError:
          error.cause instanceof ZodError ? error.cause.flatten() : null,
        // A stable code for refusals the client translates (`~/lib/agentActionErrors`).
        appCode: appCodeOf(error),
      },
    };
  },
});

/**
 * Create a server-side caller.
 *
 * @see https://trpc.io/docs/server/server-side-calls
 */
export const createCallerFactory = t.createCallerFactory;

/**
 * 3. ROUTER & PROCEDURE (THE IMPORTANT BIT)
 *
 * These are the pieces you use to build your tRPC API. You should import these a lot in the
 * "/src/server/api/routers" directory.
 */

/**
 * This is how you create new routers and sub-routers in your tRPC API.
 *
 * @see https://trpc.io/docs/router
 */
export const createTRPCRouter = t.router;

/**
 * Middleware for timing procedure execution and adding an artificial delay in development.
 *
 * You can remove this if you don't like it, but it can help catch unwanted waterfalls by simulating
 * network latency that would occur in production but not in local development.
 */
const timingMiddleware = t.middleware(async ({ next, path }) => {
  const start = Date.now();

  if (t._config.isDev) {
    // artificial delay in dev
    const waitMs = Math.floor(Math.random() * 400) + 100;
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }

  const result = await next();

  const end = Date.now();
  if (t._config.isDev) {
    log.debug("procedure timing", { path, ms: end - start });
  }

  return result;
});

/**
 * Public (unauthenticated) procedure
 *
 * This is the base piece you use to build new queries and mutations on your tRPC API. It does not
 * guarantee that a user querying is authorized, but you can still access user session data if they
 * are logged in.
 */
export const publicProcedure = t.procedure.use(timingMiddleware);

/**
 * Protected (authenticated) procedure
 *
 * If you want a query or mutation to ONLY be accessible to logged in users, use this. It verifies
 * the session is valid and guarantees `ctx.session.user` is not null.
 *
 * @see https://trpc.io/docs/procedures
 */
export const protectedProcedure = t.procedure
  .use(timingMiddleware)
  .use(async ({ ctx, next, path }) => {
    if (!ctx.session?.user) {
      throw new TRPCError({ code: "UNAUTHORIZED" });
    }

    // A key stands in for a signed-in user only within limits; see
    // `~/server/api/apiKeyGuard`.
    const userId = ctx.session.user.id;
    if (ctx.apiKeyId != null) {
      await enforceApiKeyLimits({
        path,
        apiKeyId: ctx.apiKeyId,
        hasApiAccess: async () => (await entitlementsForUser(userId)).apiAccess,
      });
    }

    return next({
      ctx: {
        // infers the `session` as non-nullable
        session: { ...ctx.session, user: ctx.session.user },
      },
    });
  });
