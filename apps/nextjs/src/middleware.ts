import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { getToken } from 'next-auth/jwt';

const PROTECTED_PAGES = ['/', '/editor', '/playground', '/observability', '/configurator', '/provider', '/harness', '/secretary'];

function isLocalOrigin(origin: string): boolean {
  // S14: exact-origin webview allowlist, default empty (no blanket
  // app:/vscode-webview: trust).
  const webviewAllowlist = (process.env.ELUVIX_TRUSTED_WEBVIEW_ORIGINS || '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  if (webviewAllowlist.includes(origin.trim())) return true;
  try {
    const url = new URL(origin);
    const nextAuthUrl = process.env.NEXTAUTH_URL?.trim();
    if (nextAuthUrl) {
      try {
        if (url.origin === new URL(nextAuthUrl).origin) return true;
      } catch {}
    }
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const configuredHosts = new Set(['localhost', '127.0.0.1', '::1']);
    for (const raw of [process.env.BIND_HOST, process.env.ELUVIX_HOST]) {
      if (!raw) continue;
      try {
        const h = raw.includes('://') ? new URL(raw).hostname : raw;
        const clean = h.replace(/^\[|\]$/g, '');
        if (clean) configuredHosts.add(clean);
      } catch {}
    }
    return configuredHosts.has(host);
  } catch {
    return false;
  }
}

// M-7: global per-IP rate limiting for API routes. Previously there
// was no rate limiting anywhere in the middleware, and per-key RPM/spend
// caps were opt-in (keys defaulted to unlimited). This in-memory
// sliding-window limiter (600 requests / minute per IP, generous for a
// local dashboard that polls) bounds abuse from a single client; per-key
// RPM now also defaults to 300/min at creation (see router-core auth.ts).
// State is per-process and resets on restart, which is acceptable for a
// single-admin local app. Behind a trusted proxy, req.ip is the proxy's
// client IP as Next.js reports it; otherwise it is the peer address.
const API_RATE_LIMIT_WINDOW_MS = 60_000;
const API_RATE_LIMIT_MAX = 600;
const apiRateLimitWindows = new Map<string, { count: number; resetAt: number }>();

export function __resetApiRateLimitForTests(): void {
  apiRateLimitWindows.clear();
}

function isApiRateLimited(ip: string): boolean {
  const now = Date.now();
  const entry = apiRateLimitWindows.get(ip);
  if (!entry || entry.resetAt <= now) {
    apiRateLimitWindows.set(ip, { count: 1, resetAt: now + API_RATE_LIMIT_WINDOW_MS });
    return false;
  }
  if (entry.count >= API_RATE_LIMIT_MAX) return true;
  entry.count += 1;
  // Prune stale windows opportunistically so the map stays bounded.
  if (apiRateLimitWindows.size > 10_000) {
    for (const [k, v] of apiRateLimitWindows) {
      if (v.resetAt <= now) apiRateLimitWindows.delete(k);
    }
  }
  return false;
}

async function secureTokenCompare(provided: string, expected: string): Promise<boolean> {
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
 * State-mutating API prefixes that read-only callers may not touch with a
 * non-GET method. Chat routes are state-mutating (they spend quota, can
 * trigger harness sessions, and write chat history / memory), so
 * /api/v1/chat covers both /api/v1/chat and /api/v1/chat/completions.
 * The Anthropic (/api/v1/messages) and OpenAI Responses
 * (/api/v1/responses) equivalents spend quota and write history / stored
 * responses the same way, and /api/v1/paperclip classify/feedback/
 * recommend-assignee write Paperclip records, so they are listed too.
 * /api/v1/evals is deliberately NOT listed: read-only auditors may run
 * $0.00 deterministic dry-run evals (the live-mode block lives in the
 * evals/run handler itself). Exported for unit tests; the middleware
 * applies it to session callers, while elx_ named keys are enforced in
 * the chat handlers themselves (the Edge middleware cannot read keys.json,
 * so key verification is deferred to the Node route handlers).
 */
export function isOllamaCompatPath(pathname: string): boolean {
  return (
    pathname === '/api/chat' ||
    pathname === '/api/generate' ||
    pathname === '/api/tags' ||
    pathname === '/api/show' ||
    pathname === '/api/ps' ||
    pathname === '/api/embed' ||
    pathname === '/api/embeddings'
  );
}

export function isProtectedMutationPath(pathname: string): boolean {
  return (
    pathname.startsWith('/api/secrets') ||
    pathname.startsWith('/api/orchestrator') ||
    pathname === '/api/chat' ||
    pathname === '/api/generate' ||
    pathname === '/api/embed' ||
    pathname === '/api/embeddings' ||
    pathname.startsWith('/api/v1/chat') ||
    pathname.startsWith('/api/v1/messages') ||
    pathname.startsWith('/api/v1/responses') ||
    pathname.startsWith('/api/v1/paperclip') ||
    pathname.startsWith('/api/v1/embeddings') ||
    pathname.startsWith('/api/v1/audio') ||
    pathname.startsWith('/api/v1/images') ||
    pathname.startsWith('/api/v1/mcp') ||
    pathname.startsWith('/api/v1/config') ||
    pathname.startsWith('/api/v1/configurator') ||
    pathname.startsWith('/api/v1/detect-models') ||
    pathname.startsWith('/api/v1/tools') ||
    pathname.startsWith('/api/v1/docker') ||
    pathname.startsWith('/api/v1/layouts') ||
    pathname.startsWith('/api/v1/provider') ||
    pathname.startsWith('/api/v1/observability') ||
    pathname.startsWith('/api/v1/memory') ||
    pathname.startsWith('/api/v1/harness/sessions') ||
    pathname.startsWith('/api/v1/files') ||
    pathname.startsWith('/api/v1/batches') ||
    pathname.startsWith('/api/v1/prompts') ||
    pathname.startsWith('/api/v1/webhooks') ||
    pathname.startsWith('/api/v1/ztagent') ||
    // vLLM recipe resolution fetches upstream metadata, probes GPU
    // hardware, and generates launch scripts/compose overrides;
    // distillation votes write bandit posteriors and DPO pairs. Both
    // are state-mutating POSTs a readonly session must not trigger
    // (audit M29) — the handlers re-check readonly as defense in depth.
    pathname.startsWith('/api/v1/vllm') ||
    pathname.startsWith('/api/v1/distillation') ||
    pathname.startsWith('/api/v1/keys') ||
    pathname.startsWith('/api/v1/report') ||
    pathname.startsWith('/api/v1/delegate') ||
    pathname.startsWith('/api/v1/briefing') ||
    pathname.startsWith('/api/v1/mirror') ||
    pathname.startsWith('/api/v1/calendar') ||
    pathname.startsWith('/api/v1/reminders') ||
    pathname.startsWith('/api/v1/mockups') ||
    pathname.startsWith('/api/v1/approvals') ||
    pathname.startsWith('/api/v1/secretary') ||
    pathname.startsWith('/api/v1/sandbox')
  );
}

export async function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;
  const origin = req.headers.get('origin');

  // 1. CSRF Origin Protection: Block cross-origin requests from untrusted web pages
  if (origin) {
    if (origin === 'null' || !isLocalOrigin(origin)) {
      return NextResponse.json(
        {
          error: {
            message: 'Cross-Origin requests from untrusted origins are blocked.',
            type: 'cors_violation',
            code: 'unauthorized_origin'
          }
        },
        { status: 403 }
      );
    }
  }

  // 2. Protect API routes (/api/v1/*, /v1/*, /api/secrets/*, /api/orchestrator/*, and Ollama compat /api/*)
  if (
    pathname.startsWith('/api/v1/') ||
    pathname.startsWith('/v1/') ||
    pathname.startsWith('/api/secrets/') ||
    pathname.startsWith('/api/orchestrator/') ||
    isOllamaCompatPath(pathname)
  ) {
    // M-7: global API rate limiting, before any auth work.
    // Do not use X-Forwarded-For here: it is client-controlled (see M-5
    // for the login throttle). Without a peer IP, all callers share the
    // 'unknown' bucket, which fails closed for a single-admin local app.
    const clientIp = (req as any).ip || 'unknown';
    const hasAuthCred = Boolean(
      req.headers.get('authorization') || req.headers.get('x-api-key') || req.cookies.size > 0
    );
    const rateLimitBucket = `${hasAuthCred ? 'auth' : 'anon'}:${clientIp}`;
    if (isApiRateLimited(rateLimitBucket)) {
      return NextResponse.json(
        { error: { message: 'Too many requests. Slow down and retry.', type: 'rate_limit_error', code: 'rate_limited' } },
        { status: 429 }
      );
    }
    const normalizedApiPath = pathname.startsWith('/v1/') ? `/api${pathname}` : pathname;
    const authHeader = req.headers.get('authorization');
    const xApiKeyHeader = req.headers.get('x-api-key');
    const expectedPassword = process.env.ADMIN_PASSWORD;

    const bearerToken =
      authHeader && authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : xApiKeyHeader && xApiKeyHeader.trim()
          ? xApiKeyHeader.trim()
          : null;

    // Check Bearer token or Anthropic-compatible x-api-key header
    if (bearerToken !== null) {
      const token = bearerToken;
      // L-1: the legacy Enclavix credential is removed; only the
      // operator-supplied ADMIN_PASSWORD env is compared here.
      const isExpected = expectedPassword ? await secureTokenCompare(token, expectedPassword) : false;
      if (isExpected) {
        return NextResponse.next();
      }
      // M-4: when no ADMIN_PASSWORD env is set, the admin password lives
      // only as a scrypt hash in auth.json, which the Edge middleware
      // cannot read. A non-elx_ bearer token is therefore passed through
      // to the Node route handler, which verifies it via
      // resolveBearerToken() / verifyAdminPassword(). Handlers must
      // verify identity (see L-5); a forged token gets a 401 there,
      // never data. When an env password IS set, the token above already
      // matched or this passthrough is not reached for a wrong token.
      // Non-elx_ tokens only: elx_ named keys must still go through
      // the allowlist below, so an operator key cannot ride this
      // passthrough into /api/secrets/* (not allowlisted; 401 there).
      if (!expectedPassword && !/^elx_[A-Za-z]{24,64}$/.test(token)) {
        return NextResponse.next();
      }
      // Named API keys (elx_<32 letters>) are verified against keys.json inside Node route handlers
      if (
        /^elx_[A-Za-z]{24,64}$/.test(token) &&
        (isOllamaCompatPath(normalizedApiPath) ||
          normalizedApiPath.startsWith('/api/v1/chat') ||
          normalizedApiPath.startsWith('/api/v1/messages') ||
          normalizedApiPath.startsWith('/api/v1/responses') ||
          normalizedApiPath.startsWith('/api/v1/embeddings') ||
          normalizedApiPath.startsWith('/api/v1/audio') ||
          normalizedApiPath.startsWith('/api/v1/images') ||
          normalizedApiPath.startsWith('/api/v1/mcp') ||
          normalizedApiPath.startsWith('/api/v1/evals') ||
          normalizedApiPath.startsWith('/api/v1/distillation') ||
          normalizedApiPath.startsWith('/api/v1/metrics') ||
          normalizedApiPath.startsWith('/api/v1/memory') ||
          normalizedApiPath.startsWith('/api/v1/models') ||
          normalizedApiPath.startsWith('/api/v1/route-explain') ||
          normalizedApiPath.startsWith('/api/v1/export') ||
          normalizedApiPath.startsWith('/api/v1/harness/sessions') ||
          normalizedApiPath.startsWith('/api/v1/audit') ||
          normalizedApiPath.startsWith('/api/v1/files') ||
          normalizedApiPath.startsWith('/api/v1/batches') ||
          normalizedApiPath.startsWith('/api/v1/rerank') ||
          normalizedApiPath.startsWith('/api/v1/prompts') ||
          normalizedApiPath.startsWith('/api/v1/webhooks') ||
          normalizedApiPath.startsWith('/api/v1/keys') ||
          normalizedApiPath.startsWith('/api/v1/vllm') ||
          normalizedApiPath.startsWith('/api/v1/report') ||
          normalizedApiPath.startsWith('/api/v1/delegate') ||
          normalizedApiPath.startsWith('/api/v1/briefing') ||
          normalizedApiPath.startsWith('/api/v1/mirror') ||
          normalizedApiPath.startsWith('/api/v1/personas') ||
          normalizedApiPath.startsWith('/api/v1/calendar') ||
          normalizedApiPath.startsWith('/api/v1/reminders') ||
          normalizedApiPath.startsWith('/api/v1/mockups') ||
          normalizedApiPath.startsWith('/api/v1/approvals') ||
          normalizedApiPath.startsWith('/api/v1/secretary') ||
          normalizedApiPath.startsWith('/api/v1/sandbox') ||
          normalizedApiPath.startsWith('/api/v1/paperclip'))
      ) {
        return NextResponse.next();
      }
      // Model listing (GET only): OpenAI-compatible clients configured by
      // the Configurator (OpenCode, Continue) enumerate models with their
      // named key. The key is verified inside the models route handlers —
      // an invalid elx_-shaped token gets a 401 there, never data. This
      // widens the passthrough by exactly one read-only endpoint family;
      // see the Tier 4 PR body for the full rationale.
      if (
        req.method === 'GET' &&
        /^elx_[A-Za-z]{24,64}$/.test(token) &&
        pathname.startsWith('/api/v1/models')
      ) {
        return NextResponse.next();
      }
      return NextResponse.json(
        {
          error: {
            message: 'Incorrect API key provided.',
            type: 'invalid_request_error',
            code: 'invalid_api_key'
          }
        },
        { status: 401 }
      );
    }

    // Check NextAuth session token (for browser UI fetch calls)
    const secret = process.env.NEXTAUTH_SECRET;
    const sessionToken = await getToken({ req, secret });
    if (sessionToken) {
      // RBAC check: read-only directory auditors cannot execute state-mutating requests
      // Least privilege: a token with no (or an unrecognized) role claim
      // is readonly, never admin (audit L17). Real logins always set a
      // role (see [...nextauth]/route.ts); only legacy/pre-role tokens
      // hit this default, and they regain full access on re-login.
      const rawRole = sessionToken.role as string;
      const userRole =
        rawRole === 'admin' || rawRole === 'operator' || rawRole === 'readonly'
          ? rawRole
          : 'readonly';
      if (
        userRole === 'readonly' &&
        req.method !== 'GET' &&
        req.method !== 'HEAD' &&
        req.method !== 'OPTIONS'
      ) {
        // Match against the normalized path: /v1/* rewrites to /api/v1/*,
        // so checking the raw pathname would let a readonly session reach
        // e.g. /v1/messages while /api/v1/messages is protected.
        const isProtectedMutation = isProtectedMutationPath(normalizedApiPath);

        if (isProtectedMutation) {
          return NextResponse.json(
            {
              error: {
                message: 'Forbidden: read-only users cannot modify router configuration, state, or secrets.',
                type: 'insufficient_role',
                code: 'forbidden_readonly_user',
              },
            },
            { status: 403 }
          );
        }
      }
      return NextResponse.next();
    }

    // Neither Bearer token nor session cookie found
    return NextResponse.json(
      {
        error: {
          message: "You didn't provide an API key. You need to provide your API key in an Authorization header using Bearer format (e.g. 'Authorization: Bearer <your-admin-password>').",
          type: 'invalid_request_error',
          code: 'missing_api_key'
        }
      },
      { status: 401 }
    );
  }

  // 3. Protect UI pages
  const isProtectedPage = PROTECTED_PAGES.some(
    p => pathname === p || (p !== '/' && pathname.startsWith(p + '/'))
  );

  if (isProtectedPage) {
    const secret = process.env.NEXTAUTH_SECRET;
    const sessionToken = await getToken({ req, secret });
    if (!sessionToken) {
      const loginUrl = new URL('/login', req.url);
      loginUrl.searchParams.set('callbackUrl', req.url);
      return NextResponse.redirect(loginUrl);
    }
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    '/',
    '/editor/:path*',
    '/playground/:path*',
    '/observability/:path*',
    '/configurator/:path*',
    '/provider/:path*',
    '/harness/:path*',
    '/api/v1/:path*',
    '/v1/:path*',
    '/api/chat',
    '/api/generate',
    '/api/tags',
    '/api/show',
    '/api/ps',
    '/api/embed',
    '/api/embeddings',
    '/api/secrets/:path*',
    '/api/orchestrator/:path*'
  ]
};

