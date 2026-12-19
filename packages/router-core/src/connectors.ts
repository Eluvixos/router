/**
 * Domain connectors + secretary progress-report composer (personas phase 1).
 *
 * A `DomainConnector` is a read-only adapter over one of the operator's
 * domains (companies in Paperclip, code in GitHub, later health/finance/…)
 * that answers one question: "what is the state of this domain right now,
 * what changed since `ctx.since`, what is blocked, and what needs the
 * user?" The secretary persona composes those answers into a single
 * deterministic, voice-ready progress report — no LLM on this path, so a
 * spoken report can never invent a number the connector did not report.
 *
 * Contract rules every connector must keep:
 *   - `summary()` never throws for an unconfigured / unreachable /
 *     misconfigured backend. It returns `status: 'unavailable'` (or
 *     `'error'`) with a human headline instead. `runConnector` enforces
 *     this for third-party connectors too (timeout + catch + normalize).
 *   - Secrets are SecretRefs (`env:`/`file:`/`bao:`/…) resolved through
 *     `resolveUpstreamSecret`, sent only as an Authorization header to the
 *     configured origin, and never copied into headlines, deltas,
 *     blockers, or error strings.
 *   - All egress goes through the SSRF-safe pinned fetch
 *     (`fetchWithPinnedDnsAndRedirects`) unless a `fetchImpl` is injected
 *     (tests). Response bodies are parsed through `readCappedJson` with a
 *     1 MiB cap. Loopback/LAN egress is permitted only for an explicitly
 *     configured Paperclip base (or a loopback GitHub API base for
 *     self-hosted/testing); metadata/link-local targets stay blocked.
 *   - Backend payload shapes are treated as untrusted and variance-prone:
 *     list endpoints may return a bare array or an envelope
 *     (`{data: [...]}`, `{issues: [...]}`, …), fields may be missing, and
 *     unknown fields are ignored. Counts are derived only from fields
 *     actually present.
 */

import { fetchWithPinnedDnsAndRedirects } from './pinned-fetch.js';
import { readCappedJson } from './fetch-policy.js';
import { resolveUpstreamSecret } from './secrets.js';
import { isBlockedSsrfHost } from './ssrf-guard.js';

// ---------------------------------------------------------------------------
// Contract
// ---------------------------------------------------------------------------

export interface ConnectorSummary {
  connectorId: string;
  domain: string;
  status: 'ok' | 'unavailable' | 'error';
  /** One sentence, voice-safe, with the key numbers already in it. */
  headline: string;
  /** What changed since `ctx.since` (empty on a first report). */
  deltas: string[];
  blockers: string[];
  /** Items that need the user; aggregated into `ProgressReport.needsUser`. */
  nextActions: string[];
  /** ISO timestamp the summary describes. */
  asOf: string;
  /** Where the data came from, e.g. 'paperclip' / 'github'. No URLs/secrets. */
  source: string;
  /** Sanitized error detail for status 'error'/'unavailable'. Never a secret. */
  error?: string;
  /** Optional spend/budget (USD) for budget alerts; absent = unknown. */
  spendUsd?: number;
  budgetUsd?: number;
}

/**
 * Whether a summary reports spend at/over `thresholdPct` (default 80%)
 * of its budget. Tolerates legacy field names; missing/invalid numbers
 * or a non-positive budget => false (never alert on no data).
 * (Moved here from domain-connectors.ts to avoid an import cycle;
 * domain-connectors re-exports it for compatibility.)
 */
export function budgetAlertNeedsUser(summary: unknown, thresholdPct: number = 80): boolean {
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return false;
  const rec = summary as Record<string, unknown>;
  const num = (keys: string[]): number | undefined => {
    for (const k of keys) {
      const v = rec[k];
      if (typeof v === 'number' && Number.isFinite(v)) return v;
      if (typeof v === 'string' && v.trim() && Number.isFinite(Number(v))) return Number(v);
    }
    return undefined;
  };
  const threshold = typeof thresholdPct === 'number' && Number.isFinite(thresholdPct) && thresholdPct > 0 ? thresholdPct : 80;
  const spend = num(['spendUsd', 'spentUsd', 'currentSpendUsd', 'spend']);
  const budget = num(['budgetUsd', 'monthlyBudgetUsd', 'limitUsd', 'budget']);
  if (spend === undefined || budget === undefined || budget <= 0 || spend < 0) return false;
  return (spend / budget) * 100 >= threshold;
}

export interface ConnectorContext {
  userId: string;
  /** ISO timestamp of the previous report; null/undefined = first report. */
  since?: string | null;
  signal?: AbortSignal;
  now?: Date;
}

export interface DomainConnector {
  id: string;
  domain: string;
  summary(ctx: ConnectorContext): Promise<ConnectorSummary>;
}

/**
 * Fetch shape connectors depend on. The default adapts
 * `fetchWithPinnedDnsAndRedirects`; tests inject a mock so no live network
 * (and no reliance on the pinned fetch's mocked-global-fetch path) is
 * involved.
 */
export type ConnectorFetch = (
  input: string,
  init?: RequestInit & { allowLoopbackAndLan?: boolean }
) => Promise<Response>;

const defaultConnectorFetch: ConnectorFetch = (input, init) =>
  fetchWithPinnedDnsAndRedirects(input, init ?? {});

