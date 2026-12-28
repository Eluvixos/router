import { maybeProxyToEluvixBrain } from '@/lib/eluvix-brain-proxy';
import { NextResponse } from 'next/server';
import {
  detectCalendarConflicts,
  findFreeCalendarSlots,
  hasDomainWriteScopes,
  hasSecretaryFeatureScopes,
  pushEventToCalDav,
} from '@eluvixos/router-core';
import { calendarService, requirePersonaCaller, parseJsonBody, personaErrorResponse } from '@/lib/persona-routes';
import { getRouter } from '@/lib/router';
export const dynamic = 'force-dynamic';
/** Secretary calendar: GET list / POST create. Key needs calendar + persona:secretary (admin/session pass). */
export async function GET(req: Request) {
  const __brainProxy = await maybeProxyToEluvixBrain(req);
  if (__brainProxy) return __brainProxy;
  const caller = await requirePersonaCaller(req, 'calendar', (s) => hasSecretaryFeatureScopes(s, 'calendar'), 'calendar');
  if (!caller.ok) return caller.response;
  const url = new URL(req.url);
  const from = url.searchParams.get('from') ?? undefined;
  const to = url.searchParams.get('to') ?? undefined;
  const includeConflictsRaw = url.searchParams.get('includeConflicts')?.trim().toLowerCase();
  const includeConflicts = includeConflictsRaw === '1' || includeConflictsRaw === 'true';
  const freeSlotRaw = url.searchParams.get('freeSlotMinutes');
  const freeSlotMinutes = freeSlotRaw !== null ? Number(freeSlotRaw) : NaN;
  try {
    const svc = calendarService();
    const items = svc.listEvents(caller.identity.userId, { from, to, limit: Number(url.searchParams.get('limit')) || undefined });
    const payload: Record<string, unknown> = { events: items };
    if (includeConflicts) {
      payload.conflicts = detectCalendarConflicts(items);
    }
    if (Number.isFinite(freeSlotMinutes) && freeSlotMinutes > 0) {
      const cfg = getRouter().getConfig() as any;
      payload.freeSlots = findFreeCalendarSlots(svc, caller.identity.userId, {
        from,
        to,
        durationMinutes: freeSlotMinutes,
        timeZone: url.searchParams.get('tz')?.trim() || cfg?.calendar?.timezone || cfg?.briefings?.timezone,
      });
    }
    return NextResponse.json(payload, { headers: { 'x-eluvix-persona': 'secretary' } });
  } catch (err) { return personaErrorResponse(err); }
}
export async function POST(req: Request) {
  const __brainProxy = await maybeProxyToEluvixBrain(req);
  if (__brainProxy) return __brainProxy;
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
