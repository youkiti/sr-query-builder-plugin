import {
  INITIAL_STATE,
  type AppState,
  type BlocksDraft,
  type DraftRunState,
  type ExcessFilterProposalEntry,
} from '../store';
import { createDraftView, currentStepIndex, formatDraftProgress, readStoredProposal } from './draftView';
import type { DraftProgress, ValidationSummary } from '@/app/services';
import { setUiLanguage } from '@/lib/i18n';
import { renderGenerationNotice } from './generationNotice';

afterEach(() => setUiLanguage('ja'));

test('English draft labels and progress use the current language', () => {
  setUiLanguage('en');
  const container = buildContainer();
  createDraftView()(container, { state: stateReady(), navigate: jest.fn() });
  expect(container.querySelector('h2')?.textContent).toBe('Search formula (draft and validate)');
  expect(container.querySelector('.optimization__setup h3')?.textContent).toBe('Auto-tuning the search formula');
  expect(container.querySelector('.optimization__start')?.textContent).toBe('Create and auto-tune the formula');
  expect(formatDraftProgress({ step: 'block-designer', blockIndex: 0, blockCount: 2 })).toBe('Designing block structure (block 1/2)');
});

test('English generation notices keep service-provided content', () => {
  setUiLanguage('en');
  const notice = renderGenerationNotice(document, {
    replacedMeshHeadings: [], parenthesizedTerms: [], filterNotice: 'service notice',
    removedMeshHeadings: [{ blockIndex: 0, blockId: '1', blockLabel: 'P', descriptor: 'Missing' }],
  })!;
  expect(notice.textContent).toContain('Removed headings that are not in MeSH');
  expect(notice.textContent).toContain('#1 P: Missing');
  expect(notice.textContent).toContain('service notice');
});

test('language rerender retains filter checks, advanced settings, inputs and discard confirmation', () => {
  const state = stateReady({
    currentFormulaMarkdown: '## PubMed/MEDLINE\n```\n#1 x\n```',
    currentFormulaVersionId: 'v1', currentFormulaCreatedBy: 'user_edit',
    queryOptimizationSetup: { projectId: 'p', status: 'ready', maxHits: '2000', maxIterations: '3', seedCount: 1, error: null },
    excessFilterProposal: { formulaVersionId: 'v1', totalHits: 12000, error: null,
      candidates: [{ label: 'Filter', expression: 'english[la]', rationale: 'Reason' }] },
  });
  const view = createDraftView({ onOptimizationSettingsInput: (values) => {
    state.queryOptimizationSetup = { ...state.queryOptimizationSetup!, ...values };
  } });
  const container = buildContainer();
  const render = () => view(container, { state, navigate: jest.fn() });
  render();
  container.querySelector<HTMLInputElement>('.draft__excess-check')!.click();
  container.querySelector<HTMLDetailsElement>('.optimization__setup details')!.open = true;
  const inputs = container.querySelectorAll<HTMLInputElement>('.optimization__setup input');
  inputs[0]!.value = '3456';
  inputs[1]!.value = '7';
  inputs[0]!.dispatchEvent(new Event('input'));
  container.querySelector<HTMLButtonElement>('.draft__generate')!.click();
  setUiLanguage('en');
  render();
  expect(container.querySelector<HTMLInputElement>('.draft__excess-check')!.checked).toBe(true);
  expect(container.querySelector<HTMLButtonElement>('.draft__excess-apply')!.disabled).toBe(false);
  expect(container.querySelector<HTMLDetailsElement>('.optimization__setup details')!.open).toBe(true);
  expect(Array.from(container.querySelectorAll<HTMLInputElement>('.optimization__setup input'), (input) => input.value)).toEqual(['3456', '7']);
  expect(container.querySelector<HTMLDivElement>('.draft__discard-confirm')!.hidden).toBe(false);
  expect(container.querySelector('.draft__discard-message')!.textContent).toContain('includes changes to the AI draft');
  container.querySelector<HTMLButtonElement>('.draft__discard-cancel')!.click();
  setUiLanguage('ja');
  render();
  expect(container.querySelector<HTMLDivElement>('.draft__discard-confirm')!.hidden).toBe(true);
  state.currentFormulaVersionId = 'v2';
  state.excessFilterProposal = { ...state.excessFilterProposal!, formulaVersionId: 'v2' };
  render();
  expect(container.querySelector<HTMLInputElement>('.draft__excess-check')!.checked).toBe(false);
  expect(container.querySelector<HTMLButtonElement>('.draft__excess-apply')!.disabled).toBe(true);
});

function validationSummary(): ValidationSummary {
  return {
    lineHits: [
      { blockId: '1', expression: 'a', expandedQuery: 'a', hitCount: 1200, error: null },
      { blockId: '2', expression: 'b', expandedQuery: 'b', hitCount: 800, error: null },
    ],
    finalQuery: {
      finalQuery: '(a) AND (b)',
      totalHits: 100,
      captureRate: 0,
      capturedPmids: [],
      missedPmids: ['444'],
    },
    finalQueryError: null,
    mesh: [],
    meshFrequency: [{ descriptor: 'Acute Lung Injury', count: 1 }],
    meshError: null,
    meshHierarchy: [],
    meshMermaid: 'flowchart TD',
    meshHierarchyError: null,
    eligibleSeedCount: 1,
    totalSeedCount: 1,
    loggedValidationIds: ['v'],
  };
}

function buildContainer(): HTMLElement {
  const doc = document.implementation.createHTMLDocument('test');
  const div = doc.createElement('div');
  doc.body.appendChild(div);
  return div;
}

function blocksDraft(): BlocksDraft {
  return {
    blocks: [{ blockLabel: 'P', description: 'p', aiGenerated: true, note: '' }],
    combinationExpression: '#1',
  };
}

function stateReady(extra: Partial<AppState> = {}): AppState {
  return {
    ...INITIAL_STATE,
    project: { projectId: 'p', spreadsheetId: 's', driveFolderId: 'd', title: 'T' },
    blocksDraft: blocksDraft(),
    ...extra,
  };
}

test('ブロック承認 callback が最終レビューへ渡る', () => {
  const blocks = jest.fn();
  const render = createDraftView({ onBlocksFromOptimization: blocks });
  const container = buildContainer();
  const state = stateReady({ queryOptimizationRun: {
    status: 'ready', projectId: 'p', runId: 'r', maxHits: 100, maxIterations: 1, seedCount: 1,
    startedAtMs: 0, finishedAtMs: 1, stopRequested: false, error: null, meshContext: [], trials: [],
    progress: { step: 'review', iterations: 1, bestTotalHits: null, bestCapturedSeedCount: null, trial: null },
    result: { status: 'needs_review', stopReason: 'iteration_limit', best: null, trials: [],
      unmetReasons: [], iterations: 1, apiCalls: 1, elapsedMs: 1,
      seedDiagnoses: [{ pmid: '22', title: null, year: null, hasAbstract: false,
        meshHeadingCount: null, blockingBlockIds: ['3'], recoverableByTerms: false, note: '承認外' }] },
  } });
  render(container, { state, navigate: jest.fn() });
  Array.from(container.querySelectorAll('button')).find((button) => button.textContent === 'ブロック承認へ戻る')!.click();
  expect(blocks).toHaveBeenCalledTimes(1);
});

