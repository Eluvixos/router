import { maybeProxyToEluvixBrain } from '@/lib/eluvix-brain-proxy';
import { NextResponse } from 'next/server';
import { hasSecretaryFeatureScopes } from '@eluvixos/router-core';
import { calendarService, requirePersonaCaller, parseJsonBody, personaErrorResponse } from '@/lib/persona-routes';
export const dynamic = 'force-dynamic';
/** Secretary reminders: GET list / POST create. Key needs reminders + persona:secretary (admin/session pass). */
export async function GET(req: Request) {
  const __brainProxy = await maybeProxyToEluvixBrain(req);
  if (__brainProxy) return __brainProxy;
  const caller = await requirePersonaCaller(req, 'reminders', (s) => hasSecretaryFeatureScopes(s, 'reminders'), 'reminders');
  if (!caller.ok) return caller.response;
  const url = new URL(req.url);
  try {
    const items = calendarService().listReminders(caller.identity.userId, { status: url.searchParams.get('status') ?? undefined, limit: Number(url.searchParams.get('limit')) || undefined });
    return NextResponse.json({ reminders: items }, { headers: { 'x-eluvix-persona': 'secretary' } });
  } catch (err) { return personaErrorResponse(err); }
}
export async function POST(req: Request) {
  const __brainProxy = await maybeProxyToEluvixBrain(req);
  if (__brainProxy) return __brainProxy;
  const caller = await requirePersonaCaller(req, 'reminders', (s) => hasSecretaryFeatureScopes(s, 'reminders'), 'reminders');
  if (!caller.ok) return caller.response;
  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.response;
  try {
    const item = calendarService().createReminder(caller.identity.userId, parsed.body);
    return NextResponse.json(item, { status: 201, headers: { 'x-eluvix-persona': 'secretary' } });
  } catch (err) { return personaErrorResponse(err); }
}
