import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Isolated app dirs per test file run (paths.ts honours XDG dirs).
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eluvix-housekeeping-'));
process.env.XDG_CONFIG_HOME = path.join(tmp, 'config');
process.env.XDG_DATA_HOME = path.join(tmp, 'data');

import {
  createNamedApiKey,
  resolveBearerToken,
  suspendNamedApiKey,
  clearNamedApiKeySuspension,
  tryReserveApiKeySpend,
  reservedApiKeySpendUsd,
  clearApiKeysCache,
} from '../auth.js';
import { containIdentity, unblockContainedIdentity } from '../ztagent.js';
import { logRequest, getRollingPersonaSpendUsd } from '../db.js';

describe('H10 key suspension', () => {
  beforeEach(() => clearApiKeysCache());
  it('suspends on containment, refuses with reason suspended, clears on uncontain', async () => {
    const key = createNamedApiKey({ label: 'h10', userId: 'h10-user', scopes: ['chat'] });
    expect(resolveBearerToken(key.key).valid).toBe(true);
    const record = await containIdentity({
      subject: key.id, reason: 'test containment', triggerType: 'manual',
    });
    const refused = resolveBearerToken(key.key);
    expect(refused.valid).toBe(false);
    expect(refused.reason).toBe('suspended');
    expect(record.expiresAt).toBeTruthy();
    unblockContainedIdentity(key.id);
    expect(resolveBearerToken(key.key).valid).toBe(true);
  });
  it('direct suspend/clear round-trips', () => {
    const key = createNamedApiKey({ label: 'h10b', userId: 'h10-user', scopes: ['chat'] });
    expect(suspendNamedApiKey(key.id, new Date(Date.now() + 60_000).toISOString())).toBe(true);
    expect(resolveBearerToken(key.key).reason).toBe('suspended');
    expect(clearNamedApiKeySuspension(key.id)).toBe(true);
    expect(resolveBearerToken(key.key).valid).toBe(true);
    expect(suspendNamedApiKey('key_missing', new Date().toISOString())).toBe(false);
  });
});

describe('H18 dispatch reservations', () => {
  it('concurrent capped requests: second reservation refused until release', () => {
    const release1 = tryReserveApiKeySpend('key_concurrent', 0.6, 1.0, 'h18-user');
    expect(release1).not.toBeNull();
    expect(reservedApiKeySpendUsd('key_concurrent')).toBeCloseTo(0.6);
    // 0.6 reserved + 0.6 new > 1.0 cap
    expect(tryReserveApiKeySpend('key_concurrent', 0.6, 1.0, 'h18-user')).toBeNull();
    release1?.();
    const release2 = tryReserveApiKeySpend('key_concurrent', 0.6, 1.0, 'h18-user');
    expect(release2).not.toBeNull();
    release2?.();
  });
  it('invalid cap fails closed', () => {
    expect(tryReserveApiKeySpend('key_x', 0.1, Number.NaN, 'u')).toBeNull();
  });
});

describe('persona spend ledger', () => {
  it('logRequest persona_id feeds getRollingPersonaSpendUsd', () => {
    logRequest({
      model: 'm', upstream_id: 'u', status: 200, duration_ms: 1,
      cost_usd: 0.25, user_id: 'persona-user', persona_id: 'secretary',
    });
    expect(getRollingPersonaSpendUsd('secretary', 24, 'persona-user')).toBeGreaterThanOrEqual(0.25);
    expect(getRollingPersonaSpendUsd('coder', 24, 'persona-user')).toBe(0);
  });
});

describe('persona budget enforcement', () => {
  it('429 persona_budget_exceeded when rolling spend passes opt-in cap; invalid cap fails closed', async () => {
    const { Eluvix } = await import('../index.js');
    const { BUILTIN_PERSONAS } = await import('../personas.js');
    const secretary = BUILTIN_PERSONAS.find((p) => p.id === 'secretary')!;
    const mk = (cap: number) => new Eluvix({
      upstreams: [],
      personas: [{ ...secretary, budget: { maxDailySpendUsd: cap } }],
    } as any);
    // persona-user already spent $0.25 as secretary (ledger test above)
    const over = await mk(0.1).routeChatCompletion(
      { model: 'm', messages: [{ role: 'user', content: 'hi' }] } as any,
      { persona: 'secretary', scope: { userId: 'persona-user', scopes: ['*'] } } as any,
    );
    expect(over.status).toBe(429);
    expect((await over.json()).error.code).toBe('persona_budget_exceeded');
    const invalid = await mk(-1).routeChatCompletion(
      { model: 'm', messages: [{ role: 'user', content: 'hi' }] } as any,
      { persona: 'secretary', scope: { userId: 'persona-user', scopes: ['*'] } } as any,
    );
    expect(invalid.status).toBe(429);
  });
});
