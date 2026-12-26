/**
 * Secretary Phase 1c backend (router-core): projects scope provider,
 * autonomy defaults applied at mint, owner-scoped audit read,
 * commitments board, scheduler dedupe + debrief footer threshold.
 * XDG-isolated; all network is mocked fetch / mocked Multica client.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  assembleContext,
  buildCommitmentsBoard,
  checkToolGrant,
  composeBriefing,
  createInMemoryDelegationStore,
  getAutonomyDefaults,
  getDb,
  getSecretaryMemoryCore,
  listSecretaryAuditForOwner,
  mintScopeManifest,
  projectsAssemblerSources,
  recordAuditEvent,
  runBriefingSchedulerTick,
  setAutonomyDefaults,
  type ConnectorFetch,
} from '../index.js';

const PROJECT_SCOPES = [
  'chat', 'report', 'calendar', 'reminders', 'delegate', 'domain-write',
  'persona:secretary', 'domain:companies', 'domain:code', 'domain:projects',
];

function jsonRes(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** Mocked Paperclip + GitHub egress; records every URL + auth header. */
function mockProjectsFetch(calls: Array<{ url: string; auth?: string }>): ConnectorFetch {
  return async (input, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url: input, auth: headers.Authorization });
    if (input.includes('/api/companies/c1/issues')) {
      return jsonRes([
        { id: 'i1', title: 'CANARY-PROJECTS-ISSUE', status: 'blocked', updatedAt: '2026-12-23T10:00:00.000Z' },
      ]);
    }
    if (input.includes('/api/companies/c1/goals')) return jsonRes([{ id: 'g1', title: 'Launch' }]);
    if (input.includes('/api/companies')) return jsonRes([{ id: 'c1', name: 'EluvixCo' }]);
    if (input.includes('/repos/eluvixrouter/eluvix/pulls')) {
      return jsonRes([
        { number: 86, title: 'Secretary manifest core', draft: false, updated_at: '2026-12-23T09:00:00.000Z', labels: [] },
      ]);
    }
    if (input.includes('/repos/eluvixrouter/eluvix/issues')) return jsonRes([]);
    return jsonRes({ error: 'not found' }, 404);
  };
}

function projectsDeps(calls: Array<{ url: string; auth?: string }>) {
  const store = createInMemoryDelegationStore();
  store.put({
    id: 'MUL-1', userId: 'josh', persona: 'coder', title: 'Fix the thing',
    status: 'in_review', createdAt: '2026-12-23T08:00:00.000Z', updatedAt: '2026-12-23T08:00:00.000Z',
  });
  const multicaCalls: string[] = [];
  return {
    deps: {
      connectors: {
        paperclip: { apiKey: 'env:P1C_PAPERCLIP_KEY' },
        github: { token: 'env:P1C_GITHUB_TOKEN', repos: ['eluvixrouter/eluvix'] },
      },
      delegation: { multica: { coderAgentId: 'coder-1' } },
      delegationStore: store,
      multicaClient: {
        createIssue: async () => ({ key: 'MUL-9' }),
        assignIssue: async () => ({}),
        getIssue: async (key: string) => {
          multicaCalls.push(key);
          return { key, title: 'Fix the thing', status: 'in_review' };
        },
        listRuns: async () => [],
      },
      fetchImpl: mockProjectsFetch(calls),
    },
    multicaCalls,
  };
}

