import NextAuth from "next-auth";
import CredentialsProvider from "next-auth/providers/credentials";
import { authenticateEluvixCredentials, getOrCreateAuthConfig } from "@eluvixos/router-core";
import {
  getLoginThrottleKey,
  loginLockoutRemainingMs,
  recordLoginFailure,
  recordLoginSuccess
} from "@/lib/login-throttle";

const authConfig = getOrCreateAuthConfig();

const handler = NextAuth({
  providers: [
    CredentialsProvider({
      id: "credentials",
      name: "Eluvix & Axonwall Directory",
      credentials: {
        username: { label: "Username", type: "text" },
        password: { label: "Password", type: "password" }
      },
      async authorize(credentials, req) {
        if (!credentials?.password || typeof credentials.password !== 'string') return null;

        // Per-IP throttling (audit L-3): a locked-out IP gets no password
        // check at all, so lockout windows cannot be used as an oracle.
        const throttleKey = getLoginThrottleKey(req as any);
        const lockoutRemaining = loginLockoutRemainingMs(throttleKey);
        if (lockoutRemaining > 0) {
          console.warn(
            `[Auth] Login attempt rejected during throttle lockout (key ${throttleKey}, ${Math.ceil(lockoutRemaining / 1000)}s remaining).`
          );
          return null;
        }

        const res = await authenticateEluvixCredentials(
          credentials.username,
          credentials.password
        );

        if (res.authenticated && res.userId) {
          recordLoginSuccess(throttleKey);

          return {
            id: res.userId,
            name: res.displayName || res.username || "Admin",
            email: res.email,
            username: res.username || "admin",
            // Audit L17: never default a missing role to admin.
            role:
              res.role === "admin" || res.role === "operator" || res.role === "readonly"
                ? res.role
                : "readonly",
            groups: res.groups || [],
            authSource: res.authSource || "local",
          } as any;
        }

        const { failures, lockoutMs } = recordLoginFailure(throttleKey);
        if (lockoutMs > 0) {
          console.warn(
            `[Auth] Login failure #${failures} for key ${throttleKey}; throttling further attempts for ${Math.ceil(lockoutMs / 1000)}s.`
          );
        }
        return null;
      }
    })
  ],
  pages: {
    signIn: '/login',
  },
  session: {
    strategy: "jwt",
    // Audit L17: bound session lifetime (NextAuth's default is 30
    // days). 12h max, refreshed at most hourly while active.
    // (Follow-up to the 41-findings audit L-2: the 24h session/JWT
    // lifetime from that fix is NOT applied here — main's 12h bound
    // is stricter. There is still no server-side revocation list;
    // a logout only deletes the client cookie.)
    maxAge: 12 * 60 * 60,
    updateAge: 60 * 60
  },
  callbacks: {
    async jwt({ token, user }) {
      if (user) {
        token.userId = (user as any).id || (user as any).userId;
        token.username = (user as any).username;
        token.role =
          (user as any).role === "admin" ||
          (user as any).role === "operator" ||
          (user as any).role === "readonly"
            ? (user as any).role
            : "readonly";
        token.groups = (user as any).groups || [];
        token.authSource = (user as any).authSource || "local";
      }
      return token;
    },
    async session({ session, token }) {
      if (token && session.user) {
        (session.user as any).id = token.userId || token.sub;
        (session.user as any).userId = token.userId || token.sub;
        (session.user as any).username = token.username;
        (session.user as any).role =
          token.role === "admin" || token.role === "operator" || token.role === "readonly"
            ? token.role
            : "readonly";
        (session.user as any).groups = token.groups || [];
        (session.user as any).authSource = token.authSource || "local";
      }
      return session;
    },
    async redirect({ url, baseUrl }) {
      if (url.startsWith("/")) {
        return new URL(url, baseUrl).toString();
      }
      try {
        const parsed = new URL(url);
        const baseParsed = new URL(baseUrl);
        if (parsed.origin === baseParsed.origin) {
          return url;
        }
      } catch {}
      return baseUrl;
    }
  },
  secret: process.env.NEXTAUTH_SECRET || authConfig.nextAuthSecret
});

export { handler as GET, handler as POST };
