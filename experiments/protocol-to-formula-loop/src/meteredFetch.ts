import { estimateCostUsd, LlmProviderError, MODEL_PRICING, resolveProviderId } from '../../../src/lib/llm';
import { redact } from '../../query-optimization-bench/ncbiEval';
import { FatalRunError } from './openrouterAppProvider';
import type { Charge, createSelectLedger, Job } from './selectLedger';

// Anthropic の料金ページで Opus 5.5 は 2026-12-13、5.6 は 2026-12-23 確認。100 万トークンあたりのドル。
// Sonnet と Haiku は 2026-12-28 確認。
const opusRates = { input: 4, write5m: 5, write1h: 8, read: 0.20, output: 20 };
const sonnetRates = { input: 2, write5m: 2.5, write1h: 4, read: 0.10, output: 10 };
const anthropic: Record<string, typeof opusRates> = {
  'claude-opus-5-5': opusRates, 'claude-opus-5-6': opusRates,
  'claude-sonnet-5-5': sonnetRates, 'claude-sonnet-5-6': sonnetRates,
  'claude-haiku-5-5': { input: 0.10, write5m: 0.125, write1h: 0.20, read: 0.01, output: 0.50 },
};
function anthropicRates(model: string, prompt: number) {
  if (model === 'claude-haiku-5-5' && prompt > 100_000) {
    return { input: 0.50, write5m: 0.625, write1h: 1, read: 0.05, output: 2.50 };
  }
  const rates = anthropic[model];
  if (!rates) throw new FatalRunError('モデルの単価がありません');
  return rates;
}

type Obj = Record<string, unknown>;
const object = (value: unknown): value is Obj => !!value && typeof value === 'object' && !Array.isArray(value);
const fields = (value: unknown): Obj => object(value) ? value : {};
const tokens = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null;
const amount = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
const normalize = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '');

export class ResponseMismatch extends FatalRunError {}

export function matchesModel(model: string, reported: unknown): boolean {
  return typeof reported === 'string' && (reported === model || (resolveProviderId(model) !== 'anthropic'
    && reported.startsWith(model + '-') && /^\d/.test(reported.slice(model.length + 1))));
}

export function matchesProvider(provider: string, reported: unknown): boolean {
  return typeof reported === 'string' && normalize(reported) === normalize(provider.split('/')[0]!);
}

function reservation(model: string, body: unknown) {
  if (typeof body !== 'string') throw new FatalRunError('要求本文を計測できません');
  const data = fields(JSON.parse(body));
  const input = Buffer.byteLength(body) + 4096;
  const output = tokens(data.max_tokens ?? data.max_output_tokens) ?? 16000;
  if (resolveProviderId(model) === 'anthropic') {
    const rates = anthropicRates(model, input);
    return (input * rates.write5m + output * rates.output) / 1_000_000;
  }
  const price = MODEL_PRICING[model];
  if (!price) throw new FatalRunError('モデルの単価がありません');
  const rates = price.longPrompt && input > price.longPrompt.threshold ? price.longPrompt : price;
  return (input * (rates.cacheWritePerMillion ?? rates.inputPerMillion) + output * rates.outputPerMillion) / 1_000_000;
}

