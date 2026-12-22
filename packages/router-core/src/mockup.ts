/**
 * Designer mockup (built out from the Phase 4 stub): a validated
 * layout spec rendered to escaped, self-contained HTML (inline CSS,
 * no external references, no scripts). Injection-shaped input
 * (script/iframe tags, event handlers, javascript: URLs) is rejected
 * at validation; everything rendered is HTML-escaped regardless.
 */
export interface MockupSection {
  heading: string;
  body?: string;
  items?: string[];
  kind?: 'hero' | 'features' | 'pricing' | 'footer' | 'section';
}
export interface MockupSpec {
  title: string;
  subtitle?: string;
  sections: MockupSection[];
  accent?: string;
}
export interface Mockup {
  id: string; userId: string; title: string; spec: MockupSpec; html: string;
  status: 'pending' | 'accepted' | 'rejected';
  createdAt: string; updatedAt: string;
}
export class MockupError extends Error {
  readonly code: 'invalid_input' | 'not_found';
  constructor(code: 'invalid_input' | 'not_found', message: string) {
    super(message); this.name = 'MockupError'; this.code = code;
  }
}

/** Designer gate: `*`, or BOTH mockup scope and persona:designer. */
export function hasMockupScopes(scopes?: string[]): boolean {
  const n = (scopes ?? []).map((s) => s.trim().toLowerCase());
  if (n.includes('*')) return true;
  return n.includes('mockup') && n.includes('persona:designer');
}

const INJECTION = /<\s*\/?\s*(script|iframe|object|embed|form|svg|math|link|meta|base)\b|javascript\s*:|data\s*:\s*text\/html|\bon[a-z]+\s*=/i;

function cleanText(v: unknown, field: string, max: number, required = false): string | undefined {
  if (v === undefined || v === null || String(v).trim() === '') {
    if (required) throw new MockupError('invalid_input', `${field} is required.`);
    return undefined;
  }
  const t = String(v).trim();
  if (t.length > max) throw new MockupError('invalid_input', `${field} exceeds ${max} chars.`);
  if (INJECTION.test(t)) throw new MockupError('invalid_input', `${field} contains markup/script content, which mockups reject.`);
  return t;
}

