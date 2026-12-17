import "server-only";

import NextAuth from "next-auth";
import { cache } from "react";

import { authConfig } from "./config";
import { applyAuthUrlDefault } from "./publicOrigin";

// Before NextAuth() runs: it reads AUTH_URL at init for its base path and on
// every request for the origin of the OAuth redirect_uri and cookies.
applyAuthUrlDefault();

const { auth: uncachedAuth, handlers, signIn, signOut } = NextAuth(authConfig);

const auth = cache(uncachedAuth);

export { auth, handlers, signIn, signOut };
