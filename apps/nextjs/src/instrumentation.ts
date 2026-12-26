/**
 * Next.js server startup hook (Phase 1c).
 *
 * `register()` runs once when the Next.js server starts (including
 * the custom `server.mjs` dual-protocol server, via `app.prepare()`).
 * It starts the secretary briefing scheduler daemon: idempotent
 * scheduled briefings (signed webhook, slot-deduped) composed through
 * the same path as `GET /api/v1/briefing`.
 *
 * Node runtime only — the scheduler touches SQLite and config on
 * disk. Disable with `ELUVIX_BRIEFING_SCHEDULER=off`.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { ensureBriefingSchedulerStarted } = await import(
    '@/lib/briefing-scheduler'
  );
  ensureBriefingSchedulerStarted();
}
