import { NextResponse } from 'next/server';
import { parseJsonBody } from '@/lib/persona-routes';
import {
  assertBodyChannel,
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
  const auth = await requireSecretaryMemoryCaller(req, { write: true });
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body ?? {};
  const channelError = assertBodyChannel(body, caller);
  if (channelError) return channelError;
  try {
    const result = caller.core.forget({
      ownerId: caller.userId,
      channel: caller.channel,
      id: typeof body.id === 'string' ? body.id : undefined,
      scope: validScopeParam(body.scope),
      query: typeof body.query === 'string' ? body.query : undefined,
    });
    return NextResponse.json({ channel: caller.channel, ...result });
  } catch (err) {
    return memoryCoreErrorResponse(err);
  }
}
