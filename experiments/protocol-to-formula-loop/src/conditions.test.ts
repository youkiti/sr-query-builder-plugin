/** @jest-environment node */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { procedureBody } from './leakCheck';
import { loadConditions, validateConditions } from './conditions';

test('v1app2 の実行条件は版名を除いて v1app と一致する', () => {
  expect(loadConditions('v1app2')).toEqual({ ...loadConditions('v1app'), version: 'v1app2' });
});

test.each([['v1appgl', 'gemini-3.5-flash-lite']])(
  'アプリの Gemini 版を読み込む: %s', (version, model) => {
    expect(loadConditions(version)).toMatchObject({ version, model, runner: 'app-gemini', tools: ['submit'],
      maxMeasurements: 20, maxSubmissions: 4 });
    expect(loadConditions(version).thinkingLevel).toBeUndefined();
  });

test.each([['submit'], ['check', 'count', 'mesh', 'submit']].map((tools) => [tools]))(
  'アプリの Gemini 版で採点用の提出を含む道具を受け付ける: %j', (tools) => {
    const value = { ...loadConditions('v1appgl'), tools };
    expect(validateConditions(value, 'v1appgl')).toEqual(value);
  });

test.each([{ table: false }, { table: true }, { seeds: { label: 'seed', max: 1 } }, { combine: { from: 'v1', k: 3 } },
  { hitsLimit: 10 }, { tools: ['submit', 'titles'] }, { tools: ['submit', 'outside'] }, { tools: ['submit', 'seeds'] },
  { tools: [] }, { tools: ['check'] }, { provider: 'gemini' }, { thinkingLevel: 'low' }, { thinkingLevel: 'medium' },
  { thinkingLevel: 'high' }, { model: 'gemini-latest' }, { model: 'google/gemini-2.0-flash' }])(
  'アプリの Gemini 版で併用できない条件を拒否する: %j', (change) => {
    expect(() => validateConditions({ ...loadConditions('v1appgl'), ...change }, 'v1appgl')).toThrow();
  });

test.each(['alibaba', 'z-ai', 'a.b-2', 'deepinfra/bf16'])('OpenRouter の提供元と固定モデルを受け付ける: %s', (provider) => {
  const conditions = { ...loadConditions('v0'), runner: 'openrouter-api', model: 'qwen/qwen3.8-flash', provider };
  expect(validateConditions(conditions, 'v0')).toEqual(conditions);
});

test.each([undefined, null, 1, '', 'Alibaba', '-alibaba', 'z_ai', 'a/b/c', 'a/', '/b', 'a/-b', 'a b'])('OpenRouter の提供元は必須で形式も検査する: %j', (provider) => {
  expect(() => validateConditions({ ...loadConditions('v1q27'), provider }, 'v1q27')).toThrow('提供元の指定が不正です');
});

test.each([undefined, 'claude-subagent', 'gemini-api'])('他の実行役では提供元とスラッシュ付きモデルを拒否する: %j', (runner) => {
  expect(() => validateConditions({ ...loadConditions('v0'), runner, provider: 'alibaba' }, 'v0')).toThrow('提供元の指定が不正です');
  expect(() => validateConditions({ ...loadConditions('v0'), runner, model: 'qwen/qwen3.8-flash' }, 'v0')).toThrow('固定 ID');
});

test.each(['qwen3.8-flash', 'qwen/a/b', 'qwen/qwen3.8-flash:free', '~qwen/model', 'qwen/~model',
  'qwen/latest', 'latest/model', 'qwen/model-latest-1', '/model', 'qwen/'])('OpenRouter の不正なモデルを拒否する: %s', (model) => {
  expect(() => validateConditions({ ...loadConditions('v1q27'), model }, 'v1q27')).toThrow('固定 ID');
});

