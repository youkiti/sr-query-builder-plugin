import { SHEET_HEADERS } from '@/domain/sheetsSchema';
import {
  LlmApiKeyMissingError,
  STORAGE_KEY_GEMINI,
  STORAGE_KEY_OPENAI,
  STORAGE_KEY_LLM_MODEL,
  STORAGE_KEY_OPENROUTER,
  buildLlmProviderFactory,
  getGeminiApiKey,
  resolveSelectedModelKey,
  getOpenRouterApiKey,
  getAnthropicApiKey,
  STORAGE_KEY_ANTHROPIC,
} from './llmProviderService';
import type { ProjectStoreDeps } from '@/features/project';

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response;
}

function memoryStore(initial: Record<string, unknown> = {}): {
  store: ProjectStoreDeps;
  data: Record<string, unknown>;
} {
  const data = { ...initial };
  return {
    data,
    store: {
      read: async <T>(key: string) => data[key] as T | undefined,
      write: async (items) => {
        Object.assign(data, items);
      },
    },
  };
}

describe('getGeminiApiKey', () => {
  test('chrome.storage の値を返す', async () => {
    const { store } = memoryStore({ [STORAGE_KEY_GEMINI]: 'k' });
    await expect(getGeminiApiKey(store)).resolves.toBe('k');
  });

  test('未定義 / 空文字なら null', async () => {
    await expect(getGeminiApiKey(memoryStore().store)).resolves.toBeNull();
    await expect(
      getGeminiApiKey(memoryStore({ [STORAGE_KEY_GEMINI]: '' }).store)
    ).resolves.toBeNull();
  });
});

describe('getOpenRouterApiKey', () => {
  test('chrome.storage の値を返す', async () => {
    const { store } = memoryStore({ [STORAGE_KEY_OPENROUTER]: 'or' });
    await expect(getOpenRouterApiKey(store)).resolves.toBe('or');
  });

  test('未定義 / 空文字なら null', async () => {
    await expect(getOpenRouterApiKey(memoryStore().store)).resolves.toBeNull();
    await expect(
      getOpenRouterApiKey(memoryStore({ [STORAGE_KEY_OPENROUTER]: '' }).store)
    ).resolves.toBeNull();
  });
});

describe('resolveSelectedModelKey', () => {
  test.each([
    [undefined, 'a', undefined, undefined, 'claude-opus-5-6', 'anthropic', 'Anthropic', 'a'],
    [undefined, 'a', 'g', undefined, 'claude-opus-5-6', 'anthropic', 'Anthropic', 'a'],
    [undefined, undefined, 'g', undefined, 'gemini-3.5-flash-lite', 'gemini', 'Gemini', 'g'],
    [undefined, undefined, undefined, undefined, 'claude-opus-5-6', 'anthropic', 'Anthropic', null],
    [undefined, undefined, undefined, 'or', 'claude-opus-5-6', 'anthropic', 'Anthropic', null],
    ['gemini-3.5-flash', 'a', 'g', 'or', 'gemini-3.6-flash', 'gemini', 'Gemini', 'g'],
    ['gemini-3.5-flash', 'a', undefined, 'or', 'gemini-3.6-flash', 'gemini', 'Gemini', null],
    ['qwen/qwen3-235b-a22b-2507', 'a', 'g', 'or', 'qwen/qwen3-235b-a22b-2507', 'openrouter', 'OpenRouter', 'or'],
    ['qwen/qwen3-235b-a22b-2507', 'a', 'g', undefined, 'qwen/qwen3-235b-a22b-2507', 'openrouter', 'OpenRouter', null],
    ['claude-opus-5-5', 'a', 'g', 'or', 'claude-opus-5-6', 'anthropic', 'Anthropic', 'a'],
    ['claude-sonnet-5-5', 'a', 'g', 'or', 'claude-sonnet-5-5', 'anthropic', 'Anthropic', 'a'],
    ['claude-sonnet-5-5', undefined, 'g', 'or', 'claude-sonnet-5-5', 'anthropic', 'Anthropic', null],
  ])('保存モデル=%s Anthropic=%s Gemini=%s OpenRouter=%s', async (
    savedModel, anthropic, gemini, openrouter, model, providerId, providerName, apiKey
  ) => {
    const { store } = memoryStore({
      [STORAGE_KEY_LLM_MODEL]: savedModel,
      [STORAGE_KEY_ANTHROPIC]: anthropic,
      [STORAGE_KEY_GEMINI]: gemini,
      [STORAGE_KEY_OPENROUTER]: openrouter,
    });
    await expect(resolveSelectedModelKey(store)).resolves.toEqual({
      model, providerId, providerName, apiKey,
    });
  });
});

