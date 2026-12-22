import { NextResponse } from 'next/server';
import { hasDomainWriteScopes } from '@eluvix/router-core';
import { approvalService, requirePersonaCaller, personaErrorResponse } from '@/lib/persona-routes';
export const dynamic = 'force-dynamic';
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const caller = await requirePersonaCaller(req, 'domain-write', hasDomainWriteScopes, 'approvals');
  if (!caller.ok) return caller.response;
  try { return NextResponse.json(approvalService().getApproval(caller.identity.userId, (await ctx.params).id)); }
  catch (err) { return personaErrorResponse(err); }
}
