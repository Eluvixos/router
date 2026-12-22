import { NextResponse } from 'next/server';
import { safeApiError } from '@/lib/api-error';
import { getConfig, saveConfig, redactConfigForApi, ConfigValidationError } from '@/lib/router';
import { resolveCallerIdentity } from '@/lib/caller-identity';

export const dynamic = 'force-dynamic';

// Non-admin responses use redactConfigForApi (audit M-29): upstream/memory
// apiKeys leave this process only as boolean "configured" flags. Admins
// see the raw config (server-side use). saveConfig() preserves the stored
// key when a redacted config is posted back.
export async function GET(req: Request) {
  const identity = await resolveCallerIdentity(req);
  // Defense in depth: the middleware already 401s unauthenticated API
  // callers, but this handler must not serve config (even redacted) to a
  // caller with no valid identity if the middleware is ever bypassed.
  if (!identity.ok) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const isAdmin = identity.ok && identity.role === 'admin';
  const rawConfig = getConfig();
  if (isAdmin) {
    return NextResponse.json(rawConfig);
  }
  return NextResponse.json(redactConfigForApi(rawConfig));
}

function isPlainObject(v: unknown): v is Record<string, any> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Hunt-3 C-L15: the non-authoritative merge was a shallow top-level spread,
 * so a partial `{memory: {provider: 'mem0'}}` silently dropped every other
 * stored memory sub-key (cloudMode, recallBudgetTokens, writeBack, ...).
 * Deep-merge plain objects; arrays and scalars replace wholesale (an
 * upstreams array is a whole new list, not a patch).
 */
function deepMergeConfig(current: any, patch: any): any {
  if (!isPlainObject(current) || !isPlainObject(patch)) return patch;
  const out: Record<string, any> = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (isPlainObject(value) && isPlainObject(out[key])) {
      out[key] = deepMergeConfig(out[key], value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

export async function POST(req: Request) {
  const identity = await resolveCallerIdentity(req);
  // Defense in depth: the middleware already 401s unauthenticated API
  // callers and blocks forged elx_ tokens for this path, but this handler
  // must not save config for a caller with no valid identity if the
  // middleware is ever bypassed.
  if (!identity.ok) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  // M-1: config writes are admin-only. Operators could previously
  // rewrite upstreams, apiKeys (incl. file: SecretRefs — see H-1),
  // and egressPolicy, redirecting inference traffic to an attacker
  // endpoint and harvesting prompts. GET remains available (redacted)
  // to non-admins; only POST is gated here.
  if (identity.ok && identity.role !== 'admin') {
    return NextResponse.json({ error: 'Forbidden: only administrators can modify router configuration' }, { status: 403 });
  }

  let body: any;
  try {
    body = await req.json();
  } catch (err: any) {
    return NextResponse.json({ error: `Malformed JSON: ${err.message}` }, { status: 400 });
  }

  try {
    const current = getConfig();
    const url = new URL(req.url, 'http://localhost');
    const isAuthoritative =
      url.searchParams.get('authoritative') === '1' ||
      req.headers.get('x-eluvix-authoritative-apply') === '1';

    // Default POST merges over the live config so partial updates never silently
    // drop sections the caller did not mention (audit L-C1: egressPolicy/memory).
    // Authoritative full-graph applies from the Eluvix Visual Node Routing Editor
    // replace the live config so deleting optional nodes (memory, paperclip,
    // privacy, fallbackChains, etc.) actually removes them — while still
    // preserving egressPolicy when omitted so a local-only deployment never
    // fails open accidentally. ztAgent is preserved the same way (audit
    // M10): applying a layout that has no ZTAgent node must not silently
    // disarm the zero-trust gate; disabling it requires an explicit
    // ztAgent section in the applied config.
    const nextConfig = isAuthoritative
      ? {
          ...(current.egressPolicy !== undefined && body.egressPolicy === undefined
            ? { egressPolicy: current.egressPolicy }
            : {}),
          ...(current.ztAgent !== undefined && body.ztAgent === undefined
            ? { ztAgent: current.ztAgent }
            : {}),
          ...body
        }
      : deepMergeConfig(current, body);
    const updated = saveConfig(nextConfig);
    const isAdmin = identity.ok && identity.role === 'admin';
    if (isAdmin) {
      return NextResponse.json({ success: true, config: updated });
    }
    return NextResponse.json({ success: true, config: redactConfigForApi(updated) });
  } catch (error) {
    const err = error as Error;
    const isValidationError = err instanceof ConfigValidationError || err.message.startsWith('Invalid');
    if (isValidationError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    const { message, correlationId } = safeApiError(err, 'Failed to save configuration');
    return NextResponse.json({ error: message, correlationId }, { status: 500 });
  }
}
