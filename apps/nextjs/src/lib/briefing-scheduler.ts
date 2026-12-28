import {
  getDb,
  recordAuditEvent,
  runBriefingSchedulerTick,
  startBriefingScheduler,
  type Briefing,
  type BriefingTickResult,
  type BriefingsConfig,
  type ConnectorFetch,
} from '@eluvixos/router-core';
import { getConfig } from '@/lib/router';
import { setLastReportAt } from '@eluvixos/router-core';
import {
  composeSecretaryBriefing,
  SCHEDULED_BRIEFING_SCOPES,
} from '@/lib/secretary-briefing';

/**
 * Scheduled briefing daemon wiring (Phase 1c).
 *
 * `startBriefingScheduler` (router-core) previously had zero callers:
 * briefings were pull-only. `ensureBriefingSchedulerStarted` is now
 * called once from `src/instrumentation.ts` `register()` (Next.js
 * server startup, Node runtime only). Singleton-guarded on
 * globalThis so dev HMR / double-register cannot double-schedule;
 * delivery dedupe is the existing `briefing_deliveries` table keyed
 * by (userId, slot, timezone), so restarts cannot re-deliver a slot.
 *
 * Disable with `ELUVIX_BRIEFING_SCHEDULER=off` (tests, one-shot
 * tooling). The interval always ticks but each tick re-reads config:
 * `briefings.enabled + briefings.schedulerEnabled + webhookUrl`
 * gate actual delivery, so enabling the scheduler in config takes
 * effect without a restart.
 */

const SINGLETON_KEY = Symbol.for('eluvix.briefingScheduler');

interface SchedulerSingleton {
  stop: () => void;
  startedAt: string;
}

export function briefingSchedulerEnvDisabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const raw = (env.ELUVIX_BRIEFING_SCHEDULER ?? '').trim().toLowerCase();
  return raw === 'off' || raw === 'false' || raw === '0' || raw === 'disabled';
}

/**
 * One scheduler tick: compose via the shared briefing path (manifest
 * + projects packets + debrief footer) and deliver the signed
 * webhook, deduped by slot. Injectable deps for tests.
 */
export async function runSecretaryBriefingSchedulerTick(deps: {
  config?: BriefingsConfig;
  db?: ReturnType<typeof getDb>;
  compose?: (userId: string) => Promise<Briefing>;
  fetchImpl?: ConnectorFetch;
  now?: Date;
  audit?: boolean;
} = {}): Promise<BriefingTickResult> {
  const config = deps.config ?? ((getConfig() as any)?.briefings as BriefingsConfig | undefined) ?? {};
  let composed: Briefing | null = null;
  const result = await runBriefingSchedulerTick({
    db: deps.db ?? getDb(),
    config,
    now: deps.now,
    fetchImpl: deps.fetchImpl,
    compose:
      deps.compose ??
      (async (userId: string) => {
        // Peek: do not advance the last-report timestamp during
        // composition. A failed webhook must not consume changes
        // the user never received; commit only after delivery.
        const { briefing } = await composeSecretaryBriefing({
          userId,
          scopes: SCHEDULED_BRIEFING_SCOPES,
          via: 'scheduler',
          peek: true,
          captureEpisodic: true,
          now: deps.now,
        });
        composed = briefing;
        return briefing;
      }),
  });
  if (result.delivered && composed) {
    const userId = (config.userId || 'default').trim() || 'default';
    setLastReportAt(userId, (composed as Briefing).generatedAt);
  }
  if (!result.skipped && deps.audit !== false) {
    try {
      recordAuditEvent({
        actorId: (config.userId || 'default').trim() || 'default',
        actorRole: 'secretary',
        action: result.delivered
          ? 'secretary.briefing.delivered'
          : 'secretary.briefing.delivery_failed',
        resourceType: 'secretary-briefing',
        resourceId: result.slotKey ?? null,
        details: {
          slotKey: result.slotKey ?? null,
          delivered: result.delivered === true,
          ...(result.status !== undefined ? { status: result.status } : {}),
          ...(result.reason ? { reason: result.reason } : {}),
        },
      });
    } catch (err) {
      console.error('[Secretary] briefing delivery audit failed:', err);
    }
  }
  return result;
}

export function ensureBriefingSchedulerStarted(deps: {
  env?: NodeJS.ProcessEnv;
  intervalMs?: number;
  tick?: () => Promise<unknown>;
} = {}): { started: boolean; reason: string } {
  const env = deps.env ?? process.env;
  if (briefingSchedulerEnvDisabled(env)) {
    return { started: false, reason: 'env_disabled' };
  }
  if (env.NEXT_PHASE === 'phase-production-build') {
    return { started: false, reason: 'build_phase' };
  }
  const globalRef = globalThis as Record<symbol, unknown>;
  if (globalRef[SINGLETON_KEY]) {
    return { started: false, reason: 'already_started' };
  }
  const tick =
    deps.tick ??
    (async () => {
      const result = await runSecretaryBriefingSchedulerTick();
      if (!result.skipped) {
        console.log(
          `[Secretary] briefing scheduler tick: slot=${result.slotKey} delivered=${result.delivered}` +
            (result.reason ? ` reason=${result.reason}` : '')
        );
      }
      return result;
    });
  const handle = startBriefingScheduler({ tick, intervalMs: deps.intervalMs });
  const singleton: SchedulerSingleton = {
    stop: handle.stop,
    startedAt: new Date().toISOString(),
  };
  globalRef[SINGLETON_KEY] = singleton;
  // Catch a slot that fell due during startup/downtime (the tick's
  // 15-minute window + delivery dedupe make this safe).
  const kick = setTimeout(() => {
    // Same in-flight guard as interval ticks (tickNow), never the
    // raw tick: a slow startup composition cannot double-deliver.
    void handle
      .tickNow()
      .catch((err) =>
        console.error('[Secretary] briefing scheduler startup tick failed:', err)
      );
  }, 5_000);
  if (typeof kick.unref === 'function') kick.unref();
  console.log('[Secretary] briefing scheduler started (config-gated per tick).');
  return { started: true, reason: 'started' };
}

/** Test hook: stop and clear the singleton. */
export function stopBriefingSchedulerForTests(): void {
  const globalRef = globalThis as Record<symbol, unknown>;
  const singleton = globalRef[SINGLETON_KEY] as SchedulerSingleton | undefined;
  singleton?.stop();
  delete globalRef[SINGLETON_KEY];
}
