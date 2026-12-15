import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getUserConfig, setUserConfig } from '@originos/core/lib/integrations/electron/services/misc';
import { useSettingsStore, useSessionVision } from '../settingsStore';
vi.mock('@originos/core/lib/integrations/electron/services/misc', () => ({ getUserConfig: vi.fn(), setUserConfig: vi.fn() }));
beforeEach(() => {
  vi.mocked(setUserConfig).mockResolvedValue({ success: true, timestamp: '' });
  const current = useSettingsStore.getState().llm;
  useSettingsStore.setState({ llm: { provider: 'anthropic', anthropic: { ...current.anthropic, model: 'claude', enabled: true, supportsVision: false }, openai: { ...current.openai, model: 'vision', enabled: true, supportsVision: false } } });
});
describe('vision provider settings', () => {
  it('saves all providers and restores the switch across reloads', async () => {
    const store = useSettingsStore.getState();
    store.updateConfig('openai', { supportsVision: true });
    const payload = vi.mocked(setUserConfig).mock.calls.at(-1)![0];
    expect(payload.llmProviders?.['openai-compatible']).toMatchObject({ model: 'vision', supportsVision: true });
    expect(payload.llmProviders?.['anthropic']).toMatchObject({ model: 'claude', supportsVision: false });
    store.updateConfig('openai', { supportsVision: false });
    vi.mocked(getUserConfig).mockResolvedValue({ success: true, data: payload, timestamp: '' });
    await store.loadFromServer();
    expect(useSettingsStore.getState().llm.openai.supportsVision).toBe(true);
  });
  it('defaults legacy config to false and resets only when the provider model changes', async () => {
    const store = useSettingsStore.getState();
    store.updateConfig('openai', { supportsVision: true });
    store.updateConfig('openai', { model: 'vision' });
    expect(useSettingsStore.getState().llm.openai.supportsVision).toBe(true);
    store.updateConfig('openai', { model: 'text' });
    expect(useSettingsStore.getState().llm.openai.supportsVision).toBe(false);
    vi.mocked(getUserConfig).mockResolvedValue({ success: true, data: { llm: { provider: 'openai-compatible', model: 'vision' } }, timestamp: '' });
    await store.loadFromServer();
    expect(useSettingsStore.getState().llm.openai.supportsVision).toBe(false);
  });
  it('matches the actual session identity independent of selected settings tab, with live switch updates', () => {
    const { result } = renderHook(() => useSessionVision({ provider: 'openai-compatible', model: 'vision', supportsVision: false }));
    expect(result.current).toBe(false);
    act(() => useSettingsStore.getState().updateConfig('openai', { supportsVision: true }));
    expect(result.current).toBe(true);
    act(() => useSettingsStore.getState().setProvider('anthropic'));
    expect(result.current).toBe(true);
    act(() => useSettingsStore.getState().updateConfig('openai', { model: 'other' }));
    expect(result.current).toBe(false);
  });
});
