import { OpenAIProvider } from './OpenAIProvider';
import { LlmProviderError } from './LLMProvider';

const model = 'gpt-6.3-astra';
const apiKey = 'dummy-test-credential';
const user = { role: 'user', content: '質問' } as const;
const schema = { type: 'object', properties: { result: { type: 'string' } } };
const message = (text: string) => ({ type: 'message', content: [{ type: 'output_text', text }] });
const response = (data: unknown) => ({ ok: true, json: async () => data });

function setup(data: unknown, effort?: 'medium') {
  const fetch = jest.fn().mockResolvedValue(response(data));
  const provider = new OpenAIProvider({ apiKey, model, fetch, effort });
  const body = (index = 0) => JSON.parse(fetch.mock.calls[index]![1].body);
  return { fetch, provider, body };
}

test('指示をまとめ、構造化出力と推論を指定し、送信設定から本文とスキーマを除く', async () => {
  const { provider, fetch, body } = setup({ status: 'completed', error: null, model: 'reported',
    output: [message('前'), message('後')] }, 'medium');
  const onRequestSent = jest.fn();
  const reply = await provider.chat([{ role: 'system', content: '指示' }, { role: 'system', content: '続き' },
    user, { role: 'model', content: '回答' }], { responseSchema: schema, temperature: 1, onRequestSent });
  const [url, init] = fetch.mock.calls[0]!;
  expect(url).toBe('https://api.openai.com/v1/responses');
  expect(init.method).toBe('POST');
  expect(init.headers.Authorization === 'Bearer ' + apiKey).toBe(true);
  expect(JSON.stringify(body()).includes(apiKey)).toBe(false);
  const settings = { model, store: false, max_output_tokens: 16000, reasoning: { effort: 'medium' } };
  const format = { type: 'json_schema', name: 'response', strict: true };
  expect(body()).toEqual({ ...settings, input: [{ role: 'developer', content: '指示\n\n続き' }, user,
    { role: 'assistant', content: '回答' }], text: { format: { ...format, schema } } });
  expect(onRequestSent.mock.calls).toEqual([[{ generationSettingsSent: { ...settings, text: { format } } }]]);
  expect(reply).toMatchObject({ text: '前後', finishReason: 'completed', modelReported: 'reported',
    tokensIn: null, tokensOut: null, costUsd: null });
});

test('推論指定なしの JSON モードと明示した上限だけを送る', async () => {
  const { provider, body } = setup({ output: [] });
  await provider.chat([user], { responseFormat: 'json', temperature: 0 });
  expect(body()).toEqual({ model, store: false, input: [user], text: { format: { type: 'json_object' } } });
  await provider.chat([user], { maxOutputTokens: 50, temperature: 1 });
  expect(body(1)).toEqual({ model, store: false, input: [user], max_output_tokens: 50 });
});

