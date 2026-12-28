import { maybeProxyToEluvixBrain } from '@/lib/eluvix-brain-proxy';
import { NextResponse } from 'next/server';
import {
  composeBriefing,
  calendarBriefingSection,
  approvalsBriefingSection,
  delegatedWorkReportSection,
  isDedicatedAudioUpstreamType,
  mintScopeManifest,
  resolvePersonaTtsVoice,
  type AudioResponseFormat,
} from '@eluvixos/router-core';
import {
  approvalService,
  calendarService,
  delegationService,
  parseJsonBody,
} from '@/lib/persona-routes';
import { getRouter } from '@/lib/router';
import { resolveCallerIdentity } from '@/lib/caller-identity';

export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/briefing/speak — Synthesize either custom secretary text or
 * a freshly composed briefing's `spokenSummary` via TTS.
 * Requires `report` AND `audio` scopes (admin/session pass).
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
  const scopes = (identity.scopes ?? []).map((s) => s.trim().toLowerCase());
  if (!scopes.includes('*') && !scopes.includes('audio')) {
    return NextResponse.json(
      {
        error: {
          message: 'Spoken briefing synthesis requires the "audio" scope.',
          code: 'insufficient-scope',
        },
      },
      { status: 403 }
    );
  }

  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body ?? {};

  const router = getRouter();
  const config = router.getConfig() as any;
  const upstreams = router.getUpstreams();
  const hasTts = upstreams.some(
    (u: any) =>
      isDedicatedAudioUpstreamType(u.type) ||
      (Array.isArray(u.capabilities) && u.capabilities.includes('tts')) ||
      u.type === 'eluvix'
  );
  if (!hasTts) {
    return NextResponse.json(
      {
        error: {
          message: 'No TTS audio upstream is configured for spoken briefings.',
          code: 'tts_unconfigured',
        },
      },
      { status: 503, headers: { 'x-eluvix-persona': 'secretary' } }
    );
  }

  let text = typeof body.text === 'string' && body.text.trim() ? body.text.trim() : '';
  if (!text) {
    const timeZone =
      (typeof body.timezone === 'string' && body.timezone.trim()) ||
      config?.briefings?.timezone ||
      config?.calendar?.timezone;
    const isPeek = body.peek !== false;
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
      progressReport: () =>
        router.progressReport({
          userId: identity.userId,
          scopes: identity.scopes,
          commitSince: !isPeek,
          timeZone,
        }),
      calendar: async () =>
        calendarBriefingSection(calendarService(), identity.userId, new Date(), { timeZone }),
      delegatedWork: async () => {
        const section = delegatedWorkReportSection(
          await delegationService().listDelegations(identity.userId, 20)
        );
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
    text = briefing.spokenSummary;
  }

  const voice =
    (typeof body.voice === 'string' && body.voice.trim()) ||
    resolvePersonaTtsVoice('persona-secretary', config?.audio);
  const responseFormat = (
    typeof body.response_format === 'string' && body.response_format.trim()
      ? body.response_format.trim()
      : 'mp3'
  ) as AudioResponseFormat;

  const audioRes = await router.routeAudioSpeech(
    { input: text, voice, response_format: responseFormat },
    {
      scope: { userId: identity.userId, scopes: identity.scopes, personaId: 'secretary' },
      hops: 1,
    }
  );
  const headers = new Headers(audioRes.headers);
  headers.set('x-eluvix-persona', 'secretary');
  headers.set('x-eluvix-persona-voice', voice);
  return new Response(audioRes.body, {
    status: audioRes.status,
    headers,
  });
}
