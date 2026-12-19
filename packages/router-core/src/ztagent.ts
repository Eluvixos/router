import crypto from 'node:crypto';
import { getDb } from './db.js';
import { recordAuditEvent } from './audit.js';
import { suspendNamedApiKey, clearNamedApiKeySuspension } from './auth.js';
import { validateUpstreamHttpEndpoint } from './ssrf-guard.js';
import { fetchWithPinnedDnsAndRedirects } from './pinned-fetch.js';
import { isSecretReference, resolveUpstreamSecret } from './secrets.js';
import {
  DEFAULT_ZTAGENT_CONFIG,
  normalizeZtAgentConfig,
  scanDestructiveActionSignatures,
  scanToolOutputSecrets,
  type ZtAgentConfig,
  type ZtAgentContainedIdentity,
  type ZtAgentDestructiveMatch,
  type ZtAgentEvaluationResult,
  type ZtAgentOpaConfig,
  type ZtAgentSidecarConfig,
  type ZtAgentSummary,
} from './ztagent-types.js';

export * from './ztagent-types.js';

const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;
/** Anomaly rows older than this are pruned on insert (audit M11). */
const ANOMALY_RETENTION_MS = 7 * TWENTY_FOUR_HOURS_MS;
/** Per-subject anomaly row cap, newest kept (audit M11). */
const ANOMALY_MAX_ROWS_PER_SUBJECT = 1000;
/** Cap for OPA/sidecar response bodies (audit M7). */
const MAX_POLICY_RESPONSE_BYTES = 64 * 1024;

/**
 * Reads a response body with a hard byte cap; returns null when the body
 * exceeds the cap (callers treat that as a policy error, never parse a
 * truncated decision).
 */
async function readCappedText(res: Response, maxBytes: number): Promise<string | null> {
  const reader = (res.body as any)?.getReader?.();
  if (!reader) {
    const text = await res.text();
    return text.length > maxBytes ? null : text;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value?.byteLength || 0;
    if (total > maxBytes) {
      try {
        await reader.cancel();
      } catch {}
      return null;
    }
    if (value) chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Outbound fetch for operator-configured ZTAgent endpoints (OPA, sidecar,
 * containment webhook). Socket-pinned DNS closes the validate-then-fetch
 * rebinding TOCTOU (audit M7); redirects are refused outright so a
 * credential can never ride a redirect to another origin. Loopback/LAN
 * stays permitted — these are operator-configured local services — while
 * the SSRF guard still blocks cloud metadata / link-local targets.
 */
async function pinnedPolicyFetch(url: string, init: RequestInit): Promise<Response> {
  return fetchWithPinnedDnsAndRedirects(
    url,
    { ...init, redirect: 'manual', allowLoopbackAndLan: true },
    0
  );
}

/**
 * Resolves a configured credential that may be a SecretRef (audit M7).
 * An unresolved reference returns undefined — the literal `env:`/`bao:`/…
 * string is never sent as a credential.
 */
async function resolvePolicySecret(raw?: string): Promise<string | undefined> {
  if (!raw || !raw.trim()) return undefined;
  const resolved = await resolveUpstreamSecret(raw.trim());
  if (resolved) return resolved;
  return isSecretReference(raw) ? undefined : raw.trim();
}

/** True when sending a credential to this URL would expose it in cleartext off-box. */
function credentialWouldLeakInCleartext(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'https:') return false;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return !(
      host === 'localhost' ||
      host === '::1' ||
      host.startsWith('127.')
    );
  } catch {
    return true;
  }
}

function toolCallText(tc: any): string {
  const name = tc?.function?.name || tc?.name || '';
  const rawArgs = tc?.function?.arguments ?? tc?.arguments ?? tc?.input ?? '';
  const args = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs ?? '');
  return `${name} ${args}`;
}

/**
 * Extracts scannable text from a chat request (audit M8):
 * - message string/array content (text/input_text/output_text parts),
 * - assistant `tool_calls` and legacy `function_call` arguments,
 * - `tool`/`function` role message content, returned separately so the
 *   caller can run the tool-output secret scan over it (scanToolOutputs).
 * Tool *definitions* are deliberately NOT scanned: a tool description
 * that merely mentions a destructive command must not contain the
 * caller (false-trigger), and definitions are operator-supplied.
 */
