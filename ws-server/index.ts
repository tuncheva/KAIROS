/**
 * Standalone Socket.IO server for KAIROS.
 *
 * Runs as a separate process from Next.js.  Communicates with the
 * Next.js app via an HTTP internal-emit fallback (dev) or Redis
 * pub/sub (production with REDIS_NATIVE_URL).
 *
 * Usage:
 *   dev:  pnpm ws:dev          (tsx watch ws-server/index.ts)
 *   prod: node --import tsx ws-server/index.ts
 */

import { createServer } from "node:http";
import { Server, type DefaultEventsMap } from "socket.io";
import { verifyWsTicket } from "./auth";
import { registerRoomHandlers, type WsSocketData } from "./rooms";
import { snapshotFor, trackConnect, trackDisconnect } from "./presence";
import { createPresenceAudience } from "./audience";
import { sql } from "./db";
import { createLogger } from "./logger";
import { reportRedisErrors, type ErrorEmitter } from "./redisClients";
import { startScheduler } from "./scheduler";

const log = createLogger("ws");

const WS_PORT = parseInt(process.env.WS_PORT ?? "3001", 10);
const WS_SECRET = process.env.WS_SECRET;
const REDIS_NATIVE_URL = process.env.REDIS_NATIVE_URL;
const CORS_ORIGIN =
  process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000";

const presenceAudience = createPresenceAudience(sql);

// ── fatal checks ─────────────────────────────────────────────────────

if (!WS_SECRET || WS_SECRET.length < 32) {
  log.error("FATAL: WS_SECRET missing or too short (min 32 chars)");
  process.exit(1);
}

// ── HTTP server + health endpoint ────────────────────────────────────

const httpServer = createServer((req, res) => {
  // Health check
  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", uptime: process.uptime() }));
    return;
  }

  // Internal emit endpoint (dev fallback — not callable by browser)
  if (req.method === "POST" && req.url === "/internal/emit") {
    const authHeader = req.headers["x-ws-secret"];
    if (authHeader !== WS_SECRET) {
      res.writeHead(401);
      res.end("Unauthorized");
      return;
    }

    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString();
    });
    req.on("end", () => {
      try {
        const { room, event, payload } = JSON.parse(body) as {
          room: string;
          event: string;
          payload: unknown;
        };
        if (room === "__broadcast__") {
          io.emit(event, payload);
        } else {
          io.to(room).emit(event, payload);
        }
        res.writeHead(200);
        res.end("OK");
      } catch {
        res.writeHead(400);
        res.end("Bad Request");
      }
    });
    return;
  }

  res.writeHead(404);
  res.end("Not Found");
});

// ── Socket.IO server ─────────────────────────────────────────────────

// Typed with WsSocketData so `socket.data` is checked rather than `any`.
const io = new Server<
  DefaultEventsMap,
  DefaultEventsMap,
  DefaultEventsMap,
  WsSocketData
>(httpServer, {
  cors: {
    origin: CORS_ORIGIN,
    credentials: true,
  },
  transports: ["websocket", "polling"],
  pingInterval: 25_000,
  pingTimeout: 20_000,
});

// ── Optional Redis peer-dependency shapes ────────────────────────────

/** Minimal structural types for the optional `redis` / redis-adapter packages. */
interface RedisClientLike extends ErrorEmitter {
  connect: () => Promise<unknown>;
  duplicate: () => RedisClientLike;
  pSubscribe: (
    pattern: string,
    listener: (message: string, channel: string) => void,
  ) => Promise<unknown>;
}

interface RedisModuleLike {
  createClient: (options: { url: string }) => RedisClientLike;
}

interface RedisAdapterModuleLike {
  createAdapter: (
    pubClient: RedisClientLike,
    subClient: RedisClientLike,
  ) => Parameters<typeof io.adapter>[0];
}

// ── Optional Redis adapter (multi-instance) ──────────────────────────

