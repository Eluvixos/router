/**
 * Phase 3 domain connectors: Fitdjinn (health), BoltBooks (finance),
 * BokBot (farm), IroncladGrants (grants). Read-only, same contract as the
 * Phase 1 Paperclip/GitHub connectors in connectors.ts.
 *
 * Assumed backend contract (operator must verify per deployment): each
 * backend exposes `GET {baseUrl}/api/summary` (path configurable via
 * `summaryPath`) returning a JSON object with the tolerant field names
 * parsed below. Unknown/missing fields are ignored; a payload with no
 * recognized field answers 'unavailable', never a crash and never an
 * invented number.
 *
 * Fail-closed rules (stricter than Paperclip, these domains are
 * health/finance/farm/grants):
 *   - No `baseUrl` or no `apiKey` configured => 'unavailable', no fetch.
 *     These connectors never call a backend unauthenticated.
 *   - A configured but unresolvable SecretRef => 'unavailable', no fetch.
 *   - http only for loopback hosts; https required otherwise (private
 *     LAN / Tailscale https bases allowed, mirroring Paperclip; metadata
 *     and link-local hosts always blocked via the shared SSRF guard).
 *   - Secrets resolve via `resolveUpstreamSecret`, travel only as an
 *     Authorization header to the configured origin, and are stripped
 *     (with URLs) from every headline/delta/blocker/error string.
 *   - Egress via the SSRF-safe pinned fetch unless `fetchImpl` injected;
 *     bodies capped at 1 MiB via `readCappedJson`; per-request timeout.
 *
 * NOTE: the small helpers below mirror private helpers in connectors.ts
 * (sanitize/validate/fetchJson/secret resolution). They are duplicated
 * here so this slice does not edit connectors.ts; the integrator may
 * extract them into a shared module later.
 */

import { fetchWithPinnedDnsAndRedirects } from './pinned-fetch.js';
import { readCappedJson } from './fetch-policy.js';
import { resolveUpstreamSecret } from './secrets.js';
import { isBlockedSsrfHost } from './ssrf-guard.js';
import {
  unavailableSummary,
  type ConnectorContext,
  type ConnectorFetch,
  type ConnectorSummary,
  type DomainConnector,
} from './connectors.js';
import { grantedDomainScopes } from './personas.js';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface DomainSummaryConnectorConfig {
  enabled?: boolean;
  /** Required. http only for loopback; https otherwise. No default. */
  baseUrl?: string;
  /**
   * Required. Literal key or SecretRef (`env:FITDJINN_API_KEY`, …).
   * Never logged; integrator must redact it from config APIs.
   */
  apiKey?: string;
  /** Summary endpoint path. Default '/api/summary'. Path only, no query. */
  summaryPath?: string;
  timeoutMs?: number;
}

export type FitdjinnConnectorConfig = DomainSummaryConnectorConfig;
export type BoltBooksConnectorConfig = DomainSummaryConnectorConfig;
export type BokBotConnectorConfig = DomainSummaryConnectorConfig;
export type IroncladGrantsConnectorConfig = DomainSummaryConnectorConfig;

/** Config blocks to merge into `ConnectorsConfig` (integrator wiring). */
export interface DomainConnectorsConfig {
  fitdjinn?: FitdjinnConnectorConfig;
  boltbooks?: BoltBooksConnectorConfig;
  bokbot?: BokBotConnectorConfig;
  ironcladgrants?: IroncladGrantsConnectorConfig;
}

// ---------------------------------------------------------------------------
// Shared helpers (mirrored from connectors.ts; see header note)
// ---------------------------------------------------------------------------

const MAX_RESPONSE_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 8000;
const MAX_LIST_ITEMS_SCANNED = 500;
const MAX_SUMMARY_LIST = 10;
const MAX_SUMMARY_ITEM_CHARS = 240;
const MAX_HEADLINE_CHARS = 300;
const DEFAULT_SUMMARY_PATH = '/api/summary';

const defaultConnectorFetch: ConnectorFetch = (input, init) =>
  fetchWithPinnedDnsAndRedirects(input, init ?? {});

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

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '::1' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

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
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  return /^f[cd][0-9a-f]{0,2}:/.test(host);
}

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
  const hostname = parsed.hostname;
  if (!hostname) return { ok: false, reason: 'base URL has no host' };
  const loopback = isLoopbackHost(hostname);
  const privateLan = isPrivateLanHost(hostname);
  if (parsed.protocol === 'http:' && !loopback) {
    return { ok: false, reason: 'http is only allowed for loopback hosts; use https' };
  }
  if (isBlockedSsrfHost(hostname, { allowLoopbackAndLan: true })) {
    return { ok: false, reason: 'host is a blocked metadata/link-local target' };
  }
  const pathPrefix = parsed.pathname.replace(/\/+$/, '');
  return { ok: true, base: `${parsed.origin}${pathPrefix}`, privateLan };
}

