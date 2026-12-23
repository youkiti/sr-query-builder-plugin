import * as registry from '@/lib/llm/modelRegistry';
import { SHEET_HEADERS } from '@/domain/sheetsSchema';
import { readFileSync } from 'fs';
import { localizeDom, setUiLanguage } from '@/lib/i18n';
import { STORAGE_KEY_GEMINI } from '@/app/services';
import {
  STORAGE_KEY_ANTHROPIC,
  STORAGE_KEY_LLM_MODEL,
  STORAGE_KEY_OPENROUTER,
} from '@/app/services/llmProviderService';
import { PICKER_GRANT_MESSAGE, type PickerGrantResult } from '@/background/pickerGrant';
import {
  STORAGE_KEY_PENDING_APP_TAB,
  createChromePopupDeps,
  startPopup,
  type PopupDeps,
} from './bootstrap';

function buildDocument(): Document {
  const doc = document.implementation.createHTMLDocument('test');
  doc.body.innerHTML = `
    <p id="popup-status"></p>
    <section id="popup-auth" hidden>
      <button id="login-button"></button>
      <p id="login-error"></p>
    </section>
    <div id="popup-projects" hidden>
      <section id="popup-account">
        <span id="popup-email">—</span>
        <button id="logout-button"></button>
      </section>
      <section id="popup-recent-section" hidden><ul id="popup-recent"></ul></section>
      <form id="popup-create-form"><input id="popup-create-title" /></form>
      <p id="popup-create-error"></p>
      <form id="popup-open-form"><input id="popup-open-id" /></form>
      <p id="popup-open-error"></p>
      <div id="popup-open-guidance" hidden></div>
    </div>
    <button id="open-options"></button>
  `;
  return doc;
}

/** 403（未許可）を返す fetch 応答。drive.file スコープの未選択シートを模す */
function accessDeniedResponse(status = 403): Response {
  return {
    ok: false,
    status,
    json: async () => ({ error: { message: 'The caller does not have permission' } }),
    text: async () => JSON.stringify({ error: { message: 'The caller does not have permission' } }),
  } as Response;
}

function guidance(doc: Document): HTMLElement {
  return doc.getElementById('popup-open-guidance') as HTMLElement;
}

function guidanceButton(doc: Document, label: string): HTMLButtonElement | undefined {
  return Array.from(guidance(doc).querySelectorAll('button')).find(
    (btn) => btn.textContent === label
  );
}

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response;
}

interface TestPopupDeps extends PopupDeps {
  isAuthenticated: jest.Mock<Promise<boolean>, []>;
  signIn: jest.Mock<Promise<boolean>, []>;
  signOut: jest.Mock<Promise<void>, []>;
  openAppTab: jest.Mock<void, []>;
  openOptions: jest.Mock<void, []>;
  requestPickerGrant: jest.Mock<Promise<PickerGrantResult>, [string]>;
}

function makeDeps(
  initialStore: Record<string, unknown> = {},
  opts: { authed?: boolean } = {}
): { deps: TestPopupDeps; data: Record<string, unknown>; fetchMock: jest.Mock } {
  // 既存テストは API キー未設定による Options 誘導を意識していないため、
  // 既定では Gemini キー設定済み扱いにして openAppTab が呼ばれる流れをそのまま検証する。
  const data: Record<string, unknown> = { [STORAGE_KEY_GEMINI]: 'g-key', ...initialStore };
  const fetchMock = jest.fn();
  const deps: TestPopupDeps = {
    openAppTab: jest.fn(),
    openOptions: jest.fn(),
    isAuthenticated: jest.fn().mockResolvedValue(opts.authed ?? true),
    signIn: jest.fn().mockResolvedValue(true),
    signOut: jest.fn().mockResolvedValue(undefined),
    requestPickerGrant: jest.fn().mockResolvedValue({ status: 'granted' }),
    runtime: {
      google: {
        fetch: fetchMock as unknown as typeof fetch,
        getAccessToken: jest.fn().mockResolvedValue('t'),
      },
      profile: {
        getProfileUserInfo: jest.fn().mockResolvedValue({ email: 'me@x', id: 'u' }),
      },
      store: {
        read: async <T>(key: string) => data[key] as T | undefined,
        write: async (items) => {
          Object.assign(data, items);
        },
      },
    },
  };
  return { deps, data, fetchMock };
}