describe('buildLlmProviderFactory', () => {
  const stubGoogle = () =>
    ({
      fetch: jest.fn(),
      getAccessToken: jest.fn().mockResolvedValue('t'),
    }) as unknown as Parameters<typeof buildLlmProviderFactory>[0]['google'];

  test('モデル未保存でキーが無いと LlmApiKeyMissingError(Anthropic)', async () => {
    const { store } = memoryStore();
    await expect(
      buildLlmProviderFactory({
        google: stubGoogle(),
        store,
        llmLogFolderId: 'F',
        spreadsheetId: 'S',
      })
    ).rejects.toMatchObject({
      name: 'LlmApiKeyMissingError',
      message: expect.stringContaining('Anthropic API キー'),
    });
  });

  test.each([
    ['a', undefined, 'claude-opus-5-6', 'anthropic'],
    [undefined, 'g', 'gemini-3.5-flash-lite', 'gemini'],
    ['a', 'g', 'claude-opus-5-6', 'anthropic'],
  ])('モデル未保存で Anthropic=%s Gemini=%s なら %s / %s', async (anthropic, gemini, model, providerId) => {
    const { store } = memoryStore({
      [STORAGE_KEY_ANTHROPIC]: anthropic,
      [STORAGE_KEY_GEMINI]: gemini,
    });
    const factory = await buildLlmProviderFactory({
      google: stubGoogle(), store, llmLogFolderId: 'F', spreadsheetId: 'S',
    });
    expect(factory.model).toBe(model);
    expect(factory.providerId).toBe(providerId);
    expect(factory.forPurpose('extract_protocol')).toMatchObject({ model, providerId });
  });

  test('OpenRouter キーだけでモデル未保存なら Anthropic キー不足になる', async () => {
    const { store } = memoryStore({ [STORAGE_KEY_OPENROUTER]: 'or' });
    await expect(buildLlmProviderFactory({
      google: stubGoogle(), store, llmLogFolderId: 'F', spreadsheetId: 'S',
    })).rejects.toThrow(new LlmApiKeyMissingError('Anthropic'));
  });

  test('OpenRouter モデル選択時に OpenRouter キーが無いと LlmApiKeyMissingError(OpenRouter)', async () => {
    const { store } = memoryStore({
      [STORAGE_KEY_LLM_MODEL]: 'qwen/qwen3-235b-a22b-2507',
    });
    let caught: unknown;
    try {
      await buildLlmProviderFactory({
        google: stubGoogle(),
        store,
        llmLogFolderId: 'F',
        spreadsheetId: 'S',
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(LlmApiKeyMissingError);
    expect((caught as Error).message).toContain('OpenRouter API キー');
  });

  test('選択モデルが OpenRouter なら OpenRouterProvider が生成される', async () => {
    const { store } = memoryStore({
      [STORAGE_KEY_LLM_MODEL]: 'qwen/qwen3-235b-a22b-2507',
      [STORAGE_KEY_OPENROUTER]: 'OR-KEY',
    });
    const factory = await buildLlmProviderFactory({
      google: stubGoogle(),
      store,
      llmLogFolderId: 'F',
      spreadsheetId: 'S',
    });
    const provider = factory.forPurpose('extract_protocol');
    expect(provider.providerId).toBe('openrouter');
    expect(provider.model).toBe('qwen/qwen3-235b-a22b-2507');
  });

  test('deps.model の上書きは storage の選択モデルより優先される', async () => {
    const { store } = memoryStore({
      [STORAGE_KEY_LLM_MODEL]: 'qwen/qwen3-235b-a22b-2507',
      [STORAGE_KEY_GEMINI]: 'G-KEY',
    });
    const factory = await buildLlmProviderFactory({
      google: stubGoogle(),
      store,
      llmLogFolderId: 'F',
      spreadsheetId: 'S',
      model: 'gemini-3.5-flash',
    });
    const provider = factory.forPurpose('extract_protocol');
    expect(provider.providerId).toBe('gemini');
    expect(provider.model).toBe('gemini-3.5-flash');
  });

  test('factory.forPurpose が GeminiProvider を返し、chat 後に Drive と Sheets に書く', async () => {
    const { store } = memoryStore({ [STORAGE_KEY_GEMINI]: 'KEY' });
    const fetchMock = jest
      .fn()
      // GeminiProvider のレスポンス
      .mockResolvedValueOnce(
        jsonResponse({
          candidates: [{ content: { parts: [{ text: 'OK' }] } }],
          usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 5 },
        })
      )
      // Drive: prompt.json
      .mockResolvedValueOnce(jsonResponse({ id: 'd1', webViewLink: 'https://drive/p' }))
      // Drive: response.json
      .mockResolvedValueOnce(jsonResponse({ id: 'd2', webViewLink: 'https://drive/r' }))
      // Sheets: 見出し確認
      .mockResolvedValueOnce(jsonResponse({ values: [SHEET_HEADERS.LLMApiLog] }))
      // Sheets: append LLMApiLog
      .mockResolvedValueOnce(jsonResponse({}));
    const google = {
      fetch: fetchMock as unknown as typeof fetch,
      getAccessToken: jest.fn().mockResolvedValue('t'),
    };
    const factory = await buildLlmProviderFactory({
      google,
      store,
      llmLogFolderId: 'LOG-FOLDER',
      spreadsheetId: 'SHEET-1',
      model: 'gemini-2.5-flash',
    });
    const provider = factory.forPurpose('extract_protocol');
    expect(provider.providerId).toBe('gemini');
    expect(provider.model).toBe('gemini-2.5-flash');
    const result = await provider.chat([{ role: 'user', content: 'hi' }]);
    expect(result.text).toBe('OK');

    const calls = fetchMock.mock.calls.map((c) => c[0] as string);
    // Gemini、Drive 2 件、見出し確認、Sheets 追記の順
    expect(calls[0]).toContain('generativelanguage.googleapis.com');
    expect(calls[1]).toContain('/upload/drive/v3/files');
    expect(calls[2]).toContain('/upload/drive/v3/files');
    expect(calls[3]).toContain('SHEET-1/values/LLMApiLog');

    // Drive へのリクエスト本文は parentId=LOG-FOLDER を含む
    const driveBody = (fetchMock.mock.calls[1][1] as RequestInit).body as string;
    expect(driveBody).toContain('"parents":["LOG-FOLDER"]');

    // Sheets へ書き込まれる行が SHEET_HEADERS.LLMApiLog の順
    const sheetBody = JSON.parse(
      (fetchMock.mock.calls[4][1] as RequestInit).body as string
    ) as { values: (string | number | boolean | null)[][] };
    const row = sheetBody.values[0]!;
    expect(row).toHaveLength(SHEET_HEADERS.LLMApiLog.length);
    const map: Record<string, unknown> = {};
    SHEET_HEADERS.LLMApiLog.forEach((k, i) => {
      map[k] = row[i];
    });
    expect(map['provider']).toBe('gemini');
    expect(map['purpose']).toBe('extract_protocol');
    expect(map['tokens_in']).toBe(3);
    expect(map['tokens_out']).toBe(5);
    // null フィールドは appendRow が空文字に変換
    expect(map['cost_estimate_usd']).toBe('');
    expect(map['error']).toBe('');
  });
});

test('optimize_query は送信ごとに hook と新しい signal を使い、ログも試行ごとに残す', async () => {
  const { store } = memoryStore({ [STORAGE_KEY_GEMINI]: 'test' });
  let sends = 0;
  const signals: AbortSignal[] = [];
  const beforeAttempt = jest.fn().mockResolvedValue(undefined);
  const fetch = jest.fn().mockImplementation(async (url: string, init: RequestInit) => {
    if (url.includes('generativelanguage.googleapis.com')) {
      sends += 1;
      expect(beforeAttempt).toHaveBeenCalledTimes(sends);
      signals.push(init.signal as AbortSignal);
      if (sends === 1) return { ok: false, status: 429, text: async () => '混雑' };
      return jsonResponse({ candidates: [{ content: { parts: [{ text: 'OK' }] } }] });
    }
    expect(init.signal).toBeUndefined();
    return jsonResponse({ id: 'log', webViewLink: 'https://drive/log' });
  });
  const factory = await buildLlmProviderFactory({ store,
    google: { fetch, getAccessToken: async () => 'test' }, llmLogFolderId: 'folder', spreadsheetId: 'sheet' });
  const result = await factory.forPurpose('optimize_query', undefined, {
    beforeAttempt, createSignal: () => new AbortController().signal, sleep: async () => undefined,
  }).chat([]);
  expect(result.text).toBe('OK');
  expect(signals).toHaveLength(2);
  expect(signals[0]).not.toBe(signals[1]);
  expect(fetch.mock.calls.filter(([url]) => (url as string).includes('/values/LLMApiLog') && (url as string).includes(':append'))).toHaveLength(2);
  expect(fetch.mock.calls.filter(([url]) => (url as string).includes('/upload/drive/'))).toHaveLength(4);
});

test.each([undefined, '', 'test-anthropic-key'])('Anthropic キーの読み取りと不足エラー: %s', async (key) => {
  const { store } = memoryStore({ [STORAGE_KEY_LLM_MODEL]: 'claude-opus-5-6', [STORAGE_KEY_ANTHROPIC]: key });
  await expect(getAnthropicApiKey(store)).resolves.toBe(key || null);
  const fetch = jest.fn().mockResolvedValue(jsonResponse({ content: [{ type: 'text', text: 'ok' }],
    id: 'log', webViewLink: 'https://example.test/log', usage: { input_tokens: 2, output_tokens: 3 } }));
  const result = buildLlmProviderFactory({ store, google: { fetch, getAccessToken: async () => 'token' },
    llmLogFolderId: 'F', spreadsheetId: 'S' });
  if (!key) {
    await expect(result).rejects.toBeInstanceOf(LlmApiKeyMissingError);
    await expect(result).rejects.toThrow('Anthropic');
  } else {
    const provider = (await result).forPurpose('extract_protocol');
    expect(provider.providerId).toBe('anthropic');
    expect(provider.model).toBe('claude-opus-5-6');
    await expect(provider.chat([{ role: 'user', content: 'q' }])).resolves.toMatchObject({ text: 'ok' });
    expect(fetch).toHaveBeenCalledWith('https://api.anthropic.com/v1/messages', expect.objectContaining({
      headers: expect.objectContaining({ 'x-api-key': key }),
    }));
  }
});

test.each([
  ['claude-opus-5-6', 'anthropic', STORAGE_KEY_ANTHROPIC],
  ['gemini-3.5-flash-lite', 'gemini', STORAGE_KEY_GEMINI],
  ['openai/gpt-test', 'openrouter', STORAGE_KEY_OPENROUTER],
])('解決したプロバイダを保持し Anthropic にだけ medium を指定: %s', async (model, providerId, key) => {
  const { store } = memoryStore({ [STORAGE_KEY_LLM_MODEL]: model, [key!]: 'fake' });
  const fetch = jest.fn().mockResolvedValue(jsonResponse({ content: [{ type: 'text', text: 'ok' }],
    candidates: [{ content: { parts: [{ text: 'ok' }] } }], choices: [{ message: { content: 'ok' } }],
    id: 'log', webViewLink: 'https://example.test/log' }));
  const factory = await buildLlmProviderFactory({ store, google: { fetch, getAccessToken: async () => 'token' }, llmLogFolderId: 'F', spreadsheetId: 'S' });
  expect(factory.providerId).toBe(providerId);
  await factory.forPurpose('draft_agent').chat([{ role: 'user', content: 'q' }]);
  const body = JSON.parse(fetch.mock.calls[0]![1].body);
  if (providerId === 'anthropic') expect(body.output_config.effort).toBe('medium');
  else expect(body.output_config).toBeUndefined();
});

test.each(['drive', 'sheets'] as const)('%s の保存失敗でも応答トークンから費用を通知する', async (failure) => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    const { store } = memoryStore({ [STORAGE_KEY_GEMINI]: 'fake' });
    const fetch = jest.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('generativelanguage')) return jsonResponse({ usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 20 } });
      if (url.includes('/upload/drive')) {
        if (failure === 'drive') throw new Error('保存失敗');
        return jsonResponse({ id: 'log', webViewLink: 'fake-link' });
      }
      if (init?.method === 'GET') return jsonResponse({ values: [SHEET_HEADERS.LLMApiLog] });
      throw new Error('保存失敗');
    });
    const onCostAccumulate = jest.fn();
    const factory = await buildLlmProviderFactory({ store, google: { fetch: fetch as typeof globalThis.fetch,
      getAccessToken: async () => 'fake' }, llmLogFolderId: 'folder', spreadsheetId: 'sheet', onCostAccumulate });
    await expect(factory.forPurpose('draft_block').chat([])).resolves.toMatchObject({ tokensIn: 10, tokensOut: 20 });
    expect(onCostAccumulate).toHaveBeenCalledTimes(1);
    expect(onCostAccumulate.mock.calls[0]![0]).toBeGreaterThan(0);
  } finally { warn.mockRestore(); }
});