export function validateMockupSpec(input: any): MockupSpec {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new MockupError('invalid_input', 'mockup spec must be an object.');
  }
  const title = cleanText(input.title, 'title', 200, true) as string;
  const subtitle = cleanText(input.subtitle, 'subtitle', 300);
  let accent: string | undefined;
  if (input.accent !== undefined) {
    const a = String(input.accent).trim();
    if (!/^#[0-9a-fA-F]{3,8}$/.test(a)) throw new MockupError('invalid_input', 'accent must be a hex color like #3366ff.');
    accent = a;
  }
  if (!Array.isArray(input.sections) || input.sections.length === 0 || input.sections.length > 12) {
    throw new MockupError('invalid_input', 'sections must be an array of 1-12 sections.');
  }
  const kinds = new Set(['hero', 'features', 'pricing', 'footer', 'section']);
  const sections: MockupSection[] = input.sections.map((raw: any, i: number) => {
    if (!raw || typeof raw !== 'object') throw new MockupError('invalid_input', `sections[${i}] must be an object.`);
    const kind = raw.kind === undefined ? 'section' : String(raw.kind);
    if (!kinds.has(kind)) throw new MockupError('invalid_input', `sections[${i}].kind is not supported.`);
    let items: string[] | undefined;
    if (raw.items !== undefined) {
      if (!Array.isArray(raw.items) || raw.items.length > 20) {
        throw new MockupError('invalid_input', `sections[${i}].items must be an array of at most 20 strings.`);
      }
      items = raw.items.map((item: unknown, j: number) =>
        cleanText(item, `sections[${i}].items[${j}]`, 300, true) as string);
    }
    return {
      heading: cleanText(raw.heading, `sections[${i}].heading`, 200, true) as string,
      ...(cleanText(raw.body, `sections[${i}].body`, 2000) ? { body: cleanText(raw.body, `sections[${i}].body`, 2000) } : {}),
      ...(items ? { items } : {}),
      kind: kind as MockupSection['kind'],
    };
  });
  return { title, ...(subtitle ? { subtitle } : {}), sections, ...(accent ? { accent } : {}) };
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Render a validated spec to escaped, self-contained HTML. */
export function renderMockupHtml(spec: MockupSpec): string {
  const accent = spec.accent ?? '#3366ff';
  const sections = spec.sections.map((s) => {
    const items = s.items?.length
      ? `<ul>${s.items.map((i) => `<li>${escapeHtml(i)}</li>`).join('')}</ul>`
      : '';
    const body = s.body ? `<p>${escapeHtml(s.body)}</p>` : '';
    return `<section class="kind-${s.kind ?? 'section'}"><h2>${escapeHtml(s.heading)}</h2>${body}${items}</section>`;
  }).join('\n');
  return [
    '<!DOCTYPE html>',
    '<html lang="en"><head><meta charset="utf-8">',
    `<title>${escapeHtml(spec.title)}</title>`,
    `<style>body{font-family:system-ui,sans-serif;margin:0;color:#111}header{background:${accent};color:#fff;padding:3rem 2rem}section{padding:2rem;max-width:56rem;margin:auto}h1{margin:0}ul{line-height:1.7}</style>`,
    '</head><body>',
    `<header><h1>${escapeHtml(spec.title)}</h1>${spec.subtitle ? `<p>${escapeHtml(spec.subtitle)}</p>` : ''}</header>`,
    sections,
    '</body></html>',
  ].join('\n');
}

export interface MockupDb {
  exec(sql: string): void;
  prepare(sql: string): { all(...p: any[]): any[]; get(...p: any[]): any; run(...p: any[]): any };
}
export const MOCKUP_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS mockups (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL DEFAULT 'default',
    title TEXT NOT NULL, spec_json TEXT NOT NULL, html TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_mockups_user_updated ON mockups(user_id, updated_at DESC);
`;
export interface MockupStore {
  put(m: Mockup): void;
  get(id: string): Mockup | null;
  list(userId: string, limit: number): Mockup[];
}
export function createInMemoryMockupStore(): MockupStore {
  const rows = new Map<string, Mockup>();
  return {
    put: (m) => { rows.set(m.id, { ...m, spec: JSON.parse(JSON.stringify(m.spec)) }); },
    get: (id) => { const m = rows.get(id); return m ? { ...m } : null; },
    list: (userId, limit) => [...rows.values()].filter((m) => m.userId === userId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit).map((m) => ({ ...m })),
  };
}
export function createDbMockupStore(db: MockupDb): MockupStore {
  let ensured = false;
  const ensure = () => { if (!ensured) { db.exec(MOCKUP_TABLE_SQL); ensured = true; } };
  const rowTo = (row: any): Mockup => ({
    id: String(row.id), userId: String(row.user_id || 'default'), title: String(row.title),
    spec: JSON.parse(String(row.spec_json)), html: String(row.html),
    status: row.status === 'accepted' || row.status === 'rejected' ? row.status : 'pending',
    createdAt: String(row.created_at), updatedAt: String(row.updated_at),
  });
  return {
    put(m) {
      ensure();
      db.prepare(`INSERT INTO mockups (id,user_id,title,spec_json,html,status,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status, updated_at=excluded.updated_at`)
        .run(m.id, m.userId, m.title, JSON.stringify(m.spec), m.html, m.status, m.createdAt, m.updatedAt);
    },
    get(id) { ensure(); const r = db.prepare('SELECT * FROM mockups WHERE id=?').get(id); return r ? rowTo(r) : null; },
    list(userId, limit) {
      ensure();
      return db.prepare('SELECT * FROM mockups WHERE user_id=? ORDER BY updated_at DESC LIMIT ?')
        .all(userId, Math.max(1, Math.min(100, Math.floor(limit) || 20))).map(rowTo);
    },
  };
}

export interface MockupService {
  createMockup(userId: string, input: unknown): Mockup;
  getMockup(userId: string, id: string): Mockup;
  listMockups(userId: string, limit?: number): Mockup[];
  decideMockup(userId: string, id: string, decision: 'accepted' | 'rejected'): Promise<Mockup>;
}

export function createMockupService(deps: {
  store?: MockupStore;
  now?: () => Date;
  /** Designer preference memory hook (accept/reject), best-effort. */
  recordPreference?: (input: { userId: string; kind: 'preference' | 'rejection'; subject: string; detail: string }) => Promise<unknown>;
} = {}): MockupService {
  const store = deps.store ?? createInMemoryMockupStore();
  const nowIso = () => (deps.now ? deps.now() : new Date()).toISOString();
  const owned = (userId: string, id: string) => {
    const m = store.get(id);
    if (!m || m.userId !== userId) throw new MockupError('not_found', `No mockup ${id}.`);
    return m;
  };
  return {
    createMockup(userId, input) {
      const spec = validateMockupSpec(input);
      const now = nowIso();
      const mockup: Mockup = {
        id: `mock_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`,
        userId, title: spec.title, spec, html: renderMockupHtml(spec),
        status: 'pending', createdAt: now, updatedAt: now,
      };
      store.put(mockup);
      return mockup;
    },
    getMockup: owned,
    listMockups: (userId, limit = 20) => store.list(userId, limit),
    async decideMockup(userId, id, decision) {
      if (decision !== 'accepted' && decision !== 'rejected') {
        throw new MockupError('invalid_input', "decision must be 'accepted' or 'rejected'.");
      }
      const mockup = { ...owned(userId, id), status: decision, updatedAt: nowIso() };
      store.put(mockup);
      if (deps.recordPreference) {
        try {
          await deps.recordPreference({
            userId,
            kind: decision === 'accepted' ? 'preference' : 'rejection',
            subject: `mockup ${mockup.title}`,
            detail: `Mockup "${mockup.title}" was ${decision}.`,
          });
        } catch { /* preference memory is best-effort */ }
      }
      return mockup;
    },
  };
}
