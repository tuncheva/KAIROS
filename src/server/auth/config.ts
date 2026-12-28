import "server-only";

import { DrizzleAdapter } from "@auth/drizzle-adapter";
import { type DefaultSession, type NextAuthConfig } from "next-auth";
import { CredentialsSignin } from "next-auth";
import Google from "next-auth/providers/google";
import { currentSessionVersion, sessionVersionIsCurrent } from "./sessionVersion";
import MicrosoftEntraID from "next-auth/providers/microsoft-entra-id";
import Credentials from "next-auth/providers/credentials";
import { cookies } from "next/headers";
import { env } from "~/env"
import { and, eq, isNull } from "drizzle-orm";
import * as argon2 from "argon2";
import { decodeAccountSwitchCookie, getCookieFromHeader, ACCOUNT_SWITCH_COOKIE } from "~/server/security/accountSwitch";
import {
  checkAuthRateLimit,
  clearAuthAttempts,
  createAuthRateLimitKey,
  recordAuthFailure,
} from "~/server/security/authRateLimit";

/**
 * Best-effort client IP for rate limiting.
 *
 * Trusts `x-forwarded-for` / `x-real-ip`, which is only meaningful when the app
 * sits behind a proxy that sets them; a client can otherwise spoof the header.
 * That's acceptable here because the per-email limit is the real guard and this
 * is a second axis, but it does mean the IP limit should not be relied on alone.
 */


import { getClientIp } from "~/server/http/clientIp";
import { createLogger } from "~/server/logger";
import {
  issueTwoFactorChallenge,
  redeemTwoFactorChallenge,
} from "~/server/auth/twoFactor";
import { sendTwoFactorSignIn } from "~/server/email/email";

const log = createLogger("auth");
import { db } from "~/server/db";
import {
  accounts,
  sessions,
  users,
  verificationCodes,
  verificationTokens,
} from "~/server/db/schema";


/**
 * Failed sign-ins before the account is locked, and for how long.
 *
 * Higher than the 5-attempt sliding window on purpose: the window handles bursts,
 * while this is the backstop for attempts spread out over hours or across deploys.
 * Set too low, a forgetful user locks themselves out of their own account.
 */
/**
 * The two refusals a user can actually do something about.
 *
 * Every other failure stays a bare `null`, which Auth.js reports as the
 * generic `CredentialsSignin` — a wrong password and an address with no
 * account must remain indistinguishable. These two do not: one asks the user
 * to confirm their email (and offers to send it again), the other says how
 * long the lockout has left. Without them `SignInModal` collapsed all four
 * outcomes to "invalid credentials", which for an unverified account is a dead
 * end with no way out of it.
 *
 * `code` reaches the browser, so neither string carries anything the caller
 * has not already proven they know.
 */
/** How long a session lasts without being used. */
export const SESSION_MAX_AGE_SECONDS = 14 * 24 * 60 * 60;

export const SIGN_IN_UNVERIFIED = "EMAIL_UNVERIFIED";
export const SIGN_IN_LOCKED = "ACCOUNT_LOCKED";

/**
 * The password was right and the account has two-step sign-in on.
 *
 * Carries the challenge secret after the colon: the browser needs it to finish
 * with the `two-factor` provider, and the only party that receives it is the
 * one that just proved the password.
 */
export const SIGN_IN_TWO_FACTOR = "TWO_FACTOR_REQUIRED";
/** The password was right but the sign-in email could not be sent. */
export const SIGN_IN_TWO_FACTOR_UNSENT = "TWO_FACTOR_UNSENT";
/** The password was right, but too many sign-in emails were asked for. */
export const SIGN_IN_TWO_FACTOR_THROTTLED = "TWO_FACTOR_THROTTLED";
/**
 * The second step failed. The reason follows the colon; the caller holds the
 * challenge secret, so it already knows the account and the password.
 */
export const SIGN_IN_TWO_FACTOR_FAILED = "TWO_FACTOR_FAILED";
/**
 * Account switch refused because the target needs its second factor. The
 * switcher answers by sending the user through the full sign-in.
 */
export const SIGN_IN_FULL_SIGN_IN = "FULL_SIGN_IN_REQUIRED";

