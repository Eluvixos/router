/**
 * Approvals / domain write-back (Secretary Mode 2.0).
 *
 * Hard rule: voice may approve ONLY `file-issue`, `run-report`, `delegate-work`,
 * and `reminder-complete`. Voice never approves `merge`, `github-merge-pr`,
 * `deploy`, `payment`, `publish`, `health-write`, `finance-write`,
 * `close-delegation`, `openproject-work-package`, `delete`, or `spend` —
 * those require a tap (or explicit API decision by an authorized credential).
 * Pending approvals carry a payload hash so what was approved is exactly what
 * executes; decisions are idempotent; expiry fails closed; audit failure is
 * fatal (no unaudited approval is ever created or decided).
 */
import crypto from 'node:crypto';
import { canonicalJsonStringify, recordAuditEvent } from './audit.js';
import { resolveUpstreamSecret } from './secrets.js';
import { fetchWithPinnedDnsAndRedirects } from './pinned-fetch.js';
import { readCappedJson } from './fetch-policy.js';
import { computeWebhookHmacSignature } from './webhooks.js';
import type { ConnectorFetch } from './connectors.js';
import type { BriefingSection } from './briefings.js';
import { captureEpisodicBestEffort } from './secretary/memory-core.js';

export type ApprovalChannel = 'voice' | 'tap' | 'api';
export const VOICE_APPROVABLE_KINDS = new Set([
  'file-issue',
  'run-report',
  'delegate-work',
  'reminder-complete',
]);
export const NEVER_VOICE_KINDS = new Set([
  'merge',
  'github-merge-pr',
  'deploy',
  'payment',
  'publish',
  'health-write',
  'finance-write',
  'health',
  'finance',
  'delete',
  'spend',
  'close-delegation',
  'openproject-work-package',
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
      allowed: false,
      requiresApproval: true,
      reason: `Voice may never approve ${kind}; a tap-to-approve decision is required.`,
    };
  }
  return {
    allowed: true,
    requiresApproval: NEVER_VOICE_KINDS.has(kind) || !VOICE_APPROVABLE_KINDS.has(kind),
    reason: `${input.channel} decision may approve ${kind}.`,
  };
}

/**
 * Derive the approval-decision channel from the proved credential,
 * never from a request body (Phase 1a hole closure). A domain-write
 * API key can no longer self-assert `tap`:
 * - browser session / admin credential  -> 'tap' (a human tapped)
 * - API key carrying the `voice` scope  -> 'voice' (WatchTalk session)
 * - any other authorized API key        -> 'api'
 * A body-supplied channel that disagrees with the derived channel is
 * refused by `assertBodyChannelMatchesDerived`.
 */
export function deriveApprovalChannel(identity: {
  via?: string;
  scopes?: string[];
}): ApprovalChannel {
  const scopes = (identity.scopes ?? []).map((s) => s.trim().toLowerCase());
  if (identity.via === 'api-key' && scopes.includes('voice')) return 'voice';
  if (identity.via === 'session' || identity.via === 'admin') return 'tap';
  if (identity.via === 'api-key') return 'api';
  // Unknown provenance fails closed to the most restricted channel
  // that can still decide voice-approvable kinds only.
  return 'voice';
}

export function assertBodyChannelMatchesDerived(
  bodyChannel: unknown,
  derived: ApprovalChannel
): void {
  if (bodyChannel === undefined || bodyChannel === null || bodyChannel === '') return;
  if (String(bodyChannel).trim().toLowerCase() !== derived) {
    throw new ApprovalError(
      'forbidden',
      `Approval channel is derived from the credential (${derived}); ` +
        'a body-supplied channel that disagrees is refused.'
    );
  }
}

/** Scope gate: `*`, or domain-write + persona:secretary. */
export function hasDomainWriteScopes(scopes?: string[]): boolean {
  const n = (scopes ?? []).map((s) => s.trim().toLowerCase());
  if (n.includes('*')) return true;
  return n.includes('domain-write') && n.includes('persona:secretary');
}

export function approvalPayloadHash(payload: unknown): string {
  return crypto
    .createHash('sha256')
    .update(canonicalJsonStringify(payload ?? {}), 'utf8')
    .digest('hex');
}

