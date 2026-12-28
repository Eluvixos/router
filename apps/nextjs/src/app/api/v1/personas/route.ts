import { NextResponse } from 'next/server';
import { listPersonas, canUsePersona, getRollingPersonaSpendUsd } from '@eluvixos/router-core';
import { getRouter } from '@/lib/router';
import { resolveCallerIdentity } from '@/lib/caller-identity';

export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/personas — personas available to the caller, filtered by
 * the credential's persona scopes. System prompts are not exposed.
 */
export async function GET(req: Request) {
  const identity = await resolveCallerIdentity(req);
  if (!identity.ok) {
    return NextResponse.json(
      {
        error: {
          message: `Authentication failed (${identity.reason}).`,
          type: 'invalid_request_error',
          code: identity.reason,
        },
      },
      { status: 401 }
    );
  }
  const personas = listPersonas(getRouter().getConfig()?.personas)
    .filter((p) => canUsePersona(p.id, identity.scopes))
    .map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description,
      voice: p.voice,
      modelTier: p.modelTier,
      toolAllowlist: p.toolAllowlist,
      memoryScopes: p.memoryScopes,
      readOnly: Boolean(p.readOnly),
      budget: p.budget ?? {},
      rolling24hSpendUsd: (() => {
        try { return getRollingPersonaSpendUsd(p.id, 24, identity.userId); }
        catch { return null; }
      })(),
    }));
  return NextResponse.json({ personas });
}
