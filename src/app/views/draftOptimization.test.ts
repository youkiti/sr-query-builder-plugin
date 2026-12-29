import { createDraftView } from './draftView';
import { INITIAL_STATE, type AppState } from '../store';
import { setUiLanguage } from '@/lib/i18n';

afterEach(() => setUiLanguage('ja'));

test('language rerender updates retained announcements and stop button', () => {
  jest.useFakeTimers();
  const container = document.createElement('div');
  const current = state();
  const view = createDraftView();
  view(container, { state: current, navigate: jest.fn() });
  const announcement = container.querySelector('.optimization__announcement');
  const stop = container.querySelector('.optimization__stop');
  setUiLanguage('en');
  view(container, { state: current, navigate: jest.fn() });
  expect(container.querySelector('.optimization__announcement')).toBe(announcement);
  expect(announcement!.textContent).toContain('Auto-tuning is running.');
  expect(container.querySelector('.optimization__stop')).toBe(stop);
  expect(stop!.textContent).toBe('Stop and review candidates');
  expect(container.querySelector('.optimization__notice')?.textContent).toBe(
    '⚠ AI-generated search formulas are drafts. They may retrieve many irrelevant records. To improve precision, have a researcher experienced in building search formulas or a librarian check and refine the formula before you use it. A long formula with many terms is not necessarily correct.',
  );
});

function state(): AppState {
  return { ...INITIAL_STATE,
    project: { projectId: 'p', spreadsheetId: 's', driveFolderId: 'd', title: '研究' },
    blocksDraft: { blocks: [{ blockLabel: '疾患', description: '', note: '', aiGenerated: false }], combinationExpression: '#1' },
    protocolDraftPersisted: true,
    queryOptimizationSetup: { projectId: 'p', status: 'ready', maxHits: '123', maxIterations: '2', seedCount: 0, error: null },
    queryOptimizationRun: { status: 'running', projectId: 'p', runId: 'r', maxHits: 123, maxIterations: 2,
      seedCount: 0, startedAtMs: 1000, finishedAtMs: null, progress: { step: 'revalidating', iterations: 1,
        bestTotalHits: 140, bestCapturedSeedCount: 0, trial: null },
      trials: [], meshContext: [], stopRequested: false, result: null, error: null },
  };
}
afterEach(() => { jest.restoreAllMocks(); jest.useRealTimers(); document.body.innerHTML = ''; });

test('情報取得回数は通知値を表示し、未通知なら情報要求の履歴から数える', () => {
  jest.useFakeTimers();
  const container = document.createElement('div');
  const current = state();
  const run = current.queryOptimizationRun!;
  run.trials = [{ kind: 'information', candidateId: 'request', formula: { blocks: [], combinationExpression: null },
    accepted: false, reason: '情報取得', rationale: '', before: null, after: null, apiEvents: [] }];
  const render = createDraftView();
  render(container, { state: current, navigate: jest.fn() });
  expect(container.querySelector('.optimization__metrics')!.textContent).toContain('情報取得: 1 / 最大 3 回');
  expect(container.querySelector('.optimization__metrics')!.textContent).toContain('試行回数: 0 / 最大 2');
  run.progress.informationTrials = 2;
  render(container, { state: current, navigate: jest.fn() });
  expect(container.querySelector('.optimization__metrics')!.textContent).toContain('情報取得: 2 / 最大 3 回');
});

test('6 指標と現在段階を表示し、進捗更新で focus を呼ばず、全体の割合を出さない', () => {
  jest.useFakeTimers({ now: 1000 });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const focus = jest.spyOn(HTMLElement.prototype, 'focus');
  const render = createDraftView();
  const current = state();
  render(container, { state: current, navigate: jest.fn() });
  expect(container.querySelectorAll('.optimization__metrics > span')).toHaveLength(6);
  expect(container.querySelector('.optimization__metrics')!.textContent).toContain('最良候補の件数: 140 件');
  expect(container.querySelector('[aria-current=step]')!.textContent).toBe('再検証');
  expect(container.querySelector('progress')).toBeNull();
  expect(container.textContent).toContain('検証対象シードがありません');
  expect(container.querySelector('.optimization__status')!.getAttribute('aria-live')).toBe('polite');
  jest.advanceTimersByTime(2000);
  expect(container.textContent).toContain('経過時間: 2秒');
  current.queryOptimizationRun!.progress.bestTotalHits = 110;
  current.queryOptimizationRun!.progress.step = 'measuring';
  render(container, { state: current, navigate: jest.fn() });
  expect(container.querySelector('[aria-current=step]')!.textContent).toBe('実測');
  expect(focus).not.toHaveBeenCalled();
  container.remove();
  jest.advanceTimersByTime(1000);
  expect(jest.getTimerCount()).toBe(0);
});