export interface PaperclipConnectorConfig {
  enabled?: boolean;
  /** Default 'http://127.0.0.1:3100'. http only for loopback; https otherwise. */
  baseUrl?: string;
  /**
   * Literal key or SecretRef (`env:PAPERCLIP_API_KEY`, …). Never logged.
   * Must be a Paperclip *board* API key: agent keys cannot list
   * companies (GET /api/companies?scope=accessible is board-only), so
   * an agent key here yields an unavailable summary, not company data.
   */
  apiKey?: string;
  /** Budget-alert threshold, percent of monthly budget spent. Default 80. */
  budgetAlertThresholdPct?: number;
  /** Restrict the summary to these company ids. Default: all (capped). */
  companyIds?: string[];
  timeoutMs?: number;
}

export interface GitHubConnectorConfig {
  enabled?: boolean;
  /** Literal token or SecretRef (`env:GITHUB_TOKEN`, …). Never logged. */
  token?: string;
  /** 'owner/name' entries, capped at 10. No repos = unconfigured. */
  repos?: string[];
  /** Default 'https://api.github.com'. https only, except loopback http. */
  apiBaseUrl?: string;
  timeoutMs?: number;
}

export interface ConnectorsConfig {
  paperclip?: PaperclipConnectorConfig;
  github?: GitHubConnectorConfig;
  /** Budget-alert threshold pct applied to summaries carrying spend/budget. Default 80. */
  budgetAlertThresholdPct?: number;
  /** Per-connector timeout used by `composeProgressReport`. Default 8000. */
  timeoutMs?: number;
}

export interface ProgressReport {
  generatedAt: string;
  since: string | null;
  firstReport: boolean;
  sections: ConnectorSummary[];
  /** Voice-ready summary, ~30 seconds spoken, markdown/URL-free. */
  spokenSummary: string;
  needsUser: string[];
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const MAX_RESPONSE_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 8000;
const MAX_LIST_ITEMS_SCANNED = 500;
const MAX_SUMMARY_LIST = 10;
const MAX_SUMMARY_ITEM_CHARS = 240;
const MAX_HEADLINE_CHARS = 300;
const MAX_SPOKEN_CHARS = 900;

function nowOf(ctx: ConnectorContext): Date {
  return ctx.now instanceof Date && Number.isFinite(ctx.now.getTime())
    ? ctx.now
    : new Date();
}

function clampTimeoutMs(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.min(Math.max(Math.floor(value), 100), 60_000);
}

/** Strip URLs and credential-looking fragments from text bound for a summary. */
function sanitizeForSummary(text: string, maxChars: number): string {
  const cleaned = String(text ?? '')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(
      /\b(api[_-]?key|access[_-]?token|token|secret|password)\s*[:=]\s*\S+/gi,
      '$1=[redacted]'
    )
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > maxChars
    ? `${cleaned.slice(0, maxChars - 1).trimEnd()}…`
    : cleaned;
}

function errorMessage(err: unknown): string {
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : 'unknown error';
  return sanitizeForSummary(raw, 200) || 'unknown error';
}

export function unavailableSummary(
  connectorId: string,
  domain: string,
  headline: string,
  source: string
): ConnectorSummary {
  return {
    connectorId,
    domain,
    status: 'unavailable',
    headline: sanitizeForSummary(headline, MAX_HEADLINE_CHARS),
    deltas: [],
    blockers: [],
    nextActions: [],
    asOf: new Date().toISOString(),
    source,
  };
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '::1' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

/** Lexical RFC1918 / CGNAT / ULA / mDNS-suffix check (DNS pinning re-checks). */
function isPrivateLanHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (isLoopbackHost(host)) return true;
  if (host.endsWith('.local') || host.endsWith('.lan') || host.endsWith('.home')) {
    return true;
  }
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return (
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) // Tailscale CGNAT 100.64.0.0/10
    );
  }
  // IPv6 unique-local fc00::/7
  return /^f[cd][0-9a-f]{0,2}:/.test(host);
}

interface ValidatedBase {
  /** Origin + optional path prefix, no trailing slash. */
  base: string;
  hostname: string;
  loopback: boolean;
  privateLan: boolean;
}

/**
 * Validates an operator-configured connector base URL. Returns a reason
 * string instead of throwing so callers can answer 'unavailable'.
 * Rules: must parse; no embedded credentials, query, or fragment; http
 * only for loopback hosts; metadata/link-local hosts always rejected
 * (via the shared SSRF guard, which also covers 0.0.0.0/multicast/NAT64).
 */
function validateConnectorBase(
  raw: string,
  opts: { allowPrivateLan: boolean }
): { ok: true; value: ValidatedBase } | { ok: false; reason: string } {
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
  const hostname = parsed.hostname;
  if (!hostname) return { ok: false, reason: 'base URL has no host' };
  const loopback = isLoopbackHost(hostname);
  const privateLan = isPrivateLanHost(hostname);
  if (parsed.protocol === 'http:' && !loopback) {
    return {
      ok: false,
      reason: 'http is only allowed for loopback hosts; use https',
    };
  }
  if (privateLan && !loopback && !opts.allowPrivateLan) {
    return { ok: false, reason: 'private LAN hosts are not allowed for this connector' };
  }
  // Metadata / link-local / 0.0.0.0 / multicast stay blocked even when
  // loopback+LAN is otherwise permitted.
  if (isBlockedSsrfHost(hostname, { allowLoopbackAndLan: true })) {
    return { ok: false, reason: 'host is a blocked metadata/link-local target' };
  }
  const pathPrefix = parsed.pathname.replace(/\/+$/, '');
  return {
    ok: true,
    value: {
      base: `${parsed.origin}${pathPrefix}`,
      hostname,
      loopback,
      privateLan,
    },
  };
}

