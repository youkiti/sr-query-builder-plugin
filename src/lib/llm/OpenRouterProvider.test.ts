import { OpenRouterProvider } from './OpenRouterProvider';
import { LlmProviderError } from './LLMProvider';

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response;
}

function errorResponse(status: number, body = 'err'): Response {
  return {
    ok: false,
    status,
    json: async () => ({}),
    text: async () => body,
  } as Response;
}

function chatCompletion(content: string | null, usage?: { prompt_tokens?: number; completion_tokens?: number }) {
  return {
    choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage,
  };
}

describe('OpenRouterProvider.chat', () => {
  test('正しい URL / Authorization / ロール変換 / body を送る', async () => {
    const fetch = jest
      .fn()
      .mockResolvedValue(jsonResponse(chatCompletion('Hello!', { prompt_tokens: 10, completion_tokens: 20 })));
    const provider = new OpenRouterProvider({ apiKey: 'k', model: 'qwen/qwen3-235b-a22b-2507', fetch });
    const result = await provider.chat([
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'q1' },
      { role: 'model', content: 'a1' },
      { role: 'user', content: 'q2' },
    ]);

    expect(result).toEqual({
      text: 'Hello!',
      tokensIn: 10,
      tokensOut: 20,
      raw: expect.any(Object),
      modelReported: null,
      providerReported: null,
      finishReason: 'stop',
    });
    expect(provider.providerId).toBe('openrouter');
    expect(provider.model).toBe('qwen/qwen3-235b-a22b-2507');

    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('https://openrouter.ai/api/v1/chat/completions');
    const headers = (init as RequestInit).headers as Record<string, string>;
    expect(headers['Authorization']).toBe('Bearer k');
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers['HTTP-Referer']).toBe('https://github.com/youkiti/sr-query-builder-plugin');
    expect(headers['X-Title']).toBe('sr-query-builder-plugin');

    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.model).toBe('qwen/qwen3-235b-a22b-2507');
    expect(body.messages).toEqual([
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'q1' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'q2' },
    ]);
  });

  test('temperature / maxOutputTokens を body に反映する', async () => {
    const fetch = jest.fn().mockResolvedValue(jsonResponse(chatCompletion('ok')));
    const provider = new OpenRouterProvider({ apiKey: 'k', model: 'm/x', fetch });
    await provider.chat([{ role: 'user', content: 'q' }], {
      temperature: 0.2,
      maxOutputTokens: 256,
    });
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string);
    expect(body.temperature).toBe(0.2);
    expect(body.max_tokens).toBe(256);
  });

  test('オプション未指定なら temperature / max_tokens / response_format を付けない', async () => {
    const fetch = jest.fn().mockResolvedValue(jsonResponse(chatCompletion('ok')));
    const provider = new OpenRouterProvider({ apiKey: 'k', model: 'm/x', fetch });
    await provider.chat([{ role: 'user', content: 'q' }]);
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string);
    expect(body.temperature).toBeUndefined();
    expect(body.max_tokens).toBeUndefined();
    expect(body.response_format).toBeUndefined();
  });

  test('responseFormat=json なら response_format を json_object にする', async () => {
    const fetch = jest.fn().mockResolvedValue(jsonResponse(chatCompletion('{}')));
    const provider = new OpenRouterProvider({ apiKey: 'k', model: 'm/x', fetch });
    await provider.chat([{ role: 'user', content: 'q' }], { responseFormat: 'json' });
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string);
    expect(body.response_format).toEqual({ type: 'json_object' });
  });

  test('responseSchema を渡すと strict な json_schema 構造化出力にする', async () => {
    const fetch = jest.fn().mockResolvedValue(jsonResponse(chatCompletion('{}')));
    const provider = new OpenRouterProvider({ apiKey: 'k', model: 'm/x', fetch });
    const schema = {
      type: 'object',
      properties: { name: { type: 'string' } },
      required: ['name'],
      additionalProperties: false,
    };
    await provider.chat([{ role: 'user', content: 'q' }], {
      responseFormat: 'json',
      responseSchema: schema,
    });
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string);
    expect(body.response_format).toEqual({
      type: 'json_schema',
      json_schema: { name: 'response', strict: true, schema },
    });
  });

  test('HTTP 400 は LlmProviderError（status 400）', async () => {
    const fetch = jest.fn().mockResolvedValue(errorResponse(400, 'bad request'));
    const provider = new OpenRouterProvider({ apiKey: 'k', model: 'm/x', fetch });
    try {
      await provider.chat([{ role: 'user', content: 'q' }]);
      throw new Error('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(LlmProviderError);
      const e = err as LlmProviderError;
      expect(e.status).toBe(400);
      expect(e.responseBody).toBe('bad request');
      expect(e.providerId).toBe('openrouter');
    }
  });

  test('usage.prompt_tokens / completion_tokens からトークン数を読む', async () => {
    const fetch = jest
      .fn()
      .mockResolvedValue(jsonResponse(chatCompletion('hi', { prompt_tokens: 5, completion_tokens: 7 })));
    const provider = new OpenRouterProvider({ apiKey: 'k', model: 'm/x', fetch });
    const r = await provider.chat([{ role: 'user', content: 'q' }]);
    expect(r.tokensIn).toBe(5);
    expect(r.tokensOut).toBe(7);
  });

  test('usage が無ければトークン数は null', async () => {
    const fetch = jest.fn().mockResolvedValue(jsonResponse(chatCompletion('hi')));
    const provider = new OpenRouterProvider({ apiKey: 'k', model: 'm/x', fetch });
    const r = await provider.chat([{ role: 'user', content: 'q' }]);
    expect(r.tokensIn).toBeNull();
    expect(r.tokensOut).toBeNull();
  });

  test('content が null なら空文字を返す', async () => {
    const fetch = jest.fn().mockResolvedValue(jsonResponse(chatCompletion(null)));
    const provider = new OpenRouterProvider({ apiKey: 'k', model: 'm/x', fetch });
    const r = await provider.chat([{ role: 'user', content: 'q' }]);
    expect(r.text).toBe('');
  });

  test('fetch 未注入なら globalThis.fetch にフォールバックする', async () => {
    const stub = jest.fn().mockResolvedValue(jsonResponse(chatCompletion('ok')));
    const original = (globalThis as { fetch?: typeof fetch }).fetch;
    (globalThis as { fetch?: typeof fetch }).fetch = stub as unknown as typeof fetch;
    try {
      const provider = new OpenRouterProvider({ apiKey: 'k', model: 'm/x' });
      const r = await provider.chat([{ role: 'user', content: 'q' }]);
      expect(r.text).toBe('ok');
      expect(stub).toHaveBeenCalled();
    } finally {
      if (original === undefined) {
        delete (globalThis as { fetch?: typeof fetch }).fetch;
      } else {
        (globalThis as { fetch?: typeof fetch }).fetch = original;
      }
    }
  });
});


