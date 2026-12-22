import * as i18n from '@/lib/i18n';
import * as languageStore from '@/lib/i18n/uiLanguageStore';
import { startApp } from '../bootstrap';

afterEach(() => { i18n.setUiLanguage('ja'); jest.restoreAllMocks(); });

test('アプリの設定で言語を変えて再描画したあとも選択欄にフォーカスを戻す', () => {
  document.body.innerHTML = '<aside id="app-sidebar"><nav></nav></aside><section id="app-content"></section>';
  jest.spyOn(languageStore, 'saveUiLanguage').mockResolvedValue(undefined);
  const app = startApp(document, {
    getHash: () => '#/settings',
    onHashChange: () => () => undefined,
    setHash: jest.fn(),
    runtime: null,
    viewOptions: { settings: {
      readKey: async () => undefined,
      writeKey: async () => undefined,
      removeKey: async () => undefined,
    } },
  });
  try {
    const select = document.querySelector<HTMLSelectElement>('#ui-language')!;
    select.focus();
    expect(document.activeElement).toBe(select);
    select.value = 'en';
    select.dispatchEvent(new Event('change'));
    const updatedSelect = document.querySelector<HTMLSelectElement>('#ui-language')!;
    expect(updatedSelect).not.toBe(select);
    expect(updatedSelect.value).toBe('en');
    expect(document.activeElement).toBe(updatedSelect);
  } finally {
    app.dispose();
    document.body.innerHTML = '';
  }
});

import { createSettingsView, type SettingsViewCallbacks } from './settingsView';
import type { ViewContext } from './types';
import type { AppState } from '../store';

