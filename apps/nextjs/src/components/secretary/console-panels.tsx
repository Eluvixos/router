'use client';

/**
 * Secretary console panels (Phase 1c UI): the visible brain.
 *
 * Every panel reads/writes the real owner-scoped APIs under
 * /api/v1/secretary/* — no simulated data. Identity is
 * credential-derived server-side; when a scope manifest is active in
 * the console it rides along as `x-eluvix-manifest` so reads narrow
 * to that scope and tap actions outside it are refused server-side.
 * Tap-only actions (promotion, debrief resolve, forget) send no
 * channel claim: the server derives the channel from the credential
 * and refuses voice/api credentials with `tap_required`.
 */

import { useCallback, useEffect, useState } from 'react';
import {
  AUTONOMY_MODES,
  SECRETARY_SCOPES,
  auditSummary,
  autonomyDiff,
  chatCompletionText,
  debriefQueue,
  forgetProofLines,
  formatConfidence,
  groupEpisodicByDay,
  promotionBatch,
  type AuditEventView,
  type AutonomyMode,
  type AutonomyTaskView,
  type DebriefItemView,
  type EpisodicItem,
  type ForgetResultView,
  type ProceduralItem,
  type PromotionDecision,
  type SemanticItem,
} from '@/lib/secretary-console-ui';

export interface ConsoleManifest {
  id: string;
  scope: string;
  purpose: string;
  modelCeiling: string;
  readableSources: Array<{ source: string; access: string }>;
  callableTools: Array<{ tool: string; approval: string; maxCalls: number }>;
  memory: { readPartitions: string[]; writePartition: string; semanticPromotion: string };
  autonomyPerTask: Record<string, string>;
  expiresAt: string;
}

export interface PanelProps {
  manifest: ConsoleManifest | null;
  notify: (msg: string) => void;
  fail: (msg: string) => void;
}

async function api(
  manifest: ConsoleManifest | null,
  path: string,
  init?: RequestInit
): Promise<{ ok: boolean; status: number; json: Record<string, unknown> }> {
  const res = await fetch(path, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(manifest ? { 'x-eluvix-manifest': manifest.id } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { ok: res.ok, status: res.status, json };
}

function errText(json: Record<string, unknown>, status: number): string {
  const err = json.error as { message?: string; code?: string } | undefined;
  return err?.message
    ? `${err.message}${err.code ? ` (${err.code})` : ''}`
    : `Request failed (HTTP ${status}).`;
}

const card = 'rounded-lg border bg-slate-900/70 p-4 space-y-3';
const input =
  'bg-slate-950 border border-slate-700 rounded-sm px-2 py-1 text-xs text-slate-100';
const btn =
  'px-2.5 py-1 text-xs rounded-sm border border-slate-700 bg-slate-900 hover:bg-slate-800 disabled:opacity-50';
const chip =
  'text-[10px] font-mono px-1.5 py-0.5 rounded-sm bg-slate-800 text-slate-300';

function useLoad<T>(
  loader: () => Promise<T | null>,
  deps: unknown[]
): { data: T | null; reload: () => void } {
  const [data, setData] = useState<T | null>(null);
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => {
      void loader().then((value) => {
        if (live && value !== null) setData(value);
      });
    }, 0);
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick, ...deps]);
  return { data, reload };
}

// ---------------------------------------------------------------------------
// Memory browser: episodic timeline + semantic facts w/ provenance
// ---------------------------------------------------------------------------

interface MemoryData {
  episodic: EpisodicItem[];
  semantic: SemanticItem[];
  procedural: ProceduralItem[];
  fts5: boolean;
}