function runningState(progressLabel = 'MeSH を提案中（ブロック 1/2）'): DraftRunState {
  return {
    status: 'running',
    phase: 'generating',
    progressLabel,
    startedAtMs: Date.now() - 65_000,
    error: null,
    removedMeshHeadings: [], replacedMeshHeadings: [], blockHits: [],
  };
}

describe('createDraftView', () => {
  test('プロジェクト未選択時は警告のみ', () => {
    const view = createDraftView();
    const container = buildContainer();
    view(container, { state: INITIAL_STATE, navigate: jest.fn() });
    expect(container.querySelector('.view__placeholder')?.textContent).toContain('プロジェクト');
    expect(container.querySelector('button')).toBeNull();
  });

  test('blocksDraft 未設定時はブロック承認誘導', () => {
    const view = createDraftView();
    const container = buildContainer();
    view(container, {
      state: { ...INITIAL_STATE, project: stateReady().project },
      navigate: jest.fn(),
    });
    expect(container.querySelector('.view__placeholder')?.textContent).toContain('ブロック');
  });

  test('既存の markdown があればブロック単位で表示し、補助操作行のボタンは「最初から作り直す」', () => {
    const view = createDraftView();
    const container = buildContainer();
    view(container, {
      state: stateReady({
        currentFormulaMarkdown: '## PubMed/MEDLINE\n\n```\n#1 x[Mesh]\n```\n',
        currentFormulaVersionId: 'v-123',
      }),
      navigate: jest.fn(),
    });
    const formula = container.querySelector('.draft__formula');
    expect(formula).not.toBeNull();
    expect(container.querySelector('.draft__block-id')?.textContent).toBe('#1');
    // MeSH 語は専用 span で色分けされる
    expect(container.querySelector('.draft__term--mesh')?.textContent).toBe('x[Mesh]');
    expect(container.querySelector('.draft__info')?.textContent).toContain('v-123');
    // 主操作は自動調整カードの .optimization__start に一本化
    expect(container.querySelector('.optimization__start')?.textContent).toBe('検索式を作成・自動調整する');
    expect(container.querySelector('.draft__generate')?.textContent).toBe('最初から作り直す');
  });

  test('結合行は combination スタイルで描画される', () => {
    const view = createDraftView();
    const container = buildContainer();
    view(container, {
      state: stateReady({
        currentFormulaMarkdown:
          '## PubMed/MEDLINE\n\n```\n#1 a[Mesh] OR "b"[tiab]\n#2 c[Mesh]\n#3 #1 AND #2\n```\n',
      }),
      navigate: jest.fn(),
    });
    const blocks = container.querySelectorAll('.draft__block');
    expect(blocks).toHaveLength(3);
    expect(container.querySelectorAll('.draft__block--combination')).toHaveLength(1);
    // フリーワード語も色分けされる
    expect(container.querySelector('.draft__term--freeword')?.textContent).toBe('"b"[tiab]');
  });

  test('パース不能な markdown は生テキストの pre にフォールバック', () => {
    const view = createDraftView();
    const container = buildContainer();
    view(container, {
      state: stateReady({ currentFormulaMarkdown: 'これは検索式ではない' }),
      navigate: jest.fn(),
    });
    expect(container.querySelector('pre.draft__formula--raw')?.textContent).toContain(
      'これは検索式ではない'
    );
  });

  test('markdown が無ければ .draft__generate は描画されず、主操作は自動調整ボタンのみ', () => {
    const view = createDraftView();
    const container = buildContainer();
    view(container, { state: stateReady(), navigate: jest.fn() });
    expect(container.querySelector('.draft__generate')).toBeNull();
    expect(container.querySelector('.draft__actions--secondary')).toBeNull();
    expect(container.querySelector('button')?.className).toContain('optimization__start');
    expect(container.querySelector('.optimization__start')?.textContent).toBe('検索式を作成・自動調整する');
    expect(container.querySelector('.draft__formula')).toBeNull();
  });

  test('現在 version が null のときは "(未保存)" を表示', () => {
    const view = createDraftView();
    const container = buildContainer();
    view(container, {
      state: stateReady({ currentFormulaMarkdown: '## PubMed\n\n```\n#1 x\n```' }),
      navigate: jest.fn(),
    });
    expect(container.querySelector('.draft__info')?.textContent).toContain('(未保存)');
  });

  const EXISTING_MD = '## PubMed/MEDLINE\n\n```\n#1 x\n```\n';

  test('「最初から作り直す」クリックで onGenerate が呼ばれる', () => {
    const onGenerate = jest.fn().mockResolvedValue(undefined);
    const view = createDraftView({ onGenerate });
    const container = buildContainer();
    view(container, {
      state: stateReady({ currentFormulaMarkdown: EXISTING_MD, currentFormulaVersionId: 'v-1' }),
      navigate: jest.fn(),
    });
    container.querySelector<HTMLButtonElement>('.draft__generate')!.click();
    expect(onGenerate).toHaveBeenCalledTimes(1);
  });

  test('クリック直後はボタンがローカルに無効化される（再描画前の二重クリック保険）', () => {
    const onGenerate = jest.fn().mockResolvedValue(undefined);
    const view = createDraftView({ onGenerate });
    const container = buildContainer();
    view(container, {
      state: stateReady({ currentFormulaMarkdown: EXISTING_MD, currentFormulaVersionId: 'v-1' }),
      navigate: jest.fn(),
    });
    const btn = container.querySelector<HTMLButtonElement>('.draft__generate')!;
    btn.click();
    expect(btn.disabled).toBe(true);
    btn.click();
    expect(onGenerate).toHaveBeenCalledTimes(1);
  });

  test('draftRun=running 中は .draft__generate が無効で「実行中…」表記、進捗と経過時間を表示', () => {
    const view = createDraftView({ onGenerate: jest.fn() });
    const container = buildContainer();
    view(container, {
      state: stateReady({
        currentFormulaMarkdown: EXISTING_MD, currentFormulaVersionId: 'v-1',
        draftRun: runningState(),
      }),
      navigate: jest.fn(),
    });
    const btn = container.querySelector<HTMLButtonElement>('.draft__generate')!;
    expect(btn.disabled).toBe(true);
    expect(btn.textContent).toBe('実行中…');
    const statusText = container.querySelector('.draft__status')?.textContent ?? '';
    expect(statusText).toContain('MeSH を提案中（ブロック 1/2）');
    expect(statusText).toMatch(/経過 1分\d+秒/);
  });

  test('running 中はクリックしても onGenerate を呼ばない', () => {
    const onGenerate = jest.fn();
    const view = createDraftView({ onGenerate });
    const container = buildContainer();
    view(container, {
      state: stateReady({
        currentFormulaMarkdown: EXISTING_MD, currentFormulaVersionId: 'v-1',
        draftRun: runningState(),
      }),
      navigate: jest.fn(),
    });
    container.querySelector<HTMLButtonElement>('.draft__generate')!.click();
    expect(onGenerate).not.toHaveBeenCalled();
  });

  test('経過 60 秒未満は「N秒」表記', () => {
    const view = createDraftView();
    const container = buildContainer();
    view(container, {
      state: stateReady({
        draftRun: {
          status: 'running',
          phase: 'generating',
          progressLabel: '開始します…',
          startedAtMs: Date.now() - 5_000,
          error: null,
          removedMeshHeadings: [], replacedMeshHeadings: [], blockHits: [],
        },
      }),
      navigate: jest.fn(),
    });
    expect(container.querySelector('.draft__status')?.textContent).toMatch(/経過 \d秒/);
  });

  test('draftRun=error はエラーボックスに表示し、式があれば「最初から作り直す」で再試行できる', () => {
    const onGenerate = jest.fn().mockResolvedValue(undefined);
    const view = createDraftView({ onGenerate });
    const container = buildContainer();
    view(container, {
      state: stateReady({
        currentFormulaMarkdown: EXISTING_MD, currentFormulaVersionId: 'v-1',
        draftRun: {
          status: 'error',
          phase: 'generating',
          progressLabel: '',
          startedAtMs: Date.now(),
          error: 'Gemini API failed: HTTP 503',
          removedMeshHeadings: [], replacedMeshHeadings: [], blockHits: [],
        },
      }),
      navigate: jest.fn(),
    });
    const errorText = container.querySelector('.draft__error')?.textContent ?? '';
    expect(errorText).toContain('生成に失敗しました');
    expect(errorText).toContain('HTTP 503');
    const btn = container.querySelector<HTMLButtonElement>('.draft__generate')!;
    expect(btn.disabled).toBe(false);
    btn.click();
    expect(onGenerate).toHaveBeenCalledTimes(1);
  });

  test('draftRun=error で式が無ければ .draft__generate は無く、自動調整ボタンで再試行する', () => {
    const view = createDraftView();
    const container = buildContainer();
    view(container, {
      state: stateReady({
        draftRun: {
          status: 'error',
          phase: 'generating',
          progressLabel: '',
          startedAtMs: Date.now(),
          error: 'Gemini API failed: HTTP 503',
          removedMeshHeadings: [], replacedMeshHeadings: [], blockHits: [],
        },
      }),
      navigate: jest.fn(),
    });
    const errorText = container.querySelector('.draft__error')?.textContent ?? '';
    expect(errorText).toContain('生成に失敗しました');
    expect(container.querySelector('.draft__generate')).toBeNull();
    expect(container.querySelector('.optimization__start')).not.toBeNull();
  });

  test('draftRun=error で error が null でも文言を出す', () => {
    const view = createDraftView();
    const container = buildContainer();
    view(container, {
      state: stateReady({
        draftRun: {
          status: 'error',
          phase: 'generating',
          progressLabel: '',
          startedAtMs: Date.now(),
          error: null,
          removedMeshHeadings: [], replacedMeshHeadings: [], blockHits: [],
        },
      }),
      navigate: jest.fn(),
    });
    expect(container.querySelector('.draft__error')?.textContent).toContain('不明なエラー');
  });

  test('生成中はブロックごとのヒット数をライブ表示（計測済みは件数、未計測は「計測中…」）', () => {
    const view = createDraftView();
    const container = buildContainer();
    const draft: BlocksDraft = {
      blocks: [
        { blockLabel: 'P', description: '', aiGenerated: true, note: '' },
        { blockLabel: 'I', description: '', aiGenerated: true, note: '' },
      ],
      combinationExpression: '#1 AND #2',
    };
    view(container, {
      state: stateReady({
        blocksDraft: draft,
        draftRun: {
          status: 'running',
          phase: 'generating',
          progressLabel: 'フリーワードを展開中',
          startedAtMs: Date.now(),
          error: null,
          removedMeshHeadings: [], replacedMeshHeadings: [], blockHits: [
            { blockIndex: 0, blockId: '1', blockLabel: 'P', expression: 'a', hitCount: 1234, error: null },
          ],
        },
      }),
      navigate: jest.fn(),
    });
    const items = container.querySelectorAll('.draft__block-hit');
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).toContain('1,234 件');
    expect(items[1]?.textContent).toContain('計測中…');
  });

  test('実行中は進捗トラッカー（バー + ステップカウンタ + ステッパー）を表示する', () => {
    const view = createDraftView();
    const container = buildContainer();
    const draft: BlocksDraft = {
      blocks: [
        { blockLabel: 'Population', description: '', aiGenerated: true, note: '' },
        { blockLabel: 'Intervention', description: '', aiGenerated: true, note: '' },
      ],
      combinationExpression: '#1 AND #2',
    };
    view(container, {
      state: stateReady({
        blocksDraft: draft,
        draftRun: {
          ...runningState('フリーワードを展開中（ブロック 2/2）'),
          progress: { phase: 'generating', step: 'freeword-designer', blockIndex: 1, blockCount: 2 },
        },
      }),
      navigate: jest.fn(),
    });
    // バーと総数（生成 4×2 + 末尾 3 + 検証 5 = 16）
    const bar = container.querySelector('progress.draft__progressbar') as HTMLProgressElement;
    expect(bar).not.toBeNull();
    expect(bar.max).toBe(16);
    // freeword(ブロック2) = index 1*4 + 2 = 6 → 7 番目
    expect(bar.value).toBe(6);
    expect(container.querySelector('.draft__step-counter')?.textContent).toBe('ステップ 7 / 16');
    // ブロック #1 は完了、#2 が実行中
    const blockRows = container.querySelectorAll('.draft__step-block');
    expect(blockRows).toHaveLength(2);
    expect(blockRows[0]?.className).toContain('draft__step-block--done');
    expect(blockRows[1]?.className).toContain('draft__step-block--active');
    // #2 の骨格・MeSH は done、フリーワードが active、件数は pending
    const block2Steps = blockRows[1]?.querySelectorAll('.draft__step') ?? [];
    expect(block2Steps[0]?.className).toContain('draft__step--done');
    expect(block2Steps[1]?.className).toContain('draft__step--done');
    expect(block2Steps[2]?.className).toContain('draft__step--active');
    expect(block2Steps[3]?.className).toContain('draft__step--pending');
  });

  test('実行中でなければ進捗トラッカーは出ない', () => {
    const view = createDraftView();
    const container = buildContainer();
    view(container, { state: stateReady(), navigate: jest.fn() });
    expect(container.querySelector('.draft__tracker')).toBeNull();
  });

  test('検証結果が state にあり実行中でなければ捕捉率・未捕捉 PMID を表示する', () => {
    const view = createDraftView();
    const container = buildContainer();
    view(container, {
      state: stateReady({
        currentFormulaMarkdown: '## PubMed/MEDLINE\n\n```\n#1 x\n```\n',
        currentFormulaVersionId: 'fv-1',
        validationResult: { formulaVersionId: 'fv-1', summary: validationSummary() },
      }),
      navigate: jest.fn(),
    });
    expect(container.querySelector('.validate__line-hits')?.textContent).toContain('#1: 1200 件');
    expect(container.querySelector('.validate__final')?.textContent).toContain('全体ヒット数: 100');
    expect(container.querySelector('.validate__missed')?.textContent).toContain('444');
    expect(container.querySelector('.validate__mesh')?.textContent).toContain('Acute Lung Injury');
  });

  test('検証結果が別 version のものなら表示しない（stale 判定）', () => {
    const view = createDraftView();
    const container = buildContainer();
    view(container, {
      state: stateReady({
        currentFormulaMarkdown: '## PubMed/MEDLINE\n\n```\n#1 x\n```\n',
        currentFormulaVersionId: 'fv-2',
        validationResult: { formulaVersionId: 'fv-1', summary: validationSummary() },
      }),
      navigate: jest.fn(),
    });
    expect(container.querySelector('.validate__line-hits')).toBeNull();
  });

  test('onGenerate 未指定でもクリックで例外にならない（式が無く .optimization__start のみのとき）', () => {
    const view = createDraftView();
    const container = buildContainer();
    view(container, { state: stateReady(), navigate: jest.fn() });
    expect(() => container.querySelector('button')!.click()).not.toThrow();
  });

  test('onGenerate 未指定でもクリックで例外にならない（式ありで .draft__generate があるとき）', () => {
    const view = createDraftView();
    const container = buildContainer();
    view(container, {
      state: stateReady({ currentFormulaMarkdown: EXISTING_MD, currentFormulaVersionId: 'v-1' }),
      navigate: jest.fn(),
    });
    expect(() => container.querySelector<HTMLButtonElement>('.draft__generate')!.click()).not.toThrow();
  });
});

