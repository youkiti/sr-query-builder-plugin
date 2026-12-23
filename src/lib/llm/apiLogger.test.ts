import type { LlmApiLogEntry } from '@/domain/llmApiLog';
import { LlmProviderError, LlmResponseError, type ChatResponse, type LLMProvider } from './LLMProvider';
import { buildPromptSummary, withLogging } from './apiLogger';
import { withRetry } from './retry';
import { withSignalDeadline } from './signalDeadline';

function makeProvider(impl: LLMProvider['chat']): LLMProvider {
  return {
    providerId: 'gemini',
    model: 'gemini-2.5-pro',
    chat: impl,
  };
}

interface RecordedDeps {
  uploads: Array<{ filename: string; content: string }>;
  entries: LlmApiLogEntry[];
}

function makeDeps(now = '2026-04-18T00:00:00.000Z'): {
  deps: Parameters<typeof withLogging>[2];
  recorded: RecordedDeps;
} {
  const recorded: RecordedDeps = { uploads: [], entries: [] };
  let id = 0;
  return {
    recorded,
    deps: {
      uploadJson: async ({ filename, content }) => {
        recorded.uploads.push({ filename, content });
        return { webViewLink: `https://drive/${filename}` };
      },
      appendLogEntry: async (entry) => {
        recorded.entries.push(entry);
      },
      newUuid: () => {
        id += 1;
        return `log-${id}`;
      },
      now: () => now,
    },
  };
}

describe('buildPromptSummary', () => {
  test('ロール付きで連結し、空白を畳む', () => {
    expect(
      buildPromptSummary([
        { role: 'system', content: 'You are\nhelpful.' },
        { role: 'user', content: 'Hi' },
      ])
    ).toBe('[system] You are helpful. [user] Hi');
  });

  test('500 文字超は 499 + … で打ち切られる', () => {
    const long = 'a'.repeat(600);
    const summary = buildPromptSummary([{ role: 'user', content: long }]);
    expect(summary).toHaveLength(500);
    expect(summary.endsWith('…')).toBe(true);
  });
});

