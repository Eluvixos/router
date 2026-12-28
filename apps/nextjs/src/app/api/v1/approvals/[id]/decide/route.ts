import { maybeProxyToEluvixBrain } from '@/lib/eluvix-brain-proxy';
import { NextResponse } from 'next/server';
import {
  hasDomainWriteScopes,
  deriveApprovalChannel,
  assertBodyChannelMatchesDerived,
} from '@eluvixos/router-core';
import { approvalService, checkSecretaryZtAgentGate, requirePersonaCaller, parseJsonBody, personaErrorResponse } from '@/lib/persona-routes';
export const dynamic = 'force-dynamic';
/**
 * POST {decision, payloadHash?}. The decision channel is derived
 * server-side from the proved credential (session/admin = tap,
 * voice-scoped key = voice, other keys = api); a body-supplied
 * channel that disagrees is refused (Phase 1a hole closure).
 * Voice never approves merge/payment/health/finance/publish.
 */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const __brainProxy = await maybeProxyToEluvixBrain(req);
  if (__brainProxy) return __brainProxy;
  const caller = await requirePersonaCaller(req, 'domain-write', hasDomainWriteScopes, 'approvals');
  if (!caller.ok) return caller.response;
  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.response;
  const id = (await ctx.params).id;
  const channel = deriveApprovalChannel({
    via: caller.identity.via,
    scopes: caller.identity.scopes,
  });
  const ztDenial = await checkSecretaryZtAgentGate(
    caller.identity,
    'approvals.decide',
    `/api/v1/approvals/${id}/decide`,
    `${parsed.body?.decision || ''} ${channel}`
  );
  if (ztDenial) return ztDenial;
  try {
    assertBodyChannelMatchesDerived(parsed.body?.channel, channel);
    return NextResponse.json(await approvalService().decideApproval(
      caller.identity.userId, id, {
        decision: parsed.body?.decision,
        channel,
        payloadHash: parsed.body?.payloadHash,
      }));
  } catch (err) { return personaErrorResponse(err); }
}