describe('検証のみ再実行（fix-plan 2-2）', () => {
  const MD = '## PubMed/MEDLINE\n\n```\n#1 x\n```\n';

  function validatingErrorState(extra: Partial<AppState> = {}): AppState {
    return stateReady({
      currentFormulaMarkdown: MD,
      currentFormulaVersionId: 'fv-1',
      draftRun: {
        status: 'error',
        phase: 'validating',
        progressLabel: '',
        startedAtMs: Date.now(),
        error: 'NCBI 503',
        removedMeshHeadings: [], replacedMeshHeadings: [], blockHits: [],
      },
      ...extra,
    });
  }

  test('検証フェーズ失敗 + 式ありで「検証のみ再実行」ボタンが出る', () => {
    const view = createDraftView();
    const container = buildContainer();
    view(container, { state: validatingErrorState(), navigate: jest.fn() });
    const btn = container.querySelector('.draft__revalidate');
    expect(btn).not.toBeNull();
    expect(btn?.textContent).toContain('検証のみ再実行');
  });

  test('クリックで onRevalidate が呼ばれ、直後はローカル無効化される', () => {
    const onRevalidate = jest.fn().mockResolvedValue(undefined);
    const view = createDraftView({ onRevalidate });
    const container = buildContainer();
    view(container, { state: validatingErrorState(), navigate: jest.fn() });
    const btn = container.querySelector<HTMLButtonElement>('.draft__revalidate')!;
    btn.click();
    expect(onRevalidate).toHaveBeenCalledTimes(1);
    expect(btn.disabled).toBe(true);
    btn.click();
    expect(onRevalidate).toHaveBeenCalledTimes(1);
  });

  test('生成フェーズの失敗でも式があれば再実行ボタンが出る（実行状態から独立。issue #40）', () => {
    const view = createDraftView();
    const container = buildContainer();
    view(container, {
      state: validatingErrorState({
        draftRun: {
          status: 'error',
          phase: 'generating',
          progressLabel: '',
          startedAtMs: Date.now(),
          error: 'LLM 503',
          removedMeshHeadings: [], replacedMeshHeadings: [], blockHits: [],
        },
      }),
      navigate: jest.fn(),
    });
    // 旧仕様は「検証フェーズの失敗からのリカバリ」限定だったが、issue #40 により
    // 実行状態から独立させたので、生成フェーズの失敗でも式が残っていれば出る。
    expect(container.querySelector('.draft__revalidate')).not.toBeNull();
  });

  test('検証成功後（エラー無し）でも保存済み式があれば再実行ボタンが出る（issue #40）', () => {
    const view = createDraftView();
    const container = buildContainer();
    view(container, {
      state: validatingErrorState({ draftRun: null }),
      navigate: jest.fn(),
    });
    expect(container.querySelector('.draft__revalidate')).not.toBeNull();
  });

  test('式が無ければ再実行ボタンを出さない', () => {
    const view = createDraftView();
    const container = buildContainer();
    view(container, {
      state: validatingErrorState({ currentFormulaMarkdown: null }),
      navigate: jest.fn(),
    });
    expect(container.querySelector('.draft__revalidate')).toBeNull();
  });

  test('バージョン未確定（currentFormulaVersionId が null）なら再実行ボタンを出さない', () => {
    const view = createDraftView();
    const container = buildContainer();
    view(container, {
      state: validatingErrorState({ currentFormulaVersionId: null, draftRun: null }),
      navigate: jest.fn(),
    });
    expect(container.querySelector('.draft__revalidate')).toBeNull();
  });

  test('実行中は式・バージョンがあっても再実行ボタンを出さない', () => {
    const view = createDraftView();
    const container = buildContainer();
    view(container, {
      state: validatingErrorState({ draftRun: runningState() }),
      navigate: jest.fn(),
    });
    expect(container.querySelector('.draft__revalidate')).toBeNull();
  });

  test('「最初から作り直す」と同じ補助操作行に配置される', () => {
    const view = createDraftView();
    const container = buildContainer();
    view(container, { state: validatingErrorState(), navigate: jest.fn() });
    const actions = container.querySelector('.draft__actions--secondary');
    expect(actions?.querySelector('.draft__generate')).not.toBeNull();
    expect(actions?.querySelector('.draft__revalidate')).not.toBeNull();
  });

  test('補助操作行は自動調整カード（.optimization__setup）の直後に置かれる', () => {
    const view = createDraftView();
    const container = buildContainer();
    view(container, { state: validatingErrorState(), navigate: jest.fn() });
    const setup = container.querySelector('.optimization__setup');
    const actions = container.querySelector('.draft__actions--secondary');
    expect(setup).not.toBeNull();
    expect(actions).not.toBeNull();
    expect(setup?.nextElementSibling).toBe(actions);
  });

  function queryOptimizationRunFixture(status: 'ready' | 'running'): NonNullable<AppState['queryOptimizationRun']> {
    return {
      status, projectId: 'p', runId: 'r', maxHits: 100, maxIterations: 1, seedCount: 1,
      startedAtMs: 0, finishedAtMs: status === 'ready' ? 1 : null, stopRequested: false, error: null,
      meshContext: [], trials: [],
      progress: { step: 'review', iterations: 1, bestTotalHits: null, bestCapturedSeedCount: null, trial: null },
      result: status === 'ready' ? { status: 'needs_review', stopReason: 'iteration_limit', best: null, trials: [],
        unmetReasons: [], iterations: 1, apiCalls: 1, elapsedMs: 1,
        seedDiagnoses: [{ pmid: '22', title: null, year: null, hasAbstract: false,
          meshHeadingCount: null, blockingBlockIds: ['3'], recoverableByTerms: false, note: '承認外' }] } : null,
    };
  }

  // 自動調整 run が既にある状態（完了済み run / 実行中の run）でも、renderQueryOptimization が
  // .optimization__status を container.children.item(1) へ挿し込む都合で .optimization__setup の
  // 相対位置が崩れていないかを確かめる（上のテストは run 無し限定だったため別枠で足す）。
  test.each([
    ['完了済み run（status: ready、result あり）', 'ready'],
    ['実行中の run（status: running）', 'running'],
  ] as const)('自動調整カードの直後という位置関係は%sでも保たれる', (_label, status) => {
    const view = createDraftView();
    const container = buildContainer();
    view(container, {
      state: validatingErrorState({ queryOptimizationRun: queryOptimizationRunFixture(status) }),
      navigate: jest.fn(),
    });
    const setup = container.querySelector('.optimization__setup');
    const actions = container.querySelector('.draft__actions--secondary');
    expect(setup).not.toBeNull();
    expect(actions).not.toBeNull();
    expect(setup?.nextElementSibling).toBe(actions);
  });

  // renderQueryOptimization は run と同じ runKey を持つ子要素（.optimization__status）だけを
  // 再描画のたびに保持し、それ以外を一旦 remove してから作り直す（createDraftView 内、
  // 子要素を runKey で保持するロジック参照）。
  // 保持された要素が残っていても、再描画のたびに .optimization__setup の直後という位置関係が
  // 崩れないことを同一 container への 2 回連続描画で確認する。
  test.each([
    ['完了済み run（status: ready、result あり）', 'ready'],
    ['実行中の run（status: running）', 'running'],
  ] as const)('同じ container へ再描画しても位置関係が保たれる（%s）', (_label, status) => {
    const view = createDraftView();
    const container = buildContainer();
    const state = validatingErrorState({ queryOptimizationRun: queryOptimizationRunFixture(status) });
    view(container, { state, navigate: jest.fn() });
    view(container, { state, navigate: jest.fn() });
    const setup = container.querySelector('.optimization__setup');
    const actions = container.querySelector('.draft__actions--secondary');
    expect(setup).not.toBeNull();
    expect(actions).not.toBeNull();
    expect(setup?.nextElementSibling).toBe(actions);
  });

  test('onRevalidate 未指定でもクリックで例外にならない', () => {
    const view = createDraftView();
    const container = buildContainer();
    view(container, { state: validatingErrorState(), navigate: jest.fn() });
    expect(() =>
      container.querySelector<HTMLButtonElement>('.draft__revalidate')!.click()
    ).not.toThrow();
  });
});

