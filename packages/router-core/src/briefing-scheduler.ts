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
