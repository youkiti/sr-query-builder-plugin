import type { ExportResult, ValidationSummary } from '@/app/services';
import { setUiLanguage } from '@/lib/i18n';
import { INITIAL_STATE, type AppState } from '../store';
import { buildValidationWarning, createExportView } from './exportView';

function buildContainer(): HTMLElement {
  const doc = document.implementation.createHTMLDocument('test');
  const div = doc.createElement('div');
  doc.body.appendChild(div);
  return div;
}

function stateWithDraft(extra: Partial<AppState> = {}): AppState {
  return {
    ...INITIAL_STATE,
    project: { projectId: 'p', spreadsheetId: 's', driveFolderId: 'd', title: 'T' },
    currentFormulaVersionId: 'v-1',
    currentFormulaMarkdown:
      '## PubMed/MEDLINE\n\n```\n#1 "Diabetes"[Mesh]\n#2 #1 AND metformin\n```\n',
    ...extra,
  };
}

function sampleResult(): ExportResult {
  return {
    conversions: [
      {
        targetDb: 'central',
        convertedFormula: '#1 [mh "Diabetes"]\n#2 #1 AND metformin',
        warnings: [],
      },
      {
        targetDb: 'clinicaltrials',
        convertedFormula: '#1 "Diabetes"\n#2 #1 AND metformin',
        warnings: ['Condition/Intervention 振り分け未対応'],
      },
    ],
    entries: [],
  };
}