describe('withLogging', () => {
  test('ログ保存が期限を超えても、期限内の成功応答を返す', async () => {
    const response: ChatResponse = { text: 'ok', tokensIn: 1, tokensOut: 1, raw: {} };
    const chat = jest.fn().mockResolvedValue(response);
    const { deps, recorded } = makeDeps();
    const uploadJson = jest.fn(async (params: Parameters<typeof deps.uploadJson>[0]) => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return deps.uploadJson(params);
    });
    const createSignal = jest.fn(() => AbortSignal.timeout(10));
    const provider = withRetry(withLogging(withSignalDeadline(makeProvider(chat)), 'optimize_query',
      { ...deps, uploadJson }), { createSignal });

    await expect(provider.chat([])).resolves.toBe(response);
    expect(createSignal.mock.results[0]!.value.aborted).toBe(true);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(uploadJson).toHaveBeenCalledTimes(2);
    expect(recorded.entries).toHaveLength(1);
    expect(recorded.entries[0]!.error).toBeNull();
  });

  test('signal を無視するプロバイダも期限で打ち切り、失敗の監査ログを 1 行残す', async () => {
    const chat = jest.fn(() => new Promise<ChatResponse>(() => undefined));
    const { deps, recorded } = makeDeps();
    const provider = withRetry(withLogging(withSignalDeadline(makeProvider(chat)), 'optimize_query', deps),
      { createSignal: () => AbortSignal.timeout(10) });

    await expect(provider.chat([])).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(chat).toHaveBeenCalledTimes(1);
    expect(recorded.uploads).toHaveLength(2);
    expect(recorded.entries).toHaveLength(1);
    expect(recorded.entries[0]!.error).toEqual(expect.any(String));
    expect(recorded.entries[0]!.tokensIn).toBeNull();
  });

  test('成功時に prompt / response を Drive に保存し、ログ行を追記する', async () => {
    const response: ChatResponse = {
      text: 'ok',
      tokensIn: 5,
      tokensOut: 7,
      raw: { candidates: ['x'] },
    };
    const provider = makeProvider(async () => response);
    const { deps, recorded } = makeDeps();
    const logged = withLogging(provider, 'draft_block', deps);

    const result = await logged.chat([{ role: 'user', content: 'q' }]);
    expect(result).toBe(response);

    expect(recorded.uploads).toHaveLength(2);
    expect(recorded.uploads[0]?.filename).toBe('log-1.prompt.json');
    expect(recorded.uploads[1]?.filename).toBe('log-1.response.json');
    const responseUpload = JSON.parse(recorded.uploads[1]!.content);
    expect(responseUpload).toEqual({ model_reported: null, provider_reported: null, raw: { candidates: ['x'] } });

    expect(recorded.entries).toHaveLength(1);
    const entry = recorded.entries[0]!;
    expect(entry.logId).toBe('log-1');
    expect(entry.provider).toBe('gemini');
    expect(entry.model).toBe('gemini-2.5-pro');
    expect(entry.purpose).toBe('draft_block');
    expect(entry.tokensIn).toBe(5);
    expect(entry.tokensOut).toBe(7);
    // gemini-2.5-pro: 入力 $1.25 / 出力 $10.00 per 1M → 5*1.25/1e6 + 7*10/1e6
    expect(entry.costEstimateUsd).toBeCloseTo(5 * 1.25e-6 + 7 * 10e-6, 12);
    expect(entry.error).toBeNull();
    expect(entry.promptVersion).toBeNull();
    expect(entry.promptRef).toBe('https://drive/log-1.prompt.json');
    expect(entry.responseRef).toBe('https://drive/log-1.response.json');
    expect(entry.promptSummary).toContain('[user] q');
    expect(entry.latencyMs).toBeGreaterThanOrEqual(0);
  });

  test('LlmProviderError 発生時もログを残し、例外を再 throw する', async () => {
    const provider = makeProvider(async () => {
      throw new LlmProviderError('boom', 'gemini', 503, 'overloaded');
    });
    const { deps, recorded } = makeDeps();
    const logged = withLogging(provider, 'draft_block', deps);

    await expect(logged.chat([{ role: 'user', content: 'q' }])).rejects.toBeInstanceOf(
      LlmProviderError
    );
    expect(recorded.entries).toHaveLength(1);
    expect(recorded.entries[0]?.error).toContain('status=503');
    expect(recorded.entries[0]?.tokensIn).toBeNull();
    const responseUpload = JSON.parse(recorded.uploads[1]!.content);
    expect(responseUpload).toEqual({ model_reported: null, provider_reported: null, raw: { error: expect.stringContaining('status=503') } });
  });

  test('LlmProviderError の status=null は n/a として記録される', async () => {
    const provider = makeProvider(async () => {
      throw new LlmProviderError('network', 'gemini', null, '');
    });
    const { deps, recorded } = makeDeps();
    const logged = withLogging(provider, 'other', deps);
    await expect(logged.chat([{ role: 'user', content: 'q' }])).rejects.toBeInstanceOf(
      LlmProviderError
    );
    expect(recorded.entries[0]?.error).toContain('status=n/a');
  });

  test('Error 以外の例外も文字列化される', async () => {
    const provider = makeProvider(async () => {
      throw 'string error';
    });
    const { deps, recorded } = makeDeps();
    const logged = withLogging(provider, 'other', deps);
    await expect(logged.chat([{ role: 'user', content: 'q' }])).rejects.toBe('string error');
    expect(recorded.entries[0]?.error).toBe('string error');
  });

  test('一般 Error も文字列化される', async () => {
    const provider = makeProvider(async () => {
      throw new Error('unhandled');
    });
    const { deps, recorded } = makeDeps();
    const logged = withLogging(provider, 'other', deps);
    await expect(logged.chat([{ role: 'user', content: 'q' }])).rejects.toThrow('unhandled');
    expect(recorded.entries[0]?.error).toBe('unhandled');
  });

  test('未知モデルは cost_estimate_usd が null（§10）', async () => {
    const provider: LLMProvider = {
      providerId: 'gemini',
      model: 'unknown-model-x',
      chat: async () => ({ text: 'ok', tokensIn: 100, tokensOut: 50, raw: {} }),
    };
    const { deps, recorded } = makeDeps();
    const logged = withLogging(provider, 'other', deps);
    await logged.chat([{ role: 'user', content: 'q' }]);
    expect(recorded.entries[0]?.costEstimateUsd).toBeNull();
  });

  test('トークン数が両方 null なら cost_estimate_usd も null（§10）', async () => {
    const provider = makeProvider(async () => ({
      text: 'ok',
      tokensIn: null,
      tokensOut: null,
      raw: {},
    }));
    const { deps, recorded } = makeDeps();
    const logged = withLogging(provider, 'other', deps);
    await logged.chat([{ role: 'user', content: 'q' }]);
    expect(recorded.entries[0]?.costEstimateUsd).toBeNull();
  });

  test('既定 newUuid / now を使うラッパも作れる（差し替えなし）', async () => {
    const provider = makeProvider(async () => ({
      text: 'ok',
      tokensIn: null,
      tokensOut: null,
      raw: {},
    }));
    const logged = withLogging(provider, 'other', {
      uploadJson: async () => ({ webViewLink: '' }),
      appendLogEntry: async () => undefined,
    });
    await expect(logged.chat([{ role: 'user', content: 'q' }])).resolves.toMatchObject({
      text: 'ok',
    });
  });
});

