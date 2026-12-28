import { maybeProxyToEluvixBrain } from '@/lib/eluvix-brain-proxy';
import { NextResponse } from 'next/server';
import {
  approvalsBriefingSection,
  calendarBriefingSection,
  canUsePersona,
  composeBriefing,
  delegatedWorkReportSection,
  getDb,
  getSecretaryMemoryCore,
  runSecretaryMaintenanceTick,
} from '@eluvixos/router-core';
import { resolveCallerIdentity } from '@/lib/caller-identity';
import { approvalService, calendarService, delegationService, parseJsonBody } from '@/lib/persona-routes';
import { getRouter } from '@/lib/router';

export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/secretary/tick — Execute a single idempotent Secretary Mode
 * Phase 1c maintenance tick:
 *   1. Scheduled briefing webhook delivery (`briefing.ready`)
 *   2. Scheduled / idle debrief backlog surfacing (`debrief.due`)
 *   3. Daily per-scope episodic memory retention cleanup
 *
 * Requires `report` + `persona:secretary` (admin/session pass); readonly blocked.
 */
export async function POST(req: Request) {
  const __brainProxy = await maybeProxyToEluvixBrain(req);
  if (__brainProxy) return __brainProxy;
  const identity = await resolveCallerIdentity(req, { requiredScope: 'report' });
  if (!identity.ok) {
    const status = identity.reason === 'insufficient-scope' ? 403 : 401;
    return NextResponse.json(
      { error: { message: `Authentication failed (${identity.reason}).`, code: identity.reason } },
      { status }
    );
  }
  if (identity.role === 'readonly') {
    return NextResponse.json(
      {
        error: {
          message: 'Forbidden: read-only users cannot trigger secretary maintenance ticks.',
          code: 'forbidden_readonly_user',
        },
      },
      { status: 403 }
    );
  }
  if (!canUsePersona('secretary', identity.scopes)) {
    return NextResponse.json(
      { error: { message: 'API key scopes do not allow persona: secretary', code: 'persona_forbidden' } },
      { status: 403 }
    );
  }

  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body ?? {};
  const idleMinutes =
    typeof body.idleMinutes === 'number' && Number.isFinite(body.idleMinutes)
      ? Math.max(0, body.idleMinutes)
      : undefined;

  const router = getRouter();
  const config = router.getConfig() as any;
  const memoryCore = getSecretaryMemoryCore({
    guardConfig: {
      promptGuard: config?.promptGuard,
      privacyGuard: config?.privacyGuard,
    },
  });

  const result = await runSecretaryMaintenanceTick({
    db: getDb(),
    briefingsConfig: config?.briefings,
    memoryConfig: config?.secretary?.memory,
    memoryCore,
    ownerId: identity.userId,
    idleMinutes,
    composeBriefingForUser: async (userId) =>
      composeBriefing({
        config: config?.briefings,
        userId,
        debriefSurfaceThreshold: config?.secretary?.memory?.debriefSurfaceThreshold,
        progressReport: () =>
          router.progressReport({
            userId,
            scopes: identity.scopes,
            commitSince: true,
            timeZone: config?.briefings?.timezone || config?.calendar?.timezone,
          }),
        calendar: async () =>
          calendarBriefingSection(calendarService(), userId, new Date(), {
            timeZone: config?.briefings?.timezone || config?.calendar?.timezone,
          }),
        delegatedWork: async () => {
          const section = delegatedWorkReportSection(await delegationService().listDelegations(userId, 20));
          return {
            id: 'delegated-work' as const,
            status: section.status === 'ok' ? ('ok' as const) : ('unavailable' as const),
            headline: section.headline,
            items: section.blockers,
            needsUser: section.nextActions,
          };
        },
        approvals: async () =>
          approvalsBriefingSection(approvalService().listApprovals(userId, 'pending', 20)),
      }),
  });

  return NextResponse.json(result, { headers: { 'x-eluvix-persona': 'secretary' } });
}
