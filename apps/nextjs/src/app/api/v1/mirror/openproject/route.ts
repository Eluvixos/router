import { NextResponse } from 'next/server';
import { mirrorPaperclipGoalsToOpenProject } from '@eluvixos/router-core';
import { getRouter } from '@/lib/router';
import { resolveCallerIdentity } from '@/lib/caller-identity';

export const dynamic = 'force-dynamic';

/**
 * Paperclip goals -> OpenProject mirror (personas Phase 4).
 *
 * POST /api/v1/mirror/openproject — admin or `report`-scope key,
 * readonly blocked. Body (optional): { dryRun?: boolean }.
 * dryRun defaults to TRUE; only an explicit `dryRun: false` creates
 * work packages, and only when connectors.openproject.mirrorEnabled
 * is true in config (the core function refuses otherwise). Goals are
 * read from the configured Paperclip connector — never from the body,
 * so a report key cannot inject arbitrary work packages.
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
  // Session/admin callers carry scopes ['*']; require actual admin role
  // there. API keys pass on the report scope checked above.
  const allowed =
    identity.via === 'api-key'
      ? Boolean(identity.scopes?.includes('report') || identity.scopes?.includes('*'))
      : identity.role === 'admin';
  if (!allowed || identity.role === 'readonly') {
    return NextResponse.json(
      {
        error: {
          message: 'Forbidden: the OpenProject mirror requires an admin or report-scope key.',
          type: 'insufficient_role',
          code: 'forbidden_mirror',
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

  const config = getRouter().getConfig() as any;
  const result = await mirrorPaperclipGoalsToOpenProject({
    config: config?.connectors?.openproject ?? {},
    paperclip: config?.connectors?.paperclip,
    // Only literal false disables dry-run; anything else stays safe.
    dryRun: body?.dryRun !== false,
  });
  return NextResponse.json(result, { status: result.refused ? 409 : 200 });
}