test('道具の結果の前に推論を含む応答全体を順番どおり戻す', async () => {
  const output = [{ type: 'reasoning', encrypted_content: 'encrypted' }, message('途中'),
    { type: 'function_call', name: 'tool', arguments: '{"command":"count"}', call_id: 'c' }];
  const { provider, fetch, body } = setup({ output, status: 'completed' }, 'medium');
  const tools = [{ name: 'tool', description: '測定', inputSchema: schema }];
  const first = await provider.chatWithTools('指示', [user], tools);
  expect(first.content).toEqual(output);
  expect(first.toolCalls).toEqual([{ name: 'tool', id: 'c', input: { command: 'count' } }]);
  fetch.mockResolvedValueOnce(response({ output: [message('完了')], status: 'completed' }));
  const second = await provider.chatWithTools('指示', [user, { role: 'assistant', content: first.content },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c', content: '50' }] }], tools, { maxOutputTokens: 123 });
  expect(body(1)).toEqual({ model, store: false, parallel_tool_calls: false, reasoning: { effort: 'medium' },
    max_output_tokens: 123, input: [{ role: 'developer', content: '指示' }, user, ...output, { type: 'function_call_output', call_id: 'c', output: '50' }],
    tools: [{ type: 'function', name: 'tool', description: '測定', parameters: schema, strict: false }] });
  expect(second).toMatchObject({ text: '完了', stopReason: 'completed', toolCalls: [] });
});

test.each(['{', 'null', '[]', '1'])('不正な引数 %s を呼び出しと履歴の両方で直す', async (args) => {
  const call = { type: 'function_call', name: 'tool', arguments: args, call_id: 'c' };
  const { provider } = setup({ output: [call] });
  const reply = await provider.chatWithTools('', [], []);
  expect(reply.toolCalls[0]?.input).toEqual({});
  expect(reply.content).toEqual([{ ...call, arguments: '{}' }]);
});

test.each(['user', 'assistant'] as const)('異なる形式の %s 履歴を送信しない', async role => {
  const { provider, fetch } = setup({});
  await expect(provider.chatWithTools('', [{ role, content: [{ type: 'tool_use' }] }], [])).rejects.toThrow('不正');
  expect(fetch.mock.calls.length).toBe(0);
});

test.each([
  ['incomplete', 'max_output_tokens', 'max_output_tokens'],
  ['incomplete', undefined, 'incomplete'],
  ['completed', undefined, 'refusal'],
])('終了理由 %s %s を両方の欄に返す', async (status, reason, expected) => {
  const { provider } = setup({ status, incomplete_details: { reason },
    output: [{ type: 'message', content: [{ type: 'refusal', refusal: '拒否' }] }] });
  expect(await provider.chatWithTools('', [], [])).toMatchObject({ finishReason: expected, stopReason: expected });
});

test.each([
  { data: { output: {} }, status: 502 },
  { data: { output: [{ type: 'function_call', name: 'tool' }] }, status: 502 },
  { data: { status: 'failed', output: [] }, status: 502 },
  { data: { error: { code: 'other' } }, status: 502 },
  { data: { status: 'failed', error: { code: 'rate_limit_exceeded' } }, status: 429 },
])('失敗応答を $status に変換する', async ({ data, status }) => {
  await expect(setup(data).provider.chatWithTools('', [], [])).rejects.toMatchObject({ name: 'LlmProviderError', status });
});

test('HTTP と API のエラー、正常応答の履歴とログでキーを伏せる', async () => {
  const { provider, fetch } = setup({ output: [message(apiKey)], model: apiKey });
  fetch.mockResolvedValueOnce({ ok: false, status: 401, text: async () => apiKey })
    .mockResolvedValueOnce(response({ error: { message: apiKey } }));
  for (const status of [401, 502]) {
    const error = await provider.chat([]).catch((e: unknown) => e);
    expect(error instanceof LlmProviderError).toBe(true);
    expect(JSON.stringify(error).includes(apiKey)).toBe(false);
    expect(error instanceof LlmProviderError && error.status === status
      && error.responseBody.includes('[REDACTED]') && !error.message.includes(apiKey)).toBe(true);
  }
  const result = await provider.chatWithTools('', [], []);
  expect(JSON.stringify(result).includes(apiKey)).toBe(false);
  expect(result.text).toBe('[REDACTED]');
});

test('JSON 解析失敗は 502、中断と通信例外はそのまま返す', async () => {
  const { provider, fetch } = setup({});
  const controller = new AbortController();
  const abort = new DOMException('中断', 'AbortError');
  const network = new TypeError('通信失敗');
  fetch.mockResolvedValueOnce({ ok: true, json: async () => { throw new SyntaxError('不正'); } })
    .mockRejectedValueOnce(network)
    .mockResolvedValueOnce({ ok: true, json: async () => { controller.abort(); throw abort; } });
  await expect(provider.chat([])).rejects.toMatchObject({ status: 502 });
  await expect(provider.chat([])).rejects.toBe(network);
  await expect(provider.chat([], { signal: controller.signal })).rejects.toBe(abort);
});

test.each([[272000, 8, 40, 0.4, 10], [272001, 16, 60, 0.8, 20]])(
  '入力総数 %i で単価を決め、読み書きを内数で計算する', async (total, input, output, read, write) => {
    const { provider } = setup({ output: [], usage: { input_tokens: total, output_tokens: 200,
      input_tokens_details: { cached_tokens: 1000, cache_write_tokens: 500 } } });
    const reply = await provider.chat([]);
    expect(reply).toMatchObject({ tokensIn: total, tokensOut: 200 });
    expect(reply.costUsd).toBeCloseTo(((total - 1500) * input + 200 * output + 1000 * read + 500 * write) / 1e6, 10);
  }
);
