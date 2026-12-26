/**
 * Secretary calendar + reminders (Secretary Mode 2.0).
 * Store pattern mirrors delegation.ts: injected structural DB handle,
 * idempotent table creation + ALTER migrations, in-memory fallback for
 * tests/degraded mode. Records are owned by userId; cross-user reads
 * read as not_found.
 */
import type { BriefingSection } from './briefings.js';

export type ReminderRecurrence = 'daily' | 'weekdays' | 'weekly' | 'monthly';

export const VALID_REMINDER_RECURRENCES = new Set<ReminderRecurrence>([
  'daily',
  'weekdays',
  'weekly',
  'monthly',
]);

export interface CalendarEvent {
  id: string;
  userId: string;
  title: string;
  startsAt: string;
  endsAt?: string;
  location?: string;
  notes?: string;
  uid?: string;
  etag?: string;
  externalSource?: string;
  remoteHref?: string;
  createdAt: string;
  updatedAt: string;
}

export interface Reminder {
  id: string;
  userId: string;
  title: string;
  dueAt: string;
  status: 'pending' | 'done';
  recurrence?: ReminderRecurrence;
  snoozedUntil?: string;
  createdAt: string;
  updatedAt: string;
}

export class CalendarError extends Error {
  readonly code: 'invalid_input' | 'not_found';
  constructor(code: 'invalid_input' | 'not_found', message: string) {
    super(message);
    this.name = 'CalendarError';
    this.code = code;
  }
}

/** Secretary gate: `*`, or BOTH the feature scope and persona:secretary. */
export function hasSecretaryFeatureScopes(
  scopes: string[] | undefined,
  feature: 'calendar' | 'reminders'
): boolean {
  const n = (scopes ?? []).map((s) => s.trim().toLowerCase());
  if (n.includes('*')) return true;
  return n.includes(feature) && n.includes('persona:secretary');
}

function cleanTitle(v: unknown): string {
  const t = typeof v === 'string' ? v.trim() : '';
  if (!t || t.length > 300) {
    throw new CalendarError('invalid_input', 'title is required (max 300 chars).');
  }
  return t;
}

function cleanDate(v: unknown, field: string): string {
  const ms = typeof v === 'string' ? Date.parse(v) : NaN;
  if (!Number.isFinite(ms)) {
    throw new CalendarError('invalid_input', `${field} must be a parseable date/time.`);
  }
  return new Date(ms).toISOString();
}

function cleanOptional(v: unknown, max = 2000): string | undefined {
  if (v === undefined || v === null || String(v).trim() === '') return undefined;
  const t = String(v).trim();
  if (t.length > max) {
    throw new CalendarError('invalid_input', `field exceeds ${max} chars.`);
  }
  return t;
}

function cleanRecurrence(v: unknown): ReminderRecurrence | undefined {
  if (v === undefined || v === null || String(v).trim() === '' || String(v).trim() === 'none') {
    return undefined;
  }
  const normalized = String(v).trim().toLowerCase() as ReminderRecurrence;
  if (!VALID_REMINDER_RECURRENCES.has(normalized)) {
    throw new CalendarError(
      'invalid_input',
      "recurrence must be 'daily', 'weekdays', 'weekly', or 'monthly'."
    );
  }
  return normalized;
}

const newId = (prefix: string) =>
  `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;

export interface CalendarDb {
  exec(sql: string): void;
  prepare(sql: string): { all(...p: any[]): any[]; get(...p: any[]): any; run(...p: any[]): any };
}

export const CALENDAR_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS calendar_events (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL DEFAULT 'default',
    title TEXT NOT NULL, starts_at TEXT NOT NULL, ends_at TEXT,
    location TEXT, notes TEXT,
    uid TEXT, etag TEXT, external_source TEXT, remote_href TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_calendar_events_user_start ON calendar_events(user_id, starts_at);
  CREATE TABLE IF NOT EXISTS reminders (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL DEFAULT 'default',
    title TEXT NOT NULL, due_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    recurrence TEXT, snoozed_until TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_reminders_user_due ON reminders(user_id, status, due_at);
`;