test.each([
  ['gemini-test', 'apiKeys.gemini', '1.0.0+standard'],
  ['claude-test', 'apiKeys.anthropic', '1.0.0+anthropic'],
])('見出し確認が失敗してもログ追記とプロンプト版の解決を続ける: %s', async (model, key, promptVersion) => {
  const { store } = memoryStore({ [STORAGE_KEY_LLM_MODEL]: model, [key]: 'fake' });
  let headerFailed = false;
  const fetch = jest.fn(async (url: string, init?: RequestInit) => {
    if (url.includes('/upload/drive')) return jsonResponse({ id: 'log', webViewLink: 'fake-link' });
    if (url.includes('/values/LLMApiLog') && init?.method === 'GET') {
      if (!headerFailed) { headerFailed = true; throw new Error('見出しの通信失敗'); }
      return jsonResponse({ values: [SHEET_HEADERS.LLMApiLog] });
    }
    return jsonResponse({});
  });
  const google = { fetch: fetch as typeof globalThis.fetch, getAccessToken: async () => 'fake' };
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    const factory = await buildLlmProviderFactory({ store, google, llmLogFolderId: 'folder', spreadsheetId: 'sheet' });
    await factory.forPurpose('extract_protocol').chat([]);
    await factory.forPurpose('extract_protocol').chat([]);
    const appends = fetch.mock.calls.filter(([url]) => url.includes(':append'));
    expect(appends).toHaveLength(2);
    for (const [, init] of appends) {
      const row = JSON.parse(init!.body as string).values[0];
      expect(row[SHEET_HEADERS.LLMApiLog.indexOf('prompt_version')]).toBe(promptVersion);
    }
    const uploads = fetch.mock.calls.filter(([url]) => url.includes('/upload/drive'));
    expect(uploads[0]![1]!.body).toContain(promptVersion);
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'GET')).toHaveLength(2);
    expect(warn).toHaveBeenCalledTimes(1);
  } finally { warn.mockRestore(); }
});