/** Merge an outer signal with a per-request timeout into one AbortSignal. */
function requestSignal(
  outer: AbortSignal | undefined,
  timeoutMs: number
): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`request timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  const onOuterAbort = () => controller.abort(outer?.reason);
  if (outer) {
    if (outer.aborted) controller.abort(outer.reason);
    else outer.addEventListener('abort', onOuterAbort, { once: true });
  }
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      outer?.removeEventListener('abort', onOuterAbort);
    },
  };
}

type FetchJsonResult =
  | { ok: true; status: number; json: unknown }
  | { ok: false; status?: number; reason: string };

async function fetchJson(
  fetchImpl: ConnectorFetch,
  url: string,
  opts: {
    headers: Record<string, string>;
    allowLoopbackAndLan: boolean;
    signal?: AbortSignal;
    timeoutMs: number;
  }
): Promise<FetchJsonResult> {
  const { signal, dispose } = requestSignal(opts.signal, opts.timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: opts.headers,
      signal,
      allowLoopbackAndLan: opts.allowLoopbackAndLan,
    });
    if (!res.ok) {
      try {
        await res.body?.cancel();
      } catch {}
      return { ok: false, status: res.status, reason: `HTTP ${res.status}` };
    }
    const json: unknown = await readCappedJson(res, MAX_RESPONSE_BYTES);
    return { ok: true, status: res.status, json };
  } catch (err) {
    return { ok: false, reason: errorMessage(err) };
  } finally {
    dispose();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Defensive list extraction: bare array, or an envelope keyed by one of
 * `keys` (also nested under `data`). Returns null when no list is present
 * so callers can distinguish "empty" from "shape we don't understand".
 */
function extractList(payload: unknown, keys: string[]): unknown[] | null {
  if (Array.isArray(payload)) return payload.slice(0, MAX_LIST_ITEMS_SCANNED);
  if (!isRecord(payload)) return null;
  for (const key of [...keys, 'data', 'items', 'results']) {
    const value = payload[key];
    if (Array.isArray(value)) return value.slice(0, MAX_LIST_ITEMS_SCANNED);
    if (isRecord(value)) {
      const nested = extractList(value, keys);
      if (nested) return nested;
    }
  }
  return null;
}

function stringField(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return undefined;
}

function parseTimeMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Tolerate epoch seconds as well as milliseconds.
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function plural(count: number, singular: string, pluralForm?: string): string {
  return `${count} ${count === 1 ? singular : (pluralForm ?? `${singular}s`)}`;
}

/**
 * Resolve a configured secret. Distinguishes "not configured" (proceed
 * unauthenticated) from "configured but unresolvable" (misconfiguration:
 * fail closed as unavailable rather than silently calling unauthenticated).
 */
async function resolveConfiguredSecret(
  raw: string | undefined
): Promise<{ state: 'absent' } | { state: 'resolved'; value: string } | { state: 'unresolvable' }> {
  if (typeof raw !== 'string' || !raw.trim()) return { state: 'absent' };
  const value = await resolveUpstreamSecret(raw);
  return value ? { state: 'resolved', value } : { state: 'unresolvable' };
}

// ---------------------------------------------------------------------------
// Paperclip connector (domain: companies)
// ---------------------------------------------------------------------------

const PAPERCLIP_ID = 'paperclip';
const PAPERCLIP_DOMAIN = 'companies';
const PAPERCLIP_DEFAULT_BASE = 'http://127.0.0.1:3100';
const PAPERCLIP_MAX_COMPANIES = 5;
const CLOSED_ISSUE_STATUSES = new Set([
  'done',
  'closed',
  'completed',
  'cancelled',
  'canceled',
]);

export function createPaperclipConnector(
  config: PaperclipConnectorConfig = {},
  fetchImpl: ConnectorFetch = defaultConnectorFetch
): DomainConnector {
  return {
    id: PAPERCLIP_ID,
    domain: PAPERCLIP_DOMAIN,
    async summary(ctx: ConnectorContext): Promise<ConnectorSummary> {
      const asOf = nowOf(ctx).toISOString();
      const unavailable = (headline: string, error?: string): ConnectorSummary => ({
        ...unavailableSummary(PAPERCLIP_ID, PAPERCLIP_DOMAIN, headline, PAPERCLIP_ID),
        asOf,
        ...(error ? { error } : {}),
      });

      if (config.enabled === false) {
        return unavailable('Paperclip connector is disabled.');
      }

      const validated = validateConnectorBase(config.baseUrl ?? PAPERCLIP_DEFAULT_BASE, {
        allowPrivateLan: true,
      });
      if (!validated.ok) {
        return unavailable(
          'Paperclip base URL is not usable; check the connector configuration.',
          validated.reason
        );
      }
      const { base, privateLan } = validated.value;
      // Loopback/LAN egress is opened only for an explicitly configured
      // local Paperclip; a public https base stays on the strict guard.
      const allowLoopbackAndLan = privateLan;
      const timeoutMs = clampTimeoutMs(config.timeoutMs, DEFAULT_TIMEOUT_MS);

      const secret = await resolveConfiguredSecret(config.apiKey);
      if (secret.state === 'unresolvable') {
        return unavailable(
          'Paperclip API key is configured but could not be resolved from its secret reference.'
        );
      }
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (secret.state === 'resolved') {
        headers.Authorization = `Bearer ${secret.value}`;
      }
      const get = (path: string) =>
        fetchJson(fetchImpl, `${base}${path}`, {
          headers,
          allowLoopbackAndLan,
          signal: ctx.signal,
          timeoutMs,
        });

      const companiesResult = await get('/api/companies?scope=accessible');
      if (!companiesResult.ok) {
        const authHint =
          companiesResult.status === 401 || companiesResult.status === 403
            ? ' Paperclip rejected the credentials.'
            : '';
        return unavailable(
          `Paperclip is unreachable, so company status is unavailable.${authHint}`,
          companiesResult.reason
        );
      }
      const companyRows = extractList(companiesResult.json, ['companies']);
      if (!companyRows) {
        return unavailable(
          'Paperclip answered, but its company list was not in a recognized shape.',
          'unrecognized /api/companies payload'
        );
      }

      interface CompanyRef {
        id: string;
        name: string;
      }
      // Tolerant budget parse: Paperclip companies may carry
      // budgetMonthlyCents / spentMonthlyCents (number or numeric string).
      const centsField = (row: Record<string, unknown>, key: string): number | undefined => {
        const v = row[key];
        const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
        return Number.isFinite(n) && n >= 0 ? n : undefined;
      };
      let budgetCents = 0;
      let spentCents = 0;
      let sawBudget = false;
      let sawSpend = false;
      const wanted = new Set(
        (config.companyIds ?? []).map((id) => String(id).trim()).filter(Boolean)
      );
      const companies: CompanyRef[] = [];
      for (const row of companyRows) {
        if (!isRecord(row)) continue;
        const id = stringField(row, ['id', 'companyId', '_id']);
        if (!id) continue;
        if (wanted.size > 0 && !wanted.has(id)) continue;
        companies.push({ id, name: stringField(row, ['name', 'title']) ?? id });
        const b = centsField(row, 'budgetMonthlyCents');
        const sp = centsField(row, 'spentMonthlyCents');
        if (b !== undefined) { budgetCents += b; sawBudget = true; }
        if (sp !== undefined) { spentCents += sp; sawSpend = true; }
        if (companies.length >= PAPERCLIP_MAX_COMPANIES) break;
      }

      if (companies.length === 0) {
        return unavailable(
          wanted.size > 0
            ? 'None of the configured Paperclip companies were found.'
            : 'Paperclip reported no companies.'
        );
      }

      const sinceMs = ctx.since ? parseTimeMs(ctx.since) : null;
      let openIssues = 0;
      let blockedIssues = 0;
      let goals = 0;
      let updatedSince = 0;
      const blockers: string[] = [];
      const deltas: string[] = [];
      const nextActions: string[] = [];
      let partialFailures = 0;

      // Per-company reads are independent; a 404/shape miss on one company
      // degrades that company only, never the whole summary.
      const perCompany = await Promise.all(
        companies.map(async (company) => {
          const [issuesResult, goalsResult] = await Promise.all([
            get(`/api/companies/${encodeURIComponent(company.id)}/issues`),
            get(`/api/companies/${encodeURIComponent(company.id)}/goals`),
          ]);
          return { company, issuesResult, goalsResult };
        })
      );

      for (const { company, issuesResult, goalsResult } of perCompany) {
        if (issuesResult.ok) {
          const rows = extractList(issuesResult.json, ['issues']);
          if (rows) {
            for (const row of rows) {
              if (!isRecord(row)) continue;
              const status = (
                stringField(row, ['status', 'state']) ?? ''
              ).toLowerCase();
              if (CLOSED_ISSUE_STATUSES.has(status)) continue;
              openIssues++;
              const title =
                stringField(row, ['title', 'name', 'identifier']) ?? 'untitled issue';
              if (status === 'blocked' || row.blocked === true) {
                blockedIssues++;
                if (blockers.length < MAX_SUMMARY_LIST) {
                  blockers.push(
                    sanitizeForSummary(
                      `Blocked in ${company.name}: ${title}`,
                      MAX_SUMMARY_ITEM_CHARS
                    )
                  );
                }
              }
              if (sinceMs !== null) {
                const updatedMs = parseTimeMs(row.updatedAt ?? row.updated_at);
                if (updatedMs !== null && updatedMs > sinceMs) {
                  updatedSince++;
                  if (deltas.length < 3) {
                    deltas.push(
                      sanitizeForSummary(
                        `Updated in ${company.name}: ${title}`,
                        MAX_SUMMARY_ITEM_CHARS
                      )
                    );
                  }
                }
              }
            }
          } else {
            partialFailures++;
          }
        } else {
          partialFailures++;
        }

        if (goalsResult.ok) {
          const rows = extractList(goalsResult.json, ['goals']);
          if (rows) {
            goals += rows.filter((row) => {
              if (!isRecord(row)) return false;
              const st = (stringField(row, ['status', 'state']) ?? '').toLowerCase();
              return st !== 'achieved' && st !== 'cancelled' && st !== 'canceled';
            }).length;
          } else {
            partialFailures++;
          }
        } else {
          partialFailures++;
        }
      }

      if (sinceMs !== null && updatedSince > 0) {
        deltas.unshift(
          `${plural(updatedSince, 'open issue')} updated since the last report.`
        );
      }
      if (blockedIssues > 0) {
        nextActions.push(
          `Review ${plural(blockedIssues, 'blocked Paperclip issue')}.`
        );
      }
      if (partialFailures > 0) {
        nextActions.push(
          'Some Paperclip company data could not be read; check the Paperclip API and credentials.'
        );
      }

      const spendUsd = sawSpend ? spentCents / 100 : undefined;
      const budgetUsd = sawBudget ? budgetCents / 100 : undefined;
      if (budgetAlertNeedsUser({ spendUsd, budgetUsd }, config.budgetAlertThresholdPct ?? 80)) {
        nextActions.push(
          `Paperclip spend is at ${Math.round(((spendUsd as number) / (budgetUsd as number)) * 100)}% of its monthly budget.`
        );
      }
      const headline =
        `Paperclip: ${plural(companies.length, 'company', 'companies')}, ` +
        `${plural(openIssues, 'open issue')} (${blockedIssues} blocked), ` +
        `${plural(goals, 'goal')}.`;

      return {
        connectorId: PAPERCLIP_ID,
        domain: PAPERCLIP_DOMAIN,
        status: 'ok',
        headline,
        deltas: deltas.slice(0, MAX_SUMMARY_LIST),
        blockers,
        nextActions,
        asOf,
        source: PAPERCLIP_ID,
        ...(spendUsd !== undefined ? { spendUsd } : {}),
        ...(budgetUsd !== undefined ? { budgetUsd } : {}),
      };
    },
  };
}

// ---------------------------------------------------------------------------
// GitHub connector (domain: code)
// ---------------------------------------------------------------------------

const GITHUB_ID = 'github';
const GITHUB_DOMAIN = 'code';
const GITHUB_DEFAULT_API_BASE = 'https://api.github.com';
const GITHUB_MAX_REPOS = 10;
const GITHUB_REPO_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export function createGitHubConnector(
  config: GitHubConnectorConfig = {},
  fetchImpl: ConnectorFetch = defaultConnectorFetch
): DomainConnector {
  return {
    id: GITHUB_ID,
    domain: GITHUB_DOMAIN,
    async summary(ctx: ConnectorContext): Promise<ConnectorSummary> {
      const asOf = nowOf(ctx).toISOString();
      const unavailable = (headline: string, error?: string): ConnectorSummary => ({
        ...unavailableSummary(GITHUB_ID, GITHUB_DOMAIN, headline, GITHUB_ID),
        asOf,
        ...(error ? { error } : {}),
      });

      if (config.enabled === false) {
        return unavailable('GitHub connector is disabled.');
      }

      const configuredRepos = (config.repos ?? [])
        .map((repo) => String(repo).trim())
        .filter(Boolean);
      if (configuredRepos.length === 0) {
        return unavailable('GitHub connector has no repositories configured.');
      }
      const repos: string[] = [];
      let invalidRepos = 0;
      for (const repo of configuredRepos) {
        const name = repo.split('/')[1] ?? '';
        if (!GITHUB_REPO_PATTERN.test(repo) || name === '.' || name === '..') {
          invalidRepos++;
          continue;
        }
        if (!repos.includes(repo)) repos.push(repo);
        if (repos.length >= GITHUB_MAX_REPOS) break;
      }
      if (repos.length === 0) {
        return unavailable(
          'No valid GitHub repositories are configured (expected owner/name).'
        );
      }

      const validated = validateConnectorBase(
        config.apiBaseUrl ?? GITHUB_DEFAULT_API_BASE,
        { allowPrivateLan: false }
      );
      if (!validated.ok) {
        return unavailable(
          'GitHub API base URL is not usable; check the connector configuration.',
          validated.reason
        );
      }
      const { base, loopback } = validated.value;
      // Public GitHub stays on the strict SSRF guard. Loopback is opened
      // only when the operator explicitly pointed the API base at loopback
      // (self-hosted/test double); LAN bases are rejected above.
      const allowLoopbackAndLan = loopback;
      const timeoutMs = clampTimeoutMs(config.timeoutMs, DEFAULT_TIMEOUT_MS);

      const secret = await resolveConfiguredSecret(config.token);
      if (secret.state === 'unresolvable') {
        return unavailable(
          'GitHub token is configured but could not be resolved from its secret reference.'
        );
      }
      const headers: Record<string, string> = {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'eluvix-router-core',
      };
      if (secret.state === 'resolved') {
        headers.Authorization = `Bearer ${secret.value}`;
      }
      const get = (path: string) =>
        fetchJson(fetchImpl, `${base}${path}`, {
          headers,
          allowLoopbackAndLan,
          signal: ctx.signal,
          timeoutMs,
        });

      const sinceMs = ctx.since ? parseTimeMs(ctx.since) : null;
      let openPrs = 0;
      let draftPrs = 0;
      let openIssues = 0;
      let prsUpdatedSince = 0;
      let successfulReads = 0;
      const blockers: string[] = [];
      const deltas: string[] = [];
      const nextActions: string[] = [];
      const failedRepos: string[] = [];

      // Paginate per_page=100 up to a 500-row cap per list; disclose
      // when the cap truncates counts instead of silently undercounting.
      const GITHUB_PAGE_CAP = 500;
      let cappedLists = 0;
      const getPaged = async (path: string) => {
        const rows: unknown[] = [];
        for (let page = 1; rows.length < GITHUB_PAGE_CAP; page++) {
          const sep = path.includes('?') ? '&' : '?';
          const result = await get(`${path}${sep}per_page=100&page=${page}`);
          if (!result.ok) return page === 1 ? result : { ok: true as const, status: 200, json: rows };
          const pageRows = extractList(result.json, ['pull_requests', 'pulls', 'issues']);
          if (!pageRows) return page === 1 ? result : { ok: true as const, status: 200, json: rows };
          rows.push(...pageRows);
          if (pageRows.length < 100) break;
          if (rows.length >= GITHUB_PAGE_CAP) cappedLists++;
        }
        return { ok: true as const, status: 200, json: rows.slice(0, GITHUB_PAGE_CAP) };
      };
      const perRepo = await Promise.all(
        repos.map(async (repo) => {
          const [owner, name] = repo.split('/');
          const repoPath = `/repos/${encodeURIComponent(owner ?? '')}/${encodeURIComponent(name ?? '')}`;
          const [pullsResult, issuesResult] = await Promise.all([
            getPaged(`${repoPath}/pulls?state=open`),
            getPaged(`${repoPath}/issues?state=open`),
          ]);
          return { repo, pullsResult, issuesResult };
        })
      );

      for (const { repo, pullsResult, issuesResult } of perRepo) {
        let repoFailed = false;

        if (pullsResult.ok) {
          const rows = extractList(pullsResult.json, ['pull_requests', 'pulls']);
          if (rows) {
            successfulReads++;
            for (const row of rows) {
              if (!isRecord(row)) continue;
              openPrs++;
              if (row.draft === true) draftPrs++;
              const number = stringField(row, ['number']);
              const title = stringField(row, ['title']) ?? 'untitled pull request';
              const labels = Array.isArray(row.labels) ? row.labels : [];
              const isBlocked = labels.some((label) => {
                const labelName = isRecord(label)
                  ? stringField(label, ['name'])
                  : typeof label === 'string'
                    ? label
                    : undefined;
                return labelName?.toLowerCase().includes('blocked') ?? false;
              });
              if (isBlocked && blockers.length < MAX_SUMMARY_LIST) {
                blockers.push(
                  sanitizeForSummary(
                    `Blocked PR in ${repo}${number ? ` #${number}` : ''}: ${title}`,
                    MAX_SUMMARY_ITEM_CHARS
                  )
                );
              }
              if (sinceMs !== null) {
                const updatedMs = parseTimeMs(row.updated_at ?? row.updatedAt);
                if (updatedMs !== null && updatedMs > sinceMs) {
                  prsUpdatedSince++;
                  if (deltas.length < 3) {
                    deltas.push(
                      sanitizeForSummary(
                        `Updated PR in ${repo}${number ? ` #${number}` : ''}: ${title}`,
                        MAX_SUMMARY_ITEM_CHARS
                      )
                    );
                  }
                }
              }
            }
          } else {
            repoFailed = true;
          }
        } else {
          repoFailed = true;
        }

        if (issuesResult.ok) {
          const rows = extractList(issuesResult.json, ['issues']);
          if (rows) {
            successfulReads++;
            for (const row of rows) {
              if (!isRecord(row)) continue;
              // GitHub's issues endpoint also returns pull requests;
              // they carry a `pull_request` object and are counted above.
              if ('pull_request' in row && row.pull_request != null) continue;
              openIssues++;
            }
          } else {
            repoFailed = true;
          }
        } else {
          repoFailed = true;
        }

        if (repoFailed) failedRepos.push(repo);
      }

      if (successfulReads === 0) {
        return {
          ...unavailable(
            'GitHub could not be read for any configured repository.',
            `all ${plural(repos.length, 'repository', 'repositories')} failed`
          ),
          status: 'error',
        };
      }

      if (sinceMs !== null && prsUpdatedSince > 0) {
        deltas.unshift(
          `${plural(prsUpdatedSince, 'open pull request')} updated since the last report.`
        );
      }
      const readyPrs = openPrs - draftPrs;
      if (readyPrs > 0) {
        nextActions.push(`Review ${plural(readyPrs, 'ready pull request')}.`);
      }
      for (const repo of failedRepos.slice(0, 3)) {
        nextActions.push(`Check GitHub access for ${repo}.`);
      }
      if (invalidRepos > 0) {
        nextActions.push(
          `Fix ${plural(invalidRepos, 'invalid GitHub repo entry', 'invalid GitHub repo entries')} in the connector configuration.`
        );
      }

      if (cappedLists > 0) {
        nextActions.push('GitHub counts are capped at 500 rows per list; some open items may not be counted.');
      }
      const headline =
        `GitHub: ${plural(openPrs, 'open pull request')} ` +
        `(${readyPrs} ready, ${draftPrs} draft) and ` +
        `${plural(openIssues, 'open issue')} across ` +
        `${plural(repos.length, 'repository', 'repositories')}.`;

      return {
        connectorId: GITHUB_ID,
        domain: GITHUB_DOMAIN,
        status: 'ok',
        headline,
        deltas: deltas.slice(0, MAX_SUMMARY_LIST),
        blockers,
        nextActions,
        asOf,
        source: GITHUB_ID,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Config -> connectors
// ---------------------------------------------------------------------------

/**
 * Builds the connector set from operator config. Gating rules:
 *   - Paperclip is included only when `config.paperclip` is present
 *     (its base URL has a loopback default, so presence = intent) and
 *     `enabled !== false`.
 *   - GitHub is included only when `config.github` is present,
 *     `enabled !== false`, and at least one repo is configured —
 *     without repos there is nothing meaningful to summarize.
 * A connector built directly via its factory still answers
 * 'unavailable' when unconfigured; this builder simply keeps
 * unconfigured domains out of the spoken report entirely.
 */
export function buildConnectorsFromConfig(
  config: ConnectorsConfig = {},
  fetchImpl: ConnectorFetch = defaultConnectorFetch
): DomainConnector[] {
  const connectors: DomainConnector[] = [];
  if (config.paperclip && config.paperclip.enabled !== false) {
    connectors.push(createPaperclipConnector(config.paperclip, fetchImpl));
  }
  const githubRepos = (config.github?.repos ?? []).filter(
    (repo) => typeof repo === 'string' && repo.trim().length > 0
  );
  if (config.github && config.github.enabled !== false && githubRepos.length > 0) {
    connectors.push(createGitHubConnector(config.github, fetchImpl));
  }
  return connectors;
}

// ---------------------------------------------------------------------------
// runConnector: timeout + catch + normalize
// ---------------------------------------------------------------------------

function normalizeStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const cleaned = sanitizeForSummary(item, MAX_SUMMARY_ITEM_CHARS);
    if (cleaned) out.push(cleaned);
    if (out.length >= MAX_SUMMARY_LIST) break;
  }
  return out;
}

function normalizeSummary(
  raw: unknown,
  connector: DomainConnector,
  fallbackAsOf: string
): ConnectorSummary {
  const record = isRecord(raw) ? raw : {};
  const status =
    record.status === 'ok' || record.status === 'unavailable' || record.status === 'error'
      ? record.status
      : 'error';
  const headline =
    typeof record.headline === 'string' && record.headline.trim()
      ? sanitizeForSummary(record.headline, MAX_HEADLINE_CHARS)
      : `${connector.domain} status is unavailable.`;
  const asOfMs = parseTimeMs(record.asOf);
  return {
    // Identity comes from the connector itself, not its payload.
    connectorId: connector.id,
    domain: connector.domain,
    status,
    headline,
    deltas: normalizeStringList(record.deltas),
    blockers: normalizeStringList(record.blockers),
    nextActions: normalizeStringList(record.nextActions),
    asOf: asOfMs !== null ? new Date(asOfMs).toISOString() : fallbackAsOf,
    source:
      typeof record.source === 'string' && record.source.trim()
        ? sanitizeForSummary(record.source, 80)
        : connector.id,
    ...(typeof record.error === 'string' && record.error.trim()
      ? { error: sanitizeForSummary(record.error, 200) }
      : {}),
    ...(typeof record.spendUsd === 'number' && Number.isFinite(record.spendUsd) && record.spendUsd >= 0
      ? { spendUsd: record.spendUsd }
      : {}),
    ...(typeof record.budgetUsd === 'number' && Number.isFinite(record.budgetUsd) && record.budgetUsd > 0
      ? { budgetUsd: record.budgetUsd }
      : {}),
  };
}

/**
 * Runs one connector with a hard timeout and total error containment:
 * a throwing, hanging, or malformed connector yields a status 'error'
 * summary, never a rejected promise, so one bad domain cannot sink the
 * whole progress report.
 */
export async function runConnector(
  connector: DomainConnector,
  ctx: ConnectorContext,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<ConnectorSummary> {
  const budgetMs = clampTimeoutMs(timeoutMs, DEFAULT_TIMEOUT_MS);
  const fallbackAsOf = nowOf(ctx).toISOString();
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort(ctx.signal?.reason);
  if (ctx.signal) {
    if (ctx.signal.aborted) controller.abort(ctx.signal.reason);
    else ctx.signal.addEventListener('abort', onOuterAbort, { once: true });
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort(new Error(`connector timed out after ${budgetMs}ms`));
      reject(new Error(`timed out after ${budgetMs}ms`));
    }, budgetMs);
  });

  try {
    const raw = await Promise.race([
      connector.summary({ ...ctx, signal: controller.signal }),
      timeout,
    ]);
    return normalizeSummary(raw, connector, fallbackAsOf);
  } catch (err) {
    const message = errorMessage(err);
    return {
      connectorId: connector.id,
      domain: connector.domain,
      status: 'error',
      headline: sanitizeForSummary(
        `${connector.domain} could not be checked (${message}).`,
        MAX_HEADLINE_CHARS
      ),
      deltas: [],
      blockers: [],
      nextActions: [],
      asOf: fallbackAsOf,
      source: connector.id,
      error: message,
    };
  } finally {
    if (timer) clearTimeout(timer);
    ctx.signal?.removeEventListener('abort', onOuterAbort);
  }
}

// ---------------------------------------------------------------------------
// Secretary progress-report composer
// ---------------------------------------------------------------------------

function spokenText(text: string): string {
  return String(text ?? '')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/[*_`#>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function asSentence(text: string): string {
  const cleaned = spokenText(text);
  if (!cleaned) return '';
  return /[.!?]$/.test(cleaned) ? cleaned : `${cleaned}.`;
}

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

