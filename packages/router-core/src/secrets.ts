import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { getAppPaths } from './paths.js';
import { validateUpstreamHttpEndpoint } from './ssrf-guard.js';
import { fetchWithSafeRedirects } from './fetch-redirects.js';
import { readCappedJson } from './fetch-policy.js';

export type SecretReferenceScheme = 'env' | 'file' | 'bao' | 'vault' | 'keychain' | 'literal';

interface CachedSecretEntry {
  value: string;
  expiresAtMs: number;
}

const secretCache = new Map<string, CachedSecretEntry>();
const DEFAULT_SECRET_CACHE_TTL_MS = 60_000;

export function clearSecretReferenceCache(): void {
  secretCache.clear();
}

const MAX_SECRET_CACHE_ENTRIES = 256;
const MAX_SECRET_FILE_BYTES = 64 * 1024;
function cacheSecret(key: string, value: string, expiresAtMs: number): void {
  if (value.length > MAX_SECRET_FILE_BYTES) return;
  secretCache.delete(key);
  while (secretCache.size >= MAX_SECRET_CACHE_ENTRIES) {
    const oldest = secretCache.keys().next().value;
    if (oldest === undefined) break;
    secretCache.delete(oldest);
  }
  secretCache.set(key, { value, expiresAtMs });
}
// Env refs must never exfiltrate the router's own credentials to an
// upstream: deny admin/session/vault/cloud-credential variables.
// Deliberately NOT all ELUVIX_*/PAPERCLIP_*_SECRET: operators name their
// own upstream/HMAC secrets that way (e.g. env:PAPERCLIP_ELUVIX_HMAC_SECRET
// is the documented Paperclip HMAC reference), and denying the whole
// namespace broke legitimate SecretRefs (paperclip-e2e).
const ENV_SECRET_DENY = /^(ADMIN_PASSWORD|LEGACY_ADMIN_PASSWORD|NEXTAUTH_SECRET|AWS_.*|GOOGLE_APPLICATION_CREDENTIALS|GCP_.*|AZURE_.*|BAO_.*|VAULT_.*|ELUVIX_ADMIN.*|.*_ADMIN_PASSWORD)$/i;

/**
 * Classifies whether a credential string is a Secret Reference URI (`env:`, `file:`,
 * `bao:`, `vault:`, `keychain:`) or a raw literal string.
 */
export function parseSecretReference(raw?: string | null): {
  scheme: SecretReferenceScheme;
  target: string;
  field?: string;
} {
  if (!raw || typeof raw !== 'string') {
    return { scheme: 'literal', target: '' };
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith('env:')) {
    return { scheme: 'env', target: trimmed.slice(4).trim() };
  }
  if (trimmed.startsWith('file:')) {
    return { scheme: 'file', target: trimmed.slice(5).trim() };
  }
  if (trimmed.startsWith('bao:') || trimmed.startsWith('vault:')) {
    const rest = trimmed.replace(/^(?:bao|vault):/, '').trim();
    const hashIdx = rest.indexOf('#');
    if (hashIdx !== -1) {
      return {
        scheme: trimmed.startsWith('bao:') ? 'bao' : 'vault',
        target: rest.slice(0, hashIdx).trim(),
        field: rest.slice(hashIdx + 1).trim() || 'api_key',
      };
    }
    return {
      scheme: trimmed.startsWith('bao:') ? 'bao' : 'vault',
      target: rest,
      field: 'api_key',
    };
  }
  if (trimmed.startsWith('keychain:')) {
    return { scheme: 'keychain', target: trimmed.slice(9).trim() };
  }
  return { scheme: 'literal', target: trimmed };
}

export function isSecretReference(raw?: string | null): boolean {
  return parseSecretReference(raw).scheme !== 'literal';
}

/**
 * Masks literal API keys for safe API/UI display while preserving Secret Reference URIs
 * (`env:OPENAI_API_KEY`, `bao:secret/data/llm#openai`, `keychain:eluvix/openai`) verbatim
 * so operators can inspect which reference is bound without ever exposing the resolved secret.
 */
export function maskSecretOrReferenceForDisplay(raw?: string | null): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const parsed = parseSecretReference(raw);
  if (parsed.scheme !== 'literal') {
    return raw.trim();
  }
  const val = parsed.target;
  if (val.length <= 8) return '••••••••';
  return `${val.slice(0, 6)}...${val.slice(-4)}`;
}

