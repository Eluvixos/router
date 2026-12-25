import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compileGraph } from '../orchestration/compiler';
import { decompileConfigToGraph } from '../orchestration/decompiler';
import { applyDiagnosticFix, analyzeGraphDiagnostics } from '../orchestration/diagnostics';
import { GET as listManifests, POST as mintManifest } from '../../app/api/v1/secretary/manifests/route';
import { POST as runTick } from '../../app/api/v1/secretary/tick/route';
import { GET as getCalendar, POST as createCalendar } from '../../app/api/v1/calendar/route';

describe('Secretary Mode Phase 1c routes & Visual Node', () => {
  let tmpConfig: string;
  let tmpData: string;
  let prevConfig: string | undefined;
  let prevData: string | undefined;
  let prevAdmin: string | undefined;

  beforeEach(() => {
    prevConfig = process.env.XDG_CONFIG_HOME;
    prevData = process.env.XDG_DATA_HOME;
    prevAdmin = process.env.ADMIN_PASSWORD;
    tmpConfig = fs.mkdtempSync(path.join(os.tmpdir(), 'elx-next-p1c-cfg-'));
    tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'elx-next-p1c-data-'));
    process.env.XDG_CONFIG_HOME = tmpConfig;
    process.env.XDG_DATA_HOME = tmpData;
    process.env.ADMIN_PASSWORD = 'test-admin-password-p1c';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevConfig === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevConfig;
    if (prevData === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevData;
    if (prevAdmin === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = prevAdmin;
    fs.rmSync(tmpConfig, { recursive: true, force: true });
    fs.rmSync(tmpData, { recursive: true, force: true });
  });

  it('lists owner manifests with tool counts and templates on GET /api/v1/secretary/manifests', async () => {
    const authHeaders = {
      Authorization: 'Bearer test-admin-password-p1c',
      'Content-Type': 'application/json',
    };
    const mintRes = await mintManifest(
      new Request('http://127.0.0.1:3588/api/v1/secretary/manifests', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ scope: 'projects' }),
      })
    );
    expect(mintRes.status).toBe(201);
    const minted = await mintRes.json();

    const listRes = await listManifests(
      new Request('http://127.0.0.1:3588/api/v1/secretary/manifests?activeOnly=1', {
        headers: { Authorization: 'Bearer test-admin-password-p1c' },
      })
    );
    expect(listRes.status).toBe(200);
    const listed = await listRes.json();
    expect(listed.manifests.some((m: any) => m.manifest.id === minted.manifest.id && m.active)).toBe(true);
    expect(listed.templates.some((t: any) => t.scope === 'health' && t.modelCeiling === 'local-only')).toBe(true);
  });

  it('runs idempotent POST /api/v1/secretary/tick and supports calendar conflict/freeSlot queries', async () => {
    const authHeaders = {
      Authorization: 'Bearer test-admin-password-p1c',
      'Content-Type': 'application/json',
    };

    const unauth = await runTick(
      new Request('http://127.0.0.1:3588/api/v1/secretary/tick', { method: 'POST', body: '{}' })
    );
    expect(unauth.status).toBe(401);

    const tickRes = await runTick(
      new Request('http://127.0.0.1:3588/api/v1/secretary/tick', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ idleMinutes: 10 }),
      })
    );
    expect(tickRes.status).toBe(200);
    const tick = await tickRes.json();
    expect(tick.retention.ran).toBe(true);

    await createCalendar(
      new Request('http://127.0.0.1:3588/api/v1/calendar', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          title: 'Event 1',
          startsAt: '2026-12-26T10:00:00.000Z',
          endsAt: '2026-12-26T11:00:00.000Z',
        }),
      })
    );
    await createCalendar(
      new Request('http://127.0.0.1:3588/api/v1/calendar', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          title: 'Event 2',
          startsAt: '2026-12-26T10:30:00.000Z',
          endsAt: '2026-12-26T11:30:00.000Z',
        }),
      })
    );

    const plainRes = await getCalendar(
      new Request('http://127.0.0.1:3588/api/v1/calendar', {
        headers: { Authorization: 'Bearer test-admin-password-p1c' },
      })
    );
    const plain = await plainRes.json();
    expect(plain.conflicts).toBeUndefined();
    expect(plain.freeSlots).toBeUndefined();

    const richRes = await getCalendar(
      new Request('http://127.0.0.1:3588/api/v1/calendar?includeConflicts=1&freeSlotMinutes=30&from=2026-12-26T09:00:00.000Z&to=2026-12-26T17:00:00.000Z&tz=UTC', {
        headers: { Authorization: 'Bearer test-admin-password-p1c' },
      })
    );
    const rich = await richRes.json();
    expect(rich.conflicts).toHaveLength(1);
    expect(Array.isArray(rich.freeSlots)).toBe(true);
  });

  it('conditionally compiles Secretary Phase 1c config, decompiles, and diagnoses private scope without local engine', () => {
    const defaultCompiled = compileGraph(
      [
        {
          id: 'sec-1',
          type: 'secretaryPersonaNode',
          position: { x: 0, y: 0 },
          data: { enabled: true, times: ['08:00', '17:30'], timezone: 'UTC', defaultScope: 'personal' },
        },
      ],
      []
    );
    expect((defaultCompiled.rawRouterConfig as any).secretary).toBeUndefined();

    const p1cCompiled = compileGraph(
      [
        {
          id: 'sec-1',
          type: 'secretaryPersonaNode',
          position: { x: 0, y: 0 },
          data: {
            enabled: true,
            times: ['08:00'],
            timezone: 'America/Chicago',
            defaultScope: 'health',
            autonomyPerTask: { delegate_create: 'autonomous' },
            autoRetentionEnabled: true,
          },
        },
      ],
      []
    );
    expect((p1cCompiled.rawRouterConfig as any).secretary).toEqual({
      defaultScope: 'health',
      autonomyPerTask: { delegate_create: 'autonomous' },
      memory: { autoRetentionEnabled: true },
    });

    const decompiled = decompileConfigToGraph(p1cCompiled.rawRouterConfig as any);
    const secNode = decompiled.nodes.find((n) => n.type === 'secretaryPersonaNode');
    expect(secNode?.data?.defaultScope).toBe('health');
    expect((secNode?.data as any)?.autonomyPerTask?.delegate_create).toBe('autonomous');
    expect(secNode?.data?.autoRetentionEnabled).toBe(true);

    const report = analyzeGraphDiagnostics(decompiled.nodes, decompiled.edges);
    const diag = report.diagnostics.find((d) => d.code === 'SECRETARY_PRIVATE_DEFAULT_SCOPE_CLOUD');
    expect(diag).toBeTruthy();

    const fixed = applyDiagnosticFix(decompiled.nodes, decompiled.edges, diag!);
    const fixedNode = fixed.nodes.find((n) => n.type === 'secretaryPersonaNode');
    expect(fixedNode?.data?.defaultScope).toBe('personal');
  });
});
