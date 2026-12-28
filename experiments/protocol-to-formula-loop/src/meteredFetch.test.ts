/** @jest-environment node */
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { meteredFetch, ResponseMismatch } from './meteredFetch';
import { FatalRunError } from './openrouterAppProvider';
import { createSelectLedger, readSelectLedger, type Charge } from './selectLedger';

const opus = 'claude-opus-5-5', astra = 'gpt-6.3-astra', qwen = 'qwen/qwen4-35b-a3b';
const url = 'https://example.invalid/';
const init = { method: 'POST', headers: { Authorization: 'Bearer FAKE_SECRET' }, body: '{"text":"質問","max_tokens":100}' };
const json = (raw: unknown) => new Response(JSON.stringify(raw), { headers: { 'content-encoding': 'gzip', 'content-length': '50', 'x-test': '1' } });
function setup(model: string, send: typeof fetch) {
  const root = mkdtempSync(join(tmpdir(), 'p2f-meter-'));
  const charges: Charge[] = [];
  const request = meteredFetch({ model, provider: 'featherless/bf16', fetch: send, secrets: ['FAKE_SECRET'],
    ledger: createSelectLedger(root, 10), job: { version: 'v', pmcid: 'PMC1', runIndex: 1 }, onAttempt: (c) => charges.push(c) });
  return { request, charges, rows: () => readSelectLedger(root), data: () => readFileSync(join(root, 'select-ledger.jsonl'), 'utf8') };
}

test('単価を設定していない Claude は送信前に止める', async () => {
  const send = jest.fn();
  const s = setup('claude-unknown', send);
  await expect(s.request(url, init)).rejects.toThrow('モデルの単価がありません');
  expect(send).not.toHaveBeenCalled();
});

test.each([opus, 'claude-opus-5-6'])('要求はそのまま送り、Anthropic の読み出しと二種類の書き込みを分ける（%s）', async (model) => {
  const raw = { model, stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 20, cache_creation_input_tokens: 7,
    cache_creation: { ephemeral_5m_input_tokens: 4, ephemeral_1h_input_tokens: 3 }, output_tokens_details: { thinking_tokens: 2 } } };
  const send = jest.fn(async () => json(raw));
  const s = setup(model, send);
  const response = await s.request(url, init);
  expect(send).toHaveBeenCalledWith(url, init);
  expect(await response.json()).toEqual(raw);
  expect(response.headers.get('x-test')).toBe('1');
  expect(response.headers.has('content-length')).toBe(false);
  expect(response.headers.has('content-encoding')).toBe(false);
  expect(s.rows()[0]).toMatchObject({ cost: 188 / 1e6, promptTokens: 37, completionTokens: 5, reasoningTokens: 2, cacheWriteTokens: 7 });
  expect(s.rows()[0]!.listCost).toBeCloseTo(248 / 1e6, 12);
  expect(s.rows()[0]!.reserve).toBe(((Buffer.byteLength(init.body) + 4096) * 5 + 2000) / 1e6);
});

test('OpenAI の日付付き応答でキャッシュを差し引き、長い要求の予約に高い単価を使う', async () => {
  const s = setup(astra, async () => json({ model: astra + '-2026-12-13', usage: { input_tokens: 100, output_tokens: 10,
    input_tokens_details: { cached_tokens: 20, cache_write_tokens: 5 }, output_tokens_details: { reasoning_tokens: 3 } } }));
  const body = JSON.stringify({ max_output_tokens: 20 }).padEnd(272_000 - 4096);
  await s.request(url, { body });
  await s.request(url, { body: body + ' ' });
  expect(s.rows()[0]!.cost).toBeCloseTo(1058 / 1e6, 12);
  expect(s.rows()[0]).toMatchObject({ cachedTokens: 20, cacheWriteTokens: 5, reasoningTokens: 3, reserve: (272_000 * 10 + 20 * 40) / 1e6 });
  expect(s.rows()[1]!.reserve).toBe((272_001 * 20 + 20 * 60) / 1e6);
});

test('OpenRouter の上流の費用を足す', async () => {
  const s = setup(qwen, async () => json({ model: qwen, provider: 'Feather-less', usage: { cost: 0.01, is_byok: true,
    cost_details: { upstream_inference_cost: 0.05 }, prompt_tokens: 100, completion_tokens: 10 } }));
  await s.request(url, init);
  expect(s.rows()[0]!.cost).toBeCloseTo(0.06);
  expect(s.rows()[0]!.listCost).toBeCloseTo(9.6 / 1e6, 12);
});

