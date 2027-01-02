import { describe, expect, it } from 'vitest';
import {
  isDeepSeekV4Family,
  mapDeepSeekV4ReasoningEffort,
  normalizeReasoningControlsForUpstream,
} from '../ettc.js';

describe('DeepSeek V4 reasoning_effort normalization', () => {
  it('maps generic OpenAI reasoning_effort values to DeepSeek V4 allowed values', () => {
    expect(mapDeepSeekV4ReasoningEffort('minimal')).toBe('low');
    expect(mapDeepSeekV4ReasoningEffort('low')).toBe('low');
    expect(mapDeepSeekV4ReasoningEffort('medium')).toBe('high');
    expect(mapDeepSeekV4ReasoningEffort('high')).toBe('high');
    expect(mapDeepSeekV4ReasoningEffort('xhigh')).toBe('xhigh');
    expect(mapDeepSeekV4ReasoningEffort('max')).toBe('max');
    expect(mapDeepSeekV4ReasoningEffort('42')).toBe(42);
    expect(mapDeepSeekV4ReasoningEffort(1)).toBe(1);
    expect(mapDeepSeekV4ReasoningEffort(100)).toBe(100);
    expect(mapDeepSeekV4ReasoningEffort(0)).toBeUndefined();
    expect(mapDeepSeekV4ReasoningEffort(101)).toBeUndefined();
    expect(mapDeepSeekV4ReasoningEffort('turbo')).toBeUndefined();
  });

  it('detects DeepSeek V4 directly or via upstreamModels when model is auto', () => {
    expect(isDeepSeekV4Family('deepseek-ai/DeepSeek-V4.1-Flash-1214')).toBe(true);
    expect(isDeepSeekV4Family('auto', ['deepseek-ai/DeepSeek-V4.1-Flash-1214'])).toBe(true);
    expect(isDeepSeekV4Family('eluvix/auto', ['deepseek-v4'])).toBe(true);
    expect(isDeepSeekV4Family('default', ['DeepSeek-V4-Chat'])).toBe(true);
    expect(isDeepSeekV4Family('Qwen/Qwen3-32B', ['deepseek-ai/DeepSeek-V4.1-Flash-1214'])).toBe(false);
    expect(isDeepSeekV4Family('auto', ['Qwen/Qwen3-32B'])).toBe(false);
  });

  it('rewrites reasoning_effort for DeepSeek V4 on vllm/sglang and handles none', () => {
    const outMed = normalizeReasoningControlsForUpstream<Record<string, any>>(
      { model: 'auto', reasoning_effort: 'medium', messages: [] },
      'vllm',
      ['deepseek-ai/DeepSeek-V4.1-Flash-1214']
    );
    expect(outMed.reasoning_effort).toBe('high');
    expect(outMed.chat_template_kwargs.enable_thinking).toBe(true);

    const outMin = normalizeReasoningControlsForUpstream<Record<string, any>>(
      { model: 'deepseek-ai/DeepSeek-V4.1-Flash-1214', reasoning_effort: 'minimal', messages: [] },
      'vllm'
    );
    expect(outMin.reasoning_effort).toBe('low');

    const outXhigh = normalizeReasoningControlsForUpstream<Record<string, any>>(
      {
        model: 'deepseek-ai/DeepSeek-V4.1-Flash-1214',
        reasoning_effort: 'xhigh',
        chat_template_kwargs: { reasoning_effort: '42' },
        messages: [],
      },
      'sglang'
    );
    expect(outXhigh.reasoning_effort).toBe('xhigh');
    expect(outXhigh.chat_template_kwargs.reasoning_effort).toBe(42);
    expect(outXhigh.chat_template_kwargs.enable_thinking).toBe(true);

    const outInvalid = normalizeReasoningControlsForUpstream<Record<string, any>>(
      {
        model: 'deepseek-ai/DeepSeek-V4.1-Flash-1214',
        reasoning_effort: 'bogus',
        chat_template_kwargs: { reasoning_effort: 'bogus' },
        messages: [],
      },
      'vllm'
    );
    expect('reasoning_effort' in outInvalid).toBe(false);
    expect('reasoning_effort' in outInvalid.chat_template_kwargs).toBe(false);

    const outNone = normalizeReasoningControlsForUpstream<Record<string, any>>(
      { model: 'deepseek-ai/DeepSeek-V4.1-Flash-1214', reasoning_effort: 'none', messages: [] },
      'vllm'
    );
    expect(outNone.chat_template_kwargs.enable_thinking).toBe(false);
  });

  it('leaves Qwen and gpt-oss medium reasoning_effort untouched', () => {
    const qwen = normalizeReasoningControlsForUpstream<Record<string, any>>(
      { model: 'Qwen/Qwen3-32B', reasoning_effort: 'medium', messages: [] },
      'vllm',
      ['Qwen/Qwen3-32B']
    );
    expect(qwen.reasoning_effort).toBe('medium');
    expect(qwen.chat_template_kwargs.enable_thinking).toBe(true);

    const gptOss = normalizeReasoningControlsForUpstream<Record<string, any>>(
      { model: 'gpt-oss-120b', reasoning_effort: 'medium', messages: [] },
      'vllm',
      ['gpt-oss-120b']
    );
    expect(gptOss.reasoning_effort).toBe('medium');
    expect(gptOss.chat_template_kwargs.enable_thinking).toBe(true);
  });
});