export type ApprovalStatus =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'expired'
  | 'executed'
  | 'failed';

export interface PendingApproval {
  id: string;
  userId: string;
  kind: string;
  title: string;
  payload: Record<string, unknown>;
  payloadHash: string;
  status: ApprovalStatus;
  channel?: ApprovalChannel;
  expiresAt: string;
  createdAt: string;
  decidedAt?: string;
  result?: Record<string, unknown>;
  error?: string;
}

export class ApprovalError extends Error {
  readonly code:
    | 'invalid_input'
    | 'not_found'
    | 'forbidden'
    | 'conflict'
    | 'expired'
    | 'unconfigured'
    | 'audit_failed';
  constructor(code: ApprovalError['code'], message: string) {
    super(message);
    this.name = 'ApprovalError';
    this.code = code;
  }
}

export interface ApprovalsConfig {
  /** Master switch for write adapters. Default false (refuse writes). */
  writeEnabled?: boolean;
  /** Default true: approved writes are planned, not executed. */
  dryRun?: boolean;
  /** Optional webhook URL notified on `approval.requested`. */
  notifyWebhookUrl?: string;
  /** Literal secret or SecretRef for HMAC signing approval notifications. */
  notifyWebhookSecret?: string;
  github?: {
    /** Literal token or SecretRef. Never logged/returned. */
    token?: string;
    /** Default repo 'owner/name' for file-issue / merge payloads without one. */
    repo?: string;
    apiBaseUrl?: string;
  };
  openproject?: {
    baseUrl?: string;
    apiKey?: string;
    defaultProjectId?: number | string;
    defaultTypeId?: number | string;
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
    put: (a) => {
      rows.set(a.id, { ...a, payload: JSON.parse(JSON.stringify(a.payload)) });
    },
    get: (id) => {
      const a = rows.get(id);
      return a ? { ...a } : null;
    },
    list: (userId, status, limit) =>
      [...rows.values()]
        .filter((a) => a.userId === userId && (!status || a.status === status))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, limit)
        .map((a) => ({ ...a })),
  };
}

