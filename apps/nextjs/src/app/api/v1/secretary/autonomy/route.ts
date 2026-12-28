import { maybeProxyToEluvixBrain } from '@/lib/eluvix-brain-proxy';
import { NextResponse } from 'next/server';
import {
  getAutonomyDefaults,
  setAutonomyDefaults,
} from '@eluvixos/router-core';
import { parseJsonBody } from '@/lib/persona-routes';
import {
  autonomyResponseBody,
  consoleErrorResponse,
  requireSecretaryConsoleCaller,
} from '@/lib/secretary-console-routes';

export const dynamic = 'force-dynamic';

/**
 * Per-task autonomy defaults (Phase 1c console GUI backend).
 *
 * GET /api/v1/secretary/autonomy
 *   -> { ownerId, defaultMode: 'prepare-and-tap', overrides,
 *        autonomyPerTask: {task: effectiveMode},
 *        tasks: [{task, approval, scopes, mode, source}], updatedAt }
 *   Every task defaults to `prepare-and-tap`; `source` is 'owner'
 *   only where the owner persisted an override.
 *
 * PUT /api/v1/secretary/autonomy
 *   { autonomyPerTask: {task: mode}, replace?: boolean }
 *   Merges per-task overrides (or replaces the whole map with
 *   `replace: true`); setting a task to `prepare-and-tap` clears its
 *   override. Persisted per owner and applied at manifest mint
 *   (explicit mint-time autonomy wins). Unknown tasks/modes are
 *   refused (400); read-only users cannot write. Identity is
 *   credential-derived (in-handler `elx_` verification, AGENTS 4.3).
 */
export async function GET(req: Request) {
  const __brainProxy = await maybeProxyToEluvixBrain(req);
  if (__brainProxy) return __brainProxy;
  const auth = await requireSecretaryConsoleCaller(req);
  if (!auth.ok) return auth.response;
  try {
    return NextResponse.json(
      autonomyResponseBody(getAutonomyDefaults(auth.caller.userId))
    );
  } catch (err) {
    return consoleErrorResponse(err);
  }
}

export async function PUT(req: Request) {
  const __brainProxy = await maybeProxyToEluvixBrain(req);
  if (__brainProxy) return __brainProxy;
  const auth = await requireSecretaryConsoleCaller(req, { write: true });
  if (!auth.ok) return auth.response;
  // Owner-wide autonomy defaults are a tap action: a limited key must
  // not remove approvals a broader credential's manifests rely on.
  if (auth.caller.channel !== 'tap') {
    return NextResponse.json(
      {
        error: {
          message:
            'Autonomy defaults can only be changed from the owner tap channel (session/admin).',
          code: 'tap_required',
        },
      },
      { status: 403 }
    );
  }
  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body ?? {};
  try {
    const defaults = setAutonomyDefaults({
      ownerId: auth.caller.userId,
      autonomyPerTask: body.autonomyPerTask,
      replace: body.replace === true,
    });
    return NextResponse.json(autonomyResponseBody(defaults));
  } catch (err) {
    return consoleErrorResponse(err);
  }
}
