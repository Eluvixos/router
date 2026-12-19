import { describe, it, expect, afterEach } from 'vitest';
import { getPersona } from '../personas.js';
import {
  assertToolAllowed,
  buildDesignerPreferenceMemory,
  composeBriefing,
  deliverBriefingWebhook,
  designerToolManifest,
  filterToolChoiceForPersona,
  filterToolsForPersona,
  isToolAllowed,
  nextBriefingTime,
  recordDesignerPreference,
  signBriefingWebhook,
  ToolNotAllowedError,
} from '../briefings.js';
import {
  createOpenProjectConnector,
  mirrorPaperclipGoalsToOpenProject,
  parseOpenProjectWorkPackages,
  summarizeOpenProjectWorkPackages,
} from '../openproject.js';
import type { ConnectorFetch } from '../connectors.js';
import { computeWebhookHmacSignature } from '../webhooks.js';

const designer = getPersona('designer')!;
const secretary = getPersona('secretary')!;
const NOW = new Date('2026-12-17T15:00:00.000Z');

afterEach(() => {
  delete process.env.OPENPROJECT_TEST_KEY;
});

describe('tool allowlist enforcement', () => {
  const tools = [
    { type: 'function', function: { name: 'image_generate' } },
    { type: 'function', function: { name: 'mockup_create' } },
    { type: 'function', function: { name: 'github_create_issue' } },
    { name: 'report' },
    { type: 'function', function: {} },
    'image',
  ];

  it('legacy/no-persona passes tools through unchanged', () => {
    expect(filterToolsForPersona(null, tools)).toBe(tools);
    expect(filterToolsForPersona(undefined, tools)).toBe(tools);
    expect(isToolAllowed(null, 'anything')).toBe(true);
    expect(() => assertToolAllowed(undefined, 'anything')).not.toThrow();
  });

  it('persona keeps only allowlisted families', () => {
    const kept = filterToolsForPersona(designer, tools) as unknown[];
    expect(kept).toHaveLength(3); // image_generate, mockup_create, image
    const secretaryKept = filterToolsForPersona(secretary, tools) as unknown[];
    expect(secretaryKept).toHaveLength(1); // report only
  });

  it('unknown and unparseable tools are denied for a persona', () => {
    expect(isToolAllowed(designer, 'shell_exec')).toBe(false);
    expect(isToolAllowed(designer, '')).toBe(false);
    expect(isToolAllowed(designer, null)).toBe(false);
    // Prefix lookalikes do not count as the family.
    expect(isToolAllowed(designer, 'imagery_generate')).toBe(false);
    expect(() => assertToolAllowed(designer, 'github_create_issue')).toThrow(ToolNotAllowedError);
    expect(() => assertToolAllowed(designer, 'image.generate')).not.toThrow();
  });

  it('forced tool_choice for a denied tool degrades to auto/none', () => {
    const surviving = filterToolsForPersona(designer, tools) as unknown[];
    expect(
      filterToolChoiceForPersona(designer, { type: 'function', function: { name: 'github_x' } }, surviving)
    ).toBe('auto');
    expect(
      filterToolChoiceForPersona(designer, { type: 'function', function: { name: 'image_generate' } }, surviving)
    ).toEqual({ type: 'function', function: { name: 'image_generate' } });
    expect(filterToolChoiceForPersona(designer, 'required', [])).toBe('none');
    expect(filterToolChoiceForPersona(null, 'required', [])).toBe('required');
  });

  it('designer manifest is honest: image and mockup real', () => {
    const manifest = designerToolManifest(designer);
    const image = manifest.find((e) => e.family === 'image');
    const mockup = manifest.find((e) => e.family === 'mockup');
    expect(image?.available).toBe(true);
    expect(image?.capability).toContain('/api/v1/images/generations');
    expect(mockup?.available).toBe(true);
    expect(mockup?.capability).toContain('/api/v1/mockups');
  });
});