export function createDbApprovalStore(db: ApprovalDb): ApprovalStore {
  let ensured = false;
  const ensure = () => {
    if (!ensured) {
      db.exec(APPROVAL_TABLE_SQL);
      ensured = true;
    }
  };
  const rowTo = (row: any): PendingApproval => ({
    id: String(row.id),
    userId: String(row.user_id || 'default'),
    kind: String(row.kind),
    title: String(row.title),
    payload: JSON.parse(String(row.payload_json)),
    payloadHash: String(row.payload_hash),
    status: row.status as ApprovalStatus,
    ...(row.channel ? { channel: row.channel as ApprovalChannel } : {}),
    expiresAt: String(row.expires_at),
    createdAt: String(row.created_at),
    ...(row.decided_at ? { decidedAt: String(row.decided_at) } : {}),
    ...(row.result_json ? { result: JSON.parse(String(row.result_json)) } : {}),
    ...(row.error ? { error: String(row.error) } : {}),
  });
  return {
    put(a) {
      ensure();
      db.prepare(
        `INSERT INTO pending_approvals
        (id,user_id,kind,title,payload_json,payload_hash,status,channel,expires_at,created_at,decided_at,result_json,error)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET status=excluded.status, channel=excluded.channel,
          decided_at=excluded.decided_at, result_json=excluded.result_json, error=excluded.error`
      ).run(
        a.id,
        a.userId,
        a.kind,
        a.title,
        JSON.stringify(a.payload),
        a.payloadHash,
        a.status,
        a.channel ?? null,
        a.expiresAt,
        a.createdAt,
        a.decidedAt ?? null,
        a.result ? JSON.stringify(a.result) : null,
        a.error ?? null
      );
    },
    get(id) {
      ensure();
      const r = db.prepare('SELECT * FROM pending_approvals WHERE id=?').get(id);
      return r ? rowTo(r) : null;
    },
    list(userId, status, limit) {
      ensure();
      const rows = status
        ? db
            .prepare(
              'SELECT * FROM pending_approvals WHERE user_id=? AND status=? ORDER BY created_at DESC LIMIT ?'
            )
            .all(userId, status, Math.max(1, Math.min(100, limit || 20)))
        : db
            .prepare(
              'SELECT * FROM pending_approvals WHERE user_id=? ORDER BY created_at DESC LIMIT ?'
            )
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

/** Briefing section summarizing pending approvals awaiting user decision. */
export function approvalsBriefingSection(
  approvals: PendingApproval[]
): BriefingSection & { needsUser: string[] } {
  const pending = approvals.filter((a) => a.status === 'pending');
  const headline =
    pending.length === 0
      ? 'Approvals: no pending decisions.'
      : `Approvals: ${pending.length} pending decision${pending.length === 1 ? '' : 's'} awaiting approval.`;
  const items = pending
    .slice(0, 10)
    .map(
      (a) =>
        `[${a.kind}] ${a.title} (expires ${a.expiresAt.slice(0, 16).replace('T', ' ')} UTC)`
    );
  return {
    id: 'approvals',
    status: 'ok',
    headline,
    items,
    needsUser: pendingApprovalsNeedsUser(pending),
  };
}

const REPO_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const SHA_PATTERN = /^[0-9a-f]{7,40}$/i;
const defaultApprovalFetch: ConnectorFetch = (input, init) =>
  fetchWithPinnedDnsAndRedirects(input, init ?? {});

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/** GitHub file-issue adapter. Fail-closed: writeEnabled must be true; dryRun defaults true. */
export async function executeGithubFileIssue(
  payload: Record<string, unknown>,
  config: ApprovalsConfig = {},
  fetchImpl: ConnectorFetch = defaultApprovalFetch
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
  if (!token) {
    throw new ApprovalError('unconfigured', 'GitHub write token is not configured/resolvable.');
  }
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
    dryRun: false,
    action: 'file-issue',
    repo,
    ...(json?.number != null ? { issueNumber: json.number } : {}),
    ...(typeof json?.html_url === 'string' ? { url: json.html_url } : {}),
  };
}

/** GitHub merge PR adapter (tap/api only). Pins optional `headSha` so force-pushes fail closed. */
export async function executeGithubMergePr(
  payload: Record<string, unknown>,
  config: ApprovalsConfig = {},
  fetchImpl: ConnectorFetch = defaultApprovalFetch
): Promise<Record<string, unknown>> {
  const repo = String(payload.repo ?? config.github?.repo ?? '').trim();
  const pullNumber = Number(payload.pullNumber ?? payload.pr ?? payload.number);
  const mergeMethod = String(payload.mergeMethod ?? payload.merge_method ?? 'squash')
    .trim()
    .toLowerCase();
  const headShaRaw = payload.headSha ?? payload.sha;
  const headSha = typeof headShaRaw === 'string' && headShaRaw.trim() ? headShaRaw.trim() : undefined;
  const commitTitle =
    typeof payload.commitTitle === 'string' && payload.commitTitle.trim()
      ? payload.commitTitle.trim().slice(0, 200)
      : undefined;

  if (!REPO_PATTERN.test(repo) || !Number.isInteger(pullNumber) || pullNumber <= 0) {
    throw new ApprovalError(
      'invalid_input',
      'github-merge-pr payload needs repo (owner/name) and positive integer pullNumber.'
    );
  }
  if (!['squash', 'merge', 'rebase'].includes(mergeMethod)) {
    throw new ApprovalError('invalid_input', "mergeMethod must be 'squash', 'merge', or 'rebase'.");
  }
  if (headSha && !SHA_PATTERN.test(headSha)) {
    throw new ApprovalError('invalid_input', 'headSha must be a 7-40 char hex commit SHA.');
  }
  if (config.writeEnabled !== true) {
    throw new ApprovalError('unconfigured', 'Domain write-back is not enabled (approvals.writeEnabled).');
  }
  if (config.dryRun !== false) {
    return {
      dryRun: true,
      action: 'github-merge-pr',
      repo,
      pullNumber,
      mergeMethod,
      ...(headSha ? { headSha } : {}),
    };
  }
  const tokenRaw = config.github?.token;
  const token = tokenRaw ? await resolveUpstreamSecret(tokenRaw) : null;
  if (!token) {
    throw new ApprovalError('unconfigured', 'GitHub write token is not configured/resolvable.');
  }
  const base = String(config.github?.apiBaseUrl || 'https://api.github.com').replace(/\/+$/, '');
  const [owner, name] = repo.split('/');
  const res = await fetchImpl(
    `${base}/repos/${encodeURIComponent(owner ?? '')}/${encodeURIComponent(name ?? '')}/pulls/${pullNumber}/merge`,
    {
      method: 'PUT',
      headers: {
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'User-Agent': 'eluvix-router-core',
      },
      body: JSON.stringify({
        merge_method: mergeMethod,
        ...(headSha ? { sha: headSha } : {}),
        ...(commitTitle ? { commit_title: commitTitle } : {}),
      }),
    }
  );
  if (!res.ok) {
    try { await res.body?.cancel(); } catch {}
    throw new ApprovalError(
      'conflict',
      `GitHub PR merge failed (HTTP ${res.status})${res.status === 409 ? ' — HEAD SHA or merge conflict' : ''}.`
    );
  }
  const json: any = await readCappedJson(res, 1024 * 1024).catch(() => ({}));
  return {
    dryRun: false,
    action: 'github-merge-pr',
    repo,
    pullNumber,
    mergeMethod,
    ...(typeof json?.sha === 'string' ? { sha: json.sha } : {}),
    ...(json?.merged !== undefined ? { merged: Boolean(json.merged) } : {}),
  };
}

/** OpenProject create work-package adapter (tap/api only). */
export async function executeOpenProjectWorkPackage(
  payload: Record<string, unknown>,
  config: ApprovalsConfig = {},
  fetchImpl: ConnectorFetch = defaultApprovalFetch
): Promise<Record<string, unknown>> {
  const baseUrlRaw = String(payload.baseUrl ?? config.openproject?.baseUrl ?? '').trim();
  const projectId = String(payload.projectId ?? config.openproject?.defaultProjectId ?? '').trim();
  const typeId = String(payload.typeId ?? config.openproject?.defaultTypeId ?? '1').trim();
  const subject = String(payload.subject ?? payload.title ?? '').trim();
  const description = typeof payload.description === 'string' ? payload.description.trim() : '';

  if (!baseUrlRaw || !projectId || !subject) {
    throw new ApprovalError(
      'invalid_input',
      'openproject-work-package requires baseUrl, projectId, and subject.'
    );
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(baseUrlRaw);
  } catch {
    throw new ApprovalError('invalid_input', 'OpenProject baseUrl is invalid.');
  }
  const loopback = isLoopbackHost(parsedUrl.hostname);
  if (parsedUrl.protocol !== 'https:' && !(parsedUrl.protocol === 'http:' && loopback)) {
    throw new ApprovalError(
      'invalid_input',
      'OpenProject baseUrl must use https:// (http:// only for loopback).'
    );
  }
  if (config.writeEnabled !== true) {
    throw new ApprovalError('unconfigured', 'Domain write-back is not enabled (approvals.writeEnabled).');
  }
  if (config.dryRun !== false) {
    return {
      dryRun: true,
      action: 'openproject-work-package',
      projectId,
      typeId,
      subject,
    };
  }
  const apiKeyRaw = config.openproject?.apiKey;
  const apiKey = apiKeyRaw ? await resolveUpstreamSecret(apiKeyRaw) : null;
  if (!apiKey) {
    throw new ApprovalError('unconfigured', 'OpenProject API key is not configured/resolvable.');
  }
  const url = `${baseUrlRaw.replace(/\/+$/, '')}/api/v3/work_packages`;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/hal+json',
      Authorization: `Basic ${Buffer.from(`apikey:${apiKey}`, 'utf8').toString('base64')}`,
    },
    body: JSON.stringify({
      subject,
      ...(description ? { description: { format: 'markdown', raw: description } } : {}),
      _links: {
        project: { href: `/api/v3/projects/${encodeURIComponent(projectId)}` },
        type: { href: `/api/v3/types/${encodeURIComponent(typeId)}` },
      },
    }),
    allowLoopbackAndLan: loopback,
  });
  if (!res.ok) {
    try { await res.body?.cancel(); } catch {}
    throw new ApprovalError('conflict', `OpenProject work package creation failed (HTTP ${res.status}).`);
  }
  const json: any = await readCappedJson(res, 1024 * 1024).catch(() => ({}));
  return {
    dryRun: false,
    action: 'openproject-work-package',
    projectId,
    ...(json?.id != null ? { workPackageId: json.id } : {}),
    subject,
  };
}

