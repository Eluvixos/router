import { maybeProxyToEluvixBrain } from '@/lib/eluvix-brain-proxy';
import { NextResponse } from 'next/server';
import { parseJsonBody } from '@/lib/persona-routes';
import {
  assertBodyChannel,
  checkManifestScope,
  memoryCoreErrorResponse,
  requireSecretaryMemoryCaller,
  validScopeParam,
} from '@/lib/secretary-memory-routes';

export const dynamic = 'force-dynamic';

/**
 * Forget-on-word (Phase 1b): POST /api/v1/secretary/memory/forget
 * { id? | scope? | query? } — tap-only, verifiable deletion across
 * episodic/semantic/procedural/debrief/FTS/embeddings/legacy items,
 * with audit counts and a post-deletion recount proof.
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
  const requestedScope = validScopeParam(body.scope);
  const gate = checkManifestScope(req, caller, requestedScope);
  if (!gate.ok) return gate.response;
  try {
    const result = caller.core.forget({
      ownerId: caller.userId,
      channel: caller.channel,
      id: typeof body.id === 'string' ? body.id : undefined,
      // Under a manifest, forget is confined to its scope unless an
      // explicit in-manifest scope was named.
      scope: gate.manifest ? gate.effectiveScope : requestedScope,
      query: typeof body.query === 'string' ? body.query : undefined,
    });
    return NextResponse.json({ channel: caller.channel, ...result });
  } catch (err) {
    return memoryCoreErrorResponse(err);
  }
}
