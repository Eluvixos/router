/**
 * Greptile round on PR #86 (Phase 1a): one regression per finding,
 * with negative controls where feasible so the suite proves it bites.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Eluvix,
  addMemoryItem,
  assembleContext,
  chargeManifestToolCall,
  checkToolGrant,
  composeBriefing,
  createInMemoryManifestStore,
  executeSecretaryToolCall,
  getDb,
  intersectManifestWithCredential,
  loadManifestToolCallCounts,
  mintScopeManifest,
  stripMemoryFromMessages,
  type ScopeManifest,
} from '../index.js';
import { handleEluvixMcpPayload } from '../mcp-server.js';

const SCOPES = [
  'chat', 'report', 'calendar', 'reminders', 'delegate', 'domain-write',
  'persona:secretary', 'domain:health', 'domain:family', 'domain:code', 'domain:projects',
];

function jsonRes(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}
const chatOk = () =>
  jsonRes({
    id: 'chatcmpl-test',
    object: 'chat.completion',
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
  });

describe('secretary Greptile #86 regressions', () => {
  let tmpDir: string;
  let prevCfg: string | undefined;
  let prevData: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eluvix-g86-'));
    prevCfg = process.env.XDG_CONFIG_HOME;
    prevData = process.env.XDG_DATA_HOME;
    process.env.XDG_CONFIG_HOME = path.join(tmpDir, 'config');
    process.env.XDG_DATA_HOME = path.join(tmpDir, 'data');
    fs.mkdirSync(process.env.XDG_CONFIG_HOME, { recursive: true });
    fs.mkdirSync(process.env.XDG_DATA_HOME, { recursive: true });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    if (prevCfg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevCfg;
    if (prevData === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevData;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const mint = (scope: string, scopes: string[] = SCOPES, extra: object = {}) =>
    mintScopeManifest({
      identity: { userId: 'josh', scopes },
      scope,
      store: createInMemoryManifestStore(),
      audit: false,
      ...extra,
    }).manifest;

  it('reused manifests are re-intersected with the presenting credential', () => {
    const health = mint('health', ['*']);
    // Narrower key sharing the userId cannot reuse the health manifest.
    expect(() =>
      intersectManifestWithCredential({ manifest: health, scopes: ['chat', 'persona:secretary'] })
    ).toThrow(/domain:health/);
    // Negative control: the granting credential reuses it unchanged.
    const ok = intersectManifestWithCredential({ manifest: health, scopes: SCOPES });
    expect(ok.manifest.readableSources.map((s) => s.source)).toContain('fitdjinn');
    expect(ok.notices).toEqual([]);

    const projects = mint('projects', ['*']);
    const narrowed = intersectManifestWithCredential({
      manifest: projects,
      scopes: ['chat', 'persona:secretary', 'calendar'],
    });
    expect(narrowed.manifest.readableSources.map((s) => s.source)).not.toContain('github');
    expect(narrowed.manifest.callableTools.map((t) => t.tool)).not.toContain('delegate_create');
    expect(narrowed.manifest.callableTools.map((t) => t.tool)).toContain('calendar_list');
    expect(narrowed.manifest.memory.readPartitions).not.toContain('domain:code');
    expect(narrowed.notices.length).toBeGreaterThan(0);
  });

  it('cloud stripping removes <eluvix-context> packets as well as <eluvix-memory>', () => {
    const stripped = stripMemoryFromMessages([
      {
        role: 'system',
        content:
          '<eluvix-context>\n[packet p1] CANARY-CONTEXT-1\n</eluvix-context>\n\nYou are helpful.',
      },
      { role: 'user', content: 'hi' },
    ] as any);
    expect(JSON.stringify(stripped)).not.toContain('CANARY-CONTEXT-1');
    expect(JSON.stringify(stripped)).toContain('You are helpful.');
    // Negative control: ordinary system text survives untouched.
    const kept = stripMemoryFromMessages([{ role: 'system', content: 'plain' }] as any);
    expect(kept[0].content).toBe('plain');
  });

  it('calendar reads apply the source field limit before reaching the model', async () => {
    const event = {
      id: 'e1', title: 'Gym', startsAt: '2026-12-24T10:00:00Z', endsAt: '2026-12-24T11:00:00Z',
      notes: 'CANARY-NOTES', location: 'CANARY-LOC', remoteHref: 'https://example.com/CANARY-HREF',
    };
    const ctx = (manifest: ScopeManifest) =>
      ({
        userId: 'josh', scopes: SCOPES, manifest,
        calendarService: { listEvents: () => [event] },
        getReport: async () => ({}), getBriefing: async () => ({}),
        delegationService: undefined, approvalService: {},
        rememberPreference: async () => ({}),
      }) as any;
    const health = await executeSecretaryToolCall('calendar_list', {}, ctx(mint('health')));
    expect(health.output).toContain('Gym');
    expect(health.output).not.toContain('CANARY-NOTES');
    expect(health.output).not.toContain('CANARY-LOC');
    expect(health.output).not.toContain('CANARY-HREF');
    // Negative control: projects calendar grant has no field limit.
    const projects = await executeSecretaryToolCall('calendar_list', {}, ctx(mint('projects')));
    expect(projects.output).toContain('CANARY-NOTES');
  });

  it('tool budget persists per manifest across turns (atomic charge)', () => {
    const manifest = mint('projects');
    for (let i = 0; i < 5; i++) {
      expect(chargeManifestToolCall(manifest, 'delegate_create').allowed).toBe(true);
    }
    // Sixth call — e.g. on a later request reusing the manifest — denied.
    const denied = chargeManifestToolCall(manifest, 'delegate_create');
    expect(denied.allowed).toBe(false);
    expect(loadManifestToolCallCounts(manifest.id).delegate_create).toBe(5);
    // Total budget also holds.
    const small: ScopeManifest = { ...mint('projects'), budget: { maxToolCalls: 2 } };
    expect(chargeManifestToolCall(small, 'calendar_list').allowed).toBe(true);
    expect(chargeManifestToolCall(small, 'reminders_list').allowed).toBe(true);
    expect(chargeManifestToolCall(small, 'approvals_list').allowed).toBe(false);
  });

  it('read-only autonomy blocks write tools even with approval none', () => {
    const manifest = mint('health', SCOPES, {
      autonomyPerTask: { reminders_create: 'read-only', calendar_list: 'read-only' },
    });
    const write = checkToolGrant(manifest, 'reminders_create');
    expect(write.allowed).toBe(false);
    if (!write.allowed) expect(write.code).toBe('read_only');
    // Negative control: read tools still run under read-only.
    expect(checkToolGrant(manifest, 'calendar_list').allowed).toBe(true);
  });

  it('first packet does not exceed the token budget', async () => {
    const manifest = mint('projects');
    const packet = {
      packetId: 'p1', source: 'memory', scope: 'projects', kind: 'episodic' as const,
      capturedAt: new Date().toISOString(), checkedAt: new Date().toISOString(),
      confidence: 1, sensitivity: 'personal' as const,
      text: 'x'.repeat(4000), citation: 'memory:projects', partition: 'projects',
    };
    const zero = await assembleContext({
      manifest, budgetTokens: 0,
      sources: [{ source: 'memory', partition: 'projects', fetch: async () => [packet] }],
    });
    expect(zero.packets).toEqual([]);
    expect(zero.excluded[0].reason).toBe('budget_exceeded');
    // Negative control: sufficient budget includes it.
    const fits = await assembleContext({
      manifest, budgetTokens: 2000,
      sources: [{ source: 'memory', partition: 'projects', fetch: async () => [packet] }],
    });
    expect(fits.packets).toHaveLength(1);
  });

  it('old memories keep their stored capture date (retention enforced)', async () => {
    addMemoryItem({
      userId: 'josh::scope:health', level: 'L1',
      content: 'Old health codeword is CANARY-OLD-HEALTH. Remember the old health codeword.',
    });
    addMemoryItem({
      userId: 'josh::scope:health', level: 'L1',
      content: 'Fresh health codeword is CANARY-FRESH-HEALTH. Remember the fresh health codeword.',
    });
    getDb()
      .prepare("UPDATE memory_items SET created_at = ? WHERE content LIKE '%CANARY-OLD-HEALTH%'")
      .run(new Date(Date.now() - 400 * 86_400_000).toISOString());
    const captured: string[] = [];
    const router = new Eluvix(
      {
        upstreams: [
          { id: 'local', name: 'Local', type: 'ollama', endpoint: 'http://127.0.0.1:11434', priority: 10, models: ['*'] },
        ],
        memory: { enabled: true, provider: 'builtin', recallBudgetTokens: 2000 },
      } as any,
      { fetch: (async (_u: string, init: any) => { captured.push(String(init?.body ?? '')); return chatOk(); }) as any }
    );
    const res = await router.routeChatCompletion(
      { messages: [{ role: 'user', content: 'What is the health codeword? Tell me every health codeword.' }] },
      { persona: 'secretary', secretaryScope: 'health', scope: { userId: 'josh', scopes: SCOPES } } as any
    );
    expect(res.status).toBe(200);
    const body = captured.join('\n');
    expect(body).not.toContain('CANARY-OLD-HEALTH');
    // Negative control: fresh memory in the same partition is recalled.
    expect(body).toContain('CANARY-FRESH-HEALTH');
  });

  it('shared citations do not replace distinct memory text', async () => {
    const uri = 'viking://shared/source';
    addMemoryItem({ userId: 'josh::scope:projects', level: 'L1', uri, content: 'Alpha project codeword CANARY-ALPHA. Remember the project codeword alpha.' });
    addMemoryItem({ userId: 'josh::scope:projects', level: 'L1', uri, content: 'Beta project codeword CANARY-BETA. Remember the project codeword beta.' });
    const captured: string[] = [];
    const router = new Eluvix(
      {
        upstreams: [
          { id: 'local', name: 'Local', type: 'ollama', endpoint: 'http://127.0.0.1:11434', priority: 10, models: ['*'] },
        ],
        memory: { enabled: true, provider: 'builtin', recallBudgetTokens: 2000 },
      } as any,
      { fetch: (async (_u: string, init: any) => { captured.push(String(init?.body ?? '')); return chatOk(); }) as any }
    );
    const res = await router.routeChatCompletion(
      { messages: [{ role: 'user', content: 'Tell me every project codeword you know.' }] },
      { persona: 'secretary', secretaryScope: 'projects', secretaryTools: 'off', scope: { userId: 'josh', scopes: SCOPES } } as any
    );
    expect(res.status).toBe(200);
    const body = captured.join('\n');
    expect(body).toContain('CANARY-ALPHA');
    expect(body).toContain('CANARY-BETA');
  });

  it('knowledge reads are denied before fetch when the manifest grants no knowledge source', async () => {
    const urls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      urls.push(String(input));
      return jsonRes({ blocks: [] });
    });
    const router = new Eluvix(
      {
        upstreams: [
          { id: 'local', name: 'Local', type: 'ollama', endpoint: 'http://127.0.0.1:11434', priority: 10, models: ['*'] },
        ],
        memory: { enabled: false },
        knowledge: { enabled: true, backend: 'lightrag', endpoint: 'http://127.0.0.1:9621' },
      } as any,
      { fetch: (async () => chatOk()) as any }
    );
    const res = await router.routeChatCompletion(
      { messages: [{ role: 'user', content: 'What do the project docs say?' }] },
      { persona: 'secretary', secretaryScope: 'health', scope: { userId: 'josh', scopes: SCOPES } } as any
    );
    expect(res.status).toBe(200);
    expect(urls.join(' ')).not.toContain('9621');
  });

  it('background shadow copies obey the manifest model ceiling', async () => {
    const urls: string[] = [];
    const router = new Eluvix(
      {
        upstreams: [
          { id: 'local', name: 'Local', type: 'ollama', endpoint: 'http://127.0.0.1:11434', priority: 10, models: ['*'] },
          { id: 'cloud-student', name: 'Cloud', type: 'openai-compatible', endpoint: 'https://93.184.216.34/v1', priority: 20, models: ['*'] },
        ],
        memory: { enabled: false },
        strategy: 'priority',
        switchyard: { strategy: 'priority' },
        cascade: { enabled: false, shadowStudentUpstreamId: 'cloud-student', shadowSampleRate: 1 },
      } as any,
      {
        fetch: (async (url: string) => {
          urls.push(String(url));
          return chatOk();
        }) as any,
      }
    );
    const res = await router.routeChatCompletion(
      { messages: [{ role: 'user', content: 'How is my health?' }] },
      { persona: 'secretary', secretaryScope: 'health', secretaryTools: 'off', scope: { userId: 'josh', scopes: SCOPES } } as any
    );
    expect(res.status).toBe(200);
    await new Promise((r) => setTimeout(r, 60));
    expect(urls.join(' ')).not.toContain('93.184.216.34');
    // Negative control: projects (cloud-allowed) does shadow-copy.
    urls.length = 0;
    const res2 = await router.routeChatCompletion(
      { messages: [{ role: 'user', content: 'Project status?' }] },
      { persona: 'secretary', secretaryScope: 'projects', secretaryTools: 'off', scope: { userId: 'josh', scopes: SCOPES } } as any
    );
    expect(res2.status).toBe(200);
    await new Promise((r) => setTimeout(r, 60));
    expect(urls.join(' ')).toContain('93.184.216.34');
  });

  it('excluded briefing text does not appear in the returned briefing', async () => {
    const manifest = mint('projects');
    const report = {
      generatedAt: new Date().toISOString(),
      spokenSummary: `CANARY-BRIEFING ${'x'.repeat(2000)}`,
      sections: [{ id: 's', headline: 'CANARY-BRIEFING-SECTION', items: [] }],
      needsUser: ['CANARY-BRIEFING-NEEDS'],
    } as any;
    const briefing = await composeBriefing({ manifest, progressReport: report, budgetTokens: 1 });
    const json = JSON.stringify(briefing);
    expect(json).not.toContain('CANARY-BRIEFING');
    expect(briefing.report).toBeUndefined();
    // Negative control: with budget, the section is present.
    const fits = await composeBriefing({ manifest, progressReport: report, budgetTokens: 100_000 });
    expect(JSON.stringify(fits)).toContain('CANARY-BRIEFING');
  });

  it('MCP secretary gate restricts callers by their proved scopes', async () => {
    const router = new Eluvix({ upstreams: [] } as any, { fetch: (async () => chatOk()) as any });
    const denied = (await handleEluvixMcpPayload(
      {
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: {
          name: 'eluvix_secretary_calendar',
          arguments: { action: 'create', title: 'CANARY-MCP', startsAt: '2026-12-25T10:00:00Z' },
        },
      },
      { router, config: { upstreams: [] } as any, scope: { userId: 'josh', origin: 'client', scopes: ['mcp'] } }
    )) as any;
    expect(denied?.result?.isError).toBe(true);
    // Negative control: a fully-scoped caller passes the gate.
    const allowed = (await handleEluvixMcpPayload(
      {
        jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: {
          name: 'eluvix_secretary_calendar',
          arguments: { action: 'create', title: 'Dentist', startsAt: '2026-12-25T10:00:00Z' },
        },
      },
      { router, config: { upstreams: [] } as any, scope: { userId: 'josh', origin: 'client', scopes: SCOPES } }
    )) as any;
    expect(allowed?.result?.isError).not.toBe(true);
  });
});
