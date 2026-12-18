import { describe, it, expect } from 'vitest';
import {
  createDelegationService,
  createInMemoryDelegationStore,
  createDbDelegationStore,
  createMulticaDelegationClient,
  delegatedWorkReportSection,
  delegationNeedsUser,
  hasDelegationScopes,
  mapDelegationStatus,
  DelegationError,
  type Delegation,
  type DelegationConfig,
  type MulticaClient,
} from '../delegation.js';

// All Multica access is through an injected mock client; no CLI spawn,
// no live network.

const CONFIG: DelegationConfig = {
  multica: {
    token: 'env:MULTICA_TEST_TOKEN',
    coderAgentId: 'coder-agent',
    designerAgentId: 'designer-agent',
  },
};

interface MockState {
  created: Array<{ title: string; description: string }>;
  assigned: Array<{ key: string; agent: string }>;
  issueStatus: string;
  runStatuses: string[];
  failAssign?: boolean;
  failCreate?: boolean;
}

function mockClient(state: Partial<MockState> = {}): { client: MulticaClient; state: MockState } {
  const s: MockState = {
    created: [],
    assigned: [],
    issueStatus: 'todo',
    runStatuses: [],
    ...state,
  };
  let counter = 100;
  const client: MulticaClient = {
    async createIssue(input) {
      if (s.failCreate) throw new Error('connect ECONNREFUSED');
      s.created.push(input);
      counter += 1;
      return { key: `MUL-${counter}`, status: 'todo' };
    },
    async assignIssue(key, agent) {
      if (s.failAssign) throw new Error('agent not found');
      s.assigned.push({ key, agent });
      return {};
    },
    async getIssue(key) {
      return { key, title: 'Mock issue', status: s.issueStatus };
    },
    async listRuns() {
      return s.runStatuses.map((status, i) => ({ id: `run-${i}`, status }));
    },
  };
  return { client, state: s };
}

function serviceWith(client: MulticaClient, config: DelegationConfig = CONFIG) {
  return createDelegationService({
    config,
    client,
    store: createInMemoryDelegationStore(),
    now: () => new Date('2026-12-17T17:00:00.000Z'),
  });
}

describe('delegation scope gate', () => {
  it('requires both delegate and persona:secretary for API keys', () => {
    expect(hasDelegationScopes(['delegate', 'persona:secretary'])).toBe(true);
    expect(hasDelegationScopes(['delegate'])).toBe(false);
    expect(hasDelegationScopes(['persona:secretary'])).toBe(false);
    expect(hasDelegationScopes(['report', 'persona:secretary'])).toBe(false);
    // Legacy keys with no persona restriction do NOT pass (write surface).
    expect(hasDelegationScopes(['chat'])).toBe(false);
    expect(hasDelegationScopes([])).toBe(false);
    expect(hasDelegationScopes(undefined)).toBe(false);
  });

  it('admin/session wildcard passes; persona:* is not a wildcard', () => {
    expect(hasDelegationScopes(['*'])).toBe(true);
    expect(hasDelegationScopes(['delegate', 'persona:*'])).toBe(false);
    expect(hasDelegationScopes([' Delegate ', 'Persona:Secretary'])).toBe(true);
  });
});