/** Summary path must stay a plain path on the configured origin. */
function validateSummaryPath(
  raw: string | undefined
): { ok: true; path: string } | { ok: false; reason: string } {
  if (raw === undefined) return { ok: true, path: DEFAULT_SUMMARY_PATH };
  const path = String(raw).trim();
  if (
    path.length === 0 ||
    path.length > 200 ||
    !path.startsWith('/') ||
    path.startsWith('//') ||
    !/^\/[A-Za-z0-9/_.\-~%]+$/.test(path) ||
    path.includes('..')
  ) {
    return {
      ok: false,
      reason: 'summaryPath must be a plain absolute path without query or fragment',
    };
  }
  return { ok: true, path };
}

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

async function fetchJson(
  fetchImpl: ConnectorFetch,
  url: string,
  opts: {
    headers: Record<string, string>;
    allowLoopbackAndLan: boolean;
    signal?: AbortSignal;
    timeoutMs: number;
  }
): Promise<{ ok: true; json: unknown } | { ok: false; status?: number; reason: string }> {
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
    return { ok: true, json };
  } catch (err) {
    return { ok: false, reason: errorMessage(err) };
  } finally {
    dispose();
  }
}

// ---------------------------------------------------------------------------
// Tolerant payload reading
// ---------------------------------------------------------------------------

type Rec = Record<string, unknown>;

function isRecord(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Candidate records to search for fields: the payload itself plus common
 * envelopes (`data`, `summary`, `result`). Bare arrays / scalars yield
 * none, so callers answer 'unavailable' for unrecognized shapes.
 */
function candidateRecords(payload: unknown): Rec[] {
  if (!isRecord(payload)) return [];
  const out: Rec[] = [payload];
  for (const key of ['data', 'summary', 'result']) {
    const nested = payload[key];
    if (isRecord(nested)) out.push(nested);
  }
  return out;
}

function field(records: Rec[], keys: string[]): unknown {
  for (const record of records) {
    for (const key of keys) {
      if (record[key] !== undefined && record[key] !== null) return record[key];
    }
  }
  return undefined;
}

/** Nested record under any of `keys` (e.g. `glucose: { timeInRangePct }`). */
function nestedRecords(records: Rec[], keys: string[]): Rec[] {
  const out: Rec[] = [];
  for (const record of records) {
    for (const key of keys) {
      if (isRecord(record[key])) out.push(record[key] as Rec);
    }
  }
  return out;
}

function toNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value.replace(/[$,%\s]/g, ''));
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function numField(records: Rec[], keys: string[]): number | undefined {
  return toNumber(field(records, keys));
}

/** Count from a numeric field, else from a list field's length. */
function countField(
  records: Rec[],
  countKeys: string[],
  listKeys: string[]
): number | undefined {
  const direct = numField(records, countKeys);
  if (direct !== undefined) return Math.max(0, Math.floor(direct));
  const list = listField(records, listKeys);
  return list ? list.length : undefined;
}

