/**
 * The numbers the Security page states, in one place.
 *
 * Each mirrors a constant in the module that enforces it; those constants are
 * private to their modules, so tests/pages/securityPage.test.tsx reads the
 * source of each and fails when the two drift apart. The page must never
 * promise more than the code does.
 */

/** `MAX_AUTH_ATTEMPTS` in `~/server/security/authRateLimit`. */
export const SIGN_IN_ATTEMPTS = 5;

/** `AUTH_WINDOW_MS` in `~/server/security/authRateLimit`, in minutes. */
export const SIGN_IN_WINDOW_MINUTES = 15;

/** `PBKDF2_ITERATIONS_V2` in `~/server/security/encryption`. */
export const NOTE_KEY_ITERATIONS = 210_000;
