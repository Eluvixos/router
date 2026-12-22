import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getAppPaths } from './paths.js';

/**
 * Request guards for Eluvix's local-only HTTP servers (security audit
 * C-1 / H-12 / H-13 — the desktop server shipped with no auth, no Origin
 * check, and no Host check). These are the pure, testable units behind the
 * desktop server's dispatch pipeline:
 *
 *  - Host allowlist: defeats DNS rebinding regardless of any other header.
 *  - Origin rejection: a present Origin that is not a trusted local origin
 *    is rejected outright (the discipline the Next.js middleware already
 *    applies — see apps/nextjs/src/middleware.ts), not merely denied CORS
 *    reflection after the handler has run.
 *  - A per-install desktop token, required on every route, so local pages
 *    and processes without the token file cannot drive the API at all.
 */

export const DESKTOP_TOKEN_HEADER = 'x-eluvix-desktop-token';
export const DESKTOP_TOKEN_FILENAME = 'desktop-token';
export const DESKTOP_ADMIN_TOKEN_FILENAME = 'desktop-admin-token';

/**
 * Trusted local origins for browser-originated requests. Mirrors the
 * Next.js middleware's local-origin set, plus `file:` — the desktop
 * renderer itself is a `file://` page.
 */
/**
 * S14: webview/app schemes are NOT blanket-trusted (any app/webview
 * could claim them). Operators allowlist exact origins via
 * ELUVIX_TRUSTED_WEBVIEW_ORIGINS (comma-separated, e.g.
 * "vscode-webview://<id>,app://."); default empty = none trusted.
 */
export function trustedWebviewOrigins(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.ELUVIX_TRUSTED_WEBVIEW_ORIGINS || '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
}

export function isTrustedLocalOrigin(origin: string): boolean {
  if (trustedWebviewOrigins().includes(origin.trim())) return true;
  try {
    const url = new URL(origin);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    return (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === 'eluvix.local' ||
      url.protocol === 'file:'
    );
  } catch {
    return false;
  }
}

const ALLOWED_LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', 'eluvix.local']);

/**
 * Validate a Host header against the local allowlist. Accepts an optional
 * port and bracketed IPv6 literals. Missing/malformed hosts are rejected.
 */
export function isAllowedLocalHost(hostHeader: string | undefined | null): boolean {
  if (!hostHeader) return false;
  // Hunt-3 C-L20: a Host of the form `127.0.0.1:PORT@evil.com` used to pass
  // — the single-colon branch sliced at the first colon and saw only the
  // local host. An authority with userinfo is never a plain local host.
  if (hostHeader.includes('@')) return false;
  let host = hostHeader.trim().toLowerCase();
  if (host.startsWith('[')) {
    const close = host.indexOf(']');
    if (close === -1) return false;
    host = host.slice(1, close);
  } else if (host.indexOf(':') === host.lastIndexOf(':')) {
    // Single colon: host:port. (Zero colons: bare host. Two or more: a
    // bare IPv6 literal without brackets — no port to strip.)
    const colon = host.indexOf(':');
    if (colon !== -1) host = host.slice(0, colon);
  }
  if (host.endsWith('.')) host = host.slice(0, -1);
  return ALLOWED_LOCAL_HOSTS.has(host);
}

/** Constant-time token comparison (length is not secret; content is). */
export function desktopTokenEquals(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Pull the desktop token out of a request's headers: the dedicated header
 * (renderer, scripts), `Authorization: Bearer <token>` (OpenAI-compatible
 * CLI tools), or `x-api-key: <token>` (Anthropic / Claude Code SDKs).
 */
export function extractDesktopToken(
  headers: Record<string, string | string[] | undefined>
): string | null {
  const direct = headers[DESKTOP_TOKEN_HEADER];
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const auth = headers['authorization'];
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    const token = auth.slice('Bearer '.length).trim();
    if (token) return token;
  }
  const xApiKey = headers['x-api-key'];
  if (typeof xApiKey === 'string' && xApiKey.trim()) {
    return xApiKey.trim();
  }
  return null;
}

export interface DesktopTokenResult {
  token: string;
  tokenFile: string;
  isNew: boolean;
}

/**
 * Load the per-install desktop API token, generating and persisting one on
 * first run. The token lives in the app config dir in a `0o600` file whose
 * entire content is the token, so local CLI tools can do
 * `OPENAI_API_KEY=$(cat <tokenFile>)` — the same storage pattern as
 * `auth.json`. The token is never served over the HTTP API itself; the
 * desktop renderer receives it from the main process over IPC.
 */
export function getOrCreateDesktopToken(appName = 'eluvix'): DesktopTokenResult {
  const { configDir } = getAppPaths(appName);
  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true });
  }
  const tokenFile = path.join(configDir, DESKTOP_TOKEN_FILENAME);

  if (fs.existsSync(tokenFile)) {
    try {
      const existing = fs.readFileSync(tokenFile, 'utf8').trim();
      if (existing) {
        // Tighten pre-existing files too: a token created by an older
        // build, copied in, or restored from backup may carry loose modes,
        // and any local user who can read it can call the desktop server.
        // Best-effort — a chmod failure must not break token loading.
        try {
          fs.chmodSync(tokenFile, 0o600);
        } catch {}
        return { token: existing, tokenFile, isNew: false };
      }
    } catch {}
  }

  const token = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(tokenFile, token + '\n', { encoding: 'utf8', mode: 0o600 });
  // Hunt-3 C-L19: writeFileSync's `mode` is creation-only — a pre-existing
  // empty 0644 file keeps 0644 after the new token lands in it. Tighten
  // explicitly, as the non-empty branch already does above.
  try {
    fs.chmodSync(tokenFile, 0o600);
  } catch {}
  return { token, tokenFile, isNew: true };
}

/**
 * Load the per-install desktop ADMIN token, generating and persisting one
 * on first run. Hunt-3 C-M9: the single desktop token used to be both the
 * chat credential (safe to paste into an OpenAI-compatible client) and the
 * full admin credential (mints elx_ keys, exports history, registers
 * webhooks). The two are now separate files with the same 0o600 discipline:
 * `desktop-token` is chat-only (inference + read-only discovery), and
 * `desktop-admin-token` is required for config, provider, keys, export,
 * webhook, MCP and eval routes. The admin token also works on chat routes,
 * so the renderer — which holds both over IPC — needs no route-by-route
 * token juggling beyond choosing the least-privilege one.
 */
export function getOrCreateDesktopAdminToken(appName = 'eluvix'): DesktopTokenResult {
  const { configDir } = getAppPaths(appName);
  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true });
  }
  const tokenFile = path.join(configDir, DESKTOP_ADMIN_TOKEN_FILENAME);

  if (fs.existsSync(tokenFile)) {
    try {
      const existing = fs.readFileSync(tokenFile, 'utf8').trim();
      if (existing) {
        try {
          fs.chmodSync(tokenFile, 0o600);
        } catch {}
        return { token: existing, tokenFile, isNew: false };
      }
    } catch {}
  }

  const token = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(tokenFile, token + '\n', { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(tokenFile, 0o600);
  } catch {}
  return { token, tokenFile, isNew: true };
}
