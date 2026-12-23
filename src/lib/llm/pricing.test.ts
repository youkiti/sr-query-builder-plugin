import { estimateCostUsd, responseCostUsd, MODEL_PRICING } from './pricing';

describe('estimateCostUsd', () => {
  test('Haiku の長いプロンプトは入力・出力とも段階単価を使う', () => {
    expect(estimateCostUsd('claude-haiku-5-5', 200000, 1000)).toBeCloseTo(0.1025, 10);
    expect(estimateCostUsd('claude-haiku-5-5', 100000, 1000)).toBeCloseTo(0.0105, 10);
    expect(estimateCostUsd('claude-haiku-5-5', 100001, 1000)).toBeCloseTo(0.0525005, 10);
    expect(estimateCostUsd('claude-haiku-5-5', null, 1000)).toBeCloseTo(0.0005, 10);
  });
  test('gemini-2.5-pro は入力 $1.25 / 出力 $10.00 per 1M で概算する', () => {
    // 1,000,000 入力 + 500,000 出力 = 1.25 + 5.00 = 6.25 USD
    expect(estimateCostUsd('gemini-2.5-pro', 1_000_000, 500_000)).toBeCloseTo(6.25, 10);
  });

  test('単価表に無いモデルは null', () => {
    expect(estimateCostUsd('gpt-5', 1000, 1000)).toBeNull();
  });

  test('トークン数が両方 null なら null', () => {
    expect(estimateCostUsd('gemini-2.5-pro', null, null)).toBeNull();
  });

  test('片方だけ取れていれば取れた側のみで概算する', () => {
    // 入力のみ 1M → 1.25 USD
    expect(estimateCostUsd('gemini-2.5-pro', 1_000_000, null)).toBeCloseTo(1.25, 10);
    // 出力のみ 1M → 10.00 USD
    expect(estimateCostUsd('gemini-2.5-pro', null, 1_000_000)).toBeCloseTo(10.0, 10);
  });

  test('gemini-3.5-flash は概算コストを返す', () => {
    expect(estimateCostUsd('gemini-3.5-flash', 1_000_000, 1_000_000)).not.toBeNull();
  });

  test('gemini-3.6-flash は概算コストを返す', () => {
    expect(estimateCostUsd('gemini-3.6-flash', 1_000_000, 1_000_000)).not.toBeNull();
  });

  test('gemini-3.5-flash-lite は概算コストを返す', () => {
    expect(estimateCostUsd('gemini-3.5-flash-lite', 1_000_000, 1_000_000)).not.toBeNull();
  });

  test('qwen/qwen3-235b-a22b-2507 は概算コストを返す', () => {
    expect(estimateCostUsd('qwen/qwen3-235b-a22b-2507', 1_000_000, 0)).not.toBeNull();
  });

  test('deepseek/deepseek-v4-flash は概算コストを返す', () => {
    expect(estimateCostUsd('deepseek/deepseek-v4-flash', 0, 1_000_000)).not.toBeNull();
  });

  test('既定モデル gemini-2.5-pro が単価表に存在する', () => {
    expect(MODEL_PRICING['gemini-2.5-pro']).toEqual({
      inputPerMillion: 1.25,
      outputPerMillion: 10.0,
    });
  });
});

test.each([
  ['claude-opus-5-6', 24], ['claude-opus-5-5', 24], ['claude-sonnet-5-5', 12], ['claude-haiku-5-5', 0.6],
] as const)('Anthropic の単価: %s', (model, cost) => {
  expect(estimateCostUsd(model, 1000, 1000)).toBeCloseTo(cost / 1000);
});

test('報告額が 0 でも優先し、不明なら Featherless の単価で概算する', () => {
  const usage = { tokensIn: 1_000_000, tokensOut: 500_000 };
  for (const costUsd of [0, 0.1, null, undefined]) {
    expect(responseCostUsd('qwen/qwen4-35b-a3b', { ...usage, costUsd })).toBeCloseTo(costUsd ?? 0.24);
  }
});

test('Sol のキャッシュ単価と、単価未設定のモデルの通常課金', () => {
  const cache = { cachedTokensIn: 100_000, cacheWriteTokensIn: 50_000 };
  expect(estimateCostUsd('gpt-6.2-sol', 272_000, 1000, cache)).toBeCloseTo(0.244 + 0.01 + 0.125 + 0.01, 10);
  expect(estimateCostUsd('gpt-6.2-sol', 300_000, 1000, cache)).toBeCloseTo(0.6 + 0.02 + 0.25 + 0.015, 10);
  expect(estimateCostUsd('claude-opus-5-5', 200_000, 0, cache)).toBeCloseTo(0.8, 10);
});