function spokenSince(sinceMs: number): string {
  const date = new Date(sinceMs);
  return `${MONTH_NAMES[date.getUTCMonth()]} ${date.getUTCDate()}`;
}

function domainLabel(domain: string): string {
  const cleaned = spokenText(domain) || 'A domain';
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

function capSpoken(text: string): string {
  if (text.length <= MAX_SPOKEN_CHARS) return text;
  const cut = text.slice(0, MAX_SPOKEN_CHARS);
  const lastSentenceEnd = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '));
  if (lastSentenceEnd > MAX_SPOKEN_CHARS / 2) {
    return cut.slice(0, lastSentenceEnd + 1);
  }
  return `${cut.trimEnd()}…`;
}

/**
 * Composes a progress report across connectors, in parallel, each with
 * its own timeout (default 8000ms). Deterministic and LLM-free: the
 * spoken summary is assembled only from connector headlines, blockers,
 * and next actions, so every number spoken came from a connector.
 */
export async function composeProgressReport(opts: {
  connectors: DomainConnector[];
  userId: string;
  since?: string | null;
  timeoutMs?: number;
  now?: Date;
  /** Budget-alert threshold pct for summaries carrying spend/budget. Default 80. */
  budgetAlertThresholdPct?: number;
}): Promise<ProgressReport> {
  const now =
    opts.now instanceof Date && Number.isFinite(opts.now.getTime())
      ? opts.now
      : new Date();
  const sinceMs = opts.since ? parseTimeMs(opts.since) : null;
  const since = sinceMs !== null ? new Date(sinceMs).toISOString() : null;
  const firstReport = since === null;
  const timeoutMs = clampTimeoutMs(opts.timeoutMs, DEFAULT_TIMEOUT_MS);

  const sections = await Promise.all(
    (opts.connectors ?? []).map((connector) =>
      runConnector(
        connector,
        { userId: opts.userId, since, now },
        timeoutMs
      )
    )
  );

  const needsUser: string[] = [];
  const seenNeeds = new Set<string>();
  for (const section of sections) {
    if (section.status !== 'ok') continue;
    // Budget alerts: any section carrying spend/budget at/over the
    // threshold needs the user, even if the connector forgot to say so.
    const sectionActions = [...section.nextActions];
    if (
      budgetAlertNeedsUser(section, opts.budgetAlertThresholdPct ?? 80) &&
      !sectionActions.some((a) => /budget/i.test(a))
    ) {
      sectionActions.push(
        `${section.domain} spend is at ${Math.round(((section.spendUsd as number) / (section.budgetUsd as number)) * 100)}% of its budget.`
      );
    }
    for (const action of sectionActions) {
      const key = action.toLowerCase();
      if (seenNeeds.has(key)) continue;
      seenNeeds.add(key);
      needsUser.push(action);
      if (needsUser.length >= MAX_SUMMARY_LIST) break;
    }
    if (needsUser.length >= MAX_SUMMARY_LIST) break;
  }

  const spoken: string[] = [];
  spoken.push(
    firstReport
      ? "Here's your first progress report."
      : `Here's what changed since ${spokenSince(sinceMs as number)}.`
  );
  for (const section of sections) {
    if (section.status === 'ok') {
      const headline = asSentence(section.headline);
      if (headline) spoken.push(headline);
    } else if (section.status === 'unavailable') {
      spoken.push(`${domainLabel(section.domain)} is unavailable right now.`);
    } else {
      spoken.push(`${domainLabel(section.domain)} couldn't be checked right now.`);
    }
  }
  const spokenBlockers = sections
    .filter((section) => section.status === 'ok')
    .flatMap((section) => section.blockers)
    .slice(0, 3)
    .map((blocker) => spokenText(blocker).replace(/[.!?]+$/, ''))
    .filter(Boolean);
  if (spokenBlockers.length > 0) {
    spoken.push(`Blockers: ${spokenBlockers.join('; ')}.`);
  }
  if (needsUser.length > 0) {
    const items = needsUser
      .slice(0, 3)
      .map((item) => spokenText(item).replace(/[.!?]+$/, ''))
      .filter(Boolean);
    spoken.push(`Needs you: ${items.join('; ')}.`);
  } else {
    spoken.push('Nothing needs you right now.');
  }

  return {
    generatedAt: now.toISOString(),
    since,
    firstReport,
    sections,
    spokenSummary: capSpoken(spoken.join(' ')),
    needsUser,
  };
}
