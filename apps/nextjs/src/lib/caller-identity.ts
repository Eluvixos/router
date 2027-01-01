import { getToken } from 'next-auth/jwt';
import {
  resolveBearerToken,
  getOrCreateAuthConfig,
  FEDERATION_ASSERTION_HEADER,
  federationAssertionsRequired,
  federationAudienceFromEnv,
  verifyFederationAssertion,
  type ApiKeyScope,
  type PaperclipKeyPolicy,
} from '@eluvixos/router-core';

/**
 * The memory store identity of the app's human operator. Eluvix is a
 * single-admin app: the NextAuth user is the admin (id "1"), and
 * resolveBearerToken likewise maps the admin password to userId 'default'.
 * Session and admin-bearer callers therefore share the 'default' store —
 * the same store the browser UI has always read and written.
 */
export const ADMIN_MEMORY_USER_ID = 'default';

export type CallerIdentityResult =
  | {
      ok: true;
      userId: string;
      username?: string;
      role: 'admin' | 'operator' | 'readonly';
      groups?: string[];
      authSource?: 'ldap' | 'local';
      via: 'api-key' | 'admin' | 'session';
      paperclip?: PaperclipKeyPolicy;
      scopes?: ApiKeyScope[];
      persona?: string;
      /** Verified signed federation assertion identity (audit H5). */
      federatedAssertionVerified?: boolean;
    }
  | {
      ok: false;
      reason:
        | 'invalid-key'
        | 'expired'
        | 'insufficient-scope'
        | 'rate-limited'
        | 'budget-exceeded'
        | 'suspended'
        | 'no-identity';
    };

/**
 * For endpoints the middleware passes elx_-shaped bearer tokens through to
 * for in-handler verification (chat/completions, memory — and now model
 * listing, see middleware.ts): returns true when the request carries no
 * elx_ bearer at all (admin password or session cookie, already
 * authenticated by middleware) or a named key that resolves; false when
 * it carries an elx_ token that does not resolve — the handler must 401
 * rather than serve data to a forged key.
 */
export function namedKeyAuthorized(req: Request): boolean {
  const authHeader = req.headers.get('authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) return true;
  const token = authHeader.slice(7).trim();
  if (!token.startsWith('elx_')) return true;
  return resolveBearerToken(token).valid;
}

async function secureCompare(provided: string, expected: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [hashProvided, hashExpected] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(provided)),
    crypto.subtle.digest('SHA-256', enc.encode(expected))
  ]);
  const a = new Uint8Array(hashProvided);
  const b = new Uint8Array(hashExpected);
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

/**
 * Resolves the full session identity from the NextAuth signed JWT token.
 */
export async function resolveSessionIdentity(req: Request): Promise<{
  userId: string;
  username: string;
  role: 'admin' | 'operator' | 'readonly';
  groups: string[];
  authSource: 'ldap' | 'local';
} | null> {
  try {
    const tokenParams: Record<string, unknown> = { req: req as any };
    const authConfig = getOrCreateAuthConfig();
    tokenParams['secret'] = process.env.NEXTAUTH_SECRET || authConfig.nextAuthSecret;
    const token = await getToken(tokenParams as any);
    if (!token) return null;
    const rawUserId = (token.userId as string) || (token.sub as string);
    const userId = rawUserId && rawUserId !== '1' ? rawUserId : ADMIN_MEMORY_USER_ID;
    const username = (token.username as string) || (userId.startsWith('ldap:') ? userId.slice(5) : 'admin');
    // Audit L17: missing/unrecognized role claim is readonly, never
    // admin. Real logins always carry a role; legacy tokens regain
    // their role on re-login.
    const rawRole = token.role as string;
    const role = (
      rawRole === 'admin' || rawRole === 'operator' || rawRole === 'readonly'
        ? rawRole
        : 'readonly'
    ) as 'admin' | 'operator' | 'readonly';
    const groups = Array.isArray(token.groups) ? (token.groups as string[]) : [];
    const authSource = (token.authSource as 'ldap' | 'local') || 'local';
    return { userId, username, role, groups, authSource };
  } catch {
    return null;
  }
}

/**
 * The caller's identity when they arrive with the browser session cookie,
 * or null. Used to scope memory recall/write-back to the signed-in user.
 */
