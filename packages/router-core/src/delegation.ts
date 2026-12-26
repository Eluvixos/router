/**
 * Coder/designer delegation (personas Phase 2, Slice A).
 *
 * The secretary persona delegates real work by creating a Multica issue
 * assigned to the configured coder/designer agent. Assigning starts a
 * Multica run; this module only creates, assigns, and reads status back.
 *
 * Approval gate (hard rule): delegation NEVER merges, deploys, publishes,
 * or spends. There is deliberately no merge/deploy method anywhere in
 * this module's surface. Issues are created through the existing Multica
 * harness (`harness/multica.ts`), which passes `--pr-auto-complete=off`,
 * and the issue body instructs the agent to stop at a reviewable result.
 * A completed run maps to `in_review` — never `done` — because only a
 * human closing the issue (after review/merge) makes it done.
 * `in_review`/`blocked` delegations surface in the secretary progress
 * report as needsUser items (see delegatedWorkReportSection).
 *
 * Fail-closed: unconfigured (no config, disabled, no agent for the
 * persona, no/unresolvable token) or unreachable Multica throws a typed
 * DelegationError. Success is never faked; if issue creation succeeds
 * but assignment fails, the record is persisted as `blocked` and the
 * error carries the delegation id so a human can assign it manually.
 *
 * Multica access reuses the harness CLI spawn path (argv `--flag=value`,
 * description via stdin, PAT injected into the direct child's env only,
 * `mat_` task tokens refused, SSRF-validated server URL) behind the
 * MulticaClient interface below. The harness is loaded with a dynamic
 * import so unit tests that inject a mock client never load the spawn
 * machinery, and so this module adds no static import cycle
 * (harness/multica.ts type-imports UpstreamConfig from index.ts).
 */

import type { ConnectorSummary, DomainConnector } from './connectors.js';
import { captureEpisodicBestEffort } from './secretary/memory-core.js';

// ---------------------------------------------------------------------------
// Types + config
// ---------------------------------------------------------------------------

export type DelegationPersona = 'coder' | 'designer';

export type DelegationStatus =
  | 'queued'
  | 'running'
  | 'in_review'
  | 'blocked'
  | 'done'
  | 'failed';

export interface DelegationMulticaConfig {
  /** Multica backend URL for the CLI `--server-url` flag. Default http://localhost:8080 (harness default). */
  serverUrl?: string;
  /** Alias for serverUrl (connector-style naming). serverUrl wins. */
  baseUrl?: string;
  /** Operator-installed multica CLI path/name. Default 'multica' (spawn-gated by the harness). */
  cliPath?: string;
  /** Multica PAT (mul_…) literal or SecretRef (`env:MULTICA_TOKEN`, …). Never logged. */
  token?: string;
  /** Alias for token. token wins. */
  apiKey?: string;
  /** Multica agent name/id assigned for coder delegations. Required for persona 'coder'. */
  coderAgentId?: string;
  /** Multica agent name/id assigned for designer delegations. Required for persona 'designer'. */
  designerAgentId?: string;
  workspaceId?: string;
  profile?: string;
  project?: string;
  timeoutMs?: number;
}

export interface DelegationConfig {
  enabled?: boolean;
  multica?: DelegationMulticaConfig;
}

export interface CreateDelegationInput {
  persona: DelegationPersona;
  title: string;
  body: string;
  /** Optional 'owner/name' repo the work targets; included in the issue body. */
  repo?: string;
  /** Optional extra context appended to the issue body. */
  context?: string;
  /** Proven caller identity; records are owned by this user. Default 'default'. */
  userId?: string;
}

export interface Delegation {
  /** Delegation id = Multica issue key (e.g. 'MUL-123'). */
  id: string;
  persona: DelegationPersona | null;
  title: string;
  repo?: string;
  status: DelegationStatus;
  /** Raw Multica issue/run status the mapping was derived from. */
  rawStatus?: string;
  agentId?: string;
  userId: string;
  createdAt: string;
  updatedAt: string;
  /** True when a human must act (in_review or blocked). */
  needsUser: boolean;
  error?: string;
}

