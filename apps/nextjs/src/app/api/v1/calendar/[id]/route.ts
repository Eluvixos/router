import { maybeProxyToEluvixBrain } from '@/lib/eluvix-brain-proxy';
import { NextResponse } from 'next/server';
import {
  deleteEventFromCalDav,
  hasDomainWriteScopes,
  hasSecretaryFeatureScopes,
  pushEventToCalDav,
} from '@eluvixos/router-core';
import { calendarService, requirePersonaCaller, parseJsonBody, personaErrorResponse } from '@/lib/persona-routes';
import { getRouter } from '@/lib/router';
export const dynamic = 'force-dynamic';
async function caller(req: Request) {
  return requirePersonaCaller(req, 'calendar', (s) => hasSecretaryFeatureScopes(s, 'calendar'), 'calendar');
}
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const __brainProxy = await maybeProxyToEluvixBrain(req);
  if (__brainProxy) return __brainProxy;
  const c = await caller(req); if (!c.ok) return c.response;
  try { return NextResponse.json(calendarService().getEvent(c.identity.userId, (await ctx.params).id)); }
  catch (err) { return personaErrorResponse(err); }
}
export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const __brainProxy = await maybeProxyToEluvixBrain(req);
  if (__brainProxy) return __brainProxy;
  const c = await caller(req); if (!c.ok) return c.response;
  const parsed = await parseJsonBody(req); if (!parsed.ok) return parsed.response;
  try {
    const svc = calendarService();
    let item = svc.updateEvent(c.identity.userId, (await ctx.params).id, parsed.body);
    const caldav = (getRouter().getConfig() as any)?.calendar?.caldav;
    let caldavSync: { pushed: boolean; error?: string } | undefined;
    if (caldav?.enabled && caldav?.writeEnabled && caldav?.autoPush && hasDomainWriteScopes(c.identity.scopes)) {
      try {
        const pushRes = await pushEventToCalDav(item, caldav);
        item = svc.updateEvent(c.identity.userId, item.id, {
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
    return NextResponse.json(caldavSync ? { ...item, caldavSync } : item);
  }
  catch (err) { return personaErrorResponse(err); }
}
export const PUT = PATCH;
export async function DELETE(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const __brainProxy = await maybeProxyToEluvixBrain(req);
  if (__brainProxy) return __brainProxy;
  const c = await caller(req); if (!c.ok) return c.response;
  try {
    const svc = calendarService();
    const id = (await ctx.params).id;
    const existing = svc.getEvent(c.identity.userId, id);
    svc.deleteEvent(c.identity.userId, id);
    const caldav = (getRouter().getConfig() as any)?.calendar?.caldav;
    let caldavSync: { deleted: boolean; error?: string } | undefined;
    if (caldav?.enabled && caldav?.writeEnabled && caldav?.autoPush && existing.externalSource === 'caldav' && hasDomainWriteScopes(c.identity.scopes)) {
      try {
        await deleteEventFromCalDav(existing, caldav);
        caldavSync = { deleted: true };
      } catch (err) {
        caldavSync = { deleted: false, error: err instanceof Error ? err.message : 'delete failed' };
      }
    }
    return NextResponse.json(caldavSync ? { deleted: true, caldavSync } : { deleted: true });
  }
  catch (err) { return personaErrorResponse(err); }
}