test.each(['AbortError', 'TimeoutError'])('fetch とエラー本文の %s を包み直さず、signal を渡す', async (name) => {
  for (const phase of ['fetch', 'body']) {
    const controller = new AbortController();
    const error = new DOMException('中断', name);
    const abort = () => { controller.abort(error); throw error; };
    const fetch = jest.fn().mockImplementation(async () => phase === 'fetch' ? abort()
      : { ok: false, status: 429, text: async () => abort() });
    const provider = new OpenRouterProvider({ apiKey: 'test', model: 'test', fetch });
    await expect(provider.chat([], { signal: controller.signal })).rejects.toBe(error);
    expect(fetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ signal: controller.signal }));
  }
});

test('記録する設定が送信本文に一致し、モデルと提供者の報告を取り出す', async () => {
  const fetch = jest.fn().mockResolvedValue(jsonResponse({ model: 'actual/model', provider: 'actual-provider' }));
  const provider = new OpenRouterProvider({ apiKey: 'fake', model: 'requested/model', fetch });
  const onRequestSent = jest.fn();
  const result = await provider.chat([], { temperature: 0.3, maxOutputTokens: 456,
    responseSchema: { type: 'object' }, onRequestSent });
  const body = JSON.parse(fetch.mock.calls[0]![1].body);
  delete body.messages;
  delete body.response_format.json_schema.schema;
  expect(onRequestSent.mock.calls[0]![0].generationSettingsSent).toEqual(body);
  expect(result).toMatchObject({ modelReported: 'actual/model', providerReported: 'actual-provider' });
});

const configured = {
  model: 'qwen/qwen4-35b-a3b', apiKey: 'dummy-credential',
  settings: { effort: 'medium' as const, upstream: 'featherless/bf16' },
};
const generation = {
  model: configured.model, reasoning: { effort: 'medium' },
  provider: { only: ['featherless/bf16'], allow_fallbacks: false }, usage: { include: true },
};

