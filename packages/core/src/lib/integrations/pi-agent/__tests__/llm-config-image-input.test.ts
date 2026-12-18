import { describe, expect, it } from 'vitest';
import { normalizeRuntimeLLMConfig, normalizeRuntimeLLMInputModalities, runtimeLLMConfigToWorkerModel } from '../llm-config';

describe('runtime image input configuration', () => {
  it('normalizes supported capabilities and returns independent arrays', () => {
    expect(normalizeRuntimeLLMInputModalities(['image', 'text', 'image'])).toEqual(['text', 'image']);
    expect(normalizeRuntimeLLMInputModalities(['text'])).toEqual(['text']);
    const original = ['text', 'image'] as const;
    expect(normalizeRuntimeLLMInputModalities(original)).not.toBe(original);
  });

  it.each([undefined, null, 'image', [], ['image'], ['text', 'audio'], { text: true }])('rejects malformed capability metadata %j', (value) => {
    expect(normalizeRuntimeLLMInputModalities(value)).toBeUndefined();
  });

  it('preserves capabilities through worker normalization without requiring unrelated config', () => {
    expect(normalizeRuntimeLLMConfig({ inputModalities: ['text', 'image'] })).toEqual({ inputModalities: ['text', 'image'] });
    const config = { provider: 'openai-compatible', model: 'custom-alias', inputModalities: ['text', 'image'] as ('text' | 'image')[] };
    expect(runtimeLLMConfigToWorkerModel(config)).toEqual({ ...config, id: 'custom-alias' });
  });
});