/**
 * Synchronously resolves `env:`, `file:`, `keychain:`, or cached `bao:`/`vault:` secret references.
 */
export function resolveUpstreamSecretSync(
  raw?: string | null,
  options?: {
    appName?: string;
    nowMs?: number;
    ttlMs?: number;
    keychainRunner?: (service: string, account: string) => string | undefined;
  }
): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const parsed = parseSecretReference(raw);
  if (parsed.scheme === 'literal') {
    return parsed.target || undefined;
  }

  const nowMs = options?.nowMs ?? Date.now();
  const ttlMs = options?.ttlMs ?? DEFAULT_SECRET_CACHE_TTL_MS;
  const cacheKey = raw.trim();
  const cached = secretCache.get(cacheKey);
  if (cached && cached.expiresAtMs > nowMs) {
    return cached.value;
  }

  if (parsed.scheme === 'env') {
    const varName = parsed.target;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(varName) || ENV_SECRET_DENY.test(varName)) {
      return undefined;
    }
    const envVal = process.env[varName];
    return envVal ? envVal.trim() : undefined;
  }

  if (parsed.scheme === 'file') {
    const { configDir } = getAppPaths(options?.appName || 'eluvix');
    const resolvedBase = path.resolve(configDir);
    const candidatePath = path.isAbsolute(parsed.target)
      ? path.resolve(/*turbopackIgnore: true*/ parsed.target)
      : path.resolve(resolvedBase, parsed.target);
    // Restrict relative or config-scoped secret files to configDir to prevent arbitrary file reads
    if (
      !candidatePath.startsWith(resolvedBase + path.sep) &&
      candidatePath !== resolvedBase
    ) {
      return undefined;
    }
    // H-1: auth.json / keys.json live inside configDir, so the prefix
    // check alone let `file:auth.json` read the plaintext admin password
    // (now a scrypt hash, but still a credential) and exfiltrate it as
    // an upstream apiKey. Eluvix's own credential files are never valid
    // `file:` secret sources, whatever their location inside configDir.
    // The deny-list is by exact basename on purpose: an operator-placed
    // secret file such as a Paperclip HMAC key (`pc-hmac.key`) is exactly
    // what `file:` refs are for, so `*.key`/`*.pem` are NOT denied here
    // (blocking them broke that legitimate use).
    // L-14: the check is also symlink-blind — path.resolve does not
    // resolve symlinks, so a symlink inside configDir pointing outside
    // passed the prefix check. Resolve the real path first, then
    // re-check the prefix and the deny-list against the real path.
    const DENIED_SECRET_BASENAMES = new Set([
      'auth.json',
      'keys.json',
      'credentials.json',
      'desktop-token',
      'nextauth-secret',
      '.env',
      '.env.local',
    ]);
    try {
      // Resolve symlinks and re-check containment on the real path, and
      // cap the read: a symlinked secret file must not escape configDir.
      const realBase = fs.realpathSync(resolvedBase);
      const realPath = fs.realpathSync(candidatePath);
      if (!realPath.startsWith(realBase + path.sep) && realPath !== realBase) {
        return undefined;
      }
      const stat = fs.statSync(realPath);
      if (!stat.isFile() || stat.size > MAX_SECRET_FILE_BYTES) return undefined;
      // H-1: Eluvix's own credential files are never valid `file:` secret
      // sources, whatever their location inside configDir (deny-list by
      // exact basename; `*.key`/`*.pem` are NOT denied — an operator-placed
      // secret file such as a Paperclip HMAC key is exactly what `file:`
      // refs are for).
      const baseName = path.basename(realPath).toLowerCase();
      if (
        DENIED_SECRET_BASENAMES.has(baseName) ||
        baseName.startsWith('.env')
      ) {
        return undefined;
      }
      const val = fs.readFileSync(realPath, 'utf8').trim();
      if (val) {
        cacheSecret(cacheKey, val, nowMs + ttlMs);
      }
      return val || undefined;
    } catch {
      return undefined;
    }
  }

  if (parsed.scheme === 'keychain') {
    const slashIdx = parsed.target.indexOf('/');
    const service = (slashIdx !== -1 ? parsed.target.slice(0, slashIdx) : 'eluvix').trim();
    const account = (slashIdx !== -1 ? parsed.target.slice(slashIdx + 1) : parsed.target).trim();
    if (!service || !account || !/^[A-Za-z0-9_.:@-]+$/.test(service) || !/^[A-Za-z0-9_.:@-]+$/.test(account)) {
      return undefined;
    }
    try {
      let secretVal: string | undefined;
      if (options?.keychainRunner) {
        secretVal = options.keychainRunner(service, account);
      } else if (process.platform === 'darwin') {
        secretVal = execFileSync(
          'security',
          ['find-generic-password', '-s', service, '-a', account, '-w'],
          { encoding: 'utf8', timeout: 2500, stdio: ['ignore', 'pipe', 'ignore'] }
        ).trim();
      } else {
        secretVal = execFileSync(
          'secret-tool',
          ['lookup', 'service', service, 'account', account],
          { encoding: 'utf8', timeout: 2500, stdio: ['ignore', 'pipe', 'ignore'] }
        ).trim();
      }
      if (secretVal) {
        cacheSecret(cacheKey, secretVal, nowMs + ttlMs);
        return secretVal;
      }
    } catch {
      return undefined;
    }
  }

  return undefined;
}