describe('createDelegation', () => {
  it('creates a Multica issue and assigns the coder agent', async () => {
    const { client, state } = mockClient();
    const delegation = await serviceWith(client).createDelegation({
      persona: 'coder',
      title: 'Fix the thing',
      body: 'Details here',
      repo: 'Eluvixrouter/eluvix',
      userId: 'sheryl',
    });
    expect(delegation.id).toBe('MUL-101');
    expect(delegation.status).toBe('queued');
    expect(delegation.persona).toBe('coder');
    expect(delegation.needsUser).toBe(false);
    expect(state.assigned).toEqual([{ key: 'MUL-101', agent: 'coder-agent' }]);
    expect(state.created[0]?.description).toContain('Repository: Eluvixrouter/eluvix');
    expect(state.created[0]?.description).toContain('Never merge, deploy, publish');
  });

  it('routes designer delegations to the designer agent', async () => {
    const { client, state } = mockClient();
    const delegation = await serviceWith(client).createDelegation({
      persona: 'designer',
      title: 'Mock up the watch face',
      body: 'Three options please',
    });
    expect(delegation.persona).toBe('designer');
    expect(state.assigned).toEqual([{ key: delegation.id, agent: 'designer-agent' }]);
  });

  it('fails closed when unconfigured (no config / disabled / missing agent)', async () => {
    const { client } = mockClient();
    await expect(
      createDelegationService({ client }).createDelegation({
        persona: 'coder',
        title: 't',
        body: 'b',
      })
    ).rejects.toMatchObject({ code: 'unconfigured' });
    await expect(
      serviceWith(client, { enabled: false, multica: CONFIG.multica }).createDelegation({
        persona: 'coder',
        title: 't',
        body: 'b',
      })
    ).rejects.toMatchObject({ code: 'unconfigured' });
    await expect(
      serviceWith(client, { multica: { token: 'env:X', coderAgentId: 'c' } }).createDelegation({
        persona: 'designer',
        title: 't',
        body: 'b',
      })
    ).rejects.toMatchObject({ code: 'unconfigured' });
  });

  it('default client factory refuses missing token and mat_ tokens without spawning', async () => {
    await expect(
      createMulticaDelegationClient({ multica: { coderAgentId: 'c' } }, 'coder')
    ).rejects.toMatchObject({ code: 'unconfigured' });
    await expect(
      createMulticaDelegationClient(
        { multica: { coderAgentId: 'c', token: 'mat_runscoped' } },
        'coder'
      )
    ).rejects.toMatchObject({ code: 'unconfigured' });
  });

  it('rejects invalid persona, oversized title/body, and bad repo', async () => {
    const { client, state } = mockClient();
    const svc = serviceWith(client);
    await expect(
      svc.createDelegation({ persona: 'secretary' as any, title: 't', body: 'b' })
    ).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(
      svc.createDelegation({ persona: 'coder', title: 'x'.repeat(201), body: 'b' })
    ).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(
      svc.createDelegation({ persona: 'coder', title: 't', body: 'x'.repeat(20_001) })
    ).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(
      svc.createDelegation({ persona: 'coder', title: 't', body: 'b', repo: 'not a repo' })
    ).rejects.toMatchObject({ code: 'invalid_input' });
    expect(state.created).toHaveLength(0);
  });

  it('never fakes success when Multica is unreachable', async () => {
    const { client } = mockClient({ failCreate: true });
    await expect(
      serviceWith(client).createDelegation({ persona: 'coder', title: 't', body: 'b' })
    ).rejects.toMatchObject({ code: 'multica_unreachable' });
  });

  it('persists blocked + carries id when assignment fails after creation', async () => {
    const { client } = mockClient({ failAssign: true });
    const store = createInMemoryDelegationStore();
    const svc = createDelegationService({ config: CONFIG, client, store });
    const err = await svc
      .createDelegation({ persona: 'coder', title: 't', body: 'b', userId: 'sheryl' })
      .catch((e) => e);
    expect(err).toBeInstanceOf(DelegationError);
    expect(err.code).toBe('multica_unreachable');
    expect(err.delegationId).toMatch(/^MUL-\d+$/);
    expect(store.get(err.delegationId)?.status).toBe('blocked');
  });
});

describe('status mapping', () => {
  it('maps every delegation state', () => {
    expect(mapDelegationStatus('todo', undefined)).toBe('queued');
    expect(mapDelegationStatus('todo', 'queued')).toBe('queued');
    expect(mapDelegationStatus('todo', 'dispatched')).toBe('queued');
    expect(mapDelegationStatus('in_progress', 'running')).toBe('running');
    expect(mapDelegationStatus('in_progress', 'completed')).toBe('in_review');
    expect(mapDelegationStatus('in_review', undefined)).toBe('in_review');
    expect(mapDelegationStatus('blocked', 'running')).toBe('blocked');
    expect(mapDelegationStatus('done', 'completed')).toBe('done');
    expect(mapDelegationStatus('closed', undefined)).toBe('done');
    expect(mapDelegationStatus('in_progress', 'failed')).toBe('failed');
    expect(mapDelegationStatus('cancelled', undefined)).toBe('failed');
    // Unknown shapes fail closed to blocked (a human looks).
    expect(mapDelegationStatus('weird-state', 'weird-run')).toBe('blocked');
  });

  it('completed run is in_review (needs human), not done', async () => {
    const { client, state } = mockClient();
    const svc = serviceWith(client);
    const created = await svc.createDelegation({
      persona: 'coder',
      title: 't',
      body: 'b',
      userId: 'sheryl',
    });
    state.issueStatus = 'in_progress';
    state.runStatuses = ['completed'];
    const fetched = await svc.getDelegation(created.id, { userId: 'sheryl' });
    expect(fetched.status).toBe('in_review');
    expect(fetched.needsUser).toBe(true);
  });

  it('validates ids and hides other users delegations as not_found', async () => {
    const { client } = mockClient();
    const svc = serviceWith(client);
    const created = await svc.createDelegation({
      persona: 'coder',
      title: 't',
      body: 'b',
      userId: 'sheryl',
    });
    await expect(svc.getDelegation('../../etc', { userId: 'sheryl' })).rejects.toMatchObject({
      code: 'invalid_input',
    });
    await expect(svc.getDelegation(created.id, { userId: 'someone-else' })).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(svc.getDelegation('MUL-999', { userId: 'sheryl' })).rejects.toMatchObject({
      code: 'not_found',
    });
  });
});

