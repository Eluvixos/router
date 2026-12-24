/**
 * Secretary memory schema (Phase 1b) — DDL shared by db.ts initSchema
 * and the memory core's ensure step (so a caller-supplied SQLite handle
 * gets the same tables). Ownership/RLS-shaped: every row carries
 * owner_id + scope, and every query in memory-core predicates on both,
 * so a future Supabase-or-further substrate can enforce the identical
 * predicate in the database. Builtin SQLite is the Phase 1b store.
 */
export interface MemorySchemaDb {
  exec(sql: string): void;
  prepare(sql: string): {
    all(...params: any[]): any[];
    get(...params: any[]): any;
    run(...params: any[]): any;
  };
}

export const SECRETARY_MEMORY_TABLES_SQL = `
    CREATE TABLE IF NOT EXISTS secretary_episodic (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      manifest_id TEXT,
      source TEXT NOT NULL,
      sensitivity TEXT NOT NULL DEFAULT 'personal',
      text TEXT NOT NULL,
      metadata_json TEXT,
      captured_at TEXT NOT NULL,
      legacy_id TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_secretary_episodic_owner_scope
      ON secretary_episodic(owner_id, scope, captured_at DESC);
    CREATE TABLE IF NOT EXISTS secretary_semantic (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      subject TEXT NOT NULL,
      predicate TEXT NOT NULL,
      object TEXT NOT NULL,
      confidence REAL NOT NULL DEFAULT 0.5,
      evidence_ids_json TEXT NOT NULL DEFAULT '[]',
      sensitive_category TEXT,
      status TEXT NOT NULL DEFAULT 'candidate',
      first_seen TEXT NOT NULL,
      last_seen TEXT NOT NULL,
      validity_from TEXT,
      validity_to TEXT,
      decided_at TEXT,
      decided_channel TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_secretary_semantic_owner_scope
      ON secretary_semantic(owner_id, scope, status, subject, predicate);
    CREATE TABLE IF NOT EXISTS secretary_procedural (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      rule_key TEXT NOT NULL,
      rule_text TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'candidate',
      evidence_ids_json TEXT NOT NULL DEFAULT '[]',
      conflict_with TEXT,
      created_at TEXT NOT NULL,
      decided_at TEXT,
      decided_channel TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_secretary_procedural_owner_scope
      ON secretary_procedural(owner_id, scope, status, rule_key);
    CREATE TABLE IF NOT EXISTS secretary_debrief (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      kind TEXT NOT NULL,
      evidence_ids_json TEXT NOT NULL DEFAULT '[]',
      question TEXT NOT NULL,
      proposed_guess TEXT,
      semantic_json TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      scheduled_for TEXT,
      dedupe_key TEXT,
      created_at TEXT NOT NULL,
      resolved_at TEXT,
      resolution TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_secretary_debrief_owner_scope
      ON secretary_debrief(owner_id, scope, status, scheduled_for);
    CREATE TABLE IF NOT EXISTS secretary_memory_embeddings (
      episodic_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      dimension INTEGER NOT NULL,
      vector_json TEXT NOT NULL,
      PRIMARY KEY (episodic_id, provider_id)
    );
`;

/** FTS5 index over episodic text; maintained by memory-core writes. */
export const SECRETARY_MEMORY_FTS_SQL = `
    CREATE VIRTUAL TABLE IF NOT EXISTS secretary_episodic_fts USING fts5(
      episodic_id UNINDEXED,
      owner_id UNINDEXED,
      scope UNINDEXED,
      text
    );
`;

export function ensureSecretaryMemorySchema(db: MemorySchemaDb): { fts5: boolean } {
  db.exec(SECRETARY_MEMORY_TABLES_SQL);
  // Migration for stores created before legacy_id linkage: episodic
  // copies of REST/MCP memory notes carry the legacy memory_items id
  // so a legacy delete removes exactly its own copy.
  try {
    const cols = db.prepare('PRAGMA table_info(secretary_episodic)').all() as Array<{ name: string }>;
    if (cols.length > 0 && !cols.some((c) => c.name === 'legacy_id')) {
      db.exec('ALTER TABLE secretary_episodic ADD COLUMN legacy_id TEXT');
    }
    // Index only after the column exists (earlier Phase 1b DBs lack it;
    // creating the index in the table DDL would throw before ALTER).
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_secretary_episodic_legacy ON secretary_episodic(owner_id, legacy_id)'
    );
  } catch { /* fresh schema above already carries the column */ }
  try {
    db.exec(SECRETARY_MEMORY_FTS_SQL);
    return { fts5: true };
  } catch {
    // A SQLite build without FTS5 must not break boot: retrieval falls
    // back to token-overlap scoring in memory-core (labelled in docs).
    return { fts5: false };
  }
}

export function secretaryMemoryFtsAvailable(db: MemorySchemaDb): boolean {
  try {
    const row = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='secretary_episodic_fts'"
      )
      .get() as { name?: string } | undefined;
    return Boolean(row?.name);
  } catch {
    return false;
  }
}