test.each([undefined, 'low', 'medium', 'high'])('OpenRouter の推論の強さを受け付ける: %j', (thinkingLevel) => {
  const conditions = { ...loadConditions('v1q27'), thinkingLevel };
  expect(validateConditions(conditions, 'v1q27')).toEqual(conditions);
});

test.each(['', 'HIGH', 'minimal', null, 1, true, {}, []])('OpenRouter の不正な推論の強さを拒否する: %j', (thinkingLevel) => {
  expect(() => validateConditions({ ...loadConditions('v1q27'), thinkingLevel }, 'v1q27')).toThrow('推論の強さの指定が不正です');
});

test.each([['q27', 'qwen/qwen3.8-27b', 'deepinfra/bf16'], ['glm', 'z-ai/glm-5.3', 'z-ai']])(
  'OpenRouter の単独版と束ねる版の条件と手順書のバイト列を保つ: %s', (suffix, model, provider) => {
    const body = (version: string) => {
      const bytes = readFileSync(join(__dirname, '../harness', version, 'procedure.md'));
      return bytes.subarray(bytes.indexOf(Buffer.from('---')));
    };
    for (const prefix of ['v1', 'v4']) {
      const version = `${prefix}${suffix}`;
      const conditions = loadConditions(version);
      expect(conditions).toMatchObject({ model, provider, runner: 'openrouter-api', thinkingLevel: 'high',
        tools: ['check', 'count', 'mesh', 'submit'], maxMeasurements: 20, maxSubmissions: 4 });
      expect(conditions.combine).toEqual(prefix === 'v1' ? undefined : { from: `v1${suffix}`, k: 3 });
      expect(body(version)).toEqual(body('v1'));
    }
  });

test('中継の版と束ねる版を読み込み、作業者向け本文を保つ', () => {
  expect(loadConditions('v1a')).toMatchObject({ model: 'gpt-6-astra', runner: 'codex-relay' });
  expect(loadConditions('v4a')).toMatchObject({ model: 'gpt-6-astra', combine: { from: 'v1a', k: 3 } });
  expect(loadConditions('v4a').runner).toBeUndefined();
  const body = (version: string) => procedureBody(readFileSync(join(__dirname, '../harness', version, 'procedure.md'), 'utf8'));
  for (const version of ['v1a', 'v4a']) expect(body(version)).toBe(body('v1'));
});

test.each([[], ['check'], ['check', 'count', 'mesh', 'submit']].map((tools) => [tools]))('中継の道具は許可した部分集合を受け付ける: %j', (tools) => {
  const value = { ...loadConditions('v1a'), tools };
  expect(validateConditions(value, 'v1a')).toEqual(value);
});

test.each([{ table: true }, { table: false }, { seeds: { label: 'seed', max: 1 } }, { combine: { from: 'v1', k: 3 } },
  { tools: ['submit', 'titles'] }, { tools: ['submit', 'outside'] }, { tools: ['submit', 'seeds'] }])('中継に併用できない条件を拒否する: %j', (change) => {
  expect(() => validateConditions({ ...loadConditions('v1a'), ...change }, 'v1a')).toThrow('中継の条件');
});

test.each([undefined, 1, 10000, Number.MAX_SAFE_INTEGER])('表の件数の目安を受け付ける: %j', (hitsLimit) => {
  expect(validateConditions({ ...loadConditions('v11'), hitsLimit }, 'v11').hitsLimit).toBe(hitsLimit);
});
test.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Infinity, NaN, null, '10000'])('不正な件数の目安を拒否する: %j', (hitsLimit) => {
  expect(() => validateConditions({ ...loadConditions('v11'), hitsLimit }, 'v11')).toThrow('件数の目安の条件が不正です');
});
test.each([undefined, false, 'true'])('表以外に件数の目安を付けると拒否する: %j', (table) => {
  expect(() => validateConditions({ ...loadConditions('v11'), table, hitsLimit: 1 }, 'v11')).toThrow('件数の目安の条件が不正です');
});
test('件数を見直す版と、それを束ねる版の条件を読み込む', () => {
  expect(loadConditions('v13')).toEqual({ ...loadConditions('v11'), version: 'v13', hitsLimit: 10000,
    costLimit: '道具の呼び出し回数の上限で代替する（v11 と同じ回数。count は行ごとに 2 つの件数を返し、submit は全体の件数を 1 回測る）' });
  const source = loadConditions('v12');
  expect(loadConditions('v14')).toEqual({ ...source, version: 'v14', combine: { from: 'v13', k: 3 },
    costLimit: source.costLimit.replace(/v11/g, 'v13'), finalSelection: source.finalSelection.replace(/v11/g, 'v13') });
});