function extractTextFromMessagesAndTools(
  messages?: any[],
  _tools?: any[]
): { promptText: string; toolOutputText: string } {
  const parts: string[] = [];
  const toolOutputParts: string[] = [];
  if (Array.isArray(messages)) {
    for (const msg of messages) {
      if (!msg || typeof msg !== 'object') continue;
      const isToolOutput = msg.role === 'tool' || msg.role === 'function';
      const sink = isToolOutput ? toolOutputParts : parts;
      if (typeof msg.content === 'string') {
        sink.push(msg.content);
      } else if (Array.isArray(msg.content)) {
        for (const p of msg.content) {
          if (!p || typeof p !== 'object') continue;
          if (typeof p.text === 'string') sink.push(p.text);
          else if (typeof p.content === 'string') sink.push(p.content);
          // Anthropic-style tool_result blocks nested in user content.
          if (p.type === 'tool_result') {
            if (typeof p.content === 'string') toolOutputParts.push(p.content);
            else if (Array.isArray(p.content)) {
              for (const inner of p.content) {
                if (inner && typeof inner.text === 'string') toolOutputParts.push(inner.text);
              }
            }
          }
          if (p.type === 'tool_use') toolOutputParts.push(toolCallText(p));
        }
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) parts.push(toolCallText(tc));
      }
      if (msg.function_call && typeof msg.function_call === 'object') {
        parts.push(toolCallText({ function: msg.function_call }));
      }
    }
  }
  return { promptText: parts.join('\n'), toolOutputText: toolOutputParts.join('\n') };
}

/**
 * Checks whether a caller identity (`subject`) is currently contained in SQLite.
 * Automatically evicts expired containment entries.
 */
export function isIdentityContained(subject: string): ZtAgentContainedIdentity | null {
  const clean = subject.trim();
  if (!clean) return null;
  const db = getDb();
  const row = db
    .prepare(
      `SELECT subject, reason, event_id, trigger_type, contained_at, expires_at, metadata_json
       FROM ztagent_contained_identities WHERE subject = ?`
    )
    .get(clean) as
    | {
        subject: string;
        reason: string;
        event_id: string;
        trigger_type: ZtAgentContainedIdentity['triggerType'];
        contained_at: string;
        expires_at: string | null;
        metadata_json: string;
      }
    | undefined;
  if (!row) return null;

  if (row.expires_at) {
    const expMs = Date.parse(row.expires_at);
    if (Number.isFinite(expMs) && Date.now() >= expMs) {
      db.prepare('DELETE FROM ztagent_contained_identities WHERE subject = ?').run(clean);
      return null;
    }
  }

  let metadata: Record<string, unknown> = {};
  try {
    metadata = JSON.parse(row.metadata_json || '{}');
  } catch {
    metadata = {};
  }

  return {
    subject: row.subject,
    reason: row.reason,
    eventId: row.event_id,
    triggerType: row.trigger_type,
    containedAt: row.contained_at,
    expiresAt: row.expires_at,
    metadata,
  };
}

/**
 * Lists all currently contained subjects (newest first), filtering expired entries.
 */
export function listContainedIdentities(): ZtAgentContainedIdentity[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT subject, reason, event_id, trigger_type, contained_at, expires_at, metadata_json
       FROM ztagent_contained_identities ORDER BY contained_at DESC`
    )
    .all() as Array<{
    subject: string;
    reason: string;
    event_id: string;
    trigger_type: ZtAgentContainedIdentity['triggerType'];
    contained_at: string;
    expires_at: string | null;
    metadata_json: string;
  }>;

  const now = Date.now();
  const active: ZtAgentContainedIdentity[] = [];
  for (const row of rows) {
    if (row.expires_at) {
      const expMs = Date.parse(row.expires_at);
      if (Number.isFinite(expMs) && now >= expMs) {
        db.prepare('DELETE FROM ztagent_contained_identities WHERE subject = ?').run(row.subject);
        continue;
      }
    }
    let metadata: Record<string, unknown> = {};
    try {
      metadata = JSON.parse(row.metadata_json || '{}');
    } catch {
      metadata = {};
    }
    active.push({
      subject: row.subject,
      reason: row.reason,
      eventId: row.event_id,
      triggerType: row.trigger_type,
      containedAt: row.contained_at,
      expiresAt: row.expires_at,
      metadata,
    });
  }
  return active;
}

/**
 * Removes a subject from the local containment blocklist and records an audit event.
 */
export function unblockContainedIdentity(subject: string, actorId = 'admin'): boolean {
  const clean = subject.trim();
  if (!clean) return false;
  const db = getDb();
  const result = db.prepare('DELETE FROM ztagent_contained_identities WHERE subject = ?').run(clean);
  const removed = Number(result?.changes || 0) > 0;
  // H10: uncontain clears any key suspension for this subject.
  try { clearNamedApiKeySuspension(clean); } catch {}
  if (removed) {
    recordAuditEvent({
      actorId,
      actorRole: 'admin',
      action: 'ztagent.identity.unblocked',
      resourceType: 'identity',
      resourceId: clean,
      details: { subject: clean },
    });
  }
  return removed;
}

/**
 * Records an anomaly/block event for 24h threshold tracking and returns the recent count.
 */
export function recordZtAgentAnomaly(
  subject: string,
  category: string,
  details: Record<string, unknown> = {}
): number {
  const clean = subject.trim() || 'default';
  const db = getDb();
  const now = Date.now();
  db.prepare(
    `INSERT INTO ztagent_anomaly_events (subject, category, timestamp_ms, details_json)
     VALUES (?, ?, ?, ?)`
  ).run(clean, category, now, JSON.stringify(details));
  // Bounded storage (audit M11): prune rows past retention and cap the
  // per-subject row count so a blocked-request flood cannot grow the
  // table without limit. Pruning runs on the insert path only.
  try {
    db.prepare(`DELETE FROM ztagent_anomaly_events WHERE timestamp_ms < ?`).run(
      now - ANOMALY_RETENTION_MS
    );
    db.prepare(
      `DELETE FROM ztagent_anomaly_events
       WHERE subject = ? AND id NOT IN (
         SELECT id FROM ztagent_anomaly_events
         WHERE subject = ? ORDER BY timestamp_ms DESC, id DESC LIMIT ?
       )`
    ).run(clean, clean, ANOMALY_MAX_ROWS_PER_SUBJECT);
  } catch {}
  return countRecentAnomalies(clean, TWENTY_FOUR_HOURS_MS);
}

export function countRecentAnomalies(
  subject: string,
  windowMs = TWENTY_FOUR_HOURS_MS
): number {
  const clean = subject.trim() || 'default';
  const db = getDb();
  const cutoff = Date.now() - windowMs;
  const row = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM ztagent_anomaly_events WHERE subject = ? AND timestamp_ms >= ?`
    )
    .get(clean, cutoff) as { cnt?: number } | undefined;
  return Number(row?.cnt || 0);
}

