import { describe, expect, it, vi } from 'vitest';
import { contextBudget } from '../context-budget';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const mockGetModel = vi.fn().mockReturnValue({
  id: 'glm-4.7-no-think',
  name: 'glm-4.7-no-think',
  api: 'anthropic-messages',
  provider: 'anthropic',
  baseUrl: 'https://api.example.com',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128000,
  maxTokens: 16384,
});

vi.mock('@originos/pi-agent-adapter/ai', () => ({
  getModel: mockGetModel,
}));

vi.mock('../config', () => ({
  getAnthropicApiKey: vi.fn(),
  getAnthropicApiKeySource: vi.fn(() => 'env.ANTHROPIC_AUTH_TOKEN'),
  getAnthropicBaseUrl: vi.fn(),
  getGoogleApiKey: vi.fn(),
  getAnthropicModelId: vi.fn(),
  shouldUseOpenAICompatible: vi.fn(),
  getConfigStatus: vi.fn(),
  DEFAULT_MODEL_CONFIG: {
    anthropic: { defaultModel: 'claude-sonnet-4-6' },
  },
  getLLMMaxTokens: vi.fn(),
  getAzureApiKey: vi.fn(),
  getAzureResourceName: vi.fn(),
  getAzureBaseUrl: vi.fn(),
  getAzureDeploymentName: vi.fn(),
  getAzureApiVersion: vi.fn(),
  getAzureApiFormat: vi.fn(),
}));