function measure(model: string, usage: Obj, charge: Charge) {
  const provider = resolveProviderId(model);
  if (provider === 'openrouter') {
    charge.promptTokens = tokens(usage.prompt_tokens) ?? 0;
    charge.completionTokens = tokens(usage.completion_tokens) ?? 0;
    charge.cachedTokens = tokens(fields(usage.prompt_tokens_details).cached_tokens) ?? 0;
    charge.reasoningTokens = tokens(fields(usage.completion_tokens_details).reasoning_tokens) ?? 0;
    const cost = amount(usage.cost);
    const upstream = usage.is_byok === true ? amount(fields(usage.cost_details).upstream_inference_cost) : 0;
    charge.cost = cost === null || upstream === null ? null : amount(cost + upstream);
  } else {
    const input = tokens(usage.input_tokens), output = tokens(usage.output_tokens);
    charge.promptTokens = input ?? 0;
    charge.completionTokens = output ?? 0;
    const details = fields(usage.output_tokens_details);
    if (provider === 'anthropic') {
      const creation = fields(usage.cache_creation);
      const hour = tokens(creation.ephemeral_1h_input_tokens) ?? 0;
      const short = tokens(creation.ephemeral_5m_input_tokens);
      charge.cachedTokens = tokens(usage.cache_read_input_tokens) ?? 0;
      charge.cacheWriteTokens = tokens(usage.cache_creation_input_tokens) ?? (hour + (short ?? 0));
      charge.promptTokens += charge.cachedTokens + charge.cacheWriteTokens;
      charge.reasoningTokens = tokens(details.thinking_tokens) ?? 0;
      if (input !== null && output !== null) {
        const rates = anthropicRates(model, charge.promptTokens);
        charge.cost = (input * rates.input + charge.cachedTokens * rates.read + (short ?? (charge.cacheWriteTokens - hour)) * rates.write5m
          + hour * rates.write1h + output * rates.output) / 1_000_000;
      }
    } else {
      const cache = fields(usage.input_tokens_details);
      charge.cachedTokens = tokens(cache.cached_tokens) ?? 0;
      charge.cacheWriteTokens = tokens(cache.cache_write_tokens) ?? 0;
      charge.reasoningTokens = tokens(details.reasoning_tokens) ?? 0;
      if (input !== null && output !== null) charge.cost = estimateCostUsd(model, input, output,
        { cachedTokensIn: charge.cachedTokens, cacheWriteTokensIn: charge.cacheWriteTokens });
    }
  }
  charge.listCost = estimateCostUsd(model, charge.promptTokens, charge.completionTokens);
  charge.outcome = charge.cost === null ? 'unknown' : 'ok';
}

interface Options {
  model: string; provider?: string; secrets: string[]; fetch: typeof fetch;
  ledger: ReturnType<typeof createSelectLedger>; job: Job; onAttempt: (charge: Charge) => void;
}

export function meteredFetch(options: Options): typeof fetch {
  const { model, provider, ledger, job, secrets } = options;
  const id = resolveProviderId(model);
  const failure = (status: number) => new LlmProviderError(`モデルへの要求に失敗しました（${status}）`, id, status, '');
  return async (input, init) => {
    const end = ledger.reserve(job, reservation(model, init?.body));
    const charge: Charge = { cost: null, listCost: null, model: null, provider: null, outcome: 'unknown',
      promptTokens: 0, completionTokens: 0, reasoningTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 };
    try {
      let response: Response;
      try { response = await options.fetch(input, init); }
      catch (error) {
        if (init?.signal?.aborted) throw error;
        throw failure(503);
      }
      if (!response.ok) {
        charge.outcome = 'http_error';
        charge.cost = 0;
        return response;
      }
      let text: string;
      try { text = await response.text(); }
      catch (error) {
        if (init?.signal?.aborted) throw error;
        throw failure(502);
      }
      charge.outcome = 'invalid';
      let raw: Obj = {};
      try { raw = fields(JSON.parse(text)); } catch { /* 元の本文を接続側に渡す。 */ }
      charge.model = typeof raw.model === 'string' ? redact(raw.model, secrets) : null;
      charge.provider = typeof raw.provider === 'string' ? redact(raw.provider, secrets) : id === 'openrouter' ? null : id;
      if (object(raw.usage)) measure(model, raw.usage, charge);
      if (raw.error == null && raw.status !== 'failed') {
        const hasContent = [raw.content, raw.output, raw.choices].some((value) => Array.isArray(value) && value.length > 0);
        if ((hasContent || typeof raw.model === 'string') && !matchesModel(model, raw.model)) {
          throw new ResponseMismatch('応答したモデルが指定と異なります');
        }
        if (id === 'openrouter' && (hasContent || typeof raw.provider === 'string') && !matchesProvider(provider!, raw.provider)) {
          throw new ResponseMismatch('応答した提供元が指定と異なります');
        }
      }
      const headers = new Headers(response.headers);
      headers.delete('content-encoding');
      headers.delete('content-length');
      return new Response(text || null, { status: response.status, statusText: response.statusText, headers });
    } finally {
      end(charge);
      options.onAttempt(charge);
    }
  };
}
