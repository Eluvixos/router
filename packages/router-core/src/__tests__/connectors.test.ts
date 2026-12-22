import { describe, it, expect, afterEach } from 'vitest';
import {
  buildConnectorsFromConfig,
  composeProgressReport,
  createGitHubConnector,
  createPaperclipConnector,
  runConnector,
  type ConnectorFetch,
  type ConnectorSummary,
  type DomainConnector,
} from '../connectors.js';

// All network access is through an injected fetchImpl; no live network and
// no reliance on the pinned fetch's mocked-global-fetch path.

interface RecordedCall {
  url: string;
  init?: RequestInit & { allowLoopbackAndLan?: boolean };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** Routes by URL substring; unmatched routes 404 like a real backend would. */
function routedFetch(
  routes: Array<[string, () => Response | Promise<Response>]>
): { fetchImpl: ConnectorFetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl: ConnectorFetch = async (input, init) => {
    calls.push({ url: input, init });
    for (const [needle, handler] of routes) {
      if (input.includes(needle)) return handler();
    }
    return jsonResponse({ error: 'not found' }, 404);
  };
  return { fetchImpl, calls };
}

const NOW = new Date('2026-12-17T15:00:00.000Z');
const SINCE = '2026-12-16T15:00:00.000Z';
const CTX = { userId: 'sheryl', since: SINCE, now: NOW };

afterEach(() => {
  delete process.env.PAPERCLIP_CONNECTOR_TEST_KEY;
});

describe('Paperclip connector', () => {
  it('summarizes companies, open/blocked issues, goals, and deltas', async () => {
    process.env.PAPERCLIP_CONNECTOR_TEST_KEY = 'test-paperclip-key';
    const { fetchImpl, calls } = routedFetch([
      [
        '/api/companies/c1/issues',
        () =>
          jsonResponse([
            { id: 'i1', title: 'Ship onboarding', status: 'in_progress', updatedAt: '2026-12-15T10:00:00.000Z' },
            { id: 'i2', title: 'Waiting on legal', status: 'blocked', updatedAt: '2026-12-15T11:00:00.000Z' },
            { id: 'i3', title: 'Old finished work', status: 'done', updatedAt: '2026-12-17T09:00:00.000Z' },
            { id: 'i4', title: 'Fresh recipe import', status: 'todo', updatedAt: '2026-12-17T08:00:00.000Z' },
          ]),
      ],
      [
        '/api/companies/c1/goals',
        () => jsonResponse([{ id: 'g1', title: 'Launch' }, { id: 'g2', title: 'Grow' }]),
      ],
      // Envelope shapes are tolerated defensively.
      [
        '/api/companies/c2/issues',
        () =>
          jsonResponse({
            issues: [
              { id: 'i5', title: 'Balance night waves', status: 'open', updatedAt: '2026-12-14T10:00:00.000Z' },
              { id: 'i6', title: 'Cancelled idea', status: 'cancelled' },
            ],
          }),
      ],
      ['/api/companies/c2/goals', () => jsonResponse({ data: [{ id: 'g3', title: 'Fair' }] })],
      [
        '/api/companies',
        () =>
          jsonResponse([
            { id: 'c1', name: 'Fitdjinn' },
            { id: 'c2', name: 'BokBot' },
          ]),
      ],
    ]);

    const connector = createPaperclipConnector(
      { apiKey: 'env:PAPERCLIP_CONNECTOR_TEST_KEY' },
      fetchImpl
    );
    const summary = await connector.summary(CTX);

    expect(connector.id).toBe('paperclip');
    expect(connector.domain).toBe('companies');
    expect(summary.status).toBe('ok');
    expect(summary.headline).toContain('2 companies');
    expect(summary.headline).toContain('4 open issues (1 blocked)');
    expect(summary.headline).toContain('3 goals');
    expect(summary.blockers).toEqual(['Blocked in Fitdjinn: Waiting on legal']);
    expect(summary.deltas[0]).toContain('1 open issue updated since the last report');
    expect(summary.deltas.join(' ')).toContain('Fresh recipe import');
    expect(summary.nextActions).toContain('Review 1 blocked Paperclip issue.');
    expect(summary.asOf).toBe(NOW.toISOString());

    // Default loopback base, SecretRef resolved into the header only, and
    // loopback egress explicitly permitted for the local Paperclip.
    expect(calls[0]?.url).toBe('http://127.0.0.1:3100/api/companies?scope=accessible');
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer test-paperclip-key');
    expect(calls[0]?.init?.allowLoopbackAndLan).toBe(true);
    expect(JSON.stringify(summary)).not.toContain('test-paperclip-key');
  });

  it('answers unavailable (never throws) when Paperclip is unreachable', async () => {
    const fetchImpl: ConnectorFetch = async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:3100');
    };
    const summary = await createPaperclipConnector({}, fetchImpl).summary(CTX);
    expect(summary.status).toBe('unavailable');
    expect(summary.headline).toContain('unreachable');
  });

  it('rejects non-loopback http and metadata bases without fetching', async () => {
    const { fetchImpl, calls } = routedFetch([]);
    const lan = await createPaperclipConnector(
      { baseUrl: 'http://192.168.1.10:3100' },
      fetchImpl
    ).summary(CTX);
    expect(lan.status).toBe('unavailable');
    expect(lan.error).toContain('http is only allowed for loopback');

    const metadata = await createPaperclipConnector(
      { baseUrl: 'https://169.254.169.254' },
      fetchImpl
    ).summary(CTX);
    expect(metadata.status).toBe('unavailable');

    const credentialed = await createPaperclipConnector(
      { baseUrl: 'http://user:pass@127.0.0.1:3100' },
      fetchImpl
    ).summary(CTX);
    expect(credentialed.status).toBe('unavailable');

    expect(calls).toHaveLength(0);
  });

  it('tolerates a missing per-company endpoint as a partial read', async () => {
    const { fetchImpl } = routedFetch([
      ['/api/companies/c1/issues', () => jsonResponse([{ id: 'i1', title: 'A', status: 'open' }])],
      // Goals endpoint missing -> 404. Must be listed explicitly:
      // routedFetch matches by substring, so without this route the goals
      // URL would match the '/api/companies' route below and return the
      // company list as if it were goals (no partial failure recorded).
      ['/api/companies/c1/goals', () => jsonResponse({ error: 'not found' }, 404)],
      ['/api/companies', () => jsonResponse([{ id: 'c1', name: 'Solo' }])],
    ]);
    const summary = await createPaperclipConnector({}, fetchImpl).summary(CTX);
    expect(summary.status).toBe('ok');
    expect(summary.headline).toContain('1 open issue');
    expect(summary.nextActions.join(' ')).toContain('could not be read');
  });
});

