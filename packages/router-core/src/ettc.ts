/**
 * Browser-safe Switchyard ETTC (Estimated Time-to-Completion) & `<think>`
 * Reasoning-Amplification Telemetry Tracker (`@eluvixos/router-core/ettc`).
 *
 * Tracks per-upstream EWMA TTFT, visible/reasoning decode tok/s, and
 * `<think>` amplification ratio (`(completionTokens + reasoningTokens) / max(1, visibleTokens)`),
 * and normalizes OpenAI/Anthropic reasoning controls for local engines (`vllm`, `sglang`, `llamacpp`).
 *
 * IMPORTANT: ZERO `node:*` imports so browser bundles can import safely.
 */

export interface UpstreamEttcStats {
  upstreamId: string;
  ewmaTtftMs: number;
  ewmaDecodeTokPerSec: number;
  ewmaThinkingMultiplier: number;
  samples: number;
  updatedAtMs: number;
}

const MAX_ETTC_ENTRIES = 512;
const EWMA_ALPHA = 0.3;

const ettcStatsMap = new Map<string, UpstreamEttcStats>();

export function clearUpstreamEttcStats(): void {
  ettcStatsMap.clear();
}

export function getUpstreamEttcStats(upstreamId: string): UpstreamEttcStats | undefined {
  return ettcStatsMap.get(upstreamId);
}

export function recordUpstreamEttcSample(params: {
  upstreamId: string;
  ttftMs: number;
  totalDurationMs: number;
  completionTokens: number;
  reasoningTokens?: number;
  nowMs?: number;
}): UpstreamEttcStats | undefined {
  if (!params.upstreamId) return undefined;
  const ttft = Math.max(1, Number(params.ttftMs) || 1);
  const totalMs = Math.max(ttft + 1, Number(params.totalDurationMs) || ttft + 1);
  const compTok = Math.max(1, Number(params.completionTokens) || 1);
  const reasonTok = Math.max(0, Number(params.reasoningTokens) || 0);
  const totalGenerated = Math.max(compTok, reasonTok);
  const visibleTok = reasonTok > 0 && reasonTok < compTok ? Math.max(1, compTok - reasonTok) : compTok;

  const decodeMs = Math.max(5, totalMs - ttft);
  const instantTps = Math.max(0.5, Math.min(20_000, (totalGenerated / decodeMs) * 1000));
  const instantThinkingMult = Math.max(1, Math.min(20, totalGenerated / visibleTok));
  const now = params.nowMs ?? Date.now();

  const existing = ettcStatsMap.get(params.upstreamId);
  let next: UpstreamEttcStats;
  if (!existing) {
    if (ettcStatsMap.size >= MAX_ETTC_ENTRIES) {
      const oldest = ettcStatsMap.keys().next().value;
      if (oldest !== undefined) ettcStatsMap.delete(oldest);
    }
    next = {
      upstreamId: params.upstreamId,
      ewmaTtftMs: Number(ttft.toFixed(2)),
      ewmaDecodeTokPerSec: Number(instantTps.toFixed(2)),
      ewmaThinkingMultiplier: Number(instantThinkingMult.toFixed(3)),
      samples: 1,
      updatedAtMs: now,
    };
  } else {
    next = {
      upstreamId: params.upstreamId,
      ewmaTtftMs: Number(((1 - EWMA_ALPHA) * existing.ewmaTtftMs + EWMA_ALPHA * ttft).toFixed(2)),
      ewmaDecodeTokPerSec: Number(
        ((1 - EWMA_ALPHA) * existing.ewmaDecodeTokPerSec + EWMA_ALPHA * instantTps).toFixed(2)
      ),
      ewmaThinkingMultiplier: Number(
        (
          (1 - EWMA_ALPHA) * existing.ewmaThinkingMultiplier +
          EWMA_ALPHA * instantThinkingMult
        ).toFixed(3)
      ),
      samples: existing.samples + 1,
      updatedAtMs: now,
    };
    // Refresh insertion order for bounded LRU eviction
    ettcStatsMap.delete(params.upstreamId);
  }
  ettcStatsMap.set(params.upstreamId, next);
  return next;
}

/**
 * Computes Expected Time-to-Completion in milliseconds:
 *   ETTC(ms) = TTFT(ms) + (expectedVisibleTokens * thinkingMultiplier / decodeTokPerSec) * 1000
 */
export function estimateUpstreamEttcMs(
  upstreamId: string,
  expectedVisibleTokens = 256,
  fallbackLatencyMs = 250
): { estimatedMs: number; hasTelemetry: boolean; stats?: UpstreamEttcStats } {
  const stats = ettcStatsMap.get(upstreamId);
  if (!stats || stats.samples <= 0) {
    return {
      estimatedMs: Math.max(1, Number(fallbackLatencyMs) || 250),
      hasTelemetry: false,
    };
  }
  const safeExpected = Math.max(16, Math.min(16_384, Number(expectedVisibleTokens) || 256));
  const decodeSec = (safeExpected * stats.ewmaThinkingMultiplier) / Math.max(0.5, stats.ewmaDecodeTokPerSec);
  return {
    estimatedMs: Number((stats.ewmaTtftMs + decodeSec * 1000).toFixed(2)),
    hasTelemetry: true,
    stats,
  };
}

/**
 * Normalizes reasoning/thinking controls (`reasoning_effort` / `thinking`) for local
 * engines (`vllm`, `sglang`, `ollama`, `llamacpp`, `lemonade`, `litert`, `ramalama`) so disabling
 * thinking propagates cleanly to `chat_template_kwargs.enable_thinking = false`.
 */
export function normalizeReasoningControlsForUpstream<T extends Record<string, any>>(
  request: T,
  upstreamType: string
): T {
  if (!request || typeof request !== 'object') return request;
  const effortRaw = typeof request.reasoning_effort === 'string' ? request.reasoning_effort.trim().toLowerCase() : '';
  const thinkingObj = request.thinking && typeof request.thinking === 'object' ? request.thinking : null;
  const wantsDisabled = effortRaw === 'none' || thinkingObj?.type === 'disabled';
  const wantsEnabled =
    (effortRaw && effortRaw !== 'none') || thinkingObj?.type === 'enabled';

  if (upstreamType === 'vllm' || upstreamType === 'sglang') {
    if (!wantsDisabled && !wantsEnabled) return request;
    const prevKwargs =
      request.chat_template_kwargs && typeof request.chat_template_kwargs === 'object'
        ? request.chat_template_kwargs
        : {};
    return {
      ...request,
      chat_template_kwargs: {
        ...prevKwargs,
        enable_thinking: !wantsDisabled,
      },
    };
  }

  if (
    upstreamType === 'ollama' ||
    upstreamType === 'llamacpp' ||
    upstreamType === 'lemonade' ||
    upstreamType === 'litert' ||
    upstreamType === 'ramalama'
  ) {
    if (request.thinking === undefined && effortRaw !== 'none') {
      return request;
    }
    const copy: Record<string, any> = { ...request };
    if (copy.thinking !== undefined) {
      delete copy.thinking;
    }
    if (effortRaw === 'none') {
      delete copy.reasoning_effort;
    }
    return copy as T;
  }

  return request;
}