const CALENDAR_MIGRATIONS = [
  'ALTER TABLE calendar_events ADD COLUMN uid TEXT',
  'ALTER TABLE calendar_events ADD COLUMN etag TEXT',
  'ALTER TABLE calendar_events ADD COLUMN external_source TEXT',
  'ALTER TABLE calendar_events ADD COLUMN remote_href TEXT',
  'ALTER TABLE reminders ADD COLUMN recurrence TEXT',
  'ALTER TABLE reminders ADD COLUMN snoozed_until TEXT',
  'CREATE INDEX IF NOT EXISTS idx_calendar_events_user_uid ON calendar_events(user_id, uid)',
];

export interface CalendarStore {
  putEvent(e: CalendarEvent): void;
  getEvent(id: string): CalendarEvent | null;
  findEventByUid?(userId: string, uid: string): CalendarEvent | null;
  listEvents(userId: string, fromIso: string, toIso: string, limit: number): CalendarEvent[];
  deleteEvent(id: string): boolean;
  putReminder(r: Reminder): void;
  getReminder(id: string): Reminder | null;
  listReminders(userId: string, status: string | undefined, limit: number): Reminder[];
  deleteReminder(id: string): boolean;
}

export function createInMemoryCalendarStore(): CalendarStore {
  const events = new Map<string, CalendarEvent>();
  const reminders = new Map<string, Reminder>();
  return {
    putEvent: (e) => {
      events.set(e.id, { ...e });
    },
    getEvent: (id) => {
      const e = events.get(id);
      return e ? { ...e } : null;
    },
    findEventByUid: (userId, uid) => {
      for (const e of events.values()) {
        if (e.userId === userId && e.uid === uid) return { ...e };
      }
      return null;
    },
    listEvents: (userId, from, to, limit) =>
      [...events.values()]
        .filter((e) => e.userId === userId && e.startsAt >= from && e.startsAt <= to)
        .sort((a, b) => a.startsAt.localeCompare(b.startsAt))
        .slice(0, limit)
        .map((e) => ({ ...e })),
    deleteEvent: (id) => events.delete(id),
    putReminder: (r) => {
      reminders.set(r.id, { ...r });
    },
    getReminder: (id) => {
      const r = reminders.get(id);
      return r ? { ...r } : null;
    },
    listReminders: (userId, status, limit) =>
      [...reminders.values()]
        .filter((r) => r.userId === userId && (!status || r.status === status))
        .sort((a, b) => a.dueAt.localeCompare(b.dueAt))
        .slice(0, limit)
        .map((r) => ({ ...r })),
    deleteReminder: (id) => reminders.delete(id),
  };
}

