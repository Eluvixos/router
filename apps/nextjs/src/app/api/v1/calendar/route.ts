import { NextResponse } from 'next/server';
import { hasSecretaryFeatureScopes } from '@eluvix/router-core';
import { calendarService, requirePersonaCaller, parseJsonBody, personaErrorResponse } from '@/lib/persona-routes';
export const dynamic = 'force-dynamic';
/** Secretary calendar: GET list / POST create. Key needs calendar + persona:secretary (admin/session pass). */
export async function GET(req: Request) {
  const caller = await requirePersonaCaller(req, 'calendar', (s) => hasSecretaryFeatureScopes(s, 'calendar'), 'calendar');
  if (!caller.ok) return caller.response;
  const url = new URL(req.url);
  try {
    const items = calendarService().listEvents(caller.identity.userId, { from: url.searchParams.get('from') ?? undefined, to: url.searchParams.get('to') ?? undefined, limit: Number(url.searchParams.get('limit')) || undefined });
    return NextResponse.json({ events: items }, { headers: { 'x-eluvix-persona': 'secretary' } });
  } catch (err) { return personaErrorResponse(err); }
}
export async function POST(req: Request) {
  const caller = await requirePersonaCaller(req, 'calendar', (s) => hasSecretaryFeatureScopes(s, 'calendar'), 'calendar');
  if (!caller.ok) return caller.response;
  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.response;
  try {
    const item = calendarService().createEvent(caller.identity.userId, parsed.body);
    return NextResponse.json(item, { status: 201, headers: { 'x-eluvix-persona': 'secretary' } });
  } catch (err) { return personaErrorResponse(err); }
}