test.each(['chat', 'chatWithTools'] as const)('同意拒否なら %s の送信・ログ・再試行を始めない', async (method) => {
  const { store } = memoryStore({ [STORAGE_KEY_ANTHROPIC]: 'fake' });
  const fetch = jest.fn();
  const { AiConsentDeclinedError } = await import('./aiConsentService');
  const ensureAiConsent = jest.fn(async () => { throw new AiConsentDeclinedError(); });
  const factory = await buildLlmProviderFactory({
    google: { fetch, getAccessToken: async () => 'fake' }, store,
    llmLogFolderId: 'F', spreadsheetId: 'S', ensureAiConsent,
  });
  const beforeAttempt = jest.fn();
  const provider = factory.forPurpose('draft_agent', undefined, { beforeAttempt });
  const request = method === 'chat' ? provider.chat([{ role: 'user', content: '本文' }])
    : provider.chatWithTools!('指示', [{ role: 'user', content: '本文' }], []);
  await expect(request).rejects.toThrow('AI への送信に同意しなかったため中止しました');
  expect(ensureAiConsent).toHaveBeenCalledTimes(1);
  expect(ensureAiConsent).toHaveBeenCalledWith('anthropic');
  expect(factory.usedOn?.()).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
  expect(beforeAttempt).not.toHaveBeenCalled();
});