if (REDIS_NATIVE_URL) {
  void (async () => {
    try {
      // Both packages are optional: declared in `optionalDependencies`, so a
      // `pnpm install --no-optional` or a failed optional build leaves them
      // absent and these imports throw at runtime. The catch below handles that.
      //
      // They used to carry `@ts-expect-error` because nothing declared them at
      // all, so the specifiers did not resolve. Now that they are declared the
      // types resolve, and the directives would themselves be errors. Each result
      // is still absorbed into `unknown` and cast once against a declared shape,
      // to keep the optional packages' own types off the public surface here.
      const redisMod: unknown = await import("redis");
      const { createClient } = redisMod as RedisModuleLike;
      const adapterMod: unknown = await import("@socket.io/redis-adapter");
      const { createAdapter } = adapterMod as RedisAdapterModuleLike;

      // A client without an `error` listener throws on a dropped connection,
      // which stopped this process; see `redisClients.ts`.
      const pubClient = reportRedisErrors(createClient({ url: REDIS_NATIVE_URL }), "pub", log);
      const subClient = reportRedisErrors(pubClient.duplicate(), "sub", log);
      await Promise.all([pubClient.connect(), subClient.connect()]);

      io.adapter(createAdapter(pubClient, subClient));
      log.info("redis adapter enabled for multi-instance scaling");

      // App-level Redis subscriber for app->WS fanout
      const appSubClient = reportRedisErrors(pubClient.duplicate(), "app-sub", log);
      await appSubClient.connect();
      await appSubClient.pSubscribe("ws:*", (message: string, channel: string) => {
        try {
          const parsed = JSON.parse(message) as {
            event: string;
            payload: unknown;
          };
          // Channel is "ws:user:123" -> room is "user:123"
          const firstColon = channel.indexOf(":");
          const room = channel.slice(firstColon + 1);
          io.to(room).emit(parsed.event, parsed.payload);
        } catch (err) {
          log.error("redis message parse failed", { err, channel });
        }
      });
      log.info("subscribed to ws:* channels via redis");
    } catch (err) {
      log.error("failed to set up redis adapter", { err });
      log.warn("running in single-instance mode (no redis)");
    }
  })();
} else {
  log.warn(
    "REDIS_NATIVE_URL not set; single-instance mode using the HTTP /internal/emit fallback",
  );
}

// ── Auth middleware (HMAC ticket verification) ───────────────────────

io.use((socket, next) => {
  const token = socket.handshake.auth?.token as string | undefined;
  if (!token) {
    return next(new Error("WS_UNAUTHORIZED"));
  }

  const payload = verifyWsTicket(token, WS_SECRET);
  if (!payload) {
    return next(new Error("WS_UNAUTHORIZED"));
  }

  socket.data.userId = payload.userId;
  socket.data.sessionId = payload.sessionId;
  next();
});

// ── Connection handler ───────────────────────────────────────────────

io.on("connection", (socket) => {
  const userId = socket.data.userId;
  if (!userId) {
    socket.disconnect(true);
    return;
  }

  log.debug("client connected", { userId, socketId: socket.id });

  // Auto-join private room
  void socket.join(`user:${userId}`);

  // Register room join/leave handlers (org, project, conversation, typing)
  registerRoomHandlers(socket);

  void trackConnect(io, userId, presenceAudience);

  /* A client that has just connected has missed every presence broadcast that
     came before it, so it asks for the current picture once on mount rather
     than starting blank and filling in only as people come and go. It hears
     only about the people it may see — see `audience.ts`. */
  socket.on("presence:query", () => {
    void snapshotFor(userId, presenceAudience).then((userIds) => {
      socket.emit("presence:snapshot", { userIds });
    });
  });

  socket.on("disconnect", (reason: string) => {
    log.debug("client disconnected", { userId, reason });
    trackDisconnect(io, userId);
  });
});

// ── Start ────────────────────────────────────────────────────────────

httpServer.listen(WS_PORT, () => {
  log.info("websocket server listening", { port: WS_PORT, corsOrigin: CORS_ORIGIN });

  // B-0: this is the only long-lived process in the deployment, so the clock for
  // proactive AI lives here. It calls into the Next.js app rather than running
  // the agents itself — see ws-server/scheduler.ts.
  const stopScheduler = startScheduler();

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      stopScheduler();
      httpServer.close(() => process.exit(0));
    });
  }
});