test('設定付きの抽出は温度を省き、スキーマがあるときだけ形式を指定する', async () => {
  const fetch = jest.fn().mockResolvedValue(jsonResponse({ ...chatCompletion('結果'), model: 'reported', provider: 'other' }));
  const provider = new OpenRouterProvider({ ...configured, fetch });
  const schema = { type: 'object' };
  const reply = await provider.chat([{ role: 'model', content: '前回' }], {
    temperature: 0.2, responseSchema: schema, maxOutputTokens: 100,
  });
  expect(reply).toMatchObject({ text: '結果', modelReported: 'reported', providerReported: 'other' });
  expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual({
    ...generation, max_tokens: 100, messages: [{ role: 'assistant', content: '前回' }],
    response_format: { type: 'json_schema', json_schema: { name: 'response', strict: true, schema } },
  });
  await provider.chat([], { responseFormat: 'json' });
  expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual({ ...generation, messages: [], max_tokens: 16000 });
});

test('設定なしの chat は本文の並びと欠落応答の扱いを保ち、費用を取り込まない', async () => {
  const fetch = jest.fn().mockResolvedValue(jsonResponse({ error: { code: 429 }, usage: { cost: 1 } }));
  const provider = new OpenRouterProvider({ model: 'org/custom', apiKey: 'dummy', fetch });
  const result = await provider.chat([], { temperature: 0, maxOutputTokens: 50, responseFormat: 'json' });
  expect(fetch.mock.calls[0]![1].body).toBe(JSON.stringify({
    model: 'org/custom', messages: [], temperature: 0, max_tokens: 50, response_format: { type: 'json_object' },
  }));
  expect(result.text).toBe('');
  expect(result).not.toHaveProperty('costUsd');
});

test('推論の署名を含む応答を保ち、道具の結果を順番に返す', async () => {
  const message = { role: 'assistant', content: null, reasoning_details: [{ signature: '署名' }],
    tool_calls: ['a', 'b'].map((id) => ({ id, type: 'function', function: { name: 'tool', arguments: '{"x":1}' } })) };
  const fetch = jest.fn().mockResolvedValueOnce(jsonResponse({ choices: [{ message, finish_reason: 'tool_calls' }],
    usage: { cost: 0.1 } })).mockResolvedValueOnce(jsonResponse(chatCompletion('終了')));
  const provider = new OpenRouterProvider({ ...configured, fetch });
  const onRequestSent = jest.fn();
  const first = await provider.chatWithTools('指示', [], [{ name: 'tool', description: '説明', inputSchema: {} }], { onRequestSent });
  expect(first.toolCalls).toEqual(['a', 'b'].map((id) => ({ id, name: 'tool', input: { x: 1 } })));
  expect(first).toMatchObject({ costUsd: 0.1, stopReason: 'tool_calls', content: [{ type: 'openrouter_message', message }] });
  expect(onRequestSent).toHaveBeenCalledWith({ generationSettingsSent: { ...generation, max_tokens: 16000 } });
  expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual({ ...generation, max_tokens: 16000,
    messages: [{ role: 'system', content: '指示' }],
    tools: [{ type: 'function', function: { name: 'tool', description: '説明', parameters: {} } }] });
  const last = await provider.chatWithTools('指示', [{ role: 'assistant', content: first.content },
    { role: 'user', content: first.toolCalls.map(({ id }) => ({ type: 'tool_result', tool_use_id: id, content: id })) }], []);
  expect(JSON.parse(fetch.mock.calls[1]![1].body).messages).toEqual([{ role: 'system', content: '指示' }, message,
    { role: 'tool', tool_call_id: 'a', content: 'a' }, { role: 'tool', tool_call_id: 'b', content: 'b' }]);
  expect(last).toMatchObject({ text: '終了', stopReason: 'stop', toolCalls: [] });
});

