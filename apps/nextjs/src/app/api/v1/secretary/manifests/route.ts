import { NextResponse } from 'next/server';
import {
  canUsePersona,
  getAutonomyDefaults,
  mintScopeManifest,
  switchScopeManifest,
  loadManifestForOwner,
  ManifestError,
  SCOPE_TEMPLATES,
} from '@eluvix/router-core';
import { resolveCallerIdentity } from '@/lib/caller-identity';
import { parseJsonBody } from '@/lib/persona-routes';
import { getRouter } from '@/lib/router';

export const dynamic = 'force-dynamic';

/**
 * Secretary scope manifests (Phase 1a).
 *
 * POST /api/v1/secretary/manifests { scope, purpose?, ttlHours?,
 * autonomyPerTask?, switchFromManifestId? }
 * Mints a server-signed manifest intersecting the proved identity's
 * scopes with the requested scope template. Grants are never taken
 * from the body. Private scopes (health/family) fail closed without
 * their domain grant. With switchFromManifestId, the old manifest is
 * closed first (scope switch; packets never carry over).
 *
 * Two-layer auth: middleware format-checks elx_ tokens; this handler
 * resolves the caller identity on disk and scopes everything to it.
 */
export async function POST(req: Request) {
  const identity = await resolveCallerIdentity(req, { requiredScope: 'chat' });
  if (!identity.ok) {
    const status = identity.reason === 'insufficient-scope' ? 403 : 401;
    return NextResponse.json(
      { error: { message: `Authentication failed (${identity.reason}).`, code: identity.reason } },
      { status }
    );
  }
  if (identity.role === 'readonly') {
    return NextResponse.json(
      { error: { message: 'Forbidden: read-only users cannot mint manifests.', code: 'forbidden_readonly_user' } },
      { status: 403 }
    );
  }
  if (!canUsePersona('secretary', identity.scopes)) {
    return NextResponse.json(
      { error: { message: 'API key scopes do not allow persona: secretary', code: 'persona_forbidden' } },
      { status: 403 }
    );
  }
  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body ?? {};
  const scope = typeof body.scope === 'string' ? body.scope.trim().toLowerCase() : '';
  if (!scope || !SCOPE_TEMPLATES[scope]) {
    return NextResponse.json(
      {
        error: {
          message: `Unknown secretary scope: ${scope || '(missing)'}. Known: ${Object.keys(SCOPE_TEMPLATES).join(', ')}`,
          code: 'unknown_scope',
        },
      },
      { status: 400 }
    );
  }
  const signingKey = (getRouter().getConfig() as any)?.secretary?.manifestSigningKey;
  try {
    const mintInput = {
      identity: { userId: identity.userId, scopes: identity.scopes, via: identity.via },
      scope,
      purpose: typeof body.purpose === 'string' ? body.purpose : undefined,
      ttlHours: typeof body.ttlHours === 'number' ? body.ttlHours : undefined,
      autonomyPerTask:
        body.autonomyPerTask && typeof body.autonomyPerTask === 'object'
          ? body.autonomyPerTask
          : undefined,
      // Owner-persisted console defaults apply at mint (Phase 1c);
      // explicit body autonomy wins per task.
      autonomyDefaults: getAutonomyDefaults(identity.userId).overrides,
      signingKey,
    };
    const result =
      typeof body.switchFromManifestId === 'string' && body.switchFromManifestId
        ? switchScopeManifest({
            ...mintInput,
            current: loadManifestForOwner({
              id: body.switchFromManifestId,
              ownerId: identity.userId,
              signingKey,
            }),
          })
        : mintScopeManifest(mintInput);
    return NextResponse.json(
      { manifest: result.manifest, notices: result.notices },
      {
        status: 201,
        headers: {
          'x-eluvix-manifest': result.manifest.id,
          'x-eluvix-scope': result.manifest.scope,
        },
      }
    );
  } catch (err) {
    if (err instanceof ManifestError) {
      return NextResponse.json(
        {
          error: { message: err.message, code: err.code },
          secretary: { action: 'stop-and-ask', code: err.code, notices: err.notices },
        },
        { status: err.code === 'not_found' ? 404 : 403, headers: { 'x-eluvix-scope': scope } }
      );
    }
    throw err;
  }
}
