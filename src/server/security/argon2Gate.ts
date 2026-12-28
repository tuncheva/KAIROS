/**
 * A process-wide cap on concurrent Argon2 work.
 *
 * Every note-password hash or verify runs Argon2id with `memoryCost: 65536`, i.e.
 * 64 MB each. A rate limiter bounds how many attempts one caller gets per window,
 * but not how many run at the same moment: a signed-in user firing a burst of
 * parallel requests at their own locked note would otherwise allocate 64 MB per
 * request and can exhaust the server's memory. Work past the cap waits its turn
 * instead, so the worst case is `MAX_ARGON2_CONCURRENCY × 64 MB`.
 */

export const MAX_ARGON2_CONCURRENCY = 2;

let active = 0;
const waiting: (() => void)[] = [];

/** How many Argon2 jobs are running right now (for tests and diagnostics). */
export function argon2Active(): number {
  return active;
}

/** Run `fn` once a slot is free; the slot is released however `fn` ends. */
export async function withArgon2Slot<T>(fn: () => Promise<T>): Promise<T> {
  if (active >= MAX_ARGON2_CONCURRENCY) {
    await new Promise<void>((resolve) => waiting.push(resolve));
  } else {
    active++;
  }
  try {
    return await fn();
  } finally {
    const next = waiting.shift();
    // Hand the slot straight to the next waiter, so `active` never dips and a
    // fresh caller cannot overtake the queue.
    if (next) next();
    else active--;
  }
}
