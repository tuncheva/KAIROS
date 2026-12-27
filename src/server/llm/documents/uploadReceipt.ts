/**
 * A signed note that an upload finished, for whom, and what arrived.
 *
 * The client uploads a document straight to UploadThing and then registers it
 * with `integration.addDocument`. Between the two steps the server knows nothing
 * the client could not have made up: the URL, the size and the type all used to
 * come from the request, so a caller could register any URL — someone else's
 * avatar included — as "their" document, and deleting it then removed that file
 * from storage.
 *
 * The receipt closes the gap without a table. UploadThing calls the server's
 * `onUploadComplete` with the real file and the uploader's id (set by the
 * route's own middleware, from the session); that callback signs those facts
 * here and returns the token to the uploading client as `serverData.receipt`;
 * `addDocument` verifies it and takes the URL, size and type from the receipt
 * instead of from the request.
 */

import "server-only";

import crypto from "node:crypto";

import { env } from "~/env";

/** Long enough for an upload of many files to register; short enough not to be a credential. */
export const UPLOAD_RECEIPT_TTL_MS = 60 * 60 * 1000;

/** Keeps a receipt's signature apart from every other HMAC over `AUTH_SECRET`. */
const PURPOSE = "kairos.document-upload.v1";

export interface UploadedDocumentFile {
  /** UploadThing's file key. */
  key: string;
  /** The file's URL (`ufsUrl`). */
  url: string;
  size: number;
  type: string;
}

export interface VerifiedUpload extends UploadedDocumentFile {
  userId: string;
  issuedAt: number;
}

interface ReceiptPayload {
  p: typeof PURPOSE;
  uid: string;
  key: string;
  url: string;
  size: number;
  type: string;
  iat: number;
}

function mac(encoded: string): string {
  return crypto.createHmac("sha256", env.AUTH_SECRET).update(encoded).digest("base64url");
}

/** Sign an upload for the user the upload route authenticated. */
export function issueUploadReceipt(
  userId: string,
  file: UploadedDocumentFile,
  now = Date.now(),
): string {
  const payload: ReceiptPayload = {
    p: PURPOSE,
    uid: userId,
    key: file.key,
    url: file.url,
    size: file.size,
    type: file.type,
    iat: now,
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${encoded}.${mac(encoded)}`;
}

/**
 * The upload a receipt vouches for, or null.
 *
 * Null for a forged or altered token, one issued to somebody else, and one past
 * its lifetime. Compared in constant time, over the exact bytes that were
 * signed.
 */
export function verifyUploadReceipt(
  token: string,
  userId: string,
  now = Date.now(),
): VerifiedUpload | null {
  const [encoded, signature, ...rest] = token.split(".");
  if (!encoded || !signature || rest.length > 0) return null;

  const given = Buffer.from(signature);
  const expected = Buffer.from(mac(encoded));
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    return null;
  }

  let payload: Partial<ReceiptPayload>;
  try {
    payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as Partial<ReceiptPayload>;
  } catch {
    return null;
  }

  if (
    payload.p !== PURPOSE ||
    payload.uid !== userId ||
    typeof payload.key !== "string" ||
    typeof payload.url !== "string" ||
    typeof payload.size !== "number" ||
    typeof payload.type !== "string" ||
    typeof payload.iat !== "number"
  ) {
    return null;
  }
  if (now - payload.iat > UPLOAD_RECEIPT_TTL_MS || payload.iat > now + 60_000) {
    return null;
  }

  return {
    userId: payload.uid,
    key: payload.key,
    url: payload.url,
    size: payload.size,
    type: payload.type,
    issuedAt: payload.iat,
  };
}