test('同意を待ってから送信する', async () => {
  const { store } = memoryStore({ [STORAGE_KEY_GEMINI]: 'fake', [STORAGE_KEY_LLM_MODEL]: 'gemini-3.5-flash' });
  let accept!: () => void;
  const consent = new Promise<void>((resolve) => { accept = resolve; });
  const fetch = jest.fn(async () => { throw new Error('テスト用の送信終了'); });
  const factory = await buildLlmProviderFactory({
    google: { fetch, getAccessToken: async () => 'fake' }, store,
    llmLogFolderId: 'F', spreadsheetId: 'S', ensureAiConsent: async () => consent,
  });
  const request = factory.forPurpose('extract_protocol').chat([{ role: 'user', content: '本文' }]);
  const rejected = expect(request).rejects.toThrow('テスト用の送信終了');
  await Promise.resolve();
  expect(fetch).not.toHaveBeenCalled();
  accept();
  await rejected;
  expect(fetch).toHaveBeenCalled();
});

test.each(['claude-opus-5-6', 'openai/gpt-test'])('送信先の許可が無いと送信せず、再試行しない: %s', async (model) => {
  const fetch = jest.fn();
  const hostPermissions = { contains: jest.fn().mockResolvedValue(false), request: jest.fn() };
  const factory = await buildLlmProviderFactory({
    google: { fetch, getAccessToken: async () => 'token' },
    store: memoryStore({ [STORAGE_KEY_ANTHROPIC]: 'key', [STORAGE_KEY_OPENROUTER]: 'key' }).store,
    model, spreadsheetId: 'sheet', llmLogFolderId: 'logs', hostPermissions,
  });
  const provider = factory.forPurpose('draft_block');
  await expect(provider.chat([{ role: 'user', content: 'protocol' }])).rejects.toMatchObject({ name: 'LlmHostPermissionMissingError' });
  if (provider.chatWithTools) {
    await expect(provider.chatWithTools('system', [{ role: 'user', content: 'protocol' }], [])).rejects.toMatchObject({ name: 'LlmHostPermissionMissingError' });
  }
  expect(fetch).not.toHaveBeenCalled();
  expect(hostPermissions.request).not.toHaveBeenCalled();
  expect(factory.usedOn?.()).toBeNull();
});