describe('designer preference memory', () => {
  it('builds a persona:designer partition record', () => {
    const memory = buildDesignerPreferenceMemory({
      userId: 'sheryl',
      kind: 'rejection',
      subject: 'logo direction',
      detail: 'No gradients.',
    });
    expect(memory.partition).toBe('sheryl::persona:designer');
    expect(memory.scope).toBe('persona:designer');
    expect(memory.requestScope.userId).toBe('sheryl::persona:designer');
    expect(memory.text).toContain('No gradients');
  });

  it('records via injected remember, and reports unwired honestly', async () => {
    const calls: unknown[] = [];
    const stored = await recordDesignerPreference(
      { userId: 'sheryl', kind: 'preference', subject: 'palette', detail: 'Warm neutrals.' },
      { remember: async (turn, scope) => { calls.push([turn, scope]); } }
    );
    expect(stored.stored).toBe(true);
    expect(calls).toHaveLength(1);
    const unwired = await recordDesignerPreference({
      userId: 'sheryl', kind: 'preference', subject: 'palette', detail: 'Warm neutrals.',
    });
    expect(unwired.stored).toBe(false);
    expect(() =>
      buildDesignerPreferenceMemory({ userId: 'sheryl', kind: 'preference', subject: '', detail: 'x' })
    ).toThrow();
  });
});

describe('nextBriefingTime', () => {
  it('finds the next time today, else tomorrow (UTC)', () => {
    expect(nextBriefingTime(['09:00', '17:30'], NOW)?.toISOString()).toBe(
      '2026-12-17T17:30:00.000Z'
    );
    expect(nextBriefingTime(['09:00'], NOW)?.toISOString()).toBe(
      '2026-12-18T09:00:00.000Z'
    );
    // Exactly now is not "next".
    expect(nextBriefingTime(['15:00'], NOW)?.toISOString()).toBe(
      '2026-12-18T15:00:00.000Z'
    );
  });

  it('honours an IANA timezone and ignores invalid entries', () => {
    // 2026-12-17T12:00Z is 06:00 CST; next 09:00 Chicago is 15:00Z.
    expect(
      nextBriefingTime(['09:00'], new Date('2026-12-17T12:00:00.000Z'), 'America/Chicago')?.toISOString()
    ).toBe('2026-12-17T15:00:00.000Z');
    expect(nextBriefingTime(['bogus', '25:00'], NOW)).toBeNull();
    expect(nextBriefingTime([], NOW)).toBeNull();
    expect(nextBriefingTime(undefined, NOW)).toBeNull();
  });
});

// --- OpenProject fixtures ---------------------------------------------------

const OP_PAYLOAD = {
  _embedded: {
    elements: [
      { id: 1, subject: 'Overdue thing', dueDate: '2026-12-10', _links: { status: { title: 'In progress' } } },
      { id: 2, subject: 'Due soon', dueDate: '2026-12-20', _links: { status: { title: 'New' } } },
      { id: 3, subject: 'Blocked thing', dueDate: '2027-01-15', _links: { status: { title: 'On hold' } } },
      { id: 4, subject: 'Finished', dueDate: '2026-12-01', _links: { status: { title: 'Closed' } } },
      { id: 5, subject: 'Far future', dueDate: '2027-03-01', _links: { status: { title: 'New' } } },
    ],
  },
};

interface RecordedCall { url: string; init?: RequestInit & { allowLoopbackAndLan?: boolean } }

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function recordingFetch(
  handler: (url: string, init?: RecordedCall['init']) => Response | Promise<Response>
): { fetchImpl: ConnectorFetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl: ConnectorFetch = async (input, init) => {
    calls.push({ url: input, init });
    return handler(input, init);
  };
  return { fetchImpl, calls };
}

