import { NextResponse } from 'next/server';
import { resolvePersona, PersonaError } from '@eluvixos/router-core';
import { getRouter } from '@/lib/router';
import { resolveCallerIdentity } from '@/lib/caller-identity';

export const dynamic = 'force-dynamic';

/**
 * Secretary progress report (personas Phase 1).
 *
 * POST /api/v1/report — authenticated with a scoped key carrying the
 * `report` scope (admin/session callers pass), persona defaults to and
 * must be `secretary`. Aggregates enabled domain connectors (Paperclip,
 * GitHub) with per-connector timeout/error isolation and returns
 * { generatedAt, since, firstReport, sections, spokenSummary, needsUser }.
 * `spokenSummary` is the voice-ready script WatchTalk speaks.
 *
 * Body (optional): { persona?: string, since?: string | null }
 * `since` omitted = last report time for this user (delta tracking);
 * explicit null = first-report phrasing.
 */
export async function POST(req: Request) {
  const identity = await resolveCallerIdentity(req, { requiredScope: 'report' });
  if (!identity.ok) {
    const status =
      identity.reason === 'insufficient-scope'
        ? 403
        : identity.reason === 'rate-limited' || identity.reason === 'budget-exceeded'
          ? 429
          : 401;
    return NextResponse.json(
      {
        error: {
          message:
            identity.reason === 'insufficient-scope'
              ? 'API key lacks required "report" scope.'
              : `Authentication failed (${identity.reason}).`,
          type: 'invalid_request_error',
          code: identity.reason,
        },
      },
      { status }
    );
  }
  if (identity.role === 'readonly') {
    return NextResponse.json(
      {
        error: {
          message: 'Forbidden: read-only users cannot run progress reports.',
          type: 'insufficient_role',
          code: 'forbidden_readonly_user',
        },
      },
      { status: 403 }
    );
  }

  let body: any = {};
  try {
    const text = await req.text();
    if (text.trim()) body = JSON.parse(text);
  } catch {
    return NextResponse.json(
      {
        error: {
          message: 'Invalid JSON in request body.',
          type: 'invalid_request_error',
          param: null,
          code: 'invalid_json',
        },
      },
      { status: 400 }
    );
  }

  const router = getRouter();
  const requestedPersona =
    req.headers.get('x-eluvix-persona') ||
    (typeof body?.persona === 'string' ? body.persona : null) ||
    'secretary';
  try {
    const resolved = resolvePersona({
      requestedId: requestedPersona,
      scopes: identity.scopes,
      custom: router.getConfig()?.personas,
    });
    if (!resolved || resolved.persona.id !== 'secretary') {
      return NextResponse.json(
        {
          error: {
            message: 'Progress reports are a secretary-persona function.',
            type: 'invalid_request_error',
            param: 'persona',
            code: 'persona_forbidden',
          },
        },
        { status: 403 }
      );
    }
  } catch (err) {
    if (err instanceof PersonaError) {
      return NextResponse.json(
        {
          error: {
            message: err.message,
            type: 'invalid_request_error',
            param: 'persona',
            code: err.code,
          },
        },
        { status: err.code === 'persona_forbidden' ? 403 : 400 }
      );
    }
    throw err;
  }

  const since =
    body && 'since' in body
      ? typeof body.since === 'string'
        ? body.since
        : null
      : undefined;
  const report = await router.progressReport({
    userId: identity.userId,
    since,
    scopes: identity.scopes,
    commitSince: body?.peek !== true,
    timeZone: typeof body?.timezone === 'string' ? body.timezone : undefined,
  });
  return NextResponse.json(report, {
    headers: { 'x-eluvix-persona': 'secretary' },
  });
}