describe('手編集版の破棄確認（issue #40 症状 B）', () => {
  const MD = '## PubMed/MEDLINE\n\n```\n#1 x\n```\n';

  function userEditState(extra: Partial<AppState> = {}): AppState {
    return stateReady({
      currentFormulaMarkdown: MD,
      currentFormulaVersionId: 'fv-9',
      currentFormulaCreatedBy: 'user_edit',
      ...extra,
    });
  }

  test('user_edit の式で生成ボタンを押すと確認 UI が出て onGenerate は呼ばれない', () => {
    const onGenerate = jest.fn().mockResolvedValue(undefined);
    const view = createDraftView({ onGenerate });
    const container = buildContainer();
    view(container, { state: userEditState(), navigate: jest.fn() });

    expect(container.querySelector('.draft__discard-confirm')).toHaveProperty('hidden', true);
    container.querySelector<HTMLButtonElement>('.draft__generate')!.click();
    expect(onGenerate).not.toHaveBeenCalled();
    const confirm = container.querySelector('.draft__discard-confirm');
    expect(confirm).toHaveProperty('hidden', false);
    expect(confirm?.querySelector('[role="alert"]')?.textContent).toContain('fv-9');
    expect(confirm?.textContent).toContain('破棄');
  });

  test('確認メッセージは経路を特定しない文言（#/edit を名指ししない。レビュー指摘対応）', () => {
    // user_edit は #/edit の手編集保存だけでなく過大ヒットフィルタ承認（saveEditedFormula
    // 経由）でも付く。「#/edit で手編集した」と断定すると経路によっては事実と食い違うため、
    // draftView 側の文言は経路を特定しない表現でなければならない。
    const view = createDraftView();
    const container = buildContainer();
    view(container, { state: userEditState(), navigate: jest.fn() });
    container.querySelector<HTMLButtonElement>('.draft__generate')!.click();
    const message = container.querySelector('.draft__discard-message')?.textContent ?? '';
    expect(message).not.toContain('#/edit');
    expect(message).toContain('fv-9');
    expect(message).toContain('破棄');
  });

  test('初期描画時点では警告メッセージの本文は空（表示の瞬間に設定される。レビュー指摘対応）', () => {
    // role="alert" の live region は「内容の変更」で announce されるため、描画時に
    // 先に本文を入れてしまうと表示（hidden 解除）だけでは読み上げが発火しない。
    const view = createDraftView();
    const container = buildContainer();
    view(container, { state: userEditState(), navigate: jest.fn() });
    expect(container.querySelector('.draft__discard-message')?.textContent).toBe('');
  });

  test('確認 UI 表示時に「破棄して再生成する」ボタンへ focus() が呼ばれる（レビュー指摘対応）', () => {
    // window.confirm が提供していた「フォーカスが確認先へ移る」挙動を自前で用意する。
    // jsdom の detached document（createHTMLDocument）は activeElement を追従しないため、
    // ここでは focus() 呼び出し自体をスパイして検証する（実ブラウザでの実効性は E2E で
    // .draft__discard-confirm-btn への activeElement 遷移として別途確認する）。
    const onGenerate = jest.fn().mockResolvedValue(undefined);
    const view = createDraftView({ onGenerate });
    const container = buildContainer();
    view(container, { state: userEditState(), navigate: jest.fn() });
    const confirmBtn = container.querySelector<HTMLButtonElement>('.draft__discard-confirm-btn')!;
    const focusSpy = jest.spyOn(confirmBtn, 'focus');
    container.querySelector<HTMLButtonElement>('.draft__generate')!.click();
    expect(focusSpy).toHaveBeenCalledTimes(1);
  });

  test('「やめる」で閉じると本文もクリアされる（次回表示時に確実に announce されるため）', () => {
    const view = createDraftView();
    const container = buildContainer();
    view(container, { state: userEditState(), navigate: jest.fn() });
    container.querySelector<HTMLButtonElement>('.draft__generate')!.click();
    container.querySelector<HTMLButtonElement>('.draft__discard-cancel')!.click();
    expect(container.querySelector('.draft__discard-message')?.textContent).toBe('');
  });

  test('「やめる」で閉じると開いたきっかけの生成ボタンへ focus() が戻る（レビュー指摘対応）', () => {
    // 「やめる」自身が hidden 化した親ごと消えるため、フォーカスを明示的に戻さないと
    // 行き場を失って body に落ち、キーボード利用者が文書先頭へ飛ばされる。
    const view = createDraftView();
    const container = buildContainer();
    view(container, { state: userEditState(), navigate: jest.fn() });
    const generateBtn = container.querySelector<HTMLButtonElement>('.draft__generate')!;
    const focusSpy = jest.spyOn(generateBtn, 'focus');
    generateBtn.click();
    container.querySelector<HTMLButtonElement>('.draft__discard-cancel')!.click();
    expect(focusSpy).toHaveBeenCalledTimes(1);
  });

  test('確認 UI の「破棄して再生成する」で onGenerate が呼ばれ、確認 UI は閉じる', () => {
    const onGenerate = jest.fn().mockResolvedValue(undefined);
    const view = createDraftView({ onGenerate });
    const container = buildContainer();
    view(container, { state: userEditState(), navigate: jest.fn() });

    container.querySelector<HTMLButtonElement>('.draft__generate')!.click();
    container.querySelector<HTMLButtonElement>('.draft__discard-confirm-btn')!.click();

    expect(onGenerate).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.draft__discard-confirm')).toHaveProperty('hidden', true);
  });

  test('確認 UI の「やめる」で閉じるだけで onGenerate は呼ばれない', () => {
    const onGenerate = jest.fn().mockResolvedValue(undefined);
    const view = createDraftView({ onGenerate });
    const container = buildContainer();
    view(container, { state: userEditState(), navigate: jest.fn() });

    container.querySelector<HTMLButtonElement>('.draft__generate')!.click();
    container.querySelector<HTMLButtonElement>('.draft__discard-cancel')!.click();

    expect(onGenerate).not.toHaveBeenCalled();
    expect(container.querySelector('.draft__discard-confirm')).toHaveProperty('hidden', true);
  });

  test('createdBy が ai_draft なら確認無しで即実行する', () => {
    const onGenerate = jest.fn().mockResolvedValue(undefined);
    const view = createDraftView({ onGenerate });
    const container = buildContainer();
    view(container, {
      state: userEditState({ currentFormulaCreatedBy: 'ai_draft' }),
      navigate: jest.fn(),
    });
    container.querySelector<HTMLButtonElement>('.draft__generate')!.click();
    expect(onGenerate).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.draft__discard-confirm')).toHaveProperty('hidden', true);
  });

  test('createdBy が null（未生成含む）なら確認無しで即実行する', () => {
    const onGenerate = jest.fn().mockResolvedValue(undefined);
    const view = createDraftView({ onGenerate });
    const container = buildContainer();
    // currentFormulaCreatedBy が null でも、.draft__generate 自体は現式がなければ描画され
    // ないため、確認無し即実行の対象として現式ありの状態を使う。
    view(container, {
      state: stateReady({ currentFormulaMarkdown: MD, currentFormulaVersionId: 'fv-1' }),
      navigate: jest.fn(),
    });
    container.querySelector<HTMLButtonElement>('.draft__generate')!.click();
    expect(onGenerate).toHaveBeenCalledTimes(1);
  });
});