export function getZtAgentSummary(): ZtAgentSummary {
  const db = getDb();
  const cutoff = Date.now() - TWENTY_FOUR_HOURS_MS;
  const row = db
    .prepare(`SELECT COUNT(*) AS cnt FROM ztagent_anomaly_events WHERE timestamp_ms >= ?`)
    .get(cutoff) as { cnt?: number } | undefined;
  const containedIdentities = listContainedIdentities();
  return {
    containedCount: containedIdentities.length,
    anomaliesLast24h: Number(row?.cnt || 0),
    containedIdentities,
  };
}

/**
 * Dispatches an optional SOAR / IdP revocation webhook after local containment is persisted.
 * SSRF-validated; webhook failure never weakens local containment.
 */
export async function dispatchContainmentWebhook(
  config: ZtAgentConfig,
  record: ZtAgentContainedIdentity,
  hops = 0
): Promise<{ sent: boolean; status?: number; error?: string }> {
  const webhookUrl = config.containment?.webhookUrl?.trim();
  if (!webhookUrl) return { sent: false };

  const ssrf = await validateUpstreamHttpEndpoint(webhookUrl, { allowLoopbackAndLan: true });
  if (!ssrf.ok) {
    return { sent: false, error: `SSRF blocked containment webhook: ${ssrf.reason}` };
  }

  const timestamp = new Date().toISOString();
  const payload = JSON.stringify({
    event: 'ztagent.identity.contained',
    eventId: record.eventId,
    subject: record.subject,
    reason: record.reason,
    triggerType: record.triggerType,
    containedAt: record.containedAt,
    expiresAt: record.expiresAt ?? null,
    timestamp,
    metadata: record.metadata || {},
  });

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-eluvix-hops': String(hops + 1),
    'x-eluvix-timestamp': timestamp,
  };
  if (config.containment.webhookSecret) {
    const secret = await resolvePolicySecret(config.containment.webhookSecret);
    if (!secret) {
      // Never send an unsigned webhook when a secret is configured but
      // its SecretRef cannot be resolved (audit M7).
      return { sent: false, error: 'Containment webhook secret could not be resolved' };
    }
    const sig = crypto.createHmac('sha256', secret).update(payload, 'utf8').digest('hex');
    headers['x-eluvix-signature'] = `sha256=${sig}`;
  }

  try {
    const res = await pinnedPolicyFetch(webhookUrl, {
      method: 'POST',
      headers,
      body: payload,
      signal: AbortSignal.timeout(3000),
    });
    try {
      await res.body?.cancel();
    } catch {}
    return { sent: res.ok, status: res.status };
  } catch (err: any) {
    return { sent: false, error: err?.message || 'webhook dispatch failed' };
  }
}

/**
 * Fail-closed local identity containment: persists the subject block in SQLite and writes a
 * tamper-evident audit entry synchronously, then dispatches any configured revocation webhook.
 */
