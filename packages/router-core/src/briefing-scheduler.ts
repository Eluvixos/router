/**
 * Idempotent Briefing Scheduler (Secretary Mode 2.0).
 *
 * Persists delivered slots in SQLite (`briefing_deliveries`) so each
 * `(userId, YYYY-MM-DDTHH:MM@timezone)` briefing slot is delivered at most
 * once even across process restarts.
 */
import {
  deliverBriefingWebhook,
  type Briefing,
  type BriefingsConfig,
} from './briefings.js';
import type { ConnectorFetch } from './connectors.js';
import { fetchWithPinnedDnsAndRedirects } from './pinned-fetch.js';
import { resolveUpstreamSecret } from './secrets.js';
import { computeWebhookHmacSignature } from './webhooks.js';
import type { DebriefItem, SecretaryMemoryCore } from './secretary/memory-core.js';

export const BRIEFING_DELIVERIES_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS briefing_deliveries (
    slot_key TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    scheduled_at TEXT NOT NULL,
    delivered_at TEXT NOT NULL,
    status INTEGER,
    delivered INTEGER NOT NULL DEFAULT 0,
    reason TEXT
  );
`;

export interface BriefingSchedulerDb {
  exec(sql: string): void;
  prepare(sql: string): { all(...p: any[]): any[]; get(...p: any[]): any; run(...p: any[]): any };
}

function parseTimeEntry(raw: string): { hour: number; minute: number; label: string } | null {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(raw ?? '').trim());
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  return {
    hour,
    minute,
    label: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
  };
}

function timeZoneOffsetMs(timeZone: string, date: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(date);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const asUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour') % 24,
    get('minute'),
    get('second')
  );
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** Return the most recent configured slot falling within `[now - windowMs, now]`. */
export function dueBriefingSlot(
  config: BriefingsConfig,
  now: Date = new Date(),
  windowMs = 15 * 60_000
): { slotKey: string; scheduledIso: string } | null {
  const parsed = (config.times ?? [])
    .map(parseTimeEntry)
    .filter((t): t is { hour: number; minute: number; label: string } => t !== null);
  if (parsed.length === 0 || !Number.isFinite(now.getTime())) return null;

  let tz = (config.timezone || 'UTC').trim() || 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    tz = 'UTC';
  }
  const userId = (config.userId || 'default').trim() || 'default';
  const nowMs = now.getTime();
  const minMs = nowMs - Math.max(60_000, windowMs);

  let latest: { ms: number; slotKey: string } | null = null;
  for (const dayOffset of [-1, 0]) {
    const probe = new Date(nowMs + dayOffset * 86_400_000);
    const offset = tz === 'UTC' ? 0 : timeZoneOffsetMs(tz, probe);
    const local = new Date(probe.getTime() + offset);
    const y = local.getUTCFullYear();
    const mo = local.getUTCMonth();
    const d = local.getUTCDate();
    for (const entry of parsed) {
      const candidateLocal = Date.UTC(y, mo, d, entry.hour, entry.minute, 0, 0);
      const candidateMs = candidateLocal - offset;
      if (candidateMs >= minMs && candidateMs <= nowMs) {
        if (!latest || candidateMs > latest.ms) {
          const dateTag = `${y}-${String(mo + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
          latest = {
            ms: candidateMs,
            slotKey: `${userId}::${dateTag}T${entry.label}@${tz}`,
          };
        }
      }
    }
  }
  return latest
    ? { slotKey: latest.slotKey, scheduledIso: new Date(latest.ms).toISOString() }
    : null;
}

export interface BriefingTickResult {
  skipped: boolean;
  reason?: string;
  slotKey?: string;
  delivered?: boolean;
  status?: number;
}

