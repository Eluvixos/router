import { NextResponse } from 'next/server';
import { hasSecretaryFeatureScopes } from '@eluvix/router-core';
import { calendarService, requirePersonaCaller, parseJsonBody, personaErrorResponse } from '@/lib/persona-routes';
export const dynamic = 'force-dynamic';
async function caller(req: Request) {
  return requirePersonaCaller(req, 'reminders', (s) => hasSecretaryFeatureScopes(s, 'reminders'), 'reminders');
}
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const c = await caller(req); if (!c.ok) return c.response;
  try { return NextResponse.json(calendarService().getReminder(c.identity.userId, (await ctx.params).id)); }
  catch (err) { return personaErrorResponse(err); }
}
export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const c = await caller(req); if (!c.ok) return c.response;
  const parsed = await parseJsonBody(req); if (!parsed.ok) return parsed.response;
  try { return NextResponse.json(calendarService().updateReminder(c.identity.userId, (await ctx.params).id, parsed.body)); }
  catch (err) { return personaErrorResponse(err); }
}
export const PUT = PATCH;
export async function DELETE(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const c = await caller(req); if (!c.ok) return c.response;
  try { calendarService().deleteReminder(c.identity.userId, (await ctx.params).id); return NextResponse.json({ deleted: true }); }
  catch (err) { return personaErrorResponse(err); }
}
