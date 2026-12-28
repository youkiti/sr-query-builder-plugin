import { setUiLanguage } from '@/lib/i18n';
import { buildBlockTable } from '@/lib/search-formula-md/blockTable';
import { copyText, reviewHtml, type DisplayBlock } from './formulaTableText';

function block(id: string, expression: string, label = ''): DisplayBlock {
  return { id, heading: '#' + id + label, expression, isCombination: false, table: buildBlockTable(id, expression) };
}

afterEach(() => setUiLanguage('ja'));

test('コピーは対象語、元の候補、分解できない式を空行で区切る', () => {
  const candidate = '(("lung"[tiab] OR "pulmonary"[tiab]) AND "injury"[mh])';
  const blocks = [
    block('1', `a[mh] OR "ards"[tiab] OR "a b"[tiab:~3] OR ${candidate} OR (x[pt] AND y[mh])`, ' ARDS'),
    block('2', 'trial[pt] OR a[mh]'),
    block('3', 'a AND'),
    { ...block('4', '#1 AND #2'), isCombination: true },
  ];
  expect(copyText(blocks)).toBe([
    '# #1 ARDS（条件なし）', '"ards"[tiab]', '"a b"[tiab:~3]', '',
    '# #1 ARDS（条件付き）', candidate, '', '# #3（表に分けられなかった式）', 'a AND',
  ].join('\n'));
  expect(copyText([block('1', 'x[tiab]')])).toBe('# #1（条件なし）\nx[tiab]');
  expect(copyText([block('1', 'x[mh]')])).toBe('');
});

test('査読用 HTML は全語、組み合わせ、実測値だけを含み、すべての入力をエスケープする', () => {
  const terms = Array.from({ length: 17 }, (_, i) => `t${i}[tiab]`);
  const html = reviewHtml('<script>x</script>', 'v<1>', [
    { ...block('1', terms.join(' OR ') + ' OR (a AND b)', ' <img>'), hits: 1234 },
    block('2', '"<tag>&"[mh]'), block('3', '<iframe> AND'),
    { ...block('4', '#1 AND #2'), isCombination: true, hits: 0 },
  ]);
  expect(html).toMatch(/^<!doctype html>/);
  expect(html).toContain('<meta charset="utf-8">');
  expect(html).toContain('<title>検索式の一覧表（査読用）</title>');
  expect(html).toContain('<h1>検索式の一覧表（査読用）</h1><p>&lt;script&gt;x&lt;/script&gt; · 版 v&lt;1&gt;</p>');
  expect(html).toContain('<h2 id="block-0">#1 &lt;img&gt;</h2><p>PubMed で 1,234 件</p>');
  expect(html).toContain('<h2 id="block-1">#2</h2><table');
  expect(html).toContain('<p><strong>この資料は検索には使えません。検索には、アプリの「エクスポート」に出る検索式を使ってください。</strong></p>');
  expect(html).toContain('両方の条件');
  expect(html).toContain('行番号');
  expect(html).toContain('#4 = #1 AND #2');
  expect(html.match(/PubMed で [\d,]+ 件/g)).toEqual(['PubMed で 0 件', 'PubMed で 1,234 件']);
  for (const term of terms) expect(html).toContain(term);
  expect(html).not.toMatch(/<(?:a |button|script|img|iframe|tag)/);
  for (const value of ['&lt;script&gt;', '&lt;img&gt;', '&lt;tag&gt;&amp;', '&lt;iframe&gt;', 'v&lt;1&gt;', '表に分けられない']) {
    expect(html).toContain(value);
  }
  setUiLanguage('en');
  const draft = reviewHtml('', null, [block('1', 'a AND b')]);
  expect(draft).toContain('lang="en"');
  expect(draft).toContain('<title>Search formula by block (for peer review)</title>');
  expect(draft).toContain('<h1>Search formula by block (for peer review)</h1><p>Unsaved edits</p>');
  expect(draft).toContain('Save the edits first');
  expect(draft).toContain('Part 2');
  expect(draft).not.toContain('PubMed results');
});
