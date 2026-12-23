import { AnthropicProvider, type AnthropicEffort } from './AnthropicProvider';
import { LlmProviderError } from './LLMProvider';

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300, status,
    json: async () => body, text: async () => JSON.stringify(body),
  } as Response;
}

test('道具の要求と応答を扱い、thinking を含む配列を次の往復でそのまま返す', async () => {
  const content = [{ type: 'thinking', thinking: '', signature: 'opaque' },
    { type: 'redacted_thinking', data: '' }, { type: 'text', text: 'a' },
    { type: 'tool_use', id: 'toolu_1', name: 'tool', input: { command: 'check' } },
    { type: 'text', text: 'b' }];
  const raw = { content, stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 20,
    cache_creation_input_tokens: 30, cache_read_input_tokens: 40 } };
  const fetch = jest.fn().mockResolvedValueOnce(jsonResponse(raw)).mockResolvedValueOnce(jsonResponse({ stop_reason: 'end_turn' }));
  const provider = new AnthropicProvider({ apiKey: 'test-key', model: 'claude-opus-5-6', fetch });
  const tools = [{ name: 'tool', description: '道具', inputSchema: { type: 'object' } }];
  const signal = new AbortController().signal;
  const result = await provider.chatWithTools('system', [{ role: 'user', content: 'start' }], tools, { signal });
  expect(result).toEqual({ content, raw, modelReported: null, text: 'ab', stopReason: 'tool_use', finishReason: 'tool_use',
    tokensIn: 80, tokensOut: 20,
    toolCalls: [{ id: 'toolu_1', name: 'tool', input: { command: 'check' } }] });
  expect(result.content).toBe(content);
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
    model: 'claude-opus-5-6', system: 'system', messages: [{ role: 'user', content: 'start' }],
    tools: [{ name: 'tool', description: '道具', input_schema: { type: 'object' } }],
    max_tokens: 16000, thinking: { type: 'adaptive' }, cache_control: { type: 'ephemeral' },
  });
  expect(fetch.mock.calls[0][1].signal).toBe(signal);
  await provider.chatWithTools('system', [{ role: 'user', content: 'start' }, { role: 'assistant', content: result.content },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] }], tools, { maxOutputTokens: 123 });
  const second = JSON.parse(fetch.mock.calls[1][1].body);
  expect(second.messages[1].content).toEqual(content);
  expect(second.max_tokens).toBe(123);
  expect(second).not.toHaveProperty('temperature');
  expect(second).not.toHaveProperty('tool_choice');
});

test.each(['claude-haiku-4-5-20251001', 'claude-opus-5-5', 'claude-opus-5-6', 'claude-sonnet-5-5', 'claude-haiku-5-5'])(
  'chat と道具呼び出しでモデルに応じて thinking を指定する: %s', async (model) => {
    const fetch = jest.fn().mockResolvedValue(jsonResponse({ stop_reason: 'end_turn' }));
    const provider = new AnthropicProvider({ apiKey: 'test-key', model, fetch });
    await provider.chat([]);
    await provider.chatWithTools('', [], []);
    for (const [, init] of fetch.mock.calls) {
      const body = JSON.parse(init.body);
      for (const key of ['tool_choice', 'temperature', 'top_p', 'top_k']) expect(body).not.toHaveProperty(key);
      if (model === 'claude-haiku-4-5-20251001') expect(body).not.toHaveProperty('thinking');
      else expect(body.thinking).toEqual({ type: 'adaptive' });
    }
  }
);

test('道具呼び出しの失敗もキーを除去した共通の例外になる', async () => {
  const fetch = jest.fn().mockResolvedValue(jsonResponse({ error: 'test-secret' }, 529));
  const provider = new AnthropicProvider({ apiKey: 'test-secret', model: 'claude-opus-5-6', fetch });
  await expect(provider.chatWithTools('', [], [])).rejects.toMatchObject({ status: 529,
    responseBody: '{"error":"[REDACTED]"}' });
});

test('Messages API のヘッダ・ロール・system・既定値を送り、text と使用量を読む', async () => {
  const raw = {
    content: [{ type: 'thinking', thinking: '内部' }, { type: 'text', text: 'a' },
      { type: 'text', text: 'b' }], stop_reason: 'end_turn',
    usage: { input_tokens: 10, output_tokens: 20,
      cache_creation_input_tokens: 30, cache_read_input_tokens: 40 },
  };
  const fetch = jest.fn().mockResolvedValue(jsonResponse(raw));
  const provider = new AnthropicProvider({ apiKey: 'test-key', model: 'claude-opus-5-6', fetch });
  const signal = new AbortController().signal;
  const result = await provider.chat([
    { role: 'system', content: 's1' }, { role: 'user', content: 'q' },
    { role: 'system', content: 's2' }, { role: 'model', content: 'a' }, { role: 'user', content: '続き' },
  ], { temperature: 0.3, signal, responseFormat: 'json' });
  expect(provider.providerId).toBe('anthropic');
  expect(fetch).toHaveBeenCalledWith('https://api.anthropic.com/v1/messages', {
    method: 'POST', signal,
    headers: { 'x-api-key': 'test-key', 'anthropic-version': '2023-06-01',
      'content-type': 'application/json', 'anthropic-dangerous-direct-browser-access': 'true' },
    body: expect.any(String),
  });
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
    model: 'claude-opus-5-6', max_tokens: 16000, thinking: { type: 'adaptive' },
    system: 's1\n\ns2', messages: [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' },
      { role: 'user', content: '続き' }],
  });
  expect(result).toEqual({ modelReported: null, finishReason: 'end_turn', text: 'ab', tokensIn: 80, tokensOut: 20, raw });
  expect(result.raw).toBe(raw);
});

