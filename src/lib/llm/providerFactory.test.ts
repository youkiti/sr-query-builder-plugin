import { AnthropicProvider } from './AnthropicProvider';
import { GeminiProvider } from './GeminiProvider';
import { OpenRouterProvider } from './OpenRouterProvider';
import { createProvider } from './providerFactory';

describe('createProvider', () => {
  test.each([
    ['anthropic', 'claude-opus-5-6'],
    ['openrouter', 'gemini-3.5-flash-lite'],
  ] as const)('provider: %s でモデル省略なら %s を使う', (providerId, model) => {
    const provider = createProvider({ provider: providerId, apiKey: 'k' });
    expect(provider.providerId).toBe(providerId);
    expect(provider.model).toBe(model);
  });

  test('provider: gemini を明示すると GeminiProvider が返る（後方互換）', () => {
    const provider = createProvider({ provider: 'gemini', apiKey: 'k' });
    expect(provider).toBeInstanceOf(GeminiProvider);
    expect(provider.providerId).toBe('gemini');
    expect(provider.model).toBe('gemini-3.5-flash-lite');
  });

  test('provider: openrouter を明示すると OpenRouterProvider が返る', () => {
    const provider = createProvider({
      provider: 'openrouter',
      apiKey: 'k',
      model: 'qwen/qwen3-235b-a22b-2507',
    });
    expect(provider).toBeInstanceOf(OpenRouterProvider);
    expect(provider.providerId).toBe('openrouter');
    expect(provider.model).toBe('qwen/qwen3-235b-a22b-2507');
  });

  test('provider 省略時は model から openrouter を自動解決する', () => {
    const provider = createProvider({ apiKey: 'k', model: 'qwen/qwen3-235b-a22b-2507' });
    expect(provider).toBeInstanceOf(OpenRouterProvider);
    expect(provider.providerId).toBe('openrouter');
  });

  test('provider 省略時は model から gemini を自動解決する', () => {
    const provider = createProvider({ apiKey: 'k', model: 'gemini-3.5-flash' });
    expect(provider).toBeInstanceOf(GeminiProvider);
    expect(provider.providerId).toBe('gemini');
  });

  test('model も provider も省略すると DEFAULT_MODEL の AnthropicProvider が返る', () => {
    const provider = createProvider({ apiKey: 'k' });
    expect(provider).toBeInstanceOf(AnthropicProvider);
    expect(provider.providerId).toBe('anthropic');
    expect(provider.model).toBe('claude-opus-5-6');
  });

  test('model / fetch オプションを渡せる', () => {
    const fetchMock = jest.fn() as unknown as typeof fetch;
    const provider = createProvider({
      provider: 'gemini',
      apiKey: 'k',
      model: 'gemini-3.5-flash',
      fetch: fetchMock,
    });
    expect(provider.model).toBe('gemini-3.5-flash');
  });

  test('明示した model 文字列はそのまま GeminiProvider へ渡る（pass-through）', () => {
    const provider = createProvider({
      provider: 'gemini',
      apiKey: 'k',
      model: 'gemini-2.5-flash',
    });
    expect(provider.model).toBe('gemini-2.5-flash');
  });
});

test.each([undefined, 'anthropic'] as const)('Anthropic の解決と effort の引き渡し: %s', async (provider) => {
  const fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
  const result = createProvider({ provider, apiKey: 'test-key', model: 'claude-opus-5-6', fetch, effort: 'max' });
  expect(result).toBeInstanceOf(AnthropicProvider);
  await result.chat([]);
  expect(JSON.parse(fetch.mock.calls[0][1].body).output_config).toEqual({ effort: 'max' });
});

test.each(['qwen/qwen4-35b-a3b', 'qwen/qwen4-35b-a3b:tee'])('許可モデルだけ提供元と推論を指定する %s', async (model) => {
  const fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ choices: [{ message: {} }] }) });
  await createProvider({ model, apiKey: 'fake', fetch }).chat([]);
  const body = JSON.parse(fetch.mock.calls[0]![1].body);
  if (model.endsWith(':tee')) expect(body).toEqual({ model, messages: [] });
  else expect(body).toMatchObject({ provider: { only: ['featherless/bf16'] }, reasoning: { effort: 'medium' } });
});

test.each(['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-sol'])('直接接続の推論設定 %s', async model => {
  const fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ output: [] }) });
  const provider = createProvider({ model, apiKey: 'dummy', fetch });
  expect(provider.providerId).toBe('openai');
  await provider.chat([]);
  expect(JSON.parse(fetch.mock.calls[0]![1].body).reasoning)
    .toEqual(model === 'gpt-6.1-sol' ? undefined : { effort: 'medium' });
  expect(createProvider({ model: 'openai/' + model, apiKey: 'dummy' }).providerId).toBe('openrouter');
});
