import { t } from '../i18n';
import type { LlmProviderId } from '@/domain/llmApiLog';

/**
 * 全 LLM プロバイダ共通の低レベル I/F。
 * requirements.md §4.9 で「skill と provider を直交させる」方針に従い、
 * ここでは `chat(messages, options) -> response` だけを公開する。
 * skill 側のロジックは features/formula/skills/* に持つ。
 */

export interface ChatMessage {
  role: 'system' | 'user' | 'model';
  content: string;
}

export type ResponseFormat = 'text' | 'json';

/**
 * 構造化出力（structured output）に渡す JSON Schema。
 * 標準 JSON Schema 方言（`type` は小文字 / `additionalProperties` 等）で記述する。
 * 各プロバイダ実装がそのプロバイダの方言へ変換して constrained decoding に流す。
 */
export type JsonSchema = Record<string, unknown>;

export interface RequestMetadata {
  generationSettingsSent: Record<string, unknown>;
  responseSchemaSent?: unknown;
}

export interface ChatOptions {
  /** HTTP 送信直前に、本文から取り出した設定を通知する。 */
  onRequestSent?: (metadata: RequestMetadata) => void;
  signal?: AbortSignal;
  temperature?: number;
  maxOutputTokens?: number;
  /** `'json'` を指定すると JSON モードを要求する。skill 側で構造化出力にしたいときに使う */
  responseFormat?: ResponseFormat;
  /**
   * JSON Schema を渡すと **構造化出力（スキーマ制約付き）** を要求する。
   * `responseFormat: 'json'` 単体は MIME ヒントに過ぎず壊れた JSON が出うるため、
   * 確実に valid な JSON が欲しい skill はこちらを使う。
   */
  responseSchema?: JsonSchema;
}

export interface ChatResponse {
  /** モデル出力テキスト（responseFormat=json でも文字列のまま） */
  text: string;
  /** プロンプト側のトークン数。プロバイダが返さなければ null */
  tokensIn: number | null;
  /** 生成側のトークン数。同上 */
  tokensOut: number | null;
  /** プロバイダ生レスポンス（apiLogger が Drive へそのまま保存する） */
  raw: unknown;
  /** 提供元が応答で報告した費用（USD） */
  costUsd?: number | null;
  modelReported?: string | null;
  providerReported?: string | null;
  finishReason?: string | null;
}

export interface LLMProvider {
  readonly providerId: LlmProviderId;
  readonly model: string;
  chat(messages: readonly ChatMessage[], options?: ChatOptions): Promise<ChatResponse>;
  chatWithTools?(system: string, messages: readonly ToolChatMessage[], tools: readonly ToolDefinition[], options?: ToolChatOptions): Promise<ToolChatResponse>;
}

export interface ToolChatMessage {
  role: 'user' | 'assistant';
  content: string | readonly unknown[];
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

export type ToolChatOptions = Pick<ChatOptions, 'signal' | 'maxOutputTokens' | 'onRequestSent'>;
export interface ToolCall { id: string; name: string; input: unknown }
export interface ToolChatResponse extends ChatResponse {
  content: readonly unknown[];
  toolCalls: ToolCall[];
  stopReason: string | null;
}

/** プロバイダ呼び出し時の例外（4xx/5xx を統一的に表す） */
export class LlmProviderError extends Error {
  readonly providerId: LlmProviderId;
  readonly status: number | null;
  readonly responseBody: string;

  constructor(
    message: string,
    providerId: LlmProviderId,
    status: number | null,
    responseBody: string
  ) {
    super(message);
    this.name = 'LlmProviderError';
    this.providerId = providerId;
    this.status = status;
    this.responseBody = responseBody;
  }
}

export type LlmResponseFailureKind = 'schema_enforcement_failed' | 'truncated' | 'refusal' | 'unexpected_stop';

/** HTTP 200 で返ったが、結果として使えない応答。課金された使用量を残すため応答を持つ。 */
export class LlmResponseError extends LlmProviderError {
  constructor(readonly kind: LlmResponseFailureKind, providerId: LlmProviderId, readonly response: ChatResponse) {
    super(t(`llm.responseError.${kind}`), providerId, null, '');
    this.name = 'LlmResponseError';
  }
}

/** tsx でモジュールが重複しても判定できるよう、instanceof でなく name と kind で見る。 */
export function asLlmResponseError(err: unknown): LlmResponseError | null {
  if (!err || typeof err !== 'object' || !('name' in err) || err.name !== 'LlmResponseError'
    || !('kind' in err)) return null;
  switch (err.kind) {
    case 'schema_enforcement_failed':
    case 'truncated':
    case 'refusal':
    case 'unexpected_stop':
      return err as LlmResponseError;
    default:
      return null;
  }
}