test.each<AnthropicEffort | undefined>([undefined, 'low', 'medium', 'high', 'xhigh', 'max'])(
  'スキーマと effort=%s を同じ output_config に入れる', async (effort) => {
    const fetch = jest.fn().mockResolvedValue(jsonResponse({ stop_reason: 'end_turn' }));
    const provider = new AnthropicProvider({ apiKey: 'test-key', model: 'claude-opus-5-6', fetch, effort });
    const schema = { type: 'object', properties: {}, additionalProperties: false };
    await provider.chat([], { responseSchema: schema, maxOutputTokens: 512 });
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
      model: 'claude-opus-5-6', messages: [], max_tokens: 512, thinking: { type: 'adaptive' },
      output_config: { format: { type: 'json_schema', schema }, ...(effort ? { effort } : {}) },
    });
  }
);

test('effort 単独指定、usage・content の省略とキャッシュ使用量の省略', async () => {
  const fetch = jest.fn().mockResolvedValueOnce(jsonResponse({}))
    .mockResolvedValueOnce(jsonResponse({ usage: { input_tokens: 2, output_tokens: 3 } }));
  const provider = new AnthropicProvider({ apiKey: 'test-key', model: 'claude-foo', fetch, effort: 'high' });
  expect(await provider.chat([])).toEqual({ text: '', tokensIn: null, tokensOut: null, raw: {}, modelReported: null, finishReason: null });
  expect(JSON.parse(fetch.mock.calls[0][1].body).output_config).toEqual({ effort: 'high' });
  expect(await provider.chat([])).toMatchObject({ tokensIn: 2, tokensOut: 3 });
});

test.each([400, 401, 402, 403, 404, 413, 429, 500, 504, 529])('HTTP %i は本文付き LlmProviderError', async (status) => {
  const body = { type: 'error', error: { type: 'api_error', message: 'failed' } };
  const fetch = jest.fn().mockResolvedValue(jsonResponse(body, status));
  const provider = new AnthropicProvider({ apiKey: 'test-key', model: 'claude-foo', fetch });
  await expect(provider.chat([])).rejects.toBeInstanceOf(LlmProviderError);
  await expect(provider.chat([])).rejects.toMatchObject({ providerId: 'anthropic', status,
    responseBody: JSON.stringify(body), message: `Anthropic API failed: HTTP ${status}` });
});

test('エラー本文に含まれる API キーを除去する', async () => {
  const fetch = jest.fn().mockResolvedValue(jsonResponse({ error: { message: 'test-secret' } }, 401));
  const provider = new AnthropicProvider({ apiKey: 'test-secret', model: 'claude-foo', fetch });
  await expect(provider.chat([])).rejects.toMatchObject({
    responseBody: '{"error":{"message":"[REDACTED]"}}',
    message: 'Anthropic API failed: HTTP 401',
  });
});

test('エラー本文の読み取り失敗時は空本文にする', async () => {
  const fetch = jest.fn().mockResolvedValue({ ok: false, status: 500,
    text: async () => { throw new Error('read failed'); } });
  await expect(new AnthropicProvider({ apiKey: 'test-key', model: 'claude-foo', fetch }).chat([]))
    .rejects.toMatchObject({ status: 500, responseBody: '' });
});

test.each(['fetch', 'body'])('中断をそのまま伝える: %s', async (phase) => {
  const controller = new AbortController();
  const error = new DOMException('中断', 'AbortError');
  const abort = () => { controller.abort(error); throw error; };
  const fetch = jest.fn().mockImplementation(async () => phase === 'fetch' ? abort()
    : { ok: false, status: 429, text: async () => abort() });
  await expect(new AnthropicProvider({ apiKey: 'test-key', model: 'claude-foo', fetch })
    .chat([], { signal: controller.signal })).rejects.toBe(error);
});

test('fetch 未注入なら globalThis.fetch を使う', async () => {
  const original = globalThis.fetch;
  const fetch = jest.fn().mockResolvedValue(jsonResponse({ content: [{ type: 'text', text: 'ok' }] }));
  globalThis.fetch = fetch;
  try {
    await expect(new AnthropicProvider({ apiKey: 'test-key', model: 'claude-foo' }).chat([]))
      .resolves.toMatchObject({ text: 'ok' });
    expect(JSON.parse(fetch.mock.calls[0][1].body)).not.toHaveProperty('output_config');
  } finally {
    globalThis.fetch = original;
  }
});

