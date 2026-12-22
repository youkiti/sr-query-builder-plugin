import type { ChatResponse } from './LLMProvider';

/**
 * LLM のモデル別単価表と概算コスト計算。
 * requirements.md §10（コスト見積もり）に対応し、LLMApiLog.cost_estimate_usd を埋める。
 */

/** 入力・出力それぞれの USD / 100 万トークン単価 */
interface TokenRates {
  /** 入力 1M トークンあたりの USD */
  inputPerMillion: number;
  /** 出力 1M トークンあたりの USD */
  outputPerMillion: number;
  cachedInputPerMillion?: number;
  cacheWritePerMillion?: number;
}

export interface ModelPricing extends TokenRates {
  longPrompt?: TokenRates & { threshold: number };
}

/**
 * モデル名 → 単価の対応表。
 * 2026-06 時点の概算。価格改定時に要更新。
 * 未知のモデルは表に載せず、cost_estimate_usd は null のままにする。
 */
export const MODEL_PRICING: Readonly<Record<string, ModelPricing>> = {
  // 2026-12-13 時点。入力の総数で要求全体の単価を決める。
  'gpt-6.3-astra': {
    inputPerMillion: 8, outputPerMillion: 40, cachedInputPerMillion: 0.40, cacheWritePerMillion: 10,
    longPrompt: { threshold: 272_000, inputPerMillion: 16, outputPerMillion: 60,
      cachedInputPerMillion: 0.80, cacheWritePerMillion: 20 },
  },
  'gpt-6.2-sol': {
    inputPerMillion: 2, outputPerMillion: 10, cachedInputPerMillion: 0.10, cacheWritePerMillion: 2.50,
    longPrompt: { threshold: 272_000, inputPerMillion: 4, outputPerMillion: 15,
      cachedInputPerMillion: 0.20, cacheWritePerMillion: 5 },
  },
  // 2026-12-23 時点の Anthropic 単価（USD / 100 万トークン）。
  'claude-opus-5-6': { inputPerMillion: 4, outputPerMillion: 20 },
  // 2026-10-08 時点の Anthropic 単価（USD / 100 万トークン）。
  'claude-opus-5-5': { inputPerMillion: 4, outputPerMillion: 20 },
  'claude-sonnet-5-5': { inputPerMillion: 2, outputPerMillion: 10 },
  // Haiku はプロンプト 10 万トークン以下。超過時は入力 0.50 / 出力 2.50。
  'claude-haiku-5-5': { inputPerMillion: 0.10, outputPerMillion: 0.50,
    longPrompt: { threshold: 100_000, inputPerMillion: 0.50, outputPerMillion: 2.50 } },
  // Gemini 2.5 Pro: 入力 $1.25 / 出力 $10.00（per 1M tokens）
  'gemini-2.5-pro': { inputPerMillion: 1.25, outputPerMillion: 10.0 },
  // 以下は 2026-06 時点の概算価格。実際の単価は各プロバイダの料金ページで確認すること。
  // gemini-2.0-flash は停止済み（過去の記録の費用表示用）。
  'gemini-2.0-flash': { inputPerMillion: 0.10, outputPerMillion: 0.40 },
  'gemini-3.5-flash': { inputPerMillion: 1.5, outputPerMillion: 9.0 },
  // 2026-07-22 追加。Gemini 3.6 Flash / gemini-3.5-flash-lite（公式料金ページで確認・更新）。
  'gemini-3.6-flash': { inputPerMillion: 1.5, outputPerMillion: 7.5 },
  'gemini-3.5-flash-lite': { inputPerMillion: 0.3, outputPerMillion: 2.5 },
  'qwen/qwen3-235b-a22b-2507': { inputPerMillion: 0.14, outputPerMillion: 0.14 },
  // 2026-12-13 に OpenRouter 公開 API（/api/v1/models/qwen/qwen4-35b-a3b/endpoints）で
  // 確認した固定先 Featherless の単価。キャッシュ割引は含まない。
  'qwen/qwen4-35b-a3b': { inputPerMillion: 0.06, outputPerMillion: 0.36 },
  'deepseek/deepseek-v4-flash': { inputPerMillion: 0.07, outputPerMillion: 0.14 },
};

/**
 * tokens_in / tokens_out からモデル単価で概算コスト（USD）を計算する。
 * - 単価表に無いモデル、またはトークン数が両方とも null の場合は null を返す。
 * - 片方のトークン数だけ取れている場合は、取れている側のみで概算する。
 */
export function estimateCostUsd(
  model: string,
  tokensIn: number | null,
  tokensOut: number | null,
  cache?: { cachedTokensIn: number; cacheWriteTokensIn: number }
): number | null {
  const pricing = MODEL_PRICING[model];
  if (pricing === undefined) {
    return null;
  }
  if (tokensIn === null && tokensOut === null) {
    return null;
  }
  const rates = pricing.longPrompt && tokensIn !== null && tokensIn > pricing.longPrompt.threshold
    ? pricing.longPrompt : pricing;
  const total = tokensIn ?? 0;
  const read = cache ? Math.min(total, Math.max(0, cache.cachedTokensIn)) : 0;
  const write = cache ? Math.min(total - read, Math.max(0, cache.cacheWriteTokensIn)) : 0;
  const inputCost = ((total - read - write) / 1_000_000) * rates.inputPerMillion
    + (read / 1_000_000) * (rates.cachedInputPerMillion ?? rates.inputPerMillion)
    + (write / 1_000_000) * (rates.cacheWritePerMillion ?? rates.inputPerMillion);
  const outputCost = ((tokensOut ?? 0) / 1_000_000) * rates.outputPerMillion;
  return inputCost + outputCost;
}

export function responseCostUsd(
  model: string,
  response: Pick<ChatResponse, 'costUsd' | 'tokensIn' | 'tokensOut'>
): number | null {
  return response.costUsd ?? estimateCostUsd(model, response.tokensIn, response.tokensOut);
}
