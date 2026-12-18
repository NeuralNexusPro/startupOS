/**
 * 用户配置持久化
 *
 * 统一读写 data/user-config.json，desktop 端和 web 端共享同一份文件。
 * config.ts 的环境变量之上叠加此文件（文件优先级更高）。
 */

import { readUserConfig, writeUserConfig, type UserConfig, type UserLLMConfig } from '../../storage/user-config';
export { readUserConfig, writeUserConfig, type UserConfig, type UserLLMConfig, type UserPreferencesConfig } from '../../storage/user-config';
import { normalizeVisionProvider } from '../../integrations/pi-agent/chat-images';
import { normalizeRuntimeLLMConfig, type RuntimeLLMConfig } from '../../integrations/pi-agent/llm-config';

export function readUserConfigWithProductDefaults(): UserConfig {
  const current = readUserConfig();
  if (current.llm) {
    return { ...current, llm: { ...current.llm, supportsVision: current.llm.supportsVision === true } };
  }

  const llm = readProductLLMConfigFromEnv();
  if (!llm) {
    return current;
  }

  return updateUserConfig({ llm });
}

function pruneNullish<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(
    Object.entries(value).filter(([, fieldValue]) => fieldValue !== null && fieldValue !== undefined)
  ) as T;
}

export function updateUserConfig(patch: Partial<UserConfig>): UserConfig {
  const current = readUserConfig();
  const normalizeModel = (previous: UserLLMConfig | undefined, incoming: UserLLMConfig): UserLLMConfig => {
    const merged = pruneNullish({ ...previous, ...incoming });
    const changed = previous?.model !== merged.model || previous?.provider !== merged.provider;
    merged.supportsVision = incoming.supportsVision === true || (!changed && incoming.supportsVision === undefined && previous?.supportsVision === true);
    return merged;
  };
  const providerKey = normalizeVisionProvider;
  const llmProviders = { ...current.llmProviders };
  for (const [provider, config] of Object.entries(patch.llmProviders ?? {})) {
    const key = providerKey(provider);
    const previous = current.llm?.provider && providerKey(current.llm.provider) === key ? current.llm : llmProviders[key];
    llmProviders[key] = normalizeModel(previous, { ...config, provider: key });
  }
  const activeProvider = current.llm?.provider ? providerKey(current.llm.provider) : undefined;
  const llm = patch.llm ? normalizeModel(current.llm, patch.llm)
    : activeProvider && Object.keys(patch.llmProviders ?? {}).some(key => providerKey(key) === activeProvider) ? llmProviders[activeProvider] : current.llm;
  if (patch.llm && llm?.provider) llmProviders[providerKey(llm.provider)] = llm;
  const preferences = patch.preferences
    ? pruneNullish({ ...current.preferences, ...patch.preferences })
    : current.preferences;
  const updated: UserConfig = {
    ...current,
    ...patch,
    llm,
    preferences,
    ...(Object.keys(llmProviders).length ? { llmProviders } : {}),
  };
  writeUserConfig(updated);
  return updated;
}

export function runtimeLLMConfigToUserLLMConfig(config?: RuntimeLLMConfig | null): UserLLMConfig | undefined {
  const normalized = normalizeRuntimeLLMConfig(config);
  if (!normalized) return undefined;

  const provider = normalized.provider;
  const isAnthropic = provider === 'anthropic' || !provider;
  const isOpenAICompatible = provider === 'openai-compatible' || provider === 'openai';

  return {
    enabled: normalized.enabled ?? true,
    supportsVision: normalized.supportsVision === true,
    ...(provider ? { provider } : {}),
    anthropicAuthToken: isAnthropic ? normalized.anthropicAuthToken ?? normalized.authToken ?? null : null,
    anthropicApiKey: isAnthropic ? normalized.anthropicApiKey ?? normalized.apiKey ?? null : null,
    anthropicBaseUrl: isAnthropic ? normalized.anthropicBaseUrl ?? normalized.baseUrl ?? null : null,
    anthropicCredentialSource: isAnthropic ? normalized.anthropicCredentialSource ?? null : null,
    authToken: isAnthropic ? normalized.authToken ?? normalized.anthropicAuthToken ?? null : null,
    apiKey: isOpenAICompatible ? normalized.apiKey ?? null : null,
    baseUrl: isOpenAICompatible ? normalized.baseUrl ?? null : null,
    ...(normalized.model ? { model: normalized.model } : {}),
    ...(normalized.maxTokens ? { maxTokens: normalized.maxTokens } : {}),
    ...(normalized.thinkingLevel ? { thinkingLevel: normalized.thinkingLevel } : {}),
    // Capability overrides belong to this model/endpoint, never a previous model.
    inputModalities: normalized.inputModalities ?? null,
    ...(normalized.mapping ? { mapping: normalized.mapping } : {}),
  };
}

