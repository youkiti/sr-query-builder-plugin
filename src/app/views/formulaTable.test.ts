import { setUiLanguage } from '@/lib/i18n';
import { INITIAL_STATE, type AppState } from '../store';
import { createFormulaTableRenderer } from './formulaTable';

const words = (n: number) => Array.from({ length: n }, (_, i) => `t${i}[tiab]`).join(' OR ');
const markdown = (expression: string) => '## PubMed\n```\n#1 ' + expression + '\n```';
const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

function draw(expression: string, render = createFormulaTableRenderer(), version = 'v1') {
  const md = markdown(expression);
  const state = { ...INITIAL_STATE, currentFormulaVersionId: version, currentFormulaMarkdown: md };
  const root = render(document, state, md)!;
  document.body.replaceChildren(root);
  return root;
}

afterEach(() => {
  document.body.replaceChildren();
  setUiLanguage('ja');
  if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
  else Reflect.deleteProperty(navigator, 'clipboard');
});

test('14 語まで開閉なし。15 語でフォーカスと aria-controls の対象を保つ', () => {
  expect(draw(words(14)).querySelector('.formula-table__toggle')).toBeNull();
  const root = draw(words(15));
  const button = root.querySelector<HTMLButtonElement>('.formula-table__toggle')!;
  const tail = document.getElementById(button.getAttribute('aria-controls')!)!;
  expect(tail.hidden).toBe(true);
  expect(tail.textContent).toContain('t14[tiab]');
  expect(button.textContent).toBe('残り 1 語を開く');
  expect(button.getAttribute('aria-expanded')).toBe('false');
  button.focus();
  button.click();
  expect(document.activeElement).toBe(button);
  expect(button.textContent).toBe('14 語まで畳む');
  expect(button.getAttribute('aria-expanded')).toBe('true');
  expect(tail.hidden).toBe(false);
  button.click();
  expect(tail.hidden).toBe(true);
});

test('段ごとに開閉し、言語を変えても同じ版だけ保持する', () => {
  const render = createFormulaTableRenderer();
  const buttons = (version: string) =>
    draw(`(${words(16)}) AND (${words(15)})`, render, version).querySelectorAll<HTMLButtonElement>('.formula-table__toggle');
  buttons('v1')[0]!.click();
  setUiLanguage('en');
  const current = buttons('v1');
  expect(current[0]!.getAttribute('aria-expanded')).toBe('true');
  expect(current[1]!.getAttribute('aria-expanded')).toBe('false');
  expect(document.body.textContent).toContain('Part 2');
  expect(current[1]!.textContent).toBe('Show remaining terms (1)');
  expect(buttons('v2')[0]!.getAttribute('aria-expanded')).toBe('false');
});

test('入れ子の項目は分割せず、先頭なら 14 語を超えても見せる', () => {
  const root = draw(`(${words(13)} OR (x[mh] AND y[tiab]) OR z) AND a`);
  expect(root.querySelector('.formula-table__toggle')?.textContent).toBe('残り 3 語を開く');
  expect(root.querySelector('[hidden] .formula-table__expression')?.textContent).toBe('(x[mh] AND y[tiab])');
  const first = draw(`(((${words(15)}) AND y) OR z) AND a`);
  expect(first.querySelector('.formula-table__toggle')?.textContent).toBe('残り 1 語を開く');
});

test.each(['成功', '拒否', '未対応'])('コピーの通知 %s', async mode => {
  const writeText = jest.fn(async () => {
    if (mode === '拒否') throw new Error('denied');
  });
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true, value: mode === '未対応' ? undefined : { writeText },
  });
  const root = draw('x[tiab]');
  root.querySelector('button')!.click();
  await Promise.resolve();
  const message = root.querySelector('[aria-live="polite"]')!.textContent;
  expect(message).toContain(mode === '成功' ? 'コピーしました' : 'コピーできませんでした');
  if (mode === '成功') expect(writeText).toHaveBeenCalledWith('# #1（条件なし）\nx[tiab]');
  expect(draw('x[mh] OR y[pt]').querySelector('button')!.disabled).toBe(true);
});