async function flushAsync(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** finalQuery 部分だけ差し替え可能な検証 summary を作る */
function summaryWith(
  finalQuery: Partial<ValidationSummary['finalQuery']>,
  extra: Partial<ValidationSummary> = {}
): ValidationSummary {
  return {
    lineHits: [],
    finalQuery: {
      finalQuery: 'q',
      totalHits: 100,
      captureRate: 1,
      capturedPmids: [],
      missedPmids: [],
      ...finalQuery,
    },
    finalQueryError: null,
    mesh: [],
    meshFrequency: [],
    meshError: null,
    meshHierarchy: [],
    meshMermaid: 'flowchart TD',
    meshHierarchyError: null,
    eligibleSeedCount: 1,
    totalSeedCount: 1,
    loggedValidationIds: [],
    ...extra,
  };
}

describe('createExportView', () => {
  test('英語で見出し・変換・文案コピーボタンを表示し、文案本文は両言語とも保つ', () => {
    const container = buildContainer();
    const view = createExportView();
    const ctx = { state: stateWithDraft(), navigate: jest.fn() };
    view(container, ctx);
    const drafts = Array.from(container.querySelectorAll('.export__methods-text')).map((node) => node.textContent);
    try {
      setUiLanguage('en');
      view(container, ctx);
      expect(container.querySelector('h2')?.textContent).toBe('Export');
      expect(container.querySelector('h3')?.textContent).toBe('Draft text for the Methods section');
      expect(container.querySelector('.export__actions button')?.textContent).toBe('Convert to 4 databases and save');
      expect(Array.from(container.querySelectorAll('.export__methods-copy')).map((node) => node.textContent)).toEqual([
        'Copy English version', 'Copy Japanese version',
      ]);
      expect(Array.from(container.querySelectorAll('.export__methods-text')).map((node) => node.textContent)).toEqual(drafts);
      expect(container.querySelector('.export__validation-warning')?.textContent).toContain('has not been validated yet');
    } finally {
      setUiLanguage('ja');
    }
  });

  test('言語変更で変換結果・ダウンロード内容・開閉状態を保ち、別の版では結果を消す', async () => {
    const onExport = jest.fn(async () => sampleResult());
    const view = createExportView({ onExport });
    const container = buildContainer();
    const ctx = { state: stateWithDraft(), navigate: jest.fn() };
    view(container, ctx);
    container.querySelector<HTMLButtonElement>('.export__actions button')!.click();
    await flushAsync();
    const details = container.querySelectorAll<HTMLDetailsElement>('details');
    details[0]!.open = true;
    details[1]!.open = false;
    const download = container.querySelector<HTMLAnchorElement>('.export__download')!;
    const original = { href: download.href, filename: download.download };
    try {
      setUiLanguage('en');
      view(container, ctx);
      expect(Array.from(container.querySelectorAll<HTMLDetailsElement>('details')).map((node) => node.open)).toEqual([true, false]);
      expect(container.querySelector('.export__status')?.textContent).toBe('Conversion complete.');
      expect(container.querySelector('.export__download')?.textContent).toBe('Download search-formula.central.md');
      const translatedDownload = container.querySelector<HTMLAnchorElement>('.export__download')!;
      expect({ href: translatedDownload.href, filename: translatedDownload.download }).toEqual(original);
      expect(container.querySelector('.export__warnings')?.textContent).toBe('Condition/Intervention 振り分け未対応');
      setUiLanguage('ja');
      view(container, ctx);
      expect(Array.from(container.querySelectorAll<HTMLDetailsElement>('details')).map((node) => node.open)).toEqual([true, false]);
      expect(onExport).toHaveBeenCalledTimes(1);
      view(container, { ...ctx, state: stateWithDraft({ currentFormulaVersionId: 'v-2' }) });
      expect(container.querySelector('details')).toBeNull();
    } finally {
      setUiLanguage('ja');
    }
  });

  test('変換中に言語を変更しても重複実行せず、新しい画面に結果を表示する', async () => {
    let finish!: (result: ExportResult) => void;
    const onExport = jest.fn(() => new Promise<ExportResult>((resolve) => {
      finish = resolve;
    }));
    const view = createExportView({ onExport });
    const container = buildContainer();
    const ctx = { state: stateWithDraft(), navigate: jest.fn() };
    view(container, ctx);
    container.querySelector<HTMLButtonElement>('.export__actions button')!.click();
    try {
      setUiLanguage('en');
      view(container, ctx);
      expect(container.querySelector('.export__status')?.textContent).toBe('Converting…');
      expect(container.querySelector<HTMLButtonElement>('.export__actions button')?.disabled).toBe(true);
      finish(sampleResult());
      await flushAsync();
      expect(container.querySelectorAll('details')).toHaveLength(2);
      expect(container.querySelector('.export__status')?.textContent).toBe('Conversion complete.');
      expect(container.querySelector<HTMLButtonElement>('.export__actions button')?.disabled).toBe(false);
      expect(onExport).toHaveBeenCalledTimes(1);
    } finally {
      setUiLanguage('ja');
    }
  });

  test('プロジェクト未選択時は警告のみ', () => {
    const view = createExportView();
    const container = buildContainer();
    view(container, { state: INITIAL_STATE, navigate: jest.fn() });
    expect(container.querySelector('.view__placeholder')?.textContent).toContain('プロジェクト');
    expect(container.querySelector('button')).toBeNull();
  });

  test('currentFormulaVersionId が無ければ draft 誘導', () => {
    const view = createExportView();
    const container = buildContainer();
    view(container, {
      state: { ...INITIAL_STATE, project: stateWithDraft().project },
      navigate: jest.fn(),
    });
    expect(container.querySelector('.view__placeholder')?.textContent).toContain('/draft');
  });

  test('PubMed リンクを展開済みクエリから組み立てて表示する', () => {
    const view = createExportView();
    const container = buildContainer();
    view(container, { state: stateWithDraft(), navigate: jest.fn() });
    const link = container.querySelector<HTMLAnchorElement>('.export__pubmed-link a');
    expect(link?.href).toContain('pubmed.ncbi.nlm.nih.gov');
    const term = link ? new URL(link.href).searchParams.get('term') : null;
    expect(term).toBe('("Diabetes"[Mesh]) AND metformin');
    expect(term).not.toContain('#1');
  });

  test('PubMed セクションにコードブロックが無い場合はリンクを出さない', () => {
    const view = createExportView();
    const container = buildContainer();
    view(container, {
      state: stateWithDraft({
        currentFormulaMarkdown: '## PubMed\n\n本文だけ\n',
      }),
      navigate: jest.fn(),
    });
    expect(container.querySelector('.export__pubmed-link')).toBeNull();
  });

  test('#N 行が無いコードブロックでも PubMed リンクは出ない', () => {
    const view = createExportView();
    const container = buildContainer();
    view(container, {
      state: stateWithDraft({
        currentFormulaMarkdown: '## PubMed\n\n```\nno hashes here\n```\n',
      }),
      navigate: jest.fn(),
    });
    expect(container.querySelector('.export__pubmed-link')).toBeNull();
  });

  test('コードブロックが空なら PubMed リンクは出ない', () => {
    const view = createExportView();
    const container = buildContainer();
    view(container, {
      state: stateWithDraft({
        currentFormulaMarkdown: '## PubMed\n\n```\n\n```\n',
      }),
      navigate: jest.fn(),
    });
    expect(container.querySelector('.export__pubmed-link')).toBeNull();
  });

  test('エクスポートボタンで onExport が呼ばれ、結果が <details> に表示される', async () => {
    const onExport = jest.fn(async () => sampleResult());
    const view = createExportView({ onExport });
    const container = buildContainer();
    view(container, { state: stateWithDraft(), navigate: jest.fn() });
    container.querySelector('button')!.click();
    await flushAsync();
    await flushAsync();
    expect(onExport).toHaveBeenCalledTimes(1);
    const details = container.querySelectorAll('details');
    expect(details).toHaveLength(2);
    expect(details[0]?.querySelector('summary')?.textContent).toContain('Cochrane');
    expect(details[1]?.querySelector('.export__warnings li')?.textContent).toContain('Condition');
    const downloadLinks = container.querySelectorAll<HTMLAnchorElement>('.export__download');
    expect(downloadLinks).toHaveLength(2);
    expect(downloadLinks[0]?.download).toBe('search-formula.central.md');
  });

  test('onExport が reject したらエラーボックスに表示する', async () => {
    const onExport = jest.fn().mockRejectedValue(new Error('boom'));
    const view = createExportView({ onExport });
    const container = buildContainer();
    view(container, { state: stateWithDraft(), navigate: jest.fn() });
    container.querySelector('button')!.click();
    await flushAsync();
    await flushAsync();
    expect(container.querySelector('.export__error')?.textContent).toBe('boom');
  });

  test('Error 以外の例外も String 化', async () => {
    const onExport = jest.fn().mockRejectedValue('rare');
    const view = createExportView({ onExport });
    const container = buildContainer();
    view(container, { state: stateWithDraft(), navigate: jest.fn() });
    container.querySelector('button')!.click();
    await flushAsync();
    await flushAsync();
    expect(container.querySelector('.export__error')?.textContent).toBe('rare');
  });

  test('onExport 未指定でもクリックで例外にならない', () => {
    const view = createExportView();
    const container = buildContainer();
    view(container, { state: stateWithDraft(), navigate: jest.fn() });
    expect(() => container.querySelector('button')!.click()).not.toThrow();
  });

  test('未検証の式では警告バナーを表示する（fix-plan 2-3）', () => {
    const view = createExportView();
    const container = buildContainer();
    view(container, { state: stateWithDraft(), navigate: jest.fn() });
    const banner = container.querySelector('.export__validation-warning');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain('まだ検証されていません');
    // 警告のみでエクスポートボタンはそのまま使える（ハードブロックしない）
    const btn = container.querySelector('button') as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
  });

  test('現在バージョンの検証済み（捕捉率 100%）なら警告バナーを出さない', () => {
    const view = createExportView();
    const container = buildContainer();
    view(container, {
      state: stateWithDraft({
        validationResult: {
          formulaVersionId: 'v-1',
          summary: summaryWith({ captureRate: 1, capturedPmids: ['1'], missedPmids: [] }),
        },
      }),
      navigate: jest.fn(),
    });
    expect(container.querySelector('.export__validation-warning')).toBeNull();
  });

  test('捕捉率 < 100% なら捕捉率入りの警告バナーを出す', () => {
    const view = createExportView();
    const container = buildContainer();
    view(container, {
      state: stateWithDraft({
        validationResult: {
          formulaVersionId: 'v-1',
          summary: summaryWith({ captureRate: 0.5, capturedPmids: ['1'], missedPmids: ['2'] }),
        },
      }),
      navigate: jest.fn(),
    });
    const banner = container.querySelector('.export__validation-warning');
    expect(banner?.textContent).toContain('50.0%');
    expect(banner?.textContent).toContain('1/2 件');
  });

  describe('論文 Methods 用文案', () => {
    afterEach(() => {
      delete (globalThis as { chrome?: unknown }).chrome;
      // defineProperty で差し込んだ clipboard スタブを次のテストに持ち越さない
      delete (globalThis.navigator as { clipboard?: unknown }).clipboard;
    });

    test('英語版・日本語版の文案とコピーボタンが表示される', () => {
      const view = createExportView();
      const container = buildContainer();
      view(container, {
        state: stateWithDraft({ currentFormulaModel: 'gemini-3.5-flash' }),
        navigate: jest.fn(),
      });
      const texts = container.querySelectorAll<HTMLElement>('.export__methods-text');
      expect(texts).toHaveLength(2);
      expect(texts[0]?.lang).toBe('en');
      expect(texts[0]?.textContent).toContain('gemini-3.5-flash');
      expect(texts[0]?.textContent).toContain('sr-query-builder-plugin');
      expect(texts[1]?.lang).toBe('ja');
      expect(texts[1]?.textContent).toContain('gemini-3.5-flash');
      expect(container.querySelectorAll('.export__methods-copy')).toHaveLength(2);
    });

    test('表示中の保存版から拡張版と複数モデルを表示する', () => {
      const view = createExportView();
      const container = buildContainer();
      view(container, { state: stateWithDraft({ currentFormulaModel: 'legacy',
        currentFormulaAppVersion: '1.2.3', currentFormulaModelsUsed: 'model-a;model-b',
        currentFormulaAiFirstUsedOn: '2026-12-10', currentFormulaAiLastUsedOn: '2026-12-13' }), navigate: jest.fn() });
      const texts = container.querySelectorAll<HTMLElement>('.export__methods-text');
      expect(texts[0]!.textContent).toContain('version 1.2.3');
      expect(texts[0]!.textContent).toContain('model-a, model-b');
      expect(texts[1]!.textContent).toContain('バージョン 1.2.3');
      expect(texts[1]!.textContent).toContain('model-a、model-b');
      expect(texts[0]!.textContent).toContain('used between 2026-12-10 and 2026-12-13');
      expect(texts[1]!.textContent).toContain('使用日 2026-12-10〜2026-12-13');
      expect(container.querySelector('.export__methods-note')?.textContent).not.toContain('LLMApiLog');
    });

    test('モデル情報が無い旧バージョンではプレースホルダと置換案内を出す', () => {
      const view = createExportView();
      const container = buildContainer();
      view(container, { state: stateWithDraft(), navigate: jest.fn() });
      const texts = container.querySelectorAll<HTMLElement>('.export__methods-text');
      expect(texts[0]?.textContent).toContain('{AI model}');
      expect(texts[1]?.textContent).toContain('{AI モデル名}');
      const note = container.querySelector('.export__methods-note')?.textContent;
      expect(note).toContain('モデル名');
      expect(note).toContain('{使用日}');
      expect(note).toContain('LLMApiLog シートの timestamp');
      expect(container.querySelector('.export__methods-note')?.textContent).toContain(
        '置き換えてください'
      );
    });

    test('chrome manifest があれば拡張バージョンが埋まる', () => {
      (globalThis as { chrome?: unknown }).chrome = {
        runtime: { getManifest: () => ({ version: '9.9.9' }) },
      };
      const view = createExportView();
      const container = buildContainer();
      view(container, {
        state: stateWithDraft({ currentFormulaModel: 'gemini-3.5-flash' }),
        navigate: jest.fn(),
      });
      const en = container.querySelector('.export__methods-text');
      expect(en?.textContent).toContain('version 9.9.9');
    });

    test('コピーボタンで clipboard に書き込み、ステータスを出す', async () => {
      const writeText = jest.fn().mockResolvedValue(undefined);
      Object.defineProperty(globalThis.navigator, 'clipboard', {
        value: { writeText },
        configurable: true,
      });
      const view = createExportView();
      const container = buildContainer();
      view(container, {
        state: stateWithDraft({ currentFormulaModel: 'gemini-3.5-flash' }),
        navigate: jest.fn(),
      });
      const buttons = container.querySelectorAll<HTMLButtonElement>('.export__methods-copy');
      buttons[0]!.click();
      await flushAsync();
      expect(writeText).toHaveBeenCalledWith(expect.stringContaining('gemini-3.5-flash'));
      expect(container.querySelector('.export__methods-status')?.textContent).toContain(
        '英語版の文案をコピーしました'
      );
      buttons[1]!.click();
      await flushAsync();
      expect(container.querySelector('.export__methods-status')?.textContent).toContain(
        '日本語版の文案をコピーしました'
      );
      expect(writeText).toHaveBeenCalledTimes(2);
    });

    test('clipboard API が無い環境ではコピー失敗メッセージを出す', async () => {
      const view = createExportView();
      const container = buildContainer();
      view(container, {
        state: stateWithDraft({ currentFormulaModel: 'gemini-3.5-flash' }),
        navigate: jest.fn(),
      });
      container.querySelector<HTMLButtonElement>('.export__methods-copy')!.click();
      await flushAsync();
      expect(container.querySelector('.export__methods-status')?.textContent).toContain(
        'コピーに失敗しました'
      );
    });
  });

  test('4 DB 全ての label が出ることを確認', async () => {
    const onExport = jest.fn(
      async (): Promise<ExportResult> => ({
        conversions: [
          { targetDb: 'central', convertedFormula: '#1', warnings: [] },
          { targetDb: 'dialog', convertedFormula: 'S1', warnings: [] },
          { targetDb: 'clinicaltrials', convertedFormula: '#1', warnings: [] },
          { targetDb: 'ictrp', convertedFormula: '#1', warnings: [] },
        ],
        entries: [],
      })
    );
    const view = createExportView({ onExport });
    const container = buildContainer();
    view(container, { state: stateWithDraft(), navigate: jest.fn() });
    container.querySelector('button')!.click();
    await flushAsync();
    await flushAsync();
    const summaries = Array.from(container.querySelectorAll('summary')).map(
      (s) => s.textContent
    );
    expect(summaries).toEqual([
      'Cochrane CENTRAL',
      'Embase (Dialog)',
      'ClinicalTrials.gov',
      'ICTRP',
    ]);
  });
});

describe('buildValidationWarning（fix-plan 2-3）', () => {
  test('validationResult が無ければ「未検証」警告', () => {
    expect(buildValidationWarning(stateWithDraft())).toContain('まだ検証されていません');
  });

  test('別バージョンの検証結果は stale として「未検証」警告', () => {
    const state = stateWithDraft({
      validationResult: { formulaVersionId: 'v-old', summary: summaryWith({}) },
    });
    expect(buildValidationWarning(state)).toContain('まだ検証されていません');
  });

  test('final_query が失敗している場合は捕捉率未確認の警告', () => {
    const state = stateWithDraft({
      validationResult: {
        formulaVersionId: 'v-1',
        summary: summaryWith({}, { finalQueryError: 'NCBI 503' }),
      },
    });
    expect(buildValidationWarning(state)).toContain('捕捉率を確認できていません');
  });

  test('捕捉率 < 100% は割合と件数を含む警告', () => {
    const state = stateWithDraft({
      validationResult: {
        formulaVersionId: 'v-1',
        summary: summaryWith({
          captureRate: 2 / 3,
          capturedPmids: ['1', '2'],
          missedPmids: ['3'],
        }),
      },
    });
    const warning = buildValidationWarning(state);
    expect(warning).toContain('66.7%');
    expect(warning).toContain('2/3 件');
  });

  test('有効 seed 0 件は既知文献での未検証を警告する', () => {
    const state = stateWithDraft({
      validationResult: {
        formulaVersionId: 'v-1',
        summary: summaryWith({ captureRate: null, capturedPmids: [], missedPmids: [] }),
      },
    });
    expect(buildValidationWarning(state)).toContain('既知の文献（シード論文）での検証をしていません');
  });

  test('シードがあるが捕捉 0 件の場合は 0.0% の警告を出す', () => {
    const state = stateWithDraft({
      validationResult: {
        formulaVersionId: 'v-1',
        summary: summaryWith({ captureRate: 0, capturedPmids: [], missedPmids: ['1'] }),
      },
    });
    expect(buildValidationWarning(state)).toContain('0.0%（0/1 件）');
  });

  test('検証済み・捕捉率 100% は警告なし', () => {
    const state = stateWithDraft({
      validationResult: {
        formulaVersionId: 'v-1',
        summary: summaryWith({ captureRate: 1, capturedPmids: ['1'], missedPmids: [] }),
      },
    });
    expect(buildValidationWarning(state)).toBeNull();
  });
});

test.each(['ai_draft', 'auto_optimize', 'user_edit'] as const)('版の作成元 %s に応じて人による確認を案内し、変換は許可する', (createdBy) => {
  const container = buildContainer();
  createExportView()(container, { state: stateWithDraft({ currentFormulaCreatedBy: createdBy }), navigate: jest.fn() });
  expect(container.textContent?.includes('この版は AI が作ったままで、人が確かめていません。')).toBe(createdBy !== 'user_edit');
  expect(container.querySelector('a[href="#/edit"]')?.textContent ?? null).toBe(createdBy === 'user_edit' ? null : '編集画面');
  expect(container.querySelector<HTMLButtonElement>('.export__actions button')?.disabled).toBe(false);
  expect(container.querySelector('.export__methods-text strong')?.textContent).toContain('Describe how the authors');
});

test.each<['ja' | 'en', string]>([
  ['ja', '⚠ この版は AI が作ったままで、人が確かめていません。検索式の作成経験がある研究者か図書館員が、編集画面で確かめてから使ってください。'],
  ['en', '⚠ This version was created by AI and has not been checked by a person. Have a researcher experienced in building search formulas or a librarian check it in Edit formula before use.'],
])('AI が作った版の警告に編集画面へのリンクを含める（%s）', (language, expected) => {
  try {
    setUiLanguage(language);
    const container = buildContainer();
    createExportView()(container, { state: stateWithDraft({ currentFormulaCreatedBy: 'ai_draft' }), navigate: jest.fn() });
    const link = container.querySelector('a[href="#/edit"]');
    expect(link?.closest('.export__validation-warning')?.textContent).toBe(expected);
  } finally {
    setUiLanguage('ja');
  }
});

test('変換が規則によることを明示し、警告がある結果だけを開く', async () => {
  const container = buildContainer();
  createExportView({ onExport: async () => sampleResult() })(container, { state: stateWithDraft(), navigate: jest.fn() });
  container.querySelector<HTMLButtonElement>('.export__actions button')!.click();
  await flushAsync();
  expect(container.querySelector('.export__results')?.textContent).toContain('この変換は規則に基づくもので、AI は使っていません。');
  expect(Array.from(container.querySelectorAll<HTMLDetailsElement>('.export__result')).map((node) => node.open)).toEqual([false, true]);
});
