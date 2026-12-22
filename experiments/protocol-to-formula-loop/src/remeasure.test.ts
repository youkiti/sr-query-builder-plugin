/** @jest-environment node */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConditions } from './conditions';
import { applyEvaluable } from './evaluable';
import { scoreSubmission } from './metrics';
import { caseSetSha256, decide, main, parseOptions, type Runtime, type Settings } from './remeasure';
import { createRun, readRun, runPath } from './runDir';
import { main as scoreRuns, readSubmissionState } from './scoreRuns';
import { splitReviews } from './split';
import { fixture, pmids, record, review, writeJson, writeLines } from './testFixtures';

const id = '2028-02-29';
const text = (path: string) => readFileSync(path, 'utf8');
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup(below = false) {
  const root = mkdtempSync(join(tmpdir(), 'p2f-remeasure-'));
  roots.push(root);
  const repo = join(root, 'experiment'), cases = join(root, 'cases'), out = join(root, 'out');
  const dir = join(out, id), harness = join(root, 'harness');
  const rows = Array.from({ length: 4 }, (_, i) => review(i + 1));
  fixture(root, rows);
  const split = splitReviews(rows);
  const validation = rows.filter((r) => split.get(r.pmcid) === 'validation');
  expect(validation).toHaveLength(1);
  const selected = validation[0]!;
  const { pmcid, cutoffDate } = selected;
  writeLines(join(cases, 'evaluable.jsonl'), rows.map((r) => record(r)));
  mkdirSync(join(cases, pmcid));
  const protocolPath = join(cases, pmcid, 'protocol.md');
  writeFileSync(protocolPath, '合成の手順');
  const settings = JSON.parse(text(join(__dirname, '../remeasure.json'))) as Settings;
  Object.assign(settings, { ruleConfirmedOn: id, rule: 'paired_difference', reviews: 1, runsPerReview: 2, baselineRunsPerReview: 3,
    maxAttemptsPerTarget: 2, bootstrap: { seed: 7, resamples: 100 },
    caseSetSha256: caseSetSha256([applyEvaluable(selected, record(selected))], cases) });
  const now = () => new Date('2028-02-29T10:00:00Z');
  function submitted(path: string) {
    writeJson(join(path, 'submission.json'), { number: 1, query: '合成の式' });
    writeLines(join(path, 'tool-log.jsonl'), [{ command: 'submit' }]);
    const outcome = { status: 'measured' as const, hits: 10, capturedPmids: pmids };
    writeJson(join(path, 'score.json'), { ...scoreSubmission(selected.studies, pmids, outcome), outcome,
      measuredAt: now().toISOString(), submission: readSubmissionState(path).fingerprint, submitAttempts: 1 });
  }
  const baselineRoot = join(root, 'baseline');
  const baseline = (version: string, i = 1) => runPath(baselineRoot, version, pmcid, i);
  for (const t of settings.targets) {
    writeJson(join(harness, t.version, 'conditions.json'), loadConditions(t.version));
    const version = t.baseline.version ?? t.version;
    const conditions = loadConditions(version);
    if (version !== t.version) writeJson(join(harness, version, 'conditions.json'), conditions);
    Object.assign(t.baseline, { studyRecall: 1, allCapturedRate: 1, missedStudies: 0 });
    // 基準は 1 レビューあたりの本数が今回より多い。
    for (const runIndex of [1, 2, 3]) {
      submitted(createRun({ root: baselineRoot, version, pmcid, cutoffDate, runIndex, protocolPath, conditions, now }));
    }
  }
  const runs = join(dir, 'runs');
  const run = (version: string, i = 1) => runPath(runs, version, pmcid, i);
  const generate = jest.fn(async (args: string[]) => {
    const version = args[args.indexOf('--version') + 1]!;
    for (const i of [1, 2]) {
      const path = run(version, i);
      if (existsSync(path)) {
        if (existsSync(join(path, 'run.json'))) continue;
        renameSync(path, path + '.failed-1');
      }
      createRun({ root: runs, version, pmcid, cutoffDate, runIndex: i, protocolPath, conditions: loadConditions(version), now });
      const failed = below && version === 'v11app56';
      writeJson(join(path, 'agent.json'), { status: failed ? 'no_submission' : 'completed',
        promptTokens: 9, outputTokens: 3, respondedModels: ['合成モデル', '合成モデル'] });
      if (!failed) submitted(path);
    }
    return 0;
  });
  const sleep = jest.fn(async (_ms: number) => undefined);
  const score = jest.fn(scoreRuns);
  const stderr = jest.fn(), stdout = jest.fn();
  const runtime: Runtime = { settings, experimentDir: repo, harnessDir: harness, now, stdout, stderr, sleep, generate, score,
    revision: { commit: 'abcdef12345', dirty: false }, env: { COCHRANE_BENCH_DIR: root, ANTHROPIC_API_KEY: 'SECRET_A',
      GEMINI_API_KEY: 'SECRET_G', NCBI_API_KEY: 'SECRET_N' }, fetchImpl: async () => { throw new Error('想定外の通信'); } };
  const args = ['--data', root, '--out', out, '--id', id, '--trigger', 'scheduled'];
  const start = (...extra: string[]) => main([...args, ...extra], runtime);
  return { settings, start, runtime, generate, score, args, stderr, stdout, sleep, run, dir, repo, baseline, protocolPath,
    report: join(repo, 'reports', `remeasure-${id}.json`), table: join(repo, 'remeasurements.md'), result: join(dir, 'result.json') };
}

