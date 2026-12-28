import { NextResponse } from 'next/server';
import {
  canUsePersona,
  deriveApprovalChannel,
  getSecretaryMemoryCore,
  intersectManifestWithCredential,
  loadManifestForOwner,
  ManifestError,
  MemoryCoreError,
  type MemoryChannel,
  type ScopeManifest,
  type SecretaryMemoryCore,
} from '@eluvixos/router-core';
import { resolveCallerIdentity } from '@/lib/caller-identity';
import { getConfig } from '@/lib/router';

/**
 * Shared auth for Secretary memory-core routes (Phase 1b).
 *
 * Two-layer auth per AGENTS.md: middleware format-checks elx_ tokens;
 * every handler here resolves the proved identity on disk, requires
 * persona:secretary, and scopes all memory access to that owner.
 * The decide/forget/resolve channel is credential-derived (session /
 * admin = tap, voice-scoped key = voice, other keys = api) — a body
 * channel that disagrees is refused, exactly as approvals (P1a).
 */
export interface SecretaryMemoryCaller {
  userId: string;
  scopes?: string[];
  via: string;
  channel: MemoryChannel;
  core: SecretaryMemoryCore;
}

export async function requireSecretaryMemoryCaller(
  req: Request,
  opts: { write?: boolean } = {}
): Promise<
  | { ok: true; caller: SecretaryMemoryCaller }
  | { ok: false; response: NextResponse }
> {
  const identity = await resolveCallerIdentity(req, { requiredScope: 'chat' });
  if (!identity.ok) {
    const status = identity.reason === 'insufficient-scope' ? 403 : 401;
    return {
      ok: false,
      response: NextResponse.json(
        { error: { message: `Authentication failed (${identity.reason}).`, code: identity.reason } },
        { status }
      ),
    };
  }
  if (opts.write && identity.role === 'readonly') {
    return {
      ok: false,
      response: NextResponse.json(
        { error: { message: 'Forbidden: read-only users cannot modify secretary memory.', code: 'forbidden_readonly_user' } },
        { status: 403 }
      ),
    };
  }
  if (!canUsePersona('secretary', identity.scopes)) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: { message: 'API key scopes do not allow persona: secretary', code: 'persona_forbidden' } },
        { status: 403 }
      ),
    };
  }
  const config = getConfig() as any;
  return {
    ok: true,
    caller: {
      userId: identity.userId,
      scopes: identity.scopes,
      via: identity.via,
      channel: deriveApprovalChannel(identity),
      core: getSecretaryMemoryCore({
        guardConfig: {
          promptGuard: config?.promptGuard,
          privacyGuard: config?.privacyGuard,
        },
      }),
    },
  };
}

/**
 * Manifest gate where applicable: when the caller presents
 * x-eluvix-manifest, it must be owner-valid and the requested scope
 * must be inside its read partitions (or its own scope). Returns an
 * error response, or the manifest / null when none was presented.
 */
export function checkManifestScope(
  req: Request,
  caller: SecretaryMemoryCaller,
  requestedScope?: string
):
  | { ok: true; manifest: ScopeManifest | null; effectiveScope?: string }
  | { ok: false; response: NextResponse } {
  const manifestId = req.headers.get('x-eluvix-manifest')?.trim();
  if (!manifestId) {
    // Private partitions fail closed for API/voice keys: without a
    // manifest, health/family need the matching domain:<scope> grant
    // (tap = session/admin keeps full owner access).
    const PRIVATE_SCOPES = ['health', 'family'];
    if (
      requestedScope && PRIVATE_SCOPES.includes(requestedScope) &&
      caller.channel !== 'tap' &&
      !(caller.scopes ?? []).some(
        (s) => s === '*' || s.toLowerCase() === `domain:${requestedScope}`
      )
    ) {
      return {
        ok: false,
        response: NextResponse.json(
          {
            error: {
              message: `Scope '${requestedScope}' requires a domain:${requestedScope} grant or a manifest.`,
              code: 'scope_not_granted',
            },
            secretary: { action: 'stop-and-ask', code: 'scope_not_granted' },
          },
          { status: 403 }
        ),
      };
    }
    // No manifest and no scope: API/voice keys default to the
    // personal partition — never an unscoped cross-partition read
    // that would include private scopes. Tap (session/admin owner)
    // keeps full owner access.
    return {
      ok: true,
      manifest: null,
      effectiveScope: requestedScope ?? (caller.channel === 'tap' ? undefined : 'personal'),
    };
  }
  const config = getConfig() as any;
  try {
    // Reuse re-intersects with the presenting credential, as in chat:
    // a broader key's manifest must not widen a narrower key.
    const manifest = intersectManifestWithCredential({
      manifest: loadManifestForOwner({
        id: manifestId,
        ownerId: caller.userId,
        signingKey: config?.secretary?.manifestSigningKey,
      }),
      scopes: caller.scopes,
      signingKey: config?.secretary?.manifestSigningKey,
    }).manifest;
    if (
      requestedScope &&
      requestedScope !== manifest.scope &&
      !manifest.memory.readPartitions.includes(requestedScope)
    ) {
      return {
        ok: false,
        response: NextResponse.json(
          {
            error: {
              message: `Scope '${requestedScope}' is not in the '${manifest.scope}' manifest; switch scope first.`,
              code: 'scope_not_granted',
            },
            secretary: { action: 'stop-and-ask', code: 'scope_not_granted' },
          },
          { status: 403, headers: { 'x-eluvix-manifest': manifest.id, 'x-eluvix-scope': manifest.scope } }
        ),
      };
    }
    // No explicit scope under a manifest means the manifest's own
    // scope — never an unscoped cross-partition read.
    return { ok: true, manifest, effectiveScope: requestedScope ?? manifest.scope };
  } catch (err) {
    if (err instanceof ManifestError) {
      return {
        ok: false,
        response: NextResponse.json(
          { error: { message: err.message, code: err.code } },
          { status: err.code === 'not_found' ? 404 : 403 }
        ),
      };
    }
    throw err;
  }
}

/** Refuse a body-supplied channel that disagrees with the derived one. */
export function assertBodyChannel(body: any, caller: SecretaryMemoryCaller): NextResponse | null {
  if (body?.channel === undefined || body?.channel === null || body?.channel === '') return null;
  if (String(body.channel).trim().toLowerCase() !== caller.channel) {
    return NextResponse.json(
      {
        error: {
          message: `Channel is derived from the credential (${caller.channel}); a body-supplied channel that disagrees is refused.`,
          code: 'channel_mismatch',
        },
      },
      { status: 403 }
    );
  }
  return null;
}

export function memoryCoreErrorResponse(err: unknown): NextResponse {
  if (err instanceof MemoryCoreError) {
    const status =
      err.code === 'not_found' ? 404 : err.code === 'tap_required' || err.code === 'forbidden' ? 403 : 400;
    return NextResponse.json(
      { error: { message: err.message, code: err.code } },
      { status }
    );
  }
  throw err;
}

export function validScopeParam(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const scope = raw.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9-]{0,63}$/.test(scope) ? scope : undefined;
}