/** Run a single idempotent scheduler tick. */
export async function runBriefingSchedulerTick(deps: {
  db: BriefingSchedulerDb;
  config: BriefingsConfig;
  compose: (userId: string) => Promise<Briefing>;
  now?: Date;
  windowMs?: number;
  fetchImpl?: ConnectorFetch;
}): Promise<BriefingTickResult> {
  const { config, db } = deps;
  if (!config?.enabled || config.schedulerEnabled !== true || !config.webhookUrl?.trim()) {
    return { skipped: true, reason: 'scheduler_disabled_or_unconfigured' };
  }
  const now = deps.now ?? new Date();
  const slot = dueBriefingSlot(config, now, deps.windowMs);
  if (!slot) {
    return { skipped: true, reason: 'no_slot_due' };
  }
  db.exec(BRIEFING_DELIVERIES_TABLE_SQL);
  const existing = db
    .prepare('SELECT slot_key, delivered, reason, delivered_at FROM briefing_deliveries WHERE slot_key = ?')
    .get(slot.slotKey);
  if (existing && Number(existing.delivered) === 1) {
    return { skipped: true, reason: 'already_delivered', slotKey: slot.slotKey };
  }

  const userId = (config.userId || 'default').trim() || 'default';
  // Atomic slot claim: a concurrent tick (startup vs interval, or a
  // second process) sees the in-flight claim and skips instead of
  // composing/delivering the same slot twice. A claim older than
  // 10 minutes is stale (crashed tick) and may be taken over; a
  // failed delivery (reason != in_flight) retries normally.
  if (existing && existing.reason === 'in_flight') {
    const claimedAt = Date.parse(String(existing.delivered_at ?? ''));
    if (Number.isFinite(claimedAt) && now.getTime() - claimedAt < 10 * 60_000) {
      return { skipped: true, reason: 'in_flight', slotKey: slot.slotKey };
    }
  }
  db.prepare(
    `INSERT INTO briefing_deliveries (slot_key, user_id, scheduled_at, delivered_at, status, delivered, reason)
     VALUES (?, ?, ?, ?, NULL, 0, 'in_flight')
     ON CONFLICT(slot_key) DO UPDATE SET
       delivered_at = excluded.delivered_at, delivered = 0, reason = 'in_flight'
       WHERE briefing_deliveries.delivered = 0`
  ).run(slot.slotKey, userId, slot.scheduledIso, now.toISOString());
  let briefing: Briefing;
  let outcome: Awaited<ReturnType<typeof deliverBriefingWebhook>>;
  try {
    briefing = await deps.compose(userId);
    outcome = await deliverBriefingWebhook(briefing, config, deps.fetchImpl, {
      deliveryId: `sched_${slot.slotKey.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64)}`,
    });
  } catch (err) {
    // Release the claim immediately: a compose/deliver throw must not
    // block retry for the claim TTL past the slot's eligibility window.
    try {
      db.prepare(
        `UPDATE briefing_deliveries SET delivered = 0, reason = 'failed'
         WHERE slot_key = ? AND delivered = 0`
      ).run(slot.slotKey);
    } catch { /* claim release is best-effort; original error wins */ }
    throw err;
  }

  db.prepare(
    `INSERT INTO briefing_deliveries (slot_key, user_id, scheduled_at, delivered_at, status, delivered, reason)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(slot_key) DO UPDATE SET
       delivered_at = excluded.delivered_at,
       status = excluded.status,
       delivered = excluded.delivered,
       reason = excluded.reason`
  ).run(
    slot.slotKey,
    userId,
    slot.scheduledIso,
    now.toISOString(),
    outcome.status ?? null,
    outcome.delivered ? 1 : 0,
    outcome.reason ?? null
  );

  return {
    skipped: false,
    slotKey: slot.slotKey,
    delivered: outcome.delivered,
    ...(outcome.status !== undefined ? { status: outcome.status } : {}),
    ...(outcome.reason ? { reason: outcome.reason } : {}),
  };
}

/** Start a background interval scheduler (unref'd so it never blocks process exit). */
export function startBriefingScheduler(deps: {
  tick: () => Promise<unknown>;
  intervalMs?: number;
}): { stop: () => void; tickNow: () => Promise<boolean> } {
  const intervalMs = Math.max(10_000, deps.intervalMs ?? 60_000);
  let running = false;
  // One in-flight guard for interval AND startup ticks: a slow
  // startup composition must not let the first interval tick start
  // the same slot again.
  const tickNow = async (): Promise<boolean> => {
    if (running) return false;
    running = true;
    try {
      await deps.tick();
      return true;
    } finally {
      running = false;
    }
  };
  const handle = setInterval(() => {
    void tickNow().catch(() => {});
  }, intervalMs);
  if (typeof handle.unref === 'function') handle.unref();
  return {
    stop: () => clearInterval(handle),
    tickNow,
  };
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host);
}

const defaultDebriefFetch: ConnectorFetch = (input, init) =>
  fetchWithPinnedDnsAndRedirects(input, init ?? {});

/**
 * Deliver a signed `debrief.due` webhook using the same fail-closed SSRF and
 * HMAC rules as `deliverBriefingWebhook`. Never throws for delivery failures.
 */