describe('createSettingsView - Gemini プラン判定', () => {
  function buildCtx(): ViewContext {
    return {
      state: {} as AppState,
      navigate: jest.fn(),
    };
  }

  function buildDeps(
    store: Record<string, string>,
    detectGeminiTier?: jest.Mock
  ): SettingsViewCallbacks {
    return {
      readKey: jest.fn(async (key: string) => store[key]),
      writeKey: jest.fn(async (key: string, value: string) => {
        store[key] = value;
      }),
      removeKey: jest.fn(async (key: string) => {
        delete store[key];
      }),
      detectGeminiTier,
    };
  }

  async function flush(times = 3): Promise<void> {
    for (let i = 0; i < times; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  function render(deps: SettingsViewCallbacks): HTMLElement {
    const container = document.createElement('div');
    document.body.appendChild(container);
    createSettingsView(deps)(container, buildCtx());
    return container;
  }

  afterEach(() => {
    document.body.innerHTML = '';
  });

  const keyFields = [
    ['settings-gemini-key', 'apiKeys.gemini'],
    ['settings-openrouter-key', 'apiKeys.openrouter'],
    ['settings-anthropic-key', 'apiKeys.anthropic'],
    ['settings-openai-key', 'apiKeys.openai'],
    ['settings-ncbi-key', 'apiKeys.ncbi'],
  ];

  test('英語の見出しとボタンを表示し、言語変更後も未保存入力を保持する', async () => {
    const view = createSettingsView(buildDeps({}));
    const container = document.createElement('div');
    view(container, buildCtx());
    await flush();
    const input = container.querySelector<HTMLInputElement>('#settings-gemini-key')!;
    input.value = 'unsaved-key';
    input.dispatchEvent(new Event('input'));
    i18n.setUiLanguage('en');
    view(container, buildCtx());
    await flush();
    expect(container.querySelector('h2')!.textContent).toBe('Settings');
    expect(container.querySelector('.settings__section h3')!.textContent).toBe('Display language');
    expect(container.querySelector('#settings-save')!.textContent).toBe('Save');
    expect(container.querySelector('.settings__back-btn')!.textContent).toBe('← Back to Home');
    expect(container.querySelector<HTMLInputElement>('#settings-gemini-key')!.value).toBe('unsaved-key');
  });

  test.each([...keyFields, ['settings-custom-model-id', ''], ['settings-custom-model-label', '']])(
    '非同期の保存値読み込み後も再描画前の未保存入力を保持する: %s', async (id, key) => {
      const store = { [key!]: 'saved', 'gemini.detectedTier': 'paid' };
      const view = createSettingsView(buildDeps(store));
      const container = document.createElement('div');
      view(container, buildCtx());
      await flush();
      const input = container.querySelector<HTMLInputElement>(`#${id}`)!;
      input.value = 'unsaved';
      input.dispatchEvent(new Event('input'));
      view(container, buildCtx());
      await flush();
      expect(container.querySelector<HTMLInputElement>(`#${id}`)!.value).toBe('unsaved');
    }
  );

  test.each(keyFields)('保存成功後は未保存入力を消し、最新の保存値を表示する: %s', async (id, key) => {
    const store: Record<string, string> = { 'gemini.detectedTier': 'paid' };
    const view = createSettingsView(buildDeps(store, jest.fn(async () => 'paid')));
    const container = document.createElement('div');
    view(container, buildCtx());
    await flush();
    const input = container.querySelector<HTMLInputElement>(`#${id}`)!;
    input.value = 'edited';
    input.dispatchEvent(new Event('input'));
    container.querySelector<HTMLButtonElement>('#settings-save')!.click();
    await flush();
    expect(store[key!]).toBe('edited');
    store[key!] = 'updated-elsewhere';
    view(container, buildCtx());
    await flush();
    expect(container.querySelector<HTMLInputElement>(`#${id}`)!.value).toBe('updated-elsewhere');
  });

  test('保存値と同じ入力に戻した欄の記録を消す', async () => {
    const store = { 'apiKeys.ncbi': 'saved' };
    const view = createSettingsView(buildDeps(store));
    const container = document.createElement('div');
    view(container, buildCtx());
    await flush();
    const input = container.querySelector<HTMLInputElement>('#settings-ncbi-key')!;
    for (const value of ['edited', 'saved']) {
      input.value = value;
      input.dispatchEvent(new Event('input'));
    }
    store['apiKeys.ncbi'] = 'updated-elsewhere';
    view(container, buildCtx());
    await flush();
    expect(container.querySelector<HTMLInputElement>('#settings-ncbi-key')!.value).toBe('updated-elsewhere');
  });

  test('カスタムモデル追加成功後は再描画しても両入力欄が空のまま', async () => {
    const store: Record<string, string> = {};
    const view = createSettingsView(buildDeps(store));
    const container = document.createElement('div');
    view(container, buildCtx());
    await flush();
    for (const [id, value] of [['settings-custom-model-id', 'vendor/model'], ['settings-custom-model-label', 'My model']]) {
      const input = container.querySelector<HTMLInputElement>(`#${id}`)!;
      input.value = value!;
      input.dispatchEvent(new Event('input'));
    }
    container.querySelector<HTMLButtonElement>('.settings__custom-model-form > button')!.click();
    await flush();
    expect(JSON.parse(store['llm.customModels']!)).toEqual([{ id: 'vendor/model', label: 'My model' }]);
    view(container, buildCtx());
    await flush();
    expect(container.querySelector<HTMLInputElement>('#settings-custom-model-id')!.value).toBe('');
    expect(container.querySelector<HTMLInputElement>('#settings-custom-model-label')!.value).toBe('');
  });

  test('OpenAI のキーだけでは切り替えず、Astra を選ぶと保存する', async () => {
    const store: Record<string, string> = { 'llm.customModels': '[{"id":"gpt-6.1-sol"}]' };
    const hostPermissions = { contains: jest.fn(), request: jest.fn().mockResolvedValue(true) };
    const mount = async () => {
      const root = render({ ...buildDeps(store), hostPermissions });
      await flush();
      return root;
    };
    const root = await mount();
    const input = root.querySelector<HTMLInputElement>('#settings-openai-key')!;
    input.value = 'dummy';
    root.querySelector<HTMLButtonElement>('#settings-save')!.click();
    expect(hostPermissions.request).toHaveBeenCalledWith({ origins: ['https://api.openai.com/*'] });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(store['apiKeys.openai'] === input.value).toBe(true);
    expect(store['llm.selectedModel']).toBeUndefined();
    const next = await mount();
    expect(next.querySelector<HTMLInputElement>('#settings-openai-key')!.value === input.value).toBe(true);
    expect(next.querySelector('.settings__status')?.textContent).toContain('OpenAI: 保存済み');
    const select = next.querySelector<HTMLSelectElement>('#settings-llm-model')!;
    expect(select.value).toBe('claude-opus-5-6');
    expect(Array.from(select.querySelectorAll<HTMLOptionElement>('optgroup[label="OpenAI"] option'), o => o.value))
      .toEqual(['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-sol']);
    hostPermissions.request.mockClear();
    select.value = 'gpt-6.3-astra';
    select.dispatchEvent(new Event('change'));
    expect(store['llm.selectedModel']).toBe('gpt-6.3-astra');
    expect(hostPermissions.request).toHaveBeenCalledWith({ origins: ['https://api.openai.com/*'] });
  });

  test('置き換え済みのカスタムモデルを一覧から除き、再追加時は後継を案内する', async () => {
    const id = 'claude-opus-5-5';
    const store = { 'llm.customModels': JSON.stringify([{ id }, { id: 'vendor/keep' }]) };
    const deps = buildDeps(store);
    const container = render(deps);
    await flush();
    const select = container.querySelector<HTMLSelectElement>('#settings-llm-model')!;
    const ids = Array.from(select.options, option => option.value);
    expect(ids).not.toContain(id);
    expect(ids).toContain('vendor/keep');
    container.querySelector<HTMLInputElement>('#settings-custom-model-id')!.value = id;
    container.querySelector<HTMLButtonElement>('.settings__custom-model-form > button')!.click();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(container.querySelector('.settings__status')?.textContent)
      .toContain('claude-opus-5-5 は claude-opus-5-6 に置き換わっています');
    expect(deps.writeKey).not.toHaveBeenCalledWith('llm.customModels', expect.anything());
  });

  test('選択が空のとき、空 ID の一覧外モデルを追加しない', async () => {
    const container = render(buildDeps({}));
    await flush();
    const select = container.querySelector('#settings-llm-model') as HTMLSelectElement;
    select.selectedIndex = -1;
    (container.querySelector('#settings-custom-model-id') as HTMLInputElement).value = 'vendor/new-model';
    (container.querySelector('.settings__custom-model-form > button') as HTMLButtonElement).click();
    await flush();
    expect(Array.from(select.options).some((option) => option.value === '')).toBe(false);
    expect(Array.from(select.options).some((option) => option.textContent?.includes('一覧にないモデル'))).toBe(false);
    expect(Array.from(select.options).some((option) => option.value === 'vendor/new-model')).toBe(true);
  });

  test.each([false, true])('一覧にない保存モデルを保持する（削除操作=%s）', async (remove) => {
    const id = 'vendor/removed-model';
    const data: Record<string, string> = { 'llm.selectedModel': id, 'apiKeys.openrouter': 'fake',
      'llm.customModels': JSON.stringify(remove ? [{ id, label: '消すモデル' }] : []) };
    const deps = buildDeps(data);
    const container = render(deps);
    await flush();
    const select = container.querySelector('#settings-llm-model') as HTMLSelectElement;
    if (remove) {
      (container.querySelector('#settings-custom-models-list button') as HTMLButtonElement).click();
      await flush();
    }
    expect(select.value).toBe(id);
    expect(select.selectedOptions[0]!.textContent).toContain('一覧にないモデル');
    (container.querySelector('#settings-save') as HTMLButtonElement).click();
    await flush();
    expect(deps.writeKey).toHaveBeenCalledWith('llm.selectedModel', id);
  });

  test.each([
    ['a', '', 'claude-opus-5-6'],
    ['', 'g', 'gemini-3.5-flash-lite'],
    ['a', 'g', 'claude-opus-5-6'],
    ['', '', 'claude-opus-5-6'],
  ])('モデル未保存の初期表示: Anthropic=%s Gemini=%s → %s', async (anthropic, gemini, model) => {
    const store: Record<string, string> = { 'apiKeys.anthropic': anthropic, 'apiKeys.gemini': gemini };
    const deps = buildDeps(store, jest.fn(async () => 'paid' as const));
    const container = render(deps);
    await flush();
    expect((container.querySelector('#settings-llm-model') as HTMLSelectElement).value).toBe(model);
    expect(deps.writeKey).not.toHaveBeenCalledWith('llm.selectedModel', expect.anything());
  });

  test.each([
    ['claude-opus-5-5', '', '', 'claude-opus-5-6'],
    ['gemini-3.5-flash', '', '', 'gemini-3.6-flash'],
    ['qwen/qwen3-235b-a22b-2507', 'a', 'g', 'qwen/qwen3-235b-a22b-2507'],
    [undefined, '', '', undefined],
    ['', '  ', '  ', undefined],
    [undefined, '', 'g', 'gemini-3.5-flash-lite'],
    [undefined, 'a', '', 'claude-opus-5-6'],
    [undefined, 'a', 'g', 'claude-opus-5-6'],
  ])('保存モデル=%s 入力 Anthropic=%s Gemini=%s → %s', async (saved, anthropic, gemini, model) => {
    const store: Record<string, string> = { 'apiKeys.openrouter': 'or' };
    if (saved !== undefined) store['llm.selectedModel'] = saved;
    const deps = buildDeps(store, jest.fn(async () => 'paid' as const));
    const container = render(deps);
    await flush();
    const select = container.querySelector('#settings-llm-model') as HTMLSelectElement;
    const initialModel = select.value;
    (container.querySelector('#settings-anthropic-key') as HTMLInputElement).value = anthropic;
    (container.querySelector('#settings-gemini-key') as HTMLInputElement).value = gemini;
    (container.querySelector('#settings-save') as HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (model === undefined) {
      expect(deps.writeKey).not.toHaveBeenCalledWith('llm.selectedModel', expect.anything());
      expect(select.value).toBe(initialModel);
    } else {
      expect(deps.writeKey).toHaveBeenCalledWith('llm.selectedModel', model);
      expect(select.value).toBe(model);
      const provider = model.includes('/') ? 'openrouter' : model.startsWith('claude-') ? 'anthropic' : 'gemini';
      expect(container.querySelector(`#settings-${provider}-card`)?.classList.contains('settings__provider-card--active')).toBe(true);
    }
  });

  test('使用モデルのラベルの外にベンチマークへのリンクがある', async () => {
    const container = render(buildDeps({}));
    await flush();
    const link = container.querySelector('.settings__help-link') as HTMLAnchorElement;
    expect(link.textContent).toBe('?');
    expect(link.href).toBe('https://github.com/youkiti/sr-query-builder-plugin#benchmark');
    expect(link.target).toBe('_blank');
    expect(link.rel).toBe('noreferrer');
    expect(link.getAttribute('aria-label')).toBe('モデルごとの成績（ベンチマーク）を GitHub の README で開く');
    expect(link.title).toBe(link.getAttribute('aria-label'));
    expect(link.closest('label')).toBeNull();
    const label = container.querySelector('label[for="settings-llm-model"]') as HTMLLabelElement;
    expect(label.control).toBe(container.querySelector('#settings-llm-model'));
  });

  test('保存済み tier があれば描画時にバッジへ復元され、再判定はしない', async () => {
    const detect = jest.fn(async () => 'free' as const);
    const container = render(
      buildDeps({ 'apiKeys.gemini': 'saved-key', 'gemini.detectedTier': 'paid' }, detect)
    );
    await flush();
    const badge = container.querySelector('#settings-gemini-tier-badge');
    expect(badge?.textContent).toBe('有料プラン');
    expect(badge?.classList.contains('settings__tier-badge--paid')).toBe(true);
    expect(detect).not.toHaveBeenCalled();
  });

  test('キー保存済みで tier 未保存なら描画時に自動判定してバッジ表示・永続化する', async () => {
    const store: Record<string, string> = { 'apiKeys.gemini': 'legacy-key' };
    const detect = jest.fn(async () => 'paid' as const);
    const container = render(buildDeps(store, detect));
    await flush();
    expect(detect).toHaveBeenCalledWith('legacy-key');
    const badge = container.querySelector('#settings-gemini-tier-badge');
    expect(badge?.textContent).toBe('有料プラン');
    expect(store['gemini.detectedTier']).toBe('paid');
  });

  test('描画時の自動判定が unknown ならバッジは空のままで永続化もしない', async () => {
    const store: Record<string, string> = { 'apiKeys.gemini': 'legacy-key' };
    const detect = jest.fn(async () => 'unknown' as const);
    const container = render(buildDeps(store, detect));
    await flush();
    const badge = container.querySelector('#settings-gemini-tier-badge');
    expect(badge?.textContent).toBe('');
    expect(store['gemini.detectedTier']).toBeUndefined();
  });

  test('キー未保存なら描画時の自動判定は走らない', async () => {
    const detect = jest.fn(async () => 'paid' as const);
    render(buildDeps({}, detect));
    await flush();
    expect(detect).not.toHaveBeenCalled();
  });

  test('無料プラン検出時: 保存でバッジが無料プランになりモデルが gemini-3.5-flash-lite に切り替わる', async () => {
    const store: Record<string, string> = { 'llm.selectedModel': 'gemini-3.6-flash' };
    const detect = jest.fn(async () => 'free' as const);
    const container = render(buildDeps(store, detect));
    await flush();
    const input = container.querySelector('#settings-gemini-key') as HTMLInputElement;
    input.value = 'free-key';
    (container.querySelector('#settings-save') as HTMLButtonElement).click();
    await flush();
    expect(detect).toHaveBeenCalledWith('free-key');
    const badge = container.querySelector('#settings-gemini-tier-badge');
    expect(badge?.textContent).toBe('無料プラン');
    expect(container.querySelector('.gemini-data-notice')?.textContent).toContain('Google の説明では、Gemini API の無料枠では送った内容と応答が製品の改善に使われ、人が読むことがあるとされています。未公開のプロトコルなど機密の内容は送らないでください。');
    expect(container.querySelector('.gemini-data-notice a')?.getAttribute('href')).toBe('https://ai.google.dev/gemini-api/terms');
    expect(store['llm.selectedModel']).toBe('gemini-3.5-flash-lite');
    expect(store['gemini.detectedTier']).toBe('free');
    expect(
      (container.querySelector('#settings-llm-model') as HTMLSelectElement).value
    ).toBe('gemini-3.5-flash-lite');
    const status = container.querySelector('.settings__status');
    expect(status?.textContent).toContain('Gemini 3.5 Flash Lite');
  });

  test('有料プラン検出時: 保存でバッジが有料プランになりモデルは変わらない', async () => {
    const store: Record<string, string> = {};
    const detect = jest.fn(async () => 'paid' as const);
    const container = render(buildDeps(store, detect));
    await flush();
    const input = container.querySelector('#settings-gemini-key') as HTMLInputElement;
    input.value = 'paid-key';
    (container.querySelector('#settings-save') as HTMLButtonElement).click();
    await flush();
    const badge = container.querySelector('#settings-gemini-tier-badge');
    expect(badge?.textContent).toBe('有料プラン');
    expect(store['llm.selectedModel']).toBe('gemini-3.5-flash-lite');
    expect(store['gemini.detectedTier']).toBe('paid');
    expect(container.querySelector('.settings__status')?.textContent).toBe('保存しました。');
  });

  test('保存時に判定が unknown ならモデルを変えず判定不能をステータスに明示する', async () => {
    const store: Record<string, string> = {};
    const detect = jest.fn(async () => 'unknown' as const);
    const container = render(buildDeps(store, detect));
    await flush();
    const input = container.querySelector('#settings-gemini-key') as HTMLInputElement;
    input.value = 'some-key';
    (container.querySelector('#settings-save') as HTMLButtonElement).click();
    await flush();
    expect(store['llm.selectedModel']).toBe('gemini-3.5-flash-lite');
    expect(container.querySelector('.settings__status')?.textContent).toContain(
      'Gemini プランを自動判定できませんでした'
    );
  });

  test('保存時に判定が unavailable（混雑）ならモデルを変えず混雑中メッセージを出す', async () => {
    const store: Record<string, string> = {};
    const detect = jest.fn(async () => 'unavailable' as const);
    const container = render(buildDeps(store, detect));
    await flush();
    const input = container.querySelector('#settings-gemini-key') as HTMLInputElement;
    input.value = 'free-key';
    (container.querySelector('#settings-save') as HTMLButtonElement).click();
    await flush();
    expect(store['llm.selectedModel']).toBe('gemini-3.5-flash-lite');
    expect(store['gemini.detectedTier']).toBeUndefined();
    expect(container.querySelector('.settings__status')?.textContent).toContain('混雑中');
    expect(container.querySelector('#settings-gemini-tier-badge')?.textContent).toBe('');
  });

  test('キーを空にして保存すると tier がクリアされバッジが消える', async () => {
    const store: Record<string, string> = {
      'apiKeys.gemini': 'old-key',
      'gemini.detectedTier': 'paid',
    };
    const detect = jest.fn(async () => 'paid' as const);
    const container = render(buildDeps(store, detect));
    await flush();
    const input = container.querySelector('#settings-gemini-key') as HTMLInputElement;
    input.value = '';
    (container.querySelector('#settings-save') as HTMLButtonElement).click();
    await flush();
    expect(store['gemini.detectedTier']).toBeUndefined();
    const badge = container.querySelector('#settings-gemini-tier-badge');
    expect(badge?.textContent).toBe('');
  });

  test('OpenRouter モデル選択時は保存時のプラン確認が呼ばれない', async () => {
    const store: Record<string, string> = {
      'llm.selectedModel': 'qwen/qwen3-235b-a22b-2507',
    };
    const detect = jest.fn(async () => 'paid' as const);
    const container = render(buildDeps(store, detect));
    await flush();
    const input = container.querySelector('#settings-gemini-key') as HTMLInputElement;
    input.value = 'some-key';
    (container.querySelector('#settings-save') as HTMLButtonElement).click();
    await flush();
    expect(detect).not.toHaveBeenCalled();
  });

  test('モデルセレクトに gemini-2.0-flash が含まれていない', async () => {
    const container = render(buildDeps({}));
    await flush();
    const select = container.querySelector('#settings-llm-model') as HTMLSelectElement;
    const values = Array.from(select.querySelectorAll('option')).map((o) => o.value);
    expect(values).not.toContain('gemini-2.0-flash');
  });

  test('モデルセレクトに gemini-3.5-flash-lite が含まれている', async () => {
    const container = render(buildDeps({}));
    await flush();
    const select = container.querySelector('#settings-llm-model') as HTMLSelectElement;
    const values = Array.from(select.querySelectorAll('option')).map((o) => o.value);
    expect(values).toContain('gemini-3.5-flash-lite');
  });

  test('モデル未保存なら既定で claude-opus-5-6 が選択される', async () => {
    const container = render(buildDeps({}));
    await flush();
    const select = container.querySelector('#settings-llm-model') as HTMLSelectElement;
    expect(select.value).toBe('claude-opus-5-6');
  });

  test('保存済み gemini-3.5-flash は後継を選択し、保存操作で書き戻す', async () => {
    const store: Record<string, string> = { 'llm.selectedModel': 'gemini-3.5-flash' };
    const container = render(buildDeps(store));
    await flush();
    const select = container.querySelector('#settings-llm-model') as HTMLSelectElement;
    expect(select.value).toBe('gemini-3.6-flash');
    expect(Array.from(select.options).some(option => option.value === 'gemini-3.5-flash')).toBe(false);
    expect(select.selectedOptions[0]!.textContent).not.toContain('一覧にないモデル');
    expect(store['llm.selectedModel']).toBe('gemini-3.5-flash');
    (container.querySelector('#settings-save') as HTMLButtonElement).click();
    await flush();
    expect(store['llm.selectedModel']).toBe('gemini-3.6-flash');
  });
});

describe('設定画面の Anthropic 設定', () => {
  test.each(['', 'saved-key'])('キーの保存・復元と pending の解除: %s', async (key) => {
    const store: Record<string, string> = { 'llm.selectedModel': 'claude-opus-5-6',
      'apiKeys.anthropic': key, pendingOpenAppTab: '1' };
    const deps: SettingsViewCallbacks = {
      readKey: async (k) => store[k], writeKey: async (k, v) => { store[k] = v; },
      removeKey: async (k) => { delete store[k]; }, detectGeminiTier: jest.fn(),
    };
    const ctx: ViewContext = { state: {} as AppState, navigate: jest.fn() };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const flush = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0)); };
    try {
      createSettingsView(deps)(container, ctx);
      await flush();
      const input = container.querySelector<HTMLInputElement>('#settings-anthropic-key')!;
      expect(input.value).toBe(key);
      expect(input.type).toBe('password');
      expect(input.autocomplete).toBe('off');
      expect(container.querySelector('.settings__status')?.textContent).toContain(`Anthropic: ${key ? '保存済み' : '未設定'}`);
      expect(container.querySelector('#settings-anthropic-card')?.classList.contains('settings__provider-card--active')).toBe(true);
      expect(container.querySelectorAll('optgroup[label="Anthropic"] option')).toHaveLength(3);
      container.querySelector<HTMLButtonElement>('#settings-save')!.click();
      await flush();
      expect(ctx.navigate).toHaveBeenCalledTimes(key ? 1 : 0);
      input.value = 'updated-key';
      container.querySelector<HTMLButtonElement>('#settings-save')!.click();
      await flush();
      expect(store['apiKeys.anthropic']).toBe('updated-key');
      for (const [id, group] of [['claude-custom', 'Anthropic'], ['gpt-custom', 'OpenAI']] as const) {
        container.querySelector<HTMLInputElement>('#settings-custom-model-id')!.value = id;
        container.querySelector<HTMLButtonElement>('.settings__custom-model-form button')!.click();
        await flush();
        expect(container.querySelector(`optgroup[label="${group}"] option[value="${id}"]`)).not.toBeNull();
      }
      createSettingsView(deps)(container, ctx);
      await flush();
      expect(container.querySelector<HTMLInputElement>('#settings-anthropic-key')!.value).toBe('updated-key');
    } finally { container.remove(); }
  });
});