test('差の上限がゼロ、または今回の値が基準の下限と等しいときは低下としない', () => {
  expect(decide('paired_difference', 0.6, [-0.2, 0], [0.7, 1])).toBe('within');
  expect(decide('baseline_interval', 0.7, [-0.2, -0.1], [0.7, 1])).toBe('within');
});

test('同じ結果でも事前に選んだ規則で判定が分かれる', () => {
  expect(decide('paired_difference', 0.6, [-0.2, 0.1], [0.7, 1])).toBe('within');
  expect(decide('baseline_interval', 0.6, [-0.2, 0.1], [0.7, 1])).toBe('below');
});

test('合意した本数・規則・上限が設定に入っている', () => {
  const settings = JSON.parse(text(join(__dirname, '../remeasure.json'))) as Settings;
  expect(settings).toMatchObject({ subset: 'validation', reviews: 74, runsPerReview: 1,
    baselineRunsPerReview: 1, maxAttemptsPerTarget: 84, rule: 'baseline_interval' });
  if (settings.ruleConfirmedOn !== null) {
    expect(new Date(settings.ruleConfirmedOn).toISOString().slice(0, 10)).toBe(settings.ruleConfirmedOn);
  }
});

test.each([{ subset: 'fixed' }, { maxAttemptsPerTarget: 85 }])('対象集合や上限の不正な設定を拒む（%j）', async (change) => {
  const f = setup();
  Object.assign(f.settings, change);
  expect(await f.start('--check-only')).toBe(2);
  expect(f.stderr).toHaveBeenCalledWith(expect.stringContaining('再測定の設定が不正です'));
});

test('Opus の基準は定例の版とは別の版のフォルダから読む', async () => {
  const f = setup();
  expect(existsSync(f.baseline('v11app56'))).toBe(false);
  expect(await f.start('--check-only')).toBe(0);
  rmSync(join(f.baseline('v11selopus56'), 'run.json'));
  expect(await f.start('--check-only')).toBe(2);
  expect(f.stderr).toHaveBeenCalledWith(expect.stringContaining('v11selopus56'));
});

test.each(['モデル', '実行役'])('基準の版の%sが合わなければ版名を示して止める', async (field) => {
  const f = setup();
  const version = 'v11selopus56';
  const conditions = loadConditions(version);
  if (field === 'モデル') conditions.model = 'claude-opus-5-5';
  else {
    conditions.runner = 'app-gemini';
    delete conditions.thinkingLevel;
  }
  writeJson(join(f.runtime.harnessDir!, version, 'conditions.json'), conditions);
  expect(await f.start()).toBe(2);
  expect(f.stderr).toHaveBeenCalledWith(expect.stringContaining('v11selopus56 の基準のモデルまたは実行役'));
  expect(f.generate).not.toHaveBeenCalled();
});

