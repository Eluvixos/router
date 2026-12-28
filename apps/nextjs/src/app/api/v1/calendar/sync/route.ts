import { maybeProxyToEluvixBrain } from '@/lib/eluvix-brain-proxy';
import { NextResponse } from 'next/server';
import {
  CalendarSyncError,
  hasDomainWriteScopes,
  hasSecretaryFeatureScopes,
  syncCalDavCalendar,
  syncIcsFeed,
} from '@eluvixos/router-core';
import { calendarService, parseJsonBody, requirePersonaCaller } from '@/lib/persona-routes';
import { getRouter } from '@/lib/router';

export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/calendar/sync — Sync read-only .ics feeds and bidirectional CalDAV.
 * Key needs `calendar` + `persona:secretary`; outbound CalDAV writes also require
 * `domain-write` + `config.calendar.caldav.writeEnabled === true`.
 */
export async function POST(req: Request) {
  const __brainProxy = await maybeProxyToEluvixBrain(req);
  if (__brainProxy) return __brainProxy;
  const caller = await requirePersonaCaller(
    req,
    'calendar',
    (s) => hasSecretaryFeatureScopes(s, 'calendar'),
    'calendar sync'
  );
  if (!caller.ok) return caller.response;

  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.response;
  const requestedDir = parsed.body?.direction;
  const direction: 'pull' | 'push' | 'bidirectional' =
    requestedDir === 'pull' || requestedDir === 'push' || requestedDir === 'bidirectional'
      ? requestedDir
      : 'bidirectional';

  const calendarConfig = (getRouter().getConfig() as any)?.calendar;
  const canWrite = hasDomainWriteScopes(caller.identity.scopes);
  if ((direction === 'push' || (direction === 'bidirectional' && calendarConfig?.caldav?.writeEnabled)) && !canWrite) {
    if (direction === 'push') {
      return NextResponse.json(
        {
          error: {
            message: 'Outbound CalDAV push requires the "domain-write" scope with "persona:secretary".',
            code: 'insufficient-scope',
          },
        },
        { status: 403 }
      );
    }
  }

  const effectiveDirection: 'pull' | 'push' | 'bidirectional' =
    direction === 'bidirectional' && !canWrite ? 'pull' : direction;

  const svc = calendarService();
  const icsResults = [];
  const errors: string[] = [];

  if (effectiveDirection !== 'push') {
    for (const feed of calendarConfig?.icsFeeds ?? []) {
      if (feed.enabled === false) continue;
      try {
        icsResults.push(await syncIcsFeed(svc, caller.identity.userId, feed));
      } catch (err) {
        errors.push(`ICS feed ${feed.id}: ${err instanceof Error ? err.message : 'sync failed'}`);
      }
    }
  }

  let caldavResult = null;
  if (calendarConfig?.caldav?.enabled) {
    try {
      caldavResult = await syncCalDavCalendar(svc, caller.identity.userId, calendarConfig.caldav, {
        direction: effectiveDirection,
      });
    } catch (err) {
      if (err instanceof CalendarSyncError) {
        const status =
          err.code === 'write_disabled'
            ? 403
            : err.code === 'invalid_config'
              ? 400
              : err.code === 'ssrf_blocked'
                ? 403
                : 502;
        return NextResponse.json(
          { error: { message: err.message, code: err.code } },
          { status }
        );
      }
      errors.push(`CalDAV: ${err instanceof Error ? err.message : 'sync failed'}`);
    }
  }

  return NextResponse.json(
    {
      syncedAt: new Date().toISOString(),
      direction: effectiveDirection,
      ics: icsResults,
      caldav: caldavResult,
      ...(errors.length > 0 ? { errors } : {}),
    },
    { headers: { 'x-eluvix-persona': 'secretary' } }
  );
}
