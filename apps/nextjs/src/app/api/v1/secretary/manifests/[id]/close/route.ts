import { maybeProxyToEluvixBrain } from '@/lib/eluvix-brain-proxy';
import { NextResponse } from 'next/server';
import { closeScopeManifest, ManifestError } from '@eluvixos/router-core';
import { resolveCallerIdentity } from '@/lib/caller-identity';

export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/secretary/manifests/:id/close — close a manifest the
 * caller owns (scope switch / conversation end). Owner-scoped: another
 * user's manifest reads as not found. Audit-logged server-side.
 */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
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
      { error: { message: 'Forbidden: read-only users cannot close manifests.', code: 'forbidden_readonly_user' } },
      { status: 403 }
    );
  }
  const id = (await ctx.params).id;
  try {
    const result = closeScopeManifest({ id, ownerId: identity.userId });
    return NextResponse.json(
      { closed: result.closed, manifestId: result.manifest.id, scope: result.manifest.scope },
      { headers: { 'x-eluvix-manifest': result.manifest.id, 'x-eluvix-scope': result.manifest.scope } }
    );
  } catch (err) {
    if (err instanceof ManifestError) {
      return NextResponse.json(
        { error: { message: err.message, code: err.code } },
        { status: err.code === 'not_found' ? 404 : 403 }
      );
    }
    throw err;
  }
}