class SignInRefused extends CredentialsSignin {
  constructor(public code: string) {
    super(code);
  }
}

const MAX_LOGIN_FAILURES = 10;
const LOGIN_LOCKOUT_MS = 15 * 60 * 1000;

/**
 * Microsoft sign-in is optional: without both keys the provider is not
 * registered at all, rather than registered with an undefined client id that
 * fails only once someone clicks it.
 */
export const isMicrosoftSignInEnabled = Boolean(
  env.AUTH_MICROSOFT_ID && env.AUTH_MICROSOFT_SECRET,
);

/**
 * The tenant id every personal Microsoft account (outlook.com, hotmail.com,
 * live.com) signs in under. Microsoft owns those mailboxes, so the address on
 * such a token is proven. Not a secret, and not a client id.
 */
const MICROSOFT_CONSUMER_TENANT = "9188040d-6c67-4c5b-b112-36a304b66dad";

/**
 * Whether the provider proves the signed-in person owns the address.
 *
 * Google sends `email_verified` (a boolean; some providers send the string).
 * Entra on the `common` tenant sends no such claim, and a work tenant's admin
 * can put any address on a user — so an Entra address counts only from a
 * personal account, or when Entra marks the domain as verified by the tenant
 * (`xms_edov`, an optional claim that has to be enabled on the app
 * registration).
 */
function providerProvesEmail(provider: string | undefined, profile: unknown): boolean {
  const claims = (profile ?? {}) as {
    email_verified?: unknown;
    tid?: unknown;
    xms_edov?: unknown;
  };
  if (provider === "microsoft-entra-id") {
    return claims.tid === MICROSOFT_CONSUMER_TENANT || claims.xms_edov === true;
  }
  return claims.email_verified === true || claims.email_verified === "true";
}

declare module "next-auth" {
  interface Session extends DefaultSession {
    user: {
      id: string;
    
    } & DefaultSession["user"];
  }
}


