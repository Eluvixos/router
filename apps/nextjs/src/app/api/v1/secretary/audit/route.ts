import { maybeProxyToEluvixBrain } from '@/lib/eluvix-brain-proxy';
import { NextResponse } from 'next/server';
import {
  createDbManifestStore,
  listSecretaryAuditForOwner,
} from '@eluvixos/router-core';
import {
  consoleErrorResponse,
  requireSecretaryConsoleCaller,
} from '@/lib/secretary-console-routes';

export const dynamic = 'force-dynamic';

/**
 * Secretary audit read (Phase 1c console).
 *
 * GET /api/v1/secretary/audit?limit=50&manifestId=<id>&action=<action>
 *
 * Owner-scoped secretary audit events, newest first: manifest
 * minted/closed/denied, assembler included/excluded decisions
 * (packet ids + exclusion reasons, never excluded text), memory,
 * debrief, autonomy, and briefing-delivery events. Strict multi-user:
 * another owner's events are absent; a `manifestId` the caller does
 * not own reads as 404. Identity is credential-derived (in-handler
 * `elx_` verification per AGENTS.md 4.3); optional
 * `x-eluvix-manifest` header must be owner-valid.
 */
export async function GET(req: Request) {
  const __brainProxy = await maybeProxyToEluvixBrain(req);
  if (__brainProxy) return __brainProxy;
  const auth = await requireSecretaryConsoleCaller(req);
  if (!auth.ok) return auth.response;
  const { caller, manifest, effectiveScope } = auth;
  try {
    const url = new URL(req.url);
    const manifestId = url.searchParams.get('manifestId')?.trim() || undefined;
    const action = url.searchParams.get('action')?.trim() || undefined;
    const limitRaw = Number(url.searchParams.get('limit'));
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : undefined;
    if (manifestId && !createDbManifestStore().get(manifestId, caller.userId)) {
      return NextResponse.json(
        {
          error: {
            message: `Manifest not found for this owner: ${manifestId}`,
            code: 'not_found',
          },
        },
        { status: 404 }
      );
    }
    const events = listSecretaryAuditForOwner({
      ownerId: caller.userId,
      limit,
      // A presented manifest narrows the query whether or not the
      // caller also supplied manifestId.
      manifestId: manifestId ?? manifest?.id,
      action,
      // Non-tap credentials are confined to their effective scope
      // (personal by default); tap without a manifest is owner-wide.
      scope:
        caller.channel !== 'tap' ? effectiveScope : undefined,
    });
    return NextResponse.json(
      { ownerId: caller.userId, count: events.length, events },
      {
        headers: auth.manifest
          ? {
              'x-eluvix-manifest': auth.manifest.id,
              'x-eluvix-scope': auth.manifest.scope,
            }
          : undefined,
      }
    );
  } catch (err) {
    return consoleErrorResponse(err);
  }
}