test.each(['drive', 'sheets'] as const)('%s の保存失敗が成功値・元の例外・費用通知を変えない', async (failure) => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    for (const success of [true, false]) {
      const response: ChatResponse = { text: 'ok', tokensIn: 5, tokensOut: 7, raw: {} };
      const original = new Error('元の失敗');
      const provider = makeProvider(async () => { if (!success) throw original; return response; });
      const { deps, recorded } = makeDeps();
      const onResponse = jest.fn();
      const logging = withLogging(provider, 'draft_block', {
        ...deps, onResponse,
        uploadJson: failure === 'drive' ? async () => { throw new Error('秘密のトークン'); } : deps.uploadJson,
        appendLogEntry: failure === 'sheets' ? async () => { throw new Error('秘密のトークン'); } : deps.appendLogEntry,
      });
      if (success) await expect(logging.chat([])).resolves.toBe(response);
      else await expect(logging.chat([])).rejects.toBe(original);
      expect(onResponse).toHaveBeenCalledTimes(success ? 1 : 0);
      expect(recorded.uploads).toHaveLength(failure === 'sheets' ? 2 : 0);
    }
    expect(warn).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('秘密のトークン');
  } finally { warn.mockRestore(); }
});

test('送信設定・版・実行者と応答モデル版を JSON と行へ記録する', async () => {
  const { deps, recorded } = makeDeps();
  const provider = makeProvider(async (_messages, options) => {
    options?.onRequestSent?.({ generationSettingsSent: { temperature: 0.2 }, responseSchemaSent: { type: 'OBJECT' } });
    return { text: 'ok', tokensIn: 1, tokensOut: 2, raw: { modelVersion: 'actual' }, modelReported: 'actual' };
  });
  await withLogging(provider, 'extract_protocol', { ...deps, executedBy: 'me@example.com', promptVersion: 'injected-version' }).chat([], { temperature: 0.2 });
  const prompt = JSON.parse(recorded.uploads[0]!.content);
  expect(Object.keys(prompt).slice(0, 7)).toEqual(['log_id', 'timestamp', 'provider', 'model_requested', 'purpose', 'prompt_version', 'executed_by']);
  expect(prompt).toMatchObject({ log_id: 'log-1', purpose: 'extract_protocol', prompt_version: 'injected-version',
    executed_by: 'me@example.com', options_requested_by_caller: { temperature: 0.2 },
    generation_settings_sent: { temperature: 0.2 }, response_schema_sent: { type: 'OBJECT' } });
  expect(prompt).not.toHaveProperty('options');
  expect(JSON.parse(recorded.uploads[1]!.content)).toMatchObject({ model_reported: 'actual', raw: { modelVersion: 'actual' } });
  expect(recorded.entries[0]).toMatchObject({ modelReported: 'actual', promptVersion: 'injected-version', executedBy: 'me@example.com' });
});

