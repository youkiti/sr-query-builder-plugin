import { PROVIDER_NAMES, ensureLlmHostPermission, type LlmHostPermissions } from '@/lib/llm/hostPermissions';
import { getPromptVersion } from '@/features/formula/skills/promptVersions';
import type { LlmApiLogEntry, LlmPurpose, LlmProviderId } from '@/domain/llmApiLog';
import type { LlmRequestState, RetryOptions } from '@/lib/llm/retry';
import { responseCostUsd } from '@/lib/llm/pricing';
import { SHEET_HEADERS } from '@/domain/sheetsSchema';
import type { ProjectStoreDeps } from '@/features/project';
import {
  appendRow,
  ensureSheetHeaders,
  uploadTextFile,
  type GoogleApiDeps,
} from '@/lib/google';
import {
  createProvider,
  resolveProviderId,
  resolveEffectiveModel,
  withLogging,
  withRetry,
  withSignalDeadline,
  type LLMProvider,
} from '@/lib/llm';

/**
 * LLM プロバイダ生成サービス。
 *
 * - chrome.storage から選択モデルのプロバイダの API キーを取得
 * - Gemini / OpenRouter / Anthropic / OpenAI のプロバイダを生成
 * - withLogging で Drive へ prompt/response を保存し、LLMApiLog に行追記
 * - withRetry で 429/5xx の一時的エラーと形式失敗を指数バックオフで自動再試行
 *
 * skill は呼び出すたびに purpose が変わるため、`LlmProviderFactory.forPurpose(purpose)`
 * の形で提供する（LLMProvider 自体は purpose を持たないという §4.9 の方針に従う）。
 */

export const STORAGE_KEY_GEMINI = 'apiKeys.gemini';
export const STORAGE_KEY_OPENROUTER = 'apiKeys.openrouter';
export const STORAGE_KEY_ANTHROPIC = 'apiKeys.anthropic';
export const STORAGE_KEY_OPENAI = 'apiKeys.openai';
export const STORAGE_KEY_LLM_MODEL = 'llm.selectedModel';
const LLM_LOG_HEADER = SHEET_HEADERS.LLMApiLog;

export class LlmApiKeyMissingError extends Error {
  constructor(provider: string = 'Gemini') {
    super(
      provider +
        ' API キーが未設定です。Options 画面（chrome://extensions の拡張詳細 → 拡張機能のオプション）で設定してください。'
    );
    this.name = 'LlmApiKeyMissingError';
  }
}

export interface LlmFactoryDeps {
  hostPermissions?: LlmHostPermissions;
  ensureAiConsent?: (providerId: LlmProviderId) => Promise<void>;
  executedBy?: string | null;
  getExecutedBy?: () => Promise<string | null>;
  google: GoogleApiDeps;
  store: ProjectStoreDeps;
  /** ログ JSON を置く Drive フォルダ ID（通常は logs/llm/ 配下）。 */
  llmLogFolderId: string;
  /** LLMApiLog 行を追記する spreadsheet。 */
  spreadsheetId: string;
  /** 任意: モデル指定の上書き（主にテスト用。通常は chrome.storage の選択モデルを使う）。 */
  model?: string;
  /** 任意: LLM 呼び出しごとに概算コストを通知するコールバック（§ cumulativeCostUsd 集計用）。 */
  onCostAccumulate?: (costUsd: number) => void;
  /** 初期式生成など、呼び出し単位で通知先を指定しない場合の表示通知。 */
  onRequestState?: (state: LlmRequestState) => void;
}

export type LlmAttemptOptions = Pick<RetryOptions, 'beforeAttempt' | 'createSignal' | 'sleep'>;

export interface LlmProviderFactory {
  /** 使える応答を受け取った試行の開始日（UTC）。該当なしなら null。 */
  usedOn?: () => { first: string; last: string } | null;
  executedBy?: string | null;
  providerId?: LlmProviderId;
  /** 指定 purpose 用のロガー付きプロバイダを返す */
  forPurpose: (purpose: LlmPurpose, onRequestState?: (state: LlmRequestState) => void,
    attempts?: LlmAttemptOptions) => LLMProvider;
  /** このファクトリが解決したモデル ID（FormulaVersions.model への記録用） */
  model: string;
}

/**
 * chrome.storage から Gemini API キーを取得する（無ければ null）。
 */
export async function getGeminiApiKey(store: ProjectStoreDeps): Promise<string | null> {
  const value = await store.read<string>(STORAGE_KEY_GEMINI);
  if (value === undefined || value === '') {
    return null;
  }
  return value;
}

/**
 * chrome.storage から OpenRouter API キーを取得する（無ければ null）。
 */
export async function getOpenRouterApiKey(store: ProjectStoreDeps): Promise<string | null> {
  const value = await store.read<string>(STORAGE_KEY_OPENROUTER);
  return value === undefined || value === '' ? null : value;
}

/** chrome.storage から Anthropic API キーを取得する（無ければ null）。 */
export async function getAnthropicApiKey(store: ProjectStoreDeps): Promise<string | null> {
  const value = await store.read<string>(STORAGE_KEY_ANTHROPIC);
  return value === undefined || value === '' ? null : value;
}

export async function getOpenAIApiKey(store: ProjectStoreDeps): Promise<string | null> {
  const value = await store.read<string>(STORAGE_KEY_OPENAI);
  return value?.trim() ? value : null;
}

const readApiKey = {
  gemini: getGeminiApiKey, openrouter: getOpenRouterApiKey, anthropic: getAnthropicApiKey, openai: getOpenAIApiKey,
};