test('0 件とエラーを区別し、分解できない行は色分けして残す', () => {
  const md = markdown('x[mh]\n#2 y[tiab] AND\n#3 z\n#4 #1 AND #2');
  const state: AppState = {
    ...INITIAL_STATE, currentFormulaMarkdown: md, currentFormulaVersionId: 'v/1',
    validationResult: { formulaVersionId: 'v/1', summary: {
      lineHits: ['x[mh]', 'y[tiab] AND', 'z', '#1 AND #2'].map((expression, i) => ({
        blockId: String(i + 1), expression, expandedQuery: '', hitCount: i * 1000, error: i === 1 ? 'error' : null,
      })),
      finalQuery: { finalQuery: '', totalHits: 0, captureRate: 0, capturedPmids: [], missedPmids: [] },
      finalQueryError: null, mesh: [], meshFrequency: [], meshError: null, meshHierarchy: [],
      meshMermaid: '', meshHierarchyError: null, eligibleSeedCount: 0, totalSeedCount: 0, loggedValidationIds: [],
    } },
  };
  const root = createFormulaTableRenderer()(document, state, md)!;
  expect(root.textContent!.match(/PubMed で [\d,]+ 件/g)).toEqual(['PubMed で 3,000 件', 'PubMed で 0 件', 'PubMed で 2,000 件']);
  expect(root.querySelector('.draft__block .draft__term--freeword')?.textContent).toBe('y[tiab]');
  expect(root.textContent).toContain('#2 は表に分けられない');
  expect(root.querySelector('a')!.download).toBe('search-formula-table-v-1.html');
  expect(root.querySelector('a')!.href).toMatch(/^data:text\/html/);
  // 別の式で測った結果が同じ版 ID に付いていても、式の違う行と組み合わせの行には出さない。
  state.validationResult!.summary.lineHits[2]!.expression = 'other';
  const stale = createFormulaTableRenderer()(document, state, md)!;
  expect(stale.textContent!.match(/PubMed で [\d,]+ 件/g)).toEqual(['PubMed で 0 件']);
});

test('表の見出し、スクロール領域、条件の説明とリンクを結び付ける', () => {
  const root = draw('x OR (y AND z)');
  const region = root.querySelector<HTMLElement>('[role="region"]')!;
  expect(region.tabIndex).toBe(0);
  expect(region.getAttribute('aria-label')).toContain('#1');
  expect(region.querySelector('table')!.getAttribute('aria-labelledby')).toBe(root.querySelector('h4')!.id);
  expect(region.querySelectorAll('th[scope="col"]')).toHaveLength(4);
  expect(region.querySelectorAll('th[scope="row"]')).toHaveLength(2);
  expect(root.textContent).toContain('1a は、条件なしで拾います。1b の両方の条件');
  expect(root.querySelector('a[href="#/blocks"]')!.textContent).toBe('ブロック承認を開く');
  setUiLanguage('en');
  expect(draw('x OR (y AND z)').querySelector('a[href="#/blocks"]')!.textContent).toBe('Open Search block approval');
});

test('数字だけの ID に名前を付け、NOT だけの行を条件の範囲に入れない', () => {
  const md = markdown('x OR (a AND b AND c) OR (y NOT z) OR (d AND e)\n#1A x[pt]');
  const state = {
    ...INITIAL_STATE, currentFormulaVersionId: 'v1', currentFormulaMarkdown: md,
    blocksDraft: {
      blocks: [{ blockLabel: ' ARDS ', description: '', aiGenerated: false, note: '' }],
      combinationExpression: '#1',
    },
  };
  const root = createFormulaTableRenderer()(document, state, md)!;
  expect(Array.from(root.querySelectorAll('h4'), h => h.textContent)).toEqual(['#1 ARDS', '#1A']);
  expect(root.textContent).toContain('ブロック名は、いまの「ブロック承認」の内容から付けています。');
  state.blocksDraft.blocks.push({ ...state.blocksDraft.blocks[0]!, blockLabel: 'ECMO' });
  const other = createFormulaTableRenderer()(document, state, md)!;
  expect(other.querySelector('h4')!.textContent).toBe('#1');
  expect(other.textContent).not.toContain('ブロック名は');
  expect(root.textContent).toContain('1b、1d のすべての条件');
  expect(root.textContent).toContain('条件付き（NOT で除いた候補）');
});