test.each([undefined, false, true])('表の指定を省略または真偽値にできる: %j', (table) => {
  const conditions = { ...loadConditions('v1'), table };
  expect(validateConditions(conditions, 'v1')).toEqual(conditions);
});
test.each([{ table: 'true' }, { table: null }, { table: true, tools: ['submit', 'seeds'] },
  { table: true, tools: ['submit', 'titles'] }, { table: true, tools: ['submit', 'outside'] },
  { table: true, seeds: { label: 'seed', max: 1 } }])('不正な表の条件を拒否する: %j', (override) => {
  expect(() => validateConditions({ ...loadConditions('v1'), ...override }, 'v1')).toThrow('表の条件が不正です');
});
test('表の版と表から作った式を束ねる版を読み込む', () => {
  expect(loadConditions('v11')).toMatchObject({ table: true, model: 'claude-haiku-5-5' });
  expect(loadConditions('v12')).toMatchObject({ combine: { from: 'v11', k: 3 }, model: 'claude-haiku-5-5' });
  expect(loadConditions('v12').table).toBeUndefined();
});

test('概念の束ね方のしきい値と境界値を受け付ける', () => {
  for (const blocks of [{ minOverlap: 0, minMargin: 1, maxConcepts: 1 }, { minOverlap: 1, minMargin: 0, maxConcepts: 4 }]) {
    const value = { ...loadConditions('v0'), combine: { from: 'v1', k: 3, blocks } };
    expect(validateConditions(value, 'v0')).toEqual(value);
  }
  expect(loadConditions('v6').combine).toEqual({ from: 'v1', k: 3, blocks: { minOverlap: 0.3, minMargin: 0.1, maxConcepts: 3 } });
});
test.each([null, {}, { minOverlap: -0.1 }, { minOverlap: 1.1 }, { minOverlap: Infinity }, { minOverlap: NaN },
  { minOverlap: '0.3' }, { minMargin: -0.1 }, { minMargin: 1.1 }, { minMargin: Infinity }, { minMargin: NaN },
  { maxConcepts: 0 }, { maxConcepts: 5 }, { maxConcepts: 1.5 }])('不正な概念のしきい値を拒否する: %j', (change) => {
  const blocks = change === null ? null : Object.keys(change).length ? { minOverlap: 0.3, minMargin: 0.1, maxConcepts: 3, ...change } : {};
  expect(() => validateConditions({ ...loadConditions('v0'), combine: { from: 'v1', k: 3, blocks } }, 'v0')).toThrow('束ねる条件');
});
test('版の一覧に概念のしきい値を付けると拒否する', () => {
  expect(() => validateConditions({ ...loadConditions('v0'), combine: { versions: ['v1', 'v2'], blocks: { minOverlap: 0.3, minMargin: 0.1, maxConcepts: 3 } } }, 'v0')).toThrow('束ねる条件');
});

