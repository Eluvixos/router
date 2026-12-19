import { NextResponse } from 'next/server';
import { hasDomainWriteScopes } from '@eluvix/router-core';
import { approvalService, requirePersonaCaller, parseJsonBody, personaErrorResponse } from '@/lib/persona-routes';
export const dynamic = 'force-dynamic';
/** POST {decision, channel, payloadHash?}. Voice never approves merge/payment/health/finance/publish. */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const caller = await requirePersonaCaller(req, 'domain-write', hasDomainWriteScopes, 'approvals');
  if (!caller.ok) return caller.response;
  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.response;
  try {
    return NextResponse.json(await approvalService().decideApproval(
      caller.identity.userId, (await ctx.params).id, parsed.body));
  } catch (err) { return personaErrorResponse(err); }
}