export async function containIdentity(params: {
  subject: string;
  reason: string;
  triggerType: ZtAgentContainedIdentity['triggerType'];
  actorId?: string;
  expiresAt?: string | null;
  metadata?: Record<string, unknown>;
  config?: ZtAgentConfig;
  hops?: number;
}): Promise<ZtAgentContainedIdentity> {
  const clean = params.subject.trim() || 'default';
  const eventId = `zt_${crypto.randomBytes(8).toString('hex')}`;
  const containedAt = new Date().toISOString();
  const metadata = params.metadata || {};

  // Bounded containment TTL (audit H9): automatic containment always
  // expires (config ttlHours, default 24h, max 168h) so a false positive
  // cannot permanently lock out a subject — including the shared
  // 'default' bucket. Manual containment defaults to 7 days; an
  // explicit expiresAt is honoured up to a 30-day cap.
  const cfg = params.config ? normalizeZtAgentConfig(params.config) : undefined;
  const autoTtlMs = (cfg?.containment.ttlHours ?? 24) * 60 * 60 * 1000;
  let expiresAt: string;
  if (params.triggerType === 'manual' && params.expiresAt) {
    const requestedMs = Date.parse(params.expiresAt);
    const capMs = Date.now() + 30 * TWENTY_FOUR_HOURS_MS;
    expiresAt = new Date(
      Number.isFinite(requestedMs) ? Math.min(requestedMs, capMs) : capMs
    ).toISOString();
  } else if (params.triggerType === 'manual') {
    expiresAt = new Date(Date.now() + 7 * TWENTY_FOUR_HOURS_MS).toISOString();
  } else {
    expiresAt = new Date(Date.now() + autoTtlMs).toISOString();
  }

  const db = getDb();
  db.prepare(
    `INSERT INTO ztagent_contained_identities (
      subject, reason, event_id, trigger_type, contained_at, expires_at, metadata_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(subject) DO UPDATE SET
      reason = excluded.reason,
      event_id = excluded.event_id,
      trigger_type = excluded.trigger_type,
      contained_at = excluded.contained_at,
      expires_at = excluded.expires_at,
      metadata_json = excluded.metadata_json`
  ).run(
    clean,
    params.reason,
    eventId,
    params.triggerType,
    containedAt,
    expiresAt,
    JSON.stringify(metadata)
  );

  // H10: when the contained subject is a named API key id, suspend
  // that key until the containment expiry so every route (not just
  // gated modalities) refuses it with reason 'suspended'.
  try { suspendNamedApiKey(clean, expiresAt); } catch {}

  recordAuditEvent({
    actorId: params.actorId || clean,
    actorRole: 'agent',
    action: 'ztagent.identity.contained',
    resourceType: 'identity',
    resourceId: clean,
    details: {
      eventId,
      triggerType: params.triggerType,
      reason: params.reason,
      metadata,
    },
  });

  const record: ZtAgentContainedIdentity = {
    subject: clean,
    reason: params.reason,
    eventId,
    triggerType: params.triggerType,
    containedAt,
    expiresAt,
    metadata,
  };

  // Webhook + sidecar sync are fire-and-forget (audit M11): local
  // containment above is already persisted, so a slow SOAR endpoint must
  // not add its latency (previously up to 3s) to the denied request.
  if (params.config?.containment?.webhookUrl) {
    void dispatchContainmentWebhook(params.config, record, params.hops ?? 0).catch(() => {});
  }
  if (cfg?.sidecar?.enabled && cfg.sidecar.syncContainment !== false) {
    void syncSidecarContainment(cfg.sidecar, record, params.hops ?? 0).catch(() => {});
  }

  return record;
}

/**
 * Evaluates an external OPA Data API decision URL (`POST <url>` with `{ input }`).
 */
export async function evaluateOpaPolicy(
  opa: ZtAgentOpaConfig | undefined,
  input: Record<string, unknown>,
  hops = 0
): Promise<{ allowed: boolean; evaluated: boolean; reason?: string }> {
  if (!opa?.enabled || !opa.url) {
    return { allowed: true, evaluated: false };
  }
  // Fail-closed by default when OPA is enabled (audit H9); only an
  // explicit `failClosed: false` opts into fail-open on transport errors.
  const failClosed = opa.failClosed !== false;
  const onError = (reason: string, evaluated: boolean) => ({
    allowed: !failClosed,
    evaluated,
    reason,
  });

  const ssrf = await validateUpstreamHttpEndpoint(opa.url, { allowLoopbackAndLan: true });
  if (!ssrf.ok) {
    return onError(`SSRF blocked OPA URL: ${ssrf.reason}`, false);
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-eluvix-hops': String(hops + 1),
  };
  if (opa.apiKey) {
    if (credentialWouldLeakInCleartext(opa.url)) {
      return onError('Refusing to send OPA credential over cleartext HTTP to a non-loopback host', false);
    }
    const secret = await resolvePolicySecret(opa.apiKey);
    if (!secret) {
      return onError('OPA credential could not be resolved', false);
    }
    headers.Authorization = `Bearer ${secret}`;
  }

  try {
    const timeoutMs = Math.max(100, Math.min(30000, Number(opa.timeoutMs || 1500)));
    const res = await pinnedPolicyFetch(opa.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ input }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      try {
        await res.body?.cancel();
      } catch {}
      return onError(`OPA returned HTTP ${res.status}`, true);
    }

    const text = await readCappedText(res, MAX_POLICY_RESPONSE_BYTES);
    if (text === null) {
      return onError('OPA response exceeded size cap', true);
    }
    let body: { result?: boolean | { allow?: boolean; reason?: string } };
    try {
      body = JSON.parse(text);
    } catch {
      // Malformed decision payload: deny (audit H9).
      return { allowed: false, evaluated: true, reason: 'OPA returned malformed decision payload' };
    }
    if (typeof body?.result === 'boolean') {
      return {
        allowed: body.result,
        evaluated: true,
        reason: body.result ? undefined : 'Denied by OPA Rego policy',
      };
    }
    if (body?.result && typeof body.result === 'object' && typeof body.result.allow === 'boolean') {
      return {
        allowed: body.result.allow,
        evaluated: true,
        reason: body.result.allow
          ? undefined
          : body.result.reason || 'Denied by OPA Rego policy',
      };
    }

    // Undefined / unrecognized decision is always a deny (audit H9):
    // a Rego rule that is undefined for this input must not allow.
    return {
      allowed: false,
      evaluated: true,
      reason: 'OPA returned undefined or unrecognized decision',
    };
  } catch (err: any) {
    return onError(`OPA unreachable: ${err?.message || 'request failed'}`, false);
  }
}