test('失敗した試行を除き、UTC の日をまたぐ応答を試行開始日で集計する', async () => {
  const { store } = memoryStore({ [STORAGE_KEY_GEMINI]: 'test' });
  let sends = 0;
  const fetch = jest.fn().mockImplementation(async (url: string) => {
    if (!url.includes('generativelanguage.googleapis.com')) {
      return jsonResponse({ id: 'log', webViewLink: 'https://drive/log', values: [SHEET_HEADERS.LLMApiLog] });
    }
    sends += 1;
    if (sends === 1) return { ok: false, status: 429, text: async () => '混雑' };
    jest.setSystemTime(new Date('2026-12-13T00:00:01Z'));
    return jsonResponse({ candidates: [{ content: { parts: [{ text: 'OK' }] } }] });
  });
  jest.useFakeTimers();
  try {
    jest.setSystemTime(new Date('2026-12-11T23:59:59Z'));
    const factory = await buildLlmProviderFactory({ store, google: { fetch, getAccessToken: async () => 'test' },
      llmLogFolderId: 'folder', spreadsheetId: 'sheet' });
    expect(factory.usedOn?.()).toBeNull();
    await factory.forPurpose('draft_block', undefined, { sleep: async () => {
      expect(factory.usedOn?.()).toBeNull();
      jest.setSystemTime(new Date('2026-12-12T23:59:59Z'));
    } }).chat([]);
    expect(factory.usedOn?.()).toEqual({ first: '2026-12-12', last: '2026-12-12' });
    await factory.forPurpose('suggest_mesh').chat([]);
    expect(factory.usedOn?.()).toEqual({ first: '2026-12-12', last: '2026-12-13' });
  } finally { jest.useRealTimers(); }
});

