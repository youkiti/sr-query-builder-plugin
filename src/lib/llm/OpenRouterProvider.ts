import { requestMetadata } from './requestMetadata';
import {
  LlmProviderError,
  type ChatMessage,
  type ChatOptions,
  type ChatResponse,
  type LLMProvider,
  type ToolCall,
  type ToolChatMessage,
  type ToolChatOptions,
  type ToolChatResponse,
  type ToolDefinition,
} from './LLMProvider';

/**
 * OpenRouter（OpenAI 互換 REST API）向け実装。
 *
 * - 認証は `Authorization: Bearer {apiKey}` ヘッダ。
 * - 本拡張の `model` ロールは OpenAI 互換の `assistant` ロールへ変換する。
 *   `system` / `user` はそのまま。
 * - `responseSchema` を渡すと `response_format: { type: 'json_schema', ... }` で
 *   **構造化出力** を要求する。設定なしでスキーマを渡さず `responseFormat: 'json'` のときは
 *   `response_format: { type: 'json_object' }`（JSON モード）にフォールバックする。
 * - fetch を注入できるので network 無しでテスト可能。
 */

export interface OpenRouterProviderOptions {
  apiKey: string;
  model: string;
  fetch?: typeof fetch;
  settings?: { effort: 'low' | 'medium' | 'high'; upstream: string };
}

const ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';

interface OpenRouterResponse {
  model?: string;
  provider?: string;
  choices?: Array<{
    message?: { role?: string; content?: string | null };
    finish_reason?: string;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
}

type Obj = Record<string, unknown>;
const object = (value: unknown): value is Obj => !!value && typeof value === 'object' && !Array.isArray(value);
const tokens = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
const amount = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
// OpenRouter に登録した自分のキーで動いたとき（is_byok）は、cost に手数料だけが載り、提供元から請求される額は別の欄に入る。
function usageCost(usage: Obj) {
  const cost = amount(usage.cost);
  if (usage.is_byok !== true || cost === null) return cost;
  const upstream = object(usage.cost_details) ? amount(usage.cost_details.upstream_inference_cost) : null;
  return upstream === null ? null : cost + upstream;
}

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

export class OpenRouterProvider implements LLMProvider {
  readonly providerId = 'openrouter' as const;
  readonly model: string;
  private readonly settings: OpenRouterProviderOptions['settings'];
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch | undefined;

  constructor(options: OpenRouterProviderOptions) {
    this.settings = options.settings;
    this.apiKey = options.apiKey;
    this.model = options.model;
    this.fetchImpl = options.fetch;
  }

  async chat(messages: readonly ChatMessage[], options: ChatOptions = {}): Promise<ChatResponse> {
    const body = this.buildRequestBody(messages, options);
    const res = await this.request(body, options);
    if (this.settings) return (await this.readAgentResponse(res, options.signal)).reply;

    // 従来のモデルでは応答の欠落や JSON 解析エラーの扱いを変えない。
    const json = (await res.json()) as OpenRouterResponse;
    const text = json.choices?.[0]?.message?.content ?? '';
    return {
      text: text ?? '',
      tokensIn: json.usage?.prompt_tokens ?? null,
      tokensOut: json.usage?.completion_tokens ?? null,
      raw: json,
      finishReason: json.choices?.[0]?.finish_reason ?? null,
      modelReported: json.model ?? null,
      providerReported: json.provider ?? null,
    };
  }

  async chatWithTools(
    system: string, messages: readonly ToolChatMessage[], tools: readonly ToolDefinition[],
    options: ToolChatOptions = {}
  ): Promise<ToolChatResponse> {
    const entries = [{ role: 'system', content: system }, ...messages.flatMap(history)];
    const res = await this.request({
      model: this.model,
      messages: entries,
      tools: tools.map(({ name, description, inputSchema }) => ({
        type: 'function', function: { name, description, parameters: inputSchema },
      })),
    }, options);
    const { message, reply } = await this.readAgentResponse(res, options.signal);
    const parsed = readCalls(message, entries);
    return {
      ...reply, stopReason: reply.finishReason ?? null, toolCalls: parsed.toolCalls,
      content: [{ type: 'openrouter_message', message: parsed.message }],
    };
  }

