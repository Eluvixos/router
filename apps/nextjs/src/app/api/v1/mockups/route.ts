import { NextResponse } from 'next/server';
import { hasMockupScopes } from '@eluvixos/router-core';
import { mockupService, requirePersonaCaller, parseJsonBody, personaErrorResponse } from '@/lib/persona-routes';
export const dynamic = 'force-dynamic';
/** Designer mockups: POST create (validated spec -> escaped HTML), GET list. Key needs mockup + persona:designer. */
export async function GET(req: Request) {
  const caller = await requirePersonaCaller(req, 'mockup', hasMockupScopes, 'mockups');
  if (!caller.ok) return caller.response;
  const limit = Number(new URL(req.url).searchParams.get('limit')) || undefined;
  return NextResponse.json(
    { mockups: mockupService().listMockups(caller.identity.userId, limit) },
    { headers: { 'x-eluvix-persona': 'designer' } });
}
export async function POST(req: Request) {
  const caller = await requirePersonaCaller(req, 'mockup', hasMockupScopes, 'mockups');
  if (!caller.ok) return caller.response;
  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.response;
  try {
    const mockup = mockupService().createMockup(caller.identity.userId, parsed.body?.spec ?? parsed.body);
    return NextResponse.json(mockup, { status: 201, headers: { 'x-eluvix-persona': 'designer' } });
  } catch (err) { return personaErrorResponse(err); }
}