export const authConfig = {
  secret: env.AUTH_SECRET,
  trustHost: true,


  session: {
    strategy: "jwt" as const,
    // Two weeks rather than NextAuth's default of thirty days. Sliding: an
    // active session is re-issued as it is used.
    maxAge: SESSION_MAX_AGE_SECONDS,
  },
  
  providers: [
    Google({
      clientId: env.AUTH_GOOGLE_ID,
      clientSecret: env.AUTH_GOOGLE_SECRET,
      // Use state-based CSRF instead of PKCE to avoid cookie-parsing issues
      // (InvalidCheck: pkceCodeVerifier) in dev / cross-browser scenarios.
      checks: ["state"],
      // Allow linking Google OAuth to an existing credentials account with the
      // same email. Without this, browsers that partition cookies differently
      // (e.g. Edge) throw OAuthAccountNotLinked when a user has both a
      // credentials account and attempts Google sign-in with the same email.
      allowDangerousEmailAccountLinking: true,
    }),
    ...(isMicrosoftSignInEnabled
      ? [
          MicrosoftEntraID({
            clientId: env.AUTH_MICROSOFT_ID,
            clientSecret: env.AUTH_MICROSOFT_SECRET,
            // Use "common" tenant to allow personal MS accounts + work/school accounts
            issuer: "https://login.microsoftonline.com/common/v2.0",
            authorization: {
              params: {
                scope: "openid profile email User.Read",
              },
            },
            checks: ["state"],
            allowDangerousEmailAccountLinking: true,
            // The default profile fetches the Graph photo and returns it as a
            // base64 data URL, which then rides in the JWT cookie on every
            // request — large enough to push it past the browser's cookie limit.
            profile(profile) {
              return {
                id: profile.sub,
                name: profile.name ?? null,
                email: profile.email ?? null,
                image: null,
              };
            },
          }),
        ]
      : []),
    Credentials({
      id: "account-switch",
      name: "account-switch",
      credentials: {
        userId: { label: "User ID", type: "text" },
        password: { label: "Password", type: "password" },
      },
      /**
       * Switch to another account that has signed in on this browser.
       *
       * This used to accept a bare `userId` and hand back a full session — a
       * password-free login whose only credential was a cookie that survived
       * sign-out. Anyone with access to the browser profile could enumerate
       * previous users and become any of them. A Google-style switcher is only
       * safe with the re-authentication step, so that step is now mandatory:
       *
       *   1. the cookie must still list the target, un-expired (the cookie is
       *      HMAC-signed, so it establishes *which* accounts may be offered — it
       *      is not by itself authorization to enter one);
       *   2. the caller must present that account's password.
       *
       * Accounts with no password (OAuth-only) cannot re-authenticate here at
       * all and are refused, which sends the UI down the full sign-out and
       * sign-in path — a fresh OAuth round-trip, which is the equivalent proof.
       */
      async authorize(credentials, request) {
        const userId = credentials?.userId;
        const password = credentials?.password;
        if (typeof userId !== "string" || !userId) {
          return null;
        }
        if (typeof password !== "string" || password.length === 0) {
          return null;
        }

        if (!env.AUTH_SECRET) {
          return null;
        }

        const cookieHeader = request.headers.get("cookie");
        const cookieValue = getCookieFromHeader(cookieHeader, ACCOUNT_SWITCH_COOKIE);
        const accountsFromCookie = decodeAccountSwitchCookie(cookieValue, env.AUTH_SECRET);
        const allowed = accountsFromCookie.some((a) => a.userId === userId);
        if (!allowed) {
          return null;
        }

        // Same limiter as sign-in. Without it this endpoint would be a quieter
        // way to brute-force a password: the attacker already knows the userId is
        // valid, and each attempt costs the server 64MB of Argon2.
        const userKey = createAuthRateLimitKey("account_switch", userId);
        const ipKey = createAuthRateLimitKey(
          "account_switch_ip",
          getClientIp(request),
        );
        const [userBudget, ipBudget] = await Promise.all([
          checkAuthRateLimit(userKey),
          checkAuthRateLimit(ipKey),
        ]);
        if (!userBudget.allowed || !ipBudget.allowed) {
          return null;
        }

        const user = await db.query.users.findFirst({
          where: eq(users.id, userId),
        });

        if (!user?.password) {
          // No stored password: either the row is gone or this is an OAuth-only
          // account. Either way there is nothing to verify against here.
          await Promise.all([
            recordAuthFailure(userKey),
            recordAuthFailure(ipKey),
          ]);
          return null;
        }

        const valid = await argon2.verify(user.password, password);
        if (!valid) {
          await Promise.all([
            recordAuthFailure(userKey),
            recordAuthFailure(ipKey),
          ]);
          return null;
        }

        await Promise.all([
          clearAuthAttempts(userKey),
          clearAuthAttempts(ipKey),
        ]);

        // A password alone must not open an account that asked for two steps,
        // and this provider is a password-only door. Refused *after* the
        // password check, so the answer only reaches someone who knows it.
        if (user.twoFactorEnabled) {
          throw new SignInRefused(SIGN_IN_FULL_SIGN_IN);
        }

        return {
          id: user.id,
          email: user.email,
          name: user.name,
          image: user.image,
        };
      },
    }),
    Credentials({
      name: "credentials",
      credentials: {
        email: { label: "Email", type: "email" },
        password: { label: "Password", type: "password" }
      },
      async authorize(credentials, request) {
        if (!credentials?.email || !credentials?.password) {
          return null;
        }

        const email = (credentials.email as string).toLowerCase();

        // Brute-force protection. Sign-in does not go through tRPC, so the
        // limiter guarding the auth router never covered this path: password
        // guessing here was completely unbounded. Each attempt also runs Argon2id
        // at 64MB, so an unthrottled flood is a memory-exhaustion vector as much
        // as a credential-stuffing one.
        //
        // Limited on two axes so that neither a single account nor a single
        // source can be hammered. Only failures count (see recordAuthFailure).
        const emailKey = createAuthRateLimitKey("login", email);
        const ipKey = createAuthRateLimitKey("login_ip", getClientIp(request));

        const [emailBudget, ipBudget] = await Promise.all([
          checkAuthRateLimit(emailKey),
          checkAuthRateLimit(ipKey),
        ]);

        if (!emailBudget.allowed || !ipBudget.allowed) {
          // Deliberately the same generic failure as a wrong password: telling a
          // caller they've been throttled confirms the account exists.
          log.warn("sign-in throttled", { email });
          return null;
        }

        const user = await db.query.users.findFirst({
          where: eq(users.email, email),
        });

        if (!user?.password) {
          // Count misses too, so the endpoint can't be used to enumerate which
          // addresses have credentials accounts.
          await Promise.all([
            recordAuthFailure(emailKey),
            recordAuthFailure(ipKey),
          ]);
          return null;
        }

        // Durable lockout, on top of the in-memory window above. Without this a
        // restart or a second instance resets the attacker's budget; the columns
        // do not. Mirrors the reset-PIN lockout in `note.resetPasswordWithPin`.
        //
        // Noted here, acted on *after* the password check. Refusing early is
        // cheaper, but it means a passer-by can learn an address has an account
        // by making five bad guesses and watching the message change. Telling
        // someone who already supplied the right password that they are locked
        // out reveals nothing they did not know, and it is the only way out of
        // the dead end where a legitimate user is told, forever, that their
        // correct password is wrong. The in-memory window limiter above still
        // caps how often this path can be reached at all.
        const now = new Date();
        const lockedUntil =
          user.loginLockedUntil && now < user.loginLockedUntil
            ? user.loginLockedUntil
            : null;

        const isPasswordValid = await argon2.verify(
          user.password,
          credentials.password as string
        );

        if (!isPasswordValid) {
          const failedAttempts = user.loginFailedAttempts + 1;

          await Promise.all([
            recordAuthFailure(emailKey),
            recordAuthFailure(ipKey),
            db
              .update(users)
              .set({
                loginFailedAttempts: failedAttempts,
                loginLastFailedAt: now,
                // The window limiter already slows a burst; this catches the
                // patient attacker who spreads attempts across restarts.
                loginLockedUntil:
                  failedAttempts >= MAX_LOGIN_FAILURES
                    ? new Date(now.getTime() + LOGIN_LOCKOUT_MS)
                    : user.loginLockedUntil,
              })
              .where(eq(users.id, user.id)),
          ]);
          return null;
        }

        if (lockedUntil) {
          log.warn("sign-in locked out", { email });
          throw new SignInRefused(
            `${SIGN_IN_LOCKED}:${Math.max(
              1,
              Math.ceil((lockedUntil.getTime() - now.getTime()) / 60_000),
            )}`,
          );
        }

        // The password is right, but an unconfirmed address is not yet proven to
        // belong to this person. Refusing here is what stops someone registering
        // an address they do not control and sitting on the account.
        //
        // Not counted as a failed attempt — the credential was correct, and
        // charging the limiter would let a confirmed-but-forgotten account lock
        // itself out while the user hunts for the email.
        if (!user.emailVerified) {
          log.warn("sign-in refused, email not confirmed", { email });
          throw new SignInRefused(SIGN_IN_UNVERIFIED);
        }

        await Promise.all([
          clearAuthAttempts(emailKey),
          clearAuthAttempts(ipKey),
          // Only clear the durable counter when the sign-in actually succeeds, so
          // a few mistyped passwords don't accumulate toward a lockout forever.
          user.loginFailedAttempts > 0 || user.loginLockedUntil
            ? db
                .update(users)
                .set({
                  loginFailedAttempts: 0,
                  loginLockedUntil: null,
                  loginLastFailedAt: null,
                })
                .where(eq(users.id, user.id))
            : Promise.resolve(),
        ]);

        // Two-step sign-in: the password is proven, the mailbox is not yet.
        // No session is returned here — the browser gets a challenge secret and
        // finishes through the `two-factor` provider below.
        if (user.twoFactorEnabled) {
          // Each attempt sends an email, so cap them per account. Someone who
          // holds the password could otherwise fill the owner's inbox.
          const issueKey = createAuthRateLimitKey("two_factor_issue", user.id);
          const issueBudget = await checkAuthRateLimit(issueKey);
          if (!issueBudget.allowed) {
            throw new SignInRefused(SIGN_IN_TWO_FACTOR_THROTTLED);
          }
          await recordAuthFailure(issueKey);

          const challenge = await issueTwoFactorChallenge(db, user.id);
          try {
            await sendTwoFactorSignIn({
              email: user.email,
              userName: user.name ?? user.email,
              code: challenge.code,
              approveToken: challenge.linkToken,
            });
          } catch (err) {
            log.error("failed to send two-factor sign-in email", { err });
            throw new SignInRefused(SIGN_IN_TWO_FACTOR_UNSENT);
          }

          throw new SignInRefused(`${SIGN_IN_TWO_FACTOR}:${challenge.secret}`);
        }

        return {
          id: user.id,
          email: user.email,
          name: user.name,
          image: user.image,
        };
      },
    }),
    Credentials({
      id: "two-factor",
      name: "two-factor",
      credentials: {
        challenge: { label: "Challenge", type: "text" },
        code: { label: "Code", type: "text" },
      },
      /**
       * Second step of a password sign-in.
       *
       * `challenge` is the secret the `credentials` provider handed this
       * browser. With `code` it is checked against the emailed digits; without
       * one it succeeds only if the emailed link has been approved. See
       * `~/server/auth/twoFactor`.
       */
      async authorize(credentials, request) {
        const secret = credentials?.challenge;
        const rawCode = credentials?.code;
        if (typeof secret !== "string" || secret.length === 0 || secret.length > 128) {
          return null;
        }
        const code =
          typeof rawCode === "string" && rawCode.length > 0 ? rawCode : null;
        if (code !== null && !/^\d{8}$/.test(code)) {
          throw new SignInRefused(`${SIGN_IN_TWO_FACTOR_FAILED}:invalid`);
        }

        // The row's attempt cap is what defends the code; this bounds how many
        // rows one source can grind through.
        const ipKey = createAuthRateLimitKey(
          "two_factor_ip",
          getClientIp(request),
        );
        if (!(await checkAuthRateLimit(ipKey)).allowed) return null;

        const result = await redeemTwoFactorChallenge(db, secret, code);
        if (!result.ok) {
          if (result.reason !== "not_approved") await recordAuthFailure(ipKey);
          throw new SignInRefused(`${SIGN_IN_TWO_FACTOR_FAILED}:${result.reason}`);
        }

        const user = await db.query.users.findFirst({
          where: eq(users.id, result.userId),
        });
        // Re-checked, not assumed: the account could have been deleted or its
        // address un-confirmed in the minutes the challenge was open.
        if (!user?.emailVerified) return null;

        await clearAuthAttempts(ipKey);

        return {
          id: user.id,
          email: user.email,
          name: user.name,
          image: user.image,
        };
      },
    }),
  ],
  
  adapter: DrizzleAdapter(db, {
    usersTable: users,
    accountsTable: accounts,
    sessionsTable: sessions,
    verificationTokensTable: verificationTokens,
  }),
  
  callbacks: {
    async signIn({ user, account, profile }) {
      const userId = user.id;
      const email = user.email;
      const name = user.name;
      const image = user.image;

      if (typeof email !== "string" || email.length === 0) return false;

      const isOAuth = account?.type === "oauth" || account?.type === "oidc";
      const emailProven = isOAuth && providerProvesEmail(account?.provider, profile);

      if (isOAuth) {
        // ── OAuth account linking ────────────────────────────────────────────
        //
        // `allowDangerousEmailAccountLinking` is still on, because turning it off
        // reintroduces the OAuthAccountNotLinked failure the comment on the Google
        // provider describes. What was missing is the condition that makes the
        // linking safe, and this is it.
        //
        // The attack it blocks: register `victim@company.com` with a password of
        // your choosing, wait for the real owner to sign in with Google, and the
        // provider identity attaches to your pre-existing row — your password now
        // opens their account. It works only because the row you created was never
        // confirmed to be yours.
        //
        // So: a provider identity may only attach to an existing row when the
        // provider itself proves the address. Anything else is refused rather
        // than linked.

        // A provider account already stored for this identity means this is a
        // returning user, not a new link, so there is nothing to decide.
        const linkedAlready =
          account?.provider && account?.providerAccountId
            ? await db.query.accounts.findFirst({
                where: and(
                  eq(accounts.provider, account.provider),
                  eq(accounts.providerAccountId, account.providerAccountId),
                ),
                columns: { userId: true },
              })
            : undefined;

        const existingByEmail = await db.query.users.findFirst({
          where: eq(users.email, email),
          columns: { id: true, emailVerified: true },
        });

        // Into any existing row, verified or not. A verified row is exactly the
        // one somebody owns, and an Entra work tenant can put any address on a
        // token — linking on its word would hand that tenant the account.
        if (!linkedAlready && existingByEmail && !emailProven) {
          log.warn("refused OAuth link without a proven address", {
            email,
            provider: account?.provider,
          });
          return false;
        }

        // No row yet, and nothing proves the address: refuse rather than create
        // one. A new account would carry an address its holder never showed to
        // be theirs, and invites, note shares and collaborator lookups all go by
        // address — a tenant admin could pre-empt a person who has been invited
        // but has not signed up yet. They can register with a password instead,
        // which confirms the address by email.
        if (!linkedAlready && !existingByEmail && !emailProven) {
          log.warn("refused OAuth sign-up without a proven address", {
            provider: account?.provider,
          });
          return false;
        }

        if (!linkedAlready && existingByEmail && !existingByEmail.emailVerified) {
          // The row exists but was never confirmed. Refusing outright was a dead
          // end for the ordinary case that produces it: someone signs up with a
          // password, never opens the confirmation email, then comes back and
          // clicks "continue with Google". They own the address, and the only
          // feedback they got was a bare "Access Denied".
          //
          // When the provider itself asserts the address is verified, that is the
          // proof the unopened email would have supplied, so the row is claimed
          // rather than refused. The takeover attack this branch exists to stop
          // lives entirely in the *password* on the unconfirmed row, so claiming
          // the row discards it — along with any half-finished recovery state and
          // any outstanding confirmation code. Whoever created that password is
          // left with nothing; the person the provider vouched for gets in, and
          // can set a new password through the normal reset flow.
          const claimedAt = new Date();
          await db
            .update(users)
            .set({
              emailVerified: claimedAt,
              updatedAt: claimedAt,
              // The unproven credential and everything that could be used to
              // recover it.
              password: null,
              resetPinHash: null,
              resetPinHint: null,
              resetPinFailedAttempts: 0,
              resetPinLockedUntil: null,
              resetPinLastFailedAt: null,
              loginFailedAttempts: 0,
              loginLockedUntil: null,
              loginLastFailedAt: null,
            })
            .where(eq(users.id, existingByEmail.id));

          // Whoever created the unproven row may also have attached their own
          // provider identity to it; it must not survive the claim either.
          await db.delete(accounts).where(eq(accounts.userId, existingByEmail.id));

          // Consume any live confirmation code for the address: it was minted for
          // the signup that is now superseded, and the address is already proven.
          await db
            .update(verificationCodes)
            .set({ consumedAt: claimedAt })
            .where(
              and(
                eq(verificationCodes.email, email.toLowerCase()),
                eq(verificationCodes.purpose, "email_verify"),
                isNull(verificationCodes.consumedAt),
              ),
            );

          log.warn("claimed unverified account via verified OAuth identity", {
            email,
            provider: account?.provider,
          });
        }

        // The provider vouching for the address is proof, so record it. This also
        // upgrades rows created before verification existed.
        if (emailProven) {
          const target = linkedAlready?.userId ?? existingByEmail?.id;
          if (target) {
            await db
              .update(users)
              .set({ emailVerified: new Date(), updatedAt: new Date() })
              .where(and(eq(users.id, target), isNull(users.emailVerified)));
          }
        }
      }

      // Ensure the authenticated user exists in the app DB on every sign-in
      // (moved from protectedProcedure to avoid per-request DB checks).
      if (typeof userId === "string") {
        const exists = await db.query.users.findFirst({
          where: eq(users.id, userId),
          columns: { id: true },
        });

        if (!exists) {
          await db
            .insert(users)
            .values({
              id: userId,
              email,
              name: typeof name === "string" ? name : null,
              image: typeof image === "string" ? image : null,
              // Verified only when the provider proved the address; a
              // credentials account gets here only after redeeming a token, and
              // `auth.signup` has already written the row by then.
              emailVerified: emailProven ? new Date() : null,
            })
            // No target: on a first OAuth link the row that owns this email has
            // a different id, and a conflict on the email index must not throw.
            .onConflictDoNothing();
        }
      }

      return true;
    },

    async jwt({ token, user, trigger, session }) {
      if (user) {
        token.id = user.id;
        // Keep these in the token so session.strategy="jwt" can reflect updates.
        token.name = user.name;
        token.email = user.email;
        token.image = user.image;
        // The version this token is issued under; see `sessionVersion.ts`.
        token.sv = typeof user.id === "string" ? ((await currentSessionVersion(user.id)) ?? 0) : 0;
      } else if (typeof token.id === "string") {
        // A token from before the password was reset, or for an account that
        // has since been deleted, ends here: returning null signs it out.
        if (!(await sessionVersionIsCurrent(token.id, token.sv))) return null;
      }

      // `useSession().update(...)` lets the *client* hand values to this callback.
      //
      // This used to copy `email` and `name` straight from that payload into the
      // token, and the `session` callback then copied them onto `session.user`.
      // Any signed-in user could therefore call
      // `update({ user: { email: "someone@else" } })` and make their session claim
      // another identity — including to code that trusts `session.user.email`.
      //
      // So the client-supplied value is no longer trusted for anything identifying.
      // `image` is accepted because it is cosmetic and is what the avatar upload
      // flow needs to refresh immediately; `name` and `email` are re-read from the
      // database by `token.id`, which is the only claim established at sign-in.
      if (trigger === "update") {
        const nextUser = (
          session as { user?: { image?: unknown } } | undefined
        )?.user;

        if (typeof nextUser?.image === "string") token.image = nextUser.image;

        if (typeof token.id === "string") {
          const fresh = await db.query.users.findFirst({
            where: eq(users.id, token.id),
            columns: { name: true, email: true, image: true },
          });

          if (fresh) {
            token.name = fresh.name;
            token.email = fresh.email;
            // A client-supplied image only survives if the row has none yet, so a
            // stale upload cannot mask what the database says.
            if (typeof nextUser?.image !== "string") token.image = fresh.image;
          }
        }
      }

      return token;
    },
    
    async session({ session, token }) {
      if (session.user) {
        if (typeof token.id === "string") session.user.id = token.id;
        if (typeof token.name === "string") session.user.name = token.name;
        if (typeof token.email === "string") session.user.email = token.email;
        if (typeof token.image === "string") session.user.image = token.image;
      }

      return session;
    },
  },
  
  events: {
    /**
     * Drop the account-switch cookie on sign-out.
     *
     * That cookie is the sole credential the `account-switch` provider accepts:
     * any user id listed in it can be signed in as, with no password. Left in
     * place after sign-out it meant anyone with access to the browser profile
     * could enumerate previous users via /api/account-switch/list and resume
     * their session for the cookie's full 30-day lifetime.
     *
     * The in-session switcher is unaffected — it calls signIn("account-switch")
     * directly rather than signing out first, and re-registers the cookie on the
     * next authenticated page load.
     */
    async signOut() {
      try {
        // Awaited, not fire-and-forget: the deletion has to be applied to the
        // cookie store before the sign-out response headers are written, or the
        // Set-Cookie never reaches the browser. `cookies()` is writable here
        // because this event runs inside the NextAuth route handler.
        const store = await cookies();
        store.delete(ACCOUNT_SWITCH_COOKIE);
      } catch (err) {
        // Never let cookie cleanup break sign-out itself.
        log.error("failed to clear account-switch cookie", { err });
      }
    },
  },

  pages: {
    signIn: "/",
    /**
     * NextAuth's built-in error page renders the bare error code — "Access
     * Denied", with no hint of which of the several causes applied or what to do
     * next. Everything a signed-out person can hit lands here, so it gets a real
     * page.
     */
    error: "/auth-error",
  },
} satisfies NextAuthConfig;