export async function deliverDebriefWebhook(
  payload: { ownerId: string; item: DebriefItem; dueCount: number },
  config: BriefingsConfig = {},
  fetchImpl: ConnectorFetch = defaultDebriefFetch,
  opts: { deliveryId?: string; timeoutMs?: number } = {}
): Promise<{ delivered: boolean; signed: boolean; status?: number; reason?: string }> {
  const url = (config.webhookUrl ?? '').trim();
  if (!url) return { delivered: false, signed: false, reason: 'no webhookUrl configured' };
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { delivered: false, signed: false, reason: 'webhookUrl does not parse' };
  }
  if (parsed.username || parsed.password) {
    return { delivered: false, signed: false, reason: 'credentials embedded in webhookUrl are not allowed' };
  }
  const loopback = isLoopbackHost(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    return { delivered: false, signed: false, reason: 'webhookUrl must be https (http only for loopback)' };
  }
  let secret: string | undefined;
  if (typeof config.webhookSecret === 'string' && config.webhookSecret.trim()) {
    secret = (await resolveUpstreamSecret(config.webhookSecret)) ?? undefined;
    if (!secret) {
      return { delivered: false, signed: false, reason: 'webhook secret could not be resolved' };
    }
  }
  if (!secret && !loopback) {
    return { delivered: false, signed: false, reason: 'webhookSecret is required for non-loopback delivery' };
  }

  const timestamp = new Date().toISOString();
  const deliveryId =
    opts.deliveryId ?? `debrief_${Math.random().toString(16).slice(2, 10)}${Date.now().toString(16)}`;
  const rawBody = JSON.stringify({
    event: 'debrief.due',
    timestamp,
    ownerId: payload.ownerId,
    dueCount: payload.dueCount,
    item: payload.item,
  });
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Eluvix-Event': 'debrief.due',
    'X-Eluvix-Delivery': deliveryId,
    'X-Eluvix-Timestamp': timestamp,
  };
  if (secret) {
    headers['X-Eluvix-Signature'] = computeWebhookHmacSignature(rawBody, secret, {
      timestamp,
      event: 'debrief.due',
      deliveryId,
    });
  }
  const timeoutMs = Math.min(Math.max(opts.timeoutMs ?? 8000, 100), 60_000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('webhook timed out')), timeoutMs);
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

export interface SecretaryMaintenanceTickResult {
  tickedAt: string;
  briefing: BriefingTickResult;
  debrief: {
    surfaced: boolean;
    reason?: string;
    slotKey?: string;
    webhookDelivered?: boolean;
    item?: DebriefItem;
  };
  retention: {
    ran: boolean;
    reason?: string;
    slotKey?: string;
    deletedEpisodic?: number;
  };
}

/**
 * Orchestrate the three idempotent Secretary Mode Phase 1c maintenance phases:
 *   1. Scheduled executive briefing delivery (`briefing.ready` webhook).
 *   2. Scheduled / idle debrief backlog surfacing (`debrief.due` webhook).
 *   3. Daily per-scope episodic memory retention cleanup (`runRetention`).
 *
 * Each phase is isolated so a failure in one never aborts the others.
 */
