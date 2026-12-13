/** @jest-environment node */
import { LlmProviderError } from '../../../src/lib/llm';
import { createOpenRouterAppProvider, FatalRunError, type Attempt } from './openrouterAppProvider';

const apiKey = 'FAKE_OPENROUTER_SECRET';
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
function setup(responses: (Response | Error)[], provider = 'google-ai-studio') {
  const attempts: Attempt[] = [];
  const bodies: Record<string, unknown>[] = [];
  const beforeRequest = jest.fn();
  const llm = createOpenRouterAppProvider({ model: 'google/test', apiKey, provider, effort: 'medium', beforeRequest,
    onAttempt: (attempt) => attempts.push(attempt),
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      const response = responses.shift()!;
      if (response instanceof Error) throw response;
      return response;
    } });
  return { llm, bodies, attempts, beforeRequest };
}

test('抽出の設定と応答の利用量を変換し、温度は送らない', async () => {
  const s = setup([json({ model: 'google/test-2026', provider: 'Google AI Studio',
    choices: [{ message: { content: '結果' }, finish_reason: 'stop' }], usage: { prompt_tokens: 4, completion_tokens: 3,
      completion_tokens_details: { reasoning_tokens: 2 }, prompt_tokens_details: { cached_tokens: 1 }, cost: 0.1 } })]);
  const schema = { type: 'object' };
  expect(s.llm.providerId).toBe('anthropic');
  expect(await s.llm.chat([{ role: 'model', content: '内容' }], { temperature: 0.3, responseSchema: schema, maxOutputTokens: 100 }))
    .toMatchObject({ text: '結果', tokensIn: 4, tokensOut: 3, modelReported: 'google/test-2026',
      providerReported: 'Google AI Studio', finishReason: 'stop' });
  expect(s.bodies).toEqual([{ model: 'google/test', max_tokens: 100, reasoning: { effort: 'medium' },
    provider: { only: ['google-ai-studio'], allow_fallbacks: false }, usage: { include: true },
    messages: [{ role: 'assistant', content: '内容' }],
    response_format: { type: 'json_schema', json_schema: { name: 'response', strict: true, schema } } }]);
  expect(s.attempts).toEqual([{ outcome: 'ok', model: 'google/test-2026', provider: 'Google AI Studio',
    cost: 0.1, promptTokens: 4, completionTokens: 3, reasoningTokens: 2, cachedTokens: 1 }]);
});

test.each([
  ['自分のキーなら手数料と提供元の請求額を足す', { cost: 0.25, is_byok: true, cost_details: { upstream_inference_cost: 0.5 } }, 0.75, 'ok'],
  ['自分のキーで請求額が無ければ費用不明にする', { cost: 0, is_byok: true }, null, 'unknown'],
  ['自分のキーでなければ提供元の額を足さない', { cost: 0.2, is_byok: false, cost_details: { upstream_inference_cost: 0.2 } }, 0.2, 'ok'],
])('%s', async (_name, usage, cost, outcome) => {
  const s = setup([json({ choices: [{ message: { content: '結果' } }], usage })]);
  await s.llm.chat([{ role: 'user', content: '依頼' }]);
  expect(s.attempts).toEqual([expect.objectContaining({ cost, outcome })]);
});

