import { LlmProviderError, type ChatOptions, type LLMProvider, type ToolCall, type ToolChatMessage, type ToolChatOptions } from '../../../src/lib/llm';
import { redact } from '../../query-optimization-bench/ncbiEval';

export class FatalRunError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FatalRunError';
  }
}

export interface Attempt {
  cost: number | null;
  promptTokens: number; completionTokens: number; reasoningTokens: number; cachedTokens: number;
  model: string | null; provider: string | null;
  outcome: 'ok' | 'http_error' | 'invalid' | 'unknown';
}
interface Options {
  apiKey: string; model: string; provider: string; effort: 'low' | 'medium' | 'high';
  fetch: typeof fetch; onAttempt: (attempt: Attempt) => void; beforeRequest: () => void;
}

type Obj = Record<string, unknown>;
const object = (value: unknown): value is Obj => !!value && typeof value === 'object' && !Array.isArray(value);
const tokens = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
const amount = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
// OpenRouter に登録した自分のキーで動いたとき（is_byok）は、cost に手数料だけが載り、提供元から請求される額は別の欄に入る。
function usageCost(usage: Obj) {
  const cost = amount(usage.cost);
  if (usage.is_byok !== true || cost === null) return cost;
  const upstream = object(usage.cost_details) ? amount(usage.cost_details.upstream_inference_cost) : null;
  return upstream === null ? null : cost + upstream;
}
const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '');
const failure = (status: number) => new LlmProviderError(`OpenRouter の要求に失敗しました（${status}）`, 'openrouter', status, '');

function history({ role, content }: ToolChatMessage): Obj[] {
  if (typeof content === 'string') return [{ role, content }];
  const first = content[0];
  if (role === 'assistant' && content.length === 1 && object(first) && first.type === 'openrouter_message'
    && object(first.message)) return [first.message];
  if (role !== 'user' || !content.length) throw new Error('道具の会話履歴が不正です');
  return content.map((item) => {
    if (!object(item) || item.type !== 'tool_result' || typeof item.tool_use_id !== 'string'
      || typeof item.content !== 'string') throw new Error('道具の結果が不正です');
    return { role: 'tool', tool_call_id: item.tool_use_id, content: item.content };
  });
}

function readCalls(message: Obj, messages: Obj[]) {
  const toolCalls: ToolCall[] = [];
  if (!Array.isArray(message.tool_calls)) return { message, toolCalls };
  // 同じ応答の後続の呼び出しとも、過去の呼び出しとも補った ID が重ならないようにする。
  const used = new Set<string>();
  for (const entry of [...messages, message]) {
    if (Array.isArray(entry.tool_calls)) for (const call of entry.tool_calls) {
      if (object(call) && typeof call.id === 'string') used.add(call.id);
    }
  }
  let next = 1;
  const calls = message.tool_calls.map((value: unknown) => {
    const call: Obj = object(value) ? value : {};
    const fn: Obj = object(call.function) ? call.function : {};
    let id = typeof call.id === 'string' ? call.id : '';
    if (!id) {
      do { id = `call_${next++}`; } while (used.has(id));
      used.add(id);
    }
    const name = typeof fn.name === 'string' ? fn.name : '';
    let args = typeof fn.arguments === 'string' && fn.arguments ? fn.arguments : '{}';
    let input: unknown;
    try { input = JSON.parse(args); } catch { input = null; }
    if (!object(input)) { input = {}; args = '{}'; }
    toolCalls.push({ id, name, input });
    return { ...call, id, function: { ...fn, name, arguments: args } };
  });
  return { message: { ...message, tool_calls: calls }, toolCalls };
}

