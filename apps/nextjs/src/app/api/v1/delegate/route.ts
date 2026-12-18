import { NextResponse } from 'next/server';
import {
  createDelegationService,
  createDbDelegationStore,
  createInMemoryDelegationStore,
  hasDelegationScopes,
  DelegationError,
  getDb,
  type ApiKeyScope,
  type DelegationConfig,
  type DelegationStore,
} from '@eluvix/router-core';
import { getRouter } from '@/lib/router';
import { resolveCallerIdentity } from '@/lib/caller-identity';

export const dynamic = 'force-dynamic';

/**
 * Coder/designer delegation (personas Phase 2, Slice A).
 *
 * POST /api/v1/delegate — the secretary delegates work: creates a Multica
 * issue assigned to the configured coder/designer agent and returns the
 * delegation record (status 'queued'). Delegation never merges/deploys;
 * a finished run surfaces as 'in_review' for human approval.
 *
 * Auth (stricter than /report, this is a write): scoped key must carry
 * BOTH `delegate` and `persona:secretary` (admin/session pass via `*`);
 * readonly callers are blocked. Follows the report route auth pattern.
 *
 * Body: { persona: 'coder'|'designer', title, body, repo?, context? }
 */

// Fallback only if the SQLite db is unavailable; records then do not
// survive restart (GET by id still works for admin/session callers via
// the Multica issue key). Normal path is the db-backed store.
const fallbackStore: DelegationStore = createInMemoryDelegationStore();

function delegationStore(): DelegationStore {
  try {
    return createDbDelegationStore(getDb());
  } catch {
    return fallbackStore;
  }
}

function delegationService() {
  // RouterConfig.delegation is added by the integrator (see slice notes);
  // until then read it structurally so this route compiles either way.
  const config = (getRouter().getConfig() as { delegation?: DelegationConfig })
    ?.delegation;
  return createDelegationService({ config, store: delegationStore() });
}

async function requireDelegateCaller(req: Request) {
  // 'delegate' joins ApiKeyScope with the integrator wiring; cast keeps
  // this route compiling before that one-line union addition lands.
  const identity = await resolveCallerIdentity(req, {
    requiredScope: 'delegate',
  });
  if (!identity.ok) {
    const status =
      identity.reason === 'insufficient-scope'
        ? 403
        : identity.reason === 'rate-limited' || identity.reason === 'budget-exceeded'
          ? 429
          : 401;
    return {
      ok: false as const,
      response: NextResponse.json(
        {
          error: {
            message:
              identity.reason === 'insufficient-scope'
                ? 'API key lacks required "delegate" scope.'
                : `Authentication failed (${identity.reason}).`,
            type: 'invalid_request_error',
            code: identity.reason,
          },
        },
        { status }
      ),
    };
  }
  if (identity.role === 'readonly') {
    return {
      ok: false as const,
      response: NextResponse.json(
        {
          error: {
            message: 'Forbidden: read-only users cannot delegate work.',
            type: 'insufficient_role',
            code: 'forbidden_readonly_user',
          },
        },
        { status: 403 }
      ),
    };
  }
  if (!hasDelegationScopes(identity.scopes)) {
    return {
      ok: false as const,
      response: NextResponse.json(
        {
          error: {
            message:
              'Delegation requires a key scoped persona:secretary + delegate.',
            type: 'invalid_request_error',
            code: 'insufficient-scope',
          },
        },
        { status: 403 }
      ),
    };
  }
  return { ok: true as const, identity };
}

function delegationErrorResponse(err: unknown) {
  if (err instanceof DelegationError) {
    const status =
      err.code === 'invalid_input'
        ? 400
        : err.code === 'not_found'
          ? 404
          : err.code === 'forbidden'
            ? 403
            : err.code === 'unconfigured'
              ? 503
              : 502;
    return NextResponse.json(
      {
        error: {
          message: err.message,
          type: 'delegation_error',
          code: err.code,
          ...(err.delegationId ? { delegationId: err.delegationId } : {}),
        },
      },
      { status }
    );
  }
  throw err;
}

export async function POST(req: Request) {
  const caller = await requireDelegateCaller(req);
  if (!caller.ok) return caller.response;

  let body: any = {};
  try {
    const text = await req.text();
    if (text.trim()) body = JSON.parse(text);
  } catch {
    return NextResponse.json(
      {
        error: {
          message: 'Invalid JSON in request body.',
          type: 'invalid_request_error',
          param: null,
          code: 'invalid_json',
        },
      },
      { status: 400 }
    );
  }

  try {
    const delegation = await delegationService().createDelegation({
      persona: body?.persona,
      title: body?.title,
      body: body?.body,
      repo: typeof body?.repo === 'string' ? body.repo : undefined,
      context: typeof body?.context === 'string' ? body.context : undefined,
      userId: caller.identity.userId,
    });
    return NextResponse.json(delegation, {
      status: 201,
      headers: { 'x-eluvix-persona': 'secretary' },
    });
  } catch (err) {
    return delegationErrorResponse(err);
  }
}
