import { maybeProxyToEluvixBrain } from '@/lib/eluvix-brain-proxy';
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
} from '@eluvixos/router-core';
import { getRouter } from '@/lib/router';
import { dbStoreOrDegraded } from '@/lib/persona-routes';
import { resolveCallerIdentity } from '@/lib/caller-identity';

export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/delegate/:id — live delegation status, mapped to
 * queued|running|in_review|blocked|done|failed. `in_review` means the
 * agent finished and a human must review/approve; delegation itself
 * never merges or deploys.
 *
 * Same auth as POST /api/v1/delegate: `delegate` + `persona:secretary`
 * scopes (admin/session pass), readonly blocked. API-key callers only
 * see delegations recorded under their userId; admin/session callers may
 * read any Multica issue key as a delegation (allowUnrecorded).
 *
 * NOTE: auth/store helpers are duplicated from ../route.ts because Next
 * route modules may only export route handlers; integrator may extract
 * them into lib/ later.
 */

const fallbackStore: DelegationStore = createInMemoryDelegationStore();

function delegationStore(): DelegationStore {
  return dbStoreOrDegraded('delegation', () => createDbDelegationStore(getDb()), fallbackStore);
}

export async function GET(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const __brainProxy = await maybeProxyToEluvixBrain(req);
  if (__brainProxy) return __brainProxy;
  // 'delegate' joins ApiKeyScope with the integrator wiring (cast until then).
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
    return NextResponse.json(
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
    );
  }
  if (identity.role === 'readonly') {
    return NextResponse.json(
      {
        error: {
          message: 'Forbidden: read-only users cannot read delegations.',
          type: 'insufficient_role',
          code: 'forbidden_readonly_user',
        },
      },
      { status: 403 }
    );
  }
  if (!hasDelegationScopes(identity.scopes)) {
    return NextResponse.json(
      {
        error: {
          message: 'Delegation requires a key scoped persona:secretary + delegate.',
          type: 'invalid_request_error',
          code: 'insufficient-scope',
        },
      },
      { status: 403 }
    );
  }

  const { id } = await context.params;
  const config = (getRouter().getConfig() as { delegation?: DelegationConfig })
    ?.delegation;
  const service = createDelegationService({ config, store: delegationStore() });
  try {
    const delegation = await service.getDelegation(decodeURIComponent(id ?? ''), {
      userId: identity.userId,
      allowUnrecorded: identity.via === 'admin' || identity.via === 'session',
    });
    return NextResponse.json(delegation, {
      headers: { 'x-eluvix-persona': 'secretary' },
    });
  } catch (err) {
    if (err instanceof DelegationError) {
      const status =
        err.code === 'invalid_input'
          ? 400
          : err.code === 'not_found'
            ? 404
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
}