describe('過大ヒットフィルタ承認（fix-plan 2-1）', () => {
  function proposal(extra: Partial<ExcessFilterProposalEntry> = {}): ExcessFilterProposalEntry {
    return {
      formulaVersionId: 'fv-1',
      totalHits: 12345,
      candidates: [
        { label: '英語論文に限定', expression: 'english[la]', rationale: '非英語論文を除外するリスクあり' },
        { label: 'ヒトに限定', expression: 'humans[mh]', rationale: '未インデックス論文を除外するリスクあり' },
      ],
      error: null,
      ...extra,
    };
  }

  function stateWithProposal(extra: Partial<AppState> = {}): AppState {
    return stateReady({
      currentFormulaMarkdown: '## PubMed/MEDLINE\n\n```\n#1 x\n```\n',
      currentFormulaVersionId: 'fv-1',
      excessFilterProposal: proposal(),
      ...extra,
    });
  }

  test('提案があれば警告見出し・候補一覧・承認/見送りボタンを表示する', () => {
    const view = createDraftView();
    const container = buildContainer();
    view(container, { state: stateWithProposal(), navigate: jest.fn() });
    const section = container.querySelector('.draft__excess');
    expect(section).not.toBeNull();
    expect(section?.querySelector('h3')?.textContent).toContain('12,345 件');
    expect(section?.querySelector('h3')?.textContent).toContain('10,000 件');
    expect(section?.querySelectorAll('.draft__excess-item')).toHaveLength(2);
    expect(section?.textContent).toContain('english[la]');
    expect(section?.textContent).toContain('非英語論文を除外するリスク');
    expect(section?.querySelector('.draft__excess-apply')).not.toBeNull();
    expect(section?.querySelector('.draft__excess-dismiss')).not.toBeNull();
  });

  test('チェックするまで承認ボタンは無効、チェックした候補だけ onApplyExcessFilters に渡る', () => {
    const onApplyExcessFilters = jest.fn().mockResolvedValue(undefined);
    const view = createDraftView({ onApplyExcessFilters });
    const container = buildContainer();
    view(container, { state: stateWithProposal(), navigate: jest.fn() });
    const applyBtn = container.querySelector<HTMLButtonElement>('.draft__excess-apply')!;
    expect(applyBtn.disabled).toBe(true);
    applyBtn.click();
    expect(onApplyExcessFilters).not.toHaveBeenCalled();

    const checks = container.querySelectorAll<HTMLInputElement>('.draft__excess-check');
    checks[1]!.checked = true;
    checks[1]!.dispatchEvent(new Event('change'));
    expect(applyBtn.disabled).toBe(false);

    applyBtn.click();
    expect(onApplyExcessFilters).toHaveBeenCalledWith([
      expect.objectContaining({ label: 'ヒトに限定', expression: 'humans[mh]' }),
    ]);
    // 実行中はボタンが無効化される
    expect(applyBtn.disabled).toBe(true);
  });

  test('onApplyExcessFilters が reject したらエラー表示してボタンを戻す', async () => {
    const onApplyExcessFilters = jest.fn().mockRejectedValue(new Error('結合行が見つかりません'));
    const view = createDraftView({ onApplyExcessFilters });
    const container = buildContainer();
    view(container, { state: stateWithProposal(), navigate: jest.fn() });
    const check = container.querySelector<HTMLInputElement>('.draft__excess-check')!;
    check.checked = true;
    check.dispatchEvent(new Event('change'));
    const applyBtn = container.querySelector<HTMLButtonElement>('.draft__excess-apply')!;
    applyBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(container.querySelector('.draft__excess-error')?.textContent).toContain(
      '結合行が見つかりません'
    );
    expect(applyBtn.disabled).toBe(false);
  });

  test('「見送る」で onDismissExcessFilters が呼ばれる', () => {
    const onDismissExcessFilters = jest.fn();
    const view = createDraftView({ onDismissExcessFilters });
    const container = buildContainer();
    view(container, { state: stateWithProposal(), navigate: jest.fn() });
    container.querySelector<HTMLButtonElement>('.draft__excess-dismiss')!.click();
    expect(onDismissExcessFilters).toHaveBeenCalledTimes(1);
  });

  test('別バージョンの提案（stale）は表示しない', () => {
    const view = createDraftView();
    const container = buildContainer();
    view(container, {
      state: stateWithProposal({ currentFormulaVersionId: 'fv-2' }),
      navigate: jest.fn(),
    });
    expect(container.querySelector('.draft__excess')).toBeNull();
  });

  test('実行中は提案セクションを表示しない', () => {
    const view = createDraftView();
    const container = buildContainer();
    view(container, {
      state: stateWithProposal({ draftRun: runningState() }),
      navigate: jest.fn(),
    });
    expect(container.querySelector('.draft__excess')).toBeNull();
  });

  test('候補取得エラーは警告 + エラー文言のみ（承認ボタン無し）', () => {
    const view = createDraftView();
    const container = buildContainer();
    view(container, {
      state: stateWithProposal({
        excessFilterProposal: proposal({ candidates: [], error: 'LLM 503' }),
      }),
      navigate: jest.fn(),
    });
    const section = container.querySelector('.draft__excess');
    expect(section?.querySelector('.draft__excess-error')?.textContent).toContain('LLM 503');
    expect(section?.querySelector('.draft__excess-apply')).toBeNull();
    expect(section?.querySelector('.draft__excess-dismiss')).not.toBeNull();
  });

  test('候補 0 件（エラー無し）は手動絞り込みの案内を出す', () => {
    const view = createDraftView();
    const container = buildContainer();
    view(container, {
      state: stateWithProposal({
        excessFilterProposal: proposal({ candidates: [] }),
      }),
      navigate: jest.fn(),
    });
    expect(container.querySelector('.draft__excess-empty')?.textContent).toContain('#/edit');
  });
});