/**
 * Probes an optional ZTAgent Core FastAPI sidecar (`/health` + `/admin/api/summary`).
 */
async function sidecarHeaders(
  sidecar: ZtAgentSidecarConfig,
  base: string,
  hops: number
): Promise<Record<string, string> | { error: string }> {
  const headers: Record<string, string> = {
    'x-eluvix-hops': String(hops + 1),
  };
  if (sidecar.apiKey) {
    if (credentialWouldLeakInCleartext(base)) {
      return {
        error: 'Refusing to send sidecar credential over cleartext HTTP to a non-loopback host',
      };
    }
    const secret = await resolvePolicySecret(sidecar.apiKey);
    if (!secret) return { error: 'Sidecar credential could not be resolved' };
    headers.Authorization = `Bearer ${secret}`;
  }
  return headers;
}

export async function probeZtAgentSidecar(
  sidecar: ZtAgentSidecarConfig | undefined,
  hops = 0
): Promise<{
  reachable: boolean;
  endpoint?: string;
  healthStatus?: string;
  summary?: Record<string, unknown>;
  error?: string;
}> {
  if (!sidecar?.endpoint) {
    return { reachable: false, error: 'Missing ZTAgent sidecar endpoint' };
  }
  const base = sidecar.endpoint.trim().replace(/\/+$/, '');
  const ssrf = await validateUpstreamHttpEndpoint(base, { allowLoopbackAndLan: true });
  if (!ssrf.ok) {
    return { reachable: false, endpoint: base, error: `SSRF blocked: ${ssrf.reason}` };
  }

  const headersOrError = await sidecarHeaders(sidecar, base, hops);
  if ('error' in headersOrError) {
    return { reachable: false, endpoint: base, error: headersOrError.error };
  }
  const headers = headersOrError;
  const timeoutMs = Math.max(100, Math.min(30000, Number(sidecar.timeoutMs || 2000)));

  try {
    const healthRes = await pinnedPolicyFetch(`${base}/health`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!healthRes.ok) {
      try {
        await healthRes.body?.cancel();
      } catch {}
      return {
        reachable: false,
        endpoint: base,
        error: `Health probe HTTP ${healthRes.status}`,
      };
    }
    let healthStatus = 'ok';
    try {
      const text = await readCappedText(healthRes, MAX_POLICY_RESPONSE_BYTES);
      const h = text ? (JSON.parse(text) as { status?: string }) : null;
      if (h?.status) healthStatus = String(h.status).slice(0, 64);
    } catch {}

    let summary: Record<string, unknown> | undefined;
    try {
      const sumRes = await pinnedPolicyFetch(`${base}/admin/api/summary`, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (sumRes.ok) {
        const text = await readCappedText(sumRes, MAX_POLICY_RESPONSE_BYTES);
        if (text) summary = JSON.parse(text) as Record<string, unknown>;
      } else {
        try {
          await sumRes.body?.cancel();
        } catch {}
      }
    } catch {}

    return { reachable: true, endpoint: base, healthStatus, summary };
  } catch (err: any) {
    return {
      reachable: false,
      endpoint: base,
      error: err?.message || 'ZTAgent sidecar unreachable',
    };
  }
}

export async function unblockSidecarIdentity(
  sidecar: ZtAgentSidecarConfig | undefined,
  subject: string,
  hops = 0
): Promise<{ unblocked: boolean; error?: string }> {
  if (!sidecar?.enabled || !sidecar.endpoint) {
    return { unblocked: false };
  }
  const base = sidecar.endpoint.trim().replace(/\/+$/, '');
  const ssrf = await validateUpstreamHttpEndpoint(base, { allowLoopbackAndLan: true });
  if (!ssrf.ok) {
    return { unblocked: false, error: `SSRF blocked: ${ssrf.reason}` };
  }
  const headersOrError = await sidecarHeaders(sidecar, base, hops);
  if ('error' in headersOrError) {
    return { unblocked: false, error: headersOrError.error };
  }

  try {
    const res = await pinnedPolicyFetch(
      `${base}/admin/api/identities/${encodeURIComponent(subject)}`,
      {
        method: 'DELETE',
        headers: headersOrError,
        signal: AbortSignal.timeout(
          Math.max(100, Math.min(30000, Number(sidecar.timeoutMs || 2000)))
        ),
      }
    );
    try {
      await res.body?.cancel();
    } catch {}
    return { unblocked: res.ok };
  } catch (err: any) {
    return { unblocked: false, error: err?.message || 'sidecar unblock failed' };
  }
}

/**
 * Best-effort containment sync to the sidecar (audit H11): mirrors the
 * unblock endpoint shape (`/admin/api/identities/<subject>`). Local
 * containment is authoritative — this runs fire-and-forget from
 * containIdentity and a failure here never weakens the local block.
 * The sidecar is not consulted as a policy decision point in the gate;
 * no documented sidecar decision API exists in this repo.
 */
export async function syncSidecarContainment(
  sidecar: ZtAgentSidecarConfig | undefined,
  record: ZtAgentContainedIdentity,
  hops = 0
): Promise<{ synced: boolean; error?: string }> {
  if (!sidecar?.enabled || !sidecar.endpoint) {
    return { synced: false };
  }
  const base = sidecar.endpoint.trim().replace(/\/+$/, '');
  const ssrf = await validateUpstreamHttpEndpoint(base, { allowLoopbackAndLan: true });
  if (!ssrf.ok) {
    return { synced: false, error: `SSRF blocked: ${ssrf.reason}` };
  }
  const headersOrError = await sidecarHeaders(sidecar, base, hops);
  if ('error' in headersOrError) {
    return { synced: false, error: headersOrError.error };
  }
  try {
    const res = await pinnedPolicyFetch(
      `${base}/admin/api/identities/${encodeURIComponent(record.subject)}`,
      {
        method: 'POST',
        headers: { ...headersOrError, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          subject: record.subject,
          reason: record.reason,
          triggerType: record.triggerType,
          containedAt: record.containedAt,
          expiresAt: record.expiresAt ?? null,
          eventId: record.eventId,
        }),
        signal: AbortSignal.timeout(
          Math.max(100, Math.min(30000, Number(sidecar.timeoutMs || 2000)))
        ),
      }
    );
    try {
      await res.body?.cancel();
    } catch {}
    return { synced: res.ok };
  } catch (err: any) {
    return { synced: false, error: err?.message || 'sidecar containment sync failed' };
  }
}