export function createDbCalendarStore(db: CalendarDb): CalendarStore {
  let ensured = false;
  const ensure = () => {
    if (!ensured) {
      db.exec(CALENDAR_TABLE_SQL);
      for (const sql of CALENDAR_MIGRATIONS) {
        try {
          db.exec(sql);
        } catch {
          // Column/index already exists
        }
      }
      ensured = true;
    }
  };
  const rowEvent = (row: any): CalendarEvent => ({
    id: String(row.id),
    userId: String(row.user_id || 'default'),
    title: String(row.title),
    startsAt: String(row.starts_at),
    ...(row.ends_at ? { endsAt: String(row.ends_at) } : {}),
    ...(row.location ? { location: String(row.location) } : {}),
    ...(row.notes ? { notes: String(row.notes) } : {}),
    ...(row.uid ? { uid: String(row.uid) } : {}),
    ...(row.etag ? { etag: String(row.etag) } : {}),
    ...(row.external_source ? { externalSource: String(row.external_source) } : {}),
    ...(row.remote_href ? { remoteHref: String(row.remote_href) } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  });
  const rowReminder = (row: any): Reminder => ({
    id: String(row.id),
    userId: String(row.user_id || 'default'),
    title: String(row.title),
    dueAt: String(row.due_at),
    status: row.status === 'done' ? 'done' : 'pending',
    ...(row.recurrence && VALID_REMINDER_RECURRENCES.has(row.recurrence)
      ? { recurrence: row.recurrence as ReminderRecurrence }
      : {}),
    ...(row.snoozed_until ? { snoozedUntil: String(row.snoozed_until) } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  });
  const clamp = (limit: number) => Math.max(1, Math.min(200, Math.floor(limit) || 50));
  return {
    putEvent(e) {
      ensure();
      db.prepare(
        `INSERT INTO calendar_events (id,user_id,title,starts_at,ends_at,location,notes,uid,etag,external_source,remote_href,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET title=excluded.title, starts_at=excluded.starts_at,
         ends_at=excluded.ends_at, location=excluded.location, notes=excluded.notes,
         uid=excluded.uid, etag=excluded.etag, external_source=excluded.external_source,
         remote_href=excluded.remote_href, updated_at=excluded.updated_at`
      ).run(
        e.id,
        e.userId,
        e.title,
        e.startsAt,
        e.endsAt ?? null,
        e.location ?? null,
        e.notes ?? null,
        e.uid ?? null,
        e.etag ?? null,
        e.externalSource ?? null,
        e.remoteHref ?? null,
        e.createdAt,
        e.updatedAt
      );
    },
    getEvent(id) {
      ensure();
      const r = db.prepare('SELECT * FROM calendar_events WHERE id=?').get(id);
      return r ? rowEvent(r) : null;
    },
    findEventByUid(userId, uid) {
      ensure();
      const r = db
        .prepare('SELECT * FROM calendar_events WHERE user_id=? AND uid=? LIMIT 1')
        .get(userId, uid);
      return r ? rowEvent(r) : null;
    },
    listEvents(userId, from, to, limit) {
      ensure();
      return db
        .prepare(
          'SELECT * FROM calendar_events WHERE user_id=? AND starts_at>=? AND starts_at<=? ORDER BY starts_at ASC LIMIT ?'
        )
        .all(userId, from, to, clamp(limit))
        .map(rowEvent);
    },
    deleteEvent(id) {
      ensure();
      return Number(db.prepare('DELETE FROM calendar_events WHERE id=?').run(id)?.changes || 0) > 0;
    },
    putReminder(r) {
      ensure();
      db.prepare(
        `INSERT INTO reminders (id,user_id,title,due_at,status,recurrence,snoozed_until,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET title=excluded.title, due_at=excluded.due_at,
         status=excluded.status, recurrence=excluded.recurrence, snoozed_until=excluded.snoozed_until,
         updated_at=excluded.updated_at`
      ).run(
        r.id,
        r.userId,
        r.title,
        r.dueAt,
        r.status,
        r.recurrence ?? null,
        r.snoozedUntil ?? null,
        r.createdAt,
        r.updatedAt
      );
    },
    getReminder(id) {
      ensure();
      const r = db.prepare('SELECT * FROM reminders WHERE id=?').get(id);
      return r ? rowReminder(r) : null;
    },
    listReminders(userId, status, limit) {
      ensure();
      const rows = status
        ? db
            .prepare('SELECT * FROM reminders WHERE user_id=? AND status=? ORDER BY due_at ASC LIMIT ?')
            .all(userId, status, clamp(limit))
        : db
            .prepare('SELECT * FROM reminders WHERE user_id=? ORDER BY due_at ASC LIMIT ?')
            .all(userId, clamp(limit));
      return rows.map(rowReminder);
    },
    deleteReminder(id) {
      ensure();
      return Number(db.prepare('DELETE FROM reminders WHERE id=?').run(id)?.changes || 0) > 0;
    },
  };
}

/** Advance a reminder dueAt ISO timestamp to its next recurring occurrence (UTC calendar math). */
export function advanceReminderDueAt(
  dueAtIso: string,
  recurrence: ReminderRecurrence,
  now: Date = new Date()
): string {
  const baseMs = Math.max(Date.parse(dueAtIso), now.getTime());
  const d = new Date(Number.isFinite(baseMs) ? baseMs : now.getTime());
  if (recurrence === 'daily') {
    d.setUTCDate(d.getUTCDate() + 1);
  } else if (recurrence === 'weekdays') {
    d.setUTCDate(d.getUTCDate() + 1);
    const dow = d.getUTCDay();
    if (dow === 6) d.setUTCDate(d.getUTCDate() + 2);
    else if (dow === 0) d.setUTCDate(d.getUTCDate() + 1);
  } else if (recurrence === 'weekly') {
    d.setUTCDate(d.getUTCDate() + 7);
  } else if (recurrence === 'monthly') {
    const origDate = new Date(Date.parse(dueAtIso));
    const targetDay = Number.isFinite(origDate.getTime()) ? origDate.getUTCDate() : d.getUTCDate();
    const nextMonth = d.getUTCMonth() + 1;
    const year = d.getUTCFullYear() + Math.floor(nextMonth / 12);
    const month = nextMonth % 12;
    const maxDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    d.setUTCFullYear(year, month, Math.min(targetDay, maxDay));
  }
  return d.toISOString();
}

export interface UpsertExternalEventInput {
  uid: string;
  title: string;
  startsAt: string;
  endsAt?: string;
  location?: string;
  notes?: string;
  etag?: string;
  externalSource: string;
  remoteHref?: string;
}

export interface CalendarService {
  createEvent(userId: string, input: any): CalendarEvent;
  listEvents(userId: string, opts?: { from?: string; to?: string; limit?: number }): CalendarEvent[];
  getEvent(userId: string, id: string): CalendarEvent;
  updateEvent(userId: string, id: string, input: any): CalendarEvent;
  deleteEvent(userId: string, id: string): void;
  upsertExternalEvent(
    userId: string,
    input: UpsertExternalEventInput
  ): { event: CalendarEvent; action: 'created' | 'updated' };
  createReminder(userId: string, input: any): Reminder;
  listReminders(userId: string, opts?: { status?: string; limit?: number }): Reminder[];
  getReminder(userId: string, id: string): Reminder;
  updateReminder(userId: string, id: string, input: any): Reminder;
  completeReminder(userId: string, id: string): Reminder;
  snoozeReminder(userId: string, id: string, opts: { until?: string; minutes?: number }): Reminder;
  deleteReminder(userId: string, id: string): void;
}

export function createCalendarService(
  deps: { store?: CalendarStore; now?: () => Date } = {}
): CalendarService {
  const store = deps.store ?? createInMemoryCalendarStore();
  const nowDate = () => (deps.now ? deps.now() : new Date());
  const nowIso = () => nowDate().toISOString();
  const ownedEvent = (userId: string, id: string) => {
    const e = store.getEvent(id);
    if (!e || e.userId !== userId) {
      throw new CalendarError('not_found', `No calendar event ${id}.`);
    }
    return e;
  };
  const ownedReminder = (userId: string, id: string) => {
    const r = store.getReminder(id);
    if (!r || r.userId !== userId) {
      throw new CalendarError('not_found', `No reminder ${id}.`);
    }
    return r;
  };
  const buildEvent = (userId: string, input: any, base?: CalendarEvent): CalendarEvent => {
    const startsAt = cleanDate(input?.startsAt ?? base?.startsAt, 'startsAt');
    const endsAt =
      input?.endsAt !== undefined
        ? input.endsAt === null
          ? undefined
          : cleanDate(input.endsAt, 'endsAt')
        : base?.endsAt;
    if (endsAt && endsAt <= startsAt) {
      throw new CalendarError('invalid_input', 'endsAt must be after startsAt.');
    }
    const location = cleanOptional(
      input?.location !== undefined ? input.location : base?.location,
      300
    );
    const notes = cleanOptional(input?.notes !== undefined ? input.notes : base?.notes);
    const uid = cleanOptional(input?.uid !== undefined ? input.uid : base?.uid, 255);
    const etag = cleanOptional(input?.etag !== undefined ? input.etag : base?.etag, 255);
    const externalSource = cleanOptional(
      input?.externalSource !== undefined ? input.externalSource : base?.externalSource,
      128
    );
    const remoteHref = cleanOptional(
      input?.remoteHref !== undefined ? input.remoteHref : base?.remoteHref,
      1024
    );
    const now = nowIso();
    return {
      id: base?.id ?? newId('cal'),
      userId,
      title: cleanTitle(input?.title ?? base?.title),
      startsAt,
      ...(endsAt ? { endsAt } : {}),
      ...(location ? { location } : {}),
      ...(notes ? { notes } : {}),
      ...(uid ? { uid } : {}),
      ...(etag ? { etag } : {}),
      ...(externalSource ? { externalSource } : {}),
      ...(remoteHref ? { remoteHref } : {}),
      createdAt: base?.createdAt ?? now,
      updatedAt: now,
    };
  };
  const buildReminder = (userId: string, input: any, base?: Reminder): Reminder => {
    const status = input?.status ?? base?.status ?? 'pending';
    if (status !== 'pending' && status !== 'done') {
      throw new CalendarError('invalid_input', "status must be 'pending' or 'done'.");
    }
    const recurrence =
      input?.recurrence !== undefined ? cleanRecurrence(input.recurrence) : base?.recurrence;
    const snoozedUntil =
      input?.snoozedUntil !== undefined
        ? input.snoozedUntil === null || String(input.snoozedUntil).trim() === ''
          ? undefined
          : cleanDate(input.snoozedUntil, 'snoozedUntil')
        : base?.snoozedUntil;
    const now = nowIso();
    return {
      id: base?.id ?? newId('rem'),
      userId,
      title: cleanTitle(input?.title ?? base?.title),
      dueAt: cleanDate(input?.dueAt ?? base?.dueAt, 'dueAt'),
      status,
      ...(recurrence ? { recurrence } : {}),
      ...(snoozedUntil ? { snoozedUntil } : {}),
      createdAt: base?.createdAt ?? now,
      updatedAt: now,
    };
  };
  return {
    createEvent(userId, input) {
      const e = buildEvent(userId, input);
      store.putEvent(e);
      return e;
    },
    listEvents(userId, opts) {
      const from = opts?.from ? cleanDate(opts.from, 'from') : '0000-01-01T00:00:00.000Z';
      const to = opts?.to ? cleanDate(opts.to, 'to') : '9999-12-31T23:59:59.999Z';
      return store.listEvents(userId, from, to, opts?.limit ?? 50);
    },
    getEvent: ownedEvent,
    updateEvent(userId, id, input) {
      const e = buildEvent(userId, input, ownedEvent(userId, id));
      store.putEvent(e);
      return e;
    },
    deleteEvent(userId, id) {
      ownedEvent(userId, id);
      store.deleteEvent(id);
    },
    upsertExternalEvent(userId, input) {
      const uid = cleanOptional(input?.uid, 255);
      if (!uid) {
        throw new CalendarError('invalid_input', 'uid is required for external event upsert.');
      }
      const existing = store.findEventByUid
        ? store.findEventByUid(userId, uid)
        : store
            .listEvents(userId, '0000-01-01T00:00:00.000Z', '9999-12-31T23:59:59.999Z', 200)
            .find((e) => e.uid === uid) ?? null;
      const event = buildEvent(userId, { ...input, uid }, existing ?? undefined);
      store.putEvent(event);
      return { event, action: existing ? 'updated' : 'created' };
    },
    createReminder(userId, input) {
      const r = buildReminder(userId, input);
      store.putReminder(r);
      return r;
    },
    listReminders(userId, opts) {
      if (opts?.status && opts.status !== 'pending' && opts.status !== 'done') {
        throw new CalendarError('invalid_input', "status must be 'pending' or 'done'.");
      }
      return store.listReminders(userId, opts?.status, opts?.limit ?? 50);
    },
    getReminder: ownedReminder,
    updateReminder(userId, id, input) {
      const r = buildReminder(userId, input, ownedReminder(userId, id));
      store.putReminder(r);
      return r;
    },
    completeReminder(userId, id) {
      const existing = ownedReminder(userId, id);
      const now = nowDate();
      if (existing.recurrence) {
        const nextDue = advanceReminderDueAt(existing.dueAt, existing.recurrence, now);
        const updated: Reminder = {
          id: existing.id,
          userId: existing.userId,
          title: existing.title,
          dueAt: nextDue,
          status: 'pending',
          recurrence: existing.recurrence,
          createdAt: existing.createdAt,
          updatedAt: now.toISOString(),
        };
        store.putReminder(updated);
        return updated;
      }
      const done: Reminder = {
        id: existing.id,
        userId: existing.userId,
        title: existing.title,
        dueAt: existing.dueAt,
        status: 'done',
        createdAt: existing.createdAt,
        updatedAt: now.toISOString(),
      };
      store.putReminder(done);
      return done;
    },
    snoozeReminder(userId, id, opts) {
      const existing = ownedReminder(userId, id);
      const now = nowDate();
      let snoozedUntil: string | undefined;
      if (opts?.until) {
        snoozedUntil = cleanDate(opts.until, 'until');
      } else if (typeof opts?.minutes === 'number' && Number.isFinite(opts.minutes)) {
        const clampedMinutes = Math.max(1, Math.min(60 * 24 * 30, Math.floor(opts.minutes)));
        snoozedUntil = new Date(now.getTime() + clampedMinutes * 60_000).toISOString();
      }
      if (!snoozedUntil) {
        throw new CalendarError('invalid_input', 'snooze requires until (ISO) or minutes.');
      }
      const updated: Reminder = {
        ...existing,
        status: 'pending',
        snoozedUntil,
        updatedAt: now.toISOString(),
      };
      store.putReminder(updated);
      return updated;
    },
    deleteReminder(userId, id) {
      ownedReminder(userId, id);
      store.deleteReminder(id);
    },
  };
}

function resolveTimeZone(tz?: string): string {
  const candidate = (tz || '').trim();
  if (!candidate || candidate.toUpperCase() === 'UTC') return 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate });
    return candidate;
  } catch {
    return 'UTC';
  }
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
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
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

