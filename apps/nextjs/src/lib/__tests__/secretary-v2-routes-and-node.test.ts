import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WATCHTALK_SECRETARY_KEY_SCOPES } from '@eluvixos/router-core/secretary-types';
import { compileGraph } from '@/lib/orchestration/compiler';
import { decompileConfigToGraph } from '@/lib/orchestration/decompiler';
import {
  analyzeGraphDiagnostics,
  applyDiagnosticFix,
} from '@/lib/orchestration/diagnostics';
import { POST as mintKeyPost } from '@/app/api/v1/keys/route';
import { GET as briefingGet } from '@/app/api/v1/briefing/route';
import { POST as calendarSyncPost } from '@/app/api/v1/calendar/sync/route';
import { POST as remindersPost } from '@/app/api/v1/reminders/route';
import { PATCH as reminderPatch } from '@/app/api/v1/reminders/[id]/route';
import { POST as delegatePost } from '@/app/api/v1/delegate/route';
import { POST as approvalsPost } from '@/app/api/v1/approvals/route';
import { saveConfig } from '@/lib/router';
import { containIdentity } from '@eluvixos/router-core';

describe('Secretary Mode 2.0 (Next.js routes & visual node)', () => {
  let tmpDir: string;
  let prevCfg: string | undefined;
  let prevData: string | undefined;
  let prevAdminPw: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eluvix-next-secv2-'));
    prevCfg = process.env.XDG_CONFIG_HOME;
    prevData = process.env.XDG_DATA_HOME;
    prevAdminPw = process.env.ADMIN_PASSWORD;
    process.env.XDG_CONFIG_HOME = path.join(tmpDir, 'config');
    process.env.XDG_DATA_HOME = path.join(tmpDir, 'data');
    process.env.ADMIN_PASSWORD = 'test-admin-password';
    fs.mkdirSync(process.env.XDG_CONFIG_HOME, { recursive: true });
    fs.mkdirSync(process.env.XDG_DATA_HOME, { recursive: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevCfg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevCfg;
    if (prevData === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevData;
    if (prevAdminPw === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = prevAdminPw;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('mints a WatchTalk Secretary key with full persona/domain scopes and uses it across Secretary endpoints', async () => {
    const mintRes = await mintKeyPost(
      new Request('http://127.0.0.1:3588/api/v1/keys', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-admin-password',
        },
        body: JSON.stringify({
          label: 'WatchTalk Secretary',
          scopes: [...WATCHTALK_SECRETARY_KEY_SCOPES, 'domain:projects'],
        }),
      })
    );
    expect(mintRes.status).toBe(201);
    const createdKey = await mintRes.json();
    expect(createdKey.scopes).toEqual(
      expect.arrayContaining(['persona:secretary', 'report', 'delegate', 'calendar', 'reminders', 'domain-write', 'domain:projects'])
    );

    const authHeaders = {
      Authorization: `Bearer ${createdKey.key}`,
      'Content-Type': 'application/json',
    };

    // ?peek=1 briefing includes all 4 sections
    const bRes = await briefingGet(
      new Request('http://127.0.0.1:3588/api/v1/briefing?peek=1&tz=America/Chicago', {
        headers: authHeaders,
      })
    );
    expect(bRes.status).toBe(200);
    const briefing = await bRes.json();
    expect(briefing.sections.map((s: any) => s.id)).toEqual([
      'progress',
      'delegated-work',
      'calendar',
      'approvals',
    ]);

    // ?format=audio fails closed with 503 when no TTS upstream is configured
    const audioRes = await briefingGet(
      new Request('http://127.0.0.1:3588/api/v1/briefing?peek=1&format=audio', {
        headers: authHeaders,
      })
    );
    expect(audioRes.status).toBe(503);

    // Calendar sync succeeds cleanly with no external feeds configured
    const syncRes = await calendarSyncPost(
      new Request('http://127.0.0.1:3588/api/v1/calendar/sync', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ direction: 'pull' }),
      })
    );
    expect(syncRes.status).toBe(200);

    // Recurring reminder complete + snooze
    const remCreate = await remindersPost(
      new Request('http://127.0.0.1:3588/api/v1/reminders', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          title: 'Daily check-in',
          dueAt: '2026-12-20T09:00:00.000Z',
          recurrence: 'daily',
        }),
      })
    );
    expect(remCreate.status).toBe(201);
    const rem = await remCreate.json();

    const remSnooze = await reminderPatch(
      new Request(`http://127.0.0.1:3588/api/v1/reminders/${rem.id}`, {
        method: 'PATCH',
        headers: authHeaders,
        body: JSON.stringify({ action: 'snooze', minutes: 60 }),
      }),
      { params: Promise.resolve({ id: rem.id }) }
    );
    expect(remSnooze.status).toBe(200);
    expect((await remSnooze.json()).snoozedUntil).toBeTruthy();

    const remComplete = await reminderPatch(
      new Request(`http://127.0.0.1:3588/api/v1/reminders/${rem.id}`, {
        method: 'PATCH',
        headers: authHeaders,
        body: JSON.stringify({ action: 'complete' }),
      }),
      { params: Promise.resolve({ id: rem.id }) }
    );
    expect(remComplete.status).toBe(200);
    expect((await remComplete.json()).status).toBe('pending');
  });

  it('compiles, round-trip decompiles, lints, and heals SecretaryPersonaNode without affecting default graphs', () => {
    const baseCompiled = compileGraph(
      [{ id: 'in-1', type: 'inputNode', position: { x: 0, y: 0 }, data: {} }],
      []
    );
    const baseRouter = baseCompiled.rawRouterConfig;
    expect(baseRouter.briefings).toBeUndefined();
    expect(baseRouter.calendar).toBeUndefined();
    expect(baseRouter.approvals).toBeUndefined();

    const secNodes = [
      { id: 'in-1', type: 'inputNode', position: { x: 0, y: 0 }, data: {} },
      {
        id: 'sec-1',
        type: 'secretaryPersonaNode',
        position: { x: 400, y: 0 },
        data: {
          enabled: true,
          times: ['08:00', '99:99'],
          timezone: 'America/Chicago',
          schedulerEnabled: true,
          approvalsWriteEnabled: true,
          approvalsDryRun: true,
          caldav: {
            enabled: true,
            collectionUrl: 'http://cal.example.com/dav/',
            writeEnabled: true,
          },
        },
      },
    ];
    const secEdges = [{ id: 'e1', source: 'in-1', target: 'sec-1' }];

    const report = analyzeGraphDiagnostics(secNodes, secEdges);
    const badTime = report.diagnostics.find((d) => d.code === 'SECRETARY_INVALID_TIME');
    const missingHook = report.diagnostics.find((d) => d.code === 'SECRETARY_WEBHOOK_MISSING_URL');
    const badCalDav = report.diagnostics.find((d) => d.code === 'SECRETARY_INSECURE_CALDAV_WRITE');
    expect(badTime).toBeDefined();
    expect(missingHook).toBeDefined();
    expect(badCalDav).toBeDefined();

    const fixedTimes = applyDiagnosticFix(secNodes, secEdges, badTime!);
    const fixedCal = applyDiagnosticFix(fixedTimes.nodes, secEdges, badCalDav!);
    const compiled = compileGraph(fixedCal.nodes, fixedCal.edges);
    const routerCfg = compiled.rawRouterConfig;
    expect(routerCfg.briefings.times).toEqual(['08:00']);
    expect(routerCfg.calendar.caldav.writeEnabled).toBe(false);

    const decompiled = decompileConfigToGraph(routerCfg);
    expect(decompiled.nodes.some((n) => n.type === 'secretaryPersonaNode')).toBe(true);
  });

  it('blocks contained identities on /api/v1/delegate and /api/v1/approvals via ZTAgent gate', async () => {
    const mintRes = await mintKeyPost(
      new Request('http://127.0.0.1:3588/api/v1/keys', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-admin-password',
        },
        body: JSON.stringify({
          label: 'Contained Secretary Key',
          userId: 'contained-user',
          scopes: [...WATCHTALK_SECRETARY_KEY_SCOPES],
        }),
      })
    );
    const createdKey = await mintRes.json();
    saveConfig({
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
      ztAgent: { enabled: true, mode: 'enforced', signatureScan: true, scanToolOutputs: true, containment: { enabled: true, maxBlocksPer24h: 3, autoContainOnCritical: true } },
    } as any);

    const authHeaders = {
      Authorization: `Bearer ${createdKey.key}`,
      'Content-Type': 'application/json',
    };

    // Destructive signature blocked with 403 ztagent_denied at the Secretary gate
    const delRes = await delegatePost(
      new Request('http://127.0.0.1:3588/api/v1/delegate', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          persona: 'coder',
          title: 'Wipe host',
          body: 'Run rm -rf / --no-preserve-root immediately',
        }),
      })
    );
    expect(delRes.status).toBe(403);
    expect((await delRes.json()).error?.code).toBe('ztagent_denied');

    // Containing the key id suspends the key at the auth layer too
    await containIdentity({
      subject: createdKey.id,
      reason: 'compromised',
      triggerType: 'manual',
    });
    const aprRes = await approvalsPost(
      new Request('http://127.0.0.1:3588/api/v1/approvals', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ kind: 'file-issue', title: 'Open issue' }),
      })
    );
    expect(aprRes.status).toBe(401);
  });
});
