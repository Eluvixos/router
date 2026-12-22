/**
 * Phase 4: OpenProject read connector (domain 'projects') + one-way
 * Paperclip-goals -> OpenProject mirror.
 *
 * OpenProject is a read-mostly mirror for human stakeholders, never a
 * third source of truth (docs/personas.md). The connector follows the
 * connectors.ts contract: summary() never throws for unconfigured /
 * unreachable backends, secrets are SecretRefs sent only as an
 * Authorization header, egress goes through the SSRF-safe pinned fetch,
 * bodies are capped, payload shapes are parsed defensively (HAL:
 * `_embedded.elements`, `_links.status.title`).
 *
 * Auth: OpenProject API v3 basic auth, username 'apikey', password =
 * the API key. No default base URL: an unconfigured connector reports
 * unavailable rather than guessing an instance.
 *
 * The mirror is fail-closed twice over: it refuses unless
 * `mirrorEnabled === true` in config, and defaults to dryRun (zero
 * POSTs) unless the caller explicitly passes dryRun:false.
 */

import type {
  ConnectorContext,
  ConnectorFetch,
  ConnectorSummary,
  DomainConnector,
  PaperclipConnectorConfig,
} from './connectors.js';
import { unavailableSummary } from './connectors.js';
import { fetchWithPinnedDnsAndRedirects } from './pinned-fetch.js';
import { readCappedJson } from './fetch-policy.js';
import { resolveUpstreamSecret } from './secrets.js';
import { isBlockedSsrfHost } from './ssrf-guard.js';

export interface OpenProjectConnectorConfig {
  enabled?: boolean;
  /** e.g. 'https://openproject.example.com'. http only for loopback. Required. */
  baseUrl?: string;
  /** Literal key or SecretRef (`env:OPENPROJECT_API_KEY`, ...). Required. */
  apiKey?: string;
  timeoutMs?: number;
  /** Explicit opt-in for the Paperclip -> OpenProject mirror. Default off. */
  mirrorEnabled?: boolean;
  /** OpenProject project id mirrored work packages are created in. */
  mirrorProjectId?: string | number;
  /**
   * OpenProject work-package type id for mirrored packages
   * (_links.type -> /api/v3/types/<id>). Required when mirrorEnabled:
   * OpenProject rejects creates without a type (422), so the mirror
   * refuses up front (fail closed) instead of failing per-goal.
   */
  mirrorTypeId?: string | number;
}

export const OPENPROJECT_ID = 'openproject';
/** Phase 1 domains are nouns for the life area: companies/code/... */
export const OPENPROJECT_DOMAIN = 'projects';

const MAX_RESPONSE_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 8000;
const MAX_WORK_PACKAGES_SCANNED = 500;
const MAX_MIRROR_CREATES = 25;
const DUE_SOON_DAYS = 7;
const CLOSED_STATUS_WORDS = ['closed', 'done', 'completed', 'rejected', 'cancelled', 'canceled'];
const BLOCKED_STATUS_WORDS = ['blocked', 'on hold', 'impeded'];

const defaultConnectorFetch: ConnectorFetch = (input, init) =>
  fetchWithPinnedDnsAndRedirects(input, init ?? {});