test('Gemini の基準には実行役 app を許さない', async () => {
  const f = setup();
  const target = f.settings.targets[1]!;
  const version = 'geminiBase';
  target.baseline.version = version;
  writeJson(join(f.runtime.harnessDir!, version, 'conditions.json'),
    { ...loadConditions(target.version), version, runner: 'app', thinkingLevel: 'medium' });
  expect(await f.start('--check-only')).toBe(2);
  expect(f.stderr).toHaveBeenCalledWith(expect.stringContaining('geminiBase の基準のモデルまたは実行役'));
});

test('作り直しの枠の中なら、途中で失敗した生成を了承なしで作り直す', async () => {
  const f = setup();
  f.settings.maxAttemptsPerTarget = 3;
  f.generate.mockImplementationOnce(async () => {
    mkdirSync(f.run('v11app56'), { recursive: true });
    writeJson(join(f.run('v11app56'), 'agent.json'), { status: 'error', promptTokens: 1, outputTokens: 0, note: '測定の失敗' });
    return 1;
  });
  expect(await f.start()).toBe(0);
  expect(JSON.parse(text(f.result)).targets[0].attempts).toBe(3);
});

test('基準の 3 本目の採点が無ければ生成しない', async () => {
  const f = setup();
  rmSync(join(f.baseline('v11selopus56', 3), 'score.json'));
  expect(await f.start()).toBe(2);
  expect(f.generate).not.toHaveBeenCalled();
});

test('日付と引数の形式、重複、追加枠と並行数を制限する', () => {
  const { args } = setup();
  expect(parseOptions(args)).toMatchObject({ concurrency: '4', allowExtraAttempts: 0 });
  expect(() => parseOptions(args.map((v) => v === id ? '2027-02-29' : v))).toThrow();
  for (const extra of [['--unknown'], ['--concurrency'], ['--concurrency', '9'], ['--check-only', '--check-only'],
    ['--allow-extra-attempts', '0'], ['--allow-extra-attempts', '11'], ['--id', id]]) {
    expect(() => parseOptions([...args, ...extra])).toThrow();
  }
});

test.each(['未設定', '手順の変更', '基準値の差', '捕捉の差', '提出の差', '採点不足', '既定モデルの差', 'キー不足', '枠不足', '規則不明'])(
  '前提に不備があれば両方とも生成しない（%s）', async (reason) => {
    const f = setup();
    const t = f.settings.targets[1]!;
    const path = f.baseline(t.version);
    const score = join(path, 'score.json');
    switch (reason) {
      case '未設定': f.settings.caseSetSha256 = 'UNSET'; break;
      case '手順の変更': writeFileSync(f.protocolPath, '変更'); break;
      case '基準値の差': t.baseline.studyRecall -= 0.01; break;
      case '捕捉の差': writeJson(score, { ...JSON.parse(text(score)), outcome: { status: 'measured', hits: 10, capturedPmids: [] } }); break;
      case '提出の差': writeJson(join(path, 'submission.json'), { number: 1, query: '別の式' }); break;
      case '採点不足': rmSync(score); break;
      case '既定モデルの差': writeJson(join(f.runtime.harnessDir!, t.version, 'conditions.json'),
        { ...loadConditions(t.version), model: 'other-model' }); break;
      case 'キー不足': delete f.runtime.env.GEMINI_API_KEY; break;
      case '枠不足': f.settings.maxAttemptsPerTarget = 1; break;
      case '規則不明': Object.assign(f.settings, { rule: 'unknown' }); break;
    }
    expect(await f.start()).toBe(2);
    expect(f.generate).not.toHaveBeenCalled();
    if (reason === '未設定') expect(f.stderr).toHaveBeenCalledWith(expect.stringMatching(/caseSetSha256: [0-9a-f]{64}/));
    if (reason === '既定モデルの差') expect(f.stderr).toHaveBeenCalledWith(expect.stringContaining('既定モデルが変わっている'));
  });

