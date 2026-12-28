import { buildBlockTable } from './blockTable';

const table = (expression: string, id = '1') => buildBlockTable(id, expression)!;

test('最上位の OR だけを平らにし、種類順と種類内の出現順を保つ', () => {
  const result = table('((z[tiab] OR a[mh:noexp]) OR ("a b"[tiab:~3] OR foo bar) OR z[tiab] OR y[tw])');
  expect(result.rows.map(r => [r.number, r.kind, r.count])).toEqual([
    ['1a', 'mesh', 1], ['1b', 'freeword', 3], ['1c', 'proximity', 1], ['1d', 'other', 1],
  ]);
  expect(result.rows[1]!.stages[0]!.items.map(i => i.text)).toEqual(['z[tiab]', 'z[tiab]', 'y[tw]']);
});

test('AND を優先せず左からまとめる', () => {
  const first = table('a OR b AND c').rows;
  expect(first).toHaveLength(1);
  expect(first[0]!.stages.map(s => [s.join, s.count])).toEqual([[null, 2], ['AND', 1]]);
  expect(table('a AND b OR c').rows.map(r => [r.kind, r.source])).toEqual([
    ['other', ''], ['conditional', 'a AND b'],
  ]);
});

test('AND の右を段に分け、NOT の右の束と OR 内の束は項目にまとめる', () => {
  const [row] = table('((a OR (b AND c)) AND (d NOT (e AND f)))').rows;
  expect(row!.stages.map(s => [s.join, s.count, s.items.map(i => i.text)])).toEqual([
    [null, 3, ['a', '(b AND c)']], ['AND', 1, ['d']], ['NOT', 2, ['(e AND f)']],
  ]);
  expect(row!.count).toBe(6);
  expect(table('a AND b NOT c').rows[0]!.stages.map(s => s.join)).toEqual([null, 'AND', 'NOT']);
});

test('条件を示す範囲から NOT だけの行を除く', () => {
  const expr = 'x[tiab] OR y[mh] OR (a AND b) OR (c NOT d) OR (e AND f) OR (g AND h)';
  expect(table(expr).condition).toEqual({ plain: '1a〜1b', required: ['1c', '1e〜1f'], both: true });
  expect(table('x OR (a AND b NOT c)').condition).toEqual({ plain: '1a', required: ['1b'], both: false });
  expect(table(expr, '2A').condition).toBeNull();
  for (const only of ['x OR (y NOT z)', 'x OR y', 'x AND y']) expect(table(only).condition).toBeNull();
});

test('行番号は z の後に aa、数字以外の ID には区切りを付ける', () => {
  expect(table(Array(28).fill('(a AND b)').join(' OR ')).rows.slice(25).map(r => r.number))
    .toEqual(['1z', '1aa', '1ab']);
  for (const id of ['2A', 'RCTfilter']) expect(table('x', id).rows[0]!.number).toBe(id + '-a');
});

const cases: [string, string[]][] = [
  ['x-OR-y[tiab] OR AND-gate[tiab]', ['x-OR-y[tiab]', 'AND-gate[tiab]']],
  ['x/NOT OR OR/y OR x*AND OR NOT*x OR x_OR OR AND_1', ['x/NOT', 'OR/y', 'x*AND', 'NOT*x', 'x_OR', 'AND_1']],
  ['"a"[tiab]OR"b"[tiab]', ['"a"[tiab]', '"b"[tiab]']],
  ['(a)OR(b)', ['a', 'b']],
  ['((a OR b) OR c) AND (d OR (e AND f)) NOT (g NOT h)', 'a b c d e f g h'.split(' ')],
  ['"Oral and Maxillofacial" OR "A AND B" [tiab]', ['"Oral and Maxillofacial"', '"A AND B" [tiab]']],
  ['"2000"[dp] : "2024"[dp] OR foo bar', ['"2000"[dp] : "2024"[dp]', 'foo bar']],
  ['a and b or c not d OR ANDROID OR x[A OR B]', ['a and b or c not d', 'ANDROID', 'x[A OR B]']],
  ['x[tiab] OR x[mh] OR x[tiab] OR ("a b"[tiab:~3] AND (x OR y))',
    ['x[tiab]', 'x[mh]', 'x[tiab]', '"a b"[tiab:~3]', 'x', 'y']],
  ['(trial[pt] OR random*[tiab]) NOT (animals[mh] NOT humans[mh])',
    ['trial[pt]', 'random*[tiab]', 'animals[mh]', 'humans[mh]']],
];

test.each(cases)('出現回数と元の表記を保つ %s', (source, expected) => {
  const rows = table(source, source.includes('[pt]') ? 'RCTfilter' : '1').rows;
  const terms = rows.flatMap(row => row.stages.flatMap(s => s.items.flatMap(i => i.terms)));
  expect(terms.map(term => term.text).sort()).toEqual([...expected].sort());
  let rest = source;
  for (const term of terms.sort((a, b) => a.start - b.start)) {
    const index = rest.indexOf(term.text);
    expect(index).toBeGreaterThanOrEqual(0);
    expect(rest.slice(0, index)).toMatch(/^(?:AND|OR|NOT|[()\s])*$/);
    rest = rest.slice(index + term.text.length);
  }
  expect(rest).toMatch(/^[)\s]*$/);
});

test.each([
  '', '  ', '(', '(a', 'a)', '()', '( )', '"a', 'a"', 'a[', 'a]', 'a[[tiab]]', 'a[]',
  '“head OR neck”[tiab]', 'a[tiab] OR “b c”[tiab]',
  'AND a', 'a OR', 'a NOT', 'a OR AND b', 'a AND NOT b', 'a NOT NOT b', '(OR x)', 'a AND ()',
  'a[tiab] b[tiab]', 'a[tiab] (b[tiab])', '"a" "b"[tiab]', '(a) b', '(a)(b)', '(a) b AND c',
  '('.repeat(1000) + 'a' + ')'.repeat(1000),
])('推測で補わない %s', source => {
  expect(buildBlockTable('1', source)).toBeNull();
});

test('長い左結合の列は再帰でたどらない', () => {
  expect(table(Array(12000).fill('x').join(' OR ')).rows[0]!.count).toBe(12000);
});
