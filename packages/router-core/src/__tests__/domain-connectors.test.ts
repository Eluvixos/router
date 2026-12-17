import { describe, it, expect, afterEach } from 'vitest';
import {
  composeProgressReport,
  type ConnectorFetch,
  type DomainConnector,
} from '../connectors.js';
import {
  budgetAlertNeedsUser,
  buildDomainConnectorsFromConfig,
  createBokBotConnector,
  createBoltBooksConnector,
  createFitdjinnConnector,
  createIroncladGrantsConnector,
  filterConnectorsByDomainScope,
  filterSummariesByDomainScope,
} from '../domain-connectors.js';

// All network access is through an injected fetchImpl; loopback IP-literal
// bases only, no live network.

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

function stubFetch(
  payload: unknown,
  status = 200
): { fetchImpl: ConnectorFetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl: ConnectorFetch = async (input, init) => {
    calls.push({ url: input, init });
    return jsonResponse(payload, status);
  };
  return { fetchImpl, calls };
}

const NOW = new Date('2026-12-17T15:00:00.000Z');
const SINCE = '2026-12-16T15:00:00.000Z';
const CTX = { userId: 'sheryl', since: SINCE, now: NOW };
const SECRET = 'test-domain-secret-value';

afterEach(() => {
  delete process.env.DOMAIN_CONNECTOR_TEST_KEY;
  delete process.env.DOMAIN_CONNECTOR_MISSING_KEY;
});