function getDayBoundsForTimeZone(now: Date, tz: string): { dayStart: Date; dayEnd: Date } {
  if (tz === 'UTC') {
    const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    return { dayStart, dayEnd: new Date(dayStart.getTime() + 86_400_000 - 1) };
  }
  const offset = timeZoneOffsetMs(tz, now);
  const local = new Date(now.getTime() + offset);
  const localMidnightUtcGuess = Date.UTC(
    local.getUTCFullYear(),
    local.getUTCMonth(),
    local.getUTCDate(),
    0,
    0,
    0,
    0
  );
  const startApprox = localMidnightUtcGuess - offset;
  const startOffset = timeZoneOffsetMs(tz, new Date(startApprox));
  const dayStart = new Date(localMidnightUtcGuess - startOffset);

  const localEndUtcGuess = Date.UTC(
    local.getUTCFullYear(),
    local.getUTCMonth(),
    local.getUTCDate(),
    23,
    59,
    59,
    999
  );
  const endApprox = localEndUtcGuess - offset;
  const endOffset = timeZoneOffsetMs(tz, new Date(endApprox));
  const dayEnd = new Date(localEndUtcGuess - endOffset);
  return { dayStart, dayEnd };
}

function formatTimeInZone(iso: string, tz: string): string {
  if (tz === 'UTC') return `${iso.slice(11, 16)} UTC`;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(new Date(iso));
  const hh = parts.find((p) => p.type === 'hour')?.value ?? '00';
  const mm = parts.find((p) => p.type === 'minute')?.value ?? '00';
  return `${hh}:${mm} ${tz}`;
}

