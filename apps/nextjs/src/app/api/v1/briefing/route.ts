import { NextResponse } from 'next/server';
import {
  composeBriefing,
  mintScopeManifest,
  calendarBriefingSection,
  approvalsBriefingSection,
  delegatedWorkReportSection,
  isDedicatedAudioUpstreamType,
  resolvePersonaTtsVoice,
  type AudioResponseFormat,
} from '@eluvix/router-core';
import { approvalService, calendarService, delegationService } from '@/lib/persona-routes';
import { getRouter } from '@/lib/router';
import { resolveCallerIdentity } from '@/lib/caller-identity';

export const dynamic = 'force-dynamic';

function hasTtsUpstream(upstreams: any[]): boolean {
  return upstreams.some(
    (u) =>
      isDedicatedAudioUpstreamType(u.type) ||
      (Array.isArray(u.capabilities) && u.capabilities.includes('tts')) ||
      u.type === 'eluvix'
  );
}

/**
 * Secretary briefing (Secretary Mode 2.0).
 *
 * GET /api/v1/briefing — `report`-scope key (admin/session pass), readonly blocked.
 * Query params:
 * - `?peek=1` / `?peek=true`: non-destructive preview (does not advance last-report timestamp)
 * - `?since=<iso>`: overrides delta window; `?since=` forces first-report phrasing
 * - `?tz=<IANA>`: overrides timezone for calendar day boundaries & spoken times
 * - `?format=audio`: synthesizes `briefing.spokenSummary` via TTS (requires `audio` scope;
 *   returns 503 if no TTS upstream is configured)
 * - `?audio_format=mp3|wav|opus|flac|pcm` & `?voice=<id>`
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

  const url = new URL(req.url);
  const wantAudio = url.searchParams.get('format')?.trim().toLowerCase() === 'audio';
  if (wantAudio) {
    const scopes = (identity.scopes ?? []).map((s) => s.trim().toLowerCase());
    if (!scopes.includes('*') && !scopes.includes('audio')) {
      return NextResponse.json(
        {
          error: {
            message: 'Spoken audio briefing requires the "audio" scope in addition to "report".',
            type: 'invalid_request_error',
            code: 'insufficient-scope',
          },
        },
        { status: 403 }
      );
    }
  }

  const router = getRouter();
  const config = router.getConfig() as any;
  const sinceParam = url.searchParams.get('since');
  const peekParam = url.searchParams.get('peek')?.trim().toLowerCase();
  const isPeek = peekParam === '1' || peekParam === 'true';
  const timeZone =
    url.searchParams.get('tz')?.trim() ||
    config?.briefings?.timezone ||
    config?.calendar?.timezone;

  // Briefing scope manifest (Phase 1a): sections/connectors outside
  // the manifest are never fetched; health packets stay local.
  const { manifest } = mintScopeManifest({
    identity: { userId: identity.userId, scopes: identity.scopes, via: identity.via },
    scope: 'briefing',
    signingKey: config?.secretary?.manifestSigningKey,
  });
  const briefing = await composeBriefing({
    config: config?.briefings,
    manifest,
    userId: identity.userId,
    captureEpisodic: !isPeek,
    debriefSurfaceThreshold: config?.secretary?.memory?.debriefSurfaceThreshold,
    assemblerAudit: (event) => router.auditAssemblerEvent(event),
    progressReport: () =>
      router.progressReport({
        userId: identity.userId,
        scopes: identity.scopes,
        manifest,
        commitSince: !isPeek,
        timeZone,
        ...(sinceParam !== null ? { since: sinceParam || null } : {}),
      }),
    calendar: async () =>
      calendarBriefingSection(calendarService(), identity.userId, new Date(), { timeZone }),
    delegatedWork: async () => {
      const delegations = await delegationService().listDelegations(identity.userId, 20);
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
      approvalsBriefingSection(approvalService().listApprovals(identity.userId, 'pending', 20)),
  });

  if (wantAudio) {
    if (!hasTtsUpstream(router.getUpstreams())) {
      return NextResponse.json(
        {
          error: {
            message: 'No TTS audio upstream is configured for spoken briefings.',
            type: 'service_unavailable',
            code: 'tts_unconfigured',
          },
        },
        { status: 503, headers: { 'x-eluvix-persona': briefing.persona } }
      );
    }
    const voice =
      url.searchParams.get('voice')?.trim() ||
      resolvePersonaTtsVoice('persona-secretary', config?.audio);
    const audioFormat = (url.searchParams.get('audio_format')?.trim() ||
      'mp3') as AudioResponseFormat;
    const audioRes = await router.routeAudioSpeech(
      {
        input: briefing.spokenSummary,
        voice,
        response_format: audioFormat,
      },
      {
        scope: {
          userId: identity.userId,
          scopes: identity.scopes,
          personaId: 'secretary',
        },
        hops: 1,
      }
    );
    const headers = new Headers(audioRes.headers);
    headers.set('x-eluvix-persona', briefing.persona);
    headers.set('x-eluvix-persona-voice', voice);
    return new Response(audioRes.body, {
      status: audioRes.status,
      headers,
    });
  }

  return NextResponse.json(briefing, {
    headers: {
      'x-eluvix-persona': briefing.persona,
      'x-eluvix-manifest': manifest.id,
      'x-eluvix-scope': manifest.scope,
    },
  });
}