describe('readStoredProposal', () => {
  test('バージョン一致時のみ提案を返す', () => {
    const entry: ExcessFilterProposalEntry = {
      formulaVersionId: 'fv-1',
      totalHits: 20000,
      candidates: [],
      error: null,
    };
    expect(
      readStoredProposal({ ...INITIAL_STATE, currentFormulaVersionId: 'fv-1', excessFilterProposal: entry })
    ).toBe(entry);
    expect(
      readStoredProposal({ ...INITIAL_STATE, currentFormulaVersionId: 'fv-2', excessFilterProposal: entry })
    ).toBeNull();
    expect(readStoredProposal({ ...INITIAL_STATE, excessFilterProposal: entry })).toBeNull();
    expect(readStoredProposal({ ...INITIAL_STATE, currentFormulaVersionId: 'fv-1' })).toBeNull();
  });
});

describe('formatDraftProgress', () => {
  test('blockIndex 付きステップは「ブロック N/M」カウンタを出す', () => {
    expect(
      formatDraftProgress({ step: 'mesh-suggester', blockIndex: 0, blockCount: 3 })
    ).toContain('1/3');
  });

  test('blockIndex 無しステップはカウンタを出さない', () => {
    expect(formatDraftProgress({ step: 'filter-designer', blockCount: 2 })).not.toContain('/');
  });

  test('全ステップにラベルがある', () => {
    const steps: DraftProgress['step'][] = [
      'block-designer',
      'mesh-suggester',
      'freeword-designer',
      'line-hits',
      'filter-designer',
      'assemble',
      'save',
      'done',
    ];
    for (const step of steps) {
      expect(formatDraftProgress({ step, blockCount: 1 })).toBeTruthy();
    }
  });
});