export function MemoryBrowserPanel({ manifest, fail }: PanelProps) {
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState('');
  const [searchTick, setSearchTick] = useState(0);
  const { data } = useLoad<MemoryData>(async () => {
    const params = new URLSearchParams({ kind: 'all', limit: '100' });
    if (query.trim()) params.set('q', query.trim());
    if (scope) params.set('scope', scope);
    const { ok, status, json } = await api(
      manifest,
      `/api/v1/secretary/memory?${params}`
    );
    if (!ok) {
      fail(errText(json, status));
      return null;
    }
    return {
      episodic: (json.episodic as EpisodicItem[]) ?? [],
      semantic: (json.semantic as SemanticItem[]) ?? [],
      procedural: (json.procedural as ProceduralItem[]) ?? [],
      fts5: Boolean(json.fts5),
    };
  }, [manifest?.id, searchTick]);

  return (
    <section className={`${card} border-teal-500/30`}>
      <h2 className="text-sm font-semibold text-teal-300">
        Memory Browser — the visible brain
      </h2>
      <form
        className="flex flex-wrap gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          setSearchTick((t) => t + 1);
        }}
      >
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search episodic memory (full-text)"
          className={`${input} flex-1 min-w-[180px]`}
        />
        <select
          value={scope}
          onChange={(e) => setScope(e.target.value)}
          className={input}
        >
          <option value="">all scopes</option>
          {SECRETARY_SCOPES.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
        <button type="submit" className={btn}>
          Search
        </button>
        {data && (
          <span className={chip}>{data.fts5 ? 'FTS5 on' : 'FTS5 unavailable'}</span>
        )}
      </form>
      {!data ? (
        <p className="text-xs text-slate-400">Loading memory…</p>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="space-y-2 max-h-[32rem] overflow-y-auto pr-1">
            <h3 className="text-xs font-semibold text-slate-300">
              Episodic timeline ({data.episodic.length})
            </h3>
            {groupEpisodicByDay(data.episodic).map((group) => (
              <div key={group.day}>
                <div className="text-[11px] font-mono text-teal-300">{group.day}</div>
                {group.items.map((item) => (
                  <div
                    key={item.id}
                    className="p-2 rounded-sm border border-slate-800 bg-slate-950/50 text-xs space-y-1"
                  >
                    <div className="text-slate-100">{item.text}</div>
                    <div className="flex flex-wrap gap-1">
                      <span className={chip}>{item.scope}</span>
                      <span className={chip}>{item.source}</span>
                      <span className={chip}>{item.sensitivity}</span>
                      <span className={chip}>
                        {new Date(item.capturedAt).toLocaleTimeString()}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            ))}
            {data.episodic.length === 0 && (
              <p className="text-xs text-slate-400">No episodic records.</p>
            )}
          </div>
          <div className="space-y-2 max-h-[32rem] overflow-y-auto pr-1">
            <h3 className="text-xs font-semibold text-slate-300">
              Semantic facts ({data.semantic.length}) · procedural rules (
              {data.procedural.length})
            </h3>
            {data.semantic.map((fact) => (
              <div
                key={fact.id}
                className="p-2 rounded-sm border border-slate-800 bg-slate-950/50 text-xs space-y-1"
              >
                <div className="text-slate-100">
                  {fact.subject} <span className="text-teal-300">{fact.predicate}</span>{' '}
                  {fact.object}
                </div>
                <div className="flex flex-wrap gap-1">
                  <span className={chip}>{fact.status}</span>
                  <span className={chip}>{fact.scope}</span>
                  <span className={chip}>confidence {formatConfidence(fact)}</span>
                  <span className={chip}>evidence {fact.evidenceIds.length}</span>
                  {fact.sensitiveCategory && (
                    <span className={chip}>sensitive: {fact.sensitiveCategory}</span>
                  )}
                  <span className={chip}>
                    seen {fact.firstSeen.slice(0, 10)} → {fact.lastSeen.slice(0, 10)}
                  </span>
                </div>
              </div>
            ))}
            {data.procedural.map((rule) => (
              <div
                key={rule.id}
                className="p-2 rounded-sm border border-slate-800 bg-slate-950/50 text-xs space-y-1"
              >
                <div className="text-slate-100">
                  <span className="font-mono text-teal-300">{rule.ruleKey}</span>{' '}
                  v{rule.version}: {rule.ruleText}
                </div>
                <div className="flex flex-wrap gap-1">
                  <span className={chip}>{rule.status}</span>
                  <span className={chip}>{rule.scope}</span>
                  <span className={chip}>evidence {rule.evidenceIds.length}</span>
                  {rule.conflictWith && (
                    <span className={chip}>conflicts with {rule.conflictWith}</span>
                  )}
                </div>
              </div>
            ))}
            {data.semantic.length === 0 && data.procedural.length === 0 && (
              <p className="text-xs text-slate-400">No facts or rules yet.</p>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Promotion queue: batched tap
// ---------------------------------------------------------------------------

export function PromotionQueuePanel({ manifest, notify, fail }: PanelProps) {
  const [marks, setMarks] = useState<Record<string, PromotionDecision | undefined>>({});
  const [busy, setBusy] = useState(false);
  const { data, reload } = useLoad<{
    semantic: SemanticItem[];
    procedural: ProceduralItem[];
  }>(async () => {
    const { ok, status, json } = await api(
      manifest,
      '/api/v1/secretary/memory?kind=all&status=candidate&limit=100'
    );
    if (!ok) {
      fail(errText(json, status));
      return null;
    }
    return {
      semantic: ((json.semantic as SemanticItem[]) ?? []).filter(
        (f) => f.status === 'candidate'
      ),
      procedural: ((json.procedural as ProceduralItem[]) ?? []).filter(
        (r) => r.status === 'candidate'
      ),
    };
  }, [manifest?.id]);

  const decide = async (kind: 'semantic' | 'procedural') => {
    const ids = new Set(
      (kind === 'semantic' ? data?.semantic : data?.procedural)?.map((i) => i.id)
    );
    const decisions = promotionBatch(
      Object.fromEntries(Object.entries(marks).filter(([id]) => ids.has(id)))
    );
    if (decisions.length === 0) return;
    setBusy(true);
    try {
      const { ok, status, json } = await api(
        manifest,
        '/api/v1/secretary/memory/promotions/decide',
        { method: 'POST', body: JSON.stringify({ kind, decisions }) }
      );
      if (!ok) {
        fail(errText(json, status));
        return;
      }
      const results = (json.results as Array<{ ok: boolean }>) ?? [];
      notify(
        `Promotion tap applied: ${results.filter((r) => r.ok).length}/${decisions.length} ${kind} decisions.`
      );
      setMarks({});
      reload();
    } finally {
      setBusy(false);
    }
  };

  const markButtons = (id: string) => (
    <div className="flex gap-1.5">
      <button
        className={`${btn} ${marks[id] === 'approve' ? 'bg-emerald-700 text-white' : ''}`}
        onClick={() => setMarks((m) => ({ ...m, [id]: 'approve' }))}
      >
        Approve
      </button>
      <button
        className={`${btn} ${marks[id] === 'reject' ? 'bg-rose-700 text-white' : ''}`}
        onClick={() => setMarks((m) => ({ ...m, [id]: 'reject' }))}
      >
        Reject
      </button>
      {marks[id] && (
        <button
          className={btn}
          onClick={() => setMarks((m) => ({ ...m, [id]: undefined }))}
        >
          Clear
        </button>
      )}
    </div>
  );

  const marked = promotionBatch(marks).length;
  return (
    <section className={`${card} border-amber-500/30`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-amber-300">
          Promotion Queue — remember everything, promote on tap
        </h2>
        <span className={chip}>{marked} marked · unmarked stays candidate</span>
      </div>
      {!data ? (
        <p className="text-xs text-slate-400">Loading candidates…</p>
      ) : data.semantic.length === 0 && data.procedural.length === 0 ? (
        <p className="text-xs text-slate-400">No promotion candidates waiting.</p>
      ) : (
        <div className="space-y-3">
          {data.semantic.map((fact) => (
            <div
              key={fact.id}
              className="flex flex-wrap items-center justify-between gap-2 p-2 rounded-sm border border-slate-800 bg-slate-950/50 text-xs"
            >
              <div>
                <div className="text-slate-100">
                  {fact.subject} <span className="text-amber-300">{fact.predicate}</span>{' '}
                  {fact.object}
                </div>
                <div className="flex flex-wrap gap-1 mt-1">
                  <span className={chip}>{fact.scope}</span>
                  <span className={chip}>confidence {formatConfidence(fact)}</span>
                  <span className={chip}>evidence {fact.evidenceIds.length}</span>
                  {fact.sensitiveCategory && (
                    <span className={chip}>sensitive: {fact.sensitiveCategory}</span>
                  )}
                </div>
              </div>
              {markButtons(fact.id)}
            </div>
          ))}
          {data.procedural.map((rule) => (
            <div
              key={rule.id}
              className="flex flex-wrap items-center justify-between gap-2 p-2 rounded-sm border border-slate-800 bg-slate-950/50 text-xs"
            >
              <div>
                <div className="text-slate-100">
                  <span className="font-mono text-amber-300">{rule.ruleKey}</span>:{' '}
                  {rule.ruleText}
                </div>
                <div className="flex flex-wrap gap-1 mt-1">
                  <span className={chip}>procedural</span>
                  <span className={chip}>{rule.scope}</span>
                  <span className={chip}>evidence {rule.evidenceIds.length}</span>
                </div>
              </div>
              {markButtons(rule.id)}
            </div>
          ))}
          <div className="flex flex-wrap gap-2">
            <button
              disabled={busy || marked === 0}
              onClick={() => void decide('semantic')}
              className="px-3 py-1 text-xs rounded-sm bg-emerald-600 hover:bg-emerald-500 text-white disabled:opacity-50"
            >
              Tap: apply marked fact decisions
            </button>
            <button
              disabled={busy || marked === 0}
              onClick={() => void decide('procedural')}
              className="px-3 py-1 text-xs rounded-sm bg-emerald-700 hover:bg-emerald-600 text-white disabled:opacity-50"
            >
              Tap: apply marked rule decisions
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Debrief backlog: schedule + resolve one at a time
// ---------------------------------------------------------------------------

export function DebriefPanel({ manifest, notify, fail }: PanelProps) {
  const [resolution, setResolution] = useState('');
  const [busy, setBusy] = useState(false);
  const { data, reload } = useLoad<{ items: DebriefItemView[]; surface?: unknown }>(
    async () => {
      const { ok, status, json } = await api(
        manifest,
        '/api/v1/secretary/debrief?idleMinutes=9999'
      );
      if (!ok) {
        fail(errText(json, status));
        return null;
      }
      return {
        items: (json.items as DebriefItemView[]) ?? [],
        surface: json.surface,
      };
    },
    [manifest?.id]
  );

  const queue = data ? debriefQueue(data.items, new Date().toISOString()) : [];
  const current = queue[0] ?? null;

  const act = async (path: string, body: Record<string, unknown>, msg: string) => {
    setBusy(true);
    try {
      const { ok, status, json } = await api(manifest, path, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      if (!ok) {
        fail(errText(json, status));
        return;
      }
      notify(msg);
      setResolution('');
      reload();
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={`${card} border-violet-500/30`}>
      <h2 className="text-sm font-semibold text-violet-300">
        Debrief Backlog — one question at a time, at idle moments
      </h2>
      {!data ? (
        <p className="text-xs text-slate-400">Loading debrief backlog…</p>
      ) : !current ? (
        <p className="text-xs text-slate-400">
          Backlog clear. Nothing is waiting on your word.
        </p>
      ) : (
        <div className="space-y-3">
          <div className="p-3 rounded-sm border border-violet-500/40 bg-slate-950/60 space-y-2">
            <div className="flex flex-wrap gap-1">
              <span className={chip}>{current.kind}</span>
              <span className={chip}>{current.scope}</span>
              <span className={chip}>{current.status}</span>
              {current.scheduledFor && (
                <span className={chip}>
                  scheduled {new Date(current.scheduledFor).toLocaleString()}
                </span>
              )}
              <span className={chip}>{queue.length} in backlog</span>
            </div>
            <p className="text-sm text-slate-100">{current.question}</p>
            {current.proposedGuess && (
              <p className="text-xs text-slate-300">
                Proposed guess: <span className="text-violet-200">{current.proposedGuess}</span>
              </p>
            )}
            <input
              value={resolution}
              onChange={(e) => setResolution(e.target.value)}
              placeholder="Your resolution (creates a promotion candidate)"
              className={`${input} w-full`}
            />
            <div className="flex flex-wrap gap-2">
              <button
                disabled={busy || !resolution.trim()}
                onClick={() =>
                  void act(
                    '/api/v1/secretary/debrief/resolve',
                    { id: current.id, resolution: resolution.trim() },
                    'Debrief resolved; candidate queued for promotion tap.'
                  )
                }
                className="px-3 py-1 text-xs rounded-sm bg-violet-600 hover:bg-violet-500 text-white disabled:opacity-50"
              >
                Resolve (Tap)
              </button>
              {current.proposedGuess && current.semantic && (
                <button
                  disabled={busy}
                  onClick={() =>
                    void act(
                      '/api/v1/secretary/debrief/resolve',
                      {
                        id: current.id,
                        resolution: resolution.trim() || current.proposedGuess,
                        approveGuess: true,
                      },
                      'Guess approved and confirmed in the same tap.'
                    )
                  }
                  className="px-3 py-1 text-xs rounded-sm bg-emerald-600 hover:bg-emerald-500 text-white disabled:opacity-50"
                >
                  Approve guess (Tap)
                </button>
              )}
              <button
                disabled={busy}
                onClick={() =>
                  void act(
                    '/api/v1/secretary/debrief',
                    { action: 'schedule', id: current.id, deferMinutes: 60 * 24 },
                    'Deferred to tomorrow.'
                  )
                }
                className={btn}
              >
                Defer 1 day
              </button>
              <button
                disabled={busy}
                onClick={() =>
                  void act(
                    '/api/v1/secretary/debrief',
                    { action: 'schedule', id: current.id, deferMinutes: 60 * 24 * 7 },
                    'Deferred a week.'
                  )
                }
                className={btn}
              >
                Defer 1 week
              </button>
              <button
                disabled={busy}
                onClick={() =>
                  void act(
                    '/api/v1/secretary/debrief/resolve',
                    { id: current.id, resolution: resolution.trim(), dismiss: true },
                    'Debrief dismissed.'
                  )
                }
                className={btn}
              >
                Dismiss
              </button>
            </div>
          </div>
          {queue.length > 1 && (
            <div className="space-y-1">
              <div className="text-[11px] text-slate-400">
                Waiting behind this one (never asked mid-task):
              </div>
              {queue.slice(1, 6).map((item) => (
                <div key={item.id} className="text-xs text-slate-400 truncate">
                  • [{item.kind}] {item.question}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Scope / manifest editor
// ---------------------------------------------------------------------------

export function ManifestPanel({
  manifest,
  setManifest,
  notify,
  fail,
}: PanelProps & { setManifest: (m: ConsoleManifest | null) => void }) {
  const [scope, setScope] = useState<string>('projects');
  const [purpose, setPurpose] = useState('');
  const [ttlHours, setTtlHours] = useState('8');
  const [notices, setNotices] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  const mint = async (switchFrom: boolean) => {
    setBusy(true);
    try {
      const { ok, status, json } = await api(null, '/api/v1/secretary/manifests', {
        method: 'POST',
        body: JSON.stringify({
          scope,
          ...(purpose.trim() ? { purpose: purpose.trim() } : {}),
          ...(Number(ttlHours) > 0 ? { ttlHours: Number(ttlHours) } : {}),
          ...(switchFrom && manifest
            ? { switchFromManifestId: manifest.id }
            : {}),
        }),
      });
      if (!ok) {
        fail(errText(json, status));
        const secretary = json.secretary as { notices?: string[] } | undefined;
        setNotices(secretary?.notices ?? []);
        return;
      }
      setManifest(json.manifest as ConsoleManifest);
      setNotices((json.notices as string[]) ?? []);
      notify(
        switchFrom
          ? `Scope switched to ${scope}; old manifest closed, packets do not carry over.`
          : `Manifest minted for scope ${scope}. Console reads now narrow to it.`
      );
    } finally {
      setBusy(false);
    }
  };

  const close = async () => {
    if (!manifest) return;
    setBusy(true);
    try {
      const { ok, status, json } = await api(
        null,
        `/api/v1/secretary/manifests/${encodeURIComponent(manifest.id)}/close`,
        { method: 'POST', body: '{}' }
      );
      if (!ok) {
        fail(errText(json, status));
        return;
      }
      setManifest(null);
      notify('Manifest closed. Console is back to the owner-wide view.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={`${card} border-sky-500/30`}>
      <h2 className="text-sm font-semibold text-sky-300">
        Scope / Manifest Editor — local-first brain, cloud per manifest
      </h2>
      <p className="text-xs text-slate-400">
        Grants are intersected server-side from your proved identity; nothing
        typed here can widen them. Private scopes (health, family) fail closed
        without their domain grant.
      </p>
      <div className="flex flex-wrap gap-2">
        <select value={scope} onChange={(e) => setScope(e.target.value)} className={input}>
          {SECRETARY_SCOPES.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
        <input
          value={purpose}
          onChange={(e) => setPurpose(e.target.value)}
          placeholder="Purpose (optional)"
          className={`${input} flex-1 min-w-[160px]`}
        />
        <input
          value={ttlHours}
          onChange={(e) => setTtlHours(e.target.value)}
          type="number"
          min="1"
          className={`${input} w-20`}
          aria-label="TTL hours"
        />
        <button disabled={busy} onClick={() => void mint(false)} className={btn}>
          Mint manifest
        </button>
        {manifest && (
          <>
            <button disabled={busy} onClick={() => void mint(true)} className={btn}>
              Switch scope (close current)
            </button>
            <button disabled={busy} onClick={() => void close()} className={btn}>
              Close manifest
            </button>
          </>
        )}
      </div>
      {notices.map((n, i) => (
        <div key={i} className="text-xs text-amber-200">
          {n}
        </div>
      ))}
      {manifest ? (
        <div className="p-3 rounded-sm border border-slate-800 bg-slate-950/60 text-xs space-y-2">
          <div className="flex flex-wrap gap-1">
            <span className={chip}>scope {manifest.scope}</span>
            <span className={chip}>ceiling {manifest.modelCeiling}</span>
            <span className={chip}>
              expires {new Date(manifest.expiresAt).toLocaleString()}
            </span>
            <span className={chip}>id {manifest.id.slice(0, 12)}…</span>
          </div>
          <div>
            <span className="text-slate-400">Readable sources: </span>
            {manifest.readableSources.map((s) => `${s.source} (${s.access})`).join(', ') ||
              'none'}
          </div>
          <div>
            <span className="text-slate-400">Memory partitions: </span>
            read [{manifest.memory.readPartitions.join(', ')}] · write{' '}
            {manifest.memory.writePartition} · promotion{' '}
            {manifest.memory.semanticPromotion}
          </div>
          <div className="max-h-32 overflow-y-auto">
            <span className="text-slate-400">Callable tools: </span>
            {manifest.callableTools
              .map((t) => `${t.tool} [${t.approval}, ≤${t.maxCalls}]`)
              .join(' · ')}
          </div>
        </div>
      ) : (
        <p className="text-xs text-slate-400">
          No active manifest — the owner console sees your whole brain. Mint one
          to preview exactly what a scoped conversation may read.
        </p>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Autonomy-per-task matrix
// ---------------------------------------------------------------------------

export function AutonomyMatrixPanel({ manifest, notify, fail }: PanelProps) {
  const [edited, setEdited] = useState<Record<string, AutonomyMode>>({});
  const [busy, setBusy] = useState(false);
  const { data, reload } = useLoad<{ tasks: AutonomyTaskView[]; updatedAt: string | null }>(
    async () => {
      const { ok, status, json } = await api(null, '/api/v1/secretary/autonomy');
      if (!ok) {
        fail(errText(json, status));
        return null;
      }
      return {
        tasks: (json.tasks as AutonomyTaskView[]) ?? [],
        updatedAt: (json.updatedAt as string | null) ?? null,
      };
    },
    []
  );

  const diff = data ? autonomyDiff(data.tasks, edited) : {};
  const save = async () => {
    if (Object.keys(diff).length === 0) return;
    setBusy(true);
    try {
      const { ok, status, json } = await api(null, '/api/v1/secretary/autonomy', {
        method: 'PUT',
        body: JSON.stringify({ autonomyPerTask: diff }),
      });
      if (!ok) {
        fail(errText(json, status));
        return;
      }
      notify(
        `Autonomy defaults saved for ${Object.keys(diff).length} task(s); applied at manifest mint.`
      );
      setEdited({});
      reload();
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={`${card} border-orange-500/30`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-orange-300">
          Autonomy per Task — default prepare-and-tap
        </h2>
        <button
          disabled={busy || Object.keys(diff).length === 0}
          onClick={() => void save()}
          className="px-3 py-1 text-xs rounded-sm bg-orange-600 hover:bg-orange-500 text-white disabled:opacity-50"
        >
          Save {Object.keys(diff).length || ''} change(s)
        </button>
      </div>
      <p className="text-xs text-slate-400">
        Tap-class tools stay tap-gated by their approval class; autonomy here
        controls whether the Secretary may act without preparing a tap first.
        {manifest
          ? ` Active manifest (${manifest.scope}) carries its own snapshot.`
          : ''}
      </p>
      {!data ? (
        <p className="text-xs text-slate-400">Loading autonomy matrix…</p>
      ) : (
        <div className="max-h-[28rem] overflow-y-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-left text-slate-400">
                <th className="py-1 pr-2">Task</th>
                <th className="py-1 pr-2">Approval</th>
                <th className="py-1 pr-2">Scopes</th>
                <th className="py-1">Mode</th>
              </tr>
            </thead>
            <tbody>
              {data.tasks.map((task) => (
                <tr key={task.task} className="border-t border-slate-800">
                  <td className="py-1 pr-2 font-mono text-slate-100">
                    {task.task}
                    {task.source === 'owner' && (
                      <span className="text-orange-300"> •</span>
                    )}
                  </td>
                  <td className="py-1 pr-2">{task.approval}</td>
                  <td className="py-1 pr-2 text-slate-400">{task.scopes.join(', ')}</td>
                  <td className="py-1">
                    <select
                      value={edited[task.task] ?? task.mode}
                      onChange={(e) =>
                        setEdited((m) => ({
                          ...m,
                          [task.task]: e.target.value as AutonomyMode,
                        }))
                      }
                      className={input}
                    >
                      {AUTONOMY_MODES.map((mode) => (
                        <option key={mode} value={mode}>
                          {mode}
                        </option>
                      ))}
                    </select>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Commitments board
// ---------------------------------------------------------------------------

interface CommitmentItemView {
  kind: string;
  id: string;
  title: string;
  status: string;
  dueAt: string | null;
  needsUser: boolean;
  overdue: boolean;
  detail?: string;
}

export function CommitmentsPanel({ manifest, fail }: PanelProps) {
  const [windowDays, setWindowDays] = useState('7');
  const { data, reload } = useLoad<{
    counts: Record<string, number>;
    items: CommitmentItemView[];
    excludedSections: Array<{ section: string; reason: string }>;
  }>(async () => {
    const { ok, status, json } = await api(
      manifest,
      `/api/v1/secretary/commitments?windowDays=${encodeURIComponent(windowDays)}`
    );
    if (!ok) {
      fail(errText(json, status));
      return null;
    }
    return {
      counts: (json.counts as Record<string, number>) ?? {},
      items: (json.items as CommitmentItemView[]) ?? [],
      excludedSections:
        (json.excludedSections as Array<{ section: string; reason: string }>) ?? [],
    };
  }, [manifest?.id, windowDays]);

  return (
    <section className={`${card} border-emerald-500/30`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-emerald-300">Commitments Board</h2>
        <div className="flex gap-2 items-center">
          <select
            value={windowDays}
            onChange={(e) => setWindowDays(e.target.value)}
            className={input}
          >
            <option value="1">next day</option>
            <option value="7">next 7 days</option>
            <option value="30">next 30 days</option>
          </select>
          <button onClick={reload} className={btn}>
            Refresh
          </button>
        </div>
      </div>
      {!data ? (
        <p className="text-xs text-slate-400">Loading commitments…</p>
      ) : (
        <div className="space-y-2">
          <div className="flex flex-wrap gap-1">
            <span className={chip}>needs you: {data.counts.totalNeedsUser ?? 0}</span>
            <span className={chip}>reminders due: {data.counts.remindersDue ?? 0}</span>
            <span className={chip}>
              delegations active: {data.counts.delegationsActive ?? 0}
            </span>
            <span className={chip}>
              approvals pending: {data.counts.approvalsPending ?? 0}
            </span>
            {data.excludedSections.map((s) => (
              <span key={s.section} className={chip}>
                {s.section} withheld ({s.reason})
              </span>
            ))}
          </div>
          {data.items.length === 0 ? (
            <p className="text-xs text-slate-400">Nothing due in this window.</p>
          ) : (
            data.items.map((item) => (
              <div
                key={`${item.kind}-${item.id}`}
                className="flex flex-wrap items-center justify-between gap-2 p-2 rounded-sm border border-slate-800 bg-slate-950/50 text-xs"
              >
                <div>
                  <span className="text-slate-100">{item.title}</span>
                  {item.detail && (
                    <span className="text-slate-400"> — {item.detail}</span>
                  )}
                </div>
                <div className="flex gap-1">
                  <span className={chip}>{item.kind}</span>
                  <span className={chip}>{item.status}</span>
                  {item.dueAt && (
                    <span className={chip}>
                      {new Date(item.dueAt).toLocaleString()}
                    </span>
                  )}
                  {item.overdue && (
                    <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-sm bg-rose-500/20 text-rose-300">
                      overdue
                    </span>
                  )}
                  {item.needsUser && (
                    <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-sm bg-amber-500/20 text-amber-300">
                      needs you
                    </span>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Audit view: included / excluded packets
// ---------------------------------------------------------------------------

export function AuditPanel({ manifest, fail }: PanelProps) {
  const [action, setAction] = useState('');
  const [tick, setTick] = useState(0);
  const { data } = useLoad<{ events: AuditEventView[] }>(async () => {
    const params = new URLSearchParams({ limit: '50' });
    if (action.trim()) params.set('action', action.trim());
    if (manifest) params.set('manifestId', manifest.id);
    const { ok, status, json } = await api(
      manifest,
      `/api/v1/secretary/audit?${params}`
    );
    if (!ok) {
      fail(errText(json, status));
      return null;
    }
    return { events: (json.events as AuditEventView[]) ?? [] };
  }, [manifest?.id, tick]);

  return (
    <section className={`${card} border-slate-500/40`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-slate-200">
          Audit — what was included, what was excluded, and why
        </h2>
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            setTick((t) => t + 1);
          }}
        >
          <input
            value={action}
            onChange={(e) => setAction(e.target.value)}
            placeholder="Filter action (e.g. secretary.manifest.minted)"
            className={`${input} min-w-[220px]`}
          />
          <button type="submit" className={btn}>
            Filter
          </button>
        </form>
      </div>
      <p className="text-xs text-slate-400">
        Excluded packets are listed by id, source, and reason only — excluded
        text never appears here.
        {manifest ? ` Filtered to manifest ${manifest.id.slice(0, 12)}…` : ''}
      </p>
      {!data ? (
        <p className="text-xs text-slate-400">Loading audit events…</p>
      ) : data.events.length === 0 ? (
        <p className="text-xs text-slate-400">No audit events recorded.</p>
      ) : (
        <div className="space-y-1.5 max-h-[28rem] overflow-y-auto">
          {data.events.map((event) => (
            <div
              key={event.id}
              className="p-2 rounded-sm border border-slate-800 bg-slate-950/50 text-xs space-y-1"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono text-slate-100">{event.action}</span>
                <span className="font-mono text-[10px] text-slate-400">
                  {new Date(event.timestamp).toLocaleString()}
                </span>
              </div>
              {auditSummary(event) && (
                <div className="text-slate-300">{auditSummary(event)}</div>
              )}
              {event.includedIds && event.includedIds.length > 0 && (
                <div className="font-mono text-[10px] text-emerald-300 break-all">
                  included: {event.includedIds.join(', ')}
                </div>
              )}
              {event.excluded && event.excluded.length > 0 && (
                <div className="font-mono text-[10px] text-rose-300 break-all">
                  excluded:{' '}
                  {event.excluded
                    .map((e) => `${e.packetId ?? '(no id)'} [${e.source}: ${e.reason}]`)
                    .join(', ')}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Embedded chat (secretary persona, manifest-scoped when active)
// ---------------------------------------------------------------------------

interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

export function SecretaryChatPanel({ manifest, fail }: PanelProps) {
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);

  const send = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = draft.trim();
    if (!text || busy) return;
    const next: ChatTurn[] = [...turns, { role: 'user', content: text }];
    setTurns(next);
    setDraft('');
    setBusy(true);
    try {
      const res = await fetch('/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-eluvix-persona': 'secretary',
          ...(manifest ? { 'x-eluvix-manifest': manifest.id } : {}),
        },
        body: JSON.stringify({ model: 'auto', stream: false, messages: next }),
      });
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        fail(errText(json, res.status));
        return;
      }
      const reply = chatCompletionText(json);
      setTurns((t) => [
        ...t,
        { role: 'assistant', content: reply || '(empty reply)' },
      ]);
    } catch (err) {
      fail(err instanceof Error ? err.message : 'Chat failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={`${card} border-indigo-500/30`}>
      <h2 className="text-sm font-semibold text-indigo-300">
        Secretary Chat
        {manifest ? ` — scoped to ${manifest.scope}` : ' — owner-wide (no manifest)'}
      </h2>
      <div className="space-y-2 max-h-80 overflow-y-auto">
        {turns.length === 0 && (
          <p className="text-xs text-slate-400">
            Ask about your projects, commitments, or memory. With a manifest
            active, the assembler only includes packets that scope grants.
          </p>
        )}
        {turns.map((turn, i) => (
          <div
            key={i}
            className={`p-2 rounded-sm text-xs whitespace-pre-wrap ${
              turn.role === 'user'
                ? 'border border-indigo-500/40 bg-indigo-950/40 text-indigo-100'
                : 'border border-slate-800 bg-slate-950/60 text-slate-100'
            }`}
          >
            <span className="font-mono text-[10px] text-slate-400">
              {turn.role === 'user' ? 'you' : 'secretary'}:{' '}
            </span>
            {turn.content}
          </div>
        ))}
      </div>
      <form onSubmit={send} className="flex gap-2">
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="Message your Secretary…"
          className={`${input} flex-1`}
        />
        <button
          type="submit"
          disabled={busy || !draft.trim()}
          className="px-3 py-1 text-xs rounded-sm bg-indigo-600 hover:bg-indigo-500 text-white disabled:opacity-50"
        >
          {busy ? 'Thinking…' : 'Send'}
        </button>
      </form>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Forget UI with verifiable deletion proof
// ---------------------------------------------------------------------------

export function ForgetPanel({ manifest, notify, fail }: PanelProps) {
  const [mode, setMode] = useState<'id' | 'query' | 'scope'>('query');
  const [value, setValue] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [proof, setProof] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);

  const forget = async () => {
    setBusy(true);
    try {
      const body: Record<string, unknown> =
        mode === 'id'
          ? { id: value.trim() }
          : mode === 'scope'
            ? { scope: value }
            : { query: value.trim() };
      const { ok, status, json } = await api(
        manifest,
        '/api/v1/secretary/memory/forget',
        { method: 'POST', body: JSON.stringify(body) }
      );
      if (!ok) {
        fail(errText(json, status));
        return;
      }
      setProof(forgetProofLines(json as unknown as ForgetResultView));
      notify('Forget complete — deletion proof below.');
      setConfirming(false);
      setValue('');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={`${card} border-rose-500/30`}>
      <h2 className="text-sm font-semibold text-rose-300">
        Forget — on your word, verifiably
      </h2>
      <p className="text-xs text-slate-400">
        Tap-only. Deletion spans episodic, semantic, procedural, debrief,
        full-text index, embeddings, and legacy items, then recounts with the
        same selector as proof.
        {manifest
          ? ` Active manifest confines forget to scope ${manifest.scope}.`
          : ''}
      </p>
      <div className="flex flex-wrap gap-2">
        <select
          value={mode}
          onChange={(e) => {
            setMode(e.target.value as 'id' | 'query' | 'scope');
            setValue('');
            setConfirming(false);
          }}
          className={input}
        >
          <option value="query">by text query</option>
          <option value="id">by record id</option>
          <option value="scope">whole scope</option>
        </select>
        {mode === 'scope' ? (
          <select
            value={value}
            onChange={(e) => setValue(e.target.value)}
            className={input}
          >
            <option value="">choose scope…</option>
            {SECRETARY_SCOPES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        ) : (
          <input
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder={mode === 'id' ? 'Record id' : 'Text to forget'}
            className={`${input} flex-1 min-w-[180px]`}
          />
        )}
        {!confirming ? (
          <button
            disabled={!value.trim()}
            onClick={() => setConfirming(true)}
            className="px-3 py-1 text-xs rounded-sm bg-rose-700 hover:bg-rose-600 text-white disabled:opacity-50"
          >
            Forget…
          </button>
        ) : (
          <>
            <button
              disabled={busy}
              onClick={() => void forget()}
              className="px-3 py-1 text-xs rounded-sm bg-rose-600 hover:bg-rose-500 text-white disabled:opacity-50"
            >
              Tap to confirm forget ({mode}: {value})
            </button>
            <button onClick={() => setConfirming(false)} className={btn}>
              Cancel
            </button>
          </>
        )}
      </div>
      {proof && (
        <div className="p-3 rounded-sm border border-rose-500/40 bg-slate-950/60 font-mono text-[11px] text-rose-100 space-y-0.5">
          <div className="text-rose-300">Deletion proof</div>
          {proof.map((line, i) => (
            <div key={i}>{line}</div>
          ))}
        </div>
      )}
    </section>
  );
}