describe('OpenProject connector', () => {
  it('parses HAL work packages and counts overdue/due-soon/blocked', () => {
    const packages = parseOpenProjectWorkPackages(OP_PAYLOAD)!;
    expect(packages).toHaveLength(5);
    const counts = summarizeOpenProjectWorkPackages(packages, NOW);
    expect(counts).toMatchObject({ total: 5, open: 4, overdue: 1, dueSoon: 1, blocked: 1 });
    expect(parseOpenProjectWorkPackages({ nope: true })).toBeNull();
  });

  it('summarizes with basic apikey auth and never leaks the key', async () => {
    process.env.OPENPROJECT_TEST_KEY = 'op-test-key';
    const { fetchImpl, calls } = recordingFetch(() => jsonResponse(OP_PAYLOAD));
    const connector = createOpenProjectConnector(
      { baseUrl: 'https://openproject.example.com', apiKey: 'env:OPENPROJECT_TEST_KEY' },
      fetchImpl
    );
    expect(connector.id).toBe('openproject');
    expect(connector.domain).toBe('projects');
    const summary = await connector.summary({ userId: 'sheryl', now: NOW });
    expect(summary.status).toBe('ok');
    expect(summary.headline).toContain('4 open work packages');
    expect(summary.headline).toContain('1 overdue');
    expect(summary.headline).toContain('1 blocked');
    expect(summary.nextActions.join(' ')).toContain('overdue');
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(
      `Basic ${Buffer.from('apikey:op-test-key', 'utf8').toString('base64')}`
    );
    expect(calls[0]?.url).toContain('/api/v3/work_packages');
    expect(JSON.stringify(summary)).not.toContain('op-test-key');
  });

  it('answers unavailable when unconfigured or unreachable', async () => {
    const { fetchImpl } = recordingFetch(() => { throw new Error('ECONNREFUSED'); });
    const unconfigured = createOpenProjectConnector({}, fetchImpl);
    expect((await unconfigured.summary({ userId: 'sheryl', now: NOW })).status).toBe('unavailable');
    const unreachable = createOpenProjectConnector(
      { baseUrl: 'https://openproject.example.com', apiKey: 'literal-key' },
      fetchImpl
    );
    const summary = await unreachable.summary({ userId: 'sheryl', now: NOW });
    expect(summary.status).toBe('unavailable');
    expect(JSON.stringify(summary)).not.toContain('literal-key');
  });
});