describe('secretary phase 1c backend (router-core)', () => {
  let tmpDir: string;
  let prevCfg: string | undefined;
  let prevData: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eluvix-p1c-core-'));
    prevCfg = process.env.XDG_CONFIG_HOME;
    prevData = process.env.XDG_DATA_HOME;
    process.env.XDG_CONFIG_HOME = path.join(tmpDir, 'config');
    process.env.XDG_DATA_HOME = path.join(tmpDir, 'data');
    fs.mkdirSync(process.env.XDG_CONFIG_HOME, { recursive: true });
    fs.mkdirSync(process.env.XDG_DATA_HOME, { recursive: true });
    process.env.P1C_PAPERCLIP_KEY = 'p1c-paperclip-secret-value';
    process.env.P1C_GITHUB_TOKEN = 'p1c-github-secret-value';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.P1C_PAPERCLIP_KEY;
    delete process.env.P1C_GITHUB_TOKEN;
    if (prevCfg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevCfg;
    if (prevData === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevData;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('projects sources produce provenance packets under a projects manifest', async () => {
    const { manifest } = mintScopeManifest({
      identity: { userId: 'josh', scopes: PROJECT_SCOPES },
      scope: 'projects',
    });
    expect(manifest.readableSources.map((s) => s.source)).toEqual(
      expect.arrayContaining(['paperclip', 'github', 'delegation'])
    );
    const calls: Array<{ url: string; auth?: string }> = [];
    const { deps, multicaCalls } = projectsDeps(calls);
    const auditEvents: any[] = [];
    const result = await assembleContext({
      manifest,
      budgetTokens: 4000,
      audit: (e) => auditEvents.push(e),
      sources: projectsAssemblerSources({ ownerId: 'josh', manifest, deps }),
    });
    const bySource = new Map(result.packets.map((p) => [p.source, p]));
    expect([...bySource.keys()].sort()).toEqual(['delegation', 'github', 'paperclip']);
    expect(bySource.get('paperclip')?.text).toContain('CANARY-PROJECTS-ISSUE');
    expect(bySource.get('paperclip')?.citation).toMatch(/^paperclip:paperclip@/);
    expect(bySource.get('github')?.text).toContain('open pull request');
    expect(bySource.get('delegation')?.citation).toMatch(/^delegation:multica@/);
    expect(multicaCalls).toEqual(['MUL-1']);
    // Secrets travel only in Authorization headers, never in packets.
    expect(calls.some((c) => c.auth === 'Bearer p1c-paperclip-secret-value')).toBe(true);
    expect(calls.some((c) => c.auth === 'Bearer p1c-github-secret-value')).toBe(true);
    const packetJson = JSON.stringify(result.packets);
    expect(packetJson).not.toContain('p1c-paperclip-secret-value');
    expect(packetJson).not.toContain('p1c-github-secret-value');
    expect(auditEvents[0].includedIds).toEqual(result.includedIds);
  });

  it('canary: projects source denied without grant never fetches (negative control bites)', async () => {
    // Personal manifest grants no projects sources.
    const { manifest } = mintScopeManifest({
      identity: { userId: 'josh', scopes: PROJECT_SCOPES },
      scope: 'personal',
    });
    const calls: Array<{ url: string; auth?: string }> = [];
    const { deps, multicaCalls } = projectsDeps(calls);
    const result = await assembleContext({
      manifest,
      sources: projectsAssemblerSources({ ownerId: 'josh', manifest, deps }),
    });
    expect(result.packets).toEqual([]);
    expect(calls).toEqual([]);
    expect(multicaCalls).toEqual([]);
    expect(result.excluded).toEqual(
      expect.arrayContaining([
        { packetId: null, source: 'paperclip', reason: 'source_not_granted' },
        { packetId: null, source: 'github', reason: 'source_not_granted' },
        { packetId: null, source: 'delegation', reason: 'source_not_granted' },
      ])
    );
    // Negative control: the same descriptors under a granting
    // manifest DO fetch — so the zero-call assertion above is
    // sensitive to the grant check, not to a dead mock.
    const { manifest: projectsManifest } = mintScopeManifest({
      identity: { userId: 'josh', scopes: PROJECT_SCOPES },
      scope: 'projects',
    });
    const control = await assembleContext({
      manifest: projectsManifest,
      budgetTokens: 4000,
      sources: projectsAssemblerSources({ ownerId: 'josh', manifest: projectsManifest, deps }),
    });
    expect(control.packets.length).toBeGreaterThan(0);
    expect(calls.length).toBeGreaterThan(0);
  });

  it('SSRF: metadata base URL is refused before any fetch', async () => {
    const { manifest } = mintScopeManifest({
      identity: { userId: 'josh', scopes: PROJECT_SCOPES },
      scope: 'projects',
    });
    const calls: string[] = [];
    const fetchImpl: ConnectorFetch = async (input) => {
      calls.push(input);
      return jsonRes([]);
    };
    const result = await assembleContext({
      manifest,
      budgetTokens: 4000,
      sources: projectsAssemblerSources({
        ownerId: 'josh',
        manifest,
        deps: {
          connectors: { paperclip: { baseUrl: 'https://169.254.169.254' } },
          fetchImpl,
          sources: ['paperclip'],
        },
      }),
    });
    expect(calls).toEqual([]);
    expect(result.packets).toHaveLength(1);
    expect(result.packets[0].text).toContain('unavailable');
  });

  it('autonomy defaults: prepare-and-tap everywhere, owner override applied at mint, explicit wins', () => {
    const fresh = getAutonomyDefaults('josh');
    expect(fresh.defaultMode).toBe('prepare-and-tap');
    expect(fresh.overrides).toEqual({});
    expect(Object.values(fresh.effective).every((m) => m === 'prepare-and-tap')).toBe(true);
    expect(fresh.effective.delegate_create).toBe('prepare-and-tap');

    setAutonomyDefaults({
      ownerId: 'josh',
      autonomyPerTask: { delegate_create: 'read-only' },
    });
    const stored = getAutonomyDefaults('josh');
    expect(stored.overrides).toEqual({ delegate_create: 'read-only' });
    // Other owner unaffected (strict multi-user).
    expect(getAutonomyDefaults('sheryl').overrides).toEqual({});

    const { manifest } = mintScopeManifest({
      identity: { userId: 'josh', scopes: PROJECT_SCOPES },
      scope: 'projects',
      autonomyDefaults: stored.overrides,
    });
    expect(manifest.autonomyPerTask.delegate_create).toBe('read-only');
    expect(checkToolGrant(manifest, 'delegate_create')).toMatchObject({
      allowed: false,
      code: 'read_only',
    });

    // Explicit mint-time autonomy wins over the persisted default.
    const { manifest: explicit } = mintScopeManifest({
      identity: { userId: 'josh', scopes: PROJECT_SCOPES },
      scope: 'projects',
      autonomyDefaults: stored.overrides,
      autonomyPerTask: { delegate_create: 'autonomous' },
    });
    expect(explicit.autonomyPerTask.delegate_create).toBe('autonomous');
    expect(checkToolGrant(explicit, 'delegate_create')).toEqual({ allowed: true });

    // No override anywhere: tap tool still queues (locked default).
    const { manifest: plain } = mintScopeManifest({
      identity: { userId: 'sheryl', scopes: PROJECT_SCOPES },
      scope: 'projects',
      autonomyDefaults: getAutonomyDefaults('sheryl').overrides,
    });
    expect(checkToolGrant(plain, 'delegate_create')).toMatchObject({
      allowed: false,
      code: 'approval_required',
    });

    // Validation + clearing an override back to the default.
    expect(() =>
      setAutonomyDefaults({ ownerId: 'josh', autonomyPerTask: { nope: 'autonomous' } as any })
    ).toThrow(/Unknown autonomy task/);
    expect(() =>
      setAutonomyDefaults({ ownerId: 'josh', autonomyPerTask: { delegate_create: 'yolo' } as any })
    ).toThrow(/Unknown autonomy mode/);
    const cleared = setAutonomyDefaults({
      ownerId: 'josh',
      autonomyPerTask: { delegate_create: 'prepare-and-tap' },
    });
    expect(cleared.overrides).toEqual({});
  });

  it('audit read is owner-isolated and carries assembler included/excluded', async () => {
    const { manifest: joshManifest } = mintScopeManifest({
      identity: { userId: 'josh', scopes: PROJECT_SCOPES },
      scope: 'projects',
    });
    const { manifest: sherylManifest } = mintScopeManifest({
      identity: { userId: 'sheryl', scopes: PROJECT_SCOPES },
      scope: 'projects',
    });
    // Assembler event as the router records it (actor=secretary,
    // resource=manifest): visible only to the manifest owner.
    recordAuditEvent({
      actorId: 'secretary',
      actorRole: 'secretary',
      action: 'secretary.assembler',
      resourceType: 'secretary-manifest',
      resourceId: joshManifest.id,
      details: {
        scope: 'projects',
        includedIds: ['pkt_projects_paperclip_1'],
        excluded: [{ packetId: null, source: 'github', reason: 'source_not_granted' }],
        effectiveModelCeiling: 'cloud-allowed',
      },
    });
    setAutonomyDefaults({ ownerId: 'josh', autonomyPerTask: { delegate_create: 'read-only' } });

    const joshEvents = listSecretaryAuditForOwner({ ownerId: 'josh' });
    const assembler = joshEvents.find((e) => e.action === 'secretary.assembler');
    expect(assembler?.includedIds).toEqual(['pkt_projects_paperclip_1']);
    expect(assembler?.excluded).toEqual([
      { packetId: null, source: 'github', reason: 'source_not_granted' },
    ]);
    expect(joshEvents.some((e) => e.action === 'secretary.autonomy.updated')).toBe(true);
    expect(
      joshEvents.some(
        (e) => e.action === 'secretary.manifest.minted' && e.resourceId === joshManifest.id
      )
    ).toBe(true);
    // Sheryl's manifest mint is invisible to Josh and vice versa.
    expect(joshEvents.some((e) => e.resourceId === sherylManifest.id)).toBe(false);
    const sherylEvents = listSecretaryAuditForOwner({ ownerId: 'sheryl' });
    expect(sherylEvents.some((e) => e.resourceId === joshManifest.id)).toBe(false);
    expect(sherylEvents.some((e) => e.action === 'secretary.assembler')).toBe(false);
    // Manifest filter narrows; foreign manifest filter reads empty.
    expect(
      listSecretaryAuditForOwner({ ownerId: 'josh', manifestId: joshManifest.id }).length
    ).toBeGreaterThan(0);
    expect(
      listSecretaryAuditForOwner({ ownerId: 'sheryl', manifestId: joshManifest.id })
    ).toEqual([]);
  });

  it('commitments board aggregates due reminders, delegations, approvals', () => {
    const now = new Date('2026-12-24T12:00:00.000Z');
    const board = buildCommitmentsBoard({
      ownerId: 'josh',
      now,
      windowDays: 7,
      reminders: [
        { id: 'r1', userId: 'josh', title: 'Overdue thing', dueAt: '2026-12-23T12:00:00.000Z', status: 'pending', createdAt: '', updatedAt: '' },
        { id: 'r2', userId: 'josh', title: 'Next week', dueAt: '2026-12-30T12:00:00.000Z', status: 'pending', createdAt: '', updatedAt: '' },
        { id: 'r3', userId: 'josh', title: 'Far future', dueAt: '2027-02-01T12:00:00.000Z', status: 'pending', createdAt: '', updatedAt: '' },
        { id: 'r4', userId: 'josh', title: 'Done thing', dueAt: '2026-12-23T12:00:00.000Z', status: 'done', createdAt: '', updatedAt: '' },
      ],
      delegations: [
        { id: 'MUL-1', persona: 'coder', title: 'Review me', status: 'in_review', userId: 'josh', createdAt: '', updatedAt: '', needsUser: true },
        { id: 'MUL-2', persona: 'coder', title: 'Running', status: 'running', userId: 'josh', createdAt: '', updatedAt: '', needsUser: false },
        { id: 'MUL-3', persona: 'coder', title: 'Finished', status: 'done', userId: 'josh', createdAt: '', updatedAt: '', needsUser: false },
      ],
      approvals: [
        { id: 'a1', userId: 'josh', kind: 'delegate-create', title: 'Approve delegation', payload: {}, payloadHash: 'h', status: 'pending', expiresAt: '2026-12-25T12:00:00.000Z', createdAt: '' },
        { id: 'a2', userId: 'josh', kind: 'merge-pr', title: 'Expired approval', payload: {}, payloadHash: 'h', status: 'pending', expiresAt: '2026-12-20T12:00:00.000Z', createdAt: '' },
      ],
    });
    expect(board.counts).toEqual({
      remindersDue: 1,
      delegationsActive: 2,
      delegationsNeedingUser: 1,
      approvalsPending: 1,
      totalNeedsUser: 3,
    });
    expect(board.items.map((i) => i.id)).toEqual(['r1', 'a1', 'MUL-1', 'r2', 'MUL-2']);
    expect(board.items[0]).toMatchObject({ kind: 'reminder', overdue: true, needsUser: true });
    expect(board.sections.reminders.map((i) => i.id)).toEqual(['r1', 'r2']);
  });

  it('scheduler tick dedupes by slot and briefing footer surfaces only at/above threshold', async () => {
    const core = getSecretaryMemoryCore();
    core.enqueueDebrief({
      ownerId: 'josh', scope: 'projects', kind: 'ambiguity',
      question: 'Which repo does the release target?',
    });
    core.enqueueDebrief({
      ownerId: 'josh', scope: 'projects', kind: 'ambiguity',
      question: 'Who owns the migration?',
    });

    const cfg = {
      enabled: true,
      schedulerEnabled: true,
      times: ['08:00'],
      timezone: 'UTC',
      webhookUrl: 'https://hooks.example.com/brief',
      webhookSecret: 'p1c-webhook-secret',
      userId: 'josh',
    };
    const now = new Date('2026-12-24T08:05:00.000Z');
    let posts = 0;
    let lastBody = '';
    const fetchImpl: ConnectorFetch = async (_input, init) => {
      posts++;
      lastBody = String(init?.body ?? '');
      return jsonRes({ ok: true });
    };
    const compose = (threshold: number) => async () =>
      composeBriefing({ config: cfg, now, userId: 'josh', debriefSurfaceThreshold: threshold });

    // Below threshold (2 open < 3): no footer in the delivered body.
    const below = await runBriefingSchedulerTick({
      db: getDb(), config: cfg, compose: compose(3), now, fetchImpl,
    });
    expect(below.delivered).toBe(true);
    expect(lastBody).not.toContain('Debrief backlog');

    // Same slot again: deduped, no second delivery, no recompose.
    let recomposed = false;
    const second = await runBriefingSchedulerTick({
      db: getDb(),
      config: cfg,
      compose: async () => {
        recomposed = true;
        return compose(1)();
      },
      now,
      fetchImpl,
    });
    expect(second).toMatchObject({ skipped: true, reason: 'already_delivered' });
    expect(posts).toBe(1);
    expect(recomposed).toBe(false);

    // At threshold on the next day's slot: footer with count + schedule offer.
    const nextDay = new Date('2026-12-25T08:05:00.000Z');
    const composeNext = async () =>
      composeBriefing({ config: cfg, now: nextDay, userId: 'josh', debriefSurfaceThreshold: 2 });
    const third = await runBriefingSchedulerTick({
      db: getDb(), config: cfg, compose: composeNext, now: nextDay, fetchImpl,
    });
    expect(third.delivered).toBe(true);
    expect(posts).toBe(2);
    expect(lastBody).toContain('Debrief backlog: 2 open questions');
    expect(lastBody).toContain('schedule a debrief');
    expect(lastBody).toContain('never mid-task');
  });

  it('debrief footer survives briefing-manifest domain partitions (regression)', async () => {
    getSecretaryMemoryCore().enqueueDebrief({
      ownerId: 'josh', scope: 'projects', kind: 'ambiguity',
      question: 'Which environment does this target?',
    });
    const { manifest } = mintScopeManifest({
      identity: { userId: 'josh', scopes: PROJECT_SCOPES },
      scope: 'briefing',
    });
    // Briefing partitions include domain:code etc., which are not
    // debrief scopes and used to throw inside the footer lookup.
    expect(manifest.memory.readPartitions).toContain('domain:code');
    const briefing = await composeBriefing({
      manifest,
      userId: 'josh',
      captureEpisodic: false,
    });
    expect(briefing.debriefFooter).toContain('Debrief backlog: 1 open question');
  });
});
