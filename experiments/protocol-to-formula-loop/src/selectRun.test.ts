/** @jest-environment node */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main as appMain } from './appRun';
import { loadConditions } from './conditions';
import { runPath } from './runDir';
import { readSelectLedger } from './selectLedger';
import { main as report } from './selectReport';
import { main } from './selectRun';
import { splitReviews } from './split';
import { selectTestHalf, testHalfSha256 } from './testHalf';
import type { RunRuntime } from './startRuns';
import { fixture, record, review, writeJson, writeLines } from './testFixtures';

const opus = 'v1selopus', astra = 'v1selast', qwen = 'v1selq35';
const extraction = JSON.stringify({ framework_type: 'pico', research_question: '合成疑問', study_design: 'RCT',
  inclusion_criteria: '合成組入', exclusion_criteria: '合成除外', blocks: [{ block_label: 'A', description: '概念 A' },
    { block_label: 'B', description: '概念 B' }], combination_expression: '#1 AND #2', suggested_filter_ids: ['RCTfilter'] });
const formula = '## PubMed\n```\n#1 synthetic[tiab]\n#2 example[tiab]\n```\n';
const json = (raw: unknown) => new Response(JSON.stringify(raw));

function reply(model: string, step: number) {
  const name = step === 1 ? 'write_formula' : step === 2 ? 'tool' : undefined;
  const input = step === 1 ? { content: formula } : { command: 'submit' };
  const text = step === 0 ? extraction : '終了';
  const usage = { input_tokens: 10, output_tokens: 2 };
  if (model.startsWith('claude')) return json({ model, usage, stop_reason: name ? 'tool_use' : 'end_turn', content: [name
    ? { type: 'tool_use', id: name, name, input } : { type: 'text', text }] });
  if (model.startsWith('gpt')) return json({ model, usage, status: 'completed', output: [name
    ? { type: 'function_call', name, call_id: name, arguments: JSON.stringify(input) }
    : { type: 'message', content: [{ type: 'output_text', text }] }] });
  return json({ model, provider: 'Featherless', usage: { cost: 0.01, prompt_tokens: 10, completion_tokens: 2 },
    choices: [{ finish_reason: name ? 'tool_calls' : 'stop', message: { role: 'assistant', content: name ? null : text,
      ...(name ? { tool_calls: [{ id: name, type: 'function', function: { name, arguments: JSON.stringify(input) } }] } : {}) } }] });
}

function setup(versions = [opus], runs = 1, reviews = 1) {
  const bench = mkdtempSync(join(tmpdir(), 'p2f-select-'));
  const root = join(bench, 'runs'), casesDir = join(bench, 'cases'), harnessDir = join(bench, 'harness');
  const rows = Array.from({ length: 16 }, (_, i) => review(16 - i));
  fixture(bench, rows);
  const split = splitReviews(rows);
  const ids = rows.filter((row) => split.get(row.pmcid) === 'validation').map((row) => row.pmcid).sort();
  writeLines(join(casesDir, 'evaluable.jsonl'), rows.map((row) => record(row)));
  for (const row of rows) {
    mkdirSync(join(casesDir, row.pmcid));
    writeFileSync(join(casesDir, row.pmcid, 'protocol.md'), '合成プロトコル');
  }
  for (const version of versions) writeJson(join(harnessDir, version, 'conditions.json'), loadConditions(version));
  const failures = new Map<string, number>();
  let step = 0, elapsed = 0;
  const fetchImpl = jest.fn<Promise<Response>, Parameters<typeof fetch>>(async (url, init) => {
    if (String(url).includes('eutils')) return json({ esearchresult: { count: '12', idlist: [] } });
    const { model } = JSON.parse(String(init?.body)) as { model: string };
    const status = failures.get(model);
    return status ? new Response('', { status }) : reply(model, step++ % 4);
  });
  const git = jest.fn((cmd: string, arg: string) => cmd === 'status' ? '' : arg);
  const runtime: RunRuntime & { git: (...args: string[]) => string } = {
    casesDir, harnessDir, git, fetchImpl, stdout: jest.fn(), stderr: jest.fn(),
    now: () => new Date(1700000000000 + elapsed), sleep: async (ms) => { elapsed += ms; },
    env: { COCHRANE_BENCH_DIR: bench, P2F_COST_LIMIT_USD: '10', NCBI_API_KEY: 'FAKE_NCBI',
      ANTHROPIC_API_KEY: 'FAKE_ANTHROPIC', OPENAI_API_KEY: 'FAKE_OPENAI', OPENROUTER_API_KEY: 'FAKE_OPENROUTER' },
  };
  const args = ['--runs', root, '--versions', versions.join(','), '--runs-per-review', String(runs), '--concurrency', '1', '--reviews', String(reviews)];
  const dir = (version: string, i = 0) => runPath(root, version, ids[i]!, 1);
  return { root, harnessDir, rows, ids, dir, runtime, args, fetchImpl, git, failures, run: () => main(args, runtime) };
}

