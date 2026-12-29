/**
 * What a note password may be: at least four digits, and nothing else.
 *
 * Shared by the router, which refuses anything else when a password is *set*,
 * and by the fields that set one, which drop non-digits as they are typed so
 * the refusal is never what a user actually sees. Checking a password — unlock,
 * remove — is deliberately left unconstrained: notes locked before this rule
 * existed may have letters in theirs, and they must still open.
 */

/** Shortest new note password: three digits would be a thousand guesses. */
export const NOTE_PASSWORD_MIN_LENGTH = 4;

export const NOTE_PASSWORD_PATTERN = new RegExp(`^\\d{${NOTE_PASSWORD_MIN_LENGTH},}$`);

export const NOTE_PASSWORD_MESSAGE = `Note passwords must be at least ${NOTE_PASSWORD_MIN_LENGTH} digits and contain only numbers.`;

/** The input as a note password field keeps it: every non-digit dropped. */
export function toNotePassword(input: string): string {
  return input.replace(/\D/g, "");
}

/**
 * Whether a failed call was the server refusing a new note password.
 *
 * The router answers with `NOTE_PASSWORD_MESSAGE`, in English, as a Zod
 * error; the fields catch the case before sending, but a refusal that still
 * gets through is said in the user's language, not as that sentence.
 */
export function isNotePasswordRefusal(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const data = (err as { data?: { zodError?: unknown } | null }).data;
  const fieldErrors = (data?.zodError as { fieldErrors?: Record<string, unknown> } | null | undefined)
    ?.fieldErrors;
  if (fieldErrors) {
    for (const list of Object.values(fieldErrors)) {
      if (Array.isArray(list) && list.includes(NOTE_PASSWORD_MESSAGE)) return true;
    }
  }
  const message = (err as { message?: unknown }).message;
  return typeof message === "string" && message.includes(NOTE_PASSWORD_MESSAGE);
}