export async function runSecretaryMaintenanceTick(deps: {
  db: BriefingSchedulerDb;
  briefingsConfig?: BriefingsConfig;
  memoryConfig?: {
    retentionDaysByScope?: Record<string, number>;
    debriefIdleThresholdMinutes?: number;
    debriefSurfaceThreshold?: number;
    autoRetentionEnabled?: boolean;
  };
  memoryCore?: SecretaryMemoryCore;
  ownerId?: string;
  idleMinutes?: number;
  composeBriefingForUser?: (userId: string) => Promise<Briefing>;
  now?: Date;
  fetchImpl?: ConnectorFetch;
}): Promise<SecretaryMaintenanceTickResult> {
  const now = deps.now ?? new Date();
  const ownerId = (deps.ownerId || deps.briefingsConfig?.userId || 'default').trim() || 'default';
  deps.db.exec(BRIEFING_DELIVERIES_TABLE_SQL);

  // 1. Briefing slot
  let briefing: BriefingTickResult = { skipped: true, reason: 'briefing_composer_not_wired' };
  if (deps.composeBriefingForUser && deps.briefingsConfig) {
    try {
      briefing = await runBriefingSchedulerTick({
        db: deps.db,
        config: { ...deps.briefingsConfig, userId: ownerId },
        compose: deps.composeBriefingForUser,
        now,
        fetchImpl: deps.fetchImpl,
      });
    } catch (err) {
      briefing = {
        skipped: false,
        delivered: false,
        reason: err instanceof Error ? err.message : 'briefing_tick_failed',
      };
    }
  }

  // 2. Scheduled / idle debrief surfacing
  let debrief: SecretaryMaintenanceTickResult['debrief'] = {
    surfaced: false,
    reason: 'memory_core_not_wired',
  };
  if (deps.memoryCore) {
    try {
      const nowMs = now.getTime();
      const allItems = deps.memoryCore.listDebrief({ ownerId, limit: 50 });
      const dueScheduled = allItems.filter(
        (it) => it.status === 'scheduled' && it.scheduledFor && Date.parse(it.scheduledFor) <= nowMs
      );
      let candidate: DebriefItem | null = dueScheduled[0] ?? null;
      let dueCount = dueScheduled.length;
      if (!candidate && typeof deps.idleMinutes === 'number' && Number.isFinite(deps.idleMinutes)) {
        const verdict = deps.memoryCore.shouldSurfaceDebriefs({
          ownerId,
          context: 'idle',
          idleMinutes: deps.idleMinutes,
          idleThresholdMinutes: deps.memoryConfig?.debriefIdleThresholdMinutes,
          surfaceThreshold: deps.memoryConfig?.debriefSurfaceThreshold,
        });
        if (verdict.surface) {
          candidate = deps.memoryCore.nextDebriefItem({ ownerId });
          dueCount = verdict.openCount;
        }
      }

      if (!candidate) {
        debrief = { surfaced: false, reason: 'no_debrief_due' };
      } else {
        const slotTag = candidate.scheduledFor || now.toISOString().slice(0, 10);
        const slotKey = `debrief::${ownerId}::${candidate.id}::${slotTag}`;
        const existing = deps.db
          .prepare('SELECT slot_key, delivered FROM briefing_deliveries WHERE slot_key = ?')
          .get(slotKey);
        if (existing && Number(existing.delivered) === 1) {
          debrief = { surfaced: false, reason: 'already_surfaced', slotKey };
        } else {
          let webhookDelivered = false;
          let status: number | null = null;
          let reason = 'surfaced_no_webhook';
          if (deps.briefingsConfig?.webhookUrl?.trim()) {
            const outcome = await deliverDebriefWebhook(
              { ownerId, item: candidate, dueCount: Math.max(1, dueCount) },
              deps.briefingsConfig,
              deps.fetchImpl,
              { deliveryId: `debrief_${slotKey.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64)}` }
            );
            webhookDelivered = outcome.delivered;
            status = outcome.status ?? null;
            reason = outcome.reason ?? (outcome.delivered ? 'webhook_delivered' : 'webhook_failed');
          }
          deps.db
            .prepare(
              `INSERT INTO briefing_deliveries (slot_key, user_id, scheduled_at, delivered_at, status, delivered, reason)
               VALUES (?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(slot_key) DO UPDATE SET
                 delivered_at = excluded.delivered_at,
                 status = excluded.status,
                 delivered = excluded.delivered,
                 reason = excluded.reason`
            )
            .run(
              slotKey,
              ownerId,
              candidate.scheduledFor ?? now.toISOString(),
              now.toISOString(),
              status,
              deps.briefingsConfig?.webhookUrl?.trim() ? (webhookDelivered ? 1 : 0) : 1,
              reason
            );
          debrief = {
            surfaced: true,
            slotKey,
            webhookDelivered,
            reason,
            item: candidate,
          };
        }
      }
    } catch (err) {
      debrief = {
        surfaced: false,
        reason: err instanceof Error ? err.message : 'debrief_tick_failed',
      };
    }
  }

  // 3. Daily per-scope memory retention
  let retention: SecretaryMaintenanceTickResult['retention'] = {
    ran: false,
    reason: 'memory_core_not_wired',
  };
  if (deps.memoryCore) {
    if (deps.memoryConfig?.autoRetentionEnabled === false) {
      retention = { ran: false, reason: 'auto_retention_disabled' };
    } else {
      const dayKey = now.toISOString().slice(0, 10);
      const slotKey = `retention::${ownerId}::${dayKey}`;
      try {
        const existing = deps.db
          .prepare('SELECT slot_key, delivered FROM briefing_deliveries WHERE slot_key = ?')
          .get(slotKey);
        if (existing && Number(existing.delivered) === 1) {
          retention = { ran: false, reason: 'already_ran_today', slotKey };
        } else {
          const res = deps.memoryCore.runRetention({
            ownerId,
            retentionDaysByScope: deps.memoryConfig?.retentionDaysByScope,
            now,
          });
          deps.db
            .prepare(
              `INSERT INTO briefing_deliveries (slot_key, user_id, scheduled_at, delivered_at, status, delivered, reason)
               VALUES (?, ?, ?, ?, ?, 1, ?)
               ON CONFLICT(slot_key) DO UPDATE SET
                 delivered_at = excluded.delivered_at,
                 delivered = 1,
                 reason = excluded.reason`
            )
            .run(
              slotKey,
              ownerId,
              now.toISOString(),
              now.toISOString(),
              200,
              `deleted:${res.episodicDeleted}`
            );
          retention = {
            ran: true,
            slotKey,
            deletedEpisodic: res.episodicDeleted,
          };
        }
      } catch (err) {
        retention = {
          ran: false,
          slotKey,
          reason: err instanceof Error ? err.message : 'retention_tick_failed',
        };
      }
    }
  }

  return {
    tickedAt: now.toISOString(),
    briefing,
    debrief,
    retention,
  };
}