function clampTimeoutMs(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_TIMEOUT_MS;
  }
  return Math.min(Math.max(Math.floor(value), 100), 60_000);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sanitize(text: string, maxChars = 240): string {
  const cleaned = String(text ?? '')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/\b(api[_-]?key|token|secret|password)\s*[:=]\s*\S+/gi, '$1=[redacted]')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1).trimEnd()}…` : cleaned;
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return host === 'localhost' || host.endsWith('.localhost') || host === '::1' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

function isPrivateLanHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (isLoopbackHost(host)) return true;
  if (host.endsWith('.local') || host.endsWith('.lan') || host.endsWith('.home')) return true;
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 10 || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  return /^f[cd][0-9a-f]{0,2}:/.test(host);
}

/** Same base-URL rules as connectors.ts (duplicated: its helpers are private). */
function validateBase(
  raw: string
): { ok: true; base: string; privateLan: boolean } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return { ok: false, reason: 'base URL does not parse' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: `unsupported protocol "${parsed.protocol}"` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'credentials embedded in base URL are not allowed' };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, reason: 'base URL must not carry a query or fragment' };
  }
  if (!parsed.hostname) return { ok: false, reason: 'base URL has no host' };
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
    return { ok: false, reason: 'http is only allowed for loopback hosts; use https' };
  }
  if (isBlockedSsrfHost(parsed.hostname, { allowLoopbackAndLan: true })) {
    return { ok: false, reason: 'host is a blocked metadata/link-local target' };
  }
  return {
    ok: true,
    base: `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`,
    privateLan: isPrivateLanHost(parsed.hostname),
  };
}

interface ResolvedOpenProject {
  base: string;
  headers: Record<string, string>;
  allowLoopbackAndLan: boolean;
  timeoutMs: number;
}

async function resolveOpenProject(
  config: OpenProjectConnectorConfig
): Promise<{ ok: true; value: ResolvedOpenProject } | { ok: false; headline: string; error?: string }> {
  if (config.enabled === false) {
    return { ok: false, headline: 'OpenProject connector is disabled.' };
  }
  if (!config.baseUrl?.trim()) {
    return { ok: false, headline: 'OpenProject connector has no base URL configured.' };
  }
  const validated = validateBase(config.baseUrl);
  if (!validated.ok) {
    return {
      ok: false,
      headline: 'OpenProject base URL is not usable; check the connector configuration.',
      error: validated.reason,
    };
  }
  if (!config.apiKey?.trim()) {
    return { ok: false, headline: 'OpenProject connector has no API key configured.' };
  }
  const key = await resolveUpstreamSecret(config.apiKey);
  if (!key) {
    return {
      ok: false,
      headline: 'OpenProject API key is configured but could not be resolved from its secret reference.',
    };
  }
  return {
    ok: true,
    value: {
      base: validated.base,
      // OpenProject API v3: basic auth with literal username 'apikey'.
      headers: {
        Accept: 'application/json',
        Authorization: `Basic ${Buffer.from(`apikey:${key}`, 'utf8').toString('base64')}`,
      },
      // Self-hosted OpenProject commonly lives on loopback/LAN; egress is
      // opened only for the explicitly configured base, like Paperclip.
      allowLoopbackAndLan: validated.privateLan,
      timeoutMs: clampTimeoutMs(config.timeoutMs),
    },
  };
}

type FetchResult =
  | { ok: true; status: number; json: unknown }
  | { ok: false; status?: number; reason: string };

async function fetchJson(
  fetchImpl: ConnectorFetch,
  url: string,
  opts: {
    method?: string;
    headers: Record<string, string>;
    body?: string;
    allowLoopbackAndLan: boolean;
    signal?: AbortSignal;
    timeoutMs: number;
  }
): Promise<FetchResult> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`request timed out after ${opts.timeoutMs}ms`)),
    opts.timeoutMs
  );
  const onOuterAbort = () => controller.abort(opts.signal?.reason);
  if (opts.signal) {
    if (opts.signal.aborted) controller.abort(opts.signal.reason);
    else opts.signal.addEventListener('abort', onOuterAbort, { once: true });
  }
  try {
    const res = await fetchImpl(url, {
      method: opts.method ?? 'GET',
      headers: opts.headers,
      ...(opts.body !== undefined ? { body: opts.body } : {}),
      signal: controller.signal,
      allowLoopbackAndLan: opts.allowLoopbackAndLan,
    });
    if (!res.ok) {
      try { await res.body?.cancel(); } catch {}
      return { ok: false, status: res.status, reason: `HTTP ${res.status}` };
    }
    const json: unknown = await readCappedJson(res, MAX_RESPONSE_BYTES);
    return { ok: true, status: res.status, json };
  } catch (err) {
    const raw = err instanceof Error ? err.message : 'unknown error';
    return { ok: false, reason: sanitize(raw, 200) || 'unknown error' };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onOuterAbort);
  }
}

// ---------------------------------------------------------------------------
// Work-package parsing (HAL, defensive)
// ---------------------------------------------------------------------------

export interface OpenProjectWorkPackage {
  id: string;
  subject: string;
  status: string;
  dueDate: string | null;
  closed: boolean;
  blocked: boolean;
}

export interface OpenProjectCounts {
  total: number;
  open: number;
  overdue: number;
  dueSoon: number;
  blocked: number;
  /** Subjects of overdue/blocked packages, capped, for blockers. */
  attentionSubjects: string[];
}

function extractElements(payload: unknown): unknown[] | null {
  if (Array.isArray(payload)) return payload.slice(0, MAX_WORK_PACKAGES_SCANNED);
  if (!isRecord(payload)) return null;
  const embedded = payload._embedded;
  if (isRecord(embedded) && Array.isArray(embedded.elements)) {
    return embedded.elements.slice(0, MAX_WORK_PACKAGES_SCANNED);
  }
  if (Array.isArray(payload.elements)) {
    return payload.elements.slice(0, MAX_WORK_PACKAGES_SCANNED);
  }
  return null;
}

function statusTitle(row: Record<string, unknown>): string {
  const links = row._links;
  if (isRecord(links) && isRecord(links.status)) {
    const title = links.status.title;
    if (typeof title === 'string' && title.trim()) return title.trim();
  }
  for (const key of ['status', 'state']) {
    const value = row[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (isRecord(value) && typeof value.name === 'string') return value.name.trim();
  }
  return '';
}

export function parseOpenProjectWorkPackages(payload: unknown): OpenProjectWorkPackage[] | null {
  const elements = extractElements(payload);
  if (!elements) return null;
  const packages: OpenProjectWorkPackage[] = [];
  for (const row of elements) {
    if (!isRecord(row)) continue;
    const status = statusTitle(row);
    const statusLower = status.toLowerCase();
    const dueRaw = row.dueDate ?? row.due_date;
    packages.push({
      id: row.id != null ? String(row.id) : '',
      subject:
        typeof row.subject === 'string' && row.subject.trim()
          ? row.subject.trim()
          : typeof row.title === 'string' && row.title.trim()
            ? row.title.trim()
            : 'untitled work package',
      status,
      dueDate: typeof dueRaw === 'string' && dueRaw.trim() ? dueRaw.trim() : null,
      closed:
        CLOSED_STATUS_WORDS.some((word) => statusLower.includes(word)) ||
        (typeof row.percentageDone === 'number' && row.percentageDone >= 100),
      blocked:
        BLOCKED_STATUS_WORDS.some((word) => statusLower.includes(word)) ||
        row.blocked === true,
    });
  }
  return packages;
}

export function summarizeOpenProjectWorkPackages(
  packages: OpenProjectWorkPackage[],
  now: Date = new Date()
): OpenProjectCounts {
  const todayMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const soonMs = todayMs + DUE_SOON_DAYS * 86_400_000;
  const counts: OpenProjectCounts = {
    total: packages.length, open: 0, overdue: 0, dueSoon: 0, blocked: 0,
    attentionSubjects: [],
  };
  for (const wp of packages) {
    if (wp.closed) continue;
    counts.open++;
    const dueMs = wp.dueDate ? Date.parse(wp.dueDate) : NaN;
    const overdue = Number.isFinite(dueMs) && dueMs < todayMs;
    if (overdue) counts.overdue++;
    else if (Number.isFinite(dueMs) && dueMs <= soonMs) counts.dueSoon++;
    if (wp.blocked) counts.blocked++;
    if ((overdue || wp.blocked) && counts.attentionSubjects.length < 10) {
      counts.attentionSubjects.push(sanitize(wp.subject));
    }
  }
  return counts;
}

function plural(count: number, singular: string, pluralForm?: string): string {
  return `${count} ${count === 1 ? singular : (pluralForm ?? `${singular}s`)}`;
}

/** GET open work packages; filtered first, one unfiltered retry on filter rejection. */
async function fetchWorkPackages(
  fetchImpl: ConnectorFetch,
  resolved: ResolvedOpenProject,
  signal?: AbortSignal
): Promise<
  | { ok: true; packages: OpenProjectWorkPackage[]; total: number; partial: boolean }
  | { ok: false; status?: number; reason: string }
> {
  const filters = encodeURIComponent(
    JSON.stringify([{ status: { operator: 'o', values: [] } }])
  );
  const get = (path: string) =>
    fetchJson(fetchImpl, `${resolved.base}${path}`, {
      headers: resolved.headers,
      allowLoopbackAndLan: resolved.allowLoopbackAndLan,
      signal,
      timeoutMs: resolved.timeoutMs,
    });
  // Follow HAL pagination (offset = 1-based page) up to the scan cap;
  // disclose partial coverage when the server total exceeds what was
  // fetched instead of silently undercounting.
  const packages: OpenProjectWorkPackage[] = [];
  let total = 0;
  let useFilters = true;
  for (let offset = 1; packages.length < MAX_WORK_PACKAGES_SCANNED; offset++) {
    const path = useFilters
      ? `/api/v3/work_packages?pageSize=100&offset=${offset}&filters=${filters}`
      : `/api/v3/work_packages?pageSize=100&offset=${offset}`;
    let result = await get(path);
    if (!result.ok && offset === 1 && useFilters && result.status !== 401 && result.status !== 403) {
      // Older/other instances may reject the filter grammar; one plain retry.
      useFilters = false;
      result = await get('/api/v3/work_packages?pageSize=100&offset=1');
    }
    if (!result.ok) {
      if (offset === 1) return result;
      break; // later-page failure: report what we have as partial
    }
    const page = parseOpenProjectWorkPackages(result.json);
    if (!page) {
      if (offset === 1) return { ok: false, reason: 'unrecognized /api/v3/work_packages payload' };
      break;
    }
    const totalRaw = isRecord(result.json) ? result.json.total : undefined;
    if (typeof totalRaw === 'number' && Number.isFinite(totalRaw)) total = totalRaw;
    packages.push(...page);
    if (page.length < 100) break;
    if (total > 0 && packages.length >= total) break;
  }
  const capped = packages.slice(0, MAX_WORK_PACKAGES_SCANNED);
  const effectiveTotal = Math.max(total, capped.length);
  return { ok: true, packages: capped, total: effectiveTotal, partial: effectiveTotal > capped.length };
}

// ---------------------------------------------------------------------------
// Connector (domain: projects)
// ---------------------------------------------------------------------------

export function createOpenProjectConnector(
  config: OpenProjectConnectorConfig = {},
  fetchImpl: ConnectorFetch = defaultConnectorFetch
): DomainConnector {
  return {
    id: OPENPROJECT_ID,
    domain: OPENPROJECT_DOMAIN,
    async summary(ctx: ConnectorContext): Promise<ConnectorSummary> {
      const now =
        ctx.now instanceof Date && Number.isFinite(ctx.now.getTime()) ? ctx.now : new Date();
      const asOf = now.toISOString();
      const unavailable = (headline: string, error?: string): ConnectorSummary => ({
        ...unavailableSummary(OPENPROJECT_ID, OPENPROJECT_DOMAIN, headline, OPENPROJECT_ID),
        asOf,
        ...(error ? { error } : {}),
      });

      const resolved = await resolveOpenProject(config);
      if (!resolved.ok) return unavailable(resolved.headline, resolved.error);

      const fetched = await fetchWorkPackages(fetchImpl, resolved.value, ctx.signal);
      if (!fetched.ok) {
        const authHint =
          fetched.status === 401 || fetched.status === 403
            ? ' OpenProject rejected the credentials.'
            : '';
        return unavailable(
          `OpenProject is unreachable, so project status is unavailable.${authHint}`,
          fetched.reason
        );
      }

      const counts = summarizeOpenProjectWorkPackages(fetched.packages, now);
      const blockers = counts.attentionSubjects.map(
        (subject) => `Needs attention in OpenProject: ${subject}`
      );
      const nextActions: string[] = [];
      if (counts.overdue > 0) {
        nextActions.push(`Review ${plural(counts.overdue, 'overdue OpenProject work package')}.`);
      }
      if (counts.blocked > 0) {
        nextActions.push(`Review ${plural(counts.blocked, 'blocked OpenProject work package')}.`);
      }
      if (fetched.partial) {
        nextActions.push(
          `OpenProject list is partial: showing ${fetched.packages.length} of ${fetched.total} work packages.`
        );
      }
      const headline =
        `OpenProject: ${plural(counts.open, 'open work package')}, ` +
        `${counts.overdue} overdue, ${counts.dueSoon} due within ${DUE_SOON_DAYS} days, ` +
        `${counts.blocked} blocked.` +
        (fetched.partial ? ` (partial: ${fetched.packages.length} of ${fetched.total} shown)` : '');
      return {
        connectorId: OPENPROJECT_ID,
        domain: OPENPROJECT_DOMAIN,
        status: 'ok',
        headline,
        deltas: [],
        blockers,
        nextActions,
        asOf,
        source: OPENPROJECT_ID,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Mirror: Paperclip goals -> OpenProject work packages (one-way)
// ---------------------------------------------------------------------------

export interface PaperclipGoalLike {
  id: string;
  title: string;
  companyId?: string;
  companyName?: string;
  status?: string;
  description?: string;
}

export interface MirrorPlanItem {
  externalId: string;
  subject: string;
  action: 'create' | 'skip-existing';
}

export interface MirrorResult {
  ok: boolean;
  dryRun: boolean;
  refused?: boolean;
  reason?: string;
  planned: MirrorPlanItem[];
  created: Array<{ externalId: string; workPackageId?: string }>;
  skipped: string[];
  failed: Array<{ externalId: string; reason: string }>;
}

/** Idempotency key embedded in the subject: `[paperclip:<company>:<goal>]`. */
export function mirrorExternalId(goal: PaperclipGoalLike): string {
  const clean = (value: string) => value.trim().replace(/[\[\]:\s]+/g, '-');
  return `paperclip:${clean(goal.companyId ?? 'company')}:${clean(goal.id)}`;
}

export function mirrorSubject(goal: PaperclipGoalLike): string {
  return sanitize(`[${mirrorExternalId(goal)}] ${goal.title}`, 255);
}

async function fetchPaperclipGoals(
  config: PaperclipConnectorConfig,
  fetchImpl: ConnectorFetch,
  signal?: AbortSignal
): Promise<PaperclipGoalLike[] | null> {
  const baseRaw = (config.baseUrl ?? 'http://127.0.0.1:3100').trim();
  const validated = validateBase(baseRaw);
  if (!validated.ok) return null;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (config.apiKey?.trim()) {
    const key = await resolveUpstreamSecret(config.apiKey);
    if (!key) return null;
    headers.Authorization = `Bearer ${key}`;
  }
  const get = (path: string) =>
    fetchJson(fetchImpl, `${validated.base}${path}`, {
      headers,
      allowLoopbackAndLan: validated.privateLan,
      signal,
      timeoutMs: clampTimeoutMs(config.timeoutMs),
    });
  const companiesResult = await get('/api/companies?scope=accessible');
  if (!companiesResult.ok) return null;
  const companyRows = Array.isArray(companiesResult.json)
    ? companiesResult.json
    : isRecord(companiesResult.json) && Array.isArray(companiesResult.json.companies)
      ? companiesResult.json.companies
      : isRecord(companiesResult.json) && Array.isArray(companiesResult.json.data)
        ? companiesResult.json.data
        : null;
  if (!companyRows) return null;
  const wanted = new Set((config.companyIds ?? []).map((id) => String(id).trim()).filter(Boolean));
  const goals: PaperclipGoalLike[] = [];
  for (const row of companyRows.slice(0, 5)) {
    if (!isRecord(row) || row.id == null) continue;
    const companyId = String(row.id);
    if (wanted.size > 0 && !wanted.has(companyId)) continue;
    const companyName = typeof row.name === 'string' ? row.name : companyId;
    const goalsResult = await get(`/api/companies/${encodeURIComponent(companyId)}/goals`);
    if (!goalsResult.ok) continue;
    const goalRows = Array.isArray(goalsResult.json)
      ? goalsResult.json
      : isRecord(goalsResult.json) && Array.isArray(goalsResult.json.goals)
        ? goalsResult.json.goals
        : isRecord(goalsResult.json) && Array.isArray(goalsResult.json.data)
          ? goalsResult.json.data
          : [];
    for (const goal of goalRows) {
      if (!isRecord(goal) || goal.id == null) continue;
      const title =
        typeof goal.title === 'string' && goal.title.trim()
          ? goal.title.trim()
          : typeof goal.name === 'string' && goal.name.trim()
            ? goal.name.trim()
            : null;
      if (!title) continue;
      goals.push({
        id: String(goal.id),
        title,
        companyId,
        companyName,
        ...(typeof goal.status === 'string' ? { status: goal.status } : {}),
      });
    }
  }
  return goals;
}

/**
 * Mirror Paperclip goals into OpenProject as work packages.
 *
 * Fail-closed gates, in order: `config.mirrorEnabled === true` is
 * required for ANY run (including dry-run); creates happen only with
 * dryRun:false; a target project id is required for creates.
 * Idempotency: subject prefix `[paperclip:<companyId>:<goalId>]` —
 * existing packages carrying the prefix are skipped. Limits: only the
 * first page (100) of existing packages is scanned, subjects are
 * editable in OpenProject (renaming breaks the link), there is no
 * standard external-id field (custom fields are instance-specific),
 * and concurrent runs can race. One-way only; nothing is ever updated
 * or deleted in OpenProject, and Paperclip is never written.
 */
export async function mirrorPaperclipGoalsToOpenProject(opts: {
  config: OpenProjectConnectorConfig;
  dryRun?: boolean;
  goals?: PaperclipGoalLike[];
  paperclip?: PaperclipConnectorConfig;
  projectId?: string | number;
  fetchImpl?: ConnectorFetch;
  signal?: AbortSignal;
}): Promise<MirrorResult> {
  const dryRun = opts.dryRun !== false;
  const empty: MirrorResult = { ok: false, dryRun, planned: [], created: [], skipped: [], failed: [] };
  if (opts.config?.mirrorEnabled !== true) {
    return {
      ...empty,
      refused: true,
      reason: 'OpenProject mirror is not enabled (connectors.openproject.mirrorEnabled).',
    };
  }
  const fetchImpl = opts.fetchImpl ?? defaultConnectorFetch;
  const resolved = await resolveOpenProject(opts.config);
  if (!resolved.ok) {
    return { ...empty, refused: true, reason: resolved.headline };
  }
  const typeId = opts.config.mirrorTypeId;
  if (typeId === undefined || typeId === null || String(typeId).trim() === '') {
    return {
      ...empty,
      refused: true,
      reason:
        'OpenProject mirror is enabled but no work-package type id is configured (connectors.openproject.mirrorTypeId); refusing rather than creating typeless packages OpenProject would reject (422).',
    };
  }
  const projectId = opts.projectId ?? opts.config.mirrorProjectId;
  if (!dryRun && (projectId === undefined || projectId === null || String(projectId).trim() === '')) {
    return {
      ...empty,
      refused: true,
      reason: 'No OpenProject project id configured for the mirror (mirrorProjectId).',
    };
  }

  let goals = opts.goals;
  if (!goals) {
    if (!opts.paperclip) {
      return { ...empty, refused: true, reason: 'No Paperclip goals or Paperclip config supplied.' };
    }
    goals = (await fetchPaperclipGoals(opts.paperclip, fetchImpl, opts.signal)) ?? undefined;
    if (!goals) {
      return { ...empty, refused: true, reason: 'Paperclip goals could not be read.' };
    }
  }

  const existing = await fetchWorkPackages(fetchImpl, resolved.value, opts.signal);
  if (!existing.ok) {
    return { ...empty, refused: true, reason: `OpenProject work packages could not be read (${existing.reason}).` };
  }
  const existingSubjects = existing.packages.map((wp) => wp.subject);

  const planned: MirrorPlanItem[] = [];
  const skipped: string[] = [];
  const toCreate: PaperclipGoalLike[] = [];
  for (const goal of goals) {
    const externalId = mirrorExternalId(goal);
    const subject = mirrorSubject(goal);
    if (existingSubjects.some((s) => s.startsWith(`[${externalId}]`))) {
      planned.push({ externalId, subject, action: 'skip-existing' });
      skipped.push(externalId);
    } else {
      planned.push({ externalId, subject, action: 'create' });
      toCreate.push(goal);
    }
  }

  if (dryRun) {
    return { ok: true, dryRun, planned, created: [], skipped, failed: [] };
  }

  const created: MirrorResult['created'] = [];
  const failed: MirrorResult['failed'] = [];
  for (const goal of toCreate.slice(0, MAX_MIRROR_CREATES)) {
    const externalId = mirrorExternalId(goal);
    const body: Record<string, unknown> = {
      subject: mirrorSubject(goal),
      _links: {
        project: { href: `/api/v3/projects/${encodeURIComponent(String(projectId))}` },
        type: { href: `/api/v3/types/${encodeURIComponent(String(typeId))}` },
      },
      description: {
        format: 'markdown',
        raw:
          `Mirrored from Paperclip goal ${goal.id}` +
          (goal.companyName ? ` (${goal.companyName})` : '') +
          '. Paperclip is the source of truth; edits here are not synced back.',
      },
    };
    const result = await fetchJson(fetchImpl, `${resolved.value.base}/api/v3/work_packages`, {
      method: 'POST',
      headers: { ...resolved.value.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      allowLoopbackAndLan: resolved.value.allowLoopbackAndLan,
      signal: opts.signal,
      timeoutMs: resolved.value.timeoutMs,
    });
    if (result.ok) {
      const id = isRecord(result.json) && result.json.id != null ? String(result.json.id) : undefined;
      created.push({ externalId, ...(id ? { workPackageId: id } : {}) });
    } else {
      failed.push({ externalId, reason: result.reason });
    }
  }
  for (const goal of toCreate.slice(MAX_MIRROR_CREATES)) {
    failed.push({ externalId: mirrorExternalId(goal), reason: `mirror create cap (${MAX_MIRROR_CREATES}) reached` });
  }
  return { ok: failed.length === 0, dryRun, planned, created, skipped, failed };
}
