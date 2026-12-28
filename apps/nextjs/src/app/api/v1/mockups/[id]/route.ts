import { NextResponse } from 'next/server';
import { hasMockupScopes } from '@eluvixos/router-core';
import { mockupService, requirePersonaCaller, parseJsonBody, personaErrorResponse } from '@/lib/persona-routes';
export const dynamic = 'force-dynamic';
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const caller = await requirePersonaCaller(req, 'mockup', hasMockupScopes, 'mockups');
  if (!caller.ok) return caller.response;
  try { return NextResponse.json(mockupService().getMockup(caller.identity.userId, (await ctx.params).id)); }
  catch (err) { return personaErrorResponse(err); }
}
/** POST/PATCH {decision:'accepted'|'rejected'} — records designer preference memory. */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const caller = await requirePersonaCaller(req, 'mockup', hasMockupScopes, 'mockups');
  if (!caller.ok) return caller.response;
  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.response;
  try {
    return NextResponse.json(await mockupService().decideMockup(
      caller.identity.userId, (await ctx.params).id, parsed.body?.decision));
  } catch (err) { return personaErrorResponse(err); }
}
export const PATCH = POST;
