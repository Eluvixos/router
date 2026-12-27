import { maybeProxyToEluvixBrain } from '@/lib/eluvix-brain-proxy';
import { NextResponse } from 'next/server';
import { parseJsonBody } from '@/lib/persona-routes';
import {
  checkManifestScope,
  memoryCoreErrorResponse,
  requireSecretaryMemoryCaller,
  validScopeParam,
} from '@/lib/secretary-memory-routes';

export const dynamic = 'force-dynamic';

/**
 * Secretary memory inspector (Phase 1b).
 * GET /api/v1/secretary/memory?scope=&q=&kind=episodic|semantic|procedural|all&status=&limit=
 * Owner-scoped list/search across episodic (FTS5 BM25 + recency),
 * semantic candidates/confirmed, and procedural rules.
 * POST captures an episodic record (gated) or proposes a semantic
 * candidate / procedural rule (action=propose-candidate|propose-rule).
 * Promotion itself is tap-only via .../memory/promotions/decide.
 */
export async function GET(req: Request) {
  const __brainProxy = await maybeProxyToEluvixBrain(req);
  if (__brainProxy) return __brainProxy;
  const auth = await requireSecretaryMemoryCaller(req);
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  const url = new URL(req.url);
  const requestedScope = validScopeParam(url.searchParams.get('scope') ?? undefined);
  const gate = checkManifestScope(req, caller, requestedScope);
  if (!gate.ok) return gate.response;
  const scope = gate.effectiveScope;
  const kind = url.searchParams.get('kind') || 'all';
  const q = url.searchParams.get('q') || '';
  const status = url.searchParams.get('status') || undefined;
  const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get('limit') || '50', 10) || 50));
  try {
    const episodic =
      kind === 'all' || kind === 'episodic'
        ? q.trim()
          ? caller.core.searchEpisodic({ ownerId: caller.userId, scope, query: q, limit })
          : caller.core.listEpisodic({ ownerId: caller.userId, scope, limit })
        : undefined;
    const semantic =
      kind === 'all' || kind === 'semantic'
        ? caller.core.listSemantic({
            ownerId: caller.userId, scope,
            status: status as any, includeDecayed: true, limit,
          })
        : undefined;
    const procedural =
      kind === 'all' || kind === 'procedural'
        ? caller.core.listProcedural({ ownerId: caller.userId, scope, status: status as any, limit })
        : undefined;
    return NextResponse.json({
      ownerId: caller.userId,
      scope: scope ?? null,
      fts5: caller.core.fts5Available(),
      ...(episodic ? { episodic } : {}),
      ...(semantic ? { semantic } : {}),
      ...(procedural ? { procedural } : {}),
    });
  } catch (err) {
    return memoryCoreErrorResponse(err);
  }
}

export async function POST(req: Request) {
  const __brainProxy = await maybeProxyToEluvixBrain(req);
  if (__brainProxy) return __brainProxy;
  const auth = await requireSecretaryMemoryCaller(req, { write: true });
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body ?? {};
  const scope = validScopeParam(body.scope) ?? 'personal';
  const gate = checkManifestScope(req, caller, scope);
  if (!gate.ok) return gate.response;
  try {
    if (body.action === 'propose-candidate') {
      return NextResponse.json(
        caller.core.proposeSemanticCandidate({
          ownerId: caller.userId, scope,
          subject: String(body.subject ?? ''),
          predicate: String(body.predicate ?? ''),
          object: String(body.object ?? ''),
          confidence: typeof body.confidence === 'number' ? body.confidence : undefined,
          evidenceIds: Array.isArray(body.evidenceIds) ? body.evidenceIds : undefined,
          source: 'manual-propose',
        }),
        { status: 201 }
      );
    }
    if (body.action === 'propose-rule') {
      return NextResponse.json(
        caller.core.proposeProceduralRule({
          ownerId: caller.userId, scope,
          ruleKey: String(body.ruleKey ?? ''),
          ruleText: String(body.ruleText ?? ''),
          evidenceIds: Array.isArray(body.evidenceIds) ? body.evidenceIds : undefined,
        }),
        { status: 201 }
      );
    }
    const result = caller.core.captureEpisodic({
      ownerId: caller.userId,
      scope,
      manifestId: gate.manifest?.id ?? null,
      source: typeof body.source === 'string' ? body.source : 'rest-memory',
      text: String(body.text ?? body.content ?? ''),
      metadata: body.metadata && typeof body.metadata === 'object' ? body.metadata : undefined,
    });
    if (!result.stored) {
      return NextResponse.json(
        { error: { message: 'Memory write blocked by the forced memory gate.', code: 'memory_gate_blocked', rules: result.rules } },
        { status: 400 }
      );
    }
    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    return memoryCoreErrorResponse(err);
  }
}
