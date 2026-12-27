/**
 * Redis clients for the ws-server's multi-instance mode.
 *
 * node-redis turns a dropped connection into an `error` event, and an `error`
 * event with no listener is thrown. This process has no `uncaughtException`
 * handler, so a single Redis restart used to stop the WebSocket server. With a
 * listener, the client logs the error and reconnects on its own.
 */

import type { createLogger } from "./logger";

type Logger = ReturnType<typeof createLogger>;

/** The part of a node-redis client this module relies on. */
export interface ErrorEmitter {
  on(event: "error", listener: (err: unknown) => void): unknown;
}

/**
 * Attach the `error` listener a client must have before it connects, and
 * return the client. Each `duplicate()` is a new client without listeners, so
 * every one of them goes through here.
 */
export function reportRedisErrors<T extends ErrorEmitter>(
  client: T,
  name: string,
  log: Logger,
): T {
  client.on("error", (err: unknown) => {
    log.warn("redis connection error; the client reconnects", { client: name, err });
  });
  return client;
}
