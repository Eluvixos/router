import { NextResponse } from 'next/server';
import {
  addMemoryItem,
  gateTextForMemory,
  clearUserMemories,
  deleteMemoryItem,
  getMemoryItemById,
  invalidateUserCache,
  listMemoryItems,
  searchMemoryItems,
  captureEpisodicBestEffort,
  getSecretaryMemoryCore
} from '@eluvixos/router-core';
import { getConfig, getRouter } from '@/lib/router';
import { resolveCallerIdentity, type CallerIdentityResult } from '@/lib/caller-identity';

export const dynamic = 'force-dynamic';

/**
 * Memory data is per-user, so every handler scopes strictly to the
 * authenticated caller's identity (named elx_ key, admin bearer, or the
 * NextAuth session — see lib/caller-identity). A userId supplied via
 * query string or request body is deliberately ignored: it must never
 * widen access beyond the caller's own store.
 */
function unauthorized(identity: Extract<CallerIdentityResult, { ok: false }>) {
  return NextResponse.json(
    {
      error: {
        message:
          identity.reason === 'invalid-key'
            ? 'Incorrect API key provided.'
            : 'You must provide a valid API key or an authenticated session.',
        code: identity.reason === 'invalid-key' ? 'invalid_api_key' : 'unauthorized'
      }
    },
    { status: 401 }
  );
}

export async function GET(req: Request) {
  // VALID_SCOPES has no dedicated 'memory' scope; memory is chat-adjacent
  // (recall feeds chat, writes come from chat turns), so the 'chat' scope
  // governs it. Without this, a key minted for e.g. embeddings only could
  // read the caller's memory partition.
  const identity = await resolveCallerIdentity(req, { requiredScope: 'chat' });
  if (!identity.ok) {
    return unauthorized(identity);
  }
  const userId = identity.userId;

  const url = new URL(req.url);
  const query = url.searchParams.get('q') || url.searchParams.get('query') || '';
  const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get('limit') || '50', 10) || 50));

  const config = getConfig();
  const router = getRouter();
  const contextProvider = router.getContextProvider();
  const providerHealthy = contextProvider ? await contextProvider.health().catch(() => false) : true;

  if (query.trim().length > 0 && contextProvider) {
    try {
      const recall = await contextProvider.recall(
        query,
        { userId, origin: 'client' },
        config.memory?.recallBudgetTokens ?? 600
      );
      return NextResponse.json({
        enabled: Boolean(config.memory?.enabled),
        provider: config.memory?.provider || 'builtin',
        healthy: providerHealthy,
        userId,
        recall
      });
    } catch {
      // Fall back to local SQLite search if external memory container is unreachable
    }
  }

  const items = query.trim()
    ? searchMemoryItems(query, userId, limit)
    : listMemoryItems(userId, limit);

  return NextResponse.json({
    enabled: Boolean(config.memory?.enabled),
    provider: config.memory?.provider || 'builtin',
    healthy: providerHealthy,
    userId,
    items
  });
}