test('日付の接尾辞のない固定モデルと実行役の正常値を受け付ける', () => {
  for (const runner of [undefined, 'claude-subagent', 'gemini-api']) {
    expect(validateConditions({ ...loadConditions('v0'), model: 'gemini-2.5-flash', runner }, 'v0').runner).toBe(runner);
  }
});
test.each(['latest', 'gemini-latest-12345678', 'gemini.latest', 'prefixlatestsuffix', 'gemini/a'])('不正なモデルを拒否する: %s', (model) => {
  expect(() => validateConditions({ ...loadConditions('v0'), model }, 'v0')).toThrow('固定 ID');
});
test.each(['other', '', null, 1])('不正な実行役を拒否する: %j', (runner) => {
  expect(() => validateConditions({ ...loadConditions('v0'), runner }, 'v0')).toThrow('実行役');
});

test('固定した版と生成条件を読み込む', () => {
  expect(loadConditions('v0')).toMatchObject({ version: 'v0', model: 'claude-haiku-4-5-20251001',
    tools: ['check', 'count', 'mesh', 'submit'], maxMeasurements: 20, maxSubmissions: 4 });
});
test.each([{ version: 'v1' }, { model: 'claude-latest' }, { tools: ['check'] }, { tools: ['submit', 'other'] },
  { maxMeasurements: 0 }, { maxSubmissions: 1.5 }, { maxMeasurements: Infinity }])('不正な生成条件を拒否する: %j', (change) => {
  expect(() => validateConditions({ ...loadConditions('v0'), ...change }, 'v0')).toThrow();
});
test('フォルダ外の版を拒否する', () => { expect(() => loadConditions('../v0')).toThrow(); });

test('外側を見る道具を含む版も受け付ける', () => {
  const conditions = loadConditions('v0');
  conditions.tools.push('outside');
  expect(validateConditions(conditions, 'v0').tools).toContain('outside');
});

test.each([2, 3, 10])('束ねる本数 %i と元の版を受け付ける', (k) => {
  const conditions = { ...loadConditions('v0'), combine: { from: 'source_1-a', k } };
  expect(validateConditions(conditions, 'v0')).toEqual(conditions);
});

test.each([{ from: 'v0', k: 3 }, { from: '../v1', k: 3 }, { from: '', k: 3 }, { from: 1, k: 3 },
  { from: 'v1', k: 1 }, { from: 'v1', k: 11 }, { from: 'v1', k: 2.5 }, { from: 'v1', k: NaN }, null])(
  '不正な束ねる条件を拒否する: %j', (combine) => {
    expect(() => validateConditions({ ...loadConditions('v0'), combine }, 'v0')).toThrow('束ねる条件');
  });

test('束ねる条件のない既存版も受け付ける', () => {
  const conditions = loadConditions('v0');
  expect(conditions.combine).toBeUndefined();
  expect(validateConditions(conditions, 'v0')).toEqual(conditions);
});

test.each([2, 10])('別々の版 %i 個を束ねる条件を受け付ける', (count) => {
  const conditions = { ...loadConditions('v0'), combine: {
    versions: Array.from({ length: count }, (_, i) => `source_${i}-a`),
  } };
  expect(validateConditions(conditions, 'v0')).toEqual(conditions);
});

test.each([{ versions: ['v1'] }, { versions: Array.from({ length: 11 }, (_, i) => `source${i}`) },
  { versions: ['v1', 'v1'] }, { versions: ['v1', 'v0'] }, { versions: ['v1', '../v2'] },
  { versions: ['v1', ''] }, { versions: ['v1', 2] }, { versions: 'v1,v2' }, { versions: null },
  { versions: ['v1', 'v2'], from: 'v1', k: 2 }, { versions: ['v1', 'v2'], from: 'v1' },
  { versions: ['v1', 'v2'], k: 2 }, {}, { from: 'v1' }, { k: 2 }])(
  '不正な別々の版の束ねる条件を拒否する: %j', (combine) => {
    expect(() => validateConditions({ ...loadConditions('v0'), combine }, 'v0')).toThrow('束ねる条件');
  });