/** Delegate-work adapter (voice-allowed). Calls DelegationService when live. */
export async function executeDelegateWork(
  userId: string,
  payload: Record<string, unknown>,
  config: ApprovalsConfig = {},
  delegationService?: { createDelegation(input: any): Promise<any> }
): Promise<Record<string, unknown>> {
  const persona = String(payload.persona ?? 'coder').trim().toLowerCase();
  const title = String(payload.title ?? '').trim();
  const body = String(payload.body ?? title).trim();
  if ((persona !== 'coder' && persona !== 'designer') || !title) {
    throw new ApprovalError(
      'invalid_input',
      "delegate-work payload needs persona ('coder'|'designer') and title."
    );
  }
  if (config.writeEnabled !== true) {
    throw new ApprovalError('unconfigured', 'Domain write-back is not enabled (approvals.writeEnabled).');
  }
  if (config.dryRun !== false) {
    return { dryRun: true, action: 'delegate-work', persona, title };
  }
  if (!delegationService) {
    throw new ApprovalError('unconfigured', 'Delegation service is not wired into approvals.');
  }
  const created = await delegationService.createDelegation({
    persona,
    title,
    body,
    ...(typeof payload.repo === 'string' && payload.repo.trim() ? { repo: payload.repo.trim() } : {}),
    ...(typeof payload.context === 'string' && payload.context.trim() ? { context: payload.context.trim() } : {}),
    userId,
  });
  return {
    dryRun: false,
    action: 'delegate-work',
    persona,
    title,
    ...(created?.id ? { delegationId: created.id } : {}),
  };
}