test.each([['claude-foo', 'Anthropic', 'anthropic'], ['a/b', 'OpenRouter', 'openrouter'],
  ['claude-org/foo', 'OpenRouter', 'openrouter'], ['gemini-x', 'Google AI Studio', 'gemini']])(
  '設定画面のカスタムモデル %s のグループとカードが一致する', async (id, group, provider) => {
    const store: Record<string, string> = { 'llm.customModels': JSON.stringify([{ id, label: 'custom' }]),
      'llm.selectedModel': id };
    const container = document.createElement('div');
    document.body.appendChild(container);
    try {
      createSettingsView({ readKey: async (k) => store[k], writeKey: jest.fn(),
        removeKey: jest.fn(), detectGeminiTier: jest.fn() })(container, { state: {} as AppState, navigate: jest.fn() });
      await new Promise((r) => setTimeout(r, 0));
      expect(container.querySelector<HTMLSelectElement>('#settings-llm-model')!.value).toBe(id);
      expect(container.querySelector(`optgroup[label="${group}"] option[value="${id}"]`)).not.toBeNull();
      expect(container.querySelector(`#settings-${provider}-card`)?.classList.contains('settings__provider-card--active')).toBe(true);
    } finally { container.remove(); }
  }
);

test.each([false, true])('アプリ内の保存クリックで送信許可を求め、拒否しても保存する: %s', async (allowed) => {
  const data: Record<string, string> = { 'llm.selectedModel': 'vendor/model', 'llm.customModels': '[{"id":"vendor/model"}]' };
  const hostPermissions = { contains: jest.fn().mockResolvedValue(allowed), request: jest.fn().mockResolvedValue(allowed) };
  const container = document.createElement('div');
  createSettingsView({
    readKey: async (key) => data[key], writeKey: async (key, value) => { data[key] = value; },
    removeKey: async () => undefined, hostPermissions,
  })(container, { state: {} as AppState, navigate: jest.fn() });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const input = container.querySelector<HTMLInputElement>('#settings-openrouter-key')!;
  expect(container.querySelectorAll('.settings__actions > button.settings__btn:not(#settings-save)')).toHaveLength(3);
  expect(container.querySelectorAll('.settings__actions > p.llm-permission__status[role="status"]')).toHaveLength(3);
  input.value = 'fake';
  expect(hostPermissions.request).not.toHaveBeenCalled();
  container.querySelector<HTMLButtonElement>('#settings-save')!.click();
  expect(hostPermissions.request).toHaveBeenCalledWith({ origins: ['https://openrouter.ai/*'] });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(data['apiKeys.openrouter']).toBe('fake');
  expect(data['llm.selectedModel']).toBe('vendor/model');
  expect(container.textContent?.includes('許可がないため、このプロバイダには送信できません')).toBe(!allowed);
});