export function userLLMConfigToRuntimeLLMConfig(config?: UserLLMConfig | null): RuntimeLLMConfig | undefined {
  if (!config) return undefined;

  return normalizeRuntimeLLMConfig({
    enabled: config.enabled,
    provider: config.provider,
    anthropicAuthToken: config.anthropicAuthToken ?? undefined,
    anthropicApiKey: config.anthropicApiKey ?? undefined,
    anthropicBaseUrl: config.anthropicBaseUrl ?? undefined,
    anthropicCredentialSource: isAnthropicCredentialSource(config.anthropicCredentialSource)
      ? config.anthropicCredentialSource
      : undefined,
    authToken: config.authToken ?? undefined,
    apiKey: config.apiKey ?? undefined,
    baseUrl: config.baseUrl ?? undefined,
    model: config.model,
    supportsVision: config.supportsVision === true,
    maxTokens: config.maxTokens,
    thinkingLevel: config.thinkingLevel,
    inputModalities: config.inputModalities ?? undefined,
    mapping: config.mapping,
  });
}

export function persistRuntimeLLMConfig(config?: RuntimeLLMConfig | null): UserConfig | undefined {
  const llm = runtimeLLMConfigToUserLLMConfig(config);
  if (!llm) return undefined;
  const current = readUserConfig();
  const provider = normalizeVisionProvider(llm.provider ?? 'anthropic');
  const saved = normalizeVisionProvider(current.llm?.provider ?? '') === provider
    ? current.llm : current.llmProviders?.[provider];
  // Runtime snapshots carry credentials/model selection, never authority to change
  // an existing capability preference. Only updateUserConfig does that.
  if (saved) llm.supportsVision = saved.model === llm.model && saved.supportsVision === true;
  return updateUserConfig({ llm });
}

function readProductLLMConfigFromEnv(): UserLLMConfig | undefined {
  const provider = normalizeProvider(process.env['LLM_PROVIDER']);
  const maxTokens = process.env['LLM_MAX_TOKENS'] ? parseInt(process.env['LLM_MAX_TOKENS'], 10) || undefined : undefined;

  if (provider === 'openai-compatible' || provider === 'openai') {
    const apiKey = readOptionalString(process.env['OPENAI_API_KEY']);
    const baseUrl = readOptionalString(process.env['OPENAI_BASE_URL']);
    const model = readOptionalString(process.env['OPENAI_MODEL']);
    if (!apiKey && !baseUrl && !model) {
      return undefined;
    }
    return pruneNullish({
      enabled: true,
      provider: 'openai-compatible',
      apiKey: apiKey ?? null,
      baseUrl: baseUrl ?? null,
      model: model ?? undefined,
      maxTokens,
    });
  }

  const anthropicAuthToken = readOptionalString(process.env['ANTHROPIC_AUTH_TOKEN'])
    ?? readOptionalString(process.env['ANTHROPIC_OAUTH_TOKEN']);
  const anthropicApiKey = readOptionalString(process.env['ANTHROPIC_API_KEY']);
  const anthropicBaseUrl = readOptionalString(process.env['ANTHROPIC_BASE_URL']);
  const model = readOptionalString(process.env['ANTHROPIC_MODEL']);

  if (!anthropicAuthToken && !anthropicApiKey && !anthropicBaseUrl && !model) {
    return undefined;
  }

  return pruneNullish({
    enabled: true,
    provider: 'anthropic',
    anthropicAuthToken: anthropicAuthToken ?? null,
    anthropicApiKey: anthropicAuthToken ? null : anthropicApiKey ?? null,
    anthropicBaseUrl: anthropicBaseUrl ?? null,
    anthropicCredentialSource: anthropicAuthToken
      ? 'anthropicAuthToken'
      : anthropicApiKey
        ? 'anthropicApiKey'
        : null,
    authToken: anthropicAuthToken ?? null,
    model: model ?? undefined,
    maxTokens,
  });
}

function normalizeProvider(provider?: string): string | undefined {
  if (provider === 'openai') return 'openai-compatible';
  if (provider === 'openai-compatible' || provider === 'anthropic') return provider;
  return undefined;
}

function readOptionalString(value?: string): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function isAnthropicCredentialSource(value?: string | null): value is NonNullable<RuntimeLLMConfig['anthropicCredentialSource']> {
  return value === 'anthropicAuthToken'
    || value === 'anthropicApiKey'
    || value === 'authToken'
    || value === 'apiKey';
}