/** Reminder-complete adapter (voice-allowed). Calls CalendarService.completeReminder when live. */
export async function executeReminderComplete(
  userId: string,
  payload: Record<string, unknown>,
  config: ApprovalsConfig = {},
  calendarService?: { completeReminder(userId: string, id: string): any }
): Promise<Record<string, unknown>> {
  const reminderId = String(payload.reminderId ?? payload.id ?? '').trim();
  if (!reminderId) {
    throw new ApprovalError('invalid_input', 'reminder-complete payload needs reminderId.');
  }
  if (config.writeEnabled !== true) {
    throw new ApprovalError('unconfigured', 'Domain write-back is not enabled (approvals.writeEnabled).');
  }
  if (config.dryRun !== false) {
    return { dryRun: true, action: 'reminder-complete', reminderId };
  }
  if (!calendarService) {
    throw new ApprovalError('unconfigured', 'Calendar service is not wired into approvals.');
  }
  const updated = calendarService.completeReminder(userId, reminderId);
  return {
    dryRun: false,
    action: 'reminder-complete',
    reminderId,
    status: updated?.status,
    ...(updated?.dueAt ? { nextDueAt: updated.dueAt } : {}),
  };
}

/** Signed HMAC webhook notification fired best-effort when an approval is requested. */
export async function deliverApprovalWebhook(
  approval: PendingApproval,
  config: ApprovalsConfig = {},
  fetchImpl: ConnectorFetch = defaultApprovalFetch,
  opts: { deliveryId?: string; timeoutMs?: number } = {}
): Promise<{ delivered: boolean; signed: boolean; status?: number; reason?: string }> {
  const url = (config.notifyWebhookUrl ?? '').trim();
  if (!url) return { delivered: false, signed: false, reason: 'no notifyWebhookUrl configured' };
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { delivered: false, signed: false, reason: 'notifyWebhookUrl does not parse' };
  }
  if (parsed.username || parsed.password) {
    return { delivered: false, signed: false, reason: 'credentials in webhookUrl not allowed' };
  }
  const loopback = isLoopbackHost(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    return { delivered: false, signed: false, reason: 'notifyWebhookUrl must be https (http only for loopback)' };
  }
  let secret: string | undefined;
  if (config.notifyWebhookSecret?.trim()) {
    secret = (await resolveUpstreamSecret(config.notifyWebhookSecret)) ?? undefined;
    if (!secret) {
      return { delivered: false, signed: false, reason: 'notifyWebhookSecret could not be resolved' };
    }
  }
  if (!secret && !loopback) {
    return { delivered: false, signed: false, reason: 'notifyWebhookSecret is required for non-loopback delivery' };
  }

  const timestamp = new Date().toISOString();
  const deliveryId =
    opts.deliveryId ?? `apr_hook_${Math.random().toString(16).slice(2, 10)}${Date.now().toString(16)}`;
  const rawBody = JSON.stringify({
    event: 'approval.requested',
    timestamp,
    approval: {
      id: approval.id,
      userId: approval.userId,
      kind: approval.kind,
      title: approval.title,
      payloadHash: approval.payloadHash,
      status: approval.status,
      expiresAt: approval.expiresAt,
      createdAt: approval.createdAt,
      voiceAllowed: VOICE_APPROVABLE_KINDS.has(approval.kind),
    },
  });
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Eluvix-Event': 'approval.requested',
    'X-Eluvix-Delivery': deliveryId,
    'X-Eluvix-Timestamp': timestamp,
  };
  if (secret) {
    headers['X-Eluvix-Signature'] = computeWebhookHmacSignature(rawBody, secret, {
      timestamp,
      event: 'approval.requested',
      deliveryId,
    });
  }
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error('approval webhook timed out')),
    Math.min(Math.max(opts.timeoutMs ?? 8000, 100), 60_000)
  );
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: rawBody,
      signal: controller.signal,
      allowLoopbackAndLan: loopback,
    });
    try { await res.body?.cancel(); } catch {}
    return res.ok
      ? { delivered: true, signed: Boolean(secret), status: res.status }
      : { delivered: false, signed: Boolean(secret), status: res.status, reason: `HTTP ${res.status}` };
  } catch (err) {
    return {
      delivered: false,
      signed: Boolean(secret),
      reason: err instanceof Error ? err.message : 'delivery failed',
    };
  } finally {
    clearTimeout(timer);
  }
}

