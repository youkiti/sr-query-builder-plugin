import {
  LlmProviderError,
  type ChatMessage, type ChatOptions, type ChatResponse, type LLMProvider,
  type ToolCall, type ToolChatMessage, type ToolChatOptions, type ToolChatResponse, type ToolDefinition,
} from './LLMProvider';
import { estimateCostUsd } from './pricing';
import { requestMetadata } from './requestMetadata';

export interface OpenAIProviderOptions {
  apiKey: string;
  model: string;
  fetch?: typeof fetch;
  effort?: 'low' | 'medium' | 'high';
}

const ENDPOINT = 'https://api.openai.com/v1/responses';
type Obj = Record<string, unknown>;
const object = (value: unknown): value is Obj => !!value && typeof value === 'object' && !Array.isArray(value);
const tokens = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

function history({ role, content }: ToolChatMessage): Obj[] {
  if (typeof content === 'string') return [{ role, content }];
  if (!content.length) throw new Error('道具の会話履歴が不正です');
  return content.map((item) => {
    if (role === 'assistant') {
      if (object(item) && (item.type === 'reasoning'
        || (item.type === 'message' && Array.isArray(item.content))
        || (item.type === 'function_call' && typeof item.call_id === 'string' && item.call_id
          && typeof item.name === 'string' && typeof item.arguments === 'string'))) return item;
      throw new Error('道具の会話履歴が不正です');
    }
    if (!object(item) || item.type !== 'tool_result' || typeof item.tool_use_id !== 'string'
      || typeof item.content !== 'string') throw new Error('道具の結果が不正です');
    return { type: 'function_call_output', call_id: item.tool_use_id, output: item.content };
  });
}

/** 指示は入力の先頭に置く。GPT-6.2 以降は instructions を入力の後ろに足し、毎回キャッシュなしの単価で数えるため。 */
const developer = (content: string): Obj => ({ role: 'developer', content });

/** OpenAI Responses API への直接接続。履歴は保存せず、推論項目も次の入力へ戻す。 */
export class OpenAIProvider implements LLMProvider {
  readonly providerId = 'openai' as const;
  readonly model: string;

  constructor(private readonly config: OpenAIProviderOptions) {
    this.model = config.model;
  }

  async chat(messages: readonly ChatMessage[], options: ChatOptions = {}): Promise<ChatResponse> {
    const system = messages.filter((m) => m.role === 'system');
    const body: Obj = {
      input: [
        ...(system.length ? [developer(system.map((m) => m.content).join('\n\n'))] : []),
        ...messages.filter((m) => m.role !== 'system').map(({ role, content }) => ({
          role: role === 'model' ? 'assistant' : role, content,
        })),
      ],
    };
    if (options.responseSchema) {
      body.text = { format: { type: 'json_schema', name: 'response', strict: true, schema: options.responseSchema } };
    } else if (options.responseFormat === 'json') {
      body.text = { format: { type: 'json_object' } };
    }
    return (await this.request(body, options)).reply;
  }

  async chatWithTools(system: string, messages: readonly ToolChatMessage[], tools: readonly ToolDefinition[],
    options: ToolChatOptions = {}): Promise<ToolChatResponse> {
    const { reply, content, toolCalls } = await this.request({
      input: [developer(system), ...messages.flatMap(history)],
      // 手順書の「関数は 1 回の応答で 1 つずつ」に合わせる。
      parallel_tool_calls: false,
      tools: tools.map(({ name, description, inputSchema }) => ({
        type: 'function', name, description, parameters: inputSchema, strict: false,
      })),
    }, options);
    return { ...reply, content, toolCalls, stopReason: reply.finishReason ?? null };
  }

  private async request(fields: Obj, options: ToolChatOptions) {
    const { effort, apiKey } = this.config;
    const body: Obj = { model: this.model, store: false, ...fields };
    if (effort) body.reasoning = { effort };
    if (effort || options.maxOutputTokens !== undefined) body.max_output_tokens = options.maxOutputTokens ?? 16000;
    const fetchFn = this.config.fetch ?? globalThis.fetch;
    options.onRequestSent?.(requestMetadata(body));
    const res = await fetchFn(ENDPOINT, {
      method: 'POST', signal: options.signal,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
    });
    const failure = (status = 502, detail = '') => new LlmProviderError(
      `OpenAI の要求に失敗しました（${status}）`, this.providerId, status,
      apiKey ? detail.split(apiKey).join('[REDACTED]') : detail
    );
    if (!res.ok) throw failure(res.status, await res.text());
    let raw: unknown;
    try {
      raw = await res.json();
      if (object(raw) && apiKey) {
        const encoded = JSON.stringify(raw);
        const key = JSON.stringify(apiKey).slice(1, -1);
        if (encoded.includes(key)) raw = JSON.parse(encoded.split(key).join('[REDACTED]'));
      }
    } catch (error) {
      if (options.signal?.aborted || !(error instanceof SyntaxError)) throw error;
      throw failure();
    }
    if (!object(raw)) throw failure();
    if (raw.status === 'failed' || raw.error != null) {
      const limited = object(raw.error) && raw.error.code === 'rate_limit_exceeded';
      throw failure(limited ? 429 : 502, JSON.stringify(raw.error ?? ''));
    }
    if (!Array.isArray(raw.output)) throw failure();
    let text = '';
    let refused = false;
    const toolCalls: ToolCall[] = [];
    const content = raw.output.map((item: unknown) => {
      if (!object(item)) throw failure();
      if (item.type === 'message' && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (!object(part)) continue;
          if (part.type === 'output_text' && typeof part.text === 'string') text += part.text;
          if (part.type === 'refusal') refused = true;
        }
      }
      if (item.type !== 'function_call') return item;
      if (typeof item.call_id !== 'string' || !item.call_id) throw failure();
      let input: unknown;
      if (typeof item.arguments === 'string') {
        try { input = JSON.parse(item.arguments); } catch { input = null; }
      }
      toolCalls.push({ id: item.call_id, name: typeof item.name === 'string' ? item.name : '',
        input: object(input) ? input : {} });
      return object(input) ? item : { ...item, arguments: '{}' };
    });
    const status = typeof raw.status === 'string' ? raw.status : null;
    const reason = object(raw.incomplete_details) ? raw.incomplete_details.reason : null;
    const usage = object(raw.usage) ? raw.usage : {};
    const details = object(usage.input_tokens_details) ? usage.input_tokens_details : {};
    const tokensIn = tokens(usage.input_tokens);
    const tokensOut = tokens(usage.output_tokens);
    const reply: ChatResponse = {
      raw, text, tokensIn, tokensOut,
      modelReported: typeof raw.model === 'string' ? raw.model : null,
      finishReason: status === 'incomplete' ? (typeof reason === 'string' ? reason : status)
        : refused ? 'refusal' : status,
      costUsd: estimateCostUsd(this.model, tokensIn, tokensOut, {
        cachedTokensIn: tokens(details.cached_tokens) ?? 0,
        cacheWriteTokensIn: tokens(details.cache_write_tokens) ?? 0,
      }),
    };
    return { reply, content, toolCalls };
  }
}