describe('report section + approval gate', () => {
  const delegation = (status: Delegation['status'], id: string): Delegation => ({
    id,
    persona: 'coder',
    title: `Work ${id}`,
    status,
    userId: 'sheryl',
    createdAt: '2026-12-17T17:00:00.000Z',
    updatedAt: '2026-12-17T17:00:00.000Z',
    needsUser: status === 'in_review' || status === 'blocked',
  });

  it('in_review and blocked become needsUser nextActions', () => {
    const section = delegatedWorkReportSection([
      delegation('in_review', 'MUL-1'),
      delegation('blocked', 'MUL-2'),
      delegation('running', 'MUL-3'),
      delegation('done', 'MUL-4'),
    ]);
    expect(section.status).toBe('ok');
    expect(section.headline).toContain('1 awaiting your review');
    expect(section.nextActions).toHaveLength(2);
    expect(section.nextActions[0]).toContain('MUL-1');
    expect(section.nextActions[0]).toContain('nothing merges without your approval');
    expect(section.blockers[0]).toContain('MUL-2');
    expect(delegationNeedsUser([delegation('running', 'MUL-3')])).toEqual([]);
  });

  it('empty delegation list is unavailable, never a fake ok', () => {
    const section = delegatedWorkReportSection([]);
    expect(section.status).toBe('unavailable');
    expect(section.nextActions).toEqual([]);
  });

  it('service surface has no merge/deploy/close method', () => {
    const { client } = mockClient();
    const svc = serviceWith(client);
    const keys = Object.keys(svc);
    expect(keys.sort()).toEqual(['createDelegation', 'getDelegation', 'listDelegations']);
    for (const key of keys) {
      expect(key.toLowerCase()).not.toMatch(/merge|deploy|publish|close|approve/);
    }
    // The client contract is create/assign/read only.
    expect(Object.keys(client).sort()).toEqual([
      'assignIssue',
      'createIssue',
      'getIssue',
      'listRuns',
    ]);
  });
});

describe('db store', () => {
  it('creates delegation_records and round-trips via injected db handle', () => {
    const execs: string[] = [];
    const rows = new Map<string, any>();
    const db = {
      exec(sql: string) {
        execs.push(sql);
      },
      prepare(sql: string) {
        return {
          run(...params: any[]) {
            if (sql.includes('INSERT INTO delegation_records')) {
              const [id, user_id, persona, title, repo, agent_id, status, raw_status, error, created_at, updated_at] = params;
              rows.set(id, { id, user_id, persona, title, repo, agent_id, status, raw_status, error, created_at, updated_at });
            }
            return {};
          },
          get(id: string) {
            return rows.get(id);
          },
          all(userId: string) {
            return [...rows.values()].filter((r) => r.user_id === userId);
          },
        };
      },
    };
    const store = createDbDelegationStore(db as any);
    store.put({
      id: 'MUL-7',
      userId: 'sheryl',
      persona: 'designer',
      title: 'Mockup',
      status: 'queued',
      createdAt: '2026-12-17T17:00:00.000Z',
      updatedAt: '2026-12-17T17:00:00.000Z',
    });
    expect(execs.join('\n')).toContain('CREATE TABLE IF NOT EXISTS delegation_records');
    expect(store.get('MUL-7')?.persona).toBe('designer');
    expect(store.list('sheryl', 10)).toHaveLength(1);
    expect(store.list('other', 10)).toHaveLength(0);
  });
});