function setupTestHalf() {
  const s = setup([opus], 1, 100);
  const splits = splitReviews(s.rows);
  const input = s.rows.filter((row) => splits.get(row.pmcid) === 'test');
  const { selected, rest } = selectTestHalf(input, 4);
  s.runtime.testHalf = { total: input.length, size: 4, sha256: testHalfSha256(selected) };
  s.args.push('--open-test-set', '--subset', 'test-half');
  return { s, selected, rest };
}

test('試験群の抽出分だけに実行フォルダを作り、進捗に識別子を出さない', async () => {
  const { s, selected, rest } = setupTestHalf();
  expect(await s.run()).toBe(0);
  expect(readdirSync(join(s.root, opus)).sort()).toEqual(selected.map((row) => row.pmcid).sort());
  for (const row of rest) expect(existsSync(runPath(s.root, opus, row.pmcid, 1))).toBe(false);
  const output = (s.runtime.stdout as jest.Mock).mock.calls.flat().join('');
  expect(output).toContain('対象: 試験群の抽出 4 件');
  expect(output).toContain(`${opus} - run-1`);
  expect(output).not.toContain('PMC');
});

test('試験群の抽出分でプロトコルがないときは例外と標準出力に識別子を出さない', async () => {
  const { s, selected } = setupTestHalf();
  unlinkSync(join(s.runtime.casesDir!, selected[0]!.pmcid, 'protocol.md'));
  const result = s.run();
  await expect(result).rejects.toThrow('protocol.md');
  await expect(result).rejects.not.toThrow(/PMC\d+/);
  expect((s.runtime.stdout as jest.Mock).mock.calls.flat().join('')).not.toMatch(/PMC\d+/);
});

test('試験群の実行フォルダを作れないときは停止理由の識別子を伏せる', async () => {
  const { s, selected } = setupTestHalf();
  const first = selected.map((row) => row.pmcid).sort()[0]!;
  mkdirSync(join(s.root, opus), { recursive: true });
  writeFileSync(join(s.root, opus, first), '');
  expect(await s.run()).toBe(1);
  const output = (s.runtime.stdout as jest.Mock).mock.calls.flat().join('');
  expect(output).toContain('停止理由:');
  expect(output).not.toMatch(/PMC\d+/);
});

test('検証群でプロトコルがないときは例外に元のパスを残す', async () => {
  const s = setup();
  const path = join(s.runtime.casesDir!, s.ids[0]!, 'protocol.md');
  unlinkSync(path);
  await expect(s.run()).rejects.toThrow(path);
});

test('開封指定の不足と検証群での開封、引数の誤りを通信とフォルダ作成の前に拒む', async () => {
  const s = setup();
  const run = (...extra: string[]) => main([...s.args, ...extra], s.runtime);
  await expect(run('--subset', 'test-half')).rejects.toThrow('試験群には --open-test-set が必要です');
  for (const extra of [['--open-test-set'], ['--subset', 'validation', '--open-test-set'], ['--subset', 'test', '--open-test-set'],
    ['--subset', 'test-half', '--open-test-set', '--open-test-set'], ['--subset', 'validation', '--subset', 'validation'],
    ['--subset', '--open-test-set'], ['--unknown', '1']]) {
    await expect(run(...extra)).rejects.toThrow('実行引数が不正です');
  }
  expect(s.fetchImpl).not.toHaveBeenCalled();
  expect(existsSync(s.root)).toBe(false);
});

test('アプリの三つの接続で提出し、済みは省略して起動履歴を残す', async () => {
  const versions = [opus, astra, qwen, 'v1selsol'];
  const s = setup(versions);
  expect(await s.run()).toBe(0);
  for (const version of versions) {
    expect(existsSync(join(s.dir(version), 'submission.json'))).toBe(true);
    expect(JSON.parse(readFileSync(join(s.dir(version), 'agent.json'), 'utf8'))).toMatchObject({
      status: 'completed', respondedModels: [loadConditions(version).model], promptTokens: 40, outputTokens: 8,
      effort: 'medium', extractionCalls: 1, generationCalls: 3, httpAttempts: 4, unknownCostCalls: 0,
    });
  }
  const hosts = new Set(s.fetchImpl.mock.calls.map(([url]) => new URL(String(url)).hostname));
  for (const host of ['api.anthropic.com', 'api.openai.com', 'openrouter.ai']) expect(hosts.has(host)).toBe(true);
  s.fetchImpl.mockClear();
  s.git.mockImplementation((cmd, arg) => cmd === 'status' ? '' : arg === 'HEAD' ? '別のコミット' : arg);
  expect(await s.run()).toBe(0);
  expect(s.fetchImpl).not.toHaveBeenCalled();
  expect(JSON.parse(readFileSync(join(s.root, 'select-manifest.json'), 'utf8')).starts).toHaveLength(2);
});

