import { NextResponse } from 'next/server';
import {
  composeBriefing, calendarBriefingSection,
  createDelegationService, createDbDelegationStore, delegatedWorkReportSection,
} from '@eluvix/router-core';
import { calendarService } from '@/lib/persona-routes';
import { getRouter } from '@/lib/router';
import { resolveCallerIdentity } from '@/lib/caller-identity';

export const dynamic = 'force-dynamic';

/**
 * Secretary briefing (personas Phase 4).
 *
 * GET /api/v1/briefing — `report`-scope key (admin/session pass),
 * readonly blocked, same auth shape as POST /api/v1/report. Returns
 * the composed briefing (progress report + delegated-work/calendar
 * sections: calendar + delegated work wired) plus nextScheduledAt from
 * config.briefings.times. There is no internal scheduler: an external
 * scheduler (cron/systemd timer/WatchTalk) polls or triggers this.
 *
 * Note: composing runs router.progressReport(), which advances the
 * user's last-report timestamp like POST /api/v1/report does.
 * `?since=<iso>` overrides the delta window; `?since=` (empty) forces
 * first-report phrasing.
 */
export async function GET(req: Request) {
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
          message: 'Forbidden: read-only users cannot run briefings.',
          type: 'insufficient_role',
          code: 'forbidden_readonly_user',
        },
      },
      { status: 403 }
    );
  }

  const router = getRouter();
  const config = router.getConfig() as any;
  const sinceParam = new URL(req.url).searchParams.get('since');
  const briefing = await composeBriefing({
    config: config?.briefings,
    progressReport: () =>
      router.progressReport({
        userId: identity.userId,
        scopes: identity.scopes,
        ...(sinceParam !== null ? { since: sinceParam || null } : {}),
      }),
    calendar: async () => calendarBriefingSection(calendarService(), identity.userId),
    delegatedWork: async () => {
      const { getDb } = await import('@eluvix/router-core');
      const service = createDelegationService({
        config: config?.delegation, store: createDbDelegationStore(getDb()),
      });
      const delegations = await service.listDelegations(identity.userId, 20);
      const section = delegatedWorkReportSection(delegations);
      return {
        id: 'delegated-work' as const,
        status: section.status === 'ok' ? 'ok' as const : 'unavailable' as const,
        headline: section.headline, items: section.blockers, needsUser: section.nextActions,
      };
    },
  });
  return NextResponse.json(briefing, {
    headers: { 'x-eluvix-persona': briefing.persona },
  });
}
