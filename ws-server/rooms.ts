/**
 * Room join / leave handlers for the standalone WS server.
 *
 * Rooms map to KAIROS entities:
 *   user:{userId}         — private inbox (auto-joined, server-only)
 *   org:{organizationId}  — organization-wide events
 *   project:{projectId}   — project-scoped events
 *
 * Authorization is checked against the DB.  Unauthorized attempts
 * hard-disconnect the socket to prevent room-probing.
 */

import type { Socket, DefaultEventsMap } from "socket.io";

import { sql } from "./db";
import { createLogger } from "./logger";
import { projectJoinRoute } from "./projectAccess";

const log = createLogger("ws:rooms");

/**
 * Per-socket data populated by the auth middleware in `index.ts`.
 * Exported so the `Server` instance can be typed with the same shape — otherwise
 * `socket.data` is `any` and every access to it is unchecked.
 */
export interface WsSocketData {
  userId: string;
  sessionId: string;
}

export type AuthSocket = Socket<
  DefaultEventsMap,
  DefaultEventsMap,
  DefaultEventsMap,
  WsSocketData
>;

// ── join:org ─────────────────────────────────────────────────────────

async function handleJoinOrg(socket: AuthSocket, orgId: unknown) {
  if (typeof orgId !== "string" && typeof orgId !== "number") return;
  const organizationId = String(orgId);
  const userId = socket.data.userId;

  try {
    const rows = await sql`
      SELECT 1 FROM organization_members
      WHERE "organization_id" = ${organizationId}
        AND "user_id" = ${userId}
      LIMIT 1
    `;

    if (rows.length === 0) {
      log.warn("join:org denied", { userId, organizationId });
      socket.disconnect(true);
      return;
    }

    void socket.join(`org:${organizationId}`);
    log.debug("join:org ok", { userId, organizationId });
  } catch (err) {
    log.error("join:org failed", { err });
    socket.disconnect(true);
  }
}

// ── join:project ─────────────────────────────────────────────────────

async function handleJoinProject(socket: AuthSocket, projectId: unknown) {
  if (typeof projectId !== "string" && typeof projectId !== "number") return;
  const pid = String(projectId);
  const userId = socket.data.userId;

  try {
    // Owner of a personal project, collaborator, or current member of the
    // project's organization — see `projectAccess.ts`.
    const via = await projectJoinRoute(sql, userId, pid);

    if (!via) {
      log.warn("join:project denied", { userId, projectId: pid });
      socket.disconnect(true);
      return;
    }

    void socket.join(`project:${pid}`);
    log.debug("join:project ok", { userId, projectId: pid, via });
  } catch (err) {
    log.error("join:project failed", { err });
    socket.disconnect(true);
  }
}

// ── join:conversation ────────────────────────────────────────────────

async function handleJoinConversation(
  socket: AuthSocket,
  conversationId: unknown,
) {
  if (
    typeof conversationId !== "string" &&
    typeof conversationId !== "number"
  ) {
    return;
  }

  // Conversation ids are sequential identity columns, so an unauthorized join
  // is trivially enumerable — this must be checked against the DB like org and
  // project joins are, not assumed from the client's behaviour.
  const cid = Number(conversationId);
  if (!Number.isInteger(cid) || cid <= 0) return;

  const userId = socket.data.userId;

  try {
    const rows = await sql`
      SELECT 1 FROM direct_conversations
      WHERE id = ${cid}
        AND ("user_one_id" = ${userId} OR "user_two_id" = ${userId})
      LIMIT 1
    `;

    if (rows.length === 0) {
      log.warn("join:conversation denied", { userId, conversationId: cid });
      socket.disconnect(true);
      return;
    }

    void socket.join(`conversation:${cid}`);
    log.debug("join:conversation ok", { userId, conversationId: cid });
  } catch (err) {
    log.error("join:conversation failed", { err });
    socket.disconnect(true);
  }
}

// ── join:events (public feed) ────────────────────────────────────────

/**
 * The public events feed.
 *
 * No membership check, deliberately: events are public content — region-scoped,
 * with no organization — and `event.getFeed` is a `publicProcedure`. This
 * room exists for scope, not secrecy: it replaces an `io.emit` that woke every
 * connected socket in the system whenever any event changed.
 *
 * Anything carrying an authorization decision belongs in one of the handlers above,
 * which query the database before joining.
 */
function handleJoinEvents(socket: AuthSocket) {
  void socket.join(EVENTS_FEED_ROOM);
}

function handleLeaveEvents(socket: AuthSocket) {
  void socket.leave(EVENTS_FEED_ROOM);
}

// ── leave handlers ───────────────────────────────────────────────────

function handleLeaveOrg(socket: AuthSocket, orgId: unknown) {
  if (typeof orgId !== "string" && typeof orgId !== "number") return;
  void socket.leave(`org:${String(orgId)}`);
}

function handleLeaveProject(socket: AuthSocket, projectId: unknown) {
  if (typeof projectId !== "string" && typeof projectId !== "number") return;
  void socket.leave(`project:${String(projectId)}`);
}

// ── register all room handlers on a socket ───────────────────────────

/**
 * Must match the room the app publishes to — `publishEventsFeedEvent` in
 * `src/server/redis/publisher.ts` uses the "feed" scope with id "events", and the
 * subscriber maps channel `ws:feed:events` to room `feed:events`.
 */
const EVENTS_FEED_ROOM = "feed:events";

export function registerRoomHandlers(socket: AuthSocket) {
  socket.on("join:events", () => handleJoinEvents(socket));
  socket.on("leave:events", () => handleLeaveEvents(socket));
  socket.on("join:org", (orgId: unknown) => void handleJoinOrg(socket, orgId));
  socket.on("leave:org", (orgId: unknown) => handleLeaveOrg(socket, orgId));
  socket.on(
    "join:project",
    (projectId: unknown) => void handleJoinProject(socket, projectId),
  );
  socket.on("leave:project", (projectId: unknown) =>
    handleLeaveProject(socket, projectId),
  );

  // Conversation rooms — participant membership is verified against the DB,
  // exactly like org and project joins. Message bodies are broadcast to these
  // rooms, so an unchecked join leaks private direct messages.
  socket.on(
    "join:conversation",
    (conversationId: unknown) => void handleJoinConversation(socket, conversationId),
  );
  socket.on("leave:conversation", (conversationId: unknown) => {
    if (
      typeof conversationId !== "number" &&
      typeof conversationId !== "string"
    )
      return;
    void socket.leave(`conversation:${String(conversationId)}`);
  });

  // Typing indicator relay
  socket.on("message:typing", (data: unknown) => {
    if (
      typeof data !== "object" ||
      data === null ||
      typeof (data as Record<string, unknown>).conversationId === "undefined"
    )
      return;

    const { conversationId, isTyping } = data as {
      conversationId: number | string;
      isTyping: boolean;
    };

    // Only relay into rooms this socket has actually been authorized into by
    // `join:conversation`; otherwise any client could spoof presence in any
    // conversation it can name.
    const room = `conversation:${String(conversationId)}`;
    if (!socket.rooms.has(room)) return;

    socket
      .to(room)
      .emit("message:typing", {
        userId: socket.data.userId,
        isTyping: !!isTyping,
      });
  });
}