test('検証群だけを番号、PMCID、指定した版の順で流す', async () => {
  const versions = [opus, astra];
  const s = setup(versions, 2, 100);
  expect(await s.run()).toBe(0);
  for (const version of versions) expect(readdirSync(join(s.root, version)).sort()).toEqual(s.ids);
  expect(readSelectLedger(s.root).filter((_, i) => i % 4 === 0).map(({ version, pmcid, runIndex }) => [version, pmcid, runIndex]))
    .toEqual([1, 2].flatMap((i) => s.ids.flatMap((id) => versions.map((v) => [v, id, i]))));
});

test('範囲外を含む退避が 20 本あれば作り直しが必要な版だけ止める', async () => {
  const s = setup([opus, astra]);
  for (let i = 0; i < 20; i++) mkdirSync(s.dir(opus, 1) + '.failed-' + i, { recursive: true });
  mkdirSync(s.dir(opus), { recursive: true });
  expect(await s.run()).toBe(4);
  expect(readdirSync(s.dir(opus))).toEqual([]);
  expect(existsSync(join(s.dir(astra), 'submission.json'))).toBe(true);
  expect(readSelectLedger(s.root).every((row) => row.version === astra)).toBe(true);
});

test('3 本連続のエラーでその版だけ止め、再開で退避する', async () => {
  const s = setup([opus, astra], 1, 4);
  s.failures.set(loadConditions(opus).model, 400);
  expect(await s.run()).toBe(1);
  expect(existsSync(s.dir(opus, 3))).toBe(false);
  expect(existsSync(join(s.dir(astra, 3), 'submission.json'))).toBe(true);
  s.failures.clear();
  expect(await s.run()).toBe(0);
  expect(readdirSync(join(s.root, opus, s.ids[0]!)).some((name) => name.startsWith('run-1.failed-'))).toBe(true);
});

test.each([401, 402, 403])('HTTP %i で後続の版も止める', async (status) => {
  const s = setup([astra, opus]);
  s.failures.set(loadConditions(astra).model, status);
  expect(await s.run()).toBe(1);
  expect(existsSync(s.dir(opus))).toBe(false);
});

test.each([1, 6])('スキーマの強制に %i 回失敗しても抽出は 1 回と数え、全応答を記録する', async (failures) => {
  const version = 'v11selopus56';
  const s = setup([version]);
  for (let i = 0; i < failures; i++) {
    s.fetchImpl.mockResolvedValueOnce(json({ model: loadConditions(version).model, stop_reason: 'schema_enforcement_failed',
      content: [], usage: { input_tokens: 10, output_tokens: 2 } }));
  }
  expect(await s.run()).toBe(0);
  const agent = JSON.parse(readFileSync(join(s.dir(version), 'agent.json'), 'utf8'));
  expect(agent).toMatchObject(failures === 6
    ? { status: 'extraction_failed', extractionCalls: 1, generationCalls: 0, httpAttempts: 6,
      promptTokens: 60, outputTokens: 12, finishReasons: { schema_enforcement_failed: 6 } }
    : { status: 'completed', extractionCalls: 1, generationCalls: 3, httpAttempts: 5,
      promptTokens: 50, outputTokens: 10, finishReasons: { schema_enforcement_failed: 1, end_turn: 2, tool_use: 2 } });
});

test.each(['max_tokens', 'refusal', 'unknown'])('生成の停止理由が %s なら再送せず提出なしとする', async (reason) => {
  const s = setup();
  const model = loadConditions(opus).model;
  s.fetchImpl.mockResolvedValueOnce(reply(model, 0));
  s.fetchImpl.mockResolvedValueOnce(json({ model, stop_reason: reason, content: [], usage: { input_tokens: 10, output_tokens: 2 } }));
  expect(await s.run()).toBe(0);
  expect(JSON.parse(readFileSync(join(s.dir(opus), 'agent.json'), 'utf8'))).toMatchObject({
    status: 'no_submission', extractionCalls: 1, generationCalls: 1, httpAttempts: 2, promptTokens: 20, outputTokens: 4,
  });
});

test('524 の送信は select では初回込みで 6 回、app-anthropic では 1 回に限る', async () => {
  const s = setup();
  s.failures.set(loadConditions(opus).model, 524);
  expect(await s.run()).toBe(1);
  expect(s.fetchImpl).toHaveBeenCalledTimes(6);
  const app = setup(['v1app']);
  app.failures.set(loadConditions('v1app').model, 524);
  const rows = Array.from({ length: 16 }, (_, i) => review(16 - i));
  const development = rows.find((row) => splitReviews(rows).get(row.pmcid) === 'development');
  writeJson(join(app.runtime.casesDir!, 'subsets.json'), { fixed: [development!.pmcid] });
  expect(await appMain(['--runs', app.root, '--version', 'v1app', '--subset', 'fixed', '--runs-per-review', '1'], app.runtime)).toBe(1);
  expect(app.fetchImpl).toHaveBeenCalledTimes(1);
});