export function createOpenRouterAppProvider(options: Options): LLMProvider {
  const { apiKey, model, provider, effort } = options;
  const reported = (value: unknown) => typeof value === 'string' ? redact(value, [apiKey]) : null;

  async function request(payload: Obj, { signal, maxOutputTokens }: ToolChatOptions) {
    const body = JSON.stringify({ model, ...payload, max_tokens: maxOutputTokens ?? 16000, reasoning: { effort },
      provider: { only: [provider], allow_fallbacks: false }, usage: { include: true } });
    const attempt: Attempt = { cost: null, promptTokens: 0, completionTokens: 0, reasoningTokens: 0, cachedTokens: 0,
      model: null, provider: null, outcome: 'unknown' };
    options.beforeRequest();
    try {
      let response: Response;
      try {
        response = await options.fetch('https://openrouter.ai/api/v1/chat/completions', { method: 'POST', signal, body,
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json',
            'HTTP-Referer': 'https://github.com/youkiti/sr-query-builder-plugin', 'X-Title': 'sr-query-builder-plugin' } });
      } catch (error) {
        if (signal?.aborted) throw error;
        throw failure(503);
      }
      if (!response.ok) {
        attempt.outcome = 'http_error';
        attempt.cost = 0;
        throw failure(response.status);
      }
      let raw: unknown;
      try { raw = await response.json(); }
      catch (error) {
        if (signal?.aborted) throw error;
        attempt.outcome = 'invalid';
        throw failure(502);
      }
      attempt.outcome = 'invalid';
      if (!object(raw)) throw failure(502);
      const usage: Obj = object(raw.usage) ? raw.usage : {};
      attempt.model = reported(raw.model);
      attempt.provider = reported(raw.provider);
      attempt.cost = usageCost(usage);
      attempt.promptTokens = tokens(usage.prompt_tokens);
      attempt.completionTokens = tokens(usage.completion_tokens);
      attempt.reasoningTokens = object(usage.completion_tokens_details) ? tokens(usage.completion_tokens_details.reasoning_tokens) : 0;
      attempt.cachedTokens = object(usage.prompt_tokens_details) ? tokens(usage.prompt_tokens_details.cached_tokens) : 0;
      const choice: Obj = Array.isArray(raw.choices) && object(raw.choices[0]) ? raw.choices[0] : {};
      if ('error' in raw || 'error' in choice) {
        const error = raw.error ?? choice.error;
        throw failure(object(error) && typeof error.code === 'number' ? error.code : 502);
      }
      const message = choice.message;
      if (!object(message)) throw failure(502);
      attempt.outcome = attempt.cost === null ? 'unknown' : 'ok';
      if (raw.model != null && raw.model !== model && !(typeof raw.model === 'string' && raw.model.startsWith(model + '-'))) {
        throw new FatalRunError('応答したモデルが指定と異なります');
      }
      if (typeof raw.provider === 'string' && normalize(raw.provider) !== normalize(provider.split('/')[0]!)) {
        throw new FatalRunError('応答した提供元が指定と異なります');
      }
      return { message, reply: { raw, text: typeof message.content === 'string' ? message.content : '',
        tokensIn: attempt.promptTokens, tokensOut: attempt.completionTokens, finishReason: reported(choice.finish_reason),
        modelReported: attempt.model, providerReported: attempt.provider } };
    } finally {
      options.onAttempt(attempt);
    }
  }

  return {
    // 測定時だけ、アプリの Anthropic 用の抽出指示と道具を使う生成経路を選ぶ。
    providerId: 'anthropic', model,
    async chat(messages, opts: ChatOptions = {}) {
      const { reply } = await request({
        messages: messages.map(({ role, content }) => ({ role: role === 'model' ? 'assistant' : role, content })),
        ...(opts.responseSchema ? { response_format: { type: 'json_schema',
          json_schema: { name: 'response', strict: true, schema: opts.responseSchema } } } : {}),
      }, opts);
      return reply;
    },
    async chatWithTools(system, messages, tools, opts: ToolChatOptions = {}) {
      const entries = [{ role: 'system', content: system }, ...messages.flatMap(history)];
      const { message, reply } = await request({ messages: entries,
        tools: tools.map(({ name, description, inputSchema }) => ({ type: 'function', function: { name, description, parameters: inputSchema } })),
      }, opts);
      const parsed = readCalls(message, entries);
      return { ...reply, stopReason: reply.finishReason, toolCalls: parsed.toolCalls,
        content: [{ type: 'openrouter_message', message: parsed.message }] };
    },
  };
}
