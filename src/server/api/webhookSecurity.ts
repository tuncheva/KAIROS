/**
 * The parts of the webhook contract that are pure: the signature scheme, and
 * which URLs may be posted to.
 *
 * Split from `webhooks.ts` because that module imports the database client, which
 * reads validated server env at load — so importing it from a unit test costs a
 * live configuration. These two functions are the security-critical half of the
 * feature and the half a receiver has to reimplement, which makes them exactly
 * the code that should be cheap to test.
 */

import "server-only";

import crypto from "node:crypto";
import net from "node:net";

export function generateWebhookSecret(): string {
  return crypto.randomBytes(24).toString("base64url");
}

/**
 * The signature a receiver should verify.
 *
 * Exported and documented because the receiver has to reimplement it: sign
 * `{timestamp}.{body}`, compare in constant time, and reject a timestamp outside
 * your tolerance. Publishing the exact recipe is the difference between a
 * verifiable webhook and a header nobody checks.
 */
export function signPayload(input: {
  secret: string;
  timestamp: number;
  body: string;
}): string {
  return crypto
    .createHmac("sha256", input.secret)
    .update(`${String(input.timestamp)}.${input.body}`, "utf8")
    .digest("hex");
}

/**
 * Is this a URL we are willing to POST to?
 *
 * The check that stops a webhook being an SSRF primitive. A user who can register
 * `http://169.254.169.254/latest/meta-data/` has turned this feature into a way
 * to make the *server* fetch things it can reach and they cannot.
 *
 * Hostname-based: it refuses literal private addresses at registration, where
 * the user can see why. A hostname that *resolves* to a private address is
 * caught at delivery instead — `webhooks.ts` resolves the name, checks every
 * address with `isPublicAddress` and connects only to the address it checked,
 * so a DNS answer that changes between the check and the connection (DNS
 * rebinding) cannot point the request inward.
 */
export function isAllowedWebhookUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }

  // Plaintext HTTP would send the signature and payload in clear.
  if (url.protocol !== "https:") return false;

  // `URL.hostname` keeps the brackets on an IPv6 literal — `[fd00::1]` — so they
  // are stripped before any comparison. Getting this wrong is silent in both
  // directions: the IPv6 rules below never fire, *and* a bare `startsWith("fc")`
  // on the unstripped host would reject a perfectly ordinary hostname like
  // `fc-corp.com`.
  const hostname = url.hostname.toLowerCase();
  const isIpv6Literal = hostname.startsWith("[") && hostname.endsWith("]");
  const host = isIpv6Literal ? hostname.slice(1, -1) : hostname;

  if (host === "localhost" || host.endsWith(".localhost")) return false;
  // The metadata endpoint of every major cloud, and the loopback/link-local
  // ranges generally.
  if (
    host === "169.254.169.254" ||
    host === "metadata.google.internal" ||
    host.endsWith(".internal")
  ) {
    return false;
  }

  // IPv4 literals in private or reserved space.
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    const parts = host.split(".").map(Number);
    const [a, b] = [parts[0] ?? 0, parts[1] ?? 0];
    if (a === 10 || a === 127 || a === 0) return false;
    if (a === 192 && b === 168) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 169 && b === 254) return false;
    if (a >= 224) return false;
  }

  // IPv6 loopback, unspecified, unique-local (fc00::/7) and link-local
  // (fe80::/10). Applied only to an actual IPv6 literal, so a hostname beginning
  // with those letters is unaffected.
  if (isIpv6Literal) {
    if (host === "::1" || host === "::") return false;
    // fc00::/7 covers fc and fd; fe80::/10 in practice starts fe8–feb.
    if (/^f[cd]/.test(host)) return false;
    if (/^fe[89ab]/.test(host)) return false;
    // An IPv4-mapped address is still that address.
    if (host.startsWith("::ffff:")) return false;
  }

  return true;
}

/**
 * Address ranges a webhook must never reach: loopback, private, link-local,
 * carrier-grade NAT, multicast and reserved space, for IPv4 and IPv6.
 */
const NON_PUBLIC = (() => {
  const list = new net.BlockList();
  const v4: [string, number][] = [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.0.0.0", 24],
    ["192.0.2.0", 24],
    ["192.168.0.0", 16],
    ["198.18.0.0", 15],
    ["198.51.100.0", 24],
    ["203.0.113.0", 24],
    ["224.0.0.0", 3],
  ];
  for (const [net4, prefix] of v4) list.addSubnet(net4, prefix, "ipv4");
  const v6: [string, number][] = [
    ["::", 128],
    ["::1", 128],
    ["64:ff9b::", 96],
    ["100::", 64],
    ["2001:db8::", 32],
    ["fc00::", 7],
    ["fe80::", 10],
    ["ff00::", 8],
  ];
  // `::ffff:0:0/96` is deliberately absent: `BlockList` matches IPv4 addresses
  // against IPv4-mapped subnets, so it would block every IPv4 address. Mapped
  // addresses are unwrapped in `isPublicAddress` instead.
  for (const [net6, prefix] of v6) list.addSubnet(net6, prefix, "ipv6");
  return list;
})();

/** Whether a resolved IP address is one a webhook may connect to. */
export function isPublicAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 0) return false;
  if (family === 6) {
    // An IPv4-mapped IPv6 address is that IPv4 address.
    const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address)?.[1];
    if (mapped) return isPublicAddress(mapped);
    const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address);
    if (hex) {
      const hi = parseInt(hex[1]!, 16);
      const lo = parseInt(hex[2]!, 16);
      return isPublicAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
  }
  return !NON_PUBLIC.check(address, family === 4 ? "ipv4" : "ipv6");
}
