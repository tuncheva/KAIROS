import { describe, it, expect, vi } from "vitest";

vi.mock("~/env", () => ({ env: { AUTH_SECRET: "x".repeat(32) } }));

const {
  deletableUploadKey,
  fetchableUrl,
  parseUploadThingUrl,
  verifiedStorageKey,
} = await import("~/server/llm/documents/storage");
const { issueUploadReceipt, verifyUploadReceipt, UPLOAD_RECEIPT_TTL_MS } = await import(
  "~/server/llm/documents/uploadReceipt"
);

/**
 * `documents.storage_key` was whatever URL the client sent: the server fetched
 * it (SSRF, readable afterwards through document search) and deleted "its"
 * UploadThing file by the key in the path (anyone's avatar or attachment).
 */
describe("document storage keys", () => {
  it.each([
    ["https://utfs.io/f/abc123_report.pdf", "abc123_report.pdf"],
    ["https://utfs.io/a/app42/abc123", "abc123"],
    ["https://app42.ufs.sh/f/Xy9-k_2", "Xy9-k_2"],
  ])("accepts the UploadThing file URL %s", (raw, key) => {
    expect(parseUploadThingUrl(raw)?.key).toBe(key);
  });

  it.each([
    ["loopback", "http://127.0.0.1:3000/api/secret.txt"],
    ["cloud metadata", "http://169.254.169.254/latest/meta-data/"],
    ["a private host", "https://10.0.0.4/f/abc"],
    ["plain http to UploadThing", "http://utfs.io/f/abc"],
    ["a look-alike host", "https://utfs.io.evil.test/f/abc"],
    ["a suffix trick", "https://evilutfs.io/f/abc"],
    ["credentials in the URL", "https://user:pass@utfs.io/f/abc"],
    ["an explicit port", "https://utfs.io:8443/f/abc"],
    ["another path", "https://utfs.io/api/abc"],
    ["a nested path", "https://app42.ufs.sh/f/a/b"],
    ["traversal in the key", "https://utfs.io/f/..%2F..%2Fetc"],
    ["a file URL", "file:///etc/passwd"],
    ["the seed's demo key", "demo:scripts/demo/festival-brief.pdf"],
  ])("refuses %s", (_what, raw) => {
    expect(parseUploadThingUrl(raw)).toBeNull();
    expect(fetchableUrl(raw)).toBeNull();
  });

  it("drops a query string and fragment before fetching", () => {
    expect(fetchableUrl("https://utfs.io/f/abc?x=1#y")).toBe("https://utfs.io/f/abc");
  });

  it("fetches both verified and unverified uploads", () => {
    const file = parseUploadThingUrl("https://app42.ufs.sh/f/abc")!;
    expect(fetchableUrl(verifiedStorageKey(file))).toBe("https://app42.ufs.sh/f/abc");
    expect(fetchableUrl("https://app42.ufs.sh/f/abc")).toBe("https://app42.ufs.sh/f/abc");
  });

  /**
   * The management API deletes with the app's own credentials, so a key may
   * only be deleted when a receipt proved the caller uploaded it.
   */
  it("deletes from storage only an upload a receipt verified", () => {
    const file = parseUploadThingUrl("https://app42.ufs.sh/f/abc")!;
    expect(deletableUploadKey(verifiedStorageKey(file))).toBe("abc");
    expect(deletableUploadKey("https://app42.ufs.sh/f/abc")).toBeNull();
    expect(deletableUploadKey("https://utfs.io/f/someone-elses-avatar")).toBeNull();
    expect(deletableUploadKey("ut+http://127.0.0.1/f/abc")).toBeNull();
    expect(deletableUploadKey("demo:scripts/demo/festival-brief.pdf")).toBeNull();
  });
});

describe("upload receipts", () => {
  const FILE = {
    key: "abc",
    url: "https://app42.ufs.sh/f/abc",
    size: 1234,
    type: "application/pdf",
  };

  it("round-trips the facts it signed", () => {
    const now = Date.UTC(2026, 11, 27, 10, 0);
    const token = issueUploadReceipt("user-1", FILE, now);

    expect(verifyUploadReceipt(token, "user-1", now + 1000)).toEqual({
      ...FILE,
      userId: "user-1",
      issuedAt: now,
    });
  });

  it("refuses a receipt issued to somebody else", () => {
    const token = issueUploadReceipt("user-1", FILE);
    expect(verifyUploadReceipt(token, "user-2")).toBeNull();
  });

  it("refuses an altered receipt", () => {
    const token = issueUploadReceipt("user-1", FILE);
    const [payload, mac] = token.split(".") as [string, string];
    const forged = Buffer.from(
      Buffer.from(payload, "base64url").toString("utf8").replace("app42", "evil1"),
    ).toString("base64url");

    expect(verifyUploadReceipt(`${forged}.${mac}`, "user-1")).toBeNull();
    expect(verifyUploadReceipt(`${payload}.${mac.slice(0, -2)}xx`, "user-1")).toBeNull();
    expect(verifyUploadReceipt("not-a-receipt", "user-1")).toBeNull();
  });

  it("refuses an expired receipt", () => {
    const now = Date.UTC(2026, 11, 27, 10, 0);
    const token = issueUploadReceipt("user-1", FILE, now);
    expect(verifyUploadReceipt(token, "user-1", now + UPLOAD_RECEIPT_TTL_MS + 1)).toBeNull();
  });
});