async function flushAsync(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

test('保存言語で起動し、他ページの変更で動的表示を更新して入力と選択を保持する', async () => {
  const originalChrome = globalThis.chrome;
  const listeners = new Set<(changes: Record<string, chrome.storage.StorageChange>, area: string) => void>();
  const removeListener = jest.fn((listener) => listeners.delete(listener));
  globalThis.chrome = {
    storage: {
      local: { get: jest.fn(async () => ({ uiLanguage: 'en' })) },
      onChanged: {
        addListener: (listener: (changes: Record<string, chrome.storage.StorageChange>, area: string) => void) => listeners.add(listener),
        removeListener,
      },
    },
  } as unknown as typeof chrome;
  document.documentElement.innerHTML = readFileSync(`${__dirname}/popup.html`, 'utf8');
  document.getElementById('popup-build-date')!.remove();
  const { deps, fetchMock } = makeDeps({
    recentProjects: [{ projectId: 'project-123', spreadsheetId: 'sheet', title: 'My project' }],
  });
  deps.runtime.profile.getProfileUserInfo = jest.fn().mockResolvedValue({ email: '', id: '' });
  fetchMock.mockResolvedValue(accessDeniedResponse());
  try {
    setUiLanguage('ja');
    const initialText = document.documentElement.textContent!.replace(/\s+/g, ' ').trim();
    localizeDom(document);
    expect(document.documentElement.textContent!.replace(/\s+/g, ' ').trim()).toBe(initialText);
    for (const element of Array.from(document.querySelectorAll('[data-i18n]'))) {
      expect(element.children).toHaveLength(0);
    }
    await startPopup(document, deps);
    expect(chrome.storage.local.get).toHaveBeenCalledWith('uiLanguage');
    expect(document.documentElement.lang).toBe('en');
    expect(document.querySelector('[data-i18n="popup.openById"]')!.textContent).toBe('Open by spreadsheet ID');
    expect(document.querySelector('#popup-email')!.textContent).toBe('(Unknown)');
    expect(document.querySelector('#popup-status')!.textContent).toBe('Choose a recent project or create a new one.');
    const titleInput = document.querySelector<HTMLInputElement>('#popup-create-title')!;
    const idInput = document.querySelector<HTMLInputElement>('#popup-open-id')!;
    titleInput.value = 'Draft title';
    idInput.value = 'shared-sheet';
    idInput.setSelectionRange(1, 4);
    document.querySelector<HTMLFormElement>('#popup-open-form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await flushAsync();
    expect(guidance(document).textContent).toContain('Grant access through Google');
    for (const listener of listeners) listener({ uiLanguage: { newValue: 'ja' } }, 'local');
    expect(document.documentElement.lang).toBe('ja');
    expect(document.querySelector('#popup-email')!.textContent).toBe('(不明)');
    expect(guidance(document).textContent).toContain('Google で許可する');
    expect(titleInput.value).toBe('Draft title');
    expect(idInput.value).toBe('shared-sheet');
    expect([idInput.selectionStart, idInput.selectionEnd]).toEqual([1, 4]);
    expect(document.querySelector('#popup-recent button')!.textContent).toBe('My project — project-');
    deps.requestPickerGrant.mockResolvedValue({ status: 'cancelled' });
    guidanceButton(document, 'Google で許可する')!.click();
    await flushAsync();
    expect(guidance(document).textContent).toContain('許可がキャンセルされました。');
    for (const listener of listeners) listener({ uiLanguage: { newValue: 'en' } }, 'local');
    expect(guidance(document).textContent).toContain('Access request cancelled.');
    expect(guidance(document).textContent).toContain('Error details:');
    expect(document.title).toBe('SR Query Builder Plugin');
    window.dispatchEvent(new Event('pagehide'));
    expect(removeListener).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(0);
    setUiLanguage('ja');
    expect(document.documentElement.lang).toBe('en');
  } finally {
    window.dispatchEvent(new Event('pagehide'));
    globalThis.chrome = originalChrome;
    setUiLanguage('ja');
    document.body.innerHTML = '';
  }
});

describe('startPopup / 選択モデルの API キー', () => {
  test('保存済みの Opus 5.5 は 5.6 としてキーを解決する', async () => {
    const doc = buildDocument();
    const { deps } = makeDeps({
      [STORAGE_KEY_LLM_MODEL]: 'claude-opus-5-5', [STORAGE_KEY_ANTHROPIC]: 'a',
      recentProjects: [{ projectId: 'p', spreadsheetId: 's', driveFolderId: 'd', title: 'A' }],
    });
    const resolve = jest.spyOn(registry, 'resolveEffectiveModel');
    try {
      await startPopup(doc, deps);
      doc.querySelector<HTMLButtonElement>('#popup-recent button')!.click();
      await flushAsync();
      expect(resolve).toHaveReturnedWith('claude-opus-5-6');
      expect(deps.openAppTab).toHaveBeenCalledTimes(1);
    } finally { resolve.mockRestore(); }
  });

  test.each([
    [undefined, 'a', undefined, undefined, 'Anthropic', 'a'],
    [undefined, 'a', 'g', undefined, 'Anthropic', 'a'],
    [undefined, undefined, 'g', undefined, 'Gemini', 'g'],
    [undefined, undefined, undefined, undefined, 'Anthropic', null],
    [undefined, undefined, undefined, 'or', 'Anthropic', null],
    ['gemini-3.5-flash', 'a', 'g', 'or', 'Gemini', 'g'],
    ['gemini-3.5-flash', 'a', undefined, 'or', 'Gemini', null],
    ['qwen/qwen3-235b-a22b-2507', 'a', 'g', 'or', 'OpenRouter', 'or'],
    ['qwen/qwen3-235b-a22b-2507', 'a', 'g', undefined, 'OpenRouter', null],
    ['claude-sonnet-5-5', 'a', 'g', 'or', 'Anthropic', 'a'],
    ['claude-sonnet-5-5', undefined, 'g', 'or', 'Anthropic', null],
  ])('保存モデル=%s Anthropic=%s Gemini=%s OpenRouter=%s', async (
    savedModel, anthropic, gemini, openrouter, providerName, apiKey
  ) => {
    const doc = buildDocument();
    const { deps, data } = makeDeps({
      [STORAGE_KEY_LLM_MODEL]: savedModel,
      [STORAGE_KEY_ANTHROPIC]: anthropic,
      [STORAGE_KEY_GEMINI]: gemini,
      [STORAGE_KEY_OPENROUTER]: openrouter,
      recentProjects: [
        { projectId: 'p', spreadsheetId: 's', driveFolderId: 'd', title: 'A' },
      ],
    });
    await startPopup(doc, deps);
    doc.querySelector<HTMLButtonElement>('#popup-recent button')!.click();
    await flushAsync();
    if (apiKey !== null) {
      expect(deps.openAppTab).toHaveBeenCalledTimes(1);
      expect(deps.openOptions).not.toHaveBeenCalled();
      expect(data[STORAGE_KEY_PENDING_APP_TAB]).toBeUndefined();
    } else {
      expect(deps.openAppTab).not.toHaveBeenCalled();
      expect(deps.openOptions).toHaveBeenCalledTimes(1);
      expect(data[STORAGE_KEY_PENDING_APP_TAB]).toBe('1');
      expect(doc.getElementById('popup-status')?.textContent).toBe(
        `${providerName} APIキーが未設定です。設定画面で入力すると、保存後にトップ画面に戻ります。`
      );
    }
  });
});

describe('startPopup / 未ログイン', () => {
  test('未ログイン時はログイン画面を表示し、プロジェクト選択は隠す', async () => {
    const doc = buildDocument();
    const { deps } = makeDeps({}, { authed: false });
    await startPopup(doc, deps);
    expect((doc.getElementById('popup-auth') as HTMLElement).hidden).toBe(false);
    expect((doc.getElementById('popup-projects') as HTMLElement).hidden).toBe(true);
    expect(doc.getElementById('popup-status')?.textContent).toContain('ログイン');
  });

  test('ログインボタンを押すと signIn が呼ばれ、成功時はプロジェクト画面に切り替わる', async () => {
    const doc = buildDocument();
    const { deps } = makeDeps({}, { authed: false });
    await startPopup(doc, deps);
    // signIn 成功後の 2 回目 isAuthenticated は true
    deps.isAuthenticated.mockResolvedValue(true);
    (doc.getElementById('login-button') as HTMLButtonElement).click();
    await flushAsync();
    await flushAsync();
    expect(deps.signIn).toHaveBeenCalledTimes(1);
    expect((doc.getElementById('popup-auth') as HTMLElement).hidden).toBe(true);
    expect((doc.getElementById('popup-projects') as HTMLElement).hidden).toBe(false);
  });

  test('signIn が失敗すればエラー文を表示してボタンは再び押せる', async () => {
    const doc = buildDocument();
    const { deps } = makeDeps({}, { authed: false });
    deps.signIn.mockResolvedValue(false);
    await startPopup(doc, deps);
    const btn = doc.getElementById('login-button') as HTMLButtonElement;
    btn.click();
    await flushAsync();
    await flushAsync();
    expect(doc.getElementById('login-error')?.textContent).toContain('失敗');
    expect(btn.disabled).toBe(false);
  });
});

describe('startPopup / ログイン済', () => {
  test('履歴が無ければ recent セクションは hidden のまま、案内文は新規作成を促す', async () => {
    const doc = buildDocument();
    const { deps } = makeDeps();
    await startPopup(doc, deps);
    expect((doc.getElementById('popup-recent-section') as HTMLElement).hidden).toBe(true);
    expect(doc.getElementById('popup-status')?.textContent).toContain('作成');
  });

  test('履歴があればリストを表示し、クリックで currentProject 更新 + メインビュータブを開く', async () => {
    const doc = buildDocument();
    const { deps, data } = makeDeps({
      recentProjects: [
        { projectId: 'p-aaa', spreadsheetId: 's-aaa', driveFolderId: 'd', title: 'A' },
        { projectId: 'p-bbb', spreadsheetId: 's-bbb', driveFolderId: 'd', title: 'B' },
      ],
    });
    await startPopup(doc, deps);
    const section = doc.getElementById('popup-recent-section') as HTMLElement;
    expect(section.hidden).toBe(false);
    const buttons = doc.querySelectorAll<HTMLButtonElement>('#popup-recent button');
    expect(buttons.length).toBe(2);
    buttons[1]!.click();
    await flushAsync();
    await flushAsync();
    expect((data['currentProject'] as { projectId?: string } | undefined)?.projectId).toBe(
      'p-bbb'
    );
    expect(deps.openAppTab).toHaveBeenCalledTimes(1);
  });

  test('新規作成成功後は自動でメインビューを開く', async () => {
    const doc = buildDocument();
    const { deps, fetchMock, data } = makeDeps();
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      if (url.startsWith('https://www.googleapis.com/drive/v3/files') && init.method === 'POST') {
        const body = JSON.parse(init.body as string) as { name: string };
        return jsonResponse({ id: `F-${body.name}`, webViewLink: '' });
      }
      if (url === 'https://sheets.googleapis.com/v4/spreadsheets') {
        return jsonResponse({ spreadsheetId: 'SHEET-1', spreadsheetUrl: '' });
      }
      return jsonResponse({});
    });
    await startPopup(doc, deps);
    const titleInput = doc.getElementById('popup-create-title') as HTMLInputElement;
    titleInput.value = 'New Project';
    (doc.getElementById('popup-create-form') as HTMLFormElement).dispatchEvent(
      new Event('submit', { cancelable: true })
    );
    await flushAsync();
    await flushAsync();
    expect((data['currentProject'] as { title?: string } | undefined)?.title).toBe('New Project');
    expect(deps.openAppTab).toHaveBeenCalledTimes(1);
    expect(titleInput.value).toBe('');
  });

  test('新規作成のエラーは popup-create-error に表示され、メインビューは開かない', async () => {
    const doc = buildDocument();
    const { deps } = makeDeps();
    await startPopup(doc, deps);
    (doc.getElementById('popup-create-form') as HTMLFormElement).dispatchEvent(
      new Event('submit', { cancelable: true })
    );
    await flushAsync();
    expect(doc.getElementById('popup-create-error')?.textContent).toContain('必須');
    expect(deps.openAppTab).not.toHaveBeenCalled();
  });

  test('Error 以外の例外も String 化されて表示される', async () => {
    const doc = buildDocument();
    const { deps, fetchMock } = makeDeps();
    fetchMock.mockRejectedValue('rare-non-error');
    await startPopup(doc, deps);
    const idInput = doc.getElementById('popup-open-id') as HTMLInputElement;
    idInput.value = 'sid';
    (doc.getElementById('popup-open-form') as HTMLFormElement).dispatchEvent(
      new Event('submit', { cancelable: true })
    );
    await flushAsync();
    await flushAsync();
    expect(doc.getElementById('popup-open-error')?.textContent).toContain('rare-non-error');
    expect(deps.openAppTab).not.toHaveBeenCalled();
  });

  test('既存を開くフォームで loadExistingProject が呼ばれ、自動でメインビューを開く', async () => {
    const doc = buildDocument();
    const { deps, data, fetchMock } = makeDeps();
    fetchMock.mockResolvedValue(
      jsonResponse({
        values: [
          [...SHEET_HEADERS.Meta],
          ['pid', 'タイトル', 'sid', 'did', '1.0', '2026-04-19T00:00:00.000Z', 'me@x'],
        ],
      })
    );
    await startPopup(doc, deps);
    const idInput = doc.getElementById('popup-open-id') as HTMLInputElement;
    idInput.value = 'sid';
    (doc.getElementById('popup-open-form') as HTMLFormElement).dispatchEvent(
      new Event('submit', { cancelable: true })
    );
    await flushAsync();
    await flushAsync();
    expect((data['currentProject'] as { spreadsheetId?: string } | undefined)?.spreadsheetId).toBe(
      'sid'
    );
    expect(deps.openAppTab).toHaveBeenCalledTimes(1);
    expect(idInput.value).toBe('');
  });

  test('既存読み込みのエラーは popup-open-error に表示される', async () => {
    const doc = buildDocument();
    const { deps, fetchMock } = makeDeps();
    fetchMock.mockResolvedValue(jsonResponse({ values: [] }));
    await startPopup(doc, deps);
    const idInput = doc.getElementById('popup-open-id') as HTMLInputElement;
    idInput.value = 'sid';
    (doc.getElementById('popup-open-form') as HTMLFormElement).dispatchEvent(
      new Event('submit', { cancelable: true })
    );
    await flushAsync();
    await flushAsync();
    expect(doc.getElementById('popup-open-error')?.textContent).toContain('Meta');
    expect(deps.openAppTab).not.toHaveBeenCalled();
  });

  test('403 のときはエラー文言ではなく Picker 許可導線を出す', async () => {
    const doc = buildDocument();
    const { deps, fetchMock } = makeDeps();
    fetchMock.mockResolvedValue(accessDeniedResponse(403));
    await startPopup(doc, deps);
    const idInput = doc.getElementById('popup-open-id') as HTMLInputElement;
    idInput.value = 'shared-sid';
    (doc.getElementById('popup-open-form') as HTMLFormElement).dispatchEvent(
      new Event('submit', { cancelable: true })
    );
    await flushAsync();
    await flushAsync();

    expect(guidance(doc).hidden).toBe(false);
    expect(guidance(doc).textContent).toContain('Google での許可が必要です');
    // 403/404 は削除済み・ID 誤りでも返るため、Picker 未選択と断定しない
    expect(guidance(doc).textContent).toContain('削除されている');
    // 実際に返ってきた API エラーも機械的な補足として出す（ID 打ち間違いなどに気づけるように）
    expect(guidance(doc).textContent).toContain('HTTP 403');
    expect(guidance(doc).textContent).toContain('The caller does not have permission');
    expect(doc.getElementById('popup-open-error')?.textContent).toBe('');
    expect(deps.openAppTab).not.toHaveBeenCalled();
    // 入力値は消さない（再試行に使うため）
    expect(idInput.value).toBe('shared-sid');
  });

  test('404 でも同じ導線を出す（drive.file では未選択が 404 になりうる）', async () => {
    const doc = buildDocument();
    const { deps, fetchMock } = makeDeps();
    fetchMock.mockResolvedValue(accessDeniedResponse(404));
    await startPopup(doc, deps);
    (doc.getElementById('popup-open-id') as HTMLInputElement).value = 'shared-sid';
    (doc.getElementById('popup-open-form') as HTMLFormElement).dispatchEvent(
      new Event('submit', { cancelable: true })
    );
    await flushAsync();
    await flushAsync();
    expect(guidance(doc).hidden).toBe(false);
  });

  test('許可ボタンで背景へ依頼し、結果を表示する', async () => {
    const doc = buildDocument();
    const { deps, fetchMock } = makeDeps();
    fetchMock.mockResolvedValue(accessDeniedResponse(403));
    deps.requestPickerGrant.mockResolvedValue({ status: 'cancelled' });
    await startPopup(doc, deps);
    (doc.getElementById('popup-open-id') as HTMLInputElement).value = 'shared-sid';
    (doc.getElementById('popup-open-form') as HTMLFormElement).dispatchEvent(
      new Event('submit', { cancelable: true })
    );
    await flushAsync();
    await flushAsync();

    guidanceButton(doc, 'Google で許可する')?.click();
    await flushAsync();

    expect(deps.requestPickerGrant).toHaveBeenCalledWith('shared-sid');
    expect(guidance(doc).textContent).toContain('キャンセル');
  });

  test('許可の失敗理由は導線内に表示する', async () => {
    const doc = buildDocument();
    const { deps, fetchMock } = makeDeps();
    fetchMock.mockResolvedValue(accessDeniedResponse(403));
    deps.requestPickerGrant.mockResolvedValue({ status: 'failed', message: '一致していません' });
    await startPopup(doc, deps);
    (doc.getElementById('popup-open-id') as HTMLInputElement).value = 'shared-sid';
    (doc.getElementById('popup-open-form') as HTMLFormElement).dispatchEvent(
      new Event('submit', { cancelable: true })
    );
    await flushAsync();
    await flushAsync();

    guidanceButton(doc, 'Google で許可する')?.click();
    await flushAsync();
    expect(guidance(doc).textContent).toContain('一致していません');
  });

  test('許可依頼そのものが失敗しても導線は壊れない', async () => {
    const doc = buildDocument();
    const { deps, fetchMock } = makeDeps();
    fetchMock.mockResolvedValue(accessDeniedResponse(403));
    deps.requestPickerGrant.mockRejectedValue(new Error('receiving end does not exist'));
    await startPopup(doc, deps);
    (doc.getElementById('popup-open-id') as HTMLInputElement).value = 'shared-sid';
    (doc.getElementById('popup-open-form') as HTMLFormElement).dispatchEvent(
      new Event('submit', { cancelable: true })
    );
    await flushAsync();
    await flushAsync();

    const grantBtn = guidanceButton(doc, 'Google で許可する');
    grantBtn?.click();
    await flushAsync();
    expect(guidance(doc).textContent).toContain('receiving end does not exist');
    expect(grantBtn?.disabled).toBe(false);
  });

  test('許可ボタンを押した後に再試行で導線を畳み直しても、遅れて届いた結果は握り潰されない', async () => {
    const doc = buildDocument();
    const { deps, fetchMock } = makeDeps();
    fetchMock.mockResolvedValue(accessDeniedResponse(403));
    let resolveGrant: (result: PickerGrantResult) => void = () => undefined;
    deps.requestPickerGrant.mockReturnValue(
      new Promise<PickerGrantResult>((resolve) => {
        resolveGrant = resolve;
      })
    );
    await startPopup(doc, deps);
    (doc.getElementById('popup-open-id') as HTMLInputElement).value = 'shared-sid';
    (doc.getElementById('popup-open-form') as HTMLFormElement).dispatchEvent(
      new Event('submit', { cancelable: true })
    );
    await flushAsync();
    await flushAsync();

    // 許可ボタンを押す（この時点では requestPickerGrant はまだ解決しない）
    guidanceButton(doc, 'Google で許可する')?.click();
    await flushAsync();

    // その状態で「再試行」を押す。openById → clearPickerGuidance が走り、
    // 直前の status/grantBtn は文書から切り離される（まだ 403 のままなので導線は作り直される）
    guidanceButton(doc, '再試行')?.click();
    await flushAsync();
    await flushAsync();
    expect(guidance(doc).hidden).toBe(false);

    // 遅れて元の許可依頼が解決する。status/grantBtn は既に切り離されているが、
    // 結果はどこにも書かれないまま消えてはいけない
    resolveGrant({ status: 'granted' });
    await flushAsync();

    const combinedText =
      (guidance(doc).textContent ?? '') + (doc.getElementById('popup-open-error')?.textContent ?? '');
    expect(combinedText).toContain('許可しました');
  });

  test('再試行が成功すればメインビューを開き、導線は消える', async () => {
    const doc = buildDocument();
    const { deps, fetchMock } = makeDeps();
    fetchMock.mockResolvedValue(accessDeniedResponse(403));
    await startPopup(doc, deps);
    (doc.getElementById('popup-open-id') as HTMLInputElement).value = 'sid';
    (doc.getElementById('popup-open-form') as HTMLFormElement).dispatchEvent(
      new Event('submit', { cancelable: true })
    );
    await flushAsync();
    await flushAsync();
    expect(guidance(doc).hidden).toBe(false);

    // Picker で許可された後の状態を模す
    fetchMock.mockResolvedValue(
      jsonResponse({
        values: [
          [...SHEET_HEADERS.Meta],
          ['pid', 'タイトル', 'sid', 'did', '1.0', '2026-04-19T00:00:00.000Z', 'me@x'],
        ],
      })
    );
    guidanceButton(doc, '再試行')?.click();
    await flushAsync();
    await flushAsync();

    expect(deps.openAppTab).toHaveBeenCalledTimes(1);
    expect(guidance(doc).hidden).toBe(true);
  });

  test('403 以外のエラーでは導線を出さない', async () => {
    const doc = buildDocument();
    const { deps, fetchMock } = makeDeps();
    fetchMock.mockResolvedValue(accessDeniedResponse(500));
    await startPopup(doc, deps);
    (doc.getElementById('popup-open-id') as HTMLInputElement).value = 'sid';
    (doc.getElementById('popup-open-form') as HTMLFormElement).dispatchEvent(
      new Event('submit', { cancelable: true })
    );
    await flushAsync();
    await flushAsync();
    expect(guidance(doc).hidden).toBe(true);
    expect(doc.getElementById('popup-open-error')?.textContent).toContain('500');
  });

  test('open-options をクリックすると openOptions が呼ばれる', async () => {
    const doc = buildDocument();
    const { deps } = makeDeps();
    await startPopup(doc, deps);
    (doc.getElementById('open-options') as HTMLButtonElement).click();
    expect(deps.openOptions).toHaveBeenCalledTimes(1);
  });

  test('ログイン中のメールを popup-email に表示する', async () => {
    const doc = buildDocument();
    const { deps } = makeDeps();
    await startPopup(doc, deps);
    expect(doc.getElementById('popup-email')?.textContent).toBe('me@x');
  });

  test('プロフィール取得に失敗しても email 欄は (不明) に置き換わるだけ', async () => {
    const doc = buildDocument();
    const { deps } = makeDeps();
    (deps.runtime.profile.getProfileUserInfo as jest.Mock).mockRejectedValue(
      new Error('boom')
    );
    await startPopup(doc, deps);
    expect(doc.getElementById('popup-email')?.textContent).toBe('(不明)');
  });

  test('ログアウトボタンで signOut → 未ログイン画面に切り替わる', async () => {
    const doc = buildDocument();
    const { deps } = makeDeps();
    await startPopup(doc, deps);
    // signOut 後の 2 回目 isAuthenticated は false
    deps.isAuthenticated.mockResolvedValue(false);
    (doc.getElementById('logout-button') as HTMLButtonElement).click();
    await flushAsync();
    await flushAsync();
    expect(deps.signOut).toHaveBeenCalledTimes(1);
    expect((doc.getElementById('popup-auth') as HTMLElement).hidden).toBe(false);
    expect((doc.getElementById('popup-projects') as HTMLElement).hidden).toBe(true);
  });

  test('signOut が throw してもボタンは再び押せる', async () => {
    const doc = buildDocument();
    const { deps } = makeDeps();
    deps.signOut.mockRejectedValue(new Error('boom'));
    await startPopup(doc, deps);
    const btn = doc.getElementById('logout-button') as HTMLButtonElement;
    btn.click();
    await flushAsync();
    await flushAsync();
    expect(btn.disabled).toBe(false);
  });

  test('モデル未保存・キー未設定で recent を開くと Options へ誘導し、pending フラグを立てる', async () => {
    const doc = buildDocument();
    const { deps, data } = makeDeps({
      [STORAGE_KEY_GEMINI]: '',
      recentProjects: [
        { projectId: 'p-aaa', spreadsheetId: 's-aaa', driveFolderId: 'd', title: 'A' },
      ],
    });
    await startPopup(doc, deps);
    const btn = doc.querySelector<HTMLButtonElement>('#popup-recent button');
    btn!.click();
    await flushAsync();
    await flushAsync();
    expect(deps.openAppTab).not.toHaveBeenCalled();
    expect(deps.openOptions).toHaveBeenCalledTimes(1);
    expect(data[STORAGE_KEY_PENDING_APP_TAB]).toBe('1');
    expect(doc.getElementById('popup-status')?.textContent).toBe(
      'Anthropic APIキーが未設定です。設定画面で入力すると、保存後にトップ画面に戻ります。'
    );
  });

  test('モデル未保存・キー未設定で新規作成すると Options に誘導し、pending フラグを立てる', async () => {
    const doc = buildDocument();
    const { deps, fetchMock, data } = makeDeps({ [STORAGE_KEY_GEMINI]: '' });
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      if (url.startsWith('https://www.googleapis.com/drive/v3/files') && init.method === 'POST') {
        const body = JSON.parse(init.body as string) as { name: string };
        return jsonResponse({ id: `F-${body.name}`, webViewLink: '' });
      }
      if (url === 'https://sheets.googleapis.com/v4/spreadsheets') {
        return jsonResponse({ spreadsheetId: 'SHEET-1', spreadsheetUrl: '' });
      }
      return jsonResponse({});
    });
    await startPopup(doc, deps);
    (doc.getElementById('popup-create-title') as HTMLInputElement).value = 'T';
    (doc.getElementById('popup-create-form') as HTMLFormElement).dispatchEvent(
      new Event('submit', { cancelable: true })
    );
    await flushAsync();
    await flushAsync();
    expect(deps.openAppTab).not.toHaveBeenCalled();
    expect(deps.openOptions).toHaveBeenCalledTimes(1);
    expect(data[STORAGE_KEY_PENDING_APP_TAB]).toBe('1');
  });

  test('モデル未保存・キー未設定で既存スプレッドシートを開くと Options に誘導する', async () => {
    const doc = buildDocument();
    const { deps, data, fetchMock } = makeDeps({ [STORAGE_KEY_GEMINI]: '' });
    fetchMock.mockResolvedValue(
      jsonResponse({
        values: [
          [...SHEET_HEADERS.Meta],
          ['pid', 'タイトル', 'sid', 'did', '1.0', '2026-04-19T00:00:00.000Z', 'me@x'],
        ],
      })
    );
    await startPopup(doc, deps);
    (doc.getElementById('popup-open-id') as HTMLInputElement).value = 'sid';
    (doc.getElementById('popup-open-form') as HTMLFormElement).dispatchEvent(
      new Event('submit', { cancelable: true })
    );
    await flushAsync();
    await flushAsync();
    expect(deps.openAppTab).not.toHaveBeenCalled();
    expect(deps.openOptions).toHaveBeenCalledTimes(1);
    expect(data[STORAGE_KEY_PENDING_APP_TAB]).toBe('1');
  });

  test('DOM 要素が一部欠けていても例外にならない', async () => {
    const doc = document.implementation.createHTMLDocument('empty');
    doc.body.innerHTML = '<p id="popup-status"></p>';
    const { deps } = makeDeps();
    await expect(startPopup(doc, deps)).resolves.toBeUndefined();
  });

  test('フォームはあるがエラー表示要素が無くても例外にならない', async () => {
    const doc = document.implementation.createHTMLDocument('partial');
    doc.body.innerHTML = `
      <p id="popup-status"></p>
      <section id="popup-auth" hidden></section>
      <div id="popup-projects">
        <form id="popup-create-form"><input id="popup-create-title" /></form>
        <form id="popup-open-form"><input id="popup-open-id" /></form>
      </div>
    `;
    const { deps } = makeDeps();
    await startPopup(doc, deps);
    const createForm = doc.getElementById('popup-create-form') as HTMLFormElement;
    expect(() =>
      createForm.dispatchEvent(new Event('submit', { cancelable: true }))
    ).not.toThrow();
    await flushAsync();
  });

  test('許可導線の置き場が無い DOM では、理由をエラー欄に出して終わる', async () => {
    const doc = document.implementation.createHTMLDocument('partial');
    doc.body.innerHTML = `
      <p id="popup-status"></p>
      <section id="popup-auth" hidden></section>
      <div id="popup-projects">
        <form id="popup-open-form"><input id="popup-open-id" /></form>
        <p id="popup-open-error"></p>
      </div>
    `;
    const { deps, fetchMock } = makeDeps();
    fetchMock.mockResolvedValue(accessDeniedResponse(403));
    await startPopup(doc, deps);
    (doc.getElementById('popup-open-id') as HTMLInputElement).value = 'sid';
    (doc.getElementById('popup-open-form') as HTMLFormElement).dispatchEvent(
      new Event('submit', { cancelable: true })
    );
    await flushAsync();
    await flushAsync();
    expect(doc.getElementById('popup-open-error')?.textContent).toContain('許可');
  });
});

