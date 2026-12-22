import * as i18n from '@/lib/i18n';
import * as languageStore from '@/lib/i18n/uiLanguageStore';
import { readFileSync } from 'fs';

beforeEach(() => { jest.spyOn(languageStore, 'loadUiLanguage').mockResolvedValue('ja'); });
afterEach(() => { i18n.setUiLanguage('ja'); jest.restoreAllMocks(); });

import {
  STORAGE_KEY_GEMINI,
  STORAGE_KEY_OPENROUTER,
  STORAGE_KEY_LLM_MODEL,
  STORAGE_KEY_CUSTOM_MODELS,
  STORAGE_KEY_NCBI,
  STORAGE_KEY_PENDING_APP_TAB,
  createChromeOptionsDeps,
  startOptions,
  type OptionsDeps,
} from './bootstrap';

describe('startOptions', () => {
  function buildDocument(): Document {
    const doc = document.implementation.createHTMLDocument('test');
    doc.body.innerHTML = `
      <p id="options-status"></p>
      <div id="openai-card"></div>
      <input id="openai-api-key" />
      <div id="anthropic-card"></div>
      <input id="anthropic-api-key" />
      <div id="gemini-card"></div>
      <input id="gemini-api-key" />
      <div id="openrouter-card"></div>
      <input id="openrouter-api-key" />
      <input id="custom-model-id" />
      <input id="custom-model-label" />
      <button id="add-custom-model"></button>
      <div id="custom-models-list"></div>
      <select id="llm-model-select"></select>
      <input id="ncbi-api-key" />
      <button id="save-keys"></button>
    `;
    return doc;
  }

  function readStoredValues(calls: Record<string, string>): OptionsDeps {
    return {
      readKey: jest.fn(async (key) => calls[key]),
      writeKey: jest.fn(async () => undefined),
      removeKey: jest.fn(async () => undefined),
      openAppTab: jest.fn(),
    };
  }

  test('言語変更で静的文言・状態・モデル一覧を更新し、編集中の値を保持する', async () => {
    const doc = new DOMParser().parseFromString(readFileSync(`${__dirname}/options.html`, 'utf8'), 'text/html');
    doc.getElementById('options-build-date')!.remove();
    const initialText = doc.documentElement.textContent!.replace(/\s+/g, ' ').trim();
    i18n.localizeDom(doc);
    expect(doc.documentElement.textContent!.replace(/\s+/g, ' ').trim()).toBe(initialText);
    for (const element of Array.from(doc.querySelectorAll('[data-i18n]'))) {
      expect(element.children).toHaveLength(0);
    }
    await startOptions(doc, readStoredValues({
      'llm.customModels': JSON.stringify([{ id: 'vendor/model', label: 'Custom model' }]),
      'gemini.detectedTier': 'paid',
    }));
    const keyInput = doc.querySelector<HTMLInputElement>('#gemini-api-key')!;
    keyInput.value = 'unsaved-key';
    const modelInput = doc.querySelector<HTMLInputElement>('#custom-model-label')!;
    modelInput.value = 'unsaved-label';
    const select = doc.querySelector<HTMLSelectElement>('#llm-model-select')!;
    const selected = select.value;
    i18n.setUiLanguage('en');
    expect(doc.title).toBe('SR Query Builder Plugin - Settings');
    expect(doc.querySelector('h1')!.textContent).toBe('Settings');
    expect(doc.querySelector('#options-status')!.textContent).toContain('Gemini: Not set');
    expect(doc.querySelector('#custom-models-list button')!.textContent).toBe('Remove');
    expect(doc.querySelector('#gemini-tier-badge')!.textContent).toBe('Paid plan');
    expect(doc.querySelector('#gemini-card p')!.textContent).not.toMatch(/[ぁ-龠]/);
    expect(keyInput.value).toBe('unsaved-key');
    expect(modelInput.value).toBe('unsaved-label');
    expect(select.value).toBe(selected);
    doc.querySelector<HTMLButtonElement>('#save-keys')!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(doc.querySelector('#options-status')!.textContent).toBe('Saved.');
    i18n.setUiLanguage('ja');
    expect(doc.querySelector('#options-status')!.textContent).toBe('保存しました。');
    expect(doc.querySelector('#custom-models-list button')!.textContent).toBe('削除');
  });

  test('OpenAI のキーだけでは切り替えず、Astra を選ぶと保存する', async () => {
    const store: Record<string, string> = { 'llm.customModels': '[{"id":"gpt-6.1-sol"}]' };
    const hostPermissions = { contains: jest.fn(), request: jest.fn().mockResolvedValue(true) };
    const mount = async () => {
      const doc = buildDocument();
      await startOptions(doc, { ...readStoredValues(store), hostPermissions,
        writeKey: async (key, value) => { store[key] = value; } });
      return doc;
    };
    const root = await mount();
    const input = root.querySelector<HTMLInputElement>('#openai-api-key')!;
    input.value = 'dummy';
    root.querySelector<HTMLButtonElement>('#save-keys')!.click();
    expect(hostPermissions.request).toHaveBeenCalledWith({ origins: ['https://api.openai.com/*'] });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(store['apiKeys.openai'] === input.value).toBe(true);
    expect(store['llm.selectedModel']).toBeUndefined();
    const next = await mount();
    expect(next.querySelector<HTMLInputElement>('#openai-api-key')!.value === input.value).toBe(true);
    expect(next.querySelector('#options-status')?.textContent).toContain('OpenAI: 保存済み');
    const select = next.querySelector<HTMLSelectElement>('#llm-model-select')!;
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
    const deps = readStoredValues(store);
    const container = buildDocument();
    await startOptions(container, deps);
    const select = container.querySelector<HTMLSelectElement>('#llm-model-select')!;
    const ids = Array.from(select.options, option => option.value);
    expect(ids).not.toContain(id);
    expect(ids).toContain('vendor/keep');
    container.querySelector<HTMLInputElement>('#custom-model-id')!.value = id;
    container.querySelector<HTMLButtonElement>('#add-custom-model')!.click();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(container.querySelector('#options-status')?.textContent)
      .toContain('claude-opus-5-5 は claude-opus-5-6 に置き換わっています');
    expect(deps.writeKey).not.toHaveBeenCalledWith('llm.customModels', expect.anything());
  });

  test('選択が空のとき、空 ID の一覧外モデルを追加しない', async () => {
    const doc = buildDocument();
    await startOptions(doc, readStoredValues({}));
    const select = doc.querySelector('#llm-model-select') as HTMLSelectElement;
    select.selectedIndex = -1;
    (doc.querySelector('#custom-model-id') as HTMLInputElement).value = 'vendor/new-model';
    (doc.querySelector('#add-custom-model') as HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(Array.from(select.options).some((option) => option.value === '')).toBe(false);
    expect(Array.from(select.options).some((option) => option.textContent?.includes('一覧にないモデル'))).toBe(false);
    expect(Array.from(select.options).some((option) => option.value === 'vendor/new-model')).toBe(true);
  });

  test.each([false, true])('一覧にない保存モデルを保持する（削除操作=%s）', async (remove) => {
    const id = 'vendor/removed-model';
    const data: Record<string, string> = { 'llm.selectedModel': id, 'apiKeys.openrouter': 'fake',
      'llm.customModels': JSON.stringify(remove ? [{ id, label: '消すモデル' }] : []) };
    const deps = readStoredValues(data);
    const doc = buildDocument();
    await startOptions(doc, deps);
    const select = doc.querySelector('#llm-model-select') as HTMLSelectElement;
    if (remove) {
      (doc.querySelector('#custom-models-list button') as HTMLButtonElement).click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(select.value).toBe(id);
    expect(select.selectedOptions[0]!.textContent).toContain('一覧にないモデル');
    (doc.querySelector('#save-keys') as HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(deps.writeKey).toHaveBeenCalledWith('llm.selectedModel', id);
  });

  test.each([
    ['a', '', 'claude-opus-5-6'],
    ['', 'g', 'gemini-3.5-flash-lite'],
    ['a', 'g', 'claude-opus-5-6'],
    ['', '', 'claude-opus-5-6'],
  ])('モデル未保存の初期表示: Anthropic=%s Gemini=%s → %s', async (anthropic, gemini, model) => {
    const store: Record<string, string> = { 'apiKeys.anthropic': anthropic, 'apiKeys.gemini': gemini };
    const container = buildDocument();
    const deps = readStoredValues(store);
    await startOptions(container, deps);
    expect((container.querySelector('#llm-model-select') as HTMLSelectElement).value).toBe(model);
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
    const container = buildDocument();
    const deps = readStoredValues(store);
    await startOptions(container, deps);
    const select = container.querySelector('#llm-model-select') as HTMLSelectElement;
    const initialModel = select.value;
    (container.querySelector('#anthropic-api-key') as HTMLInputElement).value = anthropic;
    (container.querySelector('#gemini-api-key') as HTMLInputElement).value = gemini;
    (container.querySelector('#save-keys') as HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (model === undefined) {
      expect(deps.writeKey).not.toHaveBeenCalledWith('llm.selectedModel', expect.anything());
      expect(select.value).toBe(initialModel);
    } else {
      expect(deps.writeKey).toHaveBeenCalledWith('llm.selectedModel', model);
      expect(select.value).toBe(model);
      const provider = model.includes('/') ? 'openrouter' : model.startsWith('claude-') ? 'anthropic' : 'gemini';
      expect(container.querySelector(`#${provider}-card`)?.classList.contains('options__provider-card--active')).toBe(true);
    }
  });

  test('全キーが既存なら input を復元し、status に「保存済み」を並べる', async () => {
    const doc = buildDocument();
    const deps = readStoredValues({
      [STORAGE_KEY_GEMINI]: 'gemini-existing',
      [STORAGE_KEY_OPENROUTER]: 'openrouter-existing',
      [STORAGE_KEY_NCBI]: 'ncbi-existing',
    });
    await startOptions(doc, deps);
    expect((doc.getElementById('gemini-api-key') as HTMLInputElement).value).toBe(
      'gemini-existing'
    );
    expect((doc.getElementById('openrouter-api-key') as HTMLInputElement).value).toBe(
      'openrouter-existing'
    );
    expect((doc.getElementById('ncbi-api-key') as HTMLInputElement).value).toBe('ncbi-existing');
    expect(doc.getElementById('options-status')?.textContent).toBe(
      'Gemini: 保存済み / OpenRouter: 保存済み / Anthropic: 未設定 / OpenAI: 未設定 / NCBI: 保存済み'
    );
  });

  test('どれも未設定なら status に Gemini / OpenRouter / NCBI の「未設定」が出る', async () => {
    const doc = buildDocument();
    const deps = readStoredValues({});
    await startOptions(doc, deps);
    const status = doc.getElementById('options-status')?.textContent ?? '';
    expect(status).toContain('Gemini: 未設定');
    expect(status).toContain('OpenRouter: 未設定');
    expect(status).toContain('NCBI: 未設定（3 req/s 枠）');
  });

  test('Gemini だけ既存で他が未設定の場合はそれぞれ別ラベルになる', async () => {
    const doc = buildDocument();
    const deps = readStoredValues({ [STORAGE_KEY_GEMINI]: 'g' });
    await startOptions(doc, deps);
    const status = doc.getElementById('options-status')?.textContent ?? '';
    expect(status).toContain('Gemini: 保存済み');
    expect(status).toContain('OpenRouter: 未設定');
    expect(status).toContain('NCBI: 未設定');
  });

  test('モデルセレクトにはビルトインモデルが optgroup で並ぶ', async () => {
    const doc = buildDocument();
    const deps = readStoredValues({});
    await startOptions(doc, deps);
    const select = doc.getElementById('llm-model-select') as HTMLSelectElement;
    const optionValues = Array.from(select.querySelectorAll('option')).map((o) => o.value);
    expect(optionValues).toContain('gemini-3.6-flash');
    expect(optionValues).toContain('gemini-3.5-flash-lite');
    expect(optionValues).toContain('qwen/qwen3-235b-a22b-2507');
    expect(optionValues).toContain('deepseek/deepseek-v4-flash');
    const groups = Array.from(select.querySelectorAll('optgroup')).map((g) => g.label);
    expect(groups).toContain('Gemini');
    expect(groups).toContain('OpenRouter');
  });

  test('モデル未保存なら既定で claude-opus-5-6 が選択される', async () => {
    const doc = buildDocument();
    const deps = readStoredValues({});
    await startOptions(doc, deps);
    const select = doc.getElementById('llm-model-select') as HTMLSelectElement;
    expect(select.value).toBe('claude-opus-5-6');
  });

  test('保存済み gemini-3.5-flash は後継を選択し、保存操作で書き戻す', async () => {
    const doc = buildDocument();
    const store: Record<string, string> = { [STORAGE_KEY_LLM_MODEL]: 'gemini-3.5-flash' };
    const writeKey = jest.fn<Promise<void>, [string, string]>(async (key, value) => {
      store[key] = value;
    });
    const deps: OptionsDeps = {
      readKey: jest.fn(async (key) => store[key]),
      writeKey,
      removeKey: jest.fn(async () => undefined),
      openAppTab: jest.fn(),
    };
    await startOptions(doc, deps);
    const select = doc.getElementById('llm-model-select') as HTMLSelectElement;
    expect(select.value).toBe('gemini-3.6-flash');
    expect(Array.from(select.options).some(option => option.value === 'gemini-3.5-flash')).toBe(false);
    expect(select.selectedOptions[0]!.textContent).not.toContain('一覧にないモデル');
    expect(store[STORAGE_KEY_LLM_MODEL]).toBe('gemini-3.5-flash');
    expect(writeKey).not.toHaveBeenCalledWith(STORAGE_KEY_LLM_MODEL, expect.anything());
    (doc.getElementById('save-keys') as HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store[STORAGE_KEY_LLM_MODEL]).toBe('gemini-3.6-flash');
  });

  test('既定のモデル（Anthropic）が選択されていると Anthropic カードが active', async () => {
    const doc = buildDocument();
    const deps = readStoredValues({});
    await startOptions(doc, deps);
    expect(
      doc.getElementById('anthropic-card')?.classList.contains('options__provider-card--active')
    ).toBe(true);
    expect(
      doc.getElementById('openrouter-card')?.classList.contains('options__provider-card--active')
    ).toBe(false);
  });

  test('OpenRouter モデルが選択保存済みなら OpenRouter カードが active', async () => {
    const doc = buildDocument();
    const deps = readStoredValues({
      [STORAGE_KEY_LLM_MODEL]: 'qwen/qwen3-235b-a22b-2507',
    });
    await startOptions(doc, deps);
    expect(
      doc.getElementById('openrouter-card')?.classList.contains('options__provider-card--active')
    ).toBe(true);
    expect(
      doc.getElementById('gemini-card')?.classList.contains('options__provider-card--active')
    ).toBe(false);
  });

  test('モデルセレクト変更で選択モデルが保存されカードが切り替わる', async () => {
    const doc = buildDocument();
    const writeKey = jest.fn<Promise<void>, [string, string]>(async () => undefined);
    const deps: OptionsDeps = {
      readKey: jest.fn(async () => undefined),
      writeKey,
      removeKey: jest.fn(async () => undefined),
      openAppTab: jest.fn(),
    };
    await startOptions(doc, deps);
    const select = doc.getElementById('llm-model-select') as HTMLSelectElement;
    select.value = 'qwen/qwen3-235b-a22b-2507';
    select.dispatchEvent(new Event('change'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writeKey).toHaveBeenCalledWith(STORAGE_KEY_LLM_MODEL, 'qwen/qwen3-235b-a22b-2507');
    expect(
      doc.getElementById('openrouter-card')?.classList.contains('options__provider-card--active')
    ).toBe(true);
  });

  test('「保存」ボタンで全キーとモデルが書き込まれ、ステータスが「保存しました」になる', async () => {
    const doc = buildDocument();
    const writeKey = jest.fn<Promise<void>, [string, string]>(async () => undefined);
    const deps: OptionsDeps = {
      readKey: jest.fn(async () => undefined),
      writeKey,
      removeKey: jest.fn(async () => undefined),
      openAppTab: jest.fn(),
    };
    await startOptions(doc, deps);
    (doc.getElementById('gemini-api-key') as HTMLInputElement).value = 'g-new';
    (doc.getElementById('openrouter-api-key') as HTMLInputElement).value = 'or-new';
    (doc.getElementById('ncbi-api-key') as HTMLInputElement).value = 'n-new';
    (doc.getElementById('save-keys') as HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writeKey).toHaveBeenCalledWith(STORAGE_KEY_GEMINI, 'g-new');
    expect(writeKey).toHaveBeenCalledWith(STORAGE_KEY_OPENROUTER, 'or-new');
    expect(writeKey).toHaveBeenCalledWith(STORAGE_KEY_NCBI, 'n-new');
    expect(writeKey).toHaveBeenCalledWith(STORAGE_KEY_LLM_MODEL, 'gemini-3.5-flash-lite');
    expect(doc.getElementById('options-status')?.textContent).toBe('保存しました。');
  });

  test('input が 1 つも無い DOM では空文字で write を呼ぶ（防御的フォールバック）', async () => {
    const doc = document.implementation.createHTMLDocument('empty');
    doc.body.innerHTML = '<button id="save-keys"></button>';
    const writeKey = jest.fn<Promise<void>, [string, string]>(async () => undefined);
    await startOptions(doc, {
      readKey: jest.fn(async () => undefined),
      writeKey,
      removeKey: jest.fn(async () => undefined),
      openAppTab: jest.fn(),
    });
    (doc.getElementById('save-keys') as HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writeKey).toHaveBeenCalledWith(STORAGE_KEY_GEMINI, '');
    expect(writeKey).toHaveBeenCalledWith(STORAGE_KEY_OPENROUTER, '');
    expect(writeKey).toHaveBeenCalledWith(STORAGE_KEY_NCBI, '');
  });

  test('DOM 要素が全く無くても例外にならない', async () => {
    const doc = document.implementation.createHTMLDocument('empty');
    const deps: OptionsDeps = {
      readKey: jest.fn(async () => 'x'),
      writeKey: jest.fn(async () => undefined),
      removeKey: jest.fn(async () => undefined),
      openAppTab: jest.fn(),
    };
    await expect(startOptions(doc, deps)).resolves.toBeUndefined();
  });

  test('pending フラグ立ち状態でも初期ステータスは通常表示（誘導文は出さない）', async () => {
    const doc = buildDocument();
    const deps: OptionsDeps = {
      readKey: jest.fn(async (key) => (key === STORAGE_KEY_PENDING_APP_TAB ? '1' : undefined)),
      writeKey: jest.fn(async () => undefined),
      removeKey: jest.fn(async () => undefined),
      openAppTab: jest.fn(),
    };
    await startOptions(doc, deps);
    const status = doc.getElementById('options-status')?.textContent ?? '';
    expect(status).toContain('Gemini: 未設定');
    expect(status).toContain('OpenRouter: 未設定');
    expect(status).toContain('NCBI: 未設定');
  });

  test('pending フラグありで Gemini モデル選択時に Gemini キーを保存するとメインビューを開く', async () => {
    const doc = buildDocument();
    const readKey = jest.fn(async (key: string) =>
      key === STORAGE_KEY_PENDING_APP_TAB ? '1' : undefined
    );
    const removeKey = jest.fn<Promise<void>, [string]>(async () => undefined);
    const openAppTab = jest.fn();
    const deps: OptionsDeps = {
      readKey,
      writeKey: jest.fn(async () => undefined),
      removeKey,
      openAppTab,
    };
    await startOptions(doc, deps);
    // デフォルトモデルは Gemini
    (doc.getElementById('gemini-api-key') as HTMLInputElement).value = 'g-new';
    (doc.getElementById('save-keys') as HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(removeKey).toHaveBeenCalledWith(STORAGE_KEY_PENDING_APP_TAB);
    expect(openAppTab).toHaveBeenCalledTimes(1);
    expect(doc.getElementById('options-status')?.textContent).toContain('戻ります');
  });

  test('pending フラグありで OpenRouter モデル選択時に OpenRouter キーを保存するとメインビューを開く', async () => {
    const doc = buildDocument();
    const readKey = jest.fn(async (key: string) => {
      if (key === STORAGE_KEY_PENDING_APP_TAB) return '1';
      if (key === STORAGE_KEY_LLM_MODEL) return 'qwen/qwen3-235b-a22b-2507';
      return undefined;
    });
    const removeKey = jest.fn<Promise<void>, [string]>(async () => undefined);
    const openAppTab = jest.fn();
    const deps: OptionsDeps = {
      readKey,
      writeKey: jest.fn(async () => undefined),
      removeKey,
      openAppTab,
    };
    await startOptions(doc, deps);
    (doc.getElementById('openrouter-api-key') as HTMLInputElement).value = 'or-new';
    (doc.getElementById('save-keys') as HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(removeKey).toHaveBeenCalledWith(STORAGE_KEY_PENDING_APP_TAB);
    expect(openAppTab).toHaveBeenCalledTimes(1);
  });

  test('pending フラグありでも選択プロバイダのキーが空ならメインビューは開かない', async () => {
    const doc = buildDocument();
    const openAppTab = jest.fn();
    const removeKey = jest.fn<Promise<void>, [string]>(async () => undefined);
    const deps: OptionsDeps = {
      readKey: jest.fn(async (key) => (key === STORAGE_KEY_PENDING_APP_TAB ? '1' : undefined)),
      writeKey: jest.fn(async () => undefined),
      removeKey,
      openAppTab,
    };
    await startOptions(doc, deps);
    // gemini-api-key は空のまま保存（デフォルトは Gemini モデル）
    (doc.getElementById('save-keys') as HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(openAppTab).not.toHaveBeenCalled();
    // pending フラグ自体はクリアされない（キーが空なので開かない）
    expect(removeKey).not.toHaveBeenCalledWith(STORAGE_KEY_PENDING_APP_TAB);
    expect(doc.getElementById('options-status')?.textContent).toBe('保存しました。');
  });

  test('カスタムモデル ID が空のときはエラー表示され追加されない', async () => {
    const doc = buildDocument();
    const writeKey = jest.fn<Promise<void>, [string, string]>(async () => undefined);
    const deps: OptionsDeps = {
      readKey: jest.fn(async () => undefined),
      writeKey,
      removeKey: jest.fn(async () => undefined),
      openAppTab: jest.fn(),
    };
    await startOptions(doc, deps);
    (doc.getElementById('custom-model-id') as HTMLInputElement).value = '';
    (doc.getElementById('add-custom-model') as HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writeKey).not.toHaveBeenCalledWith(STORAGE_KEY_CUSTOM_MODELS, expect.anything());
    expect(doc.getElementById('options-status')?.textContent).toContain('モデルIDを入力してください');
  });

  test('カスタム Gemini モデル（スラッシュなし）を追加するとリストと Gemini optgroup に現れる', async () => {
    const doc = buildDocument();
    const store: Record<string, string> = {};
    const deps: OptionsDeps = {
      readKey: jest.fn(async (key) => store[key]),
      writeKey: jest.fn(async (key, value) => {
        store[key] = value;
      }),
      removeKey: jest.fn(async () => undefined),
      openAppTab: jest.fn(),
    };
    await startOptions(doc, deps);
    (doc.getElementById('custom-model-id') as HTMLInputElement).value = 'gemini-3.5-pro';
    (doc.getElementById('custom-model-label') as HTMLInputElement).value = 'Gemini 3.5 Pro';
    (doc.getElementById('add-custom-model') as HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(JSON.parse(store[STORAGE_KEY_CUSTOM_MODELS] ?? '[]')).toEqual([
      { id: 'gemini-3.5-pro', label: 'Gemini 3.5 Pro' },
    ]);
    const listText = doc.getElementById('custom-models-list')?.textContent ?? '';
    expect(listText).toContain('gemini-3.5-pro');
    const select = doc.getElementById('llm-model-select') as HTMLSelectElement;
    // Gemini optgroup に属していること
    const geminiGroup = Array.from(select.querySelectorAll('optgroup')).find(
      (g) => g.label === 'Gemini'
    );
    const geminiOptionValues = Array.from(geminiGroup?.querySelectorAll('option') ?? []).map(
      (o) => o.value
    );
    expect(geminiOptionValues).toContain('gemini-3.5-pro');
    // OpenRouter optgroup には含まれないこと
    const orGroup = Array.from(select.querySelectorAll('optgroup')).find(
      (g) => g.label === 'OpenRouter'
    );
    const orOptionValues = Array.from(orGroup?.querySelectorAll('option') ?? []).map(
      (o) => o.value
    );
    expect(orOptionValues).not.toContain('gemini-3.5-pro');
  });

  test('有効なカスタムモデルを追加するとリストとセレクトに現れる', async () => {
    const doc = buildDocument();
    const store: Record<string, string> = {};
    const deps: OptionsDeps = {
      readKey: jest.fn(async (key) => store[key]),
      writeKey: jest.fn(async (key, value) => {
        store[key] = value;
      }),
      removeKey: jest.fn(async () => undefined),
      openAppTab: jest.fn(),
    };
    await startOptions(doc, deps);
    (doc.getElementById('custom-model-id') as HTMLInputElement).value = 'meta-llama/llama-3.3-70b';
    (doc.getElementById('custom-model-label') as HTMLInputElement).value = 'Llama 3.3';
    (doc.getElementById('add-custom-model') as HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store[STORAGE_KEY_CUSTOM_MODELS]).toBeDefined();
    expect(JSON.parse(store[STORAGE_KEY_CUSTOM_MODELS] ?? '[]')).toEqual([
      { id: 'meta-llama/llama-3.3-70b', label: 'Llama 3.3' },
    ]);
    const listText = doc.getElementById('custom-models-list')?.textContent ?? '';
    expect(listText).toContain('meta-llama/llama-3.3-70b');
    const select = doc.getElementById('llm-model-select') as HTMLSelectElement;
    const optionValues = Array.from(select.querySelectorAll('option')).map((o) => o.value);
    expect(optionValues).toContain('meta-llama/llama-3.3-70b');
  });

  test('カスタムモデルを削除するとリストとセレクトから消える', async () => {
    const doc = buildDocument();
    const store: Record<string, string> = {
      [STORAGE_KEY_CUSTOM_MODELS]: JSON.stringify([{ id: 'meta-llama/llama-3.3-70b' }]),
    };
    const deps: OptionsDeps = {
      readKey: jest.fn(async (key) => store[key]),
      writeKey: jest.fn(async (key, value) => {
        store[key] = value;
      }),
      removeKey: jest.fn(async () => undefined),
      openAppTab: jest.fn(),
    };
    await startOptions(doc, deps);
    let listText = doc.getElementById('custom-models-list')?.textContent ?? '';
    expect(listText).toContain('meta-llama/llama-3.3-70b');
    const removeBtn = doc
      .getElementById('custom-models-list')
      ?.querySelector('button') as HTMLButtonElement;
    removeBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(JSON.parse(store[STORAGE_KEY_CUSTOM_MODELS] ?? '[]')).toEqual([]);
    listText = doc.getElementById('custom-models-list')?.textContent ?? '';
    expect(listText).not.toContain('meta-llama/llama-3.3-70b');
    const select = doc.getElementById('llm-model-select') as HTMLSelectElement;
    const optionValues = Array.from(select.querySelectorAll('option')).map((o) => o.value);
    expect(optionValues).not.toContain('meta-llama/llama-3.3-70b');
  });

  test('ストレージキー定数がエクスポートされている', () => {
    expect(STORAGE_KEY_OPENROUTER).toBe('apiKeys.openrouter');
    expect(STORAGE_KEY_LLM_MODEL).toBe('llm.selectedModel');
    expect(STORAGE_KEY_CUSTOM_MODELS).toBe('llm.customModels');
  });

  // ---- Gemini プラン自動判定テスト ----

  function buildDocumentWithBadge(): Document {
    const doc = document.implementation.createHTMLDocument('test');
    doc.body.innerHTML = `
      <p id="options-status"></p>
      <div id="gemini-card"></div>
      <input id="gemini-api-key" />
      <span id="gemini-tier-badge"></span>
      <div id="openrouter-card"></div>
      <input id="openrouter-api-key" />
      <input id="custom-model-id" />
      <input id="custom-model-label" />
      <button id="add-custom-model"></button>
      <div id="custom-models-list"></div>
      <select id="llm-model-select"></select>
      <input id="ncbi-api-key" />
      <button id="save-keys"></button>
    `;
    return doc;
  }

  test('有料プラン検出時: バッジが有料プランになりモデルは変わらない', async () => {
    const doc = buildDocumentWithBadge();
    const store: Record<string, string> = {};
    const detectGeminiTierMock = jest.fn(async () => 'paid' as const);
    const deps: OptionsDeps = {
      readKey: jest.fn(async (key) => store[key]),
      writeKey: jest.fn(async (key, value) => { store[key] = value; }),
      removeKey: jest.fn(async () => undefined),
      openAppTab: jest.fn(),
      detectGeminiTier: detectGeminiTierMock,
    };
    await startOptions(doc, deps);
    (doc.getElementById('gemini-api-key') as HTMLInputElement).value = 'paid-key';
    (doc.getElementById('save-keys') as HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(detectGeminiTierMock).toHaveBeenCalledWith('paid-key');
    const badge = doc.getElementById('gemini-tier-badge');
    expect(badge?.textContent).toBe('有料プラン');
    expect(badge?.classList.contains('options__tier-badge--paid')).toBe(true);
    expect(store[STORAGE_KEY_LLM_MODEL]).toBe('gemini-3.5-flash-lite');
    expect(doc.getElementById('options-status')?.textContent).toBe('保存しました。');
  });

  test('無料プラン検出時: バッジが無料プランになりモデルが gemini-3.5-flash-lite に切り替わる', async () => {
    const doc = buildDocumentWithBadge();
    const store: Record<string, string> = { [STORAGE_KEY_LLM_MODEL]: 'gemini-3.6-flash' };
    const detectGeminiTierMock = jest.fn(async () => 'free' as const);
    const deps: OptionsDeps = {
      readKey: jest.fn(async (key) => store[key]),
      writeKey: jest.fn(async (key, value) => { store[key] = value; }),
      removeKey: jest.fn(async () => undefined),
      openAppTab: jest.fn(),
      detectGeminiTier: detectGeminiTierMock,
    };
    await startOptions(doc, deps);
    (doc.getElementById('gemini-api-key') as HTMLInputElement).value = 'free-key';
    (doc.getElementById('save-keys') as HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(detectGeminiTierMock).toHaveBeenCalledWith('free-key');
    const badge = doc.getElementById('gemini-tier-badge');
    expect(badge?.textContent).toBe('無料プラン');
    expect(doc.querySelector('.gemini-data-notice')?.textContent).toContain('Google の説明では、Gemini API の無料枠では送った内容と応答が製品の改善に使われ、人が読むことがあるとされています。未公開のプロトコルなど機密の内容は送らないでください。');
    expect(doc.querySelector('.gemini-data-notice a')?.getAttribute('href')).toBe('https://ai.google.dev/gemini-api/terms');
    expect(badge?.classList.contains('options__tier-badge--free')).toBe(true);
    expect(store[STORAGE_KEY_LLM_MODEL]).toBe('gemini-3.5-flash-lite');
    expect((doc.getElementById('llm-model-select') as HTMLSelectElement).value).toBe('gemini-3.5-flash-lite');
    expect(doc.getElementById('options-status')?.textContent).toContain('Gemini 3.5 Flash Lite');
  });

  test('Gemini キーが空のときはプラン確認が呼ばれない', async () => {
    const doc = buildDocumentWithBadge();
    const detectGeminiTierMock = jest.fn(async () => 'paid' as const);
    const deps: OptionsDeps = {
      readKey: jest.fn(async () => undefined),
      writeKey: jest.fn(async () => undefined),
      removeKey: jest.fn(async () => undefined),
      openAppTab: jest.fn(),
      detectGeminiTier: detectGeminiTierMock,
    };
    await startOptions(doc, deps);
    // gemini-api-key を空のまま保存
    (doc.getElementById('save-keys') as HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(detectGeminiTierMock).not.toHaveBeenCalled();
  });

  test('OpenRouter モデル選択時は Gemini キーがあってもプラン確認が呼ばれない', async () => {
    const doc = buildDocumentWithBadge();
    const detectGeminiTierMock = jest.fn(async () => 'paid' as const);
    const deps: OptionsDeps = {
      readKey: jest.fn(async (key) => {
        if (key === STORAGE_KEY_LLM_MODEL) return 'qwen/qwen3-235b-a22b-2507';
        return undefined;
      }),
      writeKey: jest.fn(async () => undefined),
      removeKey: jest.fn(async () => undefined),
      openAppTab: jest.fn(),
      detectGeminiTier: detectGeminiTierMock,
    };
    await startOptions(doc, deps);
    (doc.getElementById('gemini-api-key') as HTMLInputElement).value = 'some-key';
    (doc.getElementById('save-keys') as HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(detectGeminiTierMock).not.toHaveBeenCalled();
  });

  test('プラン確認が unknown のときはモデルを変えず判定不能をステータスに明示する', async () => {
    const doc = buildDocumentWithBadge();
    const store: Record<string, string> = {};
    const detectGeminiTierMock = jest.fn(async () => 'unknown' as const);
    const deps: OptionsDeps = {
      readKey: jest.fn(async (key) => store[key]),
      writeKey: jest.fn(async (key, value) => { store[key] = value; }),
      removeKey: jest.fn(async () => undefined),
      openAppTab: jest.fn(),
      detectGeminiTier: detectGeminiTierMock,
    };
    await startOptions(doc, deps);
    (doc.getElementById('gemini-api-key') as HTMLInputElement).value = 'some-key';
    (doc.getElementById('save-keys') as HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(store[STORAGE_KEY_LLM_MODEL]).toBe('gemini-3.5-flash-lite');
    expect(doc.getElementById('options-status')?.textContent).toContain(
      'Gemini プランを自動判定できませんでした'
    );
  });

  test('プラン確認が unavailable（混雑）のときはモデルを変えず混雑中メッセージを出し永続化しない', async () => {
    const doc = buildDocumentWithBadge();
    const store: Record<string, string> = {};
    const detectGeminiTierMock = jest.fn(async () => 'unavailable' as const);
    const deps: OptionsDeps = {
      readKey: jest.fn(async (key) => store[key]),
      writeKey: jest.fn(async (key, value) => { store[key] = value; }),
      removeKey: jest.fn(async () => undefined),
      openAppTab: jest.fn(),
      detectGeminiTier: detectGeminiTierMock,
    };
    await startOptions(doc, deps);
    (doc.getElementById('gemini-api-key') as HTMLInputElement).value = 'some-key';
    (doc.getElementById('save-keys') as HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(store[STORAGE_KEY_LLM_MODEL]).toBe('gemini-3.5-flash-lite');
    expect(store['gemini.detectedTier']).toBeUndefined();
    expect(doc.getElementById('options-status')?.textContent).toContain('混雑中');
    expect(doc.getElementById('gemini-tier-badge')?.textContent).toBe('');
  });

  test('保存済み tier があればページ読み込み時にバッジへ復元され、再判定はしない', async () => {
    const doc = buildDocumentWithBadge();
    const detectGeminiTierMock = jest.fn(async () => 'free' as const);
    const deps: OptionsDeps = {
      readKey: jest.fn(async (key) => {
        if (key === STORAGE_KEY_GEMINI) return 'saved-key';
        if (key === 'gemini.detectedTier') return 'paid';
        return undefined;
      }),
      writeKey: jest.fn(async () => undefined),
      removeKey: jest.fn(async () => undefined),
      openAppTab: jest.fn(),
      detectGeminiTier: detectGeminiTierMock,
    };
    await startOptions(doc, deps);
    await new Promise((resolve) => setTimeout(resolve, 0));

    const badge = doc.getElementById('gemini-tier-badge');
    expect(badge?.textContent).toBe('有料プラン');
    expect(detectGeminiTierMock).not.toHaveBeenCalled();
  });

  test('キー保存済みで tier 未保存ならページ読み込み時に自動判定してバッジ表示・永続化する', async () => {
    const doc = buildDocumentWithBadge();
    const store: Record<string, string> = { [STORAGE_KEY_GEMINI]: 'legacy-key' };
    const detectGeminiTierMock = jest.fn(async () => 'paid' as const);
    const deps: OptionsDeps = {
      readKey: jest.fn(async (key) => store[key]),
      writeKey: jest.fn(async (key, value) => { store[key] = value; }),
      removeKey: jest.fn(async () => undefined),
      openAppTab: jest.fn(),
      detectGeminiTier: detectGeminiTierMock,
    };
    await startOptions(doc, deps);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(detectGeminiTierMock).toHaveBeenCalledWith('legacy-key');
    const badge = doc.getElementById('gemini-tier-badge');
    expect(badge?.textContent).toBe('有料プラン');
    expect(store['gemini.detectedTier']).toBe('paid');
  });

  test('読み込み時の自動判定が unknown ならバッジは空のままで永続化もしない', async () => {
    const doc = buildDocumentWithBadge();
    const store: Record<string, string> = { [STORAGE_KEY_GEMINI]: 'legacy-key' };
    const detectGeminiTierMock = jest.fn(async () => 'unknown' as const);
    const deps: OptionsDeps = {
      readKey: jest.fn(async (key) => store[key]),
      writeKey: jest.fn(async (key, value) => { store[key] = value; }),
      removeKey: jest.fn(async () => undefined),
      openAppTab: jest.fn(),
      detectGeminiTier: detectGeminiTierMock,
    };
    await startOptions(doc, deps);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(detectGeminiTierMock).toHaveBeenCalledWith('legacy-key');
    const badge = doc.getElementById('gemini-tier-badge');
    expect(badge?.textContent).toBe('');
    expect(store['gemini.detectedTier']).toBeUndefined();
  });

  test('キー未保存ならページ読み込み時の自動判定は走らない', async () => {
    const doc = buildDocumentWithBadge();
    const detectGeminiTierMock = jest.fn(async () => 'paid' as const);
    const deps: OptionsDeps = {
      readKey: jest.fn(async () => undefined),
      writeKey: jest.fn(async () => undefined),
      removeKey: jest.fn(async () => undefined),
      openAppTab: jest.fn(),
      detectGeminiTier: detectGeminiTierMock,
    };
    await startOptions(doc, deps);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(detectGeminiTierMock).not.toHaveBeenCalled();
  });

  test('モデルセレクトに gemini-2.0-flash が含まれていない', async () => {
    const doc = buildDocument();
    const deps = readStoredValues({});
    await startOptions(doc, deps);
    const select = doc.getElementById('llm-model-select') as HTMLSelectElement;
    const optionValues = Array.from(select.querySelectorAll('option')).map((o) => o.value);
    expect(optionValues).not.toContain('gemini-2.0-flash');
  });
});

describe('createChromeOptionsDeps', () => {
  function setChrome(storage: {
    get: (k: string) => Promise<Record<string, unknown>>;
    set: (items: Record<string, unknown>) => Promise<void>;
    remove?: (k: string) => Promise<void>;
  }): {
    tabsCreate: jest.Mock;
    getURL: jest.Mock;
  } {
    const tabsCreate = jest.fn();
    const getURL = jest.fn((p: string) => `chrome-extension://x/${p}`);
    (globalThis as unknown as { chrome: typeof chrome }).chrome = {
      storage: { local: { remove: jest.fn().mockResolvedValue(undefined), ...storage } },
      tabs: { create: tabsCreate },
      runtime: { getURL },
    } as unknown as typeof chrome;
    return { tabsCreate, getURL };
  }

  test('readKey は storage.local.get の結果から文字列値を返す', async () => {
    setChrome({
      get: jest.fn().mockResolvedValue({ [STORAGE_KEY_GEMINI]: 'abc' }),
      set: jest.fn().mockResolvedValue(undefined),
    });
    const deps = createChromeOptionsDeps();
    await expect(deps.readKey(STORAGE_KEY_GEMINI)).resolves.toBe('abc');
  });

  test('readKey は文字列以外 (number 等) のとき undefined を返す', async () => {
    setChrome({
      get: jest.fn().mockResolvedValue({ [STORAGE_KEY_GEMINI]: 123 }),
      set: jest.fn().mockResolvedValue(undefined),
    });
    const deps = createChromeOptionsDeps();
    await expect(deps.readKey(STORAGE_KEY_GEMINI)).resolves.toBeUndefined();
  });

  test('writeKey は storage.local.set を正しいペイロードで呼ぶ', async () => {
    const set = jest.fn().mockResolvedValue(undefined);
    setChrome({
      get: jest.fn().mockResolvedValue({}),
      set,
    });
    const deps = createChromeOptionsDeps();
    await deps.writeKey(STORAGE_KEY_NCBI, 'xyz');
    expect(set).toHaveBeenCalledWith({ [STORAGE_KEY_NCBI]: 'xyz' });
  });

  test('removeKey は storage.local.remove を呼ぶ', async () => {
    const remove = jest.fn().mockResolvedValue(undefined);
    setChrome({
      get: jest.fn().mockResolvedValue({}),
      set: jest.fn().mockResolvedValue(undefined),
      remove,
    });
    const deps = createChromeOptionsDeps();
    await deps.removeKey(STORAGE_KEY_PENDING_APP_TAB);
    expect(remove).toHaveBeenCalledWith(STORAGE_KEY_PENDING_APP_TAB);
  });

  test('openAppTab は app/app.html を tabs.create で開く', () => {
    const { tabsCreate, getURL } = setChrome({
      get: jest.fn().mockResolvedValue({}),
      set: jest.fn().mockResolvedValue(undefined),
    });
    const deps = createChromeOptionsDeps();
    deps.openAppTab();
    expect(getURL).toHaveBeenCalledWith('app/app.html');
    expect(tabsCreate).toHaveBeenCalledWith({ url: 'chrome-extension://x/app/app.html' });
  });
});

describe('Options の Anthropic 設定', () => {
  test.each(['', 'saved-key'])('キーの保存・再表示と pending の解除: %s', async (key) => {
    const doc = document.implementation.createHTMLDocument('Anthropic');
    doc.body.innerHTML = `<p id="options-status"></p><div id="anthropic-card"></div>
      <input id="anthropic-api-key" /><select id="llm-model-select"></select><button id="save-keys"></button>
      <input id="custom-model-id" /><button id="add-custom-model"></button>`;
    const store: Record<string, string> = { 'llm.selectedModel': 'claude-opus-5-6',
      'apiKeys.anthropic': key, pendingOpenAppTab: '1' };
    const deps: OptionsDeps = {
      readKey: async (k) => store[k], writeKey: async (k, v) => { store[k] = v; },
      removeKey: async (k) => { delete store[k]; }, openAppTab: jest.fn(),
    };
    await startOptions(doc, deps);
    const input = doc.querySelector<HTMLInputElement>('#anthropic-api-key')!;
    expect(input.value).toBe(key);
    expect(doc.querySelector('#options-status')?.textContent).toContain(`Anthropic: ${key ? '保存済み' : '未設定'}`);
    expect(doc.querySelector('#anthropic-card')?.classList.contains('options__provider-card--active')).toBe(true);
    expect(doc.querySelectorAll('optgroup[label="Anthropic"] option')).toHaveLength(3);
    const flush = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0)); };
    doc.querySelector<HTMLButtonElement>('#save-keys')!.click();
    await flush();
    expect(deps.openAppTab).toHaveBeenCalledTimes(key ? 1 : 0);
    input.value = 'updated-key';
    doc.querySelector<HTMLButtonElement>('#save-keys')!.click();
    await flush();
    expect(store['apiKeys.anthropic']).toBe('updated-key');
    doc.querySelector<HTMLInputElement>('#custom-model-id')!.value = 'claude-custom';
    doc.querySelector<HTMLButtonElement>('#add-custom-model')!.click();
    await flush();
    expect(doc.querySelector('optgroup[label="Anthropic"] option[value="claude-custom"]')).not.toBeNull();
    await startOptions(doc, deps);
    expect(input.value).toBe('updated-key');
  });
});

test.each([['claude-foo', 'Anthropic', 'anthropic'], ['a/b', 'OpenRouter', 'openrouter'],
  ['claude-org/foo', 'OpenRouter', 'openrouter'], ['gemini-x', 'Gemini', 'gemini']])(
  'Options のカスタムモデル %s のグループとカードが一致する', async (id, group, provider) => {
    const doc = document.implementation.createHTMLDocument('models');
    doc.body.innerHTML = '<select id="llm-model-select"></select><div id="gemini-card"></div>'
      + '<div id="openrouter-card"></div><div id="anthropic-card"></div>';
    const store: Record<string, string> = { 'llm.customModels': JSON.stringify([{ id, label: 'custom' }]),
      'llm.selectedModel': id };
    await startOptions(doc, { readKey: async (k) => store[k], writeKey: jest.fn(),
      removeKey: jest.fn(), openAppTab: jest.fn() });
    expect(doc.querySelector<HTMLSelectElement>('select')!.value).toBe(id);
    expect(doc.querySelector(`optgroup[label="${group}"] option[value="${id}"]`)).not.toBeNull();
    expect(doc.querySelector(`#${provider}-card`)?.classList.contains('options__provider-card--active')).toBe(true);
  }
);

test('Options のプラン判定も同意拒否では Gemini へ送らない', async () => {
  const { AiConsentDeclinedError } = await import('@/app/services/aiConsentService');
  const originalFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  const fetch = jest.fn(async () => { throw new Error('送信してはいけません'); });
  Object.defineProperty(globalThis, 'fetch', { configurable: true, writable: true, value: fetch });
  const doc = document.implementation.createHTMLDocument('同意');
  const storageGet = jest.spyOn(chrome.storage.local, 'get').mockImplementation(async () => ({}));
  try {
    const deps = createChromeOptionsDeps(doc);
    const request = deps.detectGeminiTier!('fake');
    const rejected = expect(request).rejects.toBeInstanceOf(AiConsentDeclinedError);
    for (let i = 0; i < 12; i += 1) await Promise.resolve();
    Array.from(doc.querySelectorAll('button')).find((button) => button.textContent === '送らずに中止する')!.click();
    await rejected;
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    if (originalFetch) Object.defineProperty(globalThis, 'fetch', originalFetch);
    else Reflect.deleteProperty(globalThis, 'fetch');
    storageGet.mockRestore();
  }
});

test.each([false, true])('Options の保存クリックで送信許可を求め、拒否しても保存する: %s', async (allowed) => {
  const doc = document.implementation.createHTMLDocument('permissions');
  doc.body.innerHTML = '<p id="options-status"></p><input id="anthropic-api-key" value="fake" /><button id="save-keys">保存</button>';
  const data: Record<string, string> = {};
  const hostPermissions = { contains: jest.fn().mockResolvedValue(allowed), request: jest.fn().mockResolvedValue(allowed) };
  const deps: OptionsDeps = {
    readKey: async (key) => data[key], writeKey: async (key, value) => { data[key] = value; },
    removeKey: async () => undefined, openAppTab: jest.fn(), hostPermissions,
  };
  await startOptions(doc, deps);
  expect(hostPermissions.request).not.toHaveBeenCalled();
  expect(doc.querySelectorAll('button.options__button')).toHaveLength(3);
  expect(doc.querySelectorAll('p.llm-permission__status[role="status"]')).toHaveLength(3);
  doc.querySelector<HTMLButtonElement>('#save-keys')!.click();
  expect(hostPermissions.request).toHaveBeenCalledWith({ origins: ['https://api.anthropic.com/*'] });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(data['apiKeys.anthropic']).toBe('fake');
  expect(data['llm.selectedModel']).toBe('claude-opus-5-6');
  expect(doc.body.textContent?.includes('許可がないため、このプロバイダには送信できません')).toBe(!allowed);
  hostPermissions.request.mockResolvedValue(true);
  Array.from(doc.querySelectorAll('button')).find((button) => button.textContent?.startsWith('Anthropic への'))!.click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(doc.body.textContent).toContain('許可しました。');
});

test.each([
  ['claude-opus-5-6', 'https://api.anthropic.com/*', true],
  ['claude-opus-5-6', 'https://api.anthropic.com/*', false],
  ['qwen/qwen3-235b-a22b-2507', 'https://openrouter.ai/*', true],
  ['qwen/qwen3-235b-a22b-2507', 'https://openrouter.ai/*', false],
] as const)('Options のモデル変更で許可を先に要求し、即時保存する: %s / %s / %s', async (model, origin, allowed) => {
  const doc = document.implementation.createHTMLDocument('permissions');
  doc.body.innerHTML = '<p id="options-status"></p><select id="llm-model-select"></select><button id="save-keys">保存</button>';
  const data: Record<string, string> = { 'llm.selectedModel': 'gemini-3.5-flash-lite' };
  const hostPermissions = { contains: jest.fn(), request: jest.fn().mockResolvedValue(allowed) };
  const writeKey = jest.fn(async (key: string, value: string) => { data[key] = value; });
  await startOptions(doc, {
    readKey: async (key) => data[key], writeKey,
    removeKey: async () => undefined, openAppTab: jest.fn(), hostPermissions,
  });
  expect(hostPermissions.request).not.toHaveBeenCalled();
  const select = doc.querySelector<HTMLSelectElement>('#llm-model-select')!;
  select.value = model;
  select.dispatchEvent(new Event('change'));
  expect(hostPermissions.request).toHaveBeenCalledWith({ origins: [origin] });
  expect(hostPermissions.request.mock.invocationCallOrder[0]).toBeLessThan(writeKey.mock.invocationCallOrder[0]!);
  expect(data['llm.selectedModel']).toBe(model);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(doc.body.textContent?.includes('許可がないため、このプロバイダには送信できません')).toBe(!allowed);
});


test('表示言語の選択で現在言語を変更し保存する', async () => {
  const set = jest.spyOn(i18n, 'setUiLanguage');
  const save = jest.spyOn(languageStore, 'saveUiLanguage').mockResolvedValue(undefined);
  const container = document.implementation.createHTMLDocument('options');
  await startOptions(container, { readKey: async () => undefined, writeKey: async () => undefined,
    removeKey: async () => undefined, openAppTab: jest.fn() });
  const select = container.querySelector('#ui-language') as HTMLSelectElement;
  expect(select.value).toBe('ja');
  expect(container.querySelector('label[for="ui-language"]')).not.toBeNull();
  select.value = 'en';
  select.dispatchEvent(new Event('change'));
  expect(set).toHaveBeenCalledWith('en');
  expect(i18n.getUiLanguage()).toBe('en');
  expect(save).toHaveBeenCalledWith('en');
});


test('保存済み言語を起動時に反映し、他の画面の言語変更にも追従する', async () => {
  jest.mocked(languageStore.loadUiLanguage).mockResolvedValue('en');
  const doc = document.implementation.createHTMLDocument('options');
  doc.body.innerHTML = '<h1 class="options__title">設定</h1><p>説明</p><section id="existing"></section>';
  await startOptions(doc, { readKey: async () => undefined, writeKey: async () => undefined,
    removeKey: async () => undefined, openAppTab: jest.fn() });
  const select = doc.querySelector('#ui-language') as HTMLSelectElement;
  expect(select.value).toBe('en');
  expect(doc.documentElement.lang).toBe('en');
  expect(doc.querySelector('section')?.nextElementSibling?.id).toBe('existing');
  // Options は h1 の下に h2 の節が並ぶので、言語の節も h2 で出す。
  expect(doc.querySelector('section h2')?.textContent).toBe('Display language');
  i18n.setUiLanguage('ja');
  expect(select.value).toBe('ja');
  expect(doc.documentElement.lang).toBe('ja');
  expect(doc.querySelector('section h2')?.textContent).toBe('表示言語');
});