function formatDateTimeInZone(iso: string, tz: string): string {
  if (tz === 'UTC') return `${iso.slice(0, 16).replace('T', ' ')} UTC`;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(new Date(iso));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')} ${tz}`;
}

export interface CalendarConflict {
  eventA: CalendarEvent;
  eventB: CalendarEvent;
  overlapStart: string;
  overlapEnd: string;
  overlapMinutes: number;
}

export interface FreeCalendarSlot {
  startsAt: string;
  endsAt: string;
  durationMinutes: number;
  label: string;
}

/**
 * Detect overlapping calendar events. Events without `endsAt` are treated as
 * lasting `defaultDurationMinutes` (default 30m). Adjacent back-to-back events
 * (`end_a === start_b`) are NOT conflicts.
 */
export function detectCalendarConflicts(
  events: CalendarEvent[],
  defaultDurationMinutes = 30
): CalendarConflict[] {
  const defaultMs = Math.max(1, defaultDurationMinutes) * 60_000;
  const normalized = events
    .map((e) => {
      const startMs = Date.parse(e.startsAt);
      const parsedEnd = e.endsAt ? Date.parse(e.endsAt) : NaN;
      const endMs = Number.isFinite(parsedEnd) && parsedEnd > startMs ? parsedEnd : startMs + defaultMs;
      return { event: e, startMs, endMs };
    })
    .filter((item) => Number.isFinite(item.startMs))
    .sort((a, b) => a.startMs - b.startMs);

  const conflicts: CalendarConflict[] = [];
  for (let i = 0; i < normalized.length; i++) {
    const a = normalized[i];
    for (let j = i + 1; j < normalized.length; j++) {
      const b = normalized[j];
      if (b.startMs >= a.endMs) break;
      const overlapStartMs = Math.max(a.startMs, b.startMs);
      const overlapEndMs = Math.min(a.endMs, b.endMs);
      if (overlapEndMs > overlapStartMs) {
        conflicts.push({
          eventA: a.event,
          eventB: b.event,
          overlapStart: new Date(overlapStartMs).toISOString(),
          overlapEnd: new Date(overlapEndMs).toISOString(),
          overlapMinutes: Math.max(1, Math.round((overlapEndMs - overlapStartMs) / 60_000)),
        });
      }
    }
  }
  return conflicts;
}

