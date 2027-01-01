import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  dispatchHealthAlertIfTransition,
  evaluateHealth,
  formatPrometheusMetrics,
  resetHealthAlertStateForTests,
} from '../health-alerts.js';

const okEval = evaluateHealth({ routerOk: true, billamaConfigured: false, billamaOk: false });
const degradedEval = evaluateHealth({
  routerOk: false,
  billamaConfigured: true,
  billamaOk: false,
});

describe('evaluateHealth', () => {
  it('unconfigured Billama is not a degradation', () => {
    expect(okEval.status).toBe('ok');
    expect(okEval.checks.billama).toBeNull();
  });

  it('names every failing dependency', () => {
    expect(degradedEval.status).toBe('degraded');
    expect(degradedEval.degradedReasons).toEqual([
      'router_unreachable',
      'billama_unreachable',
    ]);
  });
});

describe('formatPrometheusMetrics', () => {
  it('emits gauges and omits billama when unconfigured', () => {
    const text = formatPrometheusMetrics({
      evaluation: okEval,
      uptimeSeconds: 42,
      version: '2.0.0',
    });
    expect(text).toContain('eluvix_up 1');
    expect(text).toContain('eluvix_health_degraded 0');
    expect(text).toContain('eluvix_router_up 1');
    expect(text).not.toContain('eluvix_billama_up');
    expect(text).toContain('eluvix_build_info{version="2.0.0"} 1');
  });
});

describe('dispatchHealthAlertIfTransition', () => {
  beforeEach(() => resetHealthAlertStateForTests());

  it('baseline ok sends nothing; degradation and recovery each send once', async () => {
    const dispatchWebhooks = vi.fn(async (_event: { event: string }) => ({ delivered: 1, failed: 0 }));
    const opts = { env: {}, dispatchWebhooks: dispatchWebhooks as never };

    expect(await dispatchHealthAlertIfTransition(okEval, opts)).toMatchObject({
      sent: false,
      reason: 'baseline_ok',
    });
    expect(await dispatchHealthAlertIfTransition(degradedEval, opts)).toMatchObject({
      transition: true,
      sent: true,
    });
    // Same state again: no repeat.
    expect(await dispatchHealthAlertIfTransition(degradedEval, opts)).toMatchObject({
      sent: false,
      reason: 'no_transition',
    });
    expect(
      await dispatchHealthAlertIfTransition(okEval, {
        ...opts,
        nowMs: Date.now() + 60 * 60_000,
      })
    ).toMatchObject({ transition: true, sent: true });
    expect(dispatchWebhooks).toHaveBeenCalledTimes(2);
    expect(dispatchWebhooks.mock.calls[0]?.[0]).toMatchObject({ event: 'health.degraded' });
    expect(dispatchWebhooks.mock.calls[1]?.[0]).toMatchObject({ event: 'health.recovered' });
  });

  it('no destination configured is an honest no-op', async () => {
    const dispatchWebhooks = vi.fn(async (_event: { event: string }) => ({ delivered: 0, failed: 0 }));
    const result = await dispatchHealthAlertIfTransition(degradedEval, {
      env: {},
      dispatchWebhooks: dispatchWebhooks as never,
    });
    expect(result.transition).toBe(true);
    expect(result.sent).toBe(false);
    expect(result.reason).toMatch(/no_destination/);
  });

  it('publishes to ntfy only when URL and topic are both set', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init: { body: string }) => new Response('{}', { status: 200 }));
    const result = await dispatchHealthAlertIfTransition(degradedEval, {
      env: { NTFY_URL: 'http://ntfy.monitoring.svc.cluster.local', ELUVIX_ALERT_NTFY_TOPIC: 'eluvix' },
      dispatchWebhooks: (async () => ({ delivered: 0, failed: 0 })) as never,
      fetchImpl: fetchImpl as never,
    });
    expect(result.ntfySent).toBe(true);
    expect(result.sent).toBe(true);
    const body = JSON.parse(fetchImpl.mock.calls[0]?.[1].body ?? '{}' as string);
    expect(body.topic).toBe('eluvix');
  });
});