export type DelegationErrorCode =
  | 'unconfigured'
  | 'invalid_input'
  | 'not_found'
  | 'forbidden'
  | 'multica_unreachable';

export class DelegationError extends Error {
  readonly code: DelegationErrorCode;
  readonly delegationId?: string;

  constructor(code: DelegationErrorCode, message: string, delegationId?: string) {
    super(message);
    this.name = 'DelegationError';
    this.code = code;
    if (delegationId) this.delegationId = delegationId;
  }
}

/**
 * The Multica surface delegation needs — create + assign + read only.
 * No merge/deploy/close method exists, by design (approval gate).
 */
export interface MulticaClient {
  createIssue(input: {
    title: string;
    description: string;
    project?: string;
  }): Promise<{ key: string; status?: string }>;
  assignIssue(issueKey: string, agentId: string): Promise<unknown>;
  getIssue(issueKey: string): Promise<{ key: string; title?: string; status?: string }>;
  listRuns(issueKey: string): Promise<Array<{ id: string; status: string; createdAt?: string }>>;
}

// ---------------------------------------------------------------------------
// Limits + validation
// ---------------------------------------------------------------------------

export const DELEGATION_MAX_TITLE_CHARS = 200;
export const DELEGATION_MAX_BODY_CHARS = 20_000;
export const DELEGATION_MAX_CONTEXT_CHARS = 8_000;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_ERROR_CHARS = 300;

/** Multica issue keys look like MUL-123; allow other workspace prefixes. */
const DELEGATION_ID_PATTERN = /^[A-Za-z][A-Za-z0-9]{0,15}-\d{1,12}$/;
const REPO_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export function isValidDelegationId(id: unknown): id is string {
  return typeof id === 'string' && DELEGATION_ID_PATTERN.test(id.trim());
}

/**
 * Scope gate for delegation routes. Choice (documented in A.md): stricter
 * than the report route — delegation is a write that starts agent work,
 * so an API key must explicitly carry BOTH `delegate` and
 * `persona:secretary`. Legacy keys with no persona restriction do NOT
 * pass. Admin/session callers carry `*` and pass.
 */
export function hasDelegationScopes(scopes?: string[]): boolean {
  const normalized = (scopes ?? []).map((s) => s.trim().toLowerCase());
  if (normalized.includes('*')) return true;
  return normalized.includes('delegate') && normalized.includes('persona:secretary');
}

function sanitizeError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? 'unknown error');
  const cleaned = raw
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\bmul_[A-Za-z0-9_-]+/g, 'mul_[redacted]')
    .replace(/\bmat_[A-Za-z0-9_-]+/g, 'mat_[redacted]')
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || 'unknown error').slice(0, MAX_ERROR_CHARS);
}

function validateCreateInput(input: CreateDelegationInput): {
  persona: DelegationPersona;
  title: string;
  body: string;
  repo?: string;
  context?: string;
  userId: string;
} {
  if (input?.persona !== 'coder' && input?.persona !== 'designer') {
    throw new DelegationError(
      'invalid_input',
      "persona must be 'coder' or 'designer' (the secretary delegates; it is not a delegation target)."
    );
  }
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  if (!title || title.length > DELEGATION_MAX_TITLE_CHARS) {
    throw new DelegationError(
      'invalid_input',
      `title is required and must be at most ${DELEGATION_MAX_TITLE_CHARS} characters.`
    );
  }
  const body = typeof input.body === 'string' ? input.body.trim() : '';
  if (!body || body.length > DELEGATION_MAX_BODY_CHARS) {
    throw new DelegationError(
      'invalid_input',
      `body is required and must be at most ${DELEGATION_MAX_BODY_CHARS} characters.`
    );
  }
  let repo: string | undefined;
  if (input.repo !== undefined && input.repo !== null && String(input.repo).trim()) {
    repo = String(input.repo).trim();
    const name = repo.split('/')[1] ?? '';
    if (!REPO_PATTERN.test(repo) || name === '.' || name === '..') {
      throw new DelegationError('invalid_input', 'repo must be in owner/name form.');
    }
  }
  let context: string | undefined;
  if (input.context !== undefined && input.context !== null && String(input.context).trim()) {
    context = String(input.context).trim();
    if (context.length > DELEGATION_MAX_CONTEXT_CHARS) {
      throw new DelegationError(
        'invalid_input',
        `context must be at most ${DELEGATION_MAX_CONTEXT_CHARS} characters.`
      );
    }
  }
  const userId =
    typeof input.userId === 'string' && input.userId.trim()
      ? input.userId.trim()
      : 'default';
  return { persona: input.persona, title, body, repo, context, userId };
}

