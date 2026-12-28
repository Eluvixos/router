import { maybeProxyToEluvixBrain } from '@/lib/eluvix-brain-proxy';
import { NextResponse } from 'next/server';
import { hasDomainWriteScopes, pendingApprovalsNeedsUser } from '@eluvixos/router-core';
import { approvalService, checkSecretaryZtAgentGate, requirePersonaCaller, parseJsonBody, personaErrorResponse } from '@/lib/persona-routes';
export const dynamic = 'force-dynamic';
/** Approvals: POST create pending (payload-hashed), GET list. Key needs domain-write + persona:secretary. */
export async function GET(req: Request) {
  const __brainProxy = await maybeProxyToEluvixBrain(req);
  if (__brainProxy) return __brainProxy;
  const caller = await requirePersonaCaller(req, 'domain-write', hasDomainWriteScopes, 'approvals');
  if (!caller.ok) return caller.response;
  const url = new URL(req.url);
  const approvals = approvalService().listApprovals(
    caller.identity.userId, url.searchParams.get('status') ?? undefined,
    Number(url.searchParams.get('limit')) || undefined);
  return NextResponse.json({ approvals, needsUser: pendingApprovalsNeedsUser(approvals) });
}
export async function POST(req: Request) {
  const __brainProxy = await maybeProxyToEluvixBrain(req);
  if (__brainProxy) return __brainProxy;
  const caller = await requirePersonaCaller(req, 'domain-write', hasDomainWriteScopes, 'approvals');
  if (!caller.ok) return caller.response;
  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.response;
  const ztDenial = await checkSecretaryZtAgentGate(
    caller.identity,
    'approvals.create',
    '/api/v1/approvals',
    [parsed.body?.kind, parsed.body?.title, JSON.stringify(parsed.body?.payload ?? {})].join('\n')
  );
  if (ztDenial) return ztDenial;
  try {
    const approval = approvalService().createApproval(caller.identity.userId, parsed.body);
    return NextResponse.json(approval, { status: 201 });
  } catch (err) { return personaErrorResponse(err); }
}