/**
 * Find free contiguous calendar slots within configured workday hours in the
 * caller's IANA timezone, subtracting busy events.
 */
export function findFreeCalendarSlots(
  service: CalendarService,
  userId: string,
  opts?: {
    from?: string;
    to?: string;
    durationMinutes?: number;
    workDayStartHour?: number;
    workDayEndHour?: number;
    timeZone?: string;
    limit?: number;
    now?: Date;
  }
): FreeCalendarSlot[] {
  const now = opts?.now instanceof Date && Number.isFinite(opts.now.getTime()) ? opts.now : new Date();
  const tz = resolveTimeZone(opts?.timeZone);
  const durationMinutes = Math.max(15, Math.min(480, Math.floor(opts?.durationMinutes ?? 30) || 30));
  const durationMs = durationMinutes * 60_000;
  const workStart = Math.max(0, Math.min(23, Math.floor(opts?.workDayStartHour ?? 9)));
  const workEnd = Math.max(workStart + 1, Math.min(24, Math.floor(opts?.workDayEndHour ?? 17)));
  const limit = Math.max(1, Math.min(50, Math.floor(opts?.limit ?? 10) || 10));

  const parsedFrom = opts?.from ? Date.parse(opts.from) : NaN;
  const rangeStartMs = Number.isFinite(parsedFrom) ? Math.max(now.getTime(), parsedFrom) : now.getTime();
  const parsedTo = opts?.to ? Date.parse(opts.to) : NaN;
  const rangeEndMs =
    Number.isFinite(parsedTo) && parsedTo > rangeStartMs
      ? parsedTo
      : rangeStartMs + 3 * 86_400_000;

  const events = service.listEvents(userId, {
    from: new Date(rangeStartMs - 86_400_000).toISOString(),
    to: new Date(rangeEndMs + 86_400_000).toISOString(),
    limit: 200,
  });
  const busy = events
    .map((e) => {
      const start = Date.parse(e.startsAt);
      const parsedEnd = e.endsAt ? Date.parse(e.endsAt) : NaN;
      const end = Number.isFinite(parsedEnd) && parsedEnd > start ? parsedEnd : start + 30 * 60_000;
      return { start, end };
    })
    .filter((b) => Number.isFinite(b.start) && b.end > rangeStartMs && b.start < rangeEndMs)
    .sort((a, b) => a.start - b.start);

  // Merge overlapping busy intervals
  const mergedBusy: Array<{ start: number; end: number }> = [];
  for (const interval of busy) {
    const prev = mergedBusy[mergedBusy.length - 1];
    if (prev && interval.start <= prev.end) {
      prev.end = Math.max(prev.end, interval.end);
    } else {
      mergedBusy.push({ ...interval });
    }
  }

  const slots: FreeCalendarSlot[] = [];
  const totalDays = Math.min(31, Math.ceil((rangeEndMs - rangeStartMs) / 86_400_000) + 1);
  for (let dayOffset = 0; dayOffset <= totalDays && slots.length < limit; dayOffset++) {
    const probe = new Date(rangeStartMs + dayOffset * 86_400_000);
    const { dayStart } = getDayBoundsForTimeZone(probe, tz);
    const localStartOffset = tz === 'UTC' ? 0 : timeZoneOffsetMs(tz, dayStart);
    const local = new Date(dayStart.getTime() + localStartOffset);
    const y = local.getUTCFullYear();
    const mo = local.getUTCMonth();
    const d = local.getUTCDate();

    const wsLocal = Date.UTC(y, mo, d, workStart, 0, 0, 0);
    const wsApprox = wsLocal - localStartOffset;
    const wsOffset = tz === 'UTC' ? 0 : timeZoneOffsetMs(tz, new Date(wsApprox));
    const winStart = Math.max(rangeStartMs, wsLocal - wsOffset);

    const weLocal = Date.UTC(y, mo, d, workEnd, 0, 0, 0);
    const weApprox = weLocal - localStartOffset;
    const weOffset = tz === 'UTC' ? 0 : timeZoneOffsetMs(tz, new Date(weApprox));
    const winEnd = Math.min(rangeEndMs, weLocal - weOffset);

    if (winEnd - winStart < durationMs) continue;

    let cursor = winStart;
    for (const block of mergedBusy) {
      if (block.end <= cursor) continue;
      if (block.start >= winEnd) break;
      if (block.start - cursor >= durationMs) {
        const startsAt = new Date(cursor).toISOString();
        const endsAt = new Date(block.start).toISOString();
        slots.push({
          startsAt,
          endsAt,
          durationMinutes: Math.floor((block.start - cursor) / 60_000),
          label: `${formatDateTimeInZone(startsAt, tz)} – ${formatTimeInZone(endsAt, tz)}`,
        });
        if (slots.length >= limit) break;
      }
      cursor = Math.max(cursor, block.end);
    }
    if (slots.length < limit && winEnd - cursor >= durationMs) {
      const startsAt = new Date(cursor).toISOString();
      const endsAt = new Date(winEnd).toISOString();
      slots.push({
        startsAt,
        endsAt,
        durationMinutes: Math.floor((winEnd - cursor) / 60_000),
        label: `${formatDateTimeInZone(startsAt, tz)} – ${formatTimeInZone(endsAt, tz)}`,
      });
    }
  }
  return slots;
}

