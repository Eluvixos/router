import { maybeProxyToEluvixBrain } from '@/lib/eluvix-brain-proxy';
import { NextResponse } from 'next/server';
import { parseJsonBody } from '@/lib/persona-routes';
import { getConfig } from '@/lib/router';
import {
  checkManifestScope,
  memoryCoreErrorResponse,
  requireSecretaryMemoryCaller,
  validScopeParam,
} from '@/lib/secretary-memory-routes';

export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/secretary/memory/extract { scope?, action?: 'extract'|'retention'|'export' }
 * extract: deterministic candidate extraction over episodic records
 * (propose-only; promotion stays tap-gated). retention: run the
 * per-scope deletion job for the caller. export: per-scope export
 * (only that scope, owner-scoped).
 */
export async function POST(req: Request) {
  const __brainProxy = await maybeProxyToEluvixBrain(req);
  if (__brainProxy) return __brainProxy;
  const auth = await requireSecretaryMemoryCaller(req, { write: true });
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body ?? {};
  const scope = validScopeParam(body.scope) ?? 'personal';
  const gate = checkManifestScope(req, caller, scope);
  if (!gate.ok) return gate.response;
  try {
    if (body.action === 'retention') {
      const config = getConfig() as any;
      return NextResponse.json(
        caller.core.runRetention({
          ownerId: caller.userId,
          // Retention deletes only inside the gated scope.
          scopes: [scope],
          retentionDaysByScope: config?.secretary?.memory?.retentionDaysByScope,
        })
      );
    }
    if (body.action === 'export') {
      return NextResponse.json(caller.core.exportScope({ ownerId: caller.userId, scope }));
    }
    return NextResponse.json(
      await caller.core.extractSemanticCandidates({ ownerId: caller.userId, scope })
    );
  } catch (err) {
    return memoryCoreErrorResponse(err);
  }
}