describe('currentStepIndex', () => {
  // blockCount=2 のとき: 生成 4×2=8（idx 0-7）, 末尾 3（idx 8-10）, 検証 5（idx 11-15）
  test('progress 未設定なら 0', () => {
    expect(currentStepIndex(null, 2)).toBe(0);
    expect(currentStepIndex(undefined, 2)).toBe(0);
  });

  test('生成サブステップは blockIndex×4 + サブ位置', () => {
    expect(currentStepIndex({ phase: 'generating', step: 'block-designer', blockIndex: 0, blockCount: 2 }, 2)).toBe(0);
    expect(currentStepIndex({ phase: 'generating', step: 'line-hits', blockIndex: 0, blockCount: 2 }, 2)).toBe(3);
    expect(currentStepIndex({ phase: 'generating', step: 'mesh-suggester', blockIndex: 1, blockCount: 2 }, 2)).toBe(5);
  });

  test('生成末尾ステップはブロック分の後ろに並ぶ', () => {
    expect(currentStepIndex({ phase: 'generating', step: 'filter-designer', blockCount: 2 }, 2)).toBe(8);
    expect(currentStepIndex({ phase: 'generating', step: 'save', blockCount: 2 }, 2)).toBe(10);
  });

  test('生成 done は検証開始位置（=生成全完了）', () => {
    expect(currentStepIndex({ phase: 'generating', step: 'done', blockCount: 2 }, 2)).toBe(11);
  });

  test('検証ステップは生成全体の後ろに並ぶ', () => {
    expect(currentStepIndex({ phase: 'validating', step: 'line_hits' }, 2)).toBe(11);
    expect(currentStepIndex({ phase: 'validating', step: 'logging' }, 2)).toBe(15);
    expect(currentStepIndex({ phase: 'validating', step: 'done' }, 2)).toBe(16);
  });
});


