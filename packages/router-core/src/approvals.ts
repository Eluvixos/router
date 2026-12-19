/**
 * Approvals / domain write-back (built out from the Phase 4 stub).
 *
 * Hard rule: voice may approve ONLY file-issue / run-report. Voice
 * never approves merge, deploy, payment, publish, or health/finance
 * writes — those require a tap (or explicit API decision by an
 * authorized credential). Pending approvals carry a payload hash so
 * what was approved is exactly what executes; decisions are
 * idempotent; expiry fails closed; audit failure is fatal (no
 * unaudited approval is ever created or decided).
 *
 * One write adapter ships: GitHub file-issue (voice-allowed kind),
 * behind config writeEnabled + dryRun (default dry-run, zero writes).
 */
import crypto from 'node:crypto';
import { canonicalJsonStringify, recordAuditEvent } from './audit.js';
import { resolveUpstreamSecret } from './secrets.js';
import { fetchWithPinnedDnsAndRedirects } from './pinned-fetch.js';
import { readCappedJson } from './fetch-policy.js';
import type { ConnectorFetch } from './connectors.js';

export type ApprovalChannel = 'voice' | 'tap' | 'api';
export const VOICE_APPROVABLE_KINDS = new Set(['file-issue', 'run-report']);
export const NEVER_VOICE_KINDS = new Set([
  'merge', 'deploy', 'payment', 'publish', 'health-write', 'finance-write',
  'health', 'finance', 'delete', 'spend',
]);

export interface ApprovalDecision {
  allowed: boolean;
  requiresApproval: boolean;
  reason: string;
}

/** Pure decision matrix. Unknown kinds fail closed for voice. */
export function decideApproval(input: { kind: string; channel: ApprovalChannel }): ApprovalDecision {
  const kind = String(input.kind || '').trim().toLowerCase();
  if (!kind) return { allowed: false, requiresApproval: true, reason: 'kind is required.' };
  if (input.channel === 'voice') {
    if (VOICE_APPROVABLE_KINDS.has(kind)) {
      return { allowed: true, requiresApproval: false, reason: `Voice may approve ${kind}.` };
    }
    return {
      allowed: false, requiresApproval: true,
      reason: `Voice may never approve ${kind}; a tap-to-approve decision is required.`,
    };
  }
  // tap / api: a human/authorized credential decision may approve any
  // kind, but sensitive kinds always require that explicit decision.
  return {
    allowed: true,
    requiresApproval: NEVER_VOICE_KINDS.has(kind) || !VOICE_APPROVABLE_KINDS.has(kind),
    reason: `${input.channel} decision may approve ${kind}.`,
  };
}

/** Scope gate: `*`, or domain-write (secretary keys also need persona:secretary). */
export function hasDomainWriteScopes(scopes?: string[]): boolean {
  const n = (scopes ?? []).map((s) => s.trim().toLowerCase());
  if (n.includes('*')) return true;
  return n.includes('domain-write') && n.includes('persona:secretary');
}

export function approvalPayloadHash(payload: unknown): string {
  return crypto.createHash('sha256').update(canonicalJsonStringify(payload ?? {}), 'utf8').digest('hex');
}

export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'executed' | 'failed';
export interface PendingApproval {
  id: string; userId: string; kind: string; title: string;
  payload: Record<string, unknown>; payloadHash: string;
  status: ApprovalStatus; channel?: ApprovalChannel;
  expiresAt: string; createdAt: string; decidedAt?: string;
  result?: Record<string, unknown>; error?: string;
}
export class ApprovalError extends Error {
  readonly code: 'invalid_input' | 'not_found' | 'forbidden' | 'conflict' | 'expired' | 'unconfigured' | 'audit_failed';
  constructor(code: ApprovalError['code'], message: string) {
    super(message); this.name = 'ApprovalError'; this.code = code;
  }
}