/**
 * Runs the full ZTAgent Zero-Trust pre-execution gate:
 *   1. Local identity containment blocklist check
 *   2. Destructive-command signature scan across prompts & tool calls
 *      (tool definitions are not scanned; tool outputs get the secret scan)
 *   3. 24h anomaly counter tracking & threshold containment (enforced only)
 *   4. Optional OPA Rego policy evaluation (fail-closed by default)
 *
 * `subject` must be a credential-derived identity (API-key user id,
 * verified agent id, session user) — never a client-supplied body field
 * (audit H12). `role` likewise comes from the credential; callers pass
 * 'client' when no stronger role was proved, never a fabricated
 * 'operator'. Gate-internal errors fail closed in inline/enforced mode
 * (audit L6) instead of propagating as an uncaught 500.
 */
export async function evaluateZtAgentGate(params: {
  config?: ZtAgentConfig;
  subject: string;
  role?: string;
  model?: string;
  messages?: any[];
  tools?: any[];
  hops?: number;
  /** Logical action for OPA input, e.g. 'chat.completions', 'embeddings'. */
  action?: string;
  /** Route/modalities label for OPA input, e.g. '/v1/images/generations'. */
  route?: string;
  /** Plain prompt text for non-chat modalities (images/embeddings/audio/rerank). */
  text?: string;
}): Promise<ZtAgentEvaluationResult> {
  const cfg = normalizeZtAgentConfig(params.config || DEFAULT_ZTAGENT_CONFIG);
  const subject = (params.subject || 'default').trim() || 'default';
  const hops = params.hops ?? 0;

  if (!cfg.enabled) {
    return {
      allowed: true,
      mode: cfg.mode,
      decision: 'allow',
      contained: false,
      matchedRules: [],
    };
  }

  try {
    // 1. Check local containment blocklist first (fail-closed)
    const existing = isIdentityContained(subject);
    if (existing) {
      const observeOnly = cfg.mode === 'observe';
      return {
        allowed: observeOnly,
        mode: cfg.mode,
        decision: observeOnly ? 'warn' : 'contain',
        contained: true,
        reason: `Identity "${subject}" is contained: ${existing.reason}`,
        matchedRules: [],
        eventId: existing.eventId,
      };
    }

    // 2. Signature scan across prompts & tool calls; secret scan across
    // tool outputs when scanToolOutputs is on (audit H10 — previously
    // dead config).
    let matchedRules: ZtAgentDestructiveMatch[] = [];
    const { promptText, toolOutputText } = extractTextFromMessagesAndTools(
      params.messages,
      params.tools
    );
    if (cfg.signatureScan !== false) {
      const combined = [promptText, params.text || '', toolOutputText]
        .filter(Boolean)
        .join('\n');
      matchedRules = scanDestructiveActionSignatures(combined);
    }
    if (cfg.scanToolOutputs !== false && toolOutputText) {
      matchedRules = [...matchedRules, ...scanToolOutputSecrets(toolOutputText)];
    }

    // 3. Optional OPA policy check. Input carries credential-derived
    // subject/role plus action/route/tool names (audit H12) — never
    // prompt text and never client-supplied metadata.
    let opaAllowed: boolean | undefined;
    let opaReason: string | undefined;
    if (cfg.opa?.enabled) {
      const toolNames = Array.isArray(params.tools)
        ? params.tools
            .map((tool: any) => tool?.function?.name || tool?.name)
            .filter((name: unknown) => typeof name === 'string')
            .slice(0, 64)
        : [];
      const opaRes = await evaluateOpaPolicy(
        cfg.opa,
        {
          subject,
          role: params.role || 'client',
          model: params.model || 'auto',
          action: params.action || 'chat.completions',
          route: params.route || '/v1/chat/completions',
          mode: cfg.mode,
          matchedRuleIds: matchedRules.map((m) => m.ruleId),
          hasTools: toolNames.length > 0,
          toolNames,
        },
        hops
      );
      opaAllowed = opaRes.allowed;
      opaReason = opaRes.reason;
    }

    const hasMatches = matchedRules.length > 0;
    const hasContainMatch = matchedRules.some((m) => m.severity === 'contain');

    if (!hasMatches && opaAllowed !== false) {
      return {
        allowed: true,
        mode: cfg.mode,
        decision: 'allow',
        contained: false,
        matchedRules: [],
        // Accurate reporting (audit M9): only set when OPA actually ran.
        ...(opaAllowed !== undefined ? { opaAllowed } : {}),
      };
    }

    const reason = hasMatches
      ? matchedRules.map((m) => `${m.label} (${m.ruleId})`).join('; ')
      : opaReason || 'Denied by ZTAgent Zero-Trust policy';

    // Observe mode is audit-only (audit M9): it must not record
    // anomalies toward a future containment.
    if (cfg.mode === 'observe') {
      return {
        allowed: true,
        mode: cfg.mode,
        decision: 'warn',
        contained: false,
        reason,
        matchedRules,
        ...(opaAllowed !== undefined ? { opaAllowed } : {}),
      };
    }

    const anomaliesLast24h = recordZtAgentAnomaly(subject, hasMatches ? 'signature' : 'opa', {
      model: params.model,
      action: params.action || 'chat.completions',
      matchedRuleIds: matchedRules.map((m) => m.ruleId),
      opaAllowed: opaAllowed ?? null,
    });

    // Auto-containment is enforced-mode only (inline blocks the request
    // without containing the identity — audit M9) and never targets the
    // shared 'default' bucket, where one caller's false positive would
    // lock out every unscoped caller (audit H9/H12). The request is
    // still blocked; containment requires a credential-scoped subject
    // or a manual admin action.
    const shouldContain =
      cfg.mode === 'enforced' &&
      subject !== 'default' &&
      cfg.containment.enabled &&
      ((cfg.containment.autoContainOnCritical && hasContainMatch) ||
        anomaliesLast24h >= cfg.containment.maxBlocksPer24h);

    if (shouldContain) {
      const contained = await containIdentity({
        subject,
        reason,
        triggerType: hasContainMatch ? 'critical-signature' : 'anomaly-threshold',
        actorId: subject,
        metadata: {
          model: params.model,
          action: params.action || 'chat.completions',
          anomaliesLast24h,
          matchedRuleIds: matchedRules.map((m) => m.ruleId),
        },
        config: cfg,
        hops,
      });
      return {
        allowed: false,
        mode: cfg.mode,
        decision: 'contain',
        contained: true,
        reason,
        matchedRules,
        anomaliesLast24h,
        ...(opaAllowed !== undefined ? { opaAllowed } : {}),
        eventId: contained.eventId,
      };
    }

    recordAuditEvent({
      actorId: subject,
      actorRole: params.role || 'client',
      action: 'ztagent.request.blocked',
      resourceType: 'chat_request',
      resourceId: params.model || 'auto',
      details: { reason, anomaliesLast24h, matchedRuleIds: matchedRules.map((m) => m.ruleId) },
    });

    return {
      allowed: false,
      mode: cfg.mode,
      decision: 'block',
      contained: false,
      reason,
      matchedRules,
      anomaliesLast24h,
      ...(opaAllowed !== undefined ? { opaAllowed } : {}),
    };
  } catch {
    // Fail closed on gate-internal errors (audit L6): a broken gate must
    // not become an uncaught 500 that some caller treats as retryable
    // success, nor silently allow in an enforcing mode.
    if (cfg.mode === 'observe') {
      return {
        allowed: true,
        mode: cfg.mode,
        decision: 'warn',
        contained: false,
        reason: 'ZTAgent gate error (observe mode)',
        matchedRules: [],
      };
    }
    return {
      allowed: false,
      mode: cfg.mode,
      decision: 'block',
      contained: false,
      reason: 'ZTAgent gate error',
      matchedRules: [],
    };
  }
}

