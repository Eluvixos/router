/**
 * Secretary calendar + reminders (built out from the Phase 4 stub).
 * Store pattern mirrors delegation.ts: injected structural DB handle,
 * idempotent table creation, in-memory fallback for tests/degraded mode.
 * Records are owned by userId; cross-user reads read as not_found.
 */
import type { BriefingSection } from './briefings.js';

export interface CalendarEvent {
  id: string; userId: string; title: string;
  startsAt: string; endsAt?: string; location?: string; notes?: string;
  createdAt: string; updatedAt: string;
}
export interface Reminder {
  id: string; userId: string; title: string; dueAt: string;
  status: 'pending' | 'done'; createdAt: string; updatedAt: string;
}
export class CalendarError extends Error {
  readonly code: 'invalid_input' | 'not_found';
  constructor(code: 'invalid_input' | 'not_found', message: string) {
    super(message); this.name = 'CalendarError'; this.code = code;
  }
}

/** Secretary gate: `*`, or BOTH the feature scope and persona:secretary. */
export function hasSecretaryFeatureScopes(scopes: string[] | undefined, feature: 'calendar' | 'reminders'): boolean {
  const n = (scopes ?? []).map((s) => s.trim().toLowerCase());
  if (n.includes('*')) return true;
  return n.includes(feature) && n.includes('persona:secretary');
}