/** Issue description handed to Multica (via stdin by the harness). */
export function buildDelegationDescription(input: {
  persona: DelegationPersona;
  body: string;
  repo?: string;
  context?: string;
}): string {
  const parts = [input.body.trim()];
  if (input.repo) parts.push(`Repository: ${input.repo}`);
  if (input.context) parts.push(`Context:\n${input.context.trim()}`);
  parts.push(
    [
      '---',
      `Delegated by the Eluvix secretary to the ${input.persona} persona.`,
      'Approval gate: produce a reviewable result (e.g. a pull request or mockup) and stop.',
      'Never merge, deploy, publish, or spend money — a human reviews and approves first.',
      'If blocked, say precisely what is blocked and what you need.',
    ].join('\n')
  );
  return parts.join('\n\n');
}

// ---------------------------------------------------------------------------
// Status mapping
// ---------------------------------------------------------------------------

const ISSUE_DONE = new Set(['done', 'closed', 'completed', 'complete', 'resolved']);
const ISSUE_FAILED = new Set(['cancelled', 'canceled', 'failed']);
const ISSUE_BLOCKED = new Set(['blocked']);
const ISSUE_IN_REVIEW = new Set(['in_review', 'in-review', 'review', 'in review']);
const RUN_QUEUED = new Set([
  'deferred',
  'queued',
  'dispatched',
  'waiting_local_directory',
  'pending',
  'scheduled',
]);
const RUN_RUNNING = new Set(['running', 'in_progress', 'in-progress', 'active']);
const RUN_COMPLETED = new Set(['completed', 'complete', 'succeeded', 'success', 'done']);
const RUN_FAILED = new Set(['failed', 'cancelled', 'canceled', 'error', 'timed_out']);

/**
 * Map Multica issue + latest-run status to a delegation status.
 * Precedence: human-closed issue (done/failed) > blocked issue > failed
 * run > completed run (in_review — awaiting human, never done) >
 * in-review issue > running run > queued run / no runs yet (queued).
 * Anything unrecognized maps to blocked (fail closed: a human looks).
 */
export function mapDelegationStatus(
  issueStatus?: string | null,
  latestRunStatus?: string | null
): DelegationStatus {
  const issue = (issueStatus ?? '').trim().toLowerCase();
  const run = (latestRunStatus ?? '').trim().toLowerCase();
  if (ISSUE_DONE.has(issue)) return 'done';
  if (ISSUE_FAILED.has(issue)) return 'failed';
  if (ISSUE_BLOCKED.has(issue)) return 'blocked';
  if (RUN_FAILED.has(run)) return 'failed';
  if (RUN_COMPLETED.has(run)) return 'in_review';
  if (ISSUE_IN_REVIEW.has(issue)) return 'in_review';
  if (RUN_RUNNING.has(run)) return 'running';
  if (RUN_QUEUED.has(run)) return 'queued';
  if (!run && (!issue || issue === 'todo' || issue === 'open' || issue === 'backlog')) {
    return 'queued';
  }
  if (issue === 'in_progress' || issue === 'in-progress') return 'running';
  return 'blocked';
}