test('規則の確認待ちでは出力先を作らず、確認日だけを変えれば同じ対象集合で生成できる', async () => {
  const f = setup();
  f.settings.ruleConfirmedOn = null;
  expect(await f.start()).toBe(2);
  expect(f.stderr).toHaveBeenCalledWith(expect.stringContaining('判定の規則が確認待ち'));
  expect(existsSync(f.dir)).toBe(false);
  expect(f.generate).not.toHaveBeenCalled();
  f.settings.ruleConfirmedOn = id;
  expect(await f.start()).toBe(0);
});

test.each(['2027-02-29', '2028-2-29', ''])('規則の確認日が不正なら出力しない（%s）', async (date) => {
  const f = setup();
  f.settings.ruleConfirmedOn = date;
  expect(await f.start()).toBe(2);
  expect(existsSync(f.dir)).toBe(false);
  expect(f.generate).not.toHaveBeenCalled();
});

test.each([{ commit: null, dirty: false }, { commit: 'abcdef12345', dirty: true }, { commit: 'abcdef12345', dirty: null }])(
  'コミットや変更の有無を確認できないか変更があれば新規も再開も生成しない（%j）', async (revision) => {
    const f = setup();
    const clean = f.runtime.revision;
    f.runtime.revision = revision;
    expect(await f.start()).toBe(2);
    expect(existsSync(f.dir)).toBe(false);
    expect(f.generate).not.toHaveBeenCalled();
    f.runtime.revision = clean;
    f.generate.mockRejectedValueOnce(new Error('中断'));
    expect(await f.start()).toBe(1);
    const manifest = join(f.dir, 'manifest.json');
    const previous = text(manifest);
    f.generate.mockClear();
    f.runtime.revision = revision;
    expect(await f.start('--allow-extra-attempts', '1')).toBe(2);
    expect(text(manifest)).toBe(previous);
    expect(f.generate).not.toHaveBeenCalled();
  });

test.each(['version', 'pmcid', 'runIndex', 'cutoffDate', 'model', 'runner', '欠落'])(
  '基準の実行記録が合わなければレビューの ID を出さず版を示す（%s）', async (field) => {
    const f = setup();
    const version = f.settings.targets[1]!.version;
    const path = join(f.baseline(version, 2), 'run.json');
    const run = readRun(f.baseline(version, 2));
    switch (field) {
      case 'version': run.version = run.conditions.version = 'other'; break;
      case 'pmcid': run.pmcid = 'PMC9999999'; break;
      case 'runIndex': run.runIndex = 1; break;
      case 'cutoffDate': run.cutoffDate = '2021-01-01'; break;
      case 'model': run.conditions.model = 'other-model'; break;
      case 'runner': run.conditions.runner = 'app-anthropic'; break;
    }
    if (field === '欠落') rmSync(path);
    else writeJson(path, run);
    expect(await f.start()).toBe(2);
    expect(f.generate).not.toHaveBeenCalled();
    const message = f.stderr.mock.calls.flat().join('');
    expect(message).toContain(version);
    expect(message).not.toMatch(/PMC\d+/);
  });

test('基準の条件のうちモデルと実行役以外の差は許す', async () => {
  const f = setup();
  const path = join(f.baseline('v11selopus56'), 'run.json');
  const run = readRun(f.baseline('v11selopus56'));
  run.conditions.generationSettings = '測定時の説明';
  writeJson(path, run);
  expect(await f.start('--check-only')).toBe(0);
});

test('検査だけならキーも出力先も不要で基準の区間を示す', async () => {
  const f = setup();
  f.settings.ruleConfirmedOn = null;
  f.runtime.revision = { commit: null, dirty: null };
  f.runtime.env = { COCHRANE_BENCH_DIR: f.runtime.env.COCHRANE_BENCH_DIR };
  expect(await f.start('--check-only')).toBe(0);
  expect(f.stdout).toHaveBeenCalledWith(expect.stringContaining('95% 信頼区間 1〜1'));
  expect(f.generate).not.toHaveBeenCalled();
  expect(existsSync(f.dir)).toBe(false);
});

