import { NextResponse } from 'next/server';
import {
  AUTONOMY_TASKS,
  SecretaryConsoleError,
  type AutonomyDefaults,
  type ScopeManifest,
} from '@eluvix/router-core';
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
  | { ok: true; caller: SecretaryMemoryCaller; manifest: ScopeManifest | null }
  | { ok: false; response: NextResponse }
> {
  const auth = await requireSecretaryMemoryCaller(req, opts);
  if (!auth.ok) return auth;
  const gate = checkManifestScope(req, auth.caller);
  if (!gate.ok) return gate;
  return { ok: true, caller: auth.caller, manifest: gate.manifest };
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
