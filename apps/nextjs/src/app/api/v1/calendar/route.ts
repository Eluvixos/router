import { NextResponse } from 'next/server';
import {
  hasDomainWriteScopes,
  hasSecretaryFeatureScopes,
  pushEventToCalDav,
} from '@eluvix/router-core';
import { calendarService, requirePersonaCaller, parseJsonBody, personaErrorResponse } from '@/lib/persona-routes';
import { getRouter } from '@/lib/router';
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
    const svc = calendarService();
    let item = svc.createEvent(caller.identity.userId, parsed.body);
    const caldav = (getRouter().getConfig() as any)?.calendar?.caldav;
    let caldavSync: { pushed: boolean; error?: string } | undefined;
    if (caldav?.enabled && caldav?.writeEnabled && caldav?.autoPush && hasDomainWriteScopes(caller.identity.scopes)) {
      try {
        const pushRes = await pushEventToCalDav(item, caldav);
        item = svc.updateEvent(caller.identity.userId, item.id, {
          uid: pushRes.uid,
          remoteHref: pushRes.remoteHref,
          ...(pushRes.etag ? { etag: pushRes.etag } : {}),
          externalSource: 'caldav',
        });
        caldavSync = { pushed: true };
      } catch (err) {
        caldavSync = { pushed: false, error: err instanceof Error ? err.message : 'push failed' };
      }
    }
    return NextResponse.json(
      caldavSync ? { ...item, caldavSync } : item,
      { status: 201, headers: { 'x-eluvix-persona': 'secretary' } }
    );
  } catch (err) { return personaErrorResponse(err); }
}
