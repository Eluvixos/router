import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Eluvix,
  calendarBriefingSection,
  createCalendarService,
  createInMemoryApprovalStore,
  createApprovalService,
  createInMemoryCalendarStore,
  detectCalendarConflicts,
  ELUVIX_MCP_TOOLS,
  executeSecretaryToolCall,
  findFreeCalendarSlots,
  getDb,
  getSecretaryMemoryCore,
  handleEluvixMcpPayload,
  mintScopeManifest,
  runSecretaryMaintenanceTick,
  WATCHTALK_SECRETARY_KEY_SCOPES,
} from '../index.js';

describe('Secretary Mode Phase 1c & Smart Calendar', () => {
  let tmpConfig: string;
  let tmpData: string;
  let prevConfig: string | undefined;
  let prevData: string | undefined;

  beforeEach(() => {
    prevConfig = process.env.XDG_CONFIG_HOME;
    prevData = process.env.XDG_DATA_HOME;
    tmpConfig = fs.mkdtempSync(path.join(os.tmpdir(), 'elx-p1c-cfg-'));
    tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'elx-p1c-data-'));
    process.env.XDG_CONFIG_HOME = tmpConfig;
    process.env.XDG_DATA_HOME = tmpData;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevConfig === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevConfig;
    if (prevData === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevData;
    fs.rmSync(tmpConfig, { recursive: true, force: true });
    fs.rmSync(tmpData, { recursive: true, force: true });
  });

  it('detects overlapping calendar conflicts while ignoring back-to-back events', () => {
    const svc = createCalendarService({ store: createInMemoryCalendarStore() });
    svc.createEvent('u1', {
      title: 'Design Review',
      startsAt: '2026-12-25T14:00:00.000Z',
      endsAt: '2026-12-25T15:00:00.000Z',
    });
    svc.createEvent('u1', {
      title: 'Sync Call',
      startsAt: '2026-12-25T14:30:00.000Z', // defaults to 30m -> ends 15:00
    });
    svc.createEvent('u1', {
      title: 'Back-to-Back',
      startsAt: '2026-12-25T15:00:00.000Z',
      endsAt: '2026-12-25T15:30:00.000Z',
    });

    const events = svc.listEvents('u1');
    const conflicts = detectCalendarConflicts(events);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].eventA.title).toBe('Design Review');
    expect(conflicts[0].eventB.title).toBe('Sync Call');
    expect(conflicts[0].overlapMinutes).toBe(30);

    const section = calendarBriefingSection(svc, 'u1', new Date('2026-12-25T12:00:00.000Z'), {
      timeZone: 'UTC',
    });
    expect(section.headline).toContain('1 conflict.');
    expect(section.items.some((i) => i.startsWith('Conflict: Design Review overlaps Sync Call'))).toBe(true);
    expect(section.needsUser.some((i) => i.includes('Calendar conflict:'))).toBe(true);
    expect(section.conflicts).toHaveLength(1);
  });

  it('finds free contiguous workday slots and projects health manifest fields', async () => {
    const svc = createCalendarService({ store: createInMemoryCalendarStore() });
    svc.createEvent('u1', {
      title: 'Morning Block',
      startsAt: '2026-12-25T09:00:00.000Z',
      endsAt: '2026-12-25T11:00:00.000Z',
      location: 'Downtown Clinic Room 4',
      notes: 'Private medical appointment note',
    });
    svc.createEvent('u1', {
      title: 'Overlapping Check-in',
      startsAt: '2026-12-25T10:30:00.000Z',
      endsAt: '2026-12-25T11:30:00.000Z',
      location: 'Private Office',
    });

    const slots = findFreeCalendarSlots(svc, 'u1', {
      from: '2026-12-25T08:00:00.000Z',
      to: '2026-12-25T18:00:00.000Z',
      durationMinutes: 60,
      timeZone: 'UTC',
      now: new Date('2026-12-25T08:00:00.000Z'),
    });
    expect(slots.length).toBeGreaterThanOrEqual(1);
    expect(slots[0].startsAt).toBe('2026-12-25T11:30:00.000Z');
    expect(slots[0].endsAt).toBe('2026-12-25T17:00:00.000Z');

    const healthManifest = mintScopeManifest({
      identity: { userId: 'u1', scopes: ['chat', 'calendar', 'persona:secretary', 'domain:health'] },
      scope: 'health',
      signingKey: 'test-signing-key-32-chars-minimum!!',
    }).manifest;

    const toolRes = await executeSecretaryToolCall(
      'calendar_find_free_slots',
      { from: '2026-12-25T08:00:00.000Z', to: '2026-12-25T18:00:00.000Z', durationMinutes: 30, timezone: 'UTC' },
      {
        userId: 'u1',
        scopes: [...WATCHTALK_SECRETARY_KEY_SCOPES, 'domain:health'],
        manifest: healthManifest,
        getReport: async () => ({}),
        getBriefing: async () => ({}),
        calendarService: svc,
        approvalService: createApprovalService({ store: createInMemoryApprovalStore() }),
        rememberPreference: async () => ({}),
      }
    );
    expect(toolRes.ok).toBe(true);
    expect(toolRes.output).not.toContain('Downtown Clinic Room 4');
    expect(toolRes.output).not.toContain('Private medical appointment note');
    const parsed = JSON.parse(toolRes.output);
    expect(parsed.result.conflicts).toHaveLength(1);
    expect(parsed.result.conflicts[0].eventA.title).toBe('Morning Block');
  });

  it('keeps ELUVIX_MCP_TOOLS at 22 while supporting conflicts & free_slots actions', async () => {
    expect(ELUVIX_MCP_TOOLS).toHaveLength(22);
    const router = new Eluvix({
      upstreams: [{ id: 'mock', name: 'Mock', type: 'ollama', endpoint: 'http://127.0.0.1:11434', models: ['*'], priority: 1 }],
    });
    const res = await handleEluvixMcpPayload(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'eluvix_secretary_calendar', arguments: { action: 'conflicts' } },
      },
      { router, config: router.getConfig(), scope: { userId: 'default', scopes: ['*'] } }
    );
    expect(res).toBeTruthy();
    const payload = JSON.parse((res as any).result.content[0].text);
    expect(Array.isArray(payload.conflicts)).toBe(true);
  });

  it('runs idempotent briefing, scheduled debrief webhook, and daily retention ticks', async () => {
    const db = getDb();
    const core = getSecretaryMemoryCore({ db, audit: false });
    const now = new Date('2026-12-25T14:00:00.000Z');
    const enq = core.enqueueDebrief({
      ownerId: 'u_tick',
      scope: 'personal',
      kind: 'ambiguity',
      question: 'Was the 2pm sync moved?',
      scheduledFor: '2026-12-25T13:30:00.000Z',
    });
    expect(enq.created).toBe(true);

    const mockFetch = vi.fn(async (_input: string, _init?: Record<string, any>) => new Response('ok', { status: 200 }));
    const cfg = {
      enabled: true,
      schedulerEnabled: true,
      times: ['14:00'],
      timezone: 'UTC',
      webhookUrl: 'http://127.0.0.1:9999/hook',
      webhookSecret: 'test-webhook-secret',
    };

    const first = await runSecretaryMaintenanceTick({
      db,
      briefingsConfig: cfg,
      memoryConfig: { autoRetentionEnabled: true },
      memoryCore: core,
      ownerId: 'u_tick',
      now,
      fetchImpl: mockFetch,
      composeBriefingForUser: async () => ({
        generatedAt: now.toISOString(),
        persona: 'secretary',
        enabled: true,
        nextScheduledAt: null,
        sections: [],
        spokenSummary: 'All clear.',
        needsUser: [],
      }),
    });
    expect(first.briefing.delivered).toBe(true);
    expect(first.debrief.surfaced).toBe(true);
    expect(first.debrief.webhookDelivered).toBe(true);
    expect(first.retention.ran).toBe(true);

    // Verify signed debrief.due event was emitted
    const debriefCall = mockFetch.mock.calls.find(
      (c) => (c[1]?.headers as Record<string, string>)?.['X-Eluvix-Event'] === 'debrief.due'
    );
    expect(debriefCall).toBeTruthy();
    expect((debriefCall?.[1]?.headers as Record<string, string>)?.['X-Eluvix-Signature']).toMatch(/^sha256=/);

    // Second tick at same instant is strictly idempotent
    const second = await runSecretaryMaintenanceTick({
      db,
      briefingsConfig: cfg,
      memoryConfig: { autoRetentionEnabled: true },
      memoryCore: core,
      ownerId: 'u_tick',
      now,
      fetchImpl: mockFetch,
      composeBriefingForUser: async () => ({
        generatedAt: now.toISOString(),
        persona: 'secretary',
        enabled: true,
        nextScheduledAt: null,
        sections: [],
        spokenSummary: 'All clear.',
        needsUser: [],
      }),
    });
    expect(second.briefing.skipped).toBe(true);
    expect(second.briefing.reason).toBe('already_delivered');
    expect(second.debrief.surfaced).toBe(false);
    expect(second.debrief.reason).toBe('already_surfaced');
    expect(second.retention.ran).toBe(false);
    expect(second.retention.reason).toBe('already_ran_today');
    expect(mockFetch).toHaveBeenCalledTimes(2); // 1 briefing.ready + 1 debrief.due
  });
});
