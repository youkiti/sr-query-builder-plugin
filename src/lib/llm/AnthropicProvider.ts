import { requestMetadata } from './requestMetadata';
import {
  LlmProviderError,
  LlmResponseError,
  type ChatMessage,
  type ChatOptions,
  type ChatResponse,
  type LLMProvider,
  type ToolChatMessage,
  type ToolDefinition,
  type ToolChatOptions,
  type ToolChatResponse,
  type ToolCall,
} from './LLMProvider';

export type AnthropicEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface AnthropicProviderOptions {
  apiKey: string;
  model: string;
  fetch?: typeof fetch;
  effort?: AnthropicEffort;
}

const ENDPOINT = 'https://api.anthropic.com/v1/messages';

interface AnthropicResponse {
  model?: string;
  content?: unknown[];
  stop_reason?: string | null;
  usage?: {
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
  };
}

/** Anthropic Messages API への直接接続。fetch はテスト用に注入できる。 */
export class AnthropicProvider implements LLMProvider {
  readonly providerId = 'anthropic' as const;
  readonly model: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly effort: AnthropicEffort | undefined;

  constructor(options: AnthropicProviderOptions) {
    this.apiKey = options.apiKey;
    this.model = options.model;
    this.fetchImpl = options.fetch;
    this.effort = options.effort;
  }

  async chat(messages: readonly ChatMessage[], options: ChatOptions = {}): Promise<ChatResponse> {
    const body: Record<string, unknown> = {
      model: this.model,
      max_tokens: options.maxOutputTokens ?? 16000,
      messages: messages.filter((m) => m.role !== 'system').map((m) => ({
        role: m.role === 'model' ? 'assistant' : m.role,
        content: m.content,
      })),
      ...this.thinking(),
    };
    const system = messages.filter((m) => m.role === 'system');
    if (system.length > 0) body['system'] = system.map((m) => m.content).join('\n\n');
    // temperature は送らず、構造化出力と推論の強さだけを指定する。
    if (options.responseSchema || this.effort !== undefined) {
      body['output_config'] = {
        ...(options.responseSchema
          ? { format: { type: 'json_schema', schema: options.responseSchema } } : {}),
        ...(this.effort !== undefined ? { effort: this.effort } : {}),
      };
    }
    options.onRequestSent?.(requestMetadata(body));
    return this.readResponse(await this.request(body, options.signal), options.responseSchema ? 'schema' : 'text');
  }

  async chatWithTools(system: string, messages: readonly ToolChatMessage[], tools: readonly ToolDefinition[],
    options: ToolChatOptions = {}): Promise<ToolChatResponse> {
    const body = {
      model: this.model, max_tokens: options.maxOutputTokens ?? 16000,
      system, messages, ...this.thinking(),
      tools: tools.map(({ name, description, inputSchema }) => ({ name, description, input_schema: inputSchema })),
      cache_control: { type: 'ephemeral' },
      ...(this.effort !== undefined ? { output_config: { effort: this.effort } } : {}),
    };
    options.onRequestSent?.(requestMetadata(body));
    const json = await this.request(body, options.signal);
    const response = this.readResponse(json, 'tools');
    const content = json.content ?? [];
    if (json.stop_reason === 'end_turn') {
      return { ...response, content, toolCalls: [], stopReason: json.stop_reason };
    }
    const toolCalls: ToolCall[] = [];
    let requested = 0;
    for (const block of content) {
      if (block && typeof block === 'object' && 'type' in block && block.type === 'tool_use') requested++;
      if (block && typeof block === 'object' && 'type' in block && block.type === 'tool_use'
        && 'id' in block && typeof block.id === 'string' && 'name' in block && typeof block.name === 'string'
        && block.id && block.name && 'input' in block && block.input && typeof block.input === 'object'
        && !Array.isArray(block.input)) toolCalls.push({ id: block.id, name: block.name, input: block.input });
    }
    // 壊れた呼び出しだけを捨てると、会話に残した呼び出しへの結果が欠けて次の送信が拒まれる。
    if (!toolCalls.length || toolCalls.length !== requested) throw new LlmResponseError('unexpected_stop', this.providerId, response);
    return { ...response, content, toolCalls, stopReason: json.stop_reason ?? null };
  }

  private thinking(): Record<string, unknown> {
    return /^claude-(?:opus|sonnet|haiku)-5/.test(this.model) ? { thinking: { type: 'adaptive' } } : {};
  }

  private async request(body: Record<string, unknown>, signal?: AbortSignal): Promise<AnthropicResponse> {
    const fetchFn = this.fetchImpl ?? globalThis.fetch;
    const res = await fetchFn(ENDPOINT, {
      method: 'POST',
      signal,
      headers: {
        'x-api-key': this.apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text().catch((err: unknown) => {
        if (signal?.aborted) throw err;
        return '';
      });
      // 応答本文がキーを含んでいても例外やログへ残さない。
      const safeText = this.apiKey ? text.split(this.apiKey).join('[REDACTED]') : text;
      throw new LlmProviderError(
        `Anthropic API failed: HTTP ${res.status}`, this.providerId, res.status, safeText
      );
    }
    return await res.json() as AnthropicResponse;
  }

  // 終了理由                         構造化         文章       道具
  // end_turn                         最後の文章     全文       全文のみ
  // tool_use                         想定外         全文       すべて有効な呼び出し
  // max_tokens / コンテキスト超過     途切れ         全文       途切れ
  // refusal                          拒否           全文       拒否
  // schema_enforcement_failed        形式失敗       形式失敗   形式失敗
  // その他（欠落を含む）              想定外         全文       想定外
  private readResponse(json: AnthropicResponse, mode: 'schema' | 'text' | 'tools'): ChatResponse {
    const texts = (json.content ?? []).flatMap((block) => block && typeof block === 'object'
      && 'type' in block && block.type === 'text' && 'text' in block && typeof block.text === 'string'
      ? [block.text] : []);
    const response: ChatResponse = {
      text: texts.join(''),
      tokensIn: json.usage ? json.usage.input_tokens
        + (json.usage.cache_creation_input_tokens ?? 0)
        + (json.usage.cache_read_input_tokens ?? 0) : null,
      tokensOut: json.usage?.output_tokens ?? null,
      raw: json,
      finishReason: json.stop_reason ?? null,
      modelReported: json.model ?? null,
    };
    if (json.stop_reason === 'schema_enforcement_failed') {
      throw new LlmResponseError('schema_enforcement_failed', this.providerId, response);
    }
    if (mode === 'text') return response;
    switch (json.stop_reason) {
      case 'end_turn':
        if (mode === 'schema') response.text = texts[texts.length - 1] ?? '';
        return response;
      case 'max_tokens':
      case 'model_context_window_exceeded':
        throw new LlmResponseError('truncated', this.providerId, response);
      case 'refusal':
        throw new LlmResponseError('refusal', this.providerId, response);
      case 'tool_use':
        if (mode === 'tools') return response;
    }
    throw new LlmResponseError('unexpected_stop', this.providerId, response);
  }
}