describe('GitHub connector', () => {
  it('counts PRs (draft vs ready) and issues, excluding PRs from issues', async () => {
    const { fetchImpl, calls } = routedFetch([
      [
        '/repos/Fitdjinn/fitdjinn_main/pulls',
        () =>
          jsonResponse([
            {
              number: 10,
              title: 'Fix audit findings',
              draft: false,
              labels: [{ name: 'blocked' }],
              updated_at: '2026-12-17T10:00:00.000Z',
            },
            {
              number: 11,
              title: 'WIP recipes',
              draft: true,
              labels: [],
              updated_at: '2026-12-10T10:00:00.000Z',
            },
          ]),
      ],
      [
        '/repos/Fitdjinn/fitdjinn_main/issues',
        () =>
          jsonResponse([
            { number: 20, title: 'Bug one' },
            { number: 21, title: 'Bug two' },
            // PRs ride along on the issues endpoint; must not double-count.
            { number: 10, title: 'Fix audit findings', pull_request: { url: 'x' } },
          ]),
      ],
      [
        '/repos/BokBot/bokbot/pulls',
        () =>
          jsonResponse([
            { number: 3, title: 'Trophies screen', draft: false, labels: [], updated_at: '2026-12-09T10:00:00.000Z' },
          ]),
      ],
      ['/repos/BokBot/bokbot/issues', () => jsonResponse([])],
    ]);

    const connector = createGitHubConnector(
      { repos: ['Fitdjinn/fitdjinn_main', 'BokBot/bokbot'] },
      fetchImpl
    );
    const summary = await connector.summary(CTX);

    expect(connector.id).toBe('github');
    expect(connector.domain).toBe('code');
    expect(summary.status).toBe('ok');
    expect(summary.headline).toContain('3 open pull requests (2 ready, 1 draft)');
    expect(summary.headline).toContain('2 open issues');
    expect(summary.headline).toContain('2 repositories');
    expect(summary.blockers).toEqual([
      'Blocked PR in Fitdjinn/fitdjinn_main #10: Fix audit findings',
    ]);
    expect(summary.deltas[0]).toContain('1 open pull request updated since the last report');
    expect(summary.nextActions).toContain('Review 2 ready pull requests.');

    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers.Accept).toBe('application/vnd.github+json');
    expect(headers['X-GitHub-Api-Version']).toBe('2022-11-28');
    expect(headers.Authorization).toBeUndefined();
    // Public GitHub never gets loopback/LAN egress.
    expect(calls[0]?.init?.allowLoopbackAndLan).toBe(false);
    expect(calls[0]?.url).toContain('https://api.github.com/repos/');
  });

  it('keeps summarizing when one repo fails, and errors when all fail', async () => {
    const partial = routedFetch([
      ['/repos/Good/repo/pulls', () => jsonResponse([])],
      ['/repos/Good/repo/issues', () => jsonResponse([{ number: 1, title: 'Issue' }])],
      ['/repos/Bad/repo/', () => jsonResponse({ message: 'nope' }, 500)],
    ]);
    const summary = await createGitHubConnector(
      { repos: ['Good/repo', 'Bad/repo'] },
      partial.fetchImpl
    ).summary(CTX);
    expect(summary.status).toBe('ok');
    expect(summary.headline).toContain('1 open issue');
    expect(summary.nextActions).toContain('Check GitHub access for Bad/repo.');

    const allBad = routedFetch([['/repos/', () => jsonResponse({}, 503)]]);
    const failed = await createGitHubConnector(
      { repos: ['Bad/repo'] },
      allBad.fetchImpl
    ).summary(CTX);
    expect(failed.status).toBe('error');
  });

  it('answers unavailable when unconfigured or repos are invalid', async () => {
    const { fetchImpl, calls } = routedFetch([]);
    const unconfigured = await createGitHubConnector({}, fetchImpl).summary(CTX);
    expect(unconfigured.status).toBe('unavailable');
    expect(unconfigured.headline).toContain('no repositories configured');

    const invalid = await createGitHubConnector(
      { repos: ['not-a-repo', '../escape', 'owner/'] },
      fetchImpl
    ).summary(CTX);
    expect(invalid.status).toBe('unavailable');
    expect(calls).toHaveLength(0);
  });
});