export async function resolveSessionUserId(req: Request): Promise<string | null> {
  const session = await resolveSessionIdentity(req);
  return session ? session.userId : null;
}

/**
 * Extract raw API token from `Authorization: Bearer <token>` or `x-api-key: <token>`.
 */
export function extractApiTokenFromHeaders(req: Request): string | null {
  const authHeader = req.headers.get('authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }
  const xApiKey = req.headers.get('x-api-key');
  if (xApiKey && xApiKey.trim()) {
    return xApiKey.trim();
  }
  return null;
}

/**
 * Resolve WHO is calling, for per-user data scoping. The identity comes
 * only from credentials the caller actually proved:
 *
 *   - a named `elx_` API key (`Bearer` or `x-api-key`) → the userId bound to that key;
 *   - the admin password (`Bearer` or `x-api-key`) → the admin's 'default' store;
 *   - the NextAuth session cookie → the proved user's store (ldap:<uid> or 'default').
 */
export async function resolveCallerIdentity(
  req: Request,
  options?: { requiredScope?: ApiKeyScope }
): Promise<CallerIdentityResult> {
  const token = extractApiTokenFromHeaders(req);
  if (token !== null) {
    if (token.startsWith('elx_')) {
      const resolved = resolveBearerToken(token, undefined, 'eluvix', {
        requiredScope: options?.requiredScope,
      });
      if (!resolved.valid) {
        return { ok: false, reason: resolved.reason || 'invalid-key' };
      }
      // Audit H5: a peer may assert its authenticated user with a
      // signed assertion keyed by this very credential. A present but
      // invalid assertion fails closed; a valid one scopes the caller
      // to fed:<issuer>:<sub> with scopes intersected to the key's.
      const assertionHeader = req.headers.get(FEDERATION_ASSERTION_HEADER);
      const isPeerTraffic =
        Boolean(req.headers.get('x-eluvix-peer-chain')?.trim()) ||
        Number.parseInt(req.headers.get('x-eluvix-hops') || '0', 10) > 0;
      if (assertionHeader) {
        const verdict = verifyFederationAssertion({
          headerValue: assertionHeader,
          peerCredential: token,
          expectedAudience: federationAudienceFromEnv(),
          credentialScopes: resolved.scopes,
        });
        if (!verdict.ok) return { ok: false, reason: 'invalid-key' };
        return {
          ok: true,
          userId: verdict.federatedUserId,
          role: resolved.role || 'operator',
          via: 'api-key',
          ...(resolved.paperclip ? { paperclip: resolved.paperclip } : {}),
          scopes: verdict.payload.scopes as ApiKeyScope[],
          federatedAssertionVerified: true,
        };
      }
      if (isPeerTraffic && federationAssertionsRequired()) {
        return { ok: false, reason: 'invalid-key' };
      }
      return {
        ok: true,
        userId: resolved.userId,
        role: resolved.role || 'operator',
        via: 'api-key',
        ...(resolved.paperclip ? { paperclip: resolved.paperclip } : {}),
        ...(resolved.scopes ? { scopes: resolved.scopes } : {}),
        ...(resolved.persona ? { persona: resolved.persona } : {}),
      };
    }
    if (token.length > 0) {
      const resolved = resolveBearerToken(token);
      if (resolved.valid && resolved.isAdmin) {
        return {
          ok: true,
          userId: resolved.userId,
          username: 'admin',
          role: 'admin',
          via: 'admin',
          scopes: ['*'],
        };
      }
      // L-1: LEGACY_ADMIN_PASSWORD is no longer honored.
      for (const expected of [process.env.ADMIN_PASSWORD]) {
        if (expected && (await secureCompare(token, expected))) {
          return {
            ok: true,
            userId: ADMIN_MEMORY_USER_ID,
            username: 'admin',
            role: 'admin',
            via: 'admin',
            scopes: ['*'],
          };
        }
      }
      return { ok: false, reason: 'invalid-key' };
    }
  }

  const session = await resolveSessionIdentity(req);
  if (session) {
    return {
      ok: true,
      userId: session.userId,
      username: session.username,
      role: session.role,
      groups: session.groups,
      authSource: session.authSource,
      via: 'session',
      scopes: ['*'],
    };
  }

  return { ok: false, reason: 'no-identity' };
}