  private async request(body: Obj, options: ToolChatOptions): Promise<Response> {
    if (this.settings || body.tools) body.max_tokens = options.maxOutputTokens ?? 16000;
    if (this.settings) {
      body.reasoning = { effort: this.settings.effort };
      body.provider = { only: [this.settings.upstream], allow_fallbacks: false };
      body.usage = { include: true };
    }
    options.onRequestSent?.(requestMetadata(body));
    const fetchFn = this.fetchImpl ?? globalThis.fetch;
    const res = await fetchFn(ENDPOINT, {
      method: 'POST',
      signal: options.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
        'HTTP-Referer': 'https://github.com/youkiti/sr-query-builder-plugin',
        'X-Title': 'sr-query-builder-plugin',
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text().catch((err: unknown) => {
        if (options.signal?.aborted) throw err;
        return '';
      });
      throw new LlmProviderError(
        `OpenRouter API failed: HTTP ${res.status}`,
        this.providerId,
        res.status,
        this.redact(text)
      );
    }
    return res;
  }

  private redact(text: string): string {
    return this.apiKey ? text.split(this.apiKey).join('[REDACTED]') : text;
  }

  private async readAgentResponse(res: Response, signal?: AbortSignal): Promise<{ message: Obj; reply: ChatResponse }> {
    const failure = (status = 502, body = '') => new LlmProviderError(
      `OpenRouter の要求に失敗しました（${status}）`, this.providerId, status, body
    );
    let raw: unknown;
    try {
      raw = await res.json();
      // 報告されたモデル名や提供元を含め、ログと次の会話に残る文字列からキーを除く。
      if (object(raw) && this.apiKey) {
        const encoded = JSON.stringify(raw);
        if (encoded.includes(JSON.stringify(this.apiKey).slice(1, -1))) {
          raw = JSON.parse(encoded, (_key, value: unknown) => typeof value === 'string' ? this.redact(value) : value);
        }
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      throw failure();
    }
    if (!object(raw)) throw failure();
    const choice: Obj = Array.isArray(raw.choices) && object(raw.choices[0]) ? raw.choices[0] : {};
    // 正常な応答に error: null が付くことがあるため、値があるときだけ失敗とする。
    const error = raw.error ?? choice.error;
    if (error !== undefined && error !== null) {
      throw failure(object(error) && typeof error.code === 'number' ? error.code : 502, this.redact(JSON.stringify(error) ?? ''));
    }
    const message = choice.message;
    if (!object(message)) throw failure();
    const usage: Obj = object(raw.usage) ? raw.usage : {};
    return { message, reply: {
      raw, text: typeof message.content === 'string' ? message.content : '',
      tokensIn: tokens(usage.prompt_tokens), tokensOut: tokens(usage.completion_tokens),
      costUsd: usageCost(usage),
      finishReason: typeof choice.finish_reason === 'string' ? choice.finish_reason : null,
      modelReported: typeof raw.model === 'string' ? raw.model : null,
      providerReported: typeof raw.provider === 'string' ? raw.provider : null,
    } };
  }

  private buildRequestBody(
    messages: readonly ChatMessage[],
    options: ChatOptions
  ): Record<string, unknown> {
    const mapped = messages.map((m) => ({
      role: m.role === 'model' ? 'assistant' : m.role,
      content: m.content,
    }));

    const body: Record<string, unknown> = {
      model: this.model,
      messages: mapped,
    };
    if (!this.settings && options.temperature !== undefined) {
      body['temperature'] = options.temperature;
    }
    if (!this.settings && options.maxOutputTokens !== undefined) {
      body['max_tokens'] = options.maxOutputTokens;
    }
    if (options.responseSchema) {
      // OpenAI 互換の構造化出力。strict:true は additionalProperties:false と
      // 全プロパティ required を要求するため、schema 側でそれを満たしている前提。
      body['response_format'] = {
        type: 'json_schema',
        json_schema: {
          name: 'response',
          strict: true,
          schema: options.responseSchema,
        },
      };
    } else if (!this.settings && options.responseFormat === 'json') {
      body['response_format'] = { type: 'json_object' };
    }
    return body;
  }
}