/**
 * Outbound scan of model-emitted tool calls (audit H10/M8): the
 * pre-execution gate only sees what the caller sent, so a model that
 * emits a destructive tool call would otherwise reach the caller's
 * executor unscanned. Scans tool-call arguments (and legacy
 * function_call) for destructive signatures and, when scanToolOutputs
 * is on, secret material. Observe warns; inline blocks; enforced
 * blocks and auto-contains on critical/threshold (never 'default').
 * Streaming responses cannot be un-sent, so callers apply this to
 * non-streaming completions; streamed tool calls remain a residual.
 */
export async function evaluateZtAgentOutboundToolCalls(params: {
  config?: ZtAgentConfig;
  subject: string;
  role?: string;
  model?: string;
  toolCalls?: any[];
  functionCall?: any;
  hops?: number;
}): Promise<ZtAgentEvaluationResult> {
  const cfg = normalizeZtAgentConfig(params.config || DEFAULT_ZTAGENT_CONFIG);
  const subject = (params.subject || 'default').trim() || 'default';
  if (!cfg.enabled || cfg.signatureScan === false) {
    return { allowed: true, mode: cfg.mode, decision: 'allow', contained: false, matchedRules: [] };
  }
  const calls = [
    ...(Array.isArray(params.toolCalls) ? params.toolCalls : []),
    ...(params.functionCall ? [{ function: params.functionCall }] : []),
  ];
  if (calls.length === 0) {
    return { allowed: true, mode: cfg.mode, decision: 'allow', contained: false, matchedRules: [] };
  }
  try {
    const text = calls.map((tc) => toolCallText(tc)).join('\n');
    let matchedRules = scanDestructiveActionSignatures(text);
    if (cfg.scanToolOutputs !== false) {
      matchedRules = [...matchedRules, ...scanToolOutputSecrets(text)];
    }
    if (matchedRules.length === 0) {
      return { allowed: true, mode: cfg.mode, decision: 'allow', contained: false, matchedRules: [] };
    }
    const reason = matchedRules.map((m) => `${m.label} (${m.ruleId})`).join('; ');
    if (cfg.mode === 'observe') {
      return {
        allowed: true,
        mode: cfg.mode,
        decision: 'warn',
        contained: false,
        reason,
        matchedRules,
      };
    }
    const anomaliesLast24h = recordZtAgentAnomaly(subject, 'outbound-tool-call', {
      model: params.model,
      matchedRuleIds: matchedRules.map((m) => m.ruleId),
    });
    const hasContainMatch = matchedRules.some((m) => m.severity === 'contain');
    const shouldContain =
      cfg.mode === 'enforced' &&
      subject !== 'default' &&
      cfg.containment.enabled &&
      ((cfg.containment.autoContainOnCritical && hasContainMatch) ||
        anomaliesLast24h >= cfg.containment.maxBlocksPer24h);
    if (shouldContain) {
      const contained = await containIdentity({
        subject,
        reason,
        triggerType: hasContainMatch ? 'critical-signature' : 'anomaly-threshold',
        actorId: subject,
        metadata: {
          model: params.model,
          action: 'outbound-tool-call',
          anomaliesLast24h,
          matchedRuleIds: matchedRules.map((m) => m.ruleId),
        },
        config: cfg,
        hops: params.hops ?? 0,
      });
      return {
        allowed: false,
        mode: cfg.mode,
        decision: 'contain',
        contained: true,
        reason,
        matchedRules,
        anomaliesLast24h,
        eventId: contained.eventId,
      };
    }
    return {
      allowed: false,
      mode: cfg.mode,
      decision: 'block',
      contained: false,
      reason,
      matchedRules,
      anomaliesLast24h,
    };
  } catch {
    if (cfg.mode === 'observe') {
      return {
        allowed: true,
        mode: cfg.mode,
        decision: 'warn',
        contained: false,
        reason: 'ZTAgent outbound scan error (observe mode)',
        matchedRules: [],
      };
    }
    return {
      allowed: false,
      mode: cfg.mode,
      decision: 'block',
      contained: false,
      reason: 'ZTAgent outbound scan error',
      matchedRules: [],
    };
  }
}

export { scanToolOutputSecrets };