test.each(['TypeError: fetch failed', 'Gemini API failed: HTTP 429', 'Anthropic API failed: HTTP 503'])(
  '接続・HTTP の失敗と退避先を枠に含めず生成と採点を別々に再試行する（%s）', async (note) => {
    const f = setup();
    f.generate.mockImplementationOnce(async () => {
      writeJson(join(f.run('v11app56'), 'agent.json'), { status: 'error', promptTokens: 0, outputTokens: 0, note });
      return 1;
    });
    f.score.mockResolvedValueOnce(1).mockResolvedValueOnce(1);
    expect(await f.start()).toBe(0);
    expect(f.sleep.mock.calls).toEqual([[60000], [60000], [300000]]);
    expect(f.generate).toHaveBeenCalledTimes(3);
    expect(JSON.parse(text(f.result)).targets[0]).toMatchObject({ attempts: 2, started: 3, promptTokens: 18,
      outputTokens: 6, respondedModels: ['合成モデル'], baselineInterval: [1, 1], confidenceInterval: [0, 0] });
    expect(existsSync(join(f.dir, 'issue-body.md'))).toBe(false);
    expect(existsSync(join(f.dir, 'issue-title.txt'))).toBe(false);
  });

test.each(['TimeoutError: The operation was aborted due to timeout', 'TIMEOUT', 'AbortError: The operation was aborted', undefined, 42])(
  'トークンがゼロでも時間切れ・中断・理由不明の失敗は枠に含める（%p）', async (note) => {
    const f = setup();
    f.generate.mockImplementationOnce(async () => {
      writeJson(join(f.run('v11app56'), 'agent.json'), { status: 'error', promptTokens: 0, outputTokens: 0, note });
      return 1;
    });
    expect(await f.start()).toBe(4);
    expect(f.generate).toHaveBeenCalledTimes(2);
    expect(f.sleep).not.toHaveBeenCalled();
    expect(await f.start('--allow-extra-attempts', '1')).toBe(0);
    expect(JSON.parse(text(f.result)).targets[0].attempts).toBe(3);
  });

test.each(['応答あり', '記録なし', '破損', '退避直後'])('上限を超える生成は初回も再開時も呼び直さない（%s）', async (kind) => {
  const f = setup();
  f.generate.mockImplementationOnce(async () => {
    const path = f.run('v11app56') + (kind === '退避直後' ? '.failed-1' : '');
    mkdirSync(path, { recursive: true });
    if (kind === '応答あり') writeJson(join(path, 'agent.json'), { status: 'error', promptTokens: 1, outputTokens: 0 });
    if (kind === '破損') writeFileSync(join(path, 'agent.json'), '{');
    return 1;
  });
  expect(await f.start()).toBe(4);
  expect(f.generate).toHaveBeenCalledTimes(2);
  expect(f.score).toHaveBeenCalledTimes(1);
  expect(existsSync(f.table)).toBe(false);
  expect(f.stderr).toHaveBeenCalledWith(expect.stringContaining('あと 1 本'));
  f.generate.mockClear();
  expect(await f.start()).toBe(4);
  expect(f.generate).not.toHaveBeenCalled();
  expect(await f.start('--allow-extra-attempts', '1')).toBe(0);
  expect(f.generate).toHaveBeenCalledTimes(1);
  expect(JSON.parse(text(f.result))).toMatchObject({ allowExtraAttempts: 1, targets: [{ attempts: 3 }, { attempts: 2 }] });
});

test('未確定が残れば記録せず、別コミットの再開を拒み、同じコミットで採点だけ再開する', async () => {
  const f = setup();
  f.score.mockResolvedValueOnce(1).mockResolvedValueOnce(1).mockResolvedValueOnce(1);
  expect(await f.start()).toBe(1);
  expect(existsSync(f.report)).toBe(false);
  expect(f.score).toHaveBeenCalledTimes(4);
  const original = f.runtime.revision;
  f.runtime.revision = { commit: '別の版', dirty: false };
  expect(await f.start()).toBe(2);
  f.runtime.revision = original;
  expect(await f.start()).toBe(0);
  expect(f.generate).toHaveBeenCalledTimes(2);
});

