import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { createClient } from "redis";

import { reportRedisErrors } from "../../ws-server/redisClients";

/**
 * The ws-server's Redis clients survive a dropped connection.
 *
 * node-redis emits `error` when the socket closes, and throws it when nothing
 * listens. The ws-server has no `uncaughtException` handler, so one Redis
 * restart stopped the process. A fake Redis on a local port (no network)
 * answers every command with `+OK` and drops the first connection.
 */

type Logger = Parameters<typeof reportRedisErrors>[2];

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function flakyRedis(): Promise<{ url: string; connections: () => number }> {
  let connections = 0;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.on("close", () => sockets.delete(socket));
    socket.on("data", (chunk) => {
      const commands = chunk.toString().match(/\*\d+\r\n/g)?.length ?? 1;
      socket.write("+OK\r\n".repeat(commands));
    });
    // Only the first connection is dropped; the reconnect stays up.
    if (connections === 1) setTimeout(() => socket.destroy(), 150);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  );
  const { port } = server.address() as AddressInfo;
  return { url: `redis://127.0.0.1:${port}`, connections: () => connections };
}

function fakeLogger(): Logger & { warn: ReturnType<typeof vi.fn> } {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Logger & {
    warn: ReturnType<typeof vi.fn>;
  };
}

describe("ws-server Redis clients", () => {
  it("log a dropped connection and reconnect instead of throwing", async () => {
    const redis = await flakyRedis();
    const log = fakeLogger();

    const client = reportRedisErrors(createClient({ url: redis.url }), "pub", log);
    cleanups.push(() => client.disconnect().catch(() => undefined));
    await client.connect();

    // The drop surfaces as an `error` event, which reaches the listener.
    await vi.waitFor(() => expect(log.warn).toHaveBeenCalled(), { timeout: 5_000 });
    expect(log.warn.mock.calls[0]![1]).toMatchObject({ client: "pub" });

    // …and the client comes back by itself.
    await vi.waitFor(
      () => {
        expect(redis.connections()).toBeGreaterThan(1);
        expect(client.isReady).toBe(true);
      },
      { timeout: 5_000 },
    );
  });

  it("are all created through reportRedisErrors in the ws-server", () => {
    // `duplicate()` returns a client without listeners, so each of the three
    // (adapter pub/sub and the app fan-out subscriber) needs its own.
    const source = fs.readFileSync(path.resolve(__dirname, "../../ws-server/index.ts"), "utf-8");
    expect(source.match(/reportRedisErrors\(/g)?.length).toBe(3);
    expect(source).not.toMatch(/=\s*createClient\(/);
    expect(source).not.toMatch(/=\s*pubClient\.duplicate\(\)/);
  });
});