/** 保存済みモデルと登録済みキーから、選択モデルのプロバイダと API キーを解決する。 */
export async function resolveSelectedModelKey(store: ProjectStoreDeps): Promise<{
  model: string;
  providerId: LlmProviderId;
  providerName: (typeof PROVIDER_NAMES)[LlmProviderId];
  apiKey: string | null;
}> {
  const model = resolveEffectiveModel(await store.read<string>(STORAGE_KEY_LLM_MODEL), {
    anthropic: await getAnthropicApiKey(store),
    gemini: await getGeminiApiKey(store),
  });
  const providerId = resolveProviderId(model);
  const apiKey = await readApiKey[providerId](store);
  const providerName = PROVIDER_NAMES[providerId];
  return { model, providerId, providerName, apiKey };
}

/**
 * Drive ロガー付きの LLMProvider ファクトリを生成する。
 *
 * 選択モデル（`deps.model` の上書き → 保存済みモデル → 登録済みキーに応じたモデル）から
 * プロバイダを解決し、対応する API キーを取得して `createProvider` で生成する。
 * @throws {LlmApiKeyMissingError} 解決したプロバイダの API キーが chrome.storage に無いとき
 */
export async function buildLlmProviderFactory(deps: LlmFactoryDeps): Promise<LlmProviderFactory> {
  const executedBy = deps.executedBy ?? await deps.getExecutedBy?.().catch(() => null) ?? null;
  const selectedModel =
    deps.model ?? resolveEffectiveModel(await deps.store.read<string>(STORAGE_KEY_LLM_MODEL), {
      anthropic: await getAnthropicApiKey(deps.store),
      gemini: await getGeminiApiKey(deps.store),
    });
  const providerId = resolveProviderId(selectedModel);
  const apiKey = await readApiKey[providerId](deps.store);
  if (apiKey === null) throw new LlmApiKeyMissingError(PROVIDER_NAMES[providerId]);
  const ensureAllowed = async () => {
    await ensureLlmHostPermission(providerId, deps.hostPermissions);
    if (providerId === 'openai' && !deps.ensureAiConsent) throw new Error('OpenAI への送信の同意を確認できません');
    await deps.ensureAiConsent?.(providerId);
  };
  const baseProvider = createProvider({
    apiKey,
    model: selectedModel,
    fetch: deps.google.fetch,
    ...(providerId === 'anthropic' ? { effort: 'medium' as const } : {}),
  });
  // withLogging を内側にして「再試行 1 回ごとに LLMApiLog へ 1 行」残す
  // （503 等の失敗試行も監査ログに見える状態を保つ）。
  // 期限の層はログより内側に置き、ログ保存の待ちを期限に含めない。
  let dates: { first: string; last: string } | null = null;
  return {
    usedOn: () => dates,
    model: selectedModel,
    executedBy,
    providerId,
    forPurpose: (purpose, onRequestState, attempts) => {
      const provider = withRetry(
        withLogging(withSignalDeadline(baseProvider), purpose, {
          executedBy,
          promptVersion: getPromptVersion(purpose, providerId, selectedModel),
          onResponse: (response, startedAt, usable) => {
            if (usable) {
              const day = startedAt.slice(0, 10);
              dates = {
                first: dates && dates.first < day ? dates.first : day,
                last: dates && dates.last > day ? dates.last : day,
              };
            }
            const cost = responseCostUsd(selectedModel, response);
            if (cost !== null) deps.onCostAccumulate?.(cost);
          },
          uploadJson: async ({ filename, content }) => {
            const file = await uploadTextFile(
              {
                name: filename,
                content,
                parentId: deps.llmLogFolderId,
                mimeType: 'application/json',
              },
              deps.google
            );
            return { webViewLink: file.webViewLink };
          },
          appendLogEntry: async (entry) => {
            await ensureSheetHeaders(deps.spreadsheetId, 'LLMApiLog', LLM_LOG_HEADER, deps.google);
            await appendRow(deps.spreadsheetId, 'LLMApiLog', toLogRow(entry), deps.google);
          },
        }),
        { ...attempts, onRequestState: onRequestState ?? deps.onRequestState }
      );
      return {
        providerId: provider.providerId,
        model: provider.model,
        chat: async (messages, options) => {
          await ensureAllowed();
          return provider.chat(messages, options);
        },
        ...(provider.chatWithTools ? { chatWithTools: async (...args: Parameters<NonNullable<LLMProvider['chatWithTools']>>) => {
          await ensureAllowed();
          return provider.chatWithTools!(...args);
        } } : {}),
      };
    },
  };
}

function toLogRow(entry: LlmApiLogEntry): (string | number | boolean | null)[] {
  const map: Record<string, string | number | boolean | null> = {
    log_id: entry.logId,
    timestamp: entry.timestamp,
    provider: entry.provider,
    model: entry.model,
    purpose: entry.purpose,
    prompt_ref: entry.promptRef,
    response_ref: entry.responseRef,
    prompt_summary: entry.promptSummary,
    tokens_in: entry.tokensIn,
    tokens_out: entry.tokensOut,
    latency_ms: entry.latencyMs,
    cost_estimate_usd: entry.costEstimateUsd,
    error: entry.error,
    model_reported: entry.modelReported ?? null,
    prompt_version: entry.promptVersion ?? null,
    executed_by: entry.executedBy ?? null,
  };
  return LLM_LOG_HEADER.map((key) => map[key] ?? null);
}