test.each([
  ['claude-opus-5-6', 'https://api.anthropic.com/*', true],
  ['claude-opus-5-6', 'https://api.anthropic.com/*', false],
  ['qwen/qwen3-235b-a22b-2507', 'https://openrouter.ai/*', true],
  ['qwen/qwen3-235b-a22b-2507', 'https://openrouter.ai/*', false],
] as const)('アプリ内のモデル変更で許可を先に要求し、即時保存する: %s / %s / %s', async (model, origin, allowed) => {
  const data: Record<string, string> = { 'llm.selectedModel': 'gemini-3.5-flash-lite' };
  const hostPermissions = { contains: jest.fn(), request: jest.fn().mockResolvedValue(allowed) };
  const writeKey = jest.fn(async (key: string, value: string) => { data[key] = value; });
  const container = document.createElement('div');
  createSettingsView({
    readKey: async (key) => data[key], writeKey, removeKey: async () => undefined, hostPermissions,
  })(container, { state: {} as AppState, navigate: jest.fn() });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(hostPermissions.request).not.toHaveBeenCalled();
  const select = container.querySelector<HTMLSelectElement>('#settings-llm-model')!;
  select.value = model;
  select.dispatchEvent(new Event('change'));
  expect(hostPermissions.request).toHaveBeenCalledWith({ origins: [origin] });
  expect(hostPermissions.request.mock.invocationCallOrder[0]).toBeLessThan(writeKey.mock.invocationCallOrder[0]!);
  expect(data['llm.selectedModel']).toBe(model);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(container.textContent?.includes('許可がないため、このプロバイダには送信できません')).toBe(!allowed);
});


test('表示言語の選択で現在言語を変更し保存する', async () => {
  const set = jest.spyOn(i18n, 'setUiLanguage');
  const save = jest.spyOn(languageStore, 'saveUiLanguage').mockResolvedValue(undefined);
  const container = document.createElement('div');
  createSettingsView({ readKey: async () => undefined, writeKey: async () => undefined,
    removeKey: async () => undefined })(container, { state: {} as AppState, navigate: jest.fn() });
  const select = container.querySelector('#ui-language') as HTMLSelectElement;
  expect(select.value).toBe('ja');
  expect(container.querySelector('label[for="ui-language"]')).not.toBeNull();
  select.value = 'en';
  select.dispatchEvent(new Event('change'));
  expect(set).toHaveBeenCalledWith('en');
  expect(i18n.getUiLanguage()).toBe('en');
  expect(save).toHaveBeenCalledWith('en');
});