test.each([undefined, 'claude-subagent', 'gemini-api'])('推論の強さを省略した版は実行役によらず受け付ける: %j', (runner) => {
  const conditions = { ...loadConditions('v0'), runner, thinkingLevel: undefined };
  expect(validateConditions(conditions, 'v0')).toEqual(conditions);
});

test.each(['low', 'medium', 'high'])('Gemini の推論の強さは束ねる条件によらず受け付ける: %s', (thinkingLevel) => {
  for (const combine of [undefined, { from: 'v1', k: 3 }]) {
    const conditions = { ...loadConditions('v0'), runner: 'gemini-api', thinkingLevel, combine };
    expect(validateConditions(conditions, 'v0')).toEqual(conditions);
  }
});

test.each(['low', 'medium', 'high'])('Gemini 以外の推論の強さを拒否する: %s', (thinkingLevel) => {
  for (const runner of [undefined, 'claude-subagent']) {
    expect(() => validateConditions({ ...loadConditions('v0'), runner, thinkingLevel }, 'v0')).toThrow('推論の強さの指定が不正です');
  }
});

test.each(['', 'HIGH', 'minimal', null, 1, true, false, {}, []])('不正な推論の強さを実行役によらず拒否する: %j', (thinkingLevel) => {
  for (const runner of [undefined, 'claude-subagent', 'gemini-api']) {
    expect(() => validateConditions({ ...loadConditions('v0'), runner, thinkingLevel }, 'v0')).toThrow('推論の強さの指定が不正です');
  }
});

