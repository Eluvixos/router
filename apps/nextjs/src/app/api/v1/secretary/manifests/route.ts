import { maybeProxyToEluvixBrain } from '@/lib/eluvix-brain-proxy';
import { NextResponse } from 'next/server';
import {
  canUsePersona,
  createDbManifestStore,
  getAutonomyDefaults,
  isManifestActive,
  loadManifestToolCallCounts,
  mintScopeManifest,
  switchScopeManifest,
  loadManifestForOwner,
  ManifestError,
  SCOPE_TEMPLATES,
} from '@eluvixos/router-core';
import { resolveCallerIdentity } from '@/lib/caller-identity';
import { parseJsonBody } from '@/lib/persona-routes';
import { getRouter } from '@/lib/router';

export const dynamic = 'force-dynamic';

/**
 * Secretary scope manifests (Phase 1a / Phase 1c).
 *
 * GET /api/v1/secretary/manifests?limit=20&activeOnly=1
 * Lists the caller's manifests with active status, persisted per-tool call
 * counts, configured defaultScope / autonomyPerTask, and scope templates.
 *
 * POST /api/v1/secretary/manifests { scope, purpose?, ttlHours?,
 * autonomyPerTask?, switchFromManifestId? }
 * Mints a server-signed manifest intersecting the proved identity's
 * scopes with the requested scope template. Configured
 * `config.secretary.autonomyPerTask` defaults apply underneath request
 * overrides. Grants are never taken from the body. Private scopes
 * (health/family) fail closed without their domain grant.
 */
export async function GET(req: Request) {
  const __brainProxy = await maybeProxyToEluvixBrain(req);
  if (__brainProxy) return __brainProxy;
  const identity = await resolveCallerIdentity(req, { requiredScope: 'chat' });
  if (!identity.ok) {
    const status = identity.reason === 'insufficient-scope' ? 403 : 401;
    return NextResponse.json(
      { error: { message: `Authentication failed (${identity.reason}).`, code: identity.reason } },
      { status }
    );
  }
  if (!canUsePersona('secretary', identity.scopes)) {
    return NextResponse.json(
      { error: { message: 'API key scopes do not allow persona: secretary', code: 'persona_forbidden' } },
      { status: 403 }
    );
  }
  const url = new URL(req.url);
  const limit = Math.max(1, Math.min(100, parseInt(url.searchParams.get('limit') || '20', 10) || 20));
  const activeOnlyParam = url.searchParams.get('activeOnly')?.trim().toLowerCase();
  const activeOnly = activeOnlyParam === '1' || activeOnlyParam === 'true';
  const config = getRouter().getConfig() as any;

  const signingKey = config?.secretary?.manifestSigningKey;
  const records = createDbManifestStore().listByOwner(identity.userId, limit);
  const manifests = records
    .map((rec) => {
      const active = !rec.closedAt && isManifestActive(rec.manifest, new Date(), signingKey);
      return {
        manifest: rec.manifest,
        closedAt: rec.closedAt,
        active,
        toolCallCounts: loadManifestToolCallCounts(rec.manifest.id),
      };
    })
    .filter((entry) => (!activeOnly ? true : entry.active));

  const templates = Object.values(SCOPE_TEMPLATES).map((t) => ({
    scope: t.scope,
    purpose: t.purpose,
    modelCeiling: t.modelCeiling,
    ...(t.requiredDomain ? { requiredDomain: t.requiredDomain } : {}),
    tools: t.tools.map((tool) => ({
      tool: tool.tool,
      maxCalls: tool.maxCalls,
      approval: tool.approval,
    })),
  }));

  return NextResponse.json({
    ownerId: identity.userId,
    defaultScope: config?.secretary?.defaultScope || 'personal',
    configuredAutonomyPerTask: config?.secretary?.autonomyPerTask ?? {},
    manifests,
    templates,
  });
}

export async function POST(req: Request) {
  const __brainProxy = await maybeProxyToEluvixBrain(req);
  if (__brainProxy) return __brainProxy;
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
  const secretaryConfig = (getRouter().getConfig() as any)?.secretary;
  const signingKey = secretaryConfig?.manifestSigningKey;
  const configuredAutonomy =
    secretaryConfig?.autonomyPerTask && typeof secretaryConfig.autonomyPerTask === 'object'
      ? secretaryConfig.autonomyPerTask
      : undefined;
  const bodyAutonomy =
    body.autonomyPerTask && typeof body.autonomyPerTask === 'object'
      ? body.autonomyPerTask
      : undefined;
  // Autonomy precedence at mint: explicit body > owner-persisted
  // console overrides > config.secretary.autonomyPerTask defaults.
  // Config + persisted ride in autonomyDefaults (persisted wins);
  // the explicit body value rides in autonomyPerTask (wins overall).
  const autonomyDefaults = {
    ...(configuredAutonomy ?? {}),
    ...getAutonomyDefaults(identity.userId).overrides,
  };
  try {
    const mintInput = {
      identity: { userId: identity.userId, scopes: identity.scopes, via: identity.via },
      scope,
      purpose: typeof body.purpose === 'string' ? body.purpose : undefined,
      ttlHours: typeof body.ttlHours === 'number' ? body.ttlHours : undefined,
      autonomyPerTask: bodyAutonomy,
      autonomyDefaults,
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
