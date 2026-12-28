/**
 * Secretary Phase 1c backend routes: console audit / autonomy /
 * commitments (manifest-gated, credential-derived identity) and the
 * briefing scheduler daemon wiring (singleton, env-disable, slot
 * dedupe). XDG-isolated; no live network (fetch injected).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDbDelegationStore,
  getDb,
  getSecretaryMemoryCore,
} from '@eluvixos/router-core';
import { POST as mintKeyPost } from '@/app/api/v1/keys/route';
import { POST as mintManifestPost } from '@/app/api/v1/secretary/manifests/route';
import { GET as auditGet } from '@/app/api/v1/secretary/audit/route';
import {
  GET as autonomyGet,
  PUT as autonomyPut,
} from '@/app/api/v1/secretary/autonomy/route';
import { GET as commitmentsGet } from '@/app/api/v1/secretary/commitments/route';
import { approvalService, calendarService } from '@/lib/persona-routes';
import {
  briefingSchedulerEnvDisabled,
  ensureBriefingSchedulerStarted,
  runSecretaryBriefingSchedulerTick,
  stopBriefingSchedulerForTests,
} from '@/lib/briefing-scheduler';

const ADMIN = 'test-admin-password-123';
const BASE = 'http://127.0.0.1:3588';
const adminHeaders = {
  'Content-Type': 'application/json',
  Authorization: `Bearer ${ADMIN}`,
};

describe('Secretary Phase 1c (console backend routes + scheduler)', () => {
  let tmpDir: string;
  let prevCfg: string | undefined;
  let prevData: string | undefined;
  let prevAdmin: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eluvix-next-p1c-'));
    prevCfg = process.env.XDG_CONFIG_HOME;
    prevData = process.env.XDG_DATA_HOME;
    prevAdmin = process.env['ADMIN_' + 'PASSWORD'];
    process.env.XDG_CONFIG_HOME = path.join(tmpDir, 'config');
    process.env.XDG_DATA_HOME = path.join(tmpDir, 'data');
    process.env['ADMIN_' + 'PASSWORD'] = ADMIN;
    fs.mkdirSync(process.env.XDG_CONFIG_HOME, { recursive: true });
    fs.mkdirSync(process.env.XDG_DATA_HOME, { recursive: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    stopBriefingSchedulerForTests();
    if (prevCfg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevCfg;
    if (prevData === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevData;
    if (prevAdmin === undefined) delete process.env['ADMIN_' + 'PASSWORD'];
    else process.env['ADMIN_' + 'PASSWORD'] = prevAdmin;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function mintKey(scopes: string[], userId?: string): Promise<string> {
    const res = await mintKeyPost(
      new Request(`${BASE}/api/v1/keys`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ label: 'p1c', scopes, ...(userId ? { userId } : {}) }),
      })
    );
    expect(res.status).toBe(201);
    const body = await res.json();
    return body.key || body.token || body.apiKey;
  }

  const keyHeaders = (key: string, extra: Record<string, string> = {}) => ({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${key}`,
    ...extra,
  });

  it('autonomy: defaults prepare-and-tap, PUT persists per owner and applies at mint', async () => {
    const before = await autonomyGet(
      new Request(`${BASE}/api/v1/secretary/autonomy`, { headers: adminHeaders })
    );
    expect(before.status).toBe(200);
    const beforeBody = await before.json();
    expect(beforeBody.ownerId).toBe('default');
    expect(beforeBody.defaultMode).toBe('prepare-and-tap');
    expect(beforeBody.overrides).toEqual({});
    expect(beforeBody.autonomyPerTask.delegate_create).toBe('prepare-and-tap');
    const delegateTask = beforeBody.tasks.find((t: any) => t.task === 'delegate_create');
    expect(delegateTask).toMatchObject({ approval: 'tap', mode: 'prepare-and-tap', source: 'default' });

    const put = await autonomyPut(
      new Request(`${BASE}/api/v1/secretary/autonomy`, {
        method: 'PUT',
        headers: adminHeaders,
        body: JSON.stringify({ autonomyPerTask: { delegate_create: 'read-only' } }),
      })
    );
    expect(put.status).toBe(200);
    const putBody = await put.json();
    expect(putBody.overrides).toEqual({ delegate_create: 'read-only' });
    expect(putBody.tasks.find((t: any) => t.task === 'delegate_create').source).toBe('owner');
    expect(putBody.updatedAt).toBeTruthy();

    // Applied at manifest mint without explicit body autonomy.
    const mint = await mintManifestPost(
      new Request(`${BASE}/api/v1/secretary/manifests`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ scope: 'projects' }),
      })
    );
    expect(mint.status).toBe(201);
    expect((await mint.json()).manifest.autonomyPerTask.delegate_create).toBe('read-only');

    // Another owner still sees the locked default.
    const sherylKey = await mintKey(['chat', 'persona:secretary'], 'sheryl');
    const sheryl = await autonomyGet(
      new Request(`${BASE}/api/v1/secretary/autonomy`, { headers: keyHeaders(sherylKey) })
    );
    const sherylBody = await sheryl.json();
    expect(sherylBody.ownerId).toBe('sheryl');
    expect(sherylBody.overrides).toEqual({});

    // Unknown task/mode refused; forged elx_ key refused in-handler.
    const bad = await autonomyPut(
      new Request(`${BASE}/api/v1/secretary/autonomy`, {
        method: 'PUT',
        headers: adminHeaders,
        body: JSON.stringify({ autonomyPerTask: { delegate_create: 'yolo' } }),
      })
    );
    expect(bad.status).toBe(400);
    const forged = await autonomyGet(
      new Request(`${BASE}/api/v1/secretary/autonomy`, {
        headers: keyHeaders('elx_' + 'A'.repeat(32)),
      })
    );
    expect(forged.status).toBe(401);
    // A key pinned to another persona is refused (legacy keys with
    // no persona scope pass canUsePersona by design).
    const noPersona = await mintKey(['chat', 'persona:coder'], 'mallory');
    const forbidden = await autonomyGet(
      new Request(`${BASE}/api/v1/secretary/autonomy`, { headers: keyHeaders(noPersona) })
    );
    expect(forbidden.status).toBe(403);
  });

  it('audit: owner isolation, manifest filter, foreign manifest 404', async () => {
    const mint = await mintManifestPost(
      new Request(`${BASE}/api/v1/secretary/manifests`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ scope: 'projects' }),
      })
    );
    const manifestId = (await mint.json()).manifest.id;
    await autonomyPut(
      new Request(`${BASE}/api/v1/secretary/autonomy`, {
        method: 'PUT',
        headers: adminHeaders,
        body: JSON.stringify({ autonomyPerTask: { delegate_create: 'autonomous' } }),
      })
    );

    const res = await auditGet(
      new Request(`${BASE}/api/v1/secretary/audit?limit=50`, { headers: adminHeaders })
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ownerId).toBe('default');
    expect(body.count).toBe(body.events.length);
    expect(
      body.events.some(
        (e: any) => e.action === 'secretary.manifest.minted' && e.resourceId === manifestId
      )
    ).toBe(true);
    expect(body.events.some((e: any) => e.action === 'secretary.autonomy.updated')).toBe(true);

    const filtered = await auditGet(
      new Request(`${BASE}/api/v1/secretary/audit?manifestId=${manifestId}`, {
        headers: adminHeaders,
      })
    );
    const filteredBody = await filtered.json();
    expect(filteredBody.events.length).toBeGreaterThan(0);
    expect(filteredBody.events.every((e: any) => e.resourceId === manifestId)).toBe(true);

    // Sheryl sees none of the admin owner's events; the manifest id
    // reads as not-found for her, never as forbidden-with-details.
    const sherylKey = await mintKey(['chat', 'persona:secretary'], 'sheryl');
    const sherylRes = await auditGet(
      new Request(`${BASE}/api/v1/secretary/audit`, { headers: keyHeaders(sherylKey) })
    );
    const sherylBody = await sherylRes.json();
    expect(sherylBody.events.some((e: any) => e.resourceId === manifestId)).toBe(false);
    expect(
      sherylBody.events.some((e: any) => e.action === 'secretary.autonomy.updated')
    ).toBe(false);
    const foreign = await auditGet(
      new Request(`${BASE}/api/v1/secretary/audit?manifestId=${manifestId}`, {
        headers: keyHeaders(sherylKey),
      })
    );
    expect(foreign.status).toBe(404);
  });

  it('commitments: board aggregates owner items; manifest withholds ungranted sections', async () => {
    const now = Date.now();
    calendarService().createReminder('default', {
      title: 'Overdue commitment',
      dueAt: new Date(now - 3_600_000).toISOString(),
    });
    calendarService().createReminder('sheryl', {
      title: 'Sheryl private reminder',
      dueAt: new Date(now - 3_600_000).toISOString(),
    });
    approvalService().createApproval('default', {
      kind: 'delegate-create',
      title: 'Approve the delegation',
      payload: {},
    });
    createDbDelegationStore(getDb()).put({
      id: 'MUL-7', userId: 'default', persona: 'coder', title: 'Review delegated fix',
      status: 'in_review',
      createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(),
    });

    const res = await commitmentsGet(
      new Request(`${BASE}/api/v1/secretary/commitments`, { headers: adminHeaders })
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ownerId).toBe('default');
    expect(body.counts.remindersDue).toBe(1);
    expect(body.counts.approvalsPending).toBe(1);
    expect(body.counts.delegationsNeedingUser).toBe(1);
    expect(body.counts.totalNeedsUser).toBe(3);
    expect(JSON.stringify(body)).not.toContain('Sheryl private reminder');
    expect(body.excludedSections).toEqual([]);

    // Personal manifest grants reminders+approvals, not delegation:
    // the delegation section is withheld and named, never fetched.
    const mint = await mintManifestPost(
      new Request(`${BASE}/api/v1/secretary/manifests`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ scope: 'personal' }),
      })
    );
    const manifestId = (await mint.json()).manifest.id;
    const gated = await commitmentsGet(
      new Request(`${BASE}/api/v1/secretary/commitments`, {
        headers: { ...adminHeaders, 'x-eluvix-manifest': manifestId },
      })
    );
    expect(gated.status).toBe(200);
    const gatedBody = await gated.json();
    expect(gatedBody.sections.delegations).toEqual([]);
    expect(gatedBody.excludedSections).toEqual([
      { section: 'delegations', reason: 'source_not_granted' },
    ]);
    expect(gatedBody.counts.remindersDue).toBe(1);
    expect(gated.headers.get('x-eluvix-manifest')).toBe(manifestId);

    // A foreign manifest header is refused, not ignored.
    const sherylKey = await mintKey(['chat', 'persona:secretary'], 'sheryl');
    const foreign = await commitmentsGet(
      new Request(`${BASE}/api/v1/secretary/commitments`, {
        headers: keyHeaders(sherylKey, { 'x-eluvix-manifest': manifestId }),
      })
    );
    expect(foreign.status).toBe(404);
  });

  it('scheduler daemon: env-disable, singleton guard, tick dedupe with debrief footer', async () => {
    expect(briefingSchedulerEnvDisabled({ ELUVIX_BRIEFING_SCHEDULER: 'off' } as any)).toBe(true);
    expect(briefingSchedulerEnvDisabled({} as any)).toBe(false);
    expect(
      ensureBriefingSchedulerStarted({ env: { ELUVIX_BRIEFING_SCHEDULER: 'off' } as any })
    ).toEqual({ started: false, reason: 'env_disabled' });

    let ticks = 0;
    const first = ensureBriefingSchedulerStarted({
      env: {} as any,
      intervalMs: 60_000,
      tick: async () => {
        ticks++;
      },
    });
    expect(first).toEqual({ started: true, reason: 'started' });
    const second = ensureBriefingSchedulerStarted({
      env: {} as any,
      tick: async () => {
        ticks += 100;
      },
    });
    expect(second).toEqual({ started: false, reason: 'already_started' });
    stopBriefingSchedulerForTests();
    expect(ticks).toBe(0); // startup kick is delayed + unref'd

    // Tick: compose (with debrief backlog footer) + deliver once per slot.
    getSecretaryMemoryCore().enqueueDebrief({
      ownerId: 'default', scope: 'projects', kind: 'ambiguity',
      question: 'Which environment does this target?',
    });
    const cfg = {
      enabled: true,
      schedulerEnabled: true,
      times: ['08:00'],
      timezone: 'UTC',
      webhookUrl: 'https://hooks.example.com/brief',
      webhookSecret: 'p1c-webhook-secret',
      userId: 'default',
    };
    const now = new Date('2026-12-24T08:05:00.000Z');
    let posts = 0;
    let lastBody = '';
    const fetchImpl = async (_input: string, init?: any) => {
      posts++;
      lastBody = String(init?.body ?? '');
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    const tick1 = await runSecretaryBriefingSchedulerTick({
      config: cfg, now, fetchImpl: fetchImpl as any,
    });
    expect(tick1.delivered).toBe(true);
    expect(lastBody).toContain('Debrief backlog: 1 open question');
    expect(lastBody).toContain('schedule a debrief');
    const tick2 = await runSecretaryBriefingSchedulerTick({
      config: cfg, now, fetchImpl: fetchImpl as any,
    });
    expect(tick2).toMatchObject({ skipped: true, reason: 'already_delivered' });
    expect(posts).toBe(1);

    // Delivery was audited for the owner.
    const audit = await auditGet(
      new Request(`${BASE}/api/v1/secretary/audit?action=secretary.briefing.delivered`, {
        headers: adminHeaders,
      })
    );
    const auditBody = await audit.json();
    expect(auditBody.events).toHaveLength(1);
    expect(auditBody.events[0].details.slotKey).toContain('2026-12-24T08:00@UTC');
  });

  it('console scope enforcement: limited key cannot read commitments, change autonomy, or see private audit', async () => {
    const now = Date.now();
    calendarService().createReminder('default', {
      title: 'Upcoming commitment',
      dueAt: new Date(now + 3 * 86_400_000).toISOString(),
    });
    approvalService().createApproval('default', {
      kind: 'delegate-create', title: 'Approve the delegation', payload: {},
    });
    // Health-scope audit event (sensitive) + personal event.
    const { recordAuditEvent } = await import('@eluvixos/router-core');
    recordAuditEvent({
      actorId: 'default', actorRole: 'secretary',
      action: 'secretary.memory.forgotten', resourceType: 'memory',
      resourceId: 'health-rec', details: { scope: 'health', sensitiveCategory: 'health' },
    });
    recordAuditEvent({
      actorId: 'default', actorRole: 'secretary',
      action: 'secretary.memory.forgotten', resourceType: 'memory',
      resourceId: 'personal-rec', details: { scope: 'personal' },
    });

    const limited = await mintKey(['chat', 'persona:secretary']);
    const board = await commitmentsGet(
      new Request(`${BASE}/api/v1/secretary/commitments`, { headers: keyHeaders(limited) })
    );
    expect(board.status).toBe(200);
    const boardBody = await board.json();
    expect(boardBody.items).toEqual([]);
    expect(boardBody.excludedSections.map((x: any) => x.section).sort()).toEqual(
      ['approvals', 'delegations', 'reminders']
    );
    expect(JSON.stringify(boardBody)).not.toContain('Upcoming commitment');

    // Default window is 7 days for the owner (absent param != 0).
    const ownerBoard = await commitmentsGet(
      new Request(`${BASE}/api/v1/secretary/commitments`, { headers: adminHeaders })
    );
    const ownerBody = await ownerBoard.json();
    expect(ownerBody.windowDays).toBe(7);
    expect(ownerBody.sections.reminders).toHaveLength(1);

    // Limited key cannot remove owner approvals via autonomy.
    const put = await autonomyPut(
      new Request(`${BASE}/api/v1/secretary/autonomy`, {
        method: 'PUT', headers: keyHeaders(limited),
        body: JSON.stringify({ autonomyPerTask: { delegate_create: 'autonomous' } }),
      })
    );
    expect(put.status).toBe(403);
    expect((await put.json()).error.code).toBe('tap_required');

    // Limited key audit is confined to personal scope.
    const audit = await auditGet(
      new Request(`${BASE}/api/v1/secretary/audit`, { headers: keyHeaders(limited) })
    );
    const auditBody = await audit.json();
    expect(JSON.stringify(auditBody)).not.toContain('health-rec');
    expect(JSON.stringify(auditBody)).toContain('personal-rec');
  });
});