describe('model context windows', () => {
  it.each([
    { provider: 'anthropic', anthropicBaseUrl: 'https://open.bigmodel.cn/api/anthropic' },
    { provider: 'openai-compatible', baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4' },
    { provider: 'openai', baseUrl: 'https://open.bigmodel.cn/api/paas/v4/' },
    { provider: 'anthropic', baseUrl: 'https://api.z.ai/api/anthropic' },
    { provider: 'openai-compatible', baseUrl: 'https://api.z.ai/api/coding/paas/v4' },
  ])('uses the official GLM-5.3-Flash window independently of the output limit for %o', async (endpoint) => {
    const { createRuntimeModel } = await import('../server-config.js');
    mockGetModel.mockImplementationOnce(() => { throw new Error('Unknown model'); });
    const model = createRuntimeModel({ ...endpoint, model: 'glm-5.3-flash', maxTokens: 8192 });

    expect(contextBudget(model)).toMatchObject({
      contextWindow: 1_000_000, windowSource: 'builtin', fallbackWindow: false,
    });
    expect(model.maxTokens).toBe(8192);
  });

  it('detects the configured Anthropic endpoint when creating a model without runtime overrides', async () => {
    const { createAnthropicModel, getAnthropicBaseUrl, getAnthropicModelId } = await import('../server-config.js');
    vi.mocked(getAnthropicBaseUrl).mockReturnValueOnce('https://open.bigmodel.cn/api/anthropic');
    vi.mocked(getAnthropicModelId).mockReturnValueOnce('GLM-5.3-Flash');

    const model = createAnthropicModel();
    expect(model.contextWindow).toBe(1_000_000);
    expect(model.maxTokens).toBe(16384);
  });

  it('retains the configured output limit when auto-selecting the OpenAI-compatible provider', async () => {
    const { createAutoModel, getAnthropicBaseUrl, getAnthropicModelId, getConfigStatus, getLLMMaxTokens } = await import('../server-config.js');
    vi.mocked(getConfigStatus, { partial: true }).mockReturnValueOnce({ useOpenAICompatible: true });
    vi.mocked(getAnthropicBaseUrl).mockReturnValueOnce('https://open.bigmodel.cn/api/coding/paas/v4');
    vi.mocked(getAnthropicModelId).mockReturnValueOnce('glm-5.3-flash');
    vi.mocked(getLLMMaxTokens).mockReturnValueOnce(4096);

    const model = createAutoModel();
    expect(model.contextWindow).toBe(1_000_000);
    expect(model.maxTokens).toBe(4096);
  });

  it.each([
    ['glm-5.3-flash', 'https://open.bigmodel.cn.example.com/api/anthropic'],
    ['glm-5.3-flash', 'https://api.z.ai@example.com/api/coding/paas/v4'],
    ['glm-5.3-flash', 'https://open.bigmodel.cn:8443/api/anthropic'],
    ['glm-5.3-flash', 'http://open.bigmodel.cn/api/anthropic'],
    ['glm-5.3-flash', 'invalid-url'],
    ['glm-5.3-flash', undefined],
    ['ep-glm-5.3-flash', 'https://open.bigmodel.cn/api/anthropic'],
    ['glm-5.3-flashx', 'https://open.bigmodel.cn/api/anthropic'],
    ['glm-4.5', 'https://open.bigmodel.cn/api/paas/v4'],
  ])('does not claim an official service for %s on %s', async (model, baseUrl) => {
    const { createRuntimeModel } = await import('../server-config.js');
    for (const provider of ['anthropic', 'openai-compatible']) {
      const budget = contextBudget(createRuntimeModel({ provider, model, baseUrl }));
      expect(budget).toMatchObject(model === 'glm-5.3-flash'
        ? { contextWindow: 1_000_000, windowSource: 'builtin', fallbackWindow: false }
        : { contextWindow: 512_000, windowSource: 'fallback', fallbackWindow: true });
    }
  });

  it('preserves the registered window when switching to a different model', async () => {
    const { createRuntimeModel } = await import('../server-config.js');
    const endpoint = { provider: 'anthropic', baseUrl: 'https://open.bigmodel.cn/api/anthropic' };
    const registeredFlash = { id: 'glm-5.3-flash', contextWindow: 128_000, maxTokens: 4096 };
    const registered = { ...endpoint, id: 'registered-model', contextWindow: 200_000, maxTokens: 4096 };
    mockGetModel.mockReturnValueOnce(registeredFlash).mockReturnValueOnce(registered);

    const flash = createRuntimeModel({ ...endpoint, model: 'glm-5.3-flash' });
    const other = createRuntimeModel({ ...endpoint, model: registered.id, maxTokens: 2048 });
    expect(flash.contextWindow).toBe(1_000_000);
    expect(registeredFlash.contextWindow).toBe(128_000);
    expect(contextBudget(other)).toMatchObject({ contextWindow: 200_000, windowSource: 'registry' });
    expect(other.maxTokens).toBe(2048);
    expect(registered.maxTokens).toBe(4096);
  });
});

describe('Pi registry and fallback budgets', () => {
  it('reserves the registry window for the same provider, complete ID and base URL', async () => {
    const { createRuntimeModel } = await import('../server-config.js');
    const registered = { provider: 'openai', baseUrl: 'https://api.openai.com/v1', id: 'exact', contextWindow: 128_000 };
    mockGetModel.mockReturnValue(registered);
    const config = { provider: 'openai', model: registered.id, baseUrl: registered.baseUrl + '/' };
    expect(contextBudget(createRuntimeModel(config))).toMatchObject({
      contextWindow: 128_000, windowSource: 'registry', fallbackWindow: false, maxOutputTokens: 16_384,
    });
    for (const change of [
      { model: 'exact:latest' }, { provider: 'anthropic' }, { baseUrl: 'https://api.openai.com/tenant/v1' },
      { baseUrl: 'https://api.openai.com.example.com/v1' }, { baseUrl: 'https://other.example.com/v1' },
    ]) {
      expect(contextBudget(createRuntimeModel({ ...config, ...change }))).toMatchObject({
        contextWindow: 512_000, windowSource: 'fallback', fallbackWindow: true,
      });
    }
  });

  it('preserves registry objects when auto-selecting Google or Anthropic and overriding output', async () => {
    const { createAutoModel, getConfigStatus } = await import('../server-config.js');
    for (const provider of ['google', 'anthropic']) {
      const entry = Object.freeze({ provider, id: 'catalog', contextWindow: 200_000, maxTokens: 4096 });
      mockGetModel.mockReturnValue(entry);
      vi.mocked(getConfigStatus, { partial: true }).mockReturnValue({ hasGoogleKey: provider === 'google', hasAnthropicKey: provider === 'anthropic' });
      const model = createAutoModel(entry.id, { maxTokens: 8192 });
      expect(contextBudget(model)).toMatchObject({ contextWindow: 200_000, windowSource: 'registry', maxOutputTokens: 8192 });
      expect(entry.maxTokens).toBe(4096);
    }
  });

  it('honors an exact Azure deployment limit in both formats, never an alias or a proxy', async () => {
    const { createAzureModel } = await import('../server-config.js');
    const registered = { provider: 'azure-openai-responses', id: 'gpt-5.4', contextWindow: 272_000 };
    const baseUrl = 'https://resource.openai.azure.com';
    mockGetModel.mockReturnValue(registered);
    for (const apiFormat of ['responses', 'chat'] as const) {
      const create = (id: string, base = baseUrl) => contextBudget(createAzureModel(id, { apiFormat, baseUrl: base }));
      expect(create(registered.id)).toMatchObject({ contextWindow: 272_000, windowSource: 'registry' });
      expect(create('alias-gpt-5.4')).toMatchObject({ contextWindow: 512_000, fallbackWindow: true });
      expect(create(registered.id, 'https://example.com')).toMatchObject({ contextWindow: 1_050_000, windowSource: 'builtin' });
    }
  });

  it('uses the same fallback when registry lookup fails for any provider', async () => {
    const { createRuntimeModel } = await import('../server-config.js');
    mockGetModel.mockImplementation(() => { throw new Error('unknown'); });
    for (const provider of ['google', 'anthropic', 'openai-compatible', 'azure-openai']) {
      const model = createRuntimeModel({ provider, model: 'unknown/private', maxTokens: 8192 });
      expect(contextBudget(model)).toMatchObject({
        contextWindow: 512_000, triggerTokens: 384_000, maxOutputTokens: 8192, windowSource: 'fallback', fallbackWindow: true,
      });
    }
  });
});

describe('createRuntimeModel', () => {
  it('keeps image transport for unknown custom aliases, including throwing registry misses', async () => {
    const { createRuntimeModel, createAzureChatModel } = await import('../server-config.js');
    mockGetModel.mockImplementation(() => { throw new Error('Unknown model'); });
    for (const provider of ['openai-compatible', 'anthropic', 'azure-openai']) {
      expect(createRuntimeModel({ provider, model: 'custom-alias' }).input).toEqual(['text', 'image']);
    }
    expect(createAzureChatModel('custom-deployment').input).toEqual(['text', 'image']);
    expect(createRuntimeModel({ provider: 'openai-compatible', model: 'custom-alias', supportsVision: false }).input).toEqual(['text']);
  });

  it('preserves exact registry text-only and image capabilities without mutating registry objects', async () => {
    const { createRuntimeModel } = await import('../server-config.js');
    for (const input of [['text'], ['text', 'image']] as const) {
      const registered = { id: 'registered-model', input: [...input] };
      mockGetModel.mockReturnValue(registered);
      expect(createRuntimeModel({ provider: 'openai-compatible', model: 'registered-model' }).input).toEqual(input);
      expect(createRuntimeModel({ provider: 'openai-compatible', model: 'registered-model', inputModalities: ['text'] }).input).toEqual(['text']);
      expect(registered.input).toEqual(input);
    }
  });

  it('does not borrow capability metadata from a different registry model', async () => {
    const { createRuntimeModel } = await import('../server-config.js');
    mockGetModel.mockReturnValue({ id: 'some-other-model', input: ['text'] });
    expect(createRuntimeModel({ provider: 'openai-compatible', model: 'custom-alias' }).input).toEqual(['text', 'image']);
  });

  it('supports explicit image overrides for registered models without modifying shared metadata', async () => {
    const { createRuntimeModel } = await import('../server-config.js');
    const registered = { id: 'registered-model', input: ['text'] };
    mockGetModel.mockReturnValue(registered);
    const model = createRuntimeModel({ provider: 'anthropic', model: 'registered-model', inputModalities: ['text', 'image'] });
    expect(model.input).toEqual(['text', 'image']);
    expect(registered.input).toEqual(['text']);
  });

  it('serializes user images and tool images into actual OpenAI image_url blocks', async () => {
    const { createRuntimeModel } = await import('../server-config.js');
    mockGetModel.mockImplementation(() => { throw new Error('Unknown model'); });
    // Resolve the adapter's actual pi-ai dependency: this intentionally exercises
    // the real converter rather than a local mock of image serialization.
    const require = createRequire(import.meta.url);
    const adapterURL = pathToFileURL(require.resolve('@originos/pi-agent-adapter/ai'));
    // pi-ai exposes this module only under the ESM import condition, not require.
    const converterURL = new URL('./node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js', adapterURL).href;
    const { convertMessages } = await import(/* @vite-ignore */ converterURL) as {
      convertMessages: (model: unknown, context: unknown, compat: unknown) => unknown;
    };
    const model = createRuntimeModel({ provider: 'openai-compatible', model: 'custom-alias' });
    const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aCu8AAAAASUVORK5CYII=';
    const image = { type: 'image', mimeType: 'image/png', data };
    const context = { messages: [
      { role: 'user', content: [image], timestamp: 1 },
      { role: 'assistant', api: model.api, provider: model.provider, model: model.id, content: [{ type: 'toolCall', id: 'call_image', name: 'render_image', arguments: {} }], stopReason: 'toolUse', timestamp: 2 },
      { role: 'toolResult', toolCallId: 'call_image', toolName: 'render_image', content: [image], isError: false, timestamp: 3 },
    ] };
    const messages = JSON.stringify(convertMessages(model, context, {}));
    expect(messages.split(`data:image/png;base64,${data}`)).toHaveLength(3);
    expect(messages.match(/"type":"image_url"/g)).toHaveLength(2);
    const textOnly = { ...model, input: ['text'] };
    expect(JSON.stringify(convertMessages(textOnly, context, {}))).not.toContain(`data:image/png;base64,${data}`);
  });

  it('maps anthropic auth token to bearer authToken field', async () => {
    mockGetModel.mockClear();
    const { createRuntimeModel } = await import('../server-config.js');

    const model = createRuntimeModel({
      provider: 'anthropic',
      model: 'glm-4.7-no-think',
      anthropicBaseUrl: 'https://api.example.com',
      anthropicAuthToken: 'sk-test-token',
      anthropicCredentialSource: 'anthropicAuthToken',
    }) as {
      credentialSource?: string;
      credentialAuthMode?: string;
      apiKey?: string | null;
      authToken?: string | null;
    };

    expect(model.credentialSource).toBe('anthropicAuthToken');
    expect(model.credentialAuthMode).toBe('bearer');
    expect(model.authToken).toBe('sk-test-token');
    expect(model.apiKey).toBeNull();
    expect(mockGetModel).toHaveBeenCalledWith('anthropic', 'glm-4.7-no-think');
  });

  it('maps user anthropic auth token source to bearer authToken field', async () => {
    mockGetModel.mockClear();
    const { createRuntimeModel } = await import('../server-config.js');

    const model = createRuntimeModel({
      provider: 'anthropic',
      model: 'glm-4.7-no-think',
      anthropicBaseUrl: 'https://api.example.com',
      anthropicAuthToken: 'sk-user-token',
      anthropicCredentialSource: 'user.anthropicAuthToken',
    }) as {
      credentialSource?: string;
      credentialAuthMode?: string;
      apiKey?: string | null;
      authToken?: string | null;
    };

    expect(model.credentialSource).toBe('anthropicAuthToken');
    expect(model.credentialAuthMode).toBe('bearer');
    expect(model.authToken).toBe('sk-user-token');
    expect(model.apiKey).toBeNull();
    expect(mockGetModel).toHaveBeenCalledWith('anthropic', 'glm-4.7-no-think');
  });

  it('keeps anthropic api key on apiKey field', async () => {
    mockGetModel.mockClear();
    const { createRuntimeModel } = await import('../server-config.js');

    const model = createRuntimeModel({
      provider: 'anthropic',
      model: 'glm-4.7-no-think',
      anthropicBaseUrl: 'https://api.example.com',
      anthropicApiKey: 'sk-test-key',
      anthropicCredentialSource: 'anthropicApiKey',
    }) as {
      credentialSource?: string;
      credentialAuthMode?: string;
      apiKey?: string | null;
      authToken?: string | null;
    };

    expect(model.credentialSource).toBe('anthropicApiKey');
    expect(model.credentialAuthMode).toBe('api-key');
    expect(model.apiKey).toBe('sk-test-key');
    expect(model.authToken).toBeNull();
  });

  it('maps OpenAI-compatible max token field through runtime mapping', async () => {
    const { createRuntimeModel } = await import('../server-config.js');

    const model = createRuntimeModel({
      provider: 'openai-compatible',
      model: 'gpt-5-mini',
      baseUrl: 'https://example.com/v1',
      apiKey: 'sk-test-key',
      mapping: {
        max_tokens: 'max_completion_tokens',
      },
    }) as {
      compat?: {
        maxTokensField?: string;
      };
    };

    expect(model.compat?.maxTokensField).toBe('max_completion_tokens');
  });

  it('maps an enterprise GLM alias to minimal OpenAI-compatible reasoning', async () => {
    const { createRuntimeModel } = await import('../server-config.js');

    const model = createRuntimeModel({
      provider: 'openai-compatible',
      model: 'ep-cl-glm',
      baseUrl: 'https://example.com/v1',
      apiKey: 'sk-test-key',
      thinkingLevel: 'off',
    }) as {
      reasoning?: boolean;
      compat?: { thinkingFormat?: string; supportsReasoningEffort?: boolean };
      thinkingLevelMap?: { off?: string };
    };

    expect(model.reasoning).toBe(true);
    expect(model.compat?.thinkingFormat).toBe('openai');
    expect(model.compat?.supportsReasoningEffort).toBe(true);
    expect(model.thinkingLevelMap?.off).toBe('minimal');
  });

  it('keeps native GLM model IDs on the Z.AI thinking dialect', async () => {
    const { createRuntimeModel } = await import('../server-config.js');
    const model = createRuntimeModel({
      provider: 'openai-compatible',
      model: 'glm-4.5',
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      apiKey: 'sk-test-key',
      thinkingLevel: 'off',
    }) as { reasoning?: boolean; compat?: { thinkingFormat?: string } };

    expect(model.reasoning).toBe(true);
    expect(model.compat?.thinkingFormat).toBe('zai');
  });

  it('does not send vendor thinking controls for an unknown compatible model', async () => {
    const { createRuntimeModel } = await import('../server-config.js');

    const model = createRuntimeModel({
      provider: 'openai-compatible',
      model: 'custom-chat-model',
      baseUrl: 'https://example.com/v1',
      apiKey: 'sk-test-key',
      thinkingLevel: 'off',
    }) as {
      reasoning?: boolean;
      compat?: { thinkingFormat?: string };
    };

    expect(model.reasoning).toBe(false);
    expect(model.compat?.thinkingFormat).toBe('openai');
  });

  it('extracts credential value from structured key payload before creating runtime model', async () => {
    const { createRuntimeModel } = await import('../server-config.js');

    const model = createRuntimeModel({
      provider: 'openai-compatible',
      model: 'gpt-5-mini',
      baseUrl: 'https://example.com/v1',
      apiKey: JSON.stringify([
        {
          key: 'OPENAI_API_KEY',
          value: 'sk-real-token',
          enabled: true,
        },
      ]),
      mapping: {
        max_tokens: 'max_completion_tokens',
      },
    }) as {
      apiKey?: string;
    };

    expect(model.apiKey).toBe('sk-real-token');
  });

  it('strips bearer prefix from OpenAI-compatible credential', async () => {
    const { createRuntimeModel } = await import('../server-config.js');

    const model = createRuntimeModel({
      provider: 'openai-compatible',
      model: 'gpt-5-mini',
      baseUrl: 'https://example.com/v1',
      apiKey: 'Bearer sk-real-token',
    }) as {
      apiKey?: string;
    };

    expect(model.apiKey).toBe('sk-real-token');
  });
});
