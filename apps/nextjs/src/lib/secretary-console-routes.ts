import { NextResponse } from 'next/server';
import {
  AUTONOMY_TASKS,
  SecretaryConsoleError,
  type AutonomyDefaults,
  type ScopeManifest,
} from '@eluvixos/router-core';
import {
  checkManifestScope,
  requireSecretaryMemoryCaller,
  type SecretaryMemoryCaller,
} from '@/lib/secretary-memory-routes';

/**
 * Shared auth for Secretary console routes (Phase 1c): audit,
 * autonomy, commitments.
 *
 * Two-layer auth per AGENTS.md 4.3: middleware format-checks `elx_`
 * tokens on `/api/v1/secretary/*`; every handler resolves the proved
 * identity on disk (`resolveCallerIdentity` via
 * `requireSecretaryMemoryCaller`), requires `persona:secretary`, and
 * scopes all data to that owner. Identity is credential-derived —
 * never from body/query. When the caller presents
 * `x-eluvix-manifest`, it must be owner-valid (manifest-gated reads
 * narrow further per route); without one, the owner console sees the
 * owner's own data.
 */
export async function requireSecretaryConsoleCaller(
  req: Request,
  opts: { write?: boolean } = {}
): Promise<
  | {
      ok: true;
      caller: SecretaryMemoryCaller;
      manifest: ScopeManifest | null;
      effectiveScope?: string;
    }
  | { ok: false; response: NextResponse }
> {
  const auth = await requireSecretaryMemoryCaller(req, opts);
  if (!auth.ok) return auth;
  const gate = checkManifestScope(req, auth.caller);
  if (!gate.ok) return gate;
  return {
    ok: true,
    caller: auth.caller,
    manifest: gate.manifest,
    effectiveScope: gate.effectiveScope,
  };
}

export function consoleErrorResponse(err: unknown): NextResponse {
  if (err instanceof SecretaryConsoleError) {
    return NextResponse.json(
      { error: { message: err.message, code: err.code } },
      { status: err.code === 'not_found' ? 404 : 400 }
    );
  }
  throw err;
}

/** Exact autonomy response shape shared by GET and PUT (UI contract). */
export function autonomyResponseBody(defaults: AutonomyDefaults) {
  return {
    ownerId: defaults.ownerId,
    defaultMode: defaults.defaultMode,
    overrides: defaults.overrides,
    autonomyPerTask: defaults.effective,
    tasks: AUTONOMY_TASKS.map((t) => ({
      task: t.task,
      approval: t.approval,
      scopes: t.scopes,
      mode: defaults.effective[t.task],
      source: defaults.overrides[t.task] ? 'owner' : 'default',
    })),
    updatedAt: defaults.updatedAt,
  };
}

/**
 * Credential grant check for console sections: tap (session/admin
 * owner) and `*` pass; a named key needs the exact scope its
 * dedicated route requires. A manifest can only narrow this further.
 */
export function callerHasScope(
  caller: SecretaryMemoryCaller,
  scope: string
): boolean {
  if (caller.channel === 'tap') return true;
  const scopes = (caller.scopes ?? []).map((x) => x.trim().toLowerCase());
  return scopes.includes('*') || scopes.includes(scope.toLowerCase());
}