test('完了後は別のコミットでも記録と低下時の文面を復元し、重複も機密の転記もない', async () => {
  const f = setup(true);
  expect(await f.start()).toBe(3);
  expect(text(f.result)).toBe(text(f.report));
  const table = text(f.table);
  expect(table).toContain('検証群は、手順書の採否の判定・モデルの比較・既定モデルの確認に使ってきた集合で、未使用の集合ではない。変化の検知に限って使う。');
  expect(table).toContain('−1.000（−1.000〜−1.000）');
  const body = join(f.dir, 'issue-body.md'), title = join(f.dir, 'issue-title.txt');
  expect(text(body)).toContain('検証群 1 件');
  expect(text(body)).toContain('PubMed');
  expect(text(body)).toContain('合成モデル');
  expect(text(body)).not.toContain('@');
  for (const path of [body, title, f.result, f.report, f.table]) {
    expect(text(path)).not.toMatch(/SECRET_|合成の式|PMC\d+|pmid|verdict|reasons/i);
    for (const pmid of pmids) expect(text(path)).not.toContain(pmid);
  }
  rmSync(body); rmSync(f.report); rmSync(f.table);
  f.runtime.revision = { commit: '別の版', dirty: true };
  f.settings.ruleConfirmedOn = null;
  f.runtime.env = {};
  // 測り終えた後に設定が進んでも、測定時の規則のまま記録だけを足す。
  f.settings.rule = 'baseline_interval';
  const manifest = join(f.dir, 'manifest.json');
  const saved = JSON.parse(text(manifest)) as { appVersion: string };
  const result = JSON.parse(text(f.result)) as { appVersion: string };
  writeJson(manifest, { ...saved, appVersion: '0.0.1' });
  expect(await f.start()).toBe(2);
  writeJson(f.result, { ...result, appVersion: '0.0.1' });
  expect(await f.start()).toBe(3);
  expect(await f.start()).toBe(3);
  expect(text(f.table)).toContain('（abcdef1）');
  expect(text(f.table)).toContain('| 下がった |');
  expect(JSON.parse(text(f.report))).toEqual(JSON.parse(text(f.result)));
  expect(text(f.report)).toContain('paired_difference');
  expect(existsSync(body)).toBe(true);
  writeJson(f.report, { other: true });
  expect(await f.start()).toBe(2);
  expect(text(f.report)).toBe('{"other":true}');
  expect(f.generate).toHaveBeenCalledTimes(2);
  expect(f.score).toHaveBeenCalledTimes(2);
});

test('生成の例外にキーが含まれても伏せ、もう片方は採点まで進める', async () => {
  const f = setup();
  f.generate.mockRejectedValueOnce(new Error('SECRET_A SECRET_G SECRET_N'));
  expect(await f.start()).toBe(1);
  expect(f.stderr.mock.calls.flat().join('')).not.toContain('SECRET_');
  expect(f.score).toHaveBeenCalledTimes(1);
  expect(existsSync(f.result)).toBe(false);
});

test('生成を再試行しても未完なら二度で打ち切り、途中の測定に別の規則を混ぜない', async () => {
  const f = setup();
  f.generate.mockResolvedValueOnce(1).mockResolvedValueOnce(1).mockResolvedValueOnce(1);
  expect(await f.start()).toBe(1);
  expect(f.sleep.mock.calls).toEqual([[60000], [300000]]);
  expect(f.generate).toHaveBeenCalledTimes(4);
  expect(f.score).toHaveBeenCalledTimes(1);
  f.settings.rule = 'baseline_interval';
  expect(await f.start()).toBe(2);
  expect(f.generate).toHaveBeenCalledTimes(4);
});

test('待機中に費用枠がなくなったら再試行の直前で止まる', async () => {
  const f = setup();
  f.generate.mockResolvedValueOnce(1);
  f.sleep.mockImplementationOnce(async () => {
    mkdirSync(f.run('v11app56') + '.failed-1', { recursive: true });
    return undefined;
  });
  expect(await f.start()).toBe(4);
  expect(f.generate).toHaveBeenCalledTimes(2);
  expect(f.score).toHaveBeenCalledTimes(1);
});
