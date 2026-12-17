import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { type NextRequest } from "next/server";

import { env } from "~/env";
import { appRouter } from "~/server/api/root";
import { isUnexpectedInternalError } from "~/server/api/errorMasking";
import { createTRPCContext } from "~/server/api/trpc";
import { createLogger } from "~/server/logger";

const log = createLogger("trpc");


const createContext = async (req: NextRequest) => {
  return createTRPCContext({
    headers: req.headers,
  });
};

const handler = (req: NextRequest) =>
  fetchRequestHandler({
    endpoint: "/api/trpc",
    req,
    router: appRouter,
    createContext: () => createContext(req),
    // Logged in every environment: in production the client only sees a
    // generic message for an unexpected error, so this log is the one place
    // the original survives.
    onError: ({ path, error }) => {
      if (!isUnexpectedInternalError(error)) {
        if (env.NODE_ENV === "development") {
          console.error(`❌ tRPC failed on ${path ?? "<no-path>"}: ${error.message}`);
        }
        return;
      }
      log.error("unexpected error in procedure", {
        path: path ?? "<no-path>",
        message: error.message,
        stack: error.cause?.stack,
      });
    },
  });

export { handler as GET, handler as POST };