test('入力を label で包み、詳細設定に反復上限を置き、エラーを alert で表示する', () => {
  const container = document.createElement('div');
  const current = state();
  current.queryOptimizationRun!.status = 'error';
  current.queryOptimizationRun!.error = '目安件数は正の整数で指定してください。';
  createDraftView()(container, { state: current, navigate: jest.fn() });
  const hits = container.querySelector('.optimization__setup label > input[type=number]')!;
  expect(hits.parentElement!.textContent).toBe('目安件数');
  const note = container.querySelector(`#${hits.getAttribute('aria-describedby')}`)!;
  expect(hits.parentElement!.nextElementSibling).toBe(note);
  expect(note.textContent).toBe('スクリーニングする量の目安です。超えても検索式の誤りではなく、適格な文献を落としてまで合わせるものではありません。');
  expect(container.querySelector('.optimization__setup details label')!.textContent).toContain('反復上限');
  expect(container.querySelector('.optimization__setup [role=alert]')!.textContent).toContain('正の整数');
  expect(container.querySelector('.optimization__start')!.textContent).toBe('検索式を作成・自動調整する');
});

test('停止は callback を呼び、停止要求済みならボタンを無効にする', () => {
  jest.useFakeTimers();
  const container = document.createElement('div');
  const stop = jest.fn();
  const current = state();
  const render = createDraftView({ onStopOptimization: stop });
  render(container, { state: current, navigate: jest.fn() });
  container.querySelector<HTMLButtonElement>('.optimization__stop')!.click();
  expect(stop).toHaveBeenCalledTimes(1);
  current.queryOptimizationRun!.stopRequested = true;
  render(container, { state: current, navigate: jest.fn() });
  expect(container.querySelector<HTMLButtonElement>('.optimization__stop')!.disabled).toBe(true);
});


test('検索式の有無にかかわらず見出し直後に注意が1つあり、一覧表より前に出る', () => {
  const container = document.createElement('div');
  const current = state();
  current.queryOptimizationRun = null;
  const render = createDraftView();
  for (const formula of [null, '## PubMed\n```\n#1 a\n#2 b\n#3 #1 AND #2\n```']) {
    current.currentFormulaMarkdown = formula;
    render(container, { state: current, navigate: jest.fn() });
    const notices = container.querySelectorAll('.optimization__notice');
    expect(notices).toHaveLength(1);
    expect(container.querySelector('h2')!.nextElementSibling).toBe(notices.item(0));
    if (formula) {
      const table = container.querySelector('.formula-table')!;
      expect(notices.item(0).compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  }
});

test('実行中の再描画でも注意は見出し直後に1つだけで、実行状況の要素を保つ', () => {
  jest.useFakeTimers();
  const container = document.createElement('div');
  const current = state();
  const render = createDraftView();
  render(container, { state: current, navigate: jest.fn() });
  const status = container.querySelector('section.optimization__status');
  expect(status).not.toBeNull();
  for (let i = 0; i < 3; i += 1) {
    render(container, { state: current, navigate: jest.fn() });
    expect(container.querySelectorAll('.optimization__notice')).toHaveLength(1);
    expect(container.querySelector('h2 + .optimization__notice')!.nextElementSibling).toBe(status);
  }
});

test('密な再描画でも経過時間のタイマーは1つだけで、完了時には解除する', () => {
  jest.useFakeTimers({ now: 1000 });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const current = state();
  const render = createDraftView();
  for (let i = 0; i < 100; i += 1) {
    render(container, { state: current, navigate: jest.fn() });
    expect(jest.getTimerCount()).toBe(1);
  }
  jest.advanceTimersByTime(2000);
  expect(container.textContent).toContain('経過時間: 2秒');
  current.queryOptimizationRun!.status = 'ready';
  current.queryOptimizationRun!.finishedAtMs = 3000;
  render(container, { state: current, navigate: jest.fn() });
  expect(jest.getTimerCount()).toBe(0);
  expect(container.textContent).toContain('経過時間: 2秒');
});

test.each(['claude-opus-5-6', 'gemini-3.5-flash'])('下書きの注意と選択モデル %s の実行前費用を示す', (model) => {
  const container = document.createElement('div');
  const current = state();
  current.queryOptimizationSetup = { projectId: 'p', status: 'ready', maxHits: '2000', maxIterations: '2', seedCount: 1, error: null, model };
  createDraftView()(container, { state: current, navigate: jest.fn() });
  expect(container.querySelector('.optimization__notice')?.textContent).toBe(
    '⚠ AI が作る検索式は下書きです。関係のない文献を多く拾うことがあります。precision（適合率）を上げるために、検索式の作成経験がある研究者か図書館員が、使う前に確かめて調整してください。式が長く語が多くても、正しいとは限りません。',
  );
  expect(container.querySelector('.optimization__cost-notice')?.textContent).toContain(model === 'claude-opus-5-6' ? '約 0.47 ドル以下（2026-12-23' : 'このモデルの費用の目安は測っていません');
  expect(container.querySelector('.optimization__cost-notice a')?.getAttribute('href')).toContain('#benchmark');
});
