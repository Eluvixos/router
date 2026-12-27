import { maybeProxyToEluvixBrain } from '@/lib/eluvix-brain-proxy';
import { NextResponse } from 'next/server';
import { parseJsonBody } from '@/lib/persona-routes';
import {
  assertBodyChannel,
  checkManifestScope,
  memoryCoreErrorResponse,
  requireSecretaryMemoryCaller,
} from '@/lib/secretary-memory-routes';

export const dynamic = 'force-dynamic';

/**
 * Tap-only promotion decisions (Phase 1b).
 * POST /api/v1/secretary/memory/promotions/decide
 * { kind?: 'semantic'|'procedural', decisions: [{id, decision:'approve'|'reject'}] }
 * Channel is credential-derived; voice/api credentials get 403
 * tap_required. Batched; confirming supersedes conflicts.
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
  const channelError = assertBodyChannel(body, caller);
  if (channelError) return channelError;
  const decisions = Array.isArray(body.decisions)
    ? body.decisions
        .filter((d: any) => d && typeof d.id === 'string' && (d.decision === 'approve' || d.decision === 'reject'))
        .map((d: any) => ({ id: d.id, decision: d.decision }))
    : [];
  if (decisions.length === 0) {
    return NextResponse.json(
      { error: { message: 'decisions: [{id, decision}] is required.', code: 'invalid_input' } },
      { status: 400 }
    );
  }
  const gate = checkManifestScope(req, caller, undefined);
  if (!gate.ok) return gate.response;
  if (gate.manifest) {
    const allowed = new Set([gate.manifest.scope, ...gate.manifest.memory.readPartitions]);
    const outside = decisions.some((d: any) => {
      const item =
        body.kind === 'procedural'
          ? caller.core.getProceduralById({ ownerId: caller.userId, id: d.id })
          : caller.core.getSemanticById({ ownerId: caller.userId, id: d.id });
      return item !== null && !allowed.has(item.scope);
    });
    if (outside) {
      return NextResponse.json(
        { error: { message: 'Decision item is outside the manifest scope; switch scope first.', code: 'scope_not_granted' } },
        { status: 403 }
      );
    }
  }
  try {
    const result =
      body.kind === 'procedural'
        ? caller.core.decideProceduralRules({ ownerId: caller.userId, channel: caller.channel, decisions })
        : caller.core.decideSemanticCandidates({ ownerId: caller.userId, channel: caller.channel, decisions });
    return NextResponse.json({ channel: caller.channel, ...result });
  } catch (err) {
    return memoryCoreErrorResponse(err);
  }
}
