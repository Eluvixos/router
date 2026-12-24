import { NextResponse } from 'next/server';
import { parseJsonBody } from '@/lib/persona-routes';
import {
  assertBodyChannel,
  memoryCoreErrorResponse,
  requireSecretaryMemoryCaller,
} from '@/lib/secretary-memory-routes';

export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/secretary/debrief/resolve { id, resolution, approveGuess?, dismiss? }
 * Tap-only, one item at a time. Resolving creates a semantic
 * candidate from the proposed guess; approveGuess confirms it in the
 * same tap. Silence never resolves anything.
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
    return NextResponse.json(
      caller.core.resolveDebrief({
        ownerId: caller.userId,
        id: String(body.id ?? ''),
        channel: caller.channel,
        resolution: String(body.resolution ?? ''),
        approveGuess: body.approveGuess === true,
        dismiss: body.dismiss === true,
      })
    );
  } catch (err) {
    return memoryCoreErrorResponse(err);
  }
}