describe('runConnector', () => {
  it('turns a hanging connector into an error summary on timeout', async () => {
    const hanging: DomainConnector = {
      id: 'slow',
      domain: 'slow-domain',
      summary: () => new Promise<ConnectorSummary>(() => {}),
    };
    // 150ms: above clampTimeoutMs' 100ms floor, which would otherwise
    // raise the budget (and the headline) to 100ms.
    const summary = await runConnector(hanging, CTX, 150);
    expect(summary.status).toBe('error');
    expect(summary.connectorId).toBe('slow');
    expect(summary.headline).toContain('timed out after 150ms');
    expect(summary.error).toContain('timed out');
  });

  it('contains throws and normalizes malformed summaries', async () => {
    const throwing: DomainConnector = {
      id: 'boom',
      domain: 'boom-domain',
      summary: async () => {
        throw new Error('kaboom at https://internal.example/x Bearer abc123');
      },
    };
    const failed = await runConnector(throwing, CTX, 1000);
    expect(failed.status).toBe('error');
    expect(JSON.stringify(failed)).not.toContain('abc123');
    expect(JSON.stringify(failed)).not.toContain('internal.example');

    const malformed: DomainConnector = {
      id: 'messy',
      domain: 'messy-domain',
      summary: async () =>
        ({
          connectorId: 'spoofed',
          domain: 'spoofed',
          status: 'ok',
          headline: 'All good',
          deltas: 'not-an-array',
          blockers: [42, 'real blocker'],
          nextActions: Array.from({ length: 25 }, (_, i) => `action ${i}`),
          asOf: 'not-a-date',
          source: 'messy',
        }) as unknown as ConnectorSummary,
    };
    const normalized = await runConnector(malformed, CTX, 1000);
    expect(normalized.connectorId).toBe('messy');
    expect(normalized.domain).toBe('messy-domain');
    expect(normalized.deltas).toEqual([]);
    expect(normalized.blockers).toEqual(['real blocker']);
    expect(normalized.nextActions).toHaveLength(10);
    expect(normalized.asOf).toBe(NOW.toISOString());
  });
});