describe('createChromePopupDeps', () => {
  test('chrome API ラッパとして各機能を返す', async () => {
    const tabsCreate = jest.fn();
    const getURL = jest.fn((p: string) => `chrome-extension://x/${p}`);
    const openOptionsPage = jest.fn();
    const getAuthToken = jest.fn(
      (_o: { interactive: boolean }, cb: (t: string | undefined) => void) => cb('TOK')
    );
    (globalThis as unknown as { chrome: typeof chrome }).chrome = {
      tabs: { create: tabsCreate },
      runtime: { getURL, openOptionsPage, lastError: undefined },
      identity: {
        getAuthToken,
        removeCachedAuthToken: (_o: unknown, cb: () => void) => cb(),
        getProfileUserInfo: (_o: unknown, cb: (i: { email: string; id: string }) => void) =>
          cb({ email: 'me@x', id: 'u' }),
      },
      storage: {
        local: {
          get: jest.fn().mockResolvedValue({}),
          set: jest.fn().mockResolvedValue(undefined),
          remove: jest.fn().mockResolvedValue(undefined),
        },
      },
    } as unknown as typeof chrome;
    const deps = createChromePopupDeps();
    deps.openAppTab();
    expect(getURL).toHaveBeenCalledWith('app/app.html');
    expect(tabsCreate).toHaveBeenCalled();
    tabsCreate.mockClear();
    deps.openOptions();
    expect(tabsCreate).toHaveBeenCalledWith(
      expect.objectContaining({ url: expect.stringContaining('#/settings') })
    );
    expect(await deps.isAuthenticated()).toBe(true);
    expect(getAuthToken).toHaveBeenLastCalledWith({ interactive: false }, expect.any(Function));
    expect(await deps.signIn()).toBe(true);
    expect(getAuthToken).toHaveBeenLastCalledWith({ interactive: true }, expect.any(Function));
  });

  test('requestPickerGrant は背景 service worker へメッセージを投げる', async () => {
    const sendMessage = jest.fn().mockResolvedValue({ status: 'granted' });
    (globalThis as unknown as { chrome: typeof chrome }).chrome = {
      tabs: { create: jest.fn() },
      runtime: { getURL: (p: string) => p, sendMessage, lastError: undefined },
      identity: {
        getAuthToken: (_o: unknown, cb: (t: string) => void) => cb('TOK'),
        removeCachedAuthToken: (_o: unknown, cb: () => void) => cb(),
        getProfileUserInfo: (_o: unknown, cb: (i: { email: string; id: string }) => void) =>
          cb({ email: 'me@x', id: 'u' }),
      },
      storage: {
        local: {
          get: jest.fn().mockResolvedValue({}),
          set: jest.fn().mockResolvedValue(undefined),
          remove: jest.fn().mockResolvedValue(undefined),
        },
      },
    } as unknown as typeof chrome;
    const deps = createChromePopupDeps();
    await expect(deps.requestPickerGrant('sid')).resolves.toEqual({ status: 'granted' });
    expect(sendMessage).toHaveBeenCalledWith({
      type: PICKER_GRANT_MESSAGE,
      spreadsheetId: 'sid',
    });
  });

  test('signOut はキャッシュトークンを除去し、storage.local から currentProject / recentProjects を削除する', async () => {
    const removeCached = jest.fn((_o: unknown, cb: () => void) => cb());
    const storageRemove = jest.fn().mockResolvedValue(undefined);
    (globalThis as unknown as { chrome: typeof chrome }).chrome = {
      tabs: { create: jest.fn() },
      runtime: { getURL: (p: string) => p, openOptionsPage: jest.fn(), lastError: undefined },
      identity: {
        getAuthToken: (_o: unknown, cb: (t: string) => void) => cb('TOK'),
        removeCachedAuthToken: removeCached,
        getProfileUserInfo: (_o: unknown, cb: (i: { email: string; id: string }) => void) =>
          cb({ email: '', id: '' }),
      },
      storage: {
        local: {
          get: jest.fn().mockResolvedValue({}),
          set: jest.fn().mockResolvedValue(undefined),
          remove: storageRemove,
        },
      },
    } as unknown as typeof chrome;
    const deps = createChromePopupDeps();
    await deps.signOut();
    expect(removeCached).toHaveBeenCalledWith({ token: 'TOK' }, expect.any(Function));
    expect(storageRemove).toHaveBeenCalledWith(['currentProject', 'recentProjects']);
  });

  test('signOut は既にトークンが無くても storage クリアだけは実行する', async () => {
    const storageRemove = jest.fn().mockResolvedValue(undefined);
    (globalThis as unknown as { chrome: typeof chrome }).chrome = {
      tabs: { create: jest.fn() },
      runtime: { getURL: (p: string) => p, openOptionsPage: jest.fn(), lastError: undefined },
      identity: {
        getAuthToken: (_o: unknown, cb: (t: string | undefined) => void) => cb(undefined),
        removeCachedAuthToken: (_o: unknown, cb: () => void) => cb(),
        getProfileUserInfo: (_o: unknown, cb: (i: { email: string; id: string }) => void) =>
          cb({ email: '', id: '' }),
      },
      storage: {
        local: {
          get: jest.fn().mockResolvedValue({}),
          set: jest.fn().mockResolvedValue(undefined),
          remove: storageRemove,
        },
      },
    } as unknown as typeof chrome;
    const deps = createChromePopupDeps();
    await deps.signOut();
    expect(storageRemove).toHaveBeenCalledWith(['currentProject', 'recentProjects']);
  });

  test('getAuthToken がエラーを返せば isAuthenticated / signIn は false', async () => {
    const getAuthToken = jest.fn(
      (_o: { interactive: boolean }, cb: (t: string | undefined) => void) => cb(undefined)
    );
    (globalThis as unknown as { chrome: typeof chrome }).chrome = {
      tabs: { create: jest.fn() },
      runtime: { getURL: (p: string) => p, openOptionsPage: jest.fn(), lastError: undefined },
      identity: {
        getAuthToken,
        removeCachedAuthToken: (_o: unknown, cb: () => void) => cb(),
        getProfileUserInfo: (_o: unknown, cb: (i: { email: string; id: string }) => void) =>
          cb({ email: '', id: '' }),
      },
      storage: {
        local: {
          get: jest.fn().mockResolvedValue({}),
          set: jest.fn().mockResolvedValue(undefined),
          remove: jest.fn().mockResolvedValue(undefined),
        },
      },
    } as unknown as typeof chrome;
    const deps = createChromePopupDeps();
    await expect(deps.isAuthenticated()).resolves.toBe(false);
    await expect(deps.signIn()).resolves.toBe(false);
  });
});