test('補う ID は過去と後続の ID を避け、壊れた引数は履歴でも空にする', async () => {
  const raw = { choices: [{ message: { role: 'assistant', tool_calls: [
    { function: { name: 'tool', arguments: '{' } }, { id: 'call_1', function: { name: 'tool', arguments: '[]' } },
  ] } }] };
  const fetch = jest.fn().mockResolvedValue(jsonResponse(raw));
  const provider = new OpenRouterProvider({ ...configured, fetch });
  const first = await provider.chatWithTools('', [], []);
  expect(first.toolCalls).toEqual(['call_2', 'call_1'].map((id) => ({ id, name: 'tool', input: {} })));
  const second = await provider.chatWithTools('', [{ role: 'assistant', content: first.content }], []);
  expect(second.toolCalls[0]?.id).toBe('call_3');
  expect(JSON.parse(fetch.mock.calls[1]![1].body).messages[1].tool_calls).toEqual(
    ['call_2', 'call_1'].map((id) => ({ id, type: 'function', function: { name: 'tool', arguments: '{}' } })));
});

test.each([
  { body: { error: { code: 429 } }, status: 429 },
  { body: { choices: [{ error: { code: 503 } }] }, status: 503 },
  { body: { error: {} }, status: 502 },
  { body: null, status: 502 },
  { body: { choices: [{}] }, status: 502 },
])('HTTP 200 の不正応答は $status にする', async ({ body, status }) => {
  const fetch = jest.fn().mockResolvedValue(jsonResponse(body));
  const provider = new OpenRouterProvider({ ...configured, fetch });
  await expect(provider.chat([])).rejects.toMatchObject({ name: 'LlmProviderError', status });
  const plain = new OpenRouterProvider({ apiKey: 'dummy', model: 'org/custom', fetch });
  await expect(plain.chatWithTools('', [], [])).rejects.toMatchObject({ name: 'LlmProviderError', status });
});

test('JSON 解析失敗は 502、中断と通信例外はそのまま返す', async () => {
  const error = new SyntaxError('解析不能');
  const network = new TypeError('通信失敗');
  const fetch = jest.fn().mockRejectedValueOnce(network).mockResolvedValue({ ok: true, json: async () => { throw error; } });
  const provider = new OpenRouterProvider({ ...configured, fetch });
  await expect(provider.chat([])).rejects.toBe(network);
  await expect(provider.chat([])).rejects.toMatchObject({ status: 502 });
  const controller = new AbortController();
  controller.abort();
  await expect(provider.chatWithTools('', [], [], { signal: controller.signal })).rejects.toBe(error);
});

test('HTTP エラーの本文からキーを除く', async () => {
  const fetch = jest.fn().mockResolvedValue(errorResponse(403, '拒否 ' + configured.apiKey));
  const provider = new OpenRouterProvider({ ...configured, fetch });
  const error = await provider.chatWithTools('', [], []).catch((e: unknown) => e);
  expect(error instanceof LlmProviderError && error.status === 403 && error.responseBody === '拒否 [REDACTED]').toBe(true);
});

test.each([
  { usage: { cost: 0.25, is_byok: true, cost_details: { upstream_inference_cost: 0.5 } }, expected: 0.75 },
  { usage: { cost: 0, is_byok: true }, expected: null },
  { usage: { cost: 0 }, expected: 0 },
])('BYOK では手数料と請求額を合算する $expected', async ({ usage, expected }) => {
  const fetch = jest.fn().mockResolvedValue(jsonResponse({ ...chatCompletion(''), usage }));
  expect((await new OpenRouterProvider({ ...configured, fetch }).chat([])).costUsd).toBe(expected);
});

test('HTTP 200 でもエラーとログ用の応答にキーを残さない', async () => {
  const fetch = jest.fn()
    .mockResolvedValueOnce(jsonResponse({ error: { code: 429, message: configured.apiKey } }))
    .mockResolvedValueOnce(jsonResponse({ ...chatCompletion('完了'), provider: configured.apiKey, [configured.apiKey]: 1 }));
  const provider = new OpenRouterProvider({ ...configured, fetch });
  const error = await provider.chat([]).catch((e: unknown) => e);
  expect(error instanceof LlmProviderError && error.responseBody.includes('[REDACTED]')).toBe(true);
  const result = await provider.chat([]);
  expect(JSON.stringify([error, result]).includes(configured.apiKey)).toBe(false);
});

test('error が null の応答は成功とし、使用量の欠落は 0 でなく不明として返す', async () => {
  const message = { role: 'assistant', content: '結果' };
  const fetch = jest.fn().mockResolvedValue(jsonResponse({ error: null, choices: [{ message, error: null }] }));
  const provider = new OpenRouterProvider({ ...configured, fetch });
  expect(await provider.chat([])).toMatchObject({ text: '結果', tokensIn: null, tokensOut: null, costUsd: null });
});