export interface ApprovalService {
  createApproval(
    userId: string,
    input: { kind: string; title: string; payload?: Record<string, unknown>; ttlHours?: number }
  ): PendingApproval;
  listApprovals(userId: string, status?: string, limit?: number): PendingApproval[];
  getApproval(userId: string, id: string): PendingApproval;
  decideApproval(
    userId: string,
    id: string,
    input: { decision: 'approved' | 'rejected'; channel: ApprovalChannel; payloadHash?: string }
  ): Promise<PendingApproval>;
}

export function createApprovalService(
  deps: {
    store?: ApprovalStore;
    config?: ApprovalsConfig;
    now?: () => Date;
    fetchImpl?: ConnectorFetch;
    delegationService?: { createDelegation(input: any): Promise<any> };
    calendarService?: { completeReminder(userId: string, id: string): any };
    /** Audit sink; default recordAuditEvent. Failure is fatal. */
    audit?: (event: { action: string; resourceId: string; details: Record<string, unknown> }) => void;
  } = {}
): ApprovalService {
  const store = deps.store ?? createInMemoryApprovalStore();
  const now = () => (deps.now ? deps.now() : new Date());
  const audit = (action: string, a: PendingApproval, details: Record<string, unknown> = {}) => {
    try {
      if (deps.audit) deps.audit({ action, resourceId: a.id, details });
      else
        recordAuditEvent({
          actorId: a.userId,
          actorRole: 'operator',
          action,
          resourceType: 'approval',
          resourceId: a.id,
          details: { kind: a.kind, payloadHash: a.payloadHash, ...details },
        });
    } catch (err) {
      throw new ApprovalError(
        'audit_failed',
        `Approval audit failed; refusing to proceed: ${err instanceof Error ? err.message : 'unknown'}`
      );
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
      const payload =
        input.payload && typeof input.payload === 'object' && !Array.isArray(input.payload)
          ? input.payload
          : {};
      const ttlHours =
        typeof input.ttlHours === 'number' && Number.isFinite(input.ttlHours)
          ? Math.min(Math.max(input.ttlHours, 0.01), 24 * 7)
          : 24;
      const created = now();
      const approval: PendingApproval = {
        id: `apr_${crypto.randomBytes(8).toString('hex')}`,
        userId,
        kind,
        title,
        payload,
        payloadHash: approvalPayloadHash(payload),
        status: 'pending',
        expiresAt: new Date(created.getTime() + ttlHours * 3_600_000).toISOString(),
        createdAt: created.toISOString(),
      };
      audit('approval.create', approval);
      store.put(approval);
      captureEpisodicBestEffort({
        ownerId: userId,
        scope: typeof payload.scope === 'string' ? payload.scope : 'personal',
        source: 'approval',
        text: `Approval proposed (${kind}): ${title} [${approval.id}, payload ${approval.payloadHash.slice(0, 12)}]`,
      });
      if (deps.config?.notifyWebhookUrl) {
        void deliverApprovalWebhook(approval, deps.config, deps.fetchImpl).catch(() => {});
      }
      return approval;
    },
    listApprovals(userId, status, limit = 20) {
      return store
        .list(userId, status, limit)
        .map(expireIfNeeded)
        .filter((a) => !status || a.status === status);
    },
    getApproval(userId, id) {
      return expireIfNeeded(owned(userId, id));
    },
    async decideApproval(userId, id, input) {
      let approval = expireIfNeeded(owned(userId, id));
      if (input.decision !== 'approved' && input.decision !== 'rejected') {
        throw new ApprovalError('invalid_input', "decision must be 'approved' or 'rejected'.");
      }
      if (!['voice', 'tap', 'api'].includes(input.channel)) {
        throw new ApprovalError('invalid_input', "channel must be 'voice', 'tap', or 'api'.");
      }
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
        throw new ApprovalError(
          'conflict',
          'Payload hash mismatch; the payload changed since approval was requested.'
        );
      }
      if (input.decision === 'approved') {
        const verdict = decideApproval({ kind: approval.kind, channel: input.channel });
        if (!verdict.allowed) throw new ApprovalError('forbidden', verdict.reason);
      }
      approval = {
        ...approval,
        status: input.decision,
        channel: input.channel,
        decidedAt: now().toISOString(),
      };
      audit(`approval.${input.decision}`, approval, { channel: input.channel });
      store.put(approval);

      if (input.decision === 'approved') {
        const cfg = deps.config ?? {};
        const mergedPayload = { title: approval.title, ...approval.payload };
        let executor: (() => Promise<Record<string, unknown>>) | null = null;
        if (approval.kind === 'file-issue') {
          executor = () => executeGithubFileIssue(mergedPayload, cfg, deps.fetchImpl);
        } else if (approval.kind === 'github-merge-pr') {
          executor = () => executeGithubMergePr(mergedPayload, cfg, deps.fetchImpl);
        } else if (approval.kind === 'openproject-work-package') {
          executor = () => executeOpenProjectWorkPackage(mergedPayload, cfg, deps.fetchImpl);
        } else if (approval.kind === 'delegate-work') {
          executor = () => executeDelegateWork(userId, mergedPayload, cfg, deps.delegationService);
        } else if (approval.kind === 'reminder-complete') {
          executor = () => executeReminderComplete(userId, mergedPayload, cfg, deps.calendarService);
        }
        if (executor) {
          try {
            const result = await executor();
            approval = { ...approval, status: 'executed', result };
            audit('approval.executed', approval, { dryRun: result.dryRun === true });
            store.put(approval);
          } catch (err) {
            approval = {
              ...approval,
              status: 'failed',
              error: err instanceof Error ? err.message : 'execution failed',
            };
            store.put(approval);
          }
        }
      }
      captureEpisodicBestEffort({
        ownerId: userId,
        scope: typeof approval.payload.scope === 'string' ? approval.payload.scope : 'personal',
        source: 'approval',
        text: `Approval ${approval.status} via ${input.channel} (${approval.kind}): ${approval.title} [${approval.id}]`,
      });
      return approval;
    },
  };
}