test('記録する生成設定は chat と道具呼び出しの送信本文に一致する', async () => {
  const fetch = jest.fn().mockResolvedValue(jsonResponse({ model: 'claude-actual', stop_reason: 'end_turn' }));
  const provider = new AnthropicProvider({ apiKey: 'fake', model: 'claude-opus-5-6', effort: 'medium', fetch });
  const onRequestSent = jest.fn();
  const response = await provider.chat([], { temperature: 0.1, responseSchema: { type: 'object' }, onRequestSent });
  expect(response.modelReported).toBe('claude-actual');
  await provider.chatWithTools('', [], [], { onRequestSent });
  for (let i = 0; i < 2; i++) {
    const body = JSON.parse(fetch.mock.calls[i]![1].body);
    delete body.messages;
    delete body.system;
    delete body.tools;
    if (body.output_config.format) delete body.output_config.format.schema;
    expect(onRequestSent.mock.calls[i]![0].generationSettingsSent).toEqual(body);
    expect(body.max_tokens).toBe(16000);
    expect(body.output_config.effort).toBe('medium');
    expect(body.thinking).toEqual({ type: 'adaptive' });
    expect(body).not.toHaveProperty('temperature');
  }
  expect(onRequestSent.mock.calls[1]![0].generationSettingsSent.cache_control).toEqual({ type: 'ephemeral' });
});

describe.each(['claude-opus-5-6', 'claude-opus-5-5', 'claude-haiku-5-5'])('%s の終了理由', model => {
  const schemaFailure = 'schema_enforcement_failed';
  const unexpected = 'unexpected_stop';
  test.each([
    ['end_turn', null, null, null],
    ['tool_use', unexpected, null, null],
    ['max_tokens', 'truncated', null, 'truncated'],
    ['model_context_window_exceeded', 'truncated', null, 'truncated'],
    ['refusal', 'refusal', null, 'refusal'],
    [schemaFailure, schemaFailure, schemaFailure, schemaFailure],
    ['stop_sequence', unexpected, null, unexpected],
    ['pause_turn', unexpected, null, unexpected],
    ['unknown', unexpected, null, unexpected],
    [null, unexpected, null, unexpected],
    [undefined, unexpected, null, unexpected],
  ] as const)('%s の構造化出力・文章・道具を区別する', async (reason, schemaError, textError, toolError) => {
    const call = { id: 'a', name: 'tool', input: { command: 'submit' } };
    const raw = {
      ...(reason === undefined ? {} : { stop_reason: reason }), model: 'reported',
      usage: { input_tokens: 11, output_tokens: 12 },
      content: [{ type: 'text', text: '{"n":' }, { type: 'text', text: '{"n":1}' }, { type: 'tool_use', ...call }],
    };
    const fetch = jest.fn().mockResolvedValue(jsonResponse(raw));
    const provider = new AnthropicProvider({ apiKey: 'fake', model, fetch });
    const full = { text: '{"n":{"n":1}', tokensIn: 11, tokensOut: 12, modelReported: 'reported',
      finishReason: reason ?? null, raw };
    const failure = (kind: string) => ({ name: 'LlmResponseError', kind, providerId: 'anthropic',
      status: null, responseBody: '', response: full });
    const schema = provider.chat([], { responseSchema: { type: 'object' } });
    if (schemaError) await expect(schema).rejects.toMatchObject(failure(schemaError));
    else await expect(schema).resolves.toEqual({ ...full, text: '{"n":1}' });
    const text = provider.chat([]);
    if (textError) await expect(text).rejects.toMatchObject(failure(textError));
    else await expect(text).resolves.toEqual(full);
    const tools = provider.chatWithTools('', [], []);
    if (toolError) await expect(tools).rejects.toMatchObject(failure(toolError));
    else await expect(tools).resolves.toMatchObject({ ...full, toolCalls: reason === 'tool_use' ? [call] : [] });
  });

  test.each([
    ['だけ', []],
    ['と有効な呼び出しの混在', [{ type: 'tool_use', id: 'b', name: 'tool', input: {} }]],
  ])('壊れた道具の呼び出し%sは想定外の終了とする', async (_, valid) => {
    const raw = { stop_reason: 'tool_use', content: [...valid, { type: 'tool_use', id: 'a', name: 'tool', input: null }] };
    const fetch = jest.fn().mockResolvedValue(jsonResponse(raw));
    await expect(new AnthropicProvider({ apiKey: 'fake', model, fetch }).chatWithTools('', [], []))
      .rejects.toMatchObject({ kind: 'unexpected_stop', response: { raw, finishReason: 'tool_use' } });
  });
});