test('全ての版の読み込みで定義をそのまま保つ', () => {
  const harness = join(__dirname, '../harness');
  for (const entry of readdirSync(harness, { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
    expect(loadConditions(entry.name)).toEqual(JSON.parse(readFileSync(join(harness, entry.name, 'conditions.json'), 'utf8')));
  }
});

test('語の組と近接を許す版は、v1o から手順書の 2 か所だけを替える', () => {
  expect(loadConditions('v15o')).toEqual({ ...loadConditions('v1o'), version: 'v15o' });
  const lines = (version: string) => procedureBody(readFileSync(join(__dirname, '../harness', version, 'procedure.md'), 'utf8')).split('\n');
  const base = lines('v1o'), changed = lines('v15o');
  const removed = base.filter((line) => !changed.includes(line)), added = changed.filter((line) => !base.includes(line));
  expect(removed).toEqual([expect.stringContaining('OR の列挙だけにします'), expect.stringContaining('精度が必要なときだけ使います')]);
  expect(added).toEqual([expect.stringContaining('全体に AND や NOT を付けて絞りません'), expect.stringContaining('OR の候補の 1 つとして足せます'),
    expect.stringContaining('近接演算子（`"語1 語2"[tiab:~N]`'), expect.stringContaining('近接で拾えない言い回し')]);
  expect(changed.filter((line) => !added.includes(line))).toEqual(base.filter((line) => !removed.includes(line)));
});

test('提出前に見直す版は、v15o の件数確認と提出の間に 2 行だけを足す', () => {
  expect(loadConditions('v16o')).toEqual({ ...loadConditions('v15o'), version: 'v16o' });
  const lines = (version: string) => procedureBody(readFileSync(join(__dirname, '../harness', version, 'procedure.md'), 'utf8')).split('\n');
  const base = lines('v15o'), changed = lines('v16o');
  const index = changed.findIndex((line) => line.startsWith('- `TOOL count formula.md`'));
  expect(index).toBeGreaterThanOrEqual(0);
  expect(changed[index + 1]).toContain('提出の前に 1 回だけ見直します');
  expect(changed[index + 2]).toContain('10 通りのそれぞれが');
  expect(changed[index + 3]).toMatch(/^- `TOOL submit formula\.md`/);
  expect([...changed.slice(0, index + 1), ...changed.slice(index + 3)]).toEqual(base);
});

test('Gemini の推論を強くした版と三本を束ねる版を読み込み、手順の本文を保つ', () => {
  const single = loadConditions('v1g38h');
  const combined = loadConditions('v4g38h');
  for (const conditions of [single, combined]) {
    expect(conditions).toMatchObject({ model: 'gemini-3.8-flash', runner: 'gemini-api', thinkingLevel: 'high',
      tools: ['check', 'count', 'mesh', 'submit'], maxMeasurements: 20, maxSubmissions: 4 });
  }
  expect(single.combine).toBeUndefined();
  expect(combined.combine).toEqual({ from: 'v1g38h', k: 3 });
  const body = (version: string) => procedureBody(readFileSync(join(__dirname, '../harness', version, 'procedure.md'), 'utf8'));
  expect(body('v1g38h')).toBe(body('v1'));
  expect(body('v4g38h')).toBe(body('v1'));
});

test.each([
  ['v1appast', 'openai/gpt-6.3-astra', 'openai'], ['v1appsol', 'openai/gpt-6.2-sol', 'openai'],
  ['v1appneo', 'google/gemini-4-neon', 'google-ai-studio'], ['v1appcar', 'google/gemini-4-carbon', 'google-ai-studio'],
  ['v1appq35', 'qwen/qwen4-35b-a3b', 'featherless/bf16'],
])('アプリの比較条件はモデルと提供元を固定する（%s）', (version, model, provider) => {
  expect(loadConditions(version)).toEqual({ ...loadConditions('v1app'), runner: 'app-openrouter', version, model, provider,
    thinkingLevel: 'medium', generationSettings: expect.stringContaining(provider) });
});

test.each([{ table: false }, { seeds: { label: 'seed', max: 1 } }, { combine: { from: 'v1', k: 2 } },
  { hitsLimit: 10 }, { tools: ['submit', 'titles'] }, { tools: ['submit', 'outside'] }, { tools: ['submit', 'seeds'] },
  { model: 'model' }, { provider: undefined }, { provider: 'a/b/c' }, { thinkingLevel: undefined }, { thinkingLevel: 'max' }])(
  'アプリの OpenRouter 版で不正な条件を拒否する（%j）', (change) => {
    expect(() => validateConditions({ ...loadConditions('v1appast'), ...change }, 'v1appast')).toThrow();
  });

test.each([['v1selopus', 'claude-opus-5-5'], ['v1selast', 'gpt-6.3-astra'], ['v1selsol', 'gpt-6.2-sol'], ['v1selq35', 'qwen/qwen4-35b-a3b']])(
  'アプリの接続を使う版の条件を固定する: %s', (version, model) => {
    const conditions = loadConditions(version);
    expect(conditions).toEqual({ ...loadConditions('v1app'), version, model, runner: 'app', thinkingLevel: 'medium',
      generationSettings: conditions.generationSettings, ...(model.includes('/') ? { provider: 'featherless/bf16' } : {}) });
  });

test.each([{ thinkingLevel: undefined }, { thinkingLevel: 'low' }, { thinkingLevel: 'high' }, { model: 'a/b' }, { provider: 'a' },
  { table: false }, { seeds: { label: 'x', max: 1 } }, { combine: { from: 'v1', k: 2 } }, { hitsLimit: 1 }, { tools: ['submit', 'titles'] }])(
  'アプリの接続と併用できない条件を拒否する: %j', (change) => {
    expect(() => validateConditions({ ...loadConditions('v1selast'), ...change }, 'v1selast')).toThrow();
  });

test.each([['v11selopus56', 'v11selopus'], ['v11app56', 'v1app']])(
  'Opus 5.6 の条件は版名とモデルだけを替える（%s）', (version, previous) => {
    expect(loadConditions(version)).toEqual({ ...loadConditions(previous), version, model: 'claude-opus-5-6' });
  });

test('Gemini の定例測定の条件は版名だけを替える', () => {
  expect(loadConditions('v11appgl')).toEqual({ ...loadConditions('v1appgl'), version: 'v11appgl' });
});