test('費用上限なら通信せず終了コード 5 を返す', async () => {
  const s = setup();
  s.runtime.env.P2F_COST_LIMIT_USD = '0.001';
  expect(await s.run()).toBe(5);
  expect(s.fetchImpl).not.toHaveBeenCalled();
  s.runtime.env.P2F_COST_LIMIT_USD = '10';
  expect(await s.run()).toBe(0);
  expect(() => report(['--runs', s.root], s.runtime)).toThrow('費用の上限で止まったため判定しない');
});

test('道具を使わないモデルや作業ツリーの変更は実行フォルダ作成前に拒否する', async () => {
  const s = setup([astra]);
  const path = join(s.harnessDir, astra, 'conditions.json');
  writeJson(path, { ...loadConditions(astra), model: 'gpt-other' });
  await expect(s.run()).rejects.toThrow('道具');
  writeJson(path, loadConditions(astra));
  s.git.mockReturnValueOnce('?? untracked');
  await expect(s.run()).rejects.toThrow('作業ツリー');
  expect(existsSync(s.root)).toBe(false);
  expect(s.fetchImpl).not.toHaveBeenCalled();
});

test('開始時から src が変われば通信前に止める', async () => {
  const s = setup();
  expect(await s.run()).toBe(0);
  s.fetchImpl.mockClear();
  s.git.mockImplementation((cmd, arg) => cmd === 'status' ? '' : arg === 'HEAD:src' ? '変更' : arg);
  await expect(s.run()).rejects.toThrow('src');
  expect(s.fetchImpl).not.toHaveBeenCalled();
});

test('--reviews の範囲外のプロトコルが 1 字変わっても通信と判定の前に止める', async () => {
  const s = setup();
  s.failures.set(loadConditions(opus).model, 400);
  expect(await s.run()).toBe(1);
  s.failures.clear();
  s.fetchImpl.mockClear();
  writeFileSync(join(s.runtime.casesDir!, s.ids[1]!, 'protocol.md'), '合成プロトコル改');
  await expect(s.run()).rejects.toThrow('inputs');
  expect(s.fetchImpl).not.toHaveBeenCalled();
  expect(() => report(['--runs', s.root], s.runtime)).toThrow('inputs');
});

test('提出後でも別モデルの応答は作り直しの対象に残す', async () => {
  const s = setup([astra, opus]);
  const model = loadConditions(astra).model;
  for (let i = 0; i < 3; i++) s.fetchImpl.mockResolvedValueOnce(reply(model, i));
  s.fetchImpl.mockResolvedValueOnce(reply(model + '-mini', 3));
  expect(await s.run()).toBe(1);
  expect(JSON.parse(readFileSync(join(s.dir(astra), 'agent.json'), 'utf8')).status).toBe('error');
  expect(existsSync(s.dir(opus))).toBe(false);
});

test('再試行で論理呼び出し数を増やさず、失敗分の予約も残す', async () => {
  const s = setup([astra]);
  s.fetchImpl.mockRejectedValueOnce(new Error('FAKE_OPENAI'));
  expect(await s.run()).toBe(0);
  expect(JSON.parse(readFileSync(join(s.dir(astra), 'agent.json'), 'utf8'))).toMatchObject({
    status: 'completed', extractionCalls: 1, generationCalls: 3, promptTokens: 40, outputTokens: 8, httpAttempts: 5, unknownCostCalls: 1,
  });
  expect(readSelectLedger(s.root)[0]!.unknown).toBe(true);
});

test.each(['OPENAI_API_KEY', 'NCBI_API_KEY', 'P2F_COST_LIMIT_USD'])('必要な環境変数 %s がなければ通信しない', async (key) => {
  const s = setup([astra]);
  delete s.runtime.env[key];
  await expect(s.run()).rejects.toThrow(key);
  expect(s.fetchImpl).not.toHaveBeenCalled();
});

test('並行実行中の全体停止では開始済みの一本を待ち、次の仕事を取らない', async () => {
  const s = setup([opus, astra, qwen]);
  s.args[s.args.indexOf('--concurrency') + 1] = '2';
  s.failures.set(loadConditions(opus).model, 401);
  expect(await s.run()).toBe(1);
  expect(JSON.parse(readFileSync(join(s.dir(astra), 'agent.json'), 'utf8')).status).toBe('completed');
  expect(existsSync(s.dir(qwen))).toBe(false);
});
