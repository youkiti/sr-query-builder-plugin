import {
  BUILTIN_MODELS,
  usesAgentDraft,
  DEFAULT_MODEL,
  LEGACY_DEFAULT_MODEL,
  resolveEffectiveModel,
  replaceSavedModelId,
  MAX_CUSTOM_MODELS,
  resolveProviderId,
} from './modelRegistry';

describe('resolveProviderId', () => {
  test('組み込みの Gemini モデルは gemini', () => {
    expect(resolveProviderId('gemini-3.5-flash')).toBe('gemini');
  });

  test('組み込みの OpenRouter モデルは openrouter', () => {
    expect(resolveProviderId('qwen/qwen3-235b-a22b-2507')).toBe('openrouter');
  });

  test('カスタム（/ を含む）モデルは openrouter', () => {
    expect(resolveProviderId('meta-llama/llama-3.3-70b')).toBe('openrouter');
  });

  test('未知（/ を含まない）モデルは gemini', () => {
    expect(resolveProviderId('some-unknown-model')).toBe('gemini');
  });
});

describe('modelRegistry の定数', () => {
  test('DEFAULT_MODEL は claude-opus-5-6', () => {
    expect(DEFAULT_MODEL).toBe('claude-opus-5-6');
  });

  test('BUILTIN_MODELS には Gemini モデルと OpenRouter モデルが含まれる', () => {
    expect(BUILTIN_MODELS.some((m) => m.id === 'gemini-2.0-flash')).toBe(false);
    expect(BUILTIN_MODELS.some((m) => m.id === 'gemini-3.5-flash')).toBe(false);
    expect(BUILTIN_MODELS.some((m) => m.id === 'gemini-3.6-flash')).toBe(true);
    expect(BUILTIN_MODELS.some((m) => m.id === 'gemini-3.5-flash-lite')).toBe(true);
    expect(BUILTIN_MODELS.some((m) => m.provider === 'openrouter')).toBe(true);
  });

  test('gemini-3.5-flash-lite は freeTier フラグが true', () => {
    const model = BUILTIN_MODELS.find((m) => m.id === 'gemini-3.5-flash-lite');
    expect(model?.freeTier).toBe(true);
  });

  test('MAX_CUSTOM_MODELS は 20', () => {
    expect(MAX_CUSTOM_MODELS).toBe(20);
  });
});

test.each([
  ['claude-opus-5-6', 'anthropic'], ['claude-sonnet-5-5', 'anthropic'],
  ['claude-haiku-5-5', 'anthropic'], ['claude-foo', 'anthropic'],
  ['claude-org/foo', 'openrouter'], ['a/b', 'openrouter'], ['gemini-x', 'gemini'],
])('モデル %s は %s に解決する', (model, provider) => {
  expect(resolveProviderId(model)).toBe(provider);
});

test('Anthropic の組み込みモデルの表示名', () => {
  expect(BUILTIN_MODELS.filter((m) => m.provider === 'anthropic').map((m) => m.label))
    .toEqual(['Claude Opus 5.6', 'Claude Sonnet 5.5', 'Claude Haiku 5.5']);
});

describe('resolveEffectiveModel', () => {
  test.each([undefined, null, ''])('保存モデル %s は登録済みキーから解決する', (saved) => {
    expect(resolveEffectiveModel(saved, { anthropic: 'a', gemini: 'g' })).toBe(DEFAULT_MODEL);
    expect(resolveEffectiveModel(saved, { anthropic: 'a' })).toBe(DEFAULT_MODEL);
    expect(resolveEffectiveModel(saved, { gemini: 'g' })).toBe(LEGACY_DEFAULT_MODEL);
    expect(resolveEffectiveModel(saved, {})).toBe(DEFAULT_MODEL);
    expect(resolveEffectiveModel(saved, { anthropic: '  ', gemini: ' g ' })).toBe(LEGACY_DEFAULT_MODEL);
    expect(resolveEffectiveModel(saved, { anthropic: null, gemini: '  ' })).toBe(DEFAULT_MODEL);
  });

  test.each(['gemini-3.6-flash', 'claude-sonnet-5-5', 'org/custom', '  '])(
    '保存モデル %s はキーに関係なくそのまま返す', (saved) => {
      for (const keys of [{}, { anthropic: 'a' }, { gemini: 'g' }, { anthropic: 'a', gemini: 'g' }]) {
        expect(resolveEffectiveModel(saved, keys)).toBe(saved);
      }
    }
  );
});

test.each([
  ['claude-opus-5-5', 'claude-opus-5-6'],
  ['gemini-2.0-flash', 'gemini-3.5-flash-lite'],
  ['gemini-3.5-flash', 'gemini-3.6-flash'],
  ['gemini-3.6-flash', 'gemini-3.6-flash'],
  ['unknown-model', 'unknown-model'],
  ['org/custom', 'org/custom'],
  ['toString', 'toString'],
])('保存済み ID %s を %s として扱う', (saved, expected) => {
  expect(replaceSavedModelId(saved)).toBe(expected);
  expect(resolveEffectiveModel(saved, { anthropic: 'a', gemini: 'g' })).toBe(expected);
});

test('道具は Anthropic 全体と許可リストのプロバイダ・モデルの完全一致だけで使う', () => {
  const id = 'qwen/qwen4-35b-a3b';
  expect(BUILTIN_MODELS).toContainEqual({ id, label: 'Qwen4 35B-A3B', provider: 'openrouter' });
  for (const model of ['claude-opus-5-6', 'claude-foo']) expect(usesAgentDraft('anthropic', model)).toBe(true);
  expect(usesAgentDraft('openrouter', id)).toBe(true);
  for (const model of ['openai/gpt-6.3-astra', 'openai/gpt-6.2-sol', id + ':tee', id.toUpperCase(),
    'qwen/qwen3-235b-a22b-2507', 'deepseek/deepseek-v4-flash', 'org/custom']) {
    expect(usesAgentDraft('openrouter', model)).toBe(false);
  }
  expect(usesAgentDraft('gemini', 'gemini-3.6-flash')).toBe(false);
  expect(usesAgentDraft('gemini', id)).toBe(false);
  expect(usesAgentDraft(undefined, id)).toBe(false);
});

test.each(['gpt-6.3-astra', 'gpt-6.2-sol'])('直接接続の %s だけ道具を使う', model => {
  expect(resolveProviderId(model)).toBe('openai');
  expect(usesAgentDraft('openai', model)).toBe(true);
  expect(usesAgentDraft('openrouter', model)).toBe(false);
  expect(resolveProviderId('openai/' + model)).toBe('openrouter');
  expect(resolveProviderId('gpt-org/' + model)).toBe('openrouter');
  expect(resolveProviderId('gpt-6.1-sol')).toBe('openai');
  expect(usesAgentDraft('openai', 'gpt-6.1-sol')).toBe(false);
});