describe('Fitdjinn connector (health)', () => {
  it('summarizes time-in-range, weight trend, streak, alerts as estimates', async () => {
    process.env.DOMAIN_CONNECTOR_TEST_KEY = SECRET;
    const { fetchImpl, calls } = stubFetch({
      glucose: { timeInRangePct: 72.4 },
      weightTrend: { change: -1.2 },
      weightChangeLb: -1.2,
      weightTrendDays: 30,
      streaks: { logging: 5 },
      metrics: { steps: 8200 },
      alerts: ['Sensor expires soon https://internal.example/x'],
      deltas: ['Logged 3 meals yesterday'],
    });
    const connector = createFitdjinnConnector(
      { baseUrl: 'http://127.0.0.1:4101', apiKey: 'env:DOMAIN_CONNECTOR_TEST_KEY' },
      fetchImpl
    );
    const summary = await connector.summary(CTX);

    expect(connector.id).toBe('fitdjinn');
    expect(connector.domain).toBe('health');
    expect(summary.status).toBe('ok');
    expect(summary.headline).toContain('health estimate');
    expect(summary.headline).toContain('glucose time in range 72.4%');
    expect(summary.headline).toContain('weight trend down 1.2 lb over 30 days');
    expect(summary.headline).toContain('5 days streak');
    expect(summary.blockers).toEqual(['Sensor expires soon']);
    expect(summary.nextActions).toContain('Review 1 Fitdjinn alert.');
    expect(summary.deltas).toContain('Logged 3 meals yesterday');
    expect(summary.asOf).toBe(NOW.toISOString());

    expect(calls[0]?.url).toBe('http://127.0.0.1:4101/api/summary');
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${SECRET}`);
    expect(calls[0]?.init?.allowLoopbackAndLan).toBe(true);
    expect(JSON.stringify(summary)).not.toContain(SECRET);
    expect(JSON.stringify(summary)).not.toContain('internal.example');
  });

  it('answers unavailable without fetching when unconfigured or secret unresolvable', async () => {
    const { fetchImpl, calls } = stubFetch({ timeInRangePct: 70 });

    const noConfig = await createFitdjinnConnector({}, fetchImpl).summary(CTX);
    expect(noConfig.status).toBe('unavailable');
    expect(noConfig.headline).toContain('not configured');

    const noKey = await createFitdjinnConnector(
      { baseUrl: 'http://127.0.0.1:4101' },
      fetchImpl
    ).summary(CTX);
    expect(noKey.status).toBe('unavailable');
    expect(noKey.headline).toContain('unauthenticated');

    const unresolvable = await createFitdjinnConnector(
      {
        baseUrl: 'http://127.0.0.1:4101',
        apiKey: 'env:DOMAIN_CONNECTOR_MISSING_KEY',
      },
      fetchImpl
    ).summary(CTX);
    expect(unresolvable.status).toBe('unavailable');
    expect(unresolvable.headline).toContain('could not be resolved');

    const disabled = await createFitdjinnConnector(
      { baseUrl: 'http://127.0.0.1:4101', apiKey: SECRET, enabled: false },
      fetchImpl
    ).summary(CTX);
    expect(disabled.status).toBe('unavailable');

    expect(calls).toHaveLength(0);
  });

  it('rejects non-loopback http and malformed payloads without crashing', async () => {
    const { fetchImpl, calls } = stubFetch({ timeInRangePct: 70 });
    const lan = await createFitdjinnConnector(
      { baseUrl: 'http://192.168.1.10:4101', apiKey: SECRET },
      fetchImpl
    ).summary(CTX);
    expect(lan.status).toBe('unavailable');
    expect(lan.error).toContain('http is only allowed for loopback');
    expect(calls).toHaveLength(0);

    for (const payload of [{}, 'nope', 42, null, [], { unrelated: true }]) {
      const { fetchImpl: badFetch } = stubFetch(payload);
      const summary = await createFitdjinnConnector(
        { baseUrl: 'http://127.0.0.1:4101', apiKey: SECRET },
        badFetch
      ).summary(CTX);
      expect(summary.status).toBe('unavailable');
      expect(JSON.stringify(summary)).not.toContain(SECRET);
    }

    const { fetchImpl: downFetch } = stubFetch({ error: 'x' }, 503);
    const down = await createFitdjinnConnector(
      { baseUrl: 'http://127.0.0.1:4101', apiKey: SECRET },
      downFetch
    ).summary(CTX);
    expect(down.status).toBe('unavailable');
    expect(down.headline).toContain('unreachable');
  });
});

describe('BoltBooks connector (finance)', () => {
  it('summarizes unpaid/overdue invoices, balance, recent transactions', async () => {
    const { fetchImpl, calls } = stubFetch({
      currency: 'USD',
      invoices: [
        { id: 'a', status: 'unpaid', total: 100 },
        { id: 'b', status: 'overdue', total: 250.5 },
        { id: 'c', status: 'paid', total: 999 },
      ],
      unpaidTotal: 350.5,
      balance: 1234.56,
      recentTransactions: [
        { description: 'Feed store', amount: -42.1, date: '2026-12-17T09:00:00.000Z' },
        { description: 'Old sale', amount: 10, date: '2026-12-01T09:00:00.000Z' },
      ],
    });
    const connector = createBoltBooksConnector(
      {
        baseUrl: 'http://127.0.0.1:4102',
        apiKey: SECRET,
        summaryPath: '/api/books/summary',
      },
      fetchImpl
    );
    const summary = await connector.summary(CTX);

    expect(connector.domain).toBe('finance');
    expect(summary.status).toBe('ok');
    expect(summary.headline).toContain('2 unpaid invoices totaling $350.50');
    expect(summary.headline).toContain('balance $1,234.56');
    expect(summary.blockers).toContain('1 overdue invoice in BoltBooks.');
    expect(summary.nextActions).toContain('Review 1 overdue BoltBooks invoice.');
    expect(summary.deltas[0]).toContain('1 transaction since the last report');
    expect(summary.deltas.join(' ')).toContain('Feed store');
    expect(calls[0]?.url).toBe('http://127.0.0.1:4102/api/books/summary');
    expect(JSON.stringify(summary)).not.toContain(SECRET);
  });

  it('handles cents fields and envelope payloads', async () => {
    const { fetchImpl } = stubFetch({
      data: { unpaidInvoiceCount: 1, unpaidTotalCents: 5000, balanceCents: 250 },
    });
    const summary = await createBoltBooksConnector(
      { baseUrl: 'https://127.0.0.1:4102', apiKey: SECRET },
      fetchImpl
    ).summary(CTX);
    expect(summary.status).toBe('ok');
    expect(summary.headline).toContain('1 unpaid invoice totaling $50.00');
    expect(summary.headline).toContain('balance $2.50');
  });

  it('fails closed unconfigured / unresolvable / malformed', async () => {
    const { fetchImpl, calls } = stubFetch({ balance: 1 });
    expect(
      (await createBoltBooksConnector({}, fetchImpl).summary(CTX)).status
    ).toBe('unavailable');
    expect(
      (
        await createBoltBooksConnector(
          {
            baseUrl: 'http://127.0.0.1:4102',
            apiKey: 'env:DOMAIN_CONNECTOR_MISSING_KEY',
          },
          fetchImpl
        ).summary(CTX)
      ).status
    ).toBe('unavailable');
    expect(calls).toHaveLength(0);

    const { fetchImpl: badFetch } = stubFetch({ hello: 'world' });
    const malformed = await createBoltBooksConnector(
      { baseUrl: 'http://127.0.0.1:4102', apiKey: SECRET },
      badFetch
    ).summary(CTX);
    expect(malformed.status).toBe('unavailable');
    expect(JSON.stringify(malformed)).not.toContain(SECRET);
  });
});

describe('BokBot connector (farm)', () => {
  it('summarizes flock, eggs, alerts, and game state', async () => {
    const { fetchImpl, calls } = stubFetch({
      birdCount: 24,
      eggsToday: 9,
      eggsTotal: 512,
      alerts: [{ message: 'Coop door stuck', severity: 'high' }],
      game: { day: 41, season: 'Winter', wave: 3, towers: [{}, {}], gold: 130, lives: 18 },
    });
    const connector = createBokBotConnector(
      { baseUrl: 'http://127.0.0.1:4103', apiKey: SECRET },
      fetchImpl
    );
    const summary = await connector.summary(CTX);

    expect(connector.domain).toBe('farm');
    expect(summary.status).toBe('ok');
    expect(summary.headline).toContain('24 birds');
    expect(summary.headline).toContain('9 eggs today');
    expect(summary.headline).toContain('512 eggs total');
    expect(summary.headline).toContain('day 41');
    expect(summary.headline).toContain('2 towers');
    expect(summary.blockers).toEqual(['Coop door stuck']);
    expect(summary.nextActions).toContain('Review 1 BokBot alert.');
    expect(summary.deltas[0]).toContain('9 eggs laid today');
    expect(calls[0]?.url).toBe('http://127.0.0.1:4103/api/summary');
    expect(JSON.stringify(summary)).not.toContain(SECRET);
  });

  it('fails closed unconfigured / unresolvable / malformed', async () => {
    const { fetchImpl, calls } = stubFetch({ birdCount: 1 });
    expect((await createBokBotConnector({}, fetchImpl).summary(CTX)).status).toBe(
      'unavailable'
    );
    expect(
      (
        await createBokBotConnector(
          {
            baseUrl: 'http://127.0.0.1:4103',
            apiKey: 'env:DOMAIN_CONNECTOR_MISSING_KEY',
          },
          fetchImpl
        ).summary(CTX)
      ).status
    ).toBe('unavailable');
    expect(calls).toHaveLength(0);

    const { fetchImpl: badFetch } = stubFetch([1, 2, 3]);
    const malformed = await createBokBotConnector(
      { baseUrl: 'http://127.0.0.1:4103', apiKey: SECRET },
      badFetch
    ).summary(CTX);
    expect(malformed.status).toBe('unavailable');
    expect(JSON.stringify(malformed)).not.toContain(SECRET);
  });
});

describe('IroncladGrants connector (grants)', () => {
  it('summarizes active/pending grants and deadlines within 30 days', async () => {
    const { fetchImpl } = stubFetch({
      grants: [
        { title: 'Rural Broadband', status: 'active', updatedAt: '2026-12-17T08:00:00.000Z' },
        { title: 'Soil Health', status: 'submitted' },
        {
          title: 'Water Quality Grant',
          status: 'draft',
          deadline: '2026-12-27T15:00:00.000Z',
        },
        {
          title: 'Far Future Grant',
          status: 'draft',
          deadline: '2027-06-01T15:00:00.000Z',
        },
        {
          title: 'Already Submitted',
          status: 'submitted',
          deadline: '2026-12-20T15:00:00.000Z',
        },
      ],
      submittedCount: 4,
    });
    const connector = createIroncladGrantsConnector(
      { baseUrl: 'http://127.0.0.1:4104', apiKey: SECRET },
      fetchImpl
    );
    const summary = await connector.summary(CTX);

    expect(connector.domain).toBe('grants');
    expect(summary.status).toBe('ok');
    expect(summary.headline).toContain('1 active grant');
    expect(summary.headline).toContain('4 submitted');
    expect(summary.headline).toContain('2 pending');
    expect(summary.headline).toContain('1 deadline within 30 days');
    expect(summary.blockers).toEqual([
      'Grant deadline in 10 days: Water Quality Grant.',
    ]);
    expect(summary.nextActions).toContain(
      'Prepare grant submission: Water Quality Grant.'
    );
    expect(summary.deltas[0]).toContain('1 grant updated since the last report');
    expect(JSON.stringify(summary)).not.toContain(SECRET);
  });

  it('flags overdue deadlines as blockers', async () => {
    const { fetchImpl } = stubFetch({
      activeGrantCount: 2,
      deadlines: [{ title: 'Missed One', dueDate: '2026-12-14T15:00:00.000Z' }],
    });
    const summary = await createIroncladGrantsConnector(
      { baseUrl: 'http://127.0.0.1:4104', apiKey: SECRET },
      fetchImpl
    ).summary(CTX);
    expect(summary.status).toBe('ok');
    expect(summary.blockers[0]).toContain('deadline passed 3 days ago: Missed One');
  });

  it('fails closed unconfigured / unresolvable / malformed', async () => {
    const { fetchImpl, calls } = stubFetch({ activeGrantCount: 1 });
    expect(
      (await createIroncladGrantsConnector({}, fetchImpl).summary(CTX)).status
    ).toBe('unavailable');
    expect(
      (
        await createIroncladGrantsConnector(
          {
            baseUrl: 'http://127.0.0.1:4104',
            apiKey: 'env:DOMAIN_CONNECTOR_MISSING_KEY',
          },
          fetchImpl
        ).summary(CTX)
      ).status
    ).toBe('unavailable');
    expect(calls).toHaveLength(0);

    const { fetchImpl: badFetch } = stubFetch({ grants: 'not-a-list' });
    const malformed = await createIroncladGrantsConnector(
      { baseUrl: 'http://127.0.0.1:4104', apiKey: SECRET },
      badFetch
    ).summary(CTX);
    expect(malformed.status).toBe('unavailable');
    expect(JSON.stringify(malformed)).not.toContain(SECRET);
  });
});

describe('domain-scope gating', () => {
  const { fetchImpl } = stubFetch({ timeInRangePct: 70, balance: 5, birdCount: 3 });
  const connectors: DomainConnector[] = [
    createFitdjinnConnector(
      { baseUrl: 'http://127.0.0.1:4101', apiKey: SECRET },
      fetchImpl
    ),
    createBoltBooksConnector(
      { baseUrl: 'http://127.0.0.1:4102', apiKey: SECRET },
      fetchImpl
    ),
    createBokBotConnector(
      { baseUrl: 'http://127.0.0.1:4103', apiKey: SECRET },
      fetchImpl
    ),
    { id: 'github', domain: 'code', summary: async () => { throw new Error('x'); } },
  ];

  it('a persona:coder-only key gets no health/finance (or any domain) sections', async () => {
    const filtered = filterConnectorsByDomainScope(connectors, ['persona:coder']);
    expect(filtered).toEqual([]);

    const report = await composeProgressReport({
      connectors: filtered,
      userId: 'sheryl',
      since: null,
      now: NOW,
    });
    expect(report.sections).toEqual([]);
    expect(report.spokenSummary).not.toContain('health');
    expect(report.spokenSummary).not.toContain('BoltBooks');
    expect(report.needsUser).toEqual([]);
  });

  it('grants only the named domains; wildcard grants all; no scopes grants none', () => {
    expect(
      filterConnectorsByDomainScope(connectors, [
        'persona:secretary',
        'report',
        'domain:health',
        'domain:farm',
      ]).map((c) => c.domain)
    ).toEqual(['health', 'farm']);
    expect(filterConnectorsByDomainScope(connectors, ['*'])).toHaveLength(4);
    expect(filterConnectorsByDomainScope(connectors, ['domain:*'])).toHaveLength(4);
    expect(filterConnectorsByDomainScope(connectors, [])).toEqual([]);
    expect(filterConnectorsByDomainScope(connectors, undefined)).toEqual([]);
    // Designer key with its own domain still sees no health/finance.
    expect(
      filterConnectorsByDomainScope(connectors, ['persona:designer', 'domain:design'])
    ).toEqual([]);
  });

  it('filterSummariesByDomainScope omits ungranted sections entirely', async () => {
    const report = await composeProgressReport({
      connectors: filterConnectorsByDomainScope(connectors, ['*']),
      userId: 'sheryl',
      since: SINCE,
      now: NOW,
    });
    const visible = filterSummariesByDomainScope(report.sections, [
      'persona:coder',
      'domain:code',
    ]);
    expect(visible.map((s) => s.domain)).toEqual(['code']);
    expect(JSON.stringify(visible)).not.toContain('health');
  });
});

describe('buildDomainConnectorsFromConfig', () => {
  const { fetchImpl } = stubFetch({});

  it('gates on presence, enabled, baseUrl, and apiKey', () => {
    expect(buildDomainConnectorsFromConfig({}, fetchImpl)).toEqual([]);
    expect(
      buildDomainConnectorsFromConfig({ fitdjinn: {} }, fetchImpl)
    ).toEqual([]);
    expect(
      buildDomainConnectorsFromConfig(
        { fitdjinn: { baseUrl: 'http://127.0.0.1:4101' } },
        fetchImpl
      )
    ).toEqual([]);
    expect(
      buildDomainConnectorsFromConfig(
        {
          fitdjinn: { baseUrl: 'http://127.0.0.1:4101', apiKey: SECRET },
          boltbooks: {
            baseUrl: 'http://127.0.0.1:4102',
            apiKey: SECRET,
            enabled: false,
          },
          bokbot: { baseUrl: 'http://127.0.0.1:4103', apiKey: SECRET },
          ironcladgrants: { baseUrl: 'http://127.0.0.1:4104', apiKey: SECRET },
        },
        fetchImpl
      ).map((c) => c.id)
    ).toEqual(['fitdjinn', 'bokbot', 'ironcladgrants']);
  });
});

describe('budgetAlertNeedsUser', () => {
  it('alerts at/over threshold only when spend and budget are present', () => {
    expect(budgetAlertNeedsUser({ spendUsd: 85, budgetUsd: 100 })).toBe(true);
    expect(budgetAlertNeedsUser({ spendUsd: 80, budgetUsd: 100 })).toBe(true);
    expect(budgetAlertNeedsUser({ spendUsd: 50, budgetUsd: 100 })).toBe(false);
    expect(budgetAlertNeedsUser({ spendUsd: 50, budgetUsd: 100 }, 40)).toBe(true);
    // Phase 1 Paperclip summaries carry no spend/budget: never alerts.
    expect(budgetAlertNeedsUser({ headline: 'Paperclip: 2 companies.' })).toBe(false);
    expect(budgetAlertNeedsUser(null)).toBe(false);
    expect(budgetAlertNeedsUser({ spendUsd: 10, budgetUsd: 0 })).toBe(false);
  });
});