test.each(['done', 'error', 'running'] as const)('除外通知は %s のとき実行中以外で表示する', (status) => {
  const container = buildContainer();
  const view = createDraftView();
  const run: DraftRunState = { ...runningState(), status, removedMeshHeadings: [
    { blockIndex: 0, blockId: '1', blockLabel: '対象', descriptor: 'Diabetic Retinopathy, Proliferative' },
  ] };
  view(container, { state: stateReady({ draftRun: run }), navigate: jest.fn() });
  const notice = container.querySelector('.draft__mesh-notice');
  if (status === 'running') expect(notice).toBeNull();
  else {
    expect(notice?.textContent).toContain('MeSH 辞書に無い見出しを式から外しました');
    expect(notice?.querySelector('li')?.textContent).toBe('#1 対象: Diabetic Retinopathy, Proliferative');
    expect(container.querySelector('.draft__error')?.textContent).toBe(status === 'done' ? '' : '生成に失敗しました: 不明なエラー');
  }
  view(container, { state: stateReady({ draftRun: { ...run, status: 'done', removedMeshHeadings: [] } }), navigate: jest.fn() });
  expect(container.querySelector('.draft__mesh-notice')).toBeNull();
});


test.each(['done', 'error', 'running'] as const)('置き換えだけ・除外との併存通知を %s で表示する', (status) => {
  for (const withRemoved of [false, true]) {
    const container = buildContainer();
    const run: DraftRunState = { ...runningState(), status,
      replacedMeshHeadings: [{ blockIndex: 0, blockId: '1', blockLabel: '対象', from: 'Tobacco', to: ['Tobacco Products', 'Nicotiana'] }],
      removedMeshHeadings: withRemoved ? [{ blockIndex: 0, blockId: '1', blockLabel: '対象', descriptor: 'Missing' }] : [],
    };
    createDraftView()(container, { state: stateReady({ draftRun: run }), navigate: jest.fn() });
    const notices = container.querySelectorAll('.draft__mesh-notice');
    expect(notices).toHaveLength(status === 'running' ? 0 : 1);
    if (status === 'running') continue;
    expect(notices[0]!.textContent).toContain('MeSH の同義語を正式な見出しに置き換えました');
    expect(notices[0]!.textContent).toContain('#1 対象: Tobacco → Tobacco Products、Nicotiana');
    expect(notices[0]!.querySelectorAll('ul')).toHaveLength(withRemoved ? 2 : 1);
    if (withRemoved) expect(notices[0]!.textContent).toContain('#1 対象: Missing');
  }
});

test.each(['括弧', 'フィルタ', '両方', 'なし'] as const)('%s の通知を既存の通知枠に表示する', (kind) => {
  const container = buildContainer();
  const run: DraftRunState = { ...runningState(), status: 'done',
    parenthesizedTerms: kind === '括弧' || kind === '両方'
      ? [{ blockIndex: 0, blockId: '1', blockLabel: '対象', term: 'a AND b' }] : [],
    filterNotice: kind === 'フィルタ' || kind === '両方' ? '研究デザインに RCT 以外（cohort）が含まれます。' : null,
  };
  createDraftView()(container, { state: stateReady({ draftRun: run }), navigate: jest.fn() });
  const notice = container.querySelector('.draft__mesh-notice');
  if (kind === 'なし') expect(notice).toBeNull();
  if (run.parenthesizedTerms!.length) {
    expect(notice?.textContent).toContain('検索語の中の AND / OR を括弧で囲みました');
    expect(notice?.querySelector('li')?.textContent).toBe('#1 対象: (a AND b)');
  }
  if (run.filterNotice) expect(notice?.textContent).toContain(run.filterNotice);
  if (kind === 'フィルタ') expect(notice?.querySelector('ul')).toBeNull();
});

test.each([
  ['write_formula', '式の書き込み'], ['check', '書式の検査'], ['count', '件数の測定'], ['mesh', 'MeSH の照会'], ['submit', '提出'], [null, null],
] as const)('道具による生成を一行で表示し経過時間を維持する: %s', (lastCommand, label) => {
  const progress: DraftProgress = { step: 'agent', blockCount: 1, agent: { modelCalls: 5, measurements: 3, maxMeasurements: 20, submissions: 0, maxSubmissions: 4, lastCommand, lastExitCode: null } };
  const container = buildContainer();
  const view = createDraftView();
  view(container, { state: stateReady({ draftRun: { ...runningState(), progress: { ...progress, phase: 'generating' } } }), navigate: jest.fn() });
  const status = container.querySelector('.draft__status')!.textContent;
  expect(status).toContain('AI が検索式を作成中（測定 3 / 20 回、提出 0 / 4 回）');
  if (label) expect(status).toContain(`直前の操作: ${label}`);
  else expect(status).not.toContain('直前の操作');
  expect(status).toContain('経過');
  expect(container.querySelector('.draft__step-block')).toBeNull();
  expect(currentStepIndex({ ...progress, phase: 'generating' }, 1)).toBe(0);
  view(container, { state: stateReady(), navigate: jest.fn() });
});

test('一覧表の後に元の式と凡例を畳み、同じ版では開いたままにする', () => {
  const container = buildContainer();
  const view = createDraftView();
  const state = stateReady({
    currentFormulaMarkdown: '## PubMed\n```\n#1 a[mh]\n#2 b[tiab]\n#3 #1 AND #2\n```',
    currentFormulaVersionId: 'v1',
    validationResult: { formulaVersionId: 'v1', summary: validationSummary() },
  });
  const render = () => view(container, { state, navigate: jest.fn() });
  render();
  const original = () => container.querySelector<HTMLDetailsElement>('.draft__formula > .formula-table + details')!;
  expect(original().open).toBe(false);
  expect(original().querySelector('summary')!.textContent).toBe('元の検索式を見る');
  expect(original().querySelector('.draft__legend')).not.toBeNull();
  expect(container.querySelectorAll('.draft__block--combination .draft__block-expr')).toHaveLength(1);
  expect(container.querySelector('.formula-table code')!.textContent).toBe('#3 = #1 AND #2');
  expect(container.querySelector('.formula-table')!.textContent).toContain('PubMed で 1,200 件');
  original().open = true;
  render();
  expect(original().open).toBe(true);
  state.currentFormulaMarkdown = 'broken';
  render();
  expect(container.querySelector('pre.draft__formula--raw')!.previousElementSibling!.textContent).toContain('表に分けられない');
});