test.each([[astra, astra + '-mini', ''], [opus, opus + '-2026', ''], [qwen, qwen, 'FAKE_SECRET']])(
  'モデルか提供元が異なれば終了行を残して停止する: %s', async (expected, model, provider) => {
    const s = setup(expected, async () => json({ model, provider, ...(expected === opus ? { stop_reason: 'end_turn' } : {}),
      usage: { cost: 0.01, input_tokens: 1, output_tokens: 1 } }));
    await expect(s.request(url, init)).rejects.toThrow(FatalRunError);
    expect(s.data()).toContain('"type":"end"');
    expect(s.data()).not.toContain('FAKE_SECRET');
    expect(s.rows()[0]!.unknown).toBe(false);
  });

test.each([
  { model: opus, raw: { content: [{}], stop_reason: 'end_turn' } },
  { model: astra, raw: { model: 1, output: [{}] } },
  { model: qwen, raw: { model: qwen, choices: [{}] } },
])('中身がある応答でモデルか提供元が欠ければ終了行を残して停止する: $model', async ({ model, raw }) => {
  const s = setup(model, async () => json({ ...raw, usage: { input_tokens: 1, output_tokens: 1, cost: 0.01 } }));
  await expect(s.request(url, init)).rejects.toThrow(ResponseMismatch);
  expect(s.data()).toContain('"type":"end"');
  expect(s.rows()[0]!.unknown).toBe(false);
});

test('HTTP エラーの応答をそのまま返し費用を解放する', async () => {
  const response = new Response('', { status: 429 });
  const s = setup(astra, async () => response);
  expect(await s.request(url, init)).toBe(response);
  expect(s.charges[0]).toMatchObject({ outcome: 'http_error', cost: 0 });
});

test.each([true, false])('接続失敗と時間切れを不明にする（中断 %s）', async (aborted) => {
  const error = new Error(url);
  const s = setup(astra, async () => { throw error; });
  const controller = new AbortController();
  if (aborted) controller.abort();
  const result = s.request(url, { ...init, signal: controller.signal });
  if (aborted) await expect(result).rejects.toBe(error);
  else await expect(result).rejects.toMatchObject({ status: 503, message: expect.not.stringContaining(url) });
  expect(s.charges[0]).toMatchObject({ outcome: 'unknown', cost: null });
  expect(s.rows()[0]!.unknown).toBe(true);
});

test('本文の受信失敗は費用不明の 502 にする', async () => {
  const response = json({});
  await response.text();
  const s = setup(astra, async () => response);
  await expect(s.request(url, init)).rejects.toMatchObject({ status: 502 });
  expect(s.rows()[0]!.unknown).toBe(true);
});

test.each([
  '{', '{}', '{"output":[]}', '{"error":{},"output":[{}]}', '{"model":"別名","status":"failed","output":[{}]}',
])('利用量のない本文も接続側に返す: %s', async (body) => {
  const s = setup(astra, async () => new Response(body));
  expect(await (await s.request(url, init)).text()).toBe(body);
  expect(s.charges[0]).toMatchObject({ outcome: 'invalid', cost: null });
});

test.each(['claude-sonnet-5-5', 'claude-sonnet-5-6'])('Sonnet の予約と実額（%s）', async (model) => {
  const s = setup(model, async () => json({ model, usage: { input_tokens: 10, output_tokens: 5,
    cache_read_input_tokens: 20, cache_creation: { ephemeral_5m_input_tokens: 4, ephemeral_1h_input_tokens: 3 } } }));
  await s.request(url, init);
  expect(s.rows()[0]).toMatchObject({ reserve: ((Buffer.byteLength(init.body) + 4096) * 2.5 + 1000) / 1e6, cost: 94 / 1e6 });
});

test.each([0, 1])('Haiku の入力が読み書き込みで 10 万 + %i', async (extra) => {
  const model = 'claude-haiku-5-5';
  const s = setup(model, async () => json({ model, usage: { input_tokens: 99990, output_tokens: 2,
    cache_read_input_tokens: 4 + extra, cache_creation: { ephemeral_5m_input_tokens: 4, ephemeral_1h_input_tokens: 2 } } }));
  await s.request(url, { body: '{"max_tokens":100}'.padEnd(100000 + extra - 4096) });
  const factor = extra ? 5 : 1;
  expect(s.rows()[0]!.cost).toBeCloseTo((9999 + (4 + extra) * 0.01 + 0.5 + 0.4 + 1) * factor / 1e6, 12);
  expect(s.rows()[0]!.reserve).toBeCloseTo(((100000 + extra) * 0.125 + 50) * factor / 1e6, 12);
});