test('署名と複数の道具呼び出しを保ち、結果を一件ずつ送る', async () => {
  const message = { role: 'assistant', reasoning_details: [{ signature: '署名' }], content: null,
    tool_calls: ['a', 'b'].map((id) => ({ id, type: 'function', function: { name: 'tool', arguments: '{"x":1}' } })) };
  const s = setup([json({ provider: 'Featherless', choices: [{ message, finish_reason: 'tool_calls' }] }),
    json({ choices: [{ message: { content: '終了' } }] })], 'featherless/bf16');
  const reply = await s.llm.chatWithTools!('指示', [], [{ name: 'tool', description: '説明', inputSchema: {} }]);
  expect(reply.toolCalls).toEqual(['a', 'b'].map((id) => ({ id, name: 'tool', input: { x: 1 } })));
  expect(reply.stopReason).toBe('tool_calls');
  expect(reply.content).toEqual([{ type: 'openrouter_message', message }]);
  expect(s.bodies[0]).toMatchObject({ max_tokens: 16000,
    tools: [{ type: 'function', function: { name: 'tool', description: '説明', parameters: {} } }] });
  await s.llm.chatWithTools!('指示', [{ role: 'user', content: '依頼' }, { role: 'assistant', content: reply.content },
    { role: 'user', content: reply.toolCalls.map(({ id }) => ({ type: 'tool_result', tool_use_id: id, content: id })) }], []);
  expect(s.bodies[1]!.messages).toEqual([{ role: 'system', content: '指示' }, { role: 'user', content: '依頼' }, message,
    { role: 'tool', tool_call_id: 'a', content: 'a' }, { role: 'tool', tool_call_id: 'b', content: 'b' }]);
  expect(s.attempts.map((a) => a.outcome)).toEqual(['unknown', 'unknown']);
  await expect(s.llm.chatWithTools!('', [{ role: 'user', content: [{}] }], [])).rejects.toThrow('不正');
  expect(s.beforeRequest).toHaveBeenCalledTimes(2);
});

test('引数と名前と ID を写しだけで補い、過去の ID と重ねない', async () => {
  const raw = { choices: [{ message: { role: 'assistant', tool_calls: ['{', '[]', '', '1'].map((args, i) =>
    ({ id: i === 3 ? 'call_1' : '', function: { name: null, arguments: args } })) } }] };
  const s = setup([json(raw), json(raw)]);
  const first = await s.llm.chatWithTools!('', [], []);
  expect(first.raw).toEqual(raw);
  const second = await s.llm.chatWithTools!('', [{ role: 'assistant', content: first.content }], []);
  const ids = first.toolCalls.map((call) => call.id);
  expect(new Set([...ids, ...second.toolCalls.slice(0, 3).map((call) => call.id)]).size).toBe(7);
  expect(first.toolCalls).toEqual(ids.map((id) => ({ id, name: '', input: {} })));
  expect(s.bodies[1]!.messages).toEqual([{ role: 'system', content: '' }, { role: 'assistant',
    tool_calls: ids.map((id) => ({ id, function: { name: '', arguments: '{}' } })) }]);
});

test.each([
  { response: json({ error: apiKey }, 403), status: 403, outcome: 'http_error', cost: 0 },
  { response: json({ error: { code: 429, message: apiKey }, usage: { cost: 0.2 } }), status: 429, outcome: 'invalid', cost: 0.2 },
  { response: json({ choices: [{ error: {} }] }), status: 502, outcome: 'invalid', cost: null },
  { response: new Response(apiKey), status: 502, outcome: 'invalid', cost: null },
  { response: json({ choices: [{ message: [] }] }), status: 502, outcome: 'invalid', cost: null },
  { response: new Error(apiKey), status: 503, outcome: 'unknown', cost: null },
])('失敗を一度だけ記録しキーを残さない（$status、$outcome）', async ({ response, status, outcome, cost }) => {
  const s = setup([response]);
  const error = await s.llm.chat([]).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(LlmProviderError);
  expect(error).toMatchObject({ status });
  expect(String(error) + JSON.stringify(error)).not.toContain(apiKey);
  expect(s.attempts).toEqual([expect.objectContaining({ outcome, cost })]);
});

test('中断時は元の例外を保つ', async () => {
  const error = new Error('時間切れ'), s = setup([error]);
  await expect(s.llm.chat([], { signal: AbortSignal.abort() })).rejects.toBe(error);
  expect(s.attempts).toEqual([expect.objectContaining({ outcome: 'unknown', cost: null })]);
});

test.each([{ model: 'google/testing' }, { provider: '別' }])('不一致でも費用を記録する（%j）', async (change) => {
  const s = setup([json({ ...change, usage: { cost: 1 }, choices: [{ message: {} }] })]);
  await expect(s.llm.chat([])).rejects.toBeInstanceOf(FatalRunError);
  expect(s.attempts).toEqual([expect.objectContaining({ cost: 1 })]);
});
