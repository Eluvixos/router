import {
  approvalsBriefingSection,
  calendarBriefingSection,
  composeBriefing,
  delegatedWorkReportSection,
  getAutonomyDefaults,
  mintScopeManifest,
  type Briefing,
  type ScopeManifest,
} from '@eluvixos/router-core';
import {
  approvalService,
  calendarService,
  delegationService,
} from '@/lib/persona-routes';
import { getRouter } from '@/lib/router';

/**
 * Shared secretary briefing composition (Phase 1c): the briefing
 * route and the scheduled-briefing daemon compose through this one
 * path so a scheduled briefing is identical to a pulled one —
 * briefing scope manifest (owner autonomy defaults applied),
 * manifest-gated sections/connectors, projects provenance packets,
 * assembler audit, and the idle-moment debrief footer (backlog count
 * + schedule offer, only at/above threshold, never mid-task).
 */
export async function composeSecretaryBriefing(input: {
  userId: string;
  scopes?: string[];
  via?: string;
  peek?: boolean;
  /** Capture episodic even when peeking (scheduler: commit after delivery). */
  captureEpisodic?: boolean;
  since?: string | null;
  timeZone?: string;
  now?: Date;
}): Promise<{ briefing: Briefing; manifest: ScopeManifest }> {
  const router = getRouter();
  const config = router.getConfig() as any;
  const timeZone =
    input.timeZone || config?.briefings?.timezone || config?.calendar?.timezone;
  const isPeek = input.peek === true;

  const { manifest } = mintScopeManifest({
    identity: { userId: input.userId, scopes: input.scopes, via: input.via },
    scope: 'briefing',
    autonomyDefaults: getAutonomyDefaults(input.userId).overrides,
    signingKey: config?.secretary?.manifestSigningKey,
  });
  const briefing = await composeBriefing({
    config: config?.briefings,
    manifest,
    userId: input.userId,
    now: input.now,
    captureEpisodic: input.captureEpisodic ?? !isPeek,
    debriefSurfaceThreshold: config?.secretary?.memory?.debriefSurfaceThreshold,
    assemblerAudit: (event) => router.auditAssemblerEvent(event),
    // No extra project sources: progressReport already runs the
    // Paperclip/GitHub connectors once and their sections enter the
    // assembler as provenance packets. Fetching them again here
    // would double upstream calls for ids only.
    progressReport: () =>
      router.progressReport({
        userId: input.userId,
        scopes: input.scopes,
        manifest,
        commitSince: !isPeek,
        timeZone,
        ...(input.since !== undefined ? { since: input.since } : {}),
      }),
    calendar: async () =>
      calendarBriefingSection(calendarService(), input.userId, input.now ?? new Date(), {
        timeZone,
      }),
    delegatedWork: async () => {
      const delegations = await delegationService().listDelegations(input.userId, 20);
      const section = delegatedWorkReportSection(delegations);
      return {
        id: 'delegated-work' as const,
        status: section.status === 'ok' ? ('ok' as const) : ('unavailable' as const),
        headline: section.headline,
        items: section.blockers,
        needsUser: section.nextActions,
      };
    },
    approvals: async () =>
      approvalsBriefingSection(approvalService().listApprovals(input.userId, 'pending', 20)),
  });
  return { briefing, manifest };
}

/**
 * Scopes a scheduled briefing mints under. Deliberately NOT `*`:
 * projects-first (companies/code/projects + calendar/reminders/
 * delegation/approvals), never health/family/finance — a webhook
 * briefing must not surface private-scope context or debrief
 * questions. The owner pulls a full briefing interactively instead.
 */
export const SCHEDULED_BRIEFING_SCOPES = [
  'persona:secretary',
  'report',
  'calendar',
  'reminders',
  'delegate',
  'domain-write',
  'domain:companies',
  'domain:code',
  'domain:projects',
];