describe('composeProgressReport', () => {
  const okConnector: DomainConnector = {
    id: 'paperclip',
    domain: 'companies',
    summary: async () => ({
      connectorId: 'paperclip',
      domain: 'companies',
      status: 'ok',
      headline: 'Paperclip: 2 companies, 4 open issues (1 blocked), 3 goals.',
      deltas: [],
      blockers: ['Blocked in Fitdjinn: Waiting on legal'],
      nextActions: ['Review 1 blocked Paperclip issue.', 'Review 1 blocked Paperclip issue.'],
      asOf: NOW.toISOString(),
      source: 'paperclip',
    }),
  };
  const failingConnector: DomainConnector = {
    id: 'github',
    domain: 'code',
    summary: async () => {
      throw new Error('network down');
    },
  };

  it('returns a report even when one connector fails, with first-report phrasing', async () => {
    const report = await composeProgressReport({
      connectors: [okConnector, failingConnector],
      userId: 'sheryl',
      since: null,
      now: NOW,
    });

    expect(report.firstReport).toBe(true);
    expect(report.since).toBeNull();
    expect(report.generatedAt).toBe(NOW.toISOString());
    expect(report.sections).toHaveLength(2);
    expect(report.sections[0]?.status).toBe('ok');
    expect(report.sections[1]?.status).toBe('error');
    // Deduped across the section's nextActions.
    expect(report.needsUser).toEqual(['Review 1 blocked Paperclip issue.']);

    expect(report.spokenSummary).toContain("Here's your first progress report.");
    expect(report.spokenSummary).toContain(
      'Paperclip: 2 companies, 4 open issues (1 blocked), 3 goals.'
    );
    expect(report.spokenSummary).toContain("Code couldn't be checked right now.");
    expect(report.spokenSummary).toContain('Blockers: Blocked in Fitdjinn: Waiting on legal.');
    expect(report.spokenSummary).toContain('Needs you: Review 1 blocked Paperclip issue.');
    expect(report.spokenSummary).not.toContain('http');
    expect(report.spokenSummary.length).toBeLessThanOrEqual(900);
  });

  it('uses since phrasing and the nothing-needs-you ending', async () => {
    const quiet: DomainConnector = {
      id: 'github',
      domain: 'code',
      summary: async () => ({
        connectorId: 'github',
        domain: 'code',
        status: 'ok',
        headline: 'GitHub: 0 open pull requests (0 ready, 0 draft) and 0 open issues across 1 repository.',
        deltas: [],
        blockers: [],
        nextActions: [],
        asOf: NOW.toISOString(),
        source: 'github',
      }),
    };
    const report = await composeProgressReport({
      connectors: [quiet],
      userId: 'sheryl',
      since: SINCE,
      now: NOW,
    });
    expect(report.firstReport).toBe(false);
    expect(report.since).toBe(SINCE);
    expect(report.needsUser).toEqual([]);
    expect(report.spokenSummary).toContain("Here's what changed since December 16.");
    expect(report.spokenSummary).toContain('Nothing needs you right now.');
  });
});

describe('buildConnectorsFromConfig', () => {
  const { fetchImpl } = routedFetch([]);

  it('gates on presence, enabled, and minimal configuration', () => {
    expect(buildConnectorsFromConfig({}, fetchImpl)).toEqual([]);
    expect(buildConnectorsFromConfig(undefined, fetchImpl)).toEqual([]);

    // Paperclip presence alone is intent (loopback default base).
    expect(
      buildConnectorsFromConfig({ paperclip: {} }, fetchImpl).map((c) => c.id)
    ).toEqual(['paperclip']);

    // GitHub needs repos.
    expect(buildConnectorsFromConfig({ github: {} }, fetchImpl)).toEqual([]);
    expect(buildConnectorsFromConfig({ github: { repos: [] } }, fetchImpl)).toEqual([]);
    expect(
      buildConnectorsFromConfig({ github: { repos: ['Owner/repo'] } }, fetchImpl).map(
        (c) => c.id
      )
    ).toEqual(['github']);

    // enabled: false wins over presence.
    expect(
      buildConnectorsFromConfig(
        {
          paperclip: { enabled: false },
          github: { enabled: false, repos: ['Owner/repo'] },
        },
        fetchImpl
      )
    ).toEqual([]);

    expect(
      buildConnectorsFromConfig(
        { paperclip: {}, github: { repos: ['Owner/repo'] } },
        fetchImpl
      ).map((c) => c.id)
    ).toEqual(['paperclip', 'github']);
  });
});