function cleanTitle(v: unknown): string {
  const t = typeof v === 'string' ? v.trim() : '';
  if (!t || t.length > 300) throw new CalendarError('invalid_input', 'title is required (max 300 chars).');
  return t;
}
function cleanDate(v: unknown, field: string): string {
  const ms = typeof v === 'string' ? Date.parse(v) : NaN;
  if (!Number.isFinite(ms)) throw new CalendarError('invalid_input', `${field} must be a parseable date/time.`);
  return new Date(ms).toISOString();
}
function cleanOptional(v: unknown, max = 2000): string | undefined {
  if (v === undefined || v === null || String(v).trim() === '') return undefined;
  const t = String(v).trim();
  if (t.length > max) throw new CalendarError('invalid_input', `field exceeds ${max} chars.`);
  return t;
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
    location TEXT, notes TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_calendar_events_user_start ON calendar_events(user_id, starts_at);
  CREATE TABLE IF NOT EXISTS reminders (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL DEFAULT 'default',
    title TEXT NOT NULL, due_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_reminders_user_due ON reminders(user_id, status, due_at);
`;

export interface CalendarStore {
  putEvent(e: CalendarEvent): void;
  getEvent(id: string): CalendarEvent | null;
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
    putEvent: (e) => { events.set(e.id, { ...e }); },
    getEvent: (id) => { const e = events.get(id); return e ? { ...e } : null; },
    listEvents: (userId, from, to, limit) => [...events.values()]
      .filter((e) => e.userId === userId && e.startsAt >= from && e.startsAt <= to)
      .sort((a, b) => a.startsAt.localeCompare(b.startsAt)).slice(0, limit).map((e) => ({ ...e })),
    deleteEvent: (id) => events.delete(id),
    putReminder: (r) => { reminders.set(r.id, { ...r }); },
    getReminder: (id) => { const r = reminders.get(id); return r ? { ...r } : null; },
    listReminders: (userId, status, limit) => [...reminders.values()]
      .filter((r) => r.userId === userId && (!status || r.status === status))
      .sort((a, b) => a.dueAt.localeCompare(b.dueAt)).slice(0, limit).map((r) => ({ ...r })),
    deleteReminder: (id) => reminders.delete(id),
  };
}

export function createDbCalendarStore(db: CalendarDb): CalendarStore {
  let ensured = false;
  const ensure = () => { if (!ensured) { db.exec(CALENDAR_TABLE_SQL); ensured = true; } };
  const rowEvent = (row: any): CalendarEvent => ({
    id: String(row.id), userId: String(row.user_id || 'default'), title: String(row.title),
    startsAt: String(row.starts_at),
    ...(row.ends_at ? { endsAt: String(row.ends_at) } : {}),
    ...(row.location ? { location: String(row.location) } : {}),
    ...(row.notes ? { notes: String(row.notes) } : {}),
    createdAt: String(row.created_at), updatedAt: String(row.updated_at),
  });
  const rowReminder = (row: any): Reminder => ({
    id: String(row.id), userId: String(row.user_id || 'default'), title: String(row.title),
    dueAt: String(row.due_at), status: row.status === 'done' ? 'done' : 'pending',
    createdAt: String(row.created_at), updatedAt: String(row.updated_at),
  });
  const clamp = (limit: number) => Math.max(1, Math.min(200, Math.floor(limit) || 50));
  return {
    putEvent(e) {
      ensure();
      db.prepare(`INSERT INTO calendar_events (id,user_id,title,starts_at,ends_at,location,notes,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title, starts_at=excluded.starts_at,
        ends_at=excluded.ends_at, location=excluded.location, notes=excluded.notes, updated_at=excluded.updated_at`)
        .run(e.id, e.userId, e.title, e.startsAt, e.endsAt ?? null, e.location ?? null, e.notes ?? null, e.createdAt, e.updatedAt);
    },
    getEvent(id) { ensure(); const r = db.prepare('SELECT * FROM calendar_events WHERE id=?').get(id); return r ? rowEvent(r) : null; },
    listEvents(userId, from, to, limit) {
      ensure();
      return db.prepare('SELECT * FROM calendar_events WHERE user_id=? AND starts_at>=? AND starts_at<=? ORDER BY starts_at ASC LIMIT ?')
        .all(userId, from, to, clamp(limit)).map(rowEvent);
    },
    deleteEvent(id) { ensure(); return Number(db.prepare('DELETE FROM calendar_events WHERE id=?').run(id)?.changes || 0) > 0; },
    putReminder(r) {
      ensure();
      db.prepare(`INSERT INTO reminders (id,user_id,title,due_at,status,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title, due_at=excluded.due_at,
        status=excluded.status, updated_at=excluded.updated_at`)
        .run(r.id, r.userId, r.title, r.dueAt, r.status, r.createdAt, r.updatedAt);
    },
    getReminder(id) { ensure(); const r = db.prepare('SELECT * FROM reminders WHERE id=?').get(id); return r ? rowReminder(r) : null; },
    listReminders(userId, status, limit) {
      ensure();
      const rows = status
        ? db.prepare('SELECT * FROM reminders WHERE user_id=? AND status=? ORDER BY due_at ASC LIMIT ?').all(userId, status, clamp(limit))
        : db.prepare('SELECT * FROM reminders WHERE user_id=? ORDER BY due_at ASC LIMIT ?').all(userId, clamp(limit));
      return rows.map(rowReminder);
    },
    deleteReminder(id) { ensure(); return Number(db.prepare('DELETE FROM reminders WHERE id=?').run(id)?.changes || 0) > 0; },
  };
}

export interface CalendarService {
  createEvent(userId: string, input: any): CalendarEvent;
  listEvents(userId: string, opts?: { from?: string; to?: string; limit?: number }): CalendarEvent[];
  getEvent(userId: string, id: string): CalendarEvent;
  updateEvent(userId: string, id: string, input: any): CalendarEvent;
  deleteEvent(userId: string, id: string): void;
  createReminder(userId: string, input: any): Reminder;
  listReminders(userId: string, opts?: { status?: string; limit?: number }): Reminder[];
  getReminder(userId: string, id: string): Reminder;
  updateReminder(userId: string, id: string, input: any): Reminder;
  deleteReminder(userId: string, id: string): void;
}

export function createCalendarService(deps: { store?: CalendarStore; now?: () => Date } = {}): CalendarService {
  const store = deps.store ?? createInMemoryCalendarStore();
  const nowIso = () => (deps.now ? deps.now() : new Date()).toISOString();
  const ownedEvent = (userId: string, id: string) => {
    const e = store.getEvent(id);
    if (!e || e.userId !== userId) throw new CalendarError('not_found', `No calendar event ${id}.`);
    return e;
  };
  const ownedReminder = (userId: string, id: string) => {
    const r = store.getReminder(id);
    if (!r || r.userId !== userId) throw new CalendarError('not_found', `No reminder ${id}.`);
    return r;
  };
  const buildEvent = (userId: string, input: any, base?: CalendarEvent): CalendarEvent => {
    const startsAt = cleanDate(input?.startsAt ?? base?.startsAt, 'startsAt');
    const endsAt = input?.endsAt !== undefined
      ? (input.endsAt === null ? undefined : cleanDate(input.endsAt, 'endsAt'))
      : base?.endsAt;
    if (endsAt && endsAt <= startsAt) throw new CalendarError('invalid_input', 'endsAt must be after startsAt.');
    const now = nowIso();
    return {
      id: base?.id ?? newId('cal'), userId,
      title: cleanTitle(input?.title ?? base?.title), startsAt,
      ...(endsAt ? { endsAt } : {}),
      ...(cleanOptional(input?.location ?? base?.location, 300) ? { location: cleanOptional(input?.location ?? base?.location, 300) } : {}),
      ...(cleanOptional(input?.notes ?? base?.notes) ? { notes: cleanOptional(input?.notes ?? base?.notes) } : {}),
      createdAt: base?.createdAt ?? now, updatedAt: now,
    };
  };
  const buildReminder = (userId: string, input: any, base?: Reminder): Reminder => {
    const status = input?.status ?? base?.status ?? 'pending';
    if (status !== 'pending' && status !== 'done') throw new CalendarError('invalid_input', "status must be 'pending' or 'done'.");
    const now = nowIso();
    return {
      id: base?.id ?? newId('rem'), userId,
      title: cleanTitle(input?.title ?? base?.title),
      dueAt: cleanDate(input?.dueAt ?? base?.dueAt, 'dueAt'),
      status, createdAt: base?.createdAt ?? now, updatedAt: now,
    };
  };
  return {
    createEvent(userId, input) { const e = buildEvent(userId, input); store.putEvent(e); return e; },
    listEvents(userId, opts) {
      const from = opts?.from ? cleanDate(opts.from, 'from') : '0000-01-01T00:00:00.000Z';
      const to = opts?.to ? cleanDate(opts.to, 'to') : '9999-12-31T23:59:59.999Z';
      return store.listEvents(userId, from, to, opts?.limit ?? 50);
    },
    getEvent: ownedEvent,
    updateEvent(userId, id, input) { const e = buildEvent(userId, input, ownedEvent(userId, id)); store.putEvent(e); return e; },
    deleteEvent(userId, id) { ownedEvent(userId, id); store.deleteEvent(id); },
    createReminder(userId, input) { const r = buildReminder(userId, input); store.putReminder(r); return r; },
    listReminders(userId, opts) {
      if (opts?.status && opts.status !== 'pending' && opts.status !== 'done') {
        throw new CalendarError('invalid_input', "status must be 'pending' or 'done'.");
      }
      return store.listReminders(userId, opts?.status, opts?.limit ?? 50);
    },
    getReminder: ownedReminder,
    updateReminder(userId, id, input) { const r = buildReminder(userId, input, ownedReminder(userId, id)); store.putReminder(r); return r; },
    deleteReminder(userId, id) { ownedReminder(userId, id); store.deleteReminder(id); },
  };
}

/** Briefing calendar section: today's events + due/overdue reminders. */
export function calendarBriefingSection(
  service: CalendarService, userId: string, now: Date = new Date()
): BriefingSection & { needsUser: string[] } {
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const dayEnd = new Date(dayStart.getTime() + 86_400_000 - 1);
  const events = service.listEvents(userId, { from: dayStart.toISOString(), to: dayEnd.toISOString(), limit: 20 });
  const pending = service.listReminders(userId, { status: 'pending', limit: 50 });
  const due = pending.filter((r) => Date.parse(r.dueAt) <= dayEnd.getTime());
  const items = [
    ...events.map((e) => `Today: ${e.title} at ${e.startsAt.slice(11, 16)} UTC${e.location ? ` (${e.location})` : ''}`),
    ...due.map((r) => `Reminder due: ${r.title} (${r.dueAt.slice(0, 16).replace('T', ' ')} UTC)`),
  ].slice(0, 10);
  const headline = events.length === 0 && due.length === 0
    ? 'Calendar: nothing scheduled today and no reminders due.'
    : `Calendar: ${events.length} event${events.length === 1 ? '' : 's'} today, ${due.length} reminder${due.length === 1 ? '' : 's'} due.`;
  return {
    id: 'calendar', status: 'ok', headline, items,
    needsUser: due.map((r) => `Reminder due: ${r.title}.`).slice(0, 10),
  };
}
