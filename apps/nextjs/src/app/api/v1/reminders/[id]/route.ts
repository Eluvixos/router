import { maybeProxyToEluvixBrain } from '@/lib/eluvix-brain-proxy';
import { NextResponse } from 'next/server';
import { hasSecretaryFeatureScopes } from '@eluvixos/router-core';
import { calendarService, requirePersonaCaller, parseJsonBody, personaErrorResponse } from '@/lib/persona-routes';
export const dynamic = 'force-dynamic';
async function caller(req: Request) {
  return requirePersonaCaller(req, 'reminders', (s) => hasSecretaryFeatureScopes(s, 'reminders'), 'reminders');
}
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const __brainProxy = await maybeProxyToEluvixBrain(req);
  if (__brainProxy) return __brainProxy;
  const c = await caller(req); if (!c.ok) return c.response;
  try { return NextResponse.json(calendarService().getReminder(c.identity.userId, (await ctx.params).id)); }
  catch (err) { return personaErrorResponse(err); }
}
export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const __brainProxy = await maybeProxyToEluvixBrain(req);
  if (__brainProxy) return __brainProxy;
  const c = await caller(req); if (!c.ok) return c.response;
  const parsed = await parseJsonBody(req); if (!parsed.ok) return parsed.response;
  const id = (await ctx.params).id;
  const body = parsed.body ?? {};
  try {
    const svc = calendarService();
    if (body.action === 'complete') {
      return NextResponse.json(svc.completeReminder(c.identity.userId, id));
    }
    if (body.action === 'snooze') {
      return NextResponse.json(
        svc.snoozeReminder(c.identity.userId, id, {
          until: typeof (body.until ?? body.snoozedUntil) === 'string' ? (body.until ?? body.snoozedUntil) : undefined,
          minutes: typeof body.minutes === 'number' ? body.minutes : undefined,
        })
      );
    }
    return NextResponse.json(svc.updateReminder(c.identity.userId, id, body));
  } catch (err) { return personaErrorResponse(err); }
}
export const PUT = PATCH;
export async function DELETE(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const __brainProxy = await maybeProxyToEluvixBrain(req);
  if (__brainProxy) return __brainProxy;
  const c = await caller(req); if (!c.ok) return c.response;
  try { calendarService().deleteReminder(c.identity.userId, (await ctx.params).id); return NextResponse.json({ deleted: true }); }
  catch (err) { return personaErrorResponse(err); }
}
