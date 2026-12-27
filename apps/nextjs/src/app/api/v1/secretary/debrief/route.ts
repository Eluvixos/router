import { maybeProxyToEluvixBrain } from '@/lib/eluvix-brain-proxy';
import { NextResponse } from 'next/server';
import { parseJsonBody } from '@/lib/persona-routes';
import { getConfig } from '@/lib/router';
import {
  checkManifestScope,
  memoryCoreErrorResponse,
  requireSecretaryMemoryCaller,
  validScopeParam,
} from '@/lib/secretary-memory-routes';

export const dynamic = 'force-dynamic';

/**
 * Debrief backlog (Phase 1b).
 * GET /api/v1/secretary/debrief?scope=&status=&idleMinutes=
 * Lists uncertainty items; with idleMinutes, also returns the
 * idle-surfacing verdict + next one-at-a-time item (never mid-task —
 * scheduler wiring is Phase 1c).
 * POST { action:'schedule', id, scheduledFor?|deferMinutes? } defers;
 * POST { action:'enqueue', scope, kind, question, proposedGuess? }
 * proposes an uncertainty item.
 */
export async function GET(req: Request) {
  const __brainProxy = await maybeProxyToEluvixBrain(req);
  if (__brainProxy) return __brainProxy;
  const auth = await requireSecretaryMemoryCaller(req);
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  const url = new URL(req.url);
  const requestedScope = validScopeParam(url.searchParams.get('scope') ?? undefined);
  const gate = checkManifestScope(req, caller, requestedScope);
  if (!gate.ok) return gate.response;
  const scope = gate.effectiveScope;
  const status = url.searchParams.get('status') || undefined;
  const idleMinutesRaw = url.searchParams.get('idleMinutes');
  try {
    const items = caller.core.listDebrief({
      ownerId: caller.userId, scope, status: status as any, limit: 200,
    });
    const config = getConfig() as any;
    const surface =
      idleMinutesRaw !== null
        ? caller.core.shouldSurfaceDebriefs({
            ownerId: caller.userId, scope, context: 'idle',
            idleMinutes: Number(idleMinutesRaw) || 0,
            idleThresholdMinutes: config?.secretary?.memory?.debriefIdleThresholdMinutes,
            surfaceThreshold: config?.secretary?.memory?.debriefSurfaceThreshold,
          })
        : undefined;
    return NextResponse.json({
      ownerId: caller.userId,
      items,
      ...(surface
        ? { surface, next: surface.surface ? caller.core.nextDebriefItem({ ownerId: caller.userId, scope }) : null }
        : {}),
    });
  } catch (err) {
    return memoryCoreErrorResponse(err);
  }
}

export async function POST(req: Request) {
  const __brainProxy = await maybeProxyToEluvixBrain(req);
  if (__brainProxy) return __brainProxy;
  const auth = await requireSecretaryMemoryCaller(req, { write: true });
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body ?? {};
  try {
    if (body.action === 'schedule') {
      const item = caller.core.getDebriefById({ ownerId: caller.userId, id: String(body.id ?? '') });
      if (item) {
        const gate = checkManifestScope(req, caller, item.scope);
        if (!gate.ok) return gate.response;
      }
      return NextResponse.json({
        item: caller.core.scheduleDebrief({
          ownerId: caller.userId,
          id: String(body.id ?? ''),
          scheduledFor: typeof body.scheduledFor === 'string' ? body.scheduledFor : undefined,
          deferMinutes: typeof body.deferMinutes === 'number' ? body.deferMinutes : undefined,
        }),
      });
    }
    if (body.action === 'enqueue') {
      const scope = validScopeParam(body.scope) ?? 'personal';
      const gate = checkManifestScope(req, caller, scope);
      if (!gate.ok) return gate.response;
      return NextResponse.json(
        caller.core.enqueueDebrief({
          ownerId: caller.userId,
          scope,
          kind: ['ambiguity', 'contradiction', 'low-confidence', 'unexplained'].includes(body.kind)
            ? body.kind
            : 'unexplained',
          question: String(body.question ?? ''),
          proposedGuess: typeof body.proposedGuess === 'string' ? body.proposedGuess : undefined,
          semantic:
            body.semantic && typeof body.semantic === 'object'
              ? {
                  subject: String(body.semantic.subject ?? ''),
                  predicate: String(body.semantic.predicate ?? ''),
                  object: String(body.semantic.object ?? ''),
                  confidence:
                    typeof body.semantic.confidence === 'number' ? body.semantic.confidence : undefined,
                }
              : undefined,
          evidenceIds: Array.isArray(body.evidenceIds) ? body.evidenceIds : undefined,
          scheduledFor: typeof body.scheduledFor === 'string' ? body.scheduledFor : undefined,
        }),
        { status: 201 }
      );
    }
    return NextResponse.json(
      { error: { message: "action must be 'schedule' or 'enqueue'.", code: 'invalid_input' } },
      { status: 400 }
    );
  } catch (err) {
    return memoryCoreErrorResponse(err);
  }
}