describe('OpenProject mirror', () => {
  const goals = [
    { id: 'g1', title: 'Launch Fitdjinn', companyId: 'c1', companyName: 'Fitdjinn' },
    { id: 'g2', title: 'Already mirrored', companyId: 'c1', companyName: 'Fitdjinn' },
  ];
  const existingPayload = {
    _embedded: {
      elements: [
        { id: 9, subject: '[paperclip:c1:g2] Already mirrored', _links: { status: { title: 'New' } } },
      ],
    },
  };
  const baseConfig = {
    baseUrl: 'https://openproject.example.com',
    apiKey: 'literal-key',
    mirrorProjectId: 3,
    mirrorTypeId: 1,
  };

  it('refuses when mirrorEnabled is not set', async () => {
    const { fetchImpl, calls } = recordingFetch(() => jsonResponse(existingPayload));
    const result = await mirrorPaperclipGoalsToOpenProject({
      config: { ...baseConfig },
      goals,
      fetchImpl,
    });
    expect(result.refused).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('dry-run (the default) plans and makes zero POSTs', async () => {
    const { fetchImpl, calls } = recordingFetch(() => jsonResponse(existingPayload));
    const result = await mirrorPaperclipGoalsToOpenProject({
      config: { ...baseConfig, mirrorEnabled: true },
      goals,
      fetchImpl,
    });
    expect(result.ok).toBe(true);
    expect(result.dryRun).toBe(true);
    expect(result.planned).toEqual([
      expect.objectContaining({ externalId: 'paperclip:c1:g1', action: 'create' }),
      expect.objectContaining({ externalId: 'paperclip:c1:g2', action: 'skip-existing' }),
    ]);
    expect(calls.every((c) => (c.init?.method ?? 'GET') === 'GET')).toBe(true);
  });

  it('creates only missing packages when dryRun is explicitly false', async () => {
    const { fetchImpl, calls } = recordingFetch((_url, init) =>
      init?.method === 'POST' ? jsonResponse({ id: 42 }, 201) : jsonResponse(existingPayload)
    );
    const result = await mirrorPaperclipGoalsToOpenProject({
      config: { ...baseConfig, mirrorEnabled: true },
      goals,
      dryRun: false,
      fetchImpl,
    });
    expect(result.ok).toBe(true);
    expect(result.created).toEqual([{ externalId: 'paperclip:c1:g1', workPackageId: '42' }]);
    expect(result.skipped).toEqual(['paperclip:c1:g2']);
    const posts = calls.filter((c) => c.init?.method === 'POST');
    expect(posts).toHaveLength(1);
    const body = JSON.parse(String(posts[0]?.init?.body));
    expect(body.subject).toBe('[paperclip:c1:g1] Launch Fitdjinn');
    expect(body._links.project.href).toBe('/api/v3/projects/3');
    expect(body._links.type.href).toBe('/api/v3/types/1');
    expect(body.description.format).toBe('markdown');
    expect(body.dueDate).toBeUndefined();
  });
});

describe('briefing composition + webhook', () => {
  it('composes report + honest stub sections and next time', async () => {
    const briefing = await composeBriefing({
      config: { enabled: true, times: ['09:00'], timezone: 'UTC' },
      now: NOW,
      progressReport: {
        generatedAt: NOW.toISOString(),
        since: null,
        firstReport: true,
        sections: [],
        spokenSummary: "Here's your first progress report.",
        needsUser: ['Review 1 pull request.'],
      },
    });
    expect(briefing.persona).toBe('secretary');
    expect(briefing.nextScheduledAt).toBe('2026-12-18T09:00:00.000Z');
    expect(briefing.sections.map((s) => s.id)).toEqual(['progress', 'delegated-work', 'calendar']);
    expect(briefing.sections[0]?.status).toBe('ok');
    expect(briefing.sections[1]?.status).toBe('unavailable');
    expect(briefing.sections[2]?.headline).toContain('unavailable');
    expect(briefing.needsUser).toEqual(['Review 1 pull request.']);
  });

  it('disabled config yields no next time; provider failure degrades', async () => {
    const briefing = await composeBriefing({
      config: { enabled: false, times: ['09:00'] },
      now: NOW,
      progressReport: async () => { throw new Error('boom'); },
    });
    expect(briefing.enabled).toBe(false);
    expect(briefing.nextScheduledAt).toBeNull();
    expect(briefing.sections[0]?.status).toBe('unavailable');
  });

  it('webhook signature matches the existing alert-webhook scheme', () => {
    const rawBody = '{"event":"briefing.ready"}';
    const signature = signBriefingWebhook(rawBody, 's3cret', {
      timestamp: '2026-12-17T15:00:00.000Z',
      deliveryId: 'brief_1',
    });
    expect(signature).toBe(
      computeWebhookHmacSignature(rawBody, 's3cret', {
        timestamp: '2026-12-17T15:00:00.000Z',
        event: 'briefing.ready',
        deliveryId: 'brief_1',
      })
    );
    expect(signature).toMatch(/^sha256=[0-9a-f]{64}$/);
  });

  it('delivers signed, and refuses unsigned non-loopback delivery', async () => {
    const briefing = await composeBriefing({ config: { enabled: true }, now: NOW });
    const { fetchImpl, calls } = recordingFetch(() => jsonResponse({ ok: true }));
    const delivered = await deliverBriefingWebhook(
      briefing,
      { webhookUrl: 'https://hooks.example.com/briefing', webhookSecret: 'literal-secret' },
      fetchImpl,
      { deliveryId: 'brief_test' }
    );
    expect(delivered).toMatchObject({ delivered: true, signed: true });
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers['X-Eluvix-Event']).toBe('briefing.ready');
    expect(headers['X-Eluvix-Signature']).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(JSON.stringify(calls[0]?.init?.body)).not.toContain('literal-secret');

    const refused = await deliverBriefingWebhook(
      briefing,
      { webhookUrl: 'https://hooks.example.com/briefing' },
      fetchImpl
    );
    expect(refused.delivered).toBe(false);
    expect(refused.reason).toContain('webhookSecret is required');
  });
});