test('成功通知にログと同じ試行開始時刻を渡す', async () => {
  const { deps, recorded } = makeDeps('2026-12-12T23:59:59.999Z');
  const onResponse = jest.fn();
  const response = { text: 'ok', tokensIn: 1, tokensOut: 1, raw: {} };
  await withLogging(makeProvider(async () => response), 'draft_block', { ...deps, onResponse }).chat([]);
  expect(onResponse).toHaveBeenCalledWith(response, recorded.entries[0]!.timestamp, true);
});

test.each([0.5, 0, null])('ログの費用は報告額 %s が無いときだけ概算する', async (costUsd) => {
  const { deps, recorded } = makeDeps();
  const provider = makeProvider(async () => ({ text: '', raw: {}, tokensIn: 1_000_000, tokensOut: 0, costUsd }));
  await withLogging(provider, 'draft_block', deps).chat([]);
  expect(recorded.entries[0]?.costEstimateUsd).toBe(costUsd ?? 1.25);
});

test.each([
  ['schema_enforcement_failed', 'schema_enforcement_failed'],
  ['truncated', 'max_tokens'], ['refusal', 'refusal'], ['unexpected_stop', 'pause_turn'],
] as const)('%s の課金・終了理由・生の応答を試行ごとに残す', async (kind, finishReason) => {
  const { deps, recorded } = makeDeps();
  const response = { text: '途中', tokensIn: 1000000, tokensOut: 1000000,
    raw: { stop_reason: finishReason }, modelReported: 'reported', finishReason };
  const error = new LlmResponseError(kind, 'anthropic', response);
  const chat = jest.fn().mockRejectedValueOnce(error).mockRejectedValueOnce(error)
    .mockResolvedValue({ ...response, finishReason: 'end_turn', raw: {}, text: '完了' });
  const onResponse = jest.fn();
  const beforeAttempt = jest.fn();
  const wrapped = withRetry(withLogging({ providerId: 'anthropic', model: 'claude-opus-5-6', chat },
    'draft_block', { ...deps, onResponse }), { beforeAttempt, sleep: async () => undefined });
  const retry = kind === 'schema_enforcement_failed';
  if (retry) await expect(wrapped.chat([])).resolves.toMatchObject({ text: '完了' });
  else await expect(wrapped.chat([])).rejects.toBe(error);
  const attempts = retry ? 3 : 1;
  expect(chat).toHaveBeenCalledTimes(attempts);
  expect(beforeAttempt).toHaveBeenCalledTimes(attempts);
  expect(recorded.entries).toHaveLength(attempts);
  expect(onResponse).toHaveBeenCalledTimes(attempts);
  expect(onResponse.mock.calls.map(args => args[2])).toEqual(retry ? [false, false, true] : [false]);
  expect(recorded.entries.reduce((sum, entry) => sum + (entry.costEstimateUsd ?? 0), 0)).toBe(24 * attempts);
  for (let index = 0; index < (retry ? 2 : 1); index++) {
    const message = `LlmResponseError: ${kind} (stop_reason=${finishReason})`;
    expect(recorded.entries[index]).toMatchObject({ tokensIn: 1000000, tokensOut: 1000000,
      modelReported: 'reported', costEstimateUsd: 24, error: message });
    expect(JSON.parse(recorded.uploads[index * 2 + 1]!.content)).toMatchObject({
      raw: response.raw, error: message, model_reported: 'reported',
    });
  }
});
