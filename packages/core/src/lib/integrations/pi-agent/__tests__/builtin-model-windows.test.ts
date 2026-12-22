import { describe, expect, it } from 'vitest';

import { builtinModelWindow } from '../builtin-model-windows';

describe('builtinModelWindow', () => {
  it.each([
    ['gpt-4o', 128_000],
    ['o4-mini', 200_000],
    ['gpt-4.1', 1_047_576],
    ['gpt-5.4', 1_050_000],
    ['gpt-5.4-mini', 400_000],
    ['gpt-5.5', 1_050_000],
    ['gpt-5.5-2026-04-23', 1_050_000],
    ['gpt-6.3-astra', 1_050_000],
    ['claude-opus-4-6', 1_000_000],
    ['claude-sonnet-4-6', 1_000_000],
    ['claude-sonnet-4-5', 200_000],
    ['claude-haiku-4-5', 200_000],
    ['claude-haiku-4-5-20251001', 200_000],
    ['gemini-2.5-pro', 1_048_576],
    ['gemini-2.5-flash', 1_048_576],
    ['gemini-3.1-pro-preview', 1_048_576],
    ['gemini-3.8-flash', 1_048_576],
    ['deepseek-v4-flash', 1_000_000],
    ['deepseek-v4-pro', 1_000_000],
    ['DeepSeek-V4.1-Flash', 1_000_000],
    ['GLM-5.3-Flash', 1_000_000],
    ['glm-5.3', 1_000_000],
    ['glm-5.2', 1_000_000],
    ['glm-5.1', 200_000],
    ['kimi-k2.5', 262_144],
    ['kimi-k3.1-pro', 1_048_576],
    ['qwen3-max', 262_144],
    ['qwen4-max', 1_000_000],
    ['MiniMax-M2.7', 204_800],
    ['MiniMax-M4', 1_000_000],
  ])('returns the total context window of %s', (id, expected) => {
    expect(builtinModelWindow(id)).toBe(expected);
  });

  it.each([
    ['workbuddy/deepseek-v4.1-flash', 1_000_000],
    ['workbuddy/glm-5.3-flash', 1_000_000],
    ['workbuddy/glm-5.3', 1_000_000],
    ['workbuddy/glm-5.4', 1_000_000],
    ['workbuddy/deepseek-v4-pro', 1_000_000],
    ['workbuddy/minimax-m4', 1_000_000],
    ['workbuddy/qwen4-max', 1_000_000],
    ['workbuddy/kimi-k3.1-pro', 1_000_000],
    ['gemini/gemini-2.5-pro', 1_048_576],
    ['gemini/gemini-2.5-flash', 1_048_576],
  ])('uses the verified gateway value for %s', (id, expected) => {
    expect(builtinModelWindow(id)).toBe(expected);
  });

  it.each([
    '',
    'unknown',
    'gpt-4.1 ',
    'other/gpt-4.1',
    'workbuddy/gpt-4.1',
    'workbuddy/other/glm-5.3',
    'other/workbuddy/glm-5.3',
    'ep-glm-5.3-flash',
    'glm-5.3-flash-custom',
    'gpt-5.5-2099-01-01',
    'claude-opus-4-6:latest',
    'gemini-3.99-pro',
    '__proto__',
    'constructor',
    'toString',
  ])('leaves unlisted ID "%s" for the caller to resolve', (id) => {
    expect(builtinModelWindow(id)).toBeUndefined();
  });
});