function strField(records: Rec[], keys: string[]): string | undefined {
  const value = field(records, keys);
  if (typeof value === 'string' && value.trim()) {
    return sanitizeForSummary(value, MAX_SUMMARY_ITEM_CHARS);
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function listField(records: Rec[], keys: string[]): unknown[] | undefined {
  const value = field(records, keys);
  return Array.isArray(value) ? value.slice(0, MAX_LIST_ITEMS_SCANNED) : undefined;
}

/** String list from strings or `{message|title|name|description}` records. */
function messageList(records: Rec[], keys: string[], cap = MAX_SUMMARY_LIST): string[] {
  const list = listField(records, keys) ?? [];
  const out: string[] = [];
  for (const item of list) {
    const text =
      typeof item === 'string'
        ? sanitizeForSummary(item, MAX_SUMMARY_ITEM_CHARS)
        : isRecord(item)
          ? strField([item], ['message', 'title', 'name', 'description', 'text'])
          : undefined;
    if (text) out.push(text);
    if (out.length >= cap) break;
  }
  return out;
}

function parseTimeMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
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

/** Trim trailing zeros: 72.0 -> "72", 1.25 -> "1.25". */
function fmtNum(value: number, maxDecimals = 2): string {
  const rounded = Number(value.toFixed(maxDecimals));
  return String(rounded);
}

function fmtMoney(amount: number, currency: string | undefined): string {
  const code =
    currency && /^[A-Za-z]{3}$/.test(currency) ? currency.toUpperCase() : undefined;
  const abs = Math.abs(amount).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const sign = amount < 0 ? '-' : '';
  return code && code !== 'USD' ? `${sign}${abs} ${code}` : `${sign}$${abs}`;
}

/** Money from a major-unit field, else a `*Cents` field divided by 100. */
function moneyField(
  records: Rec[],
  majorKeys: string[],
  centsKeys: string[]
): number | undefined {
  const major = numField(records, majorKeys);
  if (major !== undefined) return major;
  const cents = numField(records, centsKeys);
  return cents !== undefined ? cents / 100 : undefined;
}

interface ParsedSummary {
  headline: string;
  deltas: string[];
  blockers: string[];
  nextActions: string[];
}

function finish(parts: ParsedSummary): ParsedSummary {
  return {
    headline: sanitizeForSummary(parts.headline, MAX_HEADLINE_CHARS),
    deltas: parts.deltas.slice(0, MAX_SUMMARY_LIST),
    blockers: parts.blockers.slice(0, MAX_SUMMARY_LIST),
    nextActions: parts.nextActions.slice(0, MAX_SUMMARY_LIST),
  };
}

// ---------------------------------------------------------------------------
// Generic summary-connector engine
// ---------------------------------------------------------------------------

interface ConnectorSpec {
  id: string;
  domain: string;
  /** Display name used in unavailable headlines, e.g. 'Fitdjinn'. */
  label: string;
  parse: (payload: unknown, ctx: ConnectorContext) => ParsedSummary | null;
}

function createSummaryConnector(
  spec: ConnectorSpec,
  config: DomainSummaryConnectorConfig,
  fetchImpl: ConnectorFetch
): DomainConnector {
  return {
    id: spec.id,
    domain: spec.domain,
    async summary(ctx: ConnectorContext): Promise<ConnectorSummary> {
      const asOf = nowOf(ctx).toISOString();
      const unavailable = (headline: string, error?: string): ConnectorSummary => ({
        ...unavailableSummary(spec.id, spec.domain, headline, spec.id),
        asOf,
        ...(error ? { error } : {}),
      });

      if (config.enabled === false) {
        return unavailable(`${spec.label} connector is disabled.`);
      }
      if (typeof config.baseUrl !== 'string' || !config.baseUrl.trim()) {
        return unavailable(`${spec.label} connector is not configured (no base URL).`);
      }
      if (typeof config.apiKey !== 'string' || !config.apiKey.trim()) {
        // Fail closed: health/finance/farm/grants are never read
        // unauthenticated, even from a loopback backend.
        return unavailable(
          `${spec.label} connector is not configured (no API key); refusing an unauthenticated call.`
        );
      }

      const validated = validateBase(config.baseUrl);
      if (!validated.ok) {
        return unavailable(
          `${spec.label} base URL is not usable; check the connector configuration.`,
          validated.reason
        );
      }
      const summaryPath = validateSummaryPath(config.summaryPath);
      if (!summaryPath.ok) {
        return unavailable(
          `${spec.label} summary path is not usable; check the connector configuration.`,
          summaryPath.reason
        );
      }

      const secret = await resolveUpstreamSecret(config.apiKey);
      if (!secret) {
        return unavailable(
          `${spec.label} API key is configured but could not be resolved from its secret reference.`
        );
      }

      const result = await fetchJson(
        fetchImpl,
        `${validated.base}${summaryPath.path}`,
        {
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${secret}`,
          },
          // Loopback/LAN egress only for an explicitly configured local
          // base; a public https base stays on the strict SSRF guard.
          allowLoopbackAndLan: validated.privateLan,
          signal: ctx.signal,
          timeoutMs: clampTimeoutMs(config.timeoutMs, DEFAULT_TIMEOUT_MS),
        }
      );
      if (!result.ok) {
        const authHint =
          result.status === 401 || result.status === 403
            ? ` ${spec.label} rejected the credentials.`
            : '';
        return unavailable(
          `${spec.label} is unreachable, so ${spec.domain} status is unavailable.${authHint}`,
          result.reason
        );
      }

      let parsed: ParsedSummary | null = null;
      try {
        parsed = spec.parse(result.json, ctx);
      } catch {
        parsed = null;
      }
      if (!parsed) {
        return unavailable(
          `${spec.label} answered, but its summary was not in a recognized shape.`,
          'unrecognized summary payload'
        );
      }

      return {
        connectorId: spec.id,
        domain: spec.domain,
        status: 'ok',
        ...finish(parsed),
        asOf,
        source: spec.id,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Fitdjinn (domain: health) — estimates only, no medical claims
// ---------------------------------------------------------------------------

function parseFitdjinn(payload: unknown, _ctx: ConnectorContext): ParsedSummary | null {
  const records = candidateRecords(payload);
  if (records.length === 0) return null;

  const glucoseRecords = [...nestedRecords(records, ['glucose']), ...records];
  const tir = numField(glucoseRecords, [
    'glucoseTimeInRangePct',
    'timeInRangePct',
    'timeInRangePercent',
    'tirPct',
    'tir',
  ]);

  const weightRecords = [...nestedRecords(records, ['weight']), ...records];
  const weightTrendText = strField(weightRecords, ['weightTrend', 'trend']);
  const weightChange = numField(weightRecords, [
    'weightChangeLb',
    'weightChangeLbs',
    'weightChangeKg',
    'weightChange',
    'changeLb',
    'changeKg',
    'change',
  ]);
  const weightUnit =
    field(weightRecords, ['weightChangeKg', 'changeKg']) !== undefined ? 'kg' : 'lb';
  const weightPeriodDays = numField(weightRecords, [
    'weightTrendDays',
    'trendPeriodDays',
    'periodDays',
  ]);
  const currentWeight = numField(weightRecords, [
    'currentWeightLb',
    'currentWeightKg',
    'currentWeight',
    'weightLb',
    'weightKg',
  ]);

  const streakRecords = [...nestedRecords(records, ['streaks']), ...records];
  const streakDays = numField(streakRecords, [
    'streakDays',
    'loggingStreakDays',
    'currentStreakDays',
    'logging',
    'current',
  ]);

  // Generic metrics map: { metrics: { steps: 8200, sleepHours: 7.1 } }.
  const metricParts: string[] = [];
  const metrics = field(records, ['metrics']);
  if (isRecord(metrics)) {
    for (const [name, value] of Object.entries(metrics).slice(0, 20)) {
      const num = toNumber(value);
      const text =
        num !== undefined
          ? fmtNum(num)
          : typeof value === 'string' && value.trim()
            ? sanitizeForSummary(value, 60)
            : undefined;
      if (!text) continue;
      metricParts.push(
        `${sanitizeForSummary(name, 60)} ${text}`
      );
      if (metricParts.length >= 3) break;
    }
  }

  const alerts = messageList(records, ['alerts', 'warnings']);
  const blockers = messageList(records, ['blockers']);
  const deltas = messageList(records, ['deltas', 'changes', 'recentChanges'], 5);
  const nextActions = messageList(records, ['nextActions', 'actions'], 5);

  const headlineParts: string[] = [];
  if (tir !== undefined && tir >= 0 && tir <= 100) {
    headlineParts.push(`glucose time in range ${fmtNum(tir, 1)}%`);
  }
  if (weightTrendText && !weightTrendText.match(/^-?[\d.]+$/)) {
    headlineParts.push(`weight trend ${weightTrendText}`);
  } else if (weightChange !== undefined) {
    const direction = weightChange < 0 ? 'down' : weightChange > 0 ? 'up' : 'flat';
    const amount =
      weightChange === 0 ? '' : ` ${fmtNum(Math.abs(weightChange), 1)} ${weightUnit}`;
    const period = weightPeriodDays
      ? ` over ${Math.floor(weightPeriodDays)} days`
      : '';
    headlineParts.push(`weight trend ${direction}${amount}${period}`);
  } else if (currentWeight !== undefined) {
    headlineParts.push(`weight ${fmtNum(currentWeight, 1)} ${weightUnit}`);
  }
  if (streakDays !== undefined && streakDays >= 0) {
    headlineParts.push(`${plural(Math.floor(streakDays), 'day')} streak`);
  }
  if (headlineParts.length === 0 && metricParts.length > 0) {
    headlineParts.push(...metricParts);
  } else if (metricParts.length > 0 && headlineParts.length < 3) {
    headlineParts.push(metricParts[0] as string);
  }

  if (headlineParts.length === 0 && alerts.length === 0 && blockers.length === 0) {
    return null;
  }

  const allBlockers = [...blockers, ...alerts];
  if (allBlockers.length > 0 && nextActions.length === 0) {
    nextActions.push(`Review ${plural(allBlockers.length, 'Fitdjinn alert')}.`);
  }

  return {
    headline:
      headlineParts.length > 0
        ? `Fitdjinn health estimate: ${headlineParts.join(', ')}.`
        : `Fitdjinn health estimate: ${plural(allBlockers.length, 'alert')} to review.`,
    deltas,
    blockers: allBlockers,
    nextActions,
  };
}

export function createFitdjinnConnector(
  config: FitdjinnConnectorConfig = {},
  fetchImpl: ConnectorFetch = defaultConnectorFetch
): DomainConnector {
  return createSummaryConnector(
    { id: 'fitdjinn', domain: 'health', label: 'Fitdjinn', parse: parseFitdjinn },
    config,
    fetchImpl
  );
}

// ---------------------------------------------------------------------------
// BoltBooks (domain: finance)
// ---------------------------------------------------------------------------

const UNPAID_INVOICE_STATUSES = new Set([
  'unpaid',
  'open',
  'overdue',
  'pending',
  'sent',
  'due',
]);

function parseBoltBooks(payload: unknown, ctx: ConnectorContext): ParsedSummary | null {
  const records = candidateRecords(payload);
  if (records.length === 0) return null;
  const currency = strField(records, ['currency', 'currencyCode']);

  const invoices = listField(records, ['invoices', 'unpaidInvoices']);
  let unpaidFromList: number | undefined;
  let overdueFromList = 0;
  if (invoices) {
    const rows = invoices.filter(isRecord);
    // A bare `unpaidInvoices` list is already filtered; an `invoices`
    // list needs status filtering when statuses are present.
    const hasStatuses = rows.some(
      (row) => typeof row.status === 'string' && row.status.trim()
    );
    const unpaidRows = hasStatuses
      ? rows.filter((row) =>
          UNPAID_INVOICE_STATUSES.has(String(row.status).toLowerCase())
        )
      : rows;
    unpaidFromList = unpaidRows.length;
    overdueFromList = rows.filter(
      (row) => String(row.status ?? '').toLowerCase() === 'overdue'
    ).length;
  }
  const unpaidCount =
    countField(records, ['unpaidInvoiceCount', 'unpaidInvoicesCount', 'openInvoiceCount', 'unpaidInvoices'], []) ??
    unpaidFromList;
  const overdueCount =
    countField(records, ['overdueInvoiceCount', 'overdueCount'], []) ??
    (overdueFromList > 0 ? overdueFromList : undefined);
  const unpaidTotal = moneyField(
    records,
    ['unpaidTotal', 'unpaidInvoiceTotal', 'outstandingBalance', 'amountDue', 'totalDue'],
    ['unpaidTotalCents', 'outstandingBalanceCents', 'amountDueCents']
  );
  const balance = moneyField(
    records,
    ['balance', 'cashBalance', 'accountBalance', 'currentBalance', 'bankBalance'],
    ['balanceCents', 'cashBalanceCents']
  );

  const transactions = listField(records, [
    'recentTransactions',
    'transactions',
    'recentActivity',
  ]);
  const sinceMs = ctx.since ? parseTimeMs(ctx.since) : null;
  let transactionsSince = 0;
  let latestTransaction: string | undefined;
  if (transactions) {
    for (const row of transactions.filter(isRecord)) {
      const atMs = parseTimeMs(row.date ?? row.createdAt ?? row.created_at ?? row.postedAt);
      if (sinceMs !== null && atMs !== null && atMs > sinceMs) transactionsSince++;
      if (!latestTransaction) {
        const description = strField([row], ['description', 'memo', 'payee', 'name']);
        const amount = moneyField([row], ['amount', 'total'], ['amountCents']);
        if (description || amount !== undefined) {
          latestTransaction =
            `Latest transaction: ${description ?? 'unlabeled'}` +
            (amount !== undefined ? ` (${fmtMoney(amount, currency)})` : '') +
            '.';
        }
      }
    }
  }

  const blockers = messageList(records, ['blockers', 'alerts', 'warnings']);
  const deltas = messageList(records, ['deltas', 'changes', 'recentChanges'], 5);
  const nextActions = messageList(records, ['nextActions', 'actions'], 5);
  if (transactionsSince > 0) {
    deltas.unshift(
      `${plural(transactionsSince, 'transaction')} since the last report.`
    );
  }
  if (latestTransaction && deltas.length < 5) deltas.push(latestTransaction);

  const headlineParts: string[] = [];
  if (unpaidCount !== undefined) {
    headlineParts.push(
      `${plural(unpaidCount, 'unpaid invoice')}` +
        (unpaidTotal !== undefined ? ` totaling ${fmtMoney(unpaidTotal, currency)}` : '')
    );
  } else if (unpaidTotal !== undefined) {
    headlineParts.push(`${fmtMoney(unpaidTotal, currency)} in unpaid invoices`);
  }
  if (balance !== undefined) {
    headlineParts.push(`balance ${fmtMoney(balance, currency)}`);
  }
  if (transactions && headlineParts.length < 3) {
    headlineParts.push(plural(transactions.length, 'recent transaction'));
  }

  if (headlineParts.length === 0 && blockers.length === 0) return null;

  if (overdueCount !== undefined && overdueCount > 0) {
    blockers.unshift(`${plural(overdueCount, 'overdue invoice')} in BoltBooks.`);
    nextActions.unshift(`Review ${plural(overdueCount, 'overdue BoltBooks invoice')}.`);
  } else if (unpaidCount !== undefined && unpaidCount > 0 && nextActions.length === 0) {
    nextActions.push(`Review ${plural(unpaidCount, 'unpaid BoltBooks invoice')}.`);
  }

  return {
    headline:
      headlineParts.length > 0
        ? `BoltBooks finances: ${headlineParts.join(', ')}.`
        : `BoltBooks finances: ${plural(blockers.length, 'alert')} to review.`,
    deltas,
    blockers,
    nextActions,
  };
}

export function createBoltBooksConnector(
  config: BoltBooksConnectorConfig = {},
  fetchImpl: ConnectorFetch = defaultConnectorFetch
): DomainConnector {
  return createSummaryConnector(
    { id: 'boltbooks', domain: 'finance', label: 'BoltBooks', parse: parseBoltBooks },
    config,
    fetchImpl
  );
}

// ---------------------------------------------------------------------------
// BokBot (domain: farm)
// ---------------------------------------------------------------------------

function parseBokBot(payload: unknown, _ctx: ConnectorContext): ParsedSummary | null {
  const records = candidateRecords(payload);
  if (records.length === 0) return null;
  const gameRecords = [
    ...nestedRecords(records, ['game', 'gameState', 'state', 'tower']),
    ...records,
  ];

  const birdCount = countField(
    records,
    ['birdCount', 'chickenCount', 'henCount', 'flockSize', 'birds', 'chickens', 'hens'],
    ['birdList', 'flock', 'birds', 'chickens', 'hens']
  );
  const eggsToday = numField(records, ['eggsToday', 'eggsLaidToday', 'todayEggs']);
  const eggsTotal = numField(records, ['eggsTotal', 'totalEggs', 'eggsCollectedTotal']);
  const day = numField(gameRecords, ['day', 'gameDay', 'currentDay']);
  const season = strField(gameRecords, ['season']);
  const gold = numField(gameRecords, ['gold', 'coins']);
  const lives = numField(gameRecords, ['lives']);
  const wave = numField(gameRecords, ['wave', 'currentWave']);
  const towerCount = countField(
    gameRecords,
    ['towerCount', 'towersBuilt'],
    ['towers']
  );

  const alerts = messageList(records, ['alerts', 'warnings']);
  const blockers = messageList(records, ['blockers']);
  const deltas = messageList(records, ['deltas', 'changes', 'recentChanges'], 5);
  const nextActions = messageList(records, ['nextActions', 'actions'], 5);
  if (eggsToday !== undefined && eggsToday > 0) {
    deltas.unshift(`${plural(Math.floor(eggsToday), 'egg')} laid today.`);
  }

  const headlineParts: string[] = [];
  if (birdCount !== undefined) {
    headlineParts.push(plural(birdCount, 'bird'));
  }
  if (eggsToday !== undefined) {
    headlineParts.push(`${plural(Math.floor(eggsToday), 'egg')} today`);
  }
  if (eggsTotal !== undefined) {
    headlineParts.push(`${Math.floor(eggsTotal)} eggs total`);
  }
  const gameParts: string[] = [];
  if (day !== undefined) gameParts.push(`day ${Math.floor(day)}`);
  if (season) gameParts.push(season.toLowerCase());
  if (wave !== undefined) gameParts.push(`wave ${Math.floor(wave)}`);
  if (towerCount !== undefined) gameParts.push(plural(towerCount, 'tower'));
  if (gold !== undefined) gameParts.push(`${fmtNum(gold, 0)} gold`);
  if (lives !== undefined) gameParts.push(plural(Math.floor(lives), 'life', 'lives'));
  if (gameParts.length > 0) headlineParts.push(gameParts.join(', '));

  if (headlineParts.length === 0 && alerts.length === 0 && blockers.length === 0) {
    return null;
  }

  const allBlockers = [...blockers, ...alerts];
  if (allBlockers.length > 0 && nextActions.length === 0) {
    nextActions.push(`Review ${plural(allBlockers.length, 'BokBot alert')}.`);
  }

  return {
    headline:
      headlineParts.length > 0
        ? `BokBot flock: ${headlineParts.join(', ')}.`
        : `BokBot flock: ${plural(allBlockers.length, 'alert')} to review.`,
    deltas,
    blockers: allBlockers,
    nextActions,
  };
}

export function createBokBotConnector(
  config: BokBotConnectorConfig = {},
  fetchImpl: ConnectorFetch = defaultConnectorFetch
): DomainConnector {
  return createSummaryConnector(
    { id: 'bokbot', domain: 'farm', label: 'BokBot', parse: parseBokBot },
    config,
    fetchImpl
  );
}

// ---------------------------------------------------------------------------
// IroncladGrants (domain: grants)
// ---------------------------------------------------------------------------

const ACTIVE_GRANT_STATUSES = new Set([
  'active',
  'awarded',
  'in_progress',
  'in-progress',
  'ongoing',
  'open',
]);
const PENDING_GRANT_STATUSES = new Set([
  'submitted',
  'pending',
  'under_review',
  'under-review',
  'in_review',
]);

function parseIroncladGrants(
  payload: unknown,
  ctx: ConnectorContext
): ParsedSummary | null {
  const records = candidateRecords(payload);
  if (records.length === 0) return null;
  const nowMs = nowOf(ctx).getTime();
  const sinceMs = ctx.since ? parseTimeMs(ctx.since) : null;

  const grants = listField(records, ['grants', 'activeGrants']);
  let activeFromList: number | undefined;
  let pendingFromList: number | undefined;
  let updatedSince = 0;
  const deadlineRows: Array<{ title: string; dueMs: number }> = [];

  const collectDeadline = (row: Rec) => {
    const dueMs = parseTimeMs(
      row.deadline ?? row.dueDate ?? row.due_date ?? row.deadlineAt ?? row.closesAt
    );
    if (dueMs === null) return;
    const status = String(row.status ?? '').toLowerCase();
    if (['submitted', 'closed', 'done', 'completed', 'rejected', 'awarded'].includes(status)) {
      return;
    }
    deadlineRows.push({
      title:
        strField([row], ['title', 'name', 'grantName', 'program']) ?? 'untitled grant',
      dueMs,
    });
  };

  if (grants) {
    const rows = grants.filter(isRecord);
    const hasStatuses = rows.some(
      (row) => typeof row.status === 'string' && row.status.trim()
    );
    activeFromList = hasStatuses
      ? rows.filter((row) =>
          ACTIVE_GRANT_STATUSES.has(String(row.status).toLowerCase())
        ).length
      : rows.length;
    pendingFromList = hasStatuses
      ? rows.filter((row) =>
          PENDING_GRANT_STATUSES.has(String(row.status).toLowerCase())
        ).length
      : undefined;
    for (const row of rows) {
      collectDeadline(row);
      if (sinceMs !== null) {
        const updatedMs = parseTimeMs(row.updatedAt ?? row.updated_at);
        if (updatedMs !== null && updatedMs > sinceMs) updatedSince++;
      }
    }
  }
  for (const row of (listField(records, ['deadlines', 'upcomingDeadlines']) ?? []).filter(
    isRecord
  )) {
    collectDeadline(row);
  }

  const activeCount =
    countField(records, ['activeGrantCount', 'activeGrantsCount', 'activeGrants'], []) ?? activeFromList;
  const submittedCount = countField(
    records,
    ['submittedCount', 'submittedGrantCount'],
    []
  );
  const pendingCount =
    countField(records, ['pendingCount', 'pendingGrantCount', 'underReviewCount'], []) ??
    pendingFromList;

  // Dedupe deadlines by title+date, soonest first.
  const seenDeadlines = new Set<string>();
  const deadlines = deadlineRows
    .filter((row) => {
      const key = `${row.title}|${row.dueMs}`;
      if (seenDeadlines.has(key)) return false;
      seenDeadlines.add(key);
      return true;
    })
    .sort((a, b) => a.dueMs - b.dueMs);

  const blockers = messageList(records, ['blockers', 'alerts', 'warnings']);
  const deltas = messageList(records, ['deltas', 'changes', 'recentChanges'], 5);
  const nextActions = messageList(records, ['nextActions', 'actions'], 5);
  if (updatedSince > 0) {
    deltas.unshift(
      `${plural(updatedSince, 'grant')} updated since the last report.`
    );
  }

  const DAY_MS = 24 * 60 * 60 * 1000;
  let dueSoon = 0;
  for (const deadline of deadlines) {
    const days = Math.ceil((deadline.dueMs - nowMs) / DAY_MS);
    if (days > 30) break;
    dueSoon++;
    if (blockers.length < MAX_SUMMARY_LIST) {
      blockers.push(
        days < 0
          ? `Grant deadline passed ${plural(-days, 'day')} ago: ${deadline.title}.`
          : days === 0
            ? `Grant deadline is today: ${deadline.title}.`
            : `Grant deadline in ${plural(days, 'day')}: ${deadline.title}.`
      );
    }
    if (nextActions.length < 3) {
      nextActions.push(`Prepare grant submission: ${deadline.title}.`);
    }
  }

  const headlineParts: string[] = [];
  if (activeCount !== undefined) {
    headlineParts.push(plural(activeCount, 'active grant'));
  }
  if (submittedCount !== undefined) {
    headlineParts.push(`${submittedCount} submitted`);
  }
  if (pendingCount !== undefined) {
    headlineParts.push(`${pendingCount} pending`);
  }
  if (dueSoon > 0) {
    headlineParts.push(
      `${plural(dueSoon, 'deadline')} within 30 days`
    );
  } else if (deadlines.length > 0) {
    const nextDays = Math.ceil(((deadlines[0] as { dueMs: number }).dueMs - nowMs) / DAY_MS);
    headlineParts.push(`next deadline in ${plural(nextDays, 'day')}`);
  }

  if (headlineParts.length === 0 && blockers.length === 0) return null;

  return {
    headline:
      headlineParts.length > 0
        ? `IroncladGrants: ${headlineParts.join(', ')}.`
        : `IroncladGrants: ${plural(blockers.length, 'alert')} to review.`,
    deltas,
    blockers,
    nextActions,
  };
}

export function createIroncladGrantsConnector(
  config: IroncladGrantsConnectorConfig = {},
  fetchImpl: ConnectorFetch = defaultConnectorFetch
): DomainConnector {
  return createSummaryConnector(
    {
      id: 'ironcladgrants',
      domain: 'grants',
      label: 'IroncladGrants',
      parse: parseIroncladGrants,
    },
    config,
    fetchImpl
  );
}

// ---------------------------------------------------------------------------
// Config -> connectors (integrator merges into buildConnectorsFromConfig)
// ---------------------------------------------------------------------------

/**
 * Builds the Phase 3 connector set. A connector is included only when its
 * block is present, `enabled !== false`, and both `baseUrl` and `apiKey`
 * are non-empty — unconfigured domains stay out of the spoken report
 * entirely (a factory-built connector still answers 'unavailable').
 */
export function buildDomainConnectorsFromConfig(
  config: DomainConnectorsConfig = {},
  fetchImpl: ConnectorFetch = defaultConnectorFetch
): DomainConnector[] {
  const entries: Array<
    [DomainSummaryConnectorConfig | undefined, (c: DomainSummaryConnectorConfig, f: ConnectorFetch) => DomainConnector]
  > = [
    [config.fitdjinn, createFitdjinnConnector],
    [config.boltbooks, createBoltBooksConnector],
    [config.bokbot, createBokBotConnector],
    [config.ironcladgrants, createIroncladGrantsConnector],
  ];
  const connectors: DomainConnector[] = [];
  for (const [block, factory] of entries) {
    if (!block || block.enabled === false) continue;
    if (typeof block.baseUrl !== 'string' || !block.baseUrl.trim()) continue;
    if (typeof block.apiKey !== 'string' || !block.apiKey.trim()) continue;
    connectors.push(factory(block, fetchImpl));
  }
  return connectors;
}

// ---------------------------------------------------------------------------
// Domain-scope gating
// ---------------------------------------------------------------------------

/**
 * Filters connectors to the domains a key was granted via `domain:<name>`
 * scopes, so ungranted sections are omitted from the report ENTIRELY
 * (no headline, no "unavailable" mention, no fetch). Strict/fail-closed:
 *   - `*` or `domain:*` grants every domain.
 *   - Otherwise only explicitly granted domains pass. A key with only
 *     `persona:coder` (or no scopes at all) gets NO domain sections —
 *     health/finance cannot leak to coder/designer keys.
 * Callers acting for an admin/session (not a scoped key) must pass
 * `['*']` explicitly. Existing secretary keys need `domain:companies` /
 * `domain:code` added to keep their Phase 1 sections.
 */
export function filterConnectorsByDomainScope(
  connectors: DomainConnector[],
  scopes?: string[]
): DomainConnector[] {
  const granted = grantedDomainScopes(scopes);
  if (granted.includes('*')) return [...(connectors ?? [])];
  const allowed = new Set(granted);
  return (connectors ?? []).filter((connector) =>
    allowed.has(String(connector.domain ?? '').trim().toLowerCase())
  );
}

/**
 * Defense-in-depth twin of `filterConnectorsByDomainScope` for already
 * composed sections (e.g. if a caller composed before filtering).
 */
export function filterSummariesByDomainScope(
  sections: ConnectorSummary[],
  scopes?: string[]
): ConnectorSummary[] {
  const granted = grantedDomainScopes(scopes);
  if (granted.includes('*')) return [...(sections ?? [])];
  const allowed = new Set(granted);
  return (sections ?? []).filter((section) =>
    allowed.has(String(section.domain ?? '').trim().toLowerCase())
  );
}

// ---------------------------------------------------------------------------
// Budget alert helper (Phase 4 item)
// ---------------------------------------------------------------------------

/**
 * Whether a summary-like object reports spend at/over `thresholdPct`
 * (default 80%) of its budget, i.e. the user should be alerted.
 * Reads numeric `spendUsd|spentUsd|currentSpendUsd|spend` and
 * `budgetUsd|monthlyBudgetUsd|limitUsd|budget` fields. The Phase 1
 * Paperclip `ConnectorSummary` carries no spend/budget fields, so this
 * returns false for it today; it becomes live once a connector (or an
 * extended summary type) populates those fields. Missing/invalid
 * numbers or a non-positive budget => false (never alert on no data).
 */
export function budgetAlertNeedsUser(
  summary: unknown,
  thresholdPct: number = 80
): boolean {
  if (!isRecord(summary)) return false;
  const threshold =
    typeof thresholdPct === 'number' && Number.isFinite(thresholdPct) && thresholdPct > 0
      ? thresholdPct
      : 80;
  const spend = numField([summary], ['spendUsd', 'spentUsd', 'currentSpendUsd', 'spend']);
  const budget = numField([summary], [
    'budgetUsd',
    'monthlyBudgetUsd',
    'limitUsd',
    'budget',
  ]);
  if (spend === undefined || budget === undefined || budget <= 0) return false;
  return (spend / budget) * 100 >= threshold;
}