/**
 * Asynchronously resolves any Secret Reference (`env:`, `file:`, `keychain:`, `bao:`, `vault:`)
 * with in-memory TTL caching and SSRF protection on OpenBao / HashiCorp Vault endpoints.
 */
export async function resolveUpstreamSecret(
  raw?: string | null,
  options?: {
    appName?: string;
    nowMs?: number;
    ttlMs?: number;
    fetchImpl?: typeof fetch;
    baoAddr?: string;
    baoToken?: string;
    keychainRunner?: (service: string, account: string) => string | undefined;
  }
): Promise<string | undefined> {
  if (!raw || typeof raw !== 'string') return undefined;
  const parsed = parseSecretReference(raw);
  if (parsed.scheme !== 'bao' && parsed.scheme !== 'vault') {
    return resolveUpstreamSecretSync(raw, options);
  }

  const nowMs = options?.nowMs ?? Date.now();
  const ttlMs = options?.ttlMs ?? DEFAULT_SECRET_CACHE_TTL_MS;
  const cacheKey = raw.trim();
  const cached = secretCache.get(cacheKey);
  if (cached && cached.expiresAtMs > nowMs) {
    return cached.value;
  }

  const baseAddr = (
    options?.baoAddr ||
    process.env.BAO_ADDR ||
    process.env.VAULT_ADDR ||
    ''
  )
    .trim()
    .replace(/\/+$/, '');
  const token = (
    options?.baoToken ||
    process.env.BAO_TOKEN ||
    process.env.VAULT_TOKEN ||
    ''
  ).trim();

  if (!baseAddr || !token || !parsed.target) {
    return undefined;
  }

  const cleanPath = parsed.target.replace(/^\/+/, '').replace(/^v1\//, '');
  // Segment-wise validation: no dot segments, query/fragment smuggling,
  // or encoded separators in the Vault path or field name.
  if (
    !cleanPath ||
    cleanPath.split('/').some((seg) => !/^[A-Za-z0-9._-]+$/.test(seg) || seg === '.' || seg === '..') ||
    (parsed.field && !/^[A-Za-z0-9._-]+$/.test(parsed.field))
  ) {
    return undefined;
  }
  const fullUrl = `${baseAddr}/v1/${cleanPath}`;
  const ssrf = await validateUpstreamHttpEndpoint(fullUrl, { allowLoopbackAndLan: true });
  if (!ssrf.ok) {
    return undefined;
  }

  // Hunt-3 L-A2: X-Vault-Token must not ride a cross-origin redirect.
  const fetchFn =
    options?.fetchImpl ||
    ((input: string, init?: RequestInit) => fetchWithSafeRedirects(input, init));
  try {
    const res = await fetchFn(fullUrl, {
      method: 'GET',
      headers: {
        'X-Vault-Token': token,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return undefined;
    const json = (await readCappedJson(res, 1024 * 1024)) as Record<string, any>;
    // Support both KV v2 (`data.data[field]`) and KV v1 (`data[field]`)
    const fieldName = parsed.field || 'api_key';
    const val =
      json?.data?.data?.[fieldName] ??
      json?.data?.[fieldName] ??
      undefined;
    if (typeof val === 'string' && val.trim()) {
      const trimmed = val.trim();
      cacheSecret(cacheKey, trimmed, nowMs + ttlMs);
      return trimmed;
    }
  } catch {
    return undefined;
  }

  return undefined;
}