test.each([0.5, 0, null])('Qwen4 は送信許可と同意を確認し、道具と抽出の版・費用を記録する（報告額 %s）', async (cost) => {
  const model = 'qwen/qwen4-35b-a3b';
  const { store } = memoryStore({ [STORAGE_KEY_LLM_MODEL]: model, [STORAGE_KEY_OPENROUTER]: 'dummy' });
  const order: string[] = [];
  const rows: Record<string, unknown>[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    if (String(url).includes('openrouter.ai')) {
      order.push('送信');
      return jsonResponse({ model: 'reported', choices: [{ message: { content: '結果' } }],
        usage: { prompt_tokens: 1_000_000, completion_tokens: 0, cost } });
    }
    if (String(url).includes(':append')) {
      const row = JSON.parse(String(init?.body)).values[0];
      rows.push(Object.fromEntries(SHEET_HEADERS.LLMApiLog.map((key, i) => [key, row[i]])));
    }
    return jsonResponse({ id: 'log', webViewLink: 'link', values: [SHEET_HEADERS.LLMApiLog] });
  };
  const contains = jest.fn(async () => { order.push('許可'); return true; });
  const onCostAccumulate = jest.fn();
  const factory = await buildLlmProviderFactory({
    store, google: { fetch, getAccessToken: async () => 'fake' }, spreadsheetId: 'sheet', llmLogFolderId: 'folder',
    executedBy: 'tester', onCostAccumulate, hostPermissions: { contains, request: jest.fn() },
    ensureAiConsent: async (provider) => { order.push('同意 ' + provider); },
  });
  await factory.forPurpose('draft_agent').chatWithTools!('指示', [], []);
  expect(order).toEqual(['許可', '同意 openrouter', '送信']);
  expect(contains).toHaveBeenCalledWith({ origins: ['https://openrouter.ai/*'] });
  expect(rows[0]).toMatchObject({ provider: 'openrouter', model, model_reported: 'reported', purpose: 'draft_agent',
    prompt_version: '1.1.0', executed_by: 'tester', cost_estimate_usd: cost ?? 0.06 });
  expect(onCostAccumulate.mock.calls).toEqual([[cost ?? 0.06]]);
  const day = String(rows[0]!.timestamp).slice(0, 10);
  expect(day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(factory.usedOn?.()).toEqual({ first: day, last: day });
  await factory.forPurpose('extract_protocol').chat([]);
  expect(rows[1]?.prompt_version).toBe('1.0.0+anthropic');
});

test('Qwen4 は同意を断ると道具の要求もログも送らない', async () => {
  const fetch = jest.fn();
  const factory = await buildLlmProviderFactory({
    store: memoryStore({ [STORAGE_KEY_OPENROUTER]: 'dummy' }).store, model: 'qwen/qwen4-35b-a3b',
    google: { fetch, getAccessToken: async () => 'fake' }, spreadsheetId: 'sheet', llmLogFolderId: 'folder',
    ensureAiConsent: async () => { throw new Error('同意拒否'); },
  });
  await expect(factory.forPurpose('draft_agent').chatWithTools!('指示', [], [])).rejects.toThrow('同意拒否');
  expect(fetch.mock.calls.length).toBe(0);
  expect(factory.usedOn?.()).toBeNull();
});

test('Astra は送信許可、同意の順で確認し、費用を記録する', async () => {
  const model = 'gpt-6.3-astra';
  const { store } = memoryStore({ [STORAGE_KEY_LLM_MODEL]: model, [STORAGE_KEY_OPENAI]: 'dummy' });
  const order: string[] = [];
  const rows: Record<string, unknown>[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    if (String(url).includes('api.openai.com')) {
      order.push('送信');
      return jsonResponse({ model: 'reported', output: [],
        usage: { input_tokens: 100_000, output_tokens: 0, input_tokens_details: { cached_tokens: 100_000 } } });
    }
    if (String(url).includes(':append')) {
      const row = JSON.parse(String(init?.body)).values[0];
      rows.push(Object.fromEntries(SHEET_HEADERS.LLMApiLog.map((key, i) => [key, row[i]])));
    }
    return jsonResponse({ id: 'log', webViewLink: 'link', values: [SHEET_HEADERS.LLMApiLog] });
  };
  const contains = jest.fn(async () => { order.push('許可'); return true; });
  const onCostAccumulate = jest.fn();
  const factory = await buildLlmProviderFactory({
    store, google: { fetch, getAccessToken: async () => 'fake' }, spreadsheetId: 'sheet', llmLogFolderId: 'folder',
    executedBy: 'tester', onCostAccumulate, hostPermissions: { contains, request: jest.fn() },
    ensureAiConsent: async (provider) => { order.push('同意 ' + provider); },
  });
  await factory.forPurpose('draft_agent').chatWithTools!('指示', [], []);
  expect(order).toEqual(['許可', '同意 openai', '送信']);
  expect(contains).toHaveBeenCalledWith({ origins: ['https://api.openai.com/*'] });
  expect(rows[0]?.cost_estimate_usd).toBeCloseTo(0.04, 10);
  expect(rows[0]).toMatchObject({ provider: 'openai', model, model_reported: 'reported', purpose: 'draft_agent',
    prompt_version: '1.1.0', executed_by: 'tester' });
  expect(onCostAccumulate.mock.calls[0]![0]).toBeCloseTo(0.04, 10);
  const day = String(rows[0]!.timestamp).slice(0, 10);
  expect(day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(factory.usedOn?.()).toEqual({ first: day, last: day });
  await factory.forPurpose('extract_protocol').chat([]);
  expect(rows[1]?.prompt_version).toBe('1.0.0+anthropic');
});

test('OpenAI のキーだけでは自動選択せず、Sol の明示選択でそのキーを使う', async () => {
  const { store, data } = memoryStore({ [STORAGE_KEY_OPENAI]: 'dummy' });
  const initial = await resolveSelectedModelKey(store);
  expect(initial.model).toBe('claude-opus-5-6');
  expect(initial.apiKey === null).toBe(true);
  data[STORAGE_KEY_LLM_MODEL] = 'gpt-6.2-sol';
  const selected = await resolveSelectedModelKey(store);
  expect(selected.providerName).toBe('OpenAI');
  expect(selected.apiKey === data[STORAGE_KEY_OPENAI]).toBe(true);
});

test('OpenAI のキーがないときは他社のキーを使わない', async () => {
  const { store } = memoryStore({ [STORAGE_KEY_GEMINI]: 'dummy', [STORAGE_KEY_LLM_MODEL]: 'gpt-6.3-astra' });
  await expect(resolveSelectedModelKey(store)).resolves.toMatchObject({ providerName: 'OpenAI', apiKey: null });
  await expect(buildLlmProviderFactory({ store, google: { fetch: jest.fn(), getAccessToken: async () => 'fake' },
    spreadsheetId: 'sheet', llmLogFolderId: 'folder' })).rejects.toThrow('OpenAI API キーが未設定です。');
});

test.each(['許可なし', '同意拒否', '同意処理なし'])('Astra は %s で通常の要求も道具も送信しない', async condition => {
  const fetch = jest.fn();
  const factory = await buildLlmProviderFactory({
    store: memoryStore({ [STORAGE_KEY_OPENAI]: 'dummy' }).store, model: 'gpt-6.3-astra',
    google: { fetch, getAccessToken: async () => 'fake' }, spreadsheetId: 'sheet', llmLogFolderId: 'folder',
    hostPermissions: { contains: async () => condition !== '許可なし', request: jest.fn() },
    ensureAiConsent: condition === '同意処理なし' ? undefined : async () => { throw new Error('同意拒否'); },
  });
  const provider = factory.forPurpose('draft_agent');
  const expected = condition === '許可なし' ? 'OpenAI への送信を許可' : '同意';
  await expect(provider.chat([])).rejects.toThrow(expected);
  await expect(provider.chatWithTools!('指示', [], [])).rejects.toThrow(expected);
  expect(fetch.mock.calls.length).toBe(0);
});

test.each([
  ['schema_enforcement_failed', '成功', 3],
  ['schema_enforcement_failed', 'schema_enforcement_failed', 3],
  ['max_tokens', 'truncated', 1],
  ['refusal', 'refusal', 1],
  ['pause_turn', 'unexpected_stop', 1],
] as const)('保存済み Opus 5.5 を 5.6 で送信し、%s → %s の全試行を計上する', async (reason, outcome, attempts) => {
  const { store } = memoryStore({ [STORAGE_KEY_LLM_MODEL]: 'claude-opus-5-5', [STORAGE_KEY_ANTHROPIC]: 'fake' });
  const rows: Record<string, unknown>[] = [];
  const sends: string[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    if (String(url).includes('api.anthropic.com')) {
      sends.push(JSON.parse(String(init?.body)).model);
      return jsonResponse({ model: 'reported', content: [{ type: 'text', text: '{}' }],
        stop_reason: outcome === '成功' && sends.length === 3 ? 'end_turn' : reason,
        usage: { input_tokens: 1000000, output_tokens: 1000000 } });
    }
    if (String(url).includes(':append')) {
      const row = JSON.parse(String(init?.body)).values[0];
      rows.push(Object.fromEntries(SHEET_HEADERS.LLMApiLog.map((key, i) => [key, row[i]])));
    }
    return jsonResponse({ id: 'log', webViewLink: 'link', values: [SHEET_HEADERS.LLMApiLog] });
  };
  const ensureAiConsent = jest.fn(async () => undefined);
  let cost = 0;
  const factory = await buildLlmProviderFactory({
    store, google: { fetch, getAccessToken: async () => 'fake' }, spreadsheetId: 'sheet', llmLogFolderId: 'folder',
    hostPermissions: { contains: async () => true, request: jest.fn() }, ensureAiConsent,
    onCostAccumulate: amount => { cost += amount; },
  });
  expect(factory.model).toBe('claude-opus-5-6');
  const beforeAttempt = jest.fn();
  const provider = factory.forPurpose('extract_protocol', undefined, {
    beforeAttempt, sleep: async () => { expect(factory.usedOn?.()).toBeNull(); },
  });
  const result = provider.chat([], { responseSchema: { type: 'object' } });
  if (outcome === '成功') {
    await expect(result).resolves.toMatchObject({ text: '{}' });
    const day = String(rows[2]!.timestamp).slice(0, 10);
    expect(factory.usedOn?.()).toEqual({ first: day, last: day });
  } else {
    await expect(result).rejects.toMatchObject({ name: 'LlmResponseError', kind: outcome });
    expect(factory.usedOn?.()).toBeNull();
  }
  expect(ensureAiConsent).toHaveBeenCalledTimes(1);
  expect(beforeAttempt).toHaveBeenCalledTimes(attempts);
  expect(sends).toEqual(Array(attempts).fill('claude-opus-5-6'));
  expect(cost).toBe(24 * attempts);
  expect(rows).toHaveLength(attempts);
  expect(rows.filter(row => row.error)).toHaveLength(outcome === '成功' ? 2 : attempts);
  for (const row of rows) expect(row).toMatchObject({ model_reported: 'reported',
    tokens_in: 1000000, tokens_out: 1000000, cost_estimate_usd: 24 });
});
