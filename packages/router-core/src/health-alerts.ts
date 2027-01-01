/**
 * Health evaluation + alerting hook (observability track).
 *
 * Before this, /api/health always reported status:"ok" with HTTP 200
 * even when the router/Billama probes failed, the chart set NTFY_URL
 * that nothing read, and dispatchAlertWebhooks was never called from
 * the brain. This module is the shared evaluation + transition-only
 * alert dispatch; routes stay thin.
 *
 * Alert destinations (operator-chosen, none hard-coded):
 * - Registered alert webhooks (dispatchAlertWebhooks, HMAC-signed)
 *   subscribed to 'health.degraded' / 'health.recovered' / '*'.
 * - Direct ntfy publish when NTFY_URL and ELUVIX_ALERT_NTFY_TOPIC
 *   are both set (the chart already injects NTFY_URL in-cluster).
 * No destination configured = no-op, reported honestly in the result.
 */
import { dispatchAlertWebhooks } from './webhooks.js';
import { fetchWithPinnedDnsAndRedirects } from './pinned-fetch.js';

export interface HealthEvaluation {
  status: 'ok' | 'degraded';
  degradedReasons: string[];
  checks: {
    router: boolean;
    /** null = not configured (not a degradation). */
    billama: boolean | null;
  };
}

export function evaluateHealth(input: {
  routerOk: boolean;
  billamaConfigured: boolean;
  billamaOk: boolean;
}): HealthEvaluation {
  const degradedReasons: string[] = [];
  if (!input.routerOk) degradedReasons.push('router_unreachable');
  if (input.billamaConfigured && !input.billamaOk) {
    degradedReasons.push('billama_unreachable');
  }
  return {
    status: degradedReasons.length ? 'degraded' : 'ok',
    degradedReasons,
    checks: {
      router: input.routerOk,
      billama: input.billamaConfigured ? input.billamaOk : null,
    },
  };
}

export function formatPrometheusMetrics(input: {
  evaluation: HealthEvaluation;
  uptimeSeconds: number;
  version: string;
}): string {
  const gauge = (name: string, help: string, value: number) =>
    `# HELP ${name} ${help}\n# TYPE ${name} gauge\n${name} ${value}\n`;
  const version = input.version.replace(/[^A-Za-z0-9._-]/g, '_');
  return [
    gauge('eluvix_up', 'Brain process is up (1).', 1),
    gauge(
      'eluvix_health_degraded',
      '1 when a critical dependency check is failing.',
      input.evaluation.status === 'degraded' ? 1 : 0
    ),
    gauge('eluvix_router_up', 'Router health probe result.', input.evaluation.checks.router ? 1 : 0),
    ...(input.evaluation.checks.billama === null
      ? []
      : [
          gauge(
            'eluvix_billama_up',
            'Billama account probe result (absent when unconfigured).',
            input.evaluation.checks.billama ? 1 : 0
          ),
        ]),
    gauge(
      'eluvix_process_uptime_seconds',
      'Seconds since process start.',
      Math.max(0, Math.floor(input.uptimeSeconds))
    ),
    `# HELP eluvix_build_info Build version.\n# TYPE eluvix_build_info gauge\neluvix_build_info{version="${version}"} 1\n`,
  ].join('');
}

interface AlertState {
  lastStatus: 'ok' | 'degraded' | null;
  lastSentAtMs: number;
}
const state: AlertState = { lastStatus: null, lastSentAtMs: 0 };

export function resetHealthAlertStateForTests(): void {
  state.lastStatus = null;
  state.lastSentAtMs = 0;
}

export interface HealthAlertResult {
  transition: boolean;
  sent: boolean;
  reason: string;
  webhookDelivered?: number;
  webhookFailed?: number;
  ntfySent?: boolean;
}

/**
 * Dispatch only on ok<->degraded transitions (plus cooldown), so a
 * flapping dependency cannot spam the operator. Call from the tick
 * route / scheduler, never from the health GET probe path.
 */
export async function dispatchHealthAlertIfTransition(
  evaluation: HealthEvaluation,
  opts: {
    env?: Record<string, string | undefined>;
    nowMs?: number;
    fetchImpl?: typeof fetch;
    dispatchWebhooks?: typeof dispatchAlertWebhooks;
  } = {}
): Promise<HealthAlertResult> {
  const env = opts.env ?? process.env;
  const nowMs = opts.nowMs ?? Date.now();
  const previous = state.lastStatus;
  state.lastStatus = evaluation.status;
  if (previous === null) {
    // First observation after boot: record baseline, alert only if
    // already degraded so a broken deploy is not silent.
    if (evaluation.status === 'ok') {
      return { transition: false, sent: false, reason: 'baseline_ok' };
    }
  } else if (previous === evaluation.status) {
    return { transition: false, sent: false, reason: 'no_transition' };
  }
  const cooldownMs = Math.max(
    0,
    Number(env.ELUVIX_HEALTH_ALERT_COOLDOWN_MS || 15 * 60_000) || 0
  );
  if (nowMs - state.lastSentAtMs < cooldownMs && previous !== null) {
    return { transition: true, sent: false, reason: 'cooldown' };
  }

  const degraded = evaluation.status === 'degraded';
  const summary = degraded
    ? `Eluvix brain degraded: ${evaluation.degradedReasons.join(', ')}`
    : 'Eluvix brain recovered: all dependency checks passing';
  const dispatch = opts.dispatchWebhooks ?? dispatchAlertWebhooks;
  let webhookDelivered = 0;
  let webhookFailed = 0;
  try {
    const result = await dispatch(
      {
        event: degraded ? 'health.degraded' : 'health.recovered',
        severity: degraded ? 'warning' : 'info',
        summary,
        data: { degradedReasons: evaluation.degradedReasons, checks: evaluation.checks },
      },
      { allowLoopbackAndLan: true }
    );
    webhookDelivered = result.delivered;
    webhookFailed = result.failed;
  } catch {
    webhookFailed = 1;
  }

  let ntfySent = false;
  let ntfyUrl = (env.NTFY_URL || '').trim();
  while (ntfyUrl.endsWith('/')) ntfyUrl = ntfyUrl.slice(0, -1);
  const ntfyTopic = (env.ELUVIX_ALERT_NTFY_TOPIC || '').trim();
  if (ntfyUrl && /^[A-Za-z0-9._-]{1,64}$/.test(ntfyTopic)) {
    try {
      const fetchFn =
        opts.fetchImpl ??
        ((input: string, init?: RequestInit) =>
          fetchWithPinnedDnsAndRedirects(input, {
            ...(init || {}),
            allowLoopbackAndLan: true,
          }));
      const res = await fetchFn(ntfyUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          topic: ntfyTopic,
          title: degraded ? 'Eluvix brain degraded' : 'Eluvix brain recovered',
          message: summary,
          priority: degraded ? 4 : 3,
          tags: ['eluvix', 'health'],
        }),
        signal: AbortSignal.timeout(4000),
      });
      ntfySent = res.ok;
    } catch {
      ntfySent = false;
    }
  }

  const sent = webhookDelivered > 0 || ntfySent;
  if (sent) state.lastSentAtMs = nowMs;
  return {
    transition: true,
    sent,
    reason: sent ? 'dispatched' : 'no_destination_configured_or_delivery_failed',
    webhookDelivered,
    webhookFailed,
    ntfySent,
  };
}
