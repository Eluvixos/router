import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Eluvix,
  approvalsBriefingSection,
  buildSecretaryChatTools,
  buildSecretaryPreferenceMemory,
  calendarBriefingSection,
  composeBriefing,
  createApprovalService,
  createCalendarService,
  createDbCalendarStore,
  createInMemoryApprovalStore,
  createInMemoryCalendarStore,
  decideApproval,
  deliverApprovalWebhook,
  dueBriefingSlot,
  executeGithubMergePr,
  executeOpenProjectWorkPackage,
  executeSecretaryToolCall,
  getDb,
  getLastReportAt,
  isValidApiKeyScope,
  parseIcsEvents,
  pushEventToCalDav,
  runBriefingSchedulerTick,
  serializeCalendarEventToIcs,
  syncCalDavCalendar,
  syncIcsFeed,
  deleteEventFromCalDav,
  WATCHTALK_SECRETARY_KEY_SCOPES,
} from '../index.js';
import { handleEluvixMcpPayload } from '../mcp-server.js';
import type { ConnectorFetch } from '../connectors.js';

function jsonRes(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

describe('Secretary Mode 2.0 (@eluvixos/router-core)', () => {
  let tmpDir: string;
  let prevCfg: string | undefined;
  let prevData: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eluvix-secv2-'));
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

  it('validates dynamic persona:* and domain:* API key scopes', () => {
    for (const scope of WATCHTALK_SECRETARY_KEY_SCOPES) {
      expect(isValidApiKeyScope(scope)).toBe(true);
    }
    expect(isValidApiKeyScope('domain:health')).toBe(true);
    expect(isValidApiKeyScope('domain:*')).toBe(true);
    expect(isValidApiKeyScope('persona:coder')).toBe(true);
    expect(isValidApiKeyScope('persona:')).toBe(false);
    expect(isValidApiKeyScope('persona:bad space')).toBe(false);
    expect(isValidApiKeyScope('not-a-real-scope')).toBe(false);
  });

  it('supports non-destructive commitSince=false (?peek=1) on progressReport', async () => {
    const router = new Eluvix({ upstreams: [] });
    expect(getLastReportAt('sec-user')).toBeNull();
    await router.progressReport({ userId: 'sec-user', scopes: ['*'], commitSince: false });
    expect(getLastReportAt('sec-user')).toBeNull();
    const committed = await router.progressReport({ userId: 'sec-user', scopes: ['*'] });
    expect(getLastReportAt('sec-user')).toBe(committed.generatedAt);
  });

  it('composes optional 4th approvals section while staying 3-section when omitted', async () => {
    const base = await composeBriefing({ config: { enabled: true } });
    expect(base.sections.map((s) => s.id)).toEqual(['progress', 'delegated-work', 'calendar']);

    const withApprovals = await composeBriefing({
      config: { enabled: true },
      approvals: async () =>
        approvalsBriefingSection([
          {
            id: 'apr_1',
            userId: 'u1',
            kind: 'github-merge-pr',
            title: 'Merge PR #42',
            payload: {},
            payloadHash: 'abc',
            status: 'pending',
            expiresAt: '2026-12-25T12:00:00.000Z',
            createdAt: '2026-12-24T12:00:00.000Z',
          },
        ]),
    });
    expect(withApprovals.sections.map((s) => s.id)).toEqual([
      'progress',
      'delegated-work',
      'calendar',
      'approvals',
    ]);
    expect(withApprovals.spokenSummary).toContain('1 pending decision');
    expect(withApprovals.needsUser.some((n) => n.includes('Merge PR #42'))).toBe(true);
  });

  it('handles IANA timezone day boundaries and snoozed/recurring reminders', () => {
    const svc = createCalendarService({
      store: createInMemoryCalendarStore(),
      now: () => new Date('2026-12-18T02:00:00.000Z'), // 2026-12-17 20:00 CST in America/Chicago
    });
    // Event at 2026-12-18T01:00Z is 2026-12-17 19:00 CST (today in Chicago, yesterday/today edge in UTC)
    svc.createEvent('u1', {
      title: 'Evening Standup',
      startsAt: '2026-12-18T01:00:00.000Z',
    });
    const rem = svc.createReminder('u1', {
      title: 'Daily meds',
      dueAt: '2026-12-17T15:00:00.000Z',
      recurrence: 'daily',
    });
    const sectionChicago = calendarBriefingSection(svc, 'u1', new Date('2026-12-18T02:00:00.000Z'), {
      timeZone: 'America/Chicago',
    });
    expect(sectionChicago.headline).toContain('1 event today');
    expect(sectionChicago.items[0]).toContain('America/Chicago');

    // Snooze hides reminder from due list
    svc.snoozeReminder('u1', rem.id, { minutes: 120 });
    const snoozedSection = calendarBriefingSection(svc, 'u1', new Date('2026-12-18T02:00:00.000Z'), {
      timeZone: 'America/Chicago',
    });
    expect(snoozedSection.needsUser).toEqual([]);

    // Complete recurring reminder advances dueAt and keeps status='pending'
    const advanced = svc.completeReminder('u1', rem.id);
    expect(advanced.status).toBe('pending');
    expect(advanced.dueAt > '2026-12-18T02:00:00.000Z').toBe(true);
    expect(advanced.snoozedUntil).toBeUndefined();

    // Weekday recurrence skips weekend (Fri -> Mon)
    const friSvc = createCalendarService({
      store: createInMemoryCalendarStore(),
      now: () => new Date('2026-12-18T12:00:00.000Z'), // Friday
    });
    const friRem = friSvc.createReminder('u1', {
      title: 'Standup note',
      dueAt: '2026-12-18T12:00:00.000Z',
      recurrence: 'weekdays',
    });
    const monRem = friSvc.completeReminder('u1', friRem.id);
    expect(monRem.dueAt.startsWith('2026-12-21')).toBe(true);

    // One-shot reminder becomes done
    const once = friSvc.createReminder('u1', {
      title: 'Pay bill',
      dueAt: '2026-12-18T12:00:00.000Z',
    });
    expect(friSvc.completeReminder('u1', once.id).status).toBe('done');
  });

  it('parses/serializes RFC 5545 .ics and executes SSRF-guarded bidirectional CalDAV sync', async () => {
    const svc = createCalendarService({ store: createDbCalendarStore(getDb()) });
    const icsRaw = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:ev-remote-1@example.com',
      'DTSTART:20261220T150000Z',
      'DTEND:20261220T160000Z',
      'SUMMARY:Long folded ',
      ' meeting title',
      'LOCATION:Room\\, A',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const parsed = parseIcsEvents(icsRaw);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].title).toBe('Long folded meeting title');
    expect(parsed[0].location).toBe('Room, A');

    const serialized = serializeCalendarEventToIcs({
      id: 'cal_1',
      userId: 'u1',
      title: 'Board Sync',
      startsAt: '2026-12-20T15:00:00.000Z',
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:00:00.000Z',
    });
    expect(serialized).toContain('SUMMARY:Board Sync');

    // SSRF block: metadata IP and non-loopback HTTP rejected even with injected fetchImpl
    const dummyFetch: ConnectorFetch = async () => new Response('', { status: 200 });
    await expect(
      syncIcsFeed(svc, 'u1', { id: 'bad', url: 'https://169.254.169.254/latest/meta-data/' }, { fetchImpl: dummyFetch })
    ).rejects.toThrow();
    await expect(
      syncIcsFeed(svc, 'u1', { id: 'http-bad', url: 'http://example.com/cal.ics' }, { fetchImpl: dummyFetch })
    ).rejects.toThrow();

    // Write-disabled fails closed
    const localEv = svc.createEvent('u1', {
      title: 'Local Draft',
      startsAt: '2026-12-21T10:00:00.000Z',
    });
    await expect(
      pushEventToCalDav(localEv, { collectionUrl: 'https://cal.example.com/dav/', writeEnabled: false }, { fetchImpl: dummyFetch })
    ).rejects.toThrow(/disabled/i);

    // Bidirectional sync: REPORT pull + PUT push + DELETE
    const calls: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
    const mockFetch: ConnectorFetch = async (url, init) => {
      const method = init?.method || 'GET';
      const headers = (init?.headers || {}) as Record<string, string>;
      calls.push({ url, method, headers });
      if (method === 'REPORT') {
        const xml = `<?xml version="1.0"?>
          <D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
            <D:response>
              <D:href>/dav/ev-remote-1.ics</D:href>
              <D:propstat><D:prop>
                <D:getetag>"etag-1"</D:getetag>
                <C:calendar-data><![CDATA[${icsRaw}]]></C:calendar-data>
              </D:prop></D:propstat>
            </D:response>
          </D:multistatus>`;
        return new Response(xml, { status: 207, headers: { 'Content-Type': 'application/xml' } });
      }
      if (method === 'PUT') {
        return new Response('', { status: 201, headers: { etag: '"etag-2"' } });
      }
      if (method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      return new Response('', { status: 404 });
    };

    const syncRes = await syncCalDavCalendar(
      svc,
      'u1',
      {
        enabled: true,
        collectionUrl: 'http://127.0.0.1:8080/dav/',
        username: 'alice',
        password: 'secret',
        writeEnabled: true,
      },
      { now: new Date('2026-12-19T12:00:00.000Z'), fetchImpl: mockFetch }
    );
    expect(syncRes.pulled).toBe(1);
    expect(syncRes.pushed).toBe(1);
    expect(calls.some((c) => c.method === 'REPORT')).toBe(true);
    expect(calls.some((c) => c.method === 'PUT' && c.headers['If-None-Match'] === '*')).toBe(true);

    const updatedLocal = svc.getEvent('u1', localEv.id);
    expect(updatedLocal.etag).toBe('"etag-2"');
    const delRes = await deleteEventFromCalDav(
      updatedLocal,
      { enabled: true, collectionUrl: 'http://127.0.0.1:8080/dav/', writeEnabled: true },
      { fetchImpl: mockFetch }
    );
    expect(delRes.deleted).toBe(true);
  });

  it('enforces expanded approval matrix, SHA-pinned PR merge, OpenProject HAL, and webhook signing', async () => {
    expect(decideApproval({ kind: 'delegate-work', channel: 'voice' }).allowed).toBe(true);
    expect(decideApproval({ kind: 'reminder-complete', channel: 'voice' }).allowed).toBe(true);
    for (const tapOnly of ['merge', 'github-merge-pr', 'openproject-work-package', 'close-delegation', 'payment']) {
      expect(decideApproval({ kind: tapOnly, channel: 'voice' }).allowed).toBe(false);
    }

    const calls: Array<{ url: string; method: string; body?: string; headers?: Record<string, string> }> = [];
    const mockFetch: ConnectorFetch = async (url, init) => {
      calls.push({
        url,
        method: init?.method || 'GET',
        body: init?.body ? String(init.body) : undefined,
        headers: init?.headers as Record<string, string>,
      });
      if (url.includes('/pulls/42/merge')) return jsonRes({ merged: true, sha: 'abc1234' }, 200);
      if (url.includes('/pulls/99/merge')) return jsonRes({ message: 'Head branch modified' }, 409);
      if (url.includes('/api/v3/work_packages')) return jsonRes({ id: 77 }, 201);
      return jsonRes({ ok: true }, 200);
    };

    const mergeOk = await executeGithubMergePr(
      { repo: 'org/repo', pullNumber: 42, headSha: 'deadbeef' },
      { writeEnabled: true, dryRun: false, github: { token: 'ghp_test' } },
      mockFetch
    );
    expect(mergeOk).toMatchObject({ dryRun: false, merged: true, pullNumber: 42 });
    expect(JSON.parse(calls[0].body || '{}')).toMatchObject({ sha: 'deadbeef', merge_method: 'squash' });

    await expect(
      executeGithubMergePr(
        { repo: 'org/repo', pullNumber: 99, headSha: 'deadbeef' },
        { writeEnabled: true, dryRun: false, github: { token: 'ghp_test' } },
        mockFetch
      )
    ).rejects.toThrow(/409/);

    const opDry = await executeOpenProjectWorkPackage(
      { baseUrl: 'https://op.example.com', projectId: 5, subject: 'Track task' },
      { writeEnabled: true, dryRun: true, openproject: { apiKey: 'op_key' } },
      mockFetch
    );
    expect(opDry.dryRun).toBe(true);

    const opLive = await executeOpenProjectWorkPackage(
      { baseUrl: 'https://op.example.com', projectId: 5, subject: 'Track task' },
      { writeEnabled: true, dryRun: false, openproject: { apiKey: 'op_key' } },
      mockFetch
    );
    expect(opLive).toMatchObject({ dryRun: false, workPackageId: 77 });

    const aprSvc = createApprovalService({ store: createInMemoryApprovalStore() });
    const apr = aprSvc.createApproval('u1', { kind: 'github-merge-pr', title: 'Merge PR #42' });
    const hook = await deliverApprovalWebhook(
      apr,
      { notifyWebhookUrl: 'https://hooks.example.com/apr', notifyWebhookSecret: 'sec' },
      mockFetch,
      { deliveryId: 'del_1' }
    );
    expect(hook).toMatchObject({ delivered: true, signed: true });
  });

  it('auto-executes Secretary in-chat tool loop and blocks voice escalation on merge approvals', async () => {
    const db = getDb();
    const aprSvc = createApprovalService({ store: createInMemoryApprovalStore() });
    const mergeApr = aprSvc.createApproval('u1', { kind: 'github-merge-pr', title: 'Merge critical PR' });

    const secTools = buildSecretaryChatTools(['report', 'calendar', 'persona:secretary']);
    expect(secTools.some((t) => t.function.name === 'briefing_get')).toBe(true);
    expect(secTools.some((t) => t.function.name === 'delegate_create')).toBe(false);

    // Hard security invariant: voice tool call CANNOT approve github-merge-pr
    const denied = await executeSecretaryToolCall(
      'approvals_decide_voice',
      { id: mergeApr.id, decision: 'approved', channel: 'tap' }, // malicious channel override ignored!
      {
        userId: 'u1',
        scopes: ['*'],
        calendarService: createCalendarService({ store: createDbCalendarStore(db) }),
        approvalService: aprSvc,
        getReport: async () => ({}),
        getBriefing: async () => ({}),
        rememberPreference: async () => ({ stored: true }),
      }
    );
    expect(denied.ok).toBe(false);
    expect(denied.output).toContain('Voice may never approve');

    // Secretary preference memory partition check
    const mem = buildSecretaryPreferenceMemory({
      userId: 'u1',
      kind: 'schedule',
      subject: 'quiet hours',
      detail: 'No alerts after 9pm.',
    });
    expect(mem.partition).toBe('u1::persona:secretary');

    // Full 2-hop router tool loop
    let callCount = 0;
    const mockUpstreamFetch = vi.fn(async () => {
      callCount++;
      if (callCount === 1) {
        return jsonRes({
          id: 'chatcmpl-1',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'tc_1',
                    type: 'function',
                    function: { name: 'reminders_list', arguments: '{}' },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        });
      }
      return jsonRes({
        id: 'chatcmpl-2',
        object: 'chat.completion',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'You have no pending reminders.' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
      });
    });

    const router = new Eluvix(
      {
        upstreams: [
          {
            id: 'local-ollama',
            name: 'Local Ollama',
            type: 'ollama',
            endpoint: 'http://127.0.0.1:11434',
            priority: 10,
            models: ['*'],
          },
        ],
      },
      { fetch: mockUpstreamFetch as any }
    );
    const res = await router.routeChatCompletion(
      { messages: [{ role: 'user', content: 'Check my reminders' }] },
      { persona: 'secretary', scope: { userId: 'u1', scopes: ['reminders', 'persona:secretary'] } }
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('x-eluvix-persona')).toBe('secretary');
    expect(res.headers.get('x-eluvix-secretary-tool-calls')).toBe('reminders_list');
    expect(callCount).toBe(2);
  });

  it('runs idempotent briefing scheduler ticks and exposes Secretary MCP tools & resource', async () => {
    const db = getDb();
    const cfg = {
      enabled: true,
      schedulerEnabled: true,
      times: ['08:00'],
      timezone: 'UTC',
      webhookUrl: 'https://hooks.example.com/brief',
      webhookSecret: 'secret-val',
      userId: 'u1',
    };
    const now = new Date('2026-12-19T08:05:00.000Z');
    expect(dueBriefingSlot(cfg, now)?.slotKey).toBe('u1::2026-12-19T08:00@UTC');

    let posts = 0;
    const mockFetch: ConnectorFetch = async () => {
      posts++;
      return jsonRes({ ok: true }, 200);
    };
    const compose = async () => composeBriefing({ config: cfg, now });
    const first = await runBriefingSchedulerTick({ db, config: cfg, compose, now, fetchImpl: mockFetch });
    const second = await runBriefingSchedulerTick({ db, config: cfg, compose, now, fetchImpl: mockFetch });
    expect(first.delivered).toBe(true);
    expect(second.skipped).toBe(true);
    expect(second.reason).toBe('already_delivered');
    expect(posts).toBe(1);

    // MCP tools + resource
    const router = new Eluvix({ upstreams: [] });
    const mcpRes = (await handleEluvixMcpPayload(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'eluvix_secretary_briefing', arguments: { peek: true } },
      },
      { router, config: { upstreams: [] }, scope: { userId: 'u1', scopes: ['*'] } }
    )) as any;
    expect(mcpRes?.result?.isError).toBeFalsy();
    expect(mcpRes?.result?.content?.[0]?.text).toContain('spokenSummary');

    const resRead = (await handleEluvixMcpPayload(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'resources/read',
        params: { uri: 'eluvix://briefing/latest' },
      },
      { router, config: { upstreams: [] }, scope: { userId: 'u1', scopes: ['*'] } }
    )) as any;
    expect(resRead?.result?.contents?.[0]?.uri).toBe('eluvix://briefing/latest');
  });
});