export interface ApprovalsConfig {
  /** Master switch for write adapters. Default false (refuse writes). */
  writeEnabled?: boolean;
  /** Default true: approved writes are planned, not executed. */
  dryRun?: boolean;
  github?: {
    /** Literal token or SecretRef. Never logged/returned. */
    token?: string;
    /** Default repo 'owner/name' for file-issue payloads without one. */
    repo?: string;
    apiBaseUrl?: string;
  };
}

export interface ApprovalDb {
  exec(sql: string): void;
  prepare(sql: string): { all(...p: any[]): any[]; get(...p: any[]): any; run(...p: any[]): any };
}
export const APPROVAL_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS pending_approvals (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL DEFAULT 'default',
    kind TEXT NOT NULL, title TEXT NOT NULL,
    payload_json TEXT NOT NULL, payload_hash TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending', channel TEXT,
    expires_at TEXT NOT NULL, created_at TEXT NOT NULL, decided_at TEXT,
    result_json TEXT, error TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_pending_approvals_user_status
    ON pending_approvals(user_id, status, created_at DESC);
`;
export interface ApprovalStore {
  put(a: PendingApproval): void;
  get(id: string): PendingApproval | null;
  list(userId: string, status: string | undefined, limit: number): PendingApproval[];
}
export function createInMemoryApprovalStore(): ApprovalStore {
  const rows = new Map<string, PendingApproval>();
  return {
    put: (a) => { rows.set(a.id, { ...a, payload: JSON.parse(JSON.stringify(a.payload)) }); },
    get: (id) => { const a = rows.get(id); return a ? { ...a } : null; },
    list: (userId, status, limit) => [...rows.values()]
      .filter((a) => a.userId === userId && (!status || a.status === status))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit).map((a) => ({ ...a })),
  };
}
export function createDbApprovalStore(db: ApprovalDb): ApprovalStore {
  let ensured = false;
  const ensure = () => { if (!ensured) { db.exec(APPROVAL_TABLE_SQL); ensured = true; } };
  const rowTo = (row: any): PendingApproval => ({
    id: String(row.id), userId: String(row.user_id || 'default'),
    kind: String(row.kind), title: String(row.title),
    payload: JSON.parse(String(row.payload_json)), payloadHash: String(row.payload_hash),
    status: row.status as ApprovalStatus,
    ...(row.channel ? { channel: row.channel as ApprovalChannel } : {}),
    expiresAt: String(row.expires_at), createdAt: String(row.created_at),
    ...(row.decided_at ? { decidedAt: String(row.decided_at) } : {}),
    ...(row.result_json ? { result: JSON.parse(String(row.result_json)) } : {}),
    ...(row.error ? { error: String(row.error) } : {}),
  });
  return {
    put(a) {
      ensure();
      db.prepare(`INSERT INTO pending_approvals
        (id,user_id,kind,title,payload_json,payload_hash,status,channel,expires_at,created_at,decided_at,result_json,error)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET status=excluded.status, channel=excluded.channel,
          decided_at=excluded.decided_at, result_json=excluded.result_json, error=excluded.error`)
        .run(a.id, a.userId, a.kind, a.title, JSON.stringify(a.payload), a.payloadHash, a.status,
          a.channel ?? null, a.expiresAt, a.createdAt, a.decidedAt ?? null,
          a.result ? JSON.stringify(a.result) : null, a.error ?? null);
    },
    get(id) { ensure(); const r = db.prepare('SELECT * FROM pending_approvals WHERE id=?').get(id); return r ? rowTo(r) : null; },
    list(userId, status, limit) {
      ensure();
      const rows = status
        ? db.prepare('SELECT * FROM pending_approvals WHERE user_id=? AND status=? ORDER BY created_at DESC LIMIT ?')
            .all(userId, status, Math.max(1, Math.min(100, limit || 20)))
        : db.prepare('SELECT * FROM pending_approvals WHERE user_id=? ORDER BY created_at DESC LIMIT ?')
            .all(userId, Math.max(1, Math.min(100, limit || 20)));
      return rows.map(rowTo);
    },
  };
}

/** needsUser strings for pending approvals. */
export function pendingApprovalsNeedsUser(approvals: PendingApproval[]): string[] {
  return approvals
    .filter((a) => a.status === 'pending')
    .slice(0, 10)
    .map((a) => `Approval needed (${a.kind}): ${a.title}.`);
}

const REPO_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/**
 * GitHub file-issue adapter. Fail-closed: writeEnabled must be true;
 * dryRun defaults true (plan only, zero network). Token via SecretRef.
 */
export async function executeGithubFileIssue(
  payload: Record<string, unknown>,
  config: ApprovalsConfig = {},
  fetchImpl: ConnectorFetch = (input, init) => fetchWithPinnedDnsAndRedirects(input, init ?? {})
): Promise<Record<string, unknown>> {
  const repo = String(payload.repo ?? config.github?.repo ?? '').trim();
  const title = String(payload.title ?? '').trim();
  const body = String(payload.body ?? '').trim();
  if (!REPO_PATTERN.test(repo) || !title) {
    throw new ApprovalError('invalid_input', 'file-issue payload needs repo (owner/name) and title.');
  }
  if (config.writeEnabled !== true) {
    throw new ApprovalError('unconfigured', 'Domain write-back is not enabled (approvals.writeEnabled).');
  }
  if (config.dryRun !== false) {
    return { dryRun: true, action: 'file-issue', repo, title };
  }
  const tokenRaw = config.github?.token;
  const token = tokenRaw ? await resolveUpstreamSecret(tokenRaw) : null;
  if (!token) throw new ApprovalError('unconfigured', 'GitHub write token is not configured/resolvable.');
  const base = String(config.github?.apiBaseUrl || 'https://api.github.com').replace(/\/+$/, '');
  const [owner, name] = repo.split('/');
  const res = await fetchImpl(
    `${base}/repos/${encodeURIComponent(owner ?? '')}/${encodeURIComponent(name ?? '')}/issues`,
    {
      method: 'POST',
      headers: {
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'User-Agent': 'eluvix-router-core',
      },
      body: JSON.stringify({ title, body }),
    }
  );
  if (!res.ok) {
    try { await res.body?.cancel(); } catch {}
    throw new ApprovalError('conflict', `GitHub issue creation failed (HTTP ${res.status}).`);
  }
  const json: any = await readCappedJson(res, 1024 * 1024).catch(() => ({}));
  return {
    dryRun: false, action: 'file-issue', repo,
    ...(json?.number != null ? { issueNumber: json.number } : {}),
    ...(typeof json?.html_url === 'string' ? { url: json.html_url } : {}),
  };
}

export interface ApprovalService {
  createApproval(userId: string, input: { kind: string; title: string; payload?: Record<string, unknown>; ttlHours?: number }): PendingApproval;
  listApprovals(userId: string, status?: string, limit?: number): PendingApproval[];
  getApproval(userId: string, id: string): PendingApproval;
  decideApproval(userId: string, id: string, input: {
    decision: 'approved' | 'rejected'; channel: ApprovalChannel; payloadHash?: string;
  }): Promise<PendingApproval>;
}

export function createApprovalService(deps: {
  store?: ApprovalStore;
  config?: ApprovalsConfig;
  now?: () => Date;
  fetchImpl?: ConnectorFetch;
  /** Audit sink; default recordAuditEvent. Failure is fatal. */
  audit?: (event: { action: string; resourceId: string; details: Record<string, unknown> }) => void;
} = {}): ApprovalService {
  const store = deps.store ?? createInMemoryApprovalStore();
  const now = () => (deps.now ? deps.now() : new Date());
  const audit = (action: string, a: PendingApproval, details: Record<string, unknown> = {}) => {
    try {
      if (deps.audit) deps.audit({ action, resourceId: a.id, details });
      else recordAuditEvent({
        actorId: a.userId, actorRole: 'operator', action,
        resourceType: 'approval', resourceId: a.id,
        details: { kind: a.kind, payloadHash: a.payloadHash, ...details },
      });
    } catch (err) {
      throw new ApprovalError('audit_failed', `Approval audit failed; refusing to proceed: ${err instanceof Error ? err.message : 'unknown'}`);
    }
  };
  const owned = (userId: string, id: string) => {
    const a = store.get(id);
    if (!a || a.userId !== userId) throw new ApprovalError('not_found', `No approval ${id}.`);
    return a;
  };
  const expireIfNeeded = (a: PendingApproval): PendingApproval => {
    if (a.status === 'pending' && now().getTime() >= Date.parse(a.expiresAt)) {
      const expired = { ...a, status: 'expired' as const };
      store.put(expired);
      return expired;
    }
    return a;
  };
  return {
    createApproval(userId, input) {
      const kind = String(input?.kind || '').trim().toLowerCase();
      const title = String(input?.title || '').trim();
      if (!kind || !title || title.length > 300) {
        throw new ApprovalError('invalid_input', 'kind and title (max 300 chars) are required.');
      }
      const payload = (input.payload && typeof input.payload === 'object' && !Array.isArray(input.payload))
        ? input.payload : {};
      const ttlHours = typeof input.ttlHours === 'number' && Number.isFinite(input.ttlHours)
        ? Math.min(Math.max(input.ttlHours, 0.01), 24 * 7) : 24;
      const created = now();
      const approval: PendingApproval = {
        id: `apr_${crypto.randomBytes(8).toString('hex')}`,
        userId, kind, title, payload,
        payloadHash: approvalPayloadHash(payload),
        status: 'pending',
        expiresAt: new Date(created.getTime() + ttlHours * 3_600_000).toISOString(),
        createdAt: created.toISOString(),
      };
      audit('approval.create', approval);
      store.put(approval);
      return approval;
    },
    listApprovals(userId, status, limit = 20) {
      return store.list(userId, status, limit).map(expireIfNeeded)
        .filter((a) => !status || a.status === status);
    },
    getApproval(userId, id) { return expireIfNeeded(owned(userId, id)); },
    async decideApproval(userId, id, input) {
      let approval = expireIfNeeded(owned(userId, id));
      if (input.decision !== 'approved' && input.decision !== 'rejected') {
        throw new ApprovalError('invalid_input', "decision must be 'approved' or 'rejected'.");
      }
      if (!['voice', 'tap', 'api'].includes(input.channel)) {
        throw new ApprovalError('invalid_input', "channel must be 'voice', 'tap', or 'api'.");
      }
      // Idempotent: same terminal decision returns as-is.
      if (approval.status === input.decision || approval.status === 'executed') {
        if (approval.status === 'executed' && input.decision === 'rejected') {
          throw new ApprovalError('conflict', 'Approval already executed; cannot reject.');
        }
        return approval;
      }
      if (approval.status === 'expired') {
        throw new ApprovalError('expired', 'Approval has expired; create a new one.');
      }
      if (approval.status !== 'pending') {
        throw new ApprovalError('conflict', `Approval is already ${approval.status}.`);
      }
      if (input.payloadHash && input.payloadHash !== approval.payloadHash) {
        throw new ApprovalError('conflict', 'Payload hash mismatch; the payload changed since approval was requested.');
      }
      if (input.decision === 'approved') {
        const verdict = decideApproval({ kind: approval.kind, channel: input.channel });
        if (!verdict.allowed) throw new ApprovalError('forbidden', verdict.reason);
      }
      approval = {
        ...approval, status: input.decision, channel: input.channel,
        decidedAt: now().toISOString(),
      };
      audit(`approval.${input.decision}`, approval, { channel: input.channel });
      store.put(approval);
      if (input.decision === 'approved' && approval.kind === 'file-issue') {
        try {
          const result = await executeGithubFileIssue(
            { title: approval.title, ...approval.payload }, deps.config ?? {}, deps.fetchImpl
          );
          approval = { ...approval, status: 'executed', result };
          audit('approval.executed', approval, { dryRun: result.dryRun === true });
          store.put(approval);
        } catch (err) {
          approval = {
            ...approval, status: 'failed',
            error: err instanceof Error ? err.message : 'execution failed',
          };
          store.put(approval);
        }
      }
      return approval;
    },
  };
}
