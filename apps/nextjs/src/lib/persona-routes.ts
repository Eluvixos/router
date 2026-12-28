import { NextResponse } from 'next/server';
import {
  createCalendarService, createDbCalendarStore, createInMemoryCalendarStore,
  createMockupService, createDbMockupStore, createInMemoryMockupStore,
  createApprovalService, createDbApprovalStore, createInMemoryApprovalStore,
  createDelegationService, createDbDelegationStore, createInMemoryDelegationStore,
  evaluateZtAgentGate,
  getDb, type ApiKeyScope, type CalendarStore, type MockupStore, type ApprovalStore, type DelegationStore,
} from '@eluvixos/router-core';
import { getRouter } from '@/lib/router';
import { resolveCallerIdentity } from '@/lib/caller-identity';

const fallbackCalendar: CalendarStore = createInMemoryCalendarStore();
const fallbackMockup: MockupStore = createInMemoryMockupStore();
const fallbackApproval: ApprovalStore = createInMemoryApprovalStore();
const fallbackDelegation: DelegationStore = createInMemoryDelegationStore();

/**
 * Degraded-store health (Phase 1a): if SQLite open throws, secretary
 * stores fall back to in-memory — data would be lost on restart.
 * That fallback is now LOUD: console.error on every degraded store
 * resolution plus a health flag surfaced by /api/health. Never
 * silent loss.
 */
const degradedStores = new Map<string, { since: string; error: string }>();

export function getSecretaryStoreHealth(): {
  degraded: boolean;
  stores: Array<{ store: string; since: string; error: string }>;
} {
  return {
    degraded: degradedStores.size > 0,
    stores: [...degradedStores.entries()].map(([store, v]) => ({ store, ...v })),
  };
}

/** Test hook: clear degraded flags between suites. */
export function resetSecretaryStoreHealth(): void {
  degradedStores.clear();
}

export function dbStoreOrDegraded<T>(name: string, make: () => T, fallback: T): T {
  try {
    const store = make();
    degradedStores.delete(name);
    return store;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!degradedStores.has(name)) {
      degradedStores.set(name, { since: new Date().toISOString(), error: message });
    }
    console.error(
      `[Secretary] DEGRADED: ${name} store fell back to in-memory (data lost on restart): ${message}`
    );
    return fallback;
  }
}

export function calendarService() {
  return createCalendarService({
    store: dbStoreOrDegraded('calendar', () => createDbCalendarStore(getDb()), fallbackCalendar),
  });
}
export function delegationService() {
  const config = (getRouter().getConfig() as any)?.delegation;
  const store = dbStoreOrDegraded('delegation', () => createDbDelegationStore(getDb()), fallbackDelegation);
  return createDelegationService({ config, store });
}
export function mockupService() {
  const router: any = getRouter();
  const store = dbStoreOrDegraded('mockup', () => createDbMockupStore(getDb()), fallbackMockup);
  return createMockupService({
    store,
    recordPreference: (input) => router.recordDesignerPreference(input),
  });
}
export function approvalService() {
  const store = dbStoreOrDegraded('approvals', () => createDbApprovalStore(getDb()), fallbackApproval);
  const delSvc = (getRouter().getConfig() as any)?.delegation?.multica
    ? delegationService()
    : undefined;
  return createApprovalService({
    store,
    config: (getRouter().getConfig() as any)?.approvals,
    delegationService: delSvc,
    calendarService: calendarService(),
  });
}

/** ZTAgent containment & destructive-signature gate for Secretary write endpoints. */
export async function checkSecretaryZtAgentGate(
  identity: { userId: string; role?: string; credentialId?: string },
  action: string,
  route: string,
  text: string
): Promise<NextResponse | null> {
  const ztAgent = (getRouter().getConfig() as any)?.ztAgent;
  if (!ztAgent?.enabled) return null;
  try {
    const decision = await evaluateZtAgentGate({
      config: ztAgent,
      subject: identity.credentialId || identity.userId,
      role: identity.role || 'operator',
      text,
      action,
      route,
      hops: 0,
    });
    if (!decision.allowed && ztAgent.mode !== 'observe') {
      return NextResponse.json(
        {
          error: {
            message: decision.reason || 'Blocked by ZTAgent zero-trust policy.',
            type: 'ztagent_denied',
            code: 'ztagent_denied',
            verdict: decision.decision,
          },
        },
        { status: 403, headers: { 'x-eluvix-ztagent': decision.decision } }
      );
    }
  } catch {
    // Fail open only if ZTAgent evaluation itself throws unexpectedly
  }
  return null;
}

export async function requirePersonaCaller(
  req: Request,
  scope: ApiKeyScope,
  gate: (scopes?: string[]) => boolean,
  label: string
) {
  const identity = await resolveCallerIdentity(req, { requiredScope: scope });
  if (!identity.ok) {
    const status = identity.reason === 'insufficient-scope' ? 403
      : identity.reason === 'rate-limited' || identity.reason === 'budget-exceeded' ? 429 : 401;
    return { ok: false as const, response: NextResponse.json(
      { error: { message: `Authentication failed (${identity.reason}).`, type: 'invalid_request_error', code: identity.reason } },
      { status }) };
  }
  if (identity.role === 'readonly') {
    return { ok: false as const, response: NextResponse.json(
      { error: { message: `Forbidden: read-only users cannot use ${label}.`, type: 'insufficient_role', code: 'forbidden_readonly_user' } },
      { status: 403 }) };
  }
  if (!gate(identity.scopes)) {
    return { ok: false as const, response: NextResponse.json(
      { error: { message: `${label} requires the ${scope} scope with its persona scope.`, type: 'invalid_request_error', code: 'insufficient-scope' } },
      { status: 403 }) };
  }
  return { ok: true as const, identity };
}

export async function parseJsonBody(req: Request): Promise<{ ok: true; body: any } | { ok: false; response: NextResponse }> {
  try {
    const text = await req.text();
    return { ok: true, body: text.trim() ? JSON.parse(text) : {} };
  } catch {
    return { ok: false, response: NextResponse.json(
      { error: { message: 'Invalid JSON in request body.', type: 'invalid_request_error', code: 'invalid_json' } },
      { status: 400 }) };
  }
}

export function personaErrorResponse(err: unknown): NextResponse {
  const code = (err as any)?.code;
  const status = code === 'invalid_input' ? 400
    : code === 'not_found' ? 404
    : code === 'forbidden' ? 403
    : code === 'conflict' || code === 'expired' ? 409
    : code === 'unconfigured' ? 503 : 500;
  if (status === 500) throw err;
  return NextResponse.json(
    { error: { message: err instanceof Error ? err.message : 'error', type: 'persona_error', code } },
    { status });
}