export async function POST(req: Request) {
  const identity = await resolveCallerIdentity(req, { requiredScope: 'chat' });
  if (!identity.ok) {
    return unauthorized(identity);
  }
  if (identity.role === 'readonly') {
    return NextResponse.json({ error: 'Forbidden: read-only users cannot modify memory items' }, { status: 403 });
  }
  const userId = identity.userId;

  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const router = getRouter();
  const contextProvider = router.getContextProvider();

  if (body?.action === 'commit' && contextProvider?.commit) {
    await contextProvider.commit({
      userId,
      sessionId: body?.sessionId,
      origin: 'client'
    });
    return NextResponse.json({ success: true, action: 'commit', userId });
  }

  const rawContent = typeof body?.content === 'string' ? body.content.trim() : '';
  if (!rawContent) {
    return NextResponse.json({ error: "'content' string is required" }, { status: 400 });
  }
  // Forced-strength memory gate (Phase 1a hole closure): REST memory
  // writes pass the same gateTextForMemory as MCP store / ingestion.
  // Injection is blocked fail-closed; PII is stored redacted.
  const gated = gateTextForMemory(rawContent, {
    promptGuard: getConfig().promptGuard,
    privacyGuard: getConfig().privacyGuard,
  });
  if (gated.action === 'blocked') {
    return NextResponse.json(
      {
        error: {
          message: 'Memory write blocked by the forced memory gate.',
          code: 'memory_gate_blocked',
          rules: gated.rules,
        },
      },
      { status: 400 }
    );
  }
  const content = gated.text;

  const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : undefined;
  // Phase 1b: REST memory writes also land in the episodic core under
  // their (validated) secretary scope partition.
  const episodicScope =
    typeof body?.scope === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(body.scope)
      ? body.scope
      : 'personal';
  const item = addMemoryItem({
    userId,
    sessionId,
    uri: typeof body?.uri === 'string' ? body.uri : undefined,
    level: body?.level === 'L0' || body?.level === 'L1' || body?.level === 'L2' ? body.level : 'L1',
    content,
    metadata: body?.metadata && typeof body.metadata === 'object' ? body.metadata : undefined
  });
  captureEpisodicBestEffort({
    ownerId: userId,
    scope: episodicScope,
    source: 'rest-memory',
    text: content,
    // Exact linkage so DELETE removes this note's copy only.
    legacyId: item?.id,
  });

  // Also sync manual memory notes to the active external ContextProvider (e.g., OpenViking / Mem0)
  if (contextProvider && contextProvider.id !== 'builtin') {
    await contextProvider
      .remember(
        { user: { role: 'user', content }, assistant: '' },
        { userId, sessionId, origin: 'client' }
      )
      .catch(() => {});
  }

  return NextResponse.json({ success: true, item });
}

export async function DELETE(req: Request) {
  const identity = await resolveCallerIdentity(req, { requiredScope: 'chat' });
  if (!identity.ok) {
    return unauthorized(identity);
  }
  if (identity.role === 'readonly') {
    return NextResponse.json({ error: 'Forbidden: read-only users cannot delete memory items' }, { status: 403 });
  }
  const userId = identity.userId;

  const url = new URL(req.url);
  const idParam = url.searchParams.get('id');
  const clearAll = url.searchParams.get('clearAll') === 'true';

  if (clearAll) {
    const deletedCount = clearUserMemories(userId);
    // Episodic copies of REST/MCP memory writes go too — a cleared
    // note must not remain remembered in the secretary core.
    try {
      getSecretaryMemoryCore().deleteEpisodicForLegacyDelete({ ownerId: userId, clearAll: true });
    } catch { /* core unavailable: legacy deletion still stands */ }
    // Answers derived from the cleared memories must stop being served
    // from the response cache immediately (audit M-10).
    invalidateUserCache(userId);
    return NextResponse.json({ success: true, deletedCount, userId });
  }

  if (!idParam) {
    return NextResponse.json({ error: "Provide '?id=<number>' or '?clearAll=true'" }, { status: 400 });
  }

  const parsedId = parseInt(idParam, 10);
  if (!Number.isFinite(parsedId) || parsedId <= 0) {
    return NextResponse.json({ error: "Invalid '?id=<number>' parameter" }, { status: 400 });
  }

  // Direct lookup (no 500-row window): older notes delete cleanly too.
  const existing = getMemoryItemById(parsedId, userId);
  // Scoped delete: the item is removed only if it belongs to the caller.
  const deleted = deleteMemoryItem(parsedId, userId);
  if (deleted) {
    try {
      getSecretaryMemoryCore().deleteEpisodicForLegacyDelete({
        ownerId: userId,
        legacyId: parsedId,
        // Fallback for copies captured before legacy linkage existed.
        query: existing?.content ? String(existing.content) : undefined,
      });
    } catch { /* core unavailable: legacy deletion still stands */ }
  }
  if (deleted) {
    invalidateUserCache(userId);
  }
  return NextResponse.json({ success: deleted });
}