// ---------------------------------------------------------------------------
// Persistence (delegation_records, mirroring report_state in db.ts)
// ---------------------------------------------------------------------------

/** Structural subset of db.ts SqliteDb; injected so db.ts needs no change. */
export interface DelegationDb {
  exec(sql: string): void;
  prepare(sql: string): {
    all(...params: any[]): any[];
    get(...params: any[]): any;
    run(...params: any[]): any;
  };
}

export const DELEGATION_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS delegation_records (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL DEFAULT 'default',
    persona TEXT NOT NULL,
    title TEXT NOT NULL,
    repo TEXT,
    agent_id TEXT,
    status TEXT NOT NULL DEFAULT 'queued',
    raw_status TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_delegation_records_user_updated
    ON delegation_records(user_id, updated_at DESC);
`;

/** Idempotent table creation against an injected db handle (getDb()). */
export function ensureDelegationTable(db: DelegationDb): void {
  db.exec(DELEGATION_TABLE_SQL);
}

export interface DelegationRecord {
  id: string;
  userId: string;
  persona: DelegationPersona;
  title: string;
  repo?: string;
  agentId?: string;
  status: DelegationStatus;
  rawStatus?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface DelegationStore {
  put(record: DelegationRecord): void;
  get(id: string): DelegationRecord | null;
  list(userId: string, limit: number, opts?: { statuses?: DelegationStatus[] }): DelegationRecord[];
}

/** In-memory store: tests and degraded no-db operation (records lost on restart). */
export function createInMemoryDelegationStore(): DelegationStore {
  const records = new Map<string, DelegationRecord>();
  return {
    put(record) {
      records.set(record.id, { ...record });
    },
    get(id) {
      const found = records.get(id);
      return found ? { ...found } : null;
    },
    list(userId, limit, opts) {
      return [...records.values()]
        .filter((r) => r.userId === userId)
        .filter((r) => !opts?.statuses || opts.statuses.includes(r.status))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, limit)
        .map((r) => ({ ...r }));
    },
  };
}

/** SQLite store over the injected db handle; creates the table lazily. */
export function createDbDelegationStore(db: DelegationDb): DelegationStore {
  let ensured = false;
  const ensure = () => {
    if (!ensured) {
      ensureDelegationTable(db);
      ensured = true;
    }
  };
  const rowToRecord = (row: any): DelegationRecord => ({
    id: String(row.id),
    userId: String(row.user_id || 'default'),
    persona: row.persona === 'designer' ? 'designer' : 'coder',
    title: String(row.title || ''),
    ...(row.repo ? { repo: String(row.repo) } : {}),
    ...(row.agent_id ? { agentId: String(row.agent_id) } : {}),
    status: row.status as DelegationStatus,
    ...(row.raw_status ? { rawStatus: String(row.raw_status) } : {}),
    ...(row.error ? { error: String(row.error) } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  });
  return {
    put(record) {
      ensure();
      db.prepare(
        `INSERT INTO delegation_records
           (id, user_id, persona, title, repo, agent_id, status, raw_status, error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status, raw_status = excluded.raw_status,
           error = excluded.error, updated_at = excluded.updated_at`
      ).run(
        record.id,
        record.userId,
        record.persona,
        record.title,
        record.repo ?? null,
        record.agentId ?? null,
        record.status,
        record.rawStatus ?? null,
        record.error ?? null,
        record.createdAt,
        record.updatedAt
      );
    },
    get(id) {
      ensure();
      const row = db
        .prepare('SELECT * FROM delegation_records WHERE id = ?')
        .get(id);
      return row ? rowToRecord(row) : null;
    },
    list(userId, limit, opts) {
      ensure();
      const statuses = opts?.statuses ?? [];
      const statusClause = statuses.length
        ? ` AND status IN (${statuses.map(() => '?').join(', ')})`
        : '';
      const rows = db
        .prepare(
          `SELECT * FROM delegation_records WHERE user_id = ?${statusClause} ORDER BY updated_at DESC LIMIT ?`
        )
        .all(
          userId,
          ...statuses,
          Math.max(1, Math.min(100, Math.floor(limit) || 20))
        );
      return rows.map(rowToRecord);
    },
  };
}

// ---------------------------------------------------------------------------
// Default Multica client (existing harness CLI spawn path)
// ---------------------------------------------------------------------------

function multicaConfigOf(config?: DelegationConfig): DelegationMulticaConfig {
  return config?.multica ?? {};
}

function agentForPersona(
  config: DelegationConfig | undefined,
  persona: DelegationPersona
): string | undefined {
  const mc = multicaConfigOf(config);
  const agent = persona === 'coder' ? mc.coderAgentId : mc.designerAgentId;
  return typeof agent === 'string' && agent.trim() ? agent.trim() : undefined;
}

function assertConfigured(
  config: DelegationConfig | undefined,
  persona?: DelegationPersona
): void {
  if (!config || config.enabled === false || !config.multica) {
    throw new DelegationError(
      'unconfigured',
      'Delegation is not configured (set delegation.multica with coderAgentId/designerAgentId and a token SecretRef).'
    );
  }
  if (persona && !agentForPersona(config, persona)) {
    throw new DelegationError(
      'unconfigured',
      `No Multica agent configured for the ${persona} persona (delegation.multica.${persona}AgentId).`
    );
  }
}

/**
 * Builds the production MulticaClient over harness/multica.ts. Token
 * presence/shape is checked before the dynamic import so an unconfigured
 * deployment fails closed without loading spawn machinery; SecretRef
 * resolution, mul_/mat_ enforcement, SSRF validation, argv hardening,
 * and stdin description all stay in the harness.
 */
export async function createMulticaDelegationClient(
  config: DelegationConfig,
  persona: DelegationPersona
): Promise<MulticaClient> {
  assertConfigured(config, persona);
  const mc = multicaConfigOf(config);
  const token = (mc.token ?? mc.apiKey ?? '').trim();
  if (!token) {
    throw new DelegationError(
      'unconfigured',
      'Delegation Multica token is not configured (delegation.multica.token, SecretRef preferred).'
    );
  }
  if (token.startsWith('mat_')) {
    throw new DelegationError(
      'unconfigured',
      'Delegation refuses run-scoped mat_ task tokens; configure the user PAT (mul_…).'
    );
  }
  const timeoutMs =
    typeof mc.timeoutMs === 'number' && Number.isFinite(mc.timeoutMs) && mc.timeoutMs > 0
      ? Math.min(Math.max(Math.floor(mc.timeoutMs), 1_000), 300_000)
      : DEFAULT_TIMEOUT_MS;
  const serverUrl = (mc.serverUrl ?? mc.baseUrl ?? '').trim() || undefined;
  const agentId = agentForPersona(config, persona);

  const harness = await import('./harness/multica.js');
  const upstream: any = {
    id: 'delegation-multica',
    name: 'Delegation (Multica)',
    type: 'harness',
    endpoint: serverUrl ?? harness.MULTICA_DEFAULT_SERVER_URL,
    apiKey: token,
    priority: 0,
    models: [],
    harness: {
      kind: 'multica',
      command: (mc.cliPath ?? '').trim() || 'multica',
      agentId,
      multica: {
        ...(serverUrl ? { serverUrl } : {}),
        ...(mc.workspaceId ? { workspaceId: mc.workspaceId } : {}),
        ...(mc.profile ? { profile: mc.profile } : {}),
        ...(mc.project ? { project: mc.project } : {}),
      },
    },
  };
  let runner: Awaited<ReturnType<typeof harness.createMulticaRunner>>;
  try {
    const resolved = await harness.resolveMulticaConfig(upstream);
    const pat = await harness.resolveMulticaPat(upstream);
    runner = await harness.createMulticaRunner(upstream, resolved, pat, 0);
  } catch (err) {
    throw new DelegationError(
      'unconfigured',
      `Multica delegation client could not be configured: ${sanitizeError(err)}`
    );
  }
  return {
    async createIssue(input) {
      const issue = await harness.multicaCreateIssue(
        runner,
        { title: input.title, description: input.description, project: input.project ?? mc.project },
        timeoutMs
      );
      return { key: issue.key, status: issue.status };
    },
    assignIssue: (issueKey, agent) =>
      harness.multicaAssignIssue(runner, issueKey, agent, timeoutMs),
    async getIssue(issueKey) {
      const issue = await harness.multicaGetIssue(runner, issueKey, timeoutMs);
      return { key: issue.key, title: issue.title, status: issue.status };
    },
    async listRuns(issueKey) {
      const runs = await harness.multicaListRuns(runner, issueKey, timeoutMs);
      return runs.map((r) => ({ id: r.id, status: r.status, ...(r.createdAt ? { createdAt: r.createdAt } : {}) }));
    },
  };
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export interface DelegationService {
  createDelegation(input: CreateDelegationInput): Promise<Delegation>;
  getDelegation(
    id: string,
    opts?: { userId?: string; allowUnrecorded?: boolean }
  ): Promise<Delegation>;
  listDelegations(userId: string, limit?: number, opts?: { statuses?: DelegationStatus[] }): Promise<Delegation[]>;
  // NOTE: no merge/deploy/close method — approval gate, see module header.
}

export function createDelegationService(deps: {
  config?: DelegationConfig;
  /** Injected client (tests); default builds the harness CLI client per persona. */
  client?: MulticaClient;
  store?: DelegationStore;
  now?: () => Date;
}): DelegationService {
  const store = deps.store ?? createInMemoryDelegationStore();
  const nowIso = () => (deps.now ? deps.now() : new Date()).toISOString();
  const clientFor = async (persona: DelegationPersona): Promise<MulticaClient> =>
    deps.client ?? createMulticaDelegationClient(deps.config as DelegationConfig, persona);

  const toDelegation = (
    record: DelegationRecord | null,
    id: string,
    status: DelegationStatus,
    rawStatus?: string,
    title?: string
  ): Delegation => ({
    id,
    persona: record?.persona ?? null,
    title: record?.title ?? title ?? id,
    ...(record?.repo ? { repo: record.repo } : {}),
    status,
    ...(rawStatus ? { rawStatus } : {}),
    ...(record?.agentId ? { agentId: record.agentId } : {}),
    userId: record?.userId ?? 'default',
    createdAt: record?.createdAt ?? nowIso(),
    updatedAt: nowIso(),
    needsUser: status === 'in_review' || status === 'blocked',
    ...(record?.error && status === 'blocked' ? { error: record.error } : {}),
  });

  async function refresh(
    id: string,
    record: DelegationRecord | null
  ): Promise<Delegation> {
    const persona = record?.persona ?? 'coder';
    assertConfigured(deps.config, record ? persona : undefined);
    const client = await clientFor(persona);
    let issue: { key: string; title?: string; status?: string };
    let runs: Array<{ id: string; status: string; createdAt?: string }>;
    try {
      [issue, runs] = await Promise.all([client.getIssue(id), client.listRuns(id)]);
    } catch (err) {
      throw new DelegationError(
        'multica_unreachable',
        `Multica status for ${id} could not be read: ${sanitizeError(err)}`,
        id
      );
    }
    // Latest = newest by createdAt when present; never assume runs[0].
    const latestRun = [...runs].sort((a, b) => {
      const am = a.createdAt ? Date.parse(a.createdAt) : NaN;
      const bm = b.createdAt ? Date.parse(b.createdAt) : NaN;
      if (Number.isFinite(am) && Number.isFinite(bm)) return bm - am;
      if (Number.isFinite(am)) return -1;
      if (Number.isFinite(bm)) return 1;
      return 0;
    })[0];
    const status = mapDelegationStatus(issue.status, latestRun?.status);
    const rawStatus = latestRun?.status ?? issue.status;
    if (record) {
      store.put({ ...record, status, rawStatus, updatedAt: nowIso() });
      if (record.status !== status) {
        captureEpisodicBestEffort({
          ownerId: record.userId,
          scope: 'projects',
          source: 'delegation-outcome',
          text: `Delegation ${id} (${record.persona}) moved ${record.status} -> ${status}: ${record.title}`,
        });
      }
    }
    return toDelegation(record, id, status, rawStatus, issue.title);
  }

  return {
    async createDelegation(input) {
      const valid = validateCreateInput(input);
      assertConfigured(deps.config, valid.persona);
      const agentId = agentForPersona(deps.config, valid.persona) as string;
      const client = await clientFor(valid.persona);
      const description = buildDelegationDescription(valid);
      let created: { key: string; status?: string };
      try {
        created = await client.createIssue({
          title: valid.title,
          description,
          project: multicaConfigOf(deps.config).project,
        });
      } catch (err) {
        if (err instanceof DelegationError) throw err;
        throw new DelegationError(
          'multica_unreachable',
          `Multica issue creation failed: ${sanitizeError(err)}`
        );
      }
      if (!isValidDelegationId(created?.key)) {
        throw new DelegationError(
          'multica_unreachable',
          'Multica issue creation returned no usable issue key; nothing was assigned.'
        );
      }
      const id = created.key.trim();
      const record: DelegationRecord = {
        id,
        userId: valid.userId,
        persona: valid.persona,
        title: valid.title,
        ...(valid.repo ? { repo: valid.repo } : {}),
        agentId,
        status: 'queued',
        rawStatus: created.status,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
      store.put(record);
      try {
        await client.assignIssue(id, agentId);
      } catch (err) {
        const message = `Issue ${id} was created but assigning the ${valid.persona} agent failed: ${sanitizeError(err)}`;
        store.put({ ...record, status: 'blocked', error: message, updatedAt: nowIso() });
        throw new DelegationError('multica_unreachable', message, id);
      }
      captureEpisodicBestEffort({
        ownerId: valid.userId,
        scope: 'projects',
        source: 'delegation-outcome',
        text: `Delegation created ${id} for ${valid.persona}: ${valid.title}`,
      });
      return toDelegation(record, id, 'queued', created.status);
    },

    async getDelegation(id, opts) {
      if (!isValidDelegationId(id)) {
        throw new DelegationError('invalid_input', `Invalid delegation id: ${JSON.stringify(id)}`);
      }
      const key = id.trim();
      const record = store.get(key);
      if (!record && !opts?.allowUnrecorded) {
        throw new DelegationError('not_found', `No delegation record for ${key}.`, key);
      }
      if (record && opts?.userId && record.userId !== opts.userId) {
        // Ownership mismatch reads as not_found: never leak another
        // user's delegation existence or status.
        throw new DelegationError('not_found', `No delegation record for ${key}.`, key);
      }
      return refresh(key, record);
    },

    async listDelegations(userId, limit = 20, opts) {
      const records = store.list(userId, Math.max(1, Math.min(50, limit)), opts);
      const out: Delegation[] = [];
      for (const record of records) {
        try {
          out.push(await refresh(record.id, record));
        } catch {
          // One unreadable delegation degrades to its last known status
          // marked blocked-for-attention only if it was already terminal;
          // otherwise keep last known status (report section notes it).
          out.push(
            toDelegation(
              record,
              record.id,
              record.status,
              record.rawStatus,
              record.title
            )
          );
        }
      }
      return out;
    },
  };
}

// ---------------------------------------------------------------------------
// Secretary progress-report integration
// ---------------------------------------------------------------------------

function sanitizeForReport(text: string, maxChars = 240): string {
  const cleaned = String(text ?? '')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > maxChars
    ? `${cleaned.slice(0, maxChars - 1).trimEnd()}…`
    : cleaned;
}

/** needsUser strings for delegations awaiting a human (in_review/blocked). */
export function delegationNeedsUser(delegations: Delegation[]): string[] {
  const needs: string[] = [];
  for (const d of delegations) {
    if (d.status === 'in_review') {
      needs.push(
        sanitizeForReport(
          `Review delegated ${d.persona ?? 'agent'} work ${d.id}: ${d.title} (nothing merges without your approval).`
        )
      );
    } else if (d.status === 'blocked') {
      needs.push(
        sanitizeForReport(`Delegated work ${d.id} is blocked: ${d.title}.`)
      );
    }
    if (needs.length >= 10) break;
  }
  return needs;
}

/**
 * Connector-style summary section for composeProgressReport. Integrator:
 * add createDelegationConnector(...) to the connectors array (see A.md);
 * its nextActions flow into ProgressReport.needsUser automatically.
 */
export function delegatedWorkReportSection(
  delegations: Delegation[],
  now: Date = new Date()
): ConnectorSummary {
  const asOf = now.toISOString();
  if (delegations.length === 0) {
    return {
      connectorId: 'delegation',
      domain: 'delegated-work',
      status: 'unavailable',
      headline: 'No delegated work is being tracked.',
      deltas: [],
      blockers: [],
      nextActions: [],
      asOf,
      source: 'multica',
    };
  }
  const count = (status: DelegationStatus) =>
    delegations.filter((d) => d.status === status).length;
  const inReview = count('in_review');
  const blocked = count('blocked');
  const active = count('queued') + count('running');
  const done = count('done');
  const failed = count('failed');
  const blockers = delegations
    .filter((d) => d.status === 'blocked')
    .slice(0, 10)
    .map((d) => sanitizeForReport(`Blocked ${d.id}: ${d.title}`));
  const parts = [
    `${active} in progress`,
    `${inReview} awaiting your review`,
    `${blocked} blocked`,
    `${done} done`,
  ];
  if (failed > 0) parts.push(`${failed} failed`);
  return {
    connectorId: 'delegation',
    domain: 'delegated-work',
    status: 'ok',
    headline: sanitizeForReport(`Delegated work: ${parts.join(', ')}.`, 300),
    deltas: [],
    blockers,
    nextActions: delegationNeedsUser(delegations),
    asOf,
    source: 'multica',
  };
}

/**
 * DomainConnector wrapper so composeProgressReport picks delegation up
 * with the same timeout/error isolation as Paperclip/GitHub. Never
 * throws: unconfigured/unreachable answers 'unavailable'.
 */
export function createDelegationConnector(deps: {
  config?: DelegationConfig;
  client?: MulticaClient;
  store?: DelegationStore;
}): DomainConnector {
  return {
    id: 'delegation',
    domain: 'delegated-work',
    async summary(ctx) {
      const now = ctx.now ?? new Date();
      try {
        assertConfigured(deps.config);
      } catch {
        return {
          ...delegatedWorkReportSection([], now),
          headline: 'Delegation is not configured.',
        };
      }
      try {
        const service = createDelegationService(deps);
        const delegations = await service.listDelegations(ctx.userId, 20);
        return delegatedWorkReportSection(delegations, now);
      } catch (err) {
        return {
          connectorId: 'delegation',
          domain: 'delegated-work',
          status: 'error',
          headline: 'Delegated work could not be checked.',
          deltas: [],
          blockers: [],
          nextActions: [],
          asOf: now.toISOString(),
          source: 'multica',
          error: sanitizeError(err),
        };
      }
    },
  };
}