/** Briefing calendar section: today's events + due/overdue reminders + conflicts (snooze & TZ aware). */
export function calendarBriefingSection(
  service: CalendarService,
  userId: string,
  now: Date = new Date(),
  opts?: { timeZone?: string }
): BriefingSection & { needsUser: string[]; conflicts?: CalendarConflict[] } {
  const tz = resolveTimeZone(opts?.timeZone);
  const { dayStart, dayEnd } = getDayBoundsForTimeZone(now, tz);
  const events = service.listEvents(userId, {
    from: dayStart.toISOString(),
    to: dayEnd.toISOString(),
    limit: 20,
  });
  const conflicts = detectCalendarConflicts(events);
  const pending = service.listReminders(userId, { status: 'pending', limit: 50 });
  const nowMs = now.getTime();
  const due = pending.filter((r) => {
    if (r.snoozedUntil && Date.parse(r.snoozedUntil) > nowMs) return false;
    return Date.parse(r.dueAt) <= dayEnd.getTime();
  });
  const conflictItems = conflicts.map(
    (c) => `Conflict: ${c.eventA.title} overlaps ${c.eventB.title} (${c.overlapMinutes}m)`
  );
  const items = [
    ...conflictItems,
    ...events.map(
      (e) =>
        `Today: ${e.title} at ${formatTimeInZone(e.startsAt, tz)}${e.location ? ` (${e.location})` : ''}`
    ),
    ...due.map((r) => `Reminder due: ${r.title} (${formatDateTimeInZone(r.dueAt, tz)})`),
  ].slice(0, 10);
  const baseHeadline =
    events.length === 0 && due.length === 0
      ? 'Calendar: nothing scheduled today and no reminders due.'
      : `Calendar: ${events.length} event${events.length === 1 ? '' : 's'} today, ${due.length} reminder${due.length === 1 ? '' : 's'} due.`;
  const headline =
    conflicts.length > 0
      ? `${baseHeadline.slice(0, -1)}, ${conflicts.length} conflict${conflicts.length === 1 ? '' : 's'}.`
      : baseHeadline;
  const needsUser = [
    ...conflicts.map((c) => `Calendar conflict: ${c.eventA.title} overlaps ${c.eventB.title}.`),
    ...due.map((r) => `Reminder due: ${r.title}.`),
  ].slice(0, 10);
  return {
    id: 'calendar',
    status: 'ok',
    headline,
    items,
    needsUser,
    ...(conflicts.length > 0 ? { conflicts } : {}),
  };
}
