/** @jest-environment node */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from 'dotenv';
import { main } from './appRun';
import { loadConditions, validateConditions } from './conditions';
import { readSubmissionState } from './scoreRuns';
import { readBudget, runPath } from './runDir';
import { procedureBody, findLeaks } from './leakCheck';
import { splitReviews } from './split';
import type { RunRuntime } from './startRuns';
import { fixture, record, review, writeJson, writeLines } from './testFixtures';
import { EXTRACT_PROTOCOL_AGENT_SYSTEM_PROMPT, EXTRACT_PROTOCOL_SYSTEM_PROMPT } from '../../../src/features/formula/skills/extractProtocol';
import { BLOCK_DESIGNER_SYSTEM_PROMPT } from '../../../src/features/formula/skills/blockDesigner';
import { MESH_SUGGESTER_SYSTEM_PROMPT } from '../../../src/features/formula/skills/meshSuggester';
import { FREEWORD_DESIGNER_SYSTEM_PROMPT } from '../../../src/features/formula/skills/freewordDesigner';
import { AGENT_DRAFT_PROCEDURE, AGENT_DRAFT_SETTINGS } from '../../../src/features/formula/agentDraft/procedure';
import { renderPromptTemplate } from '../../../src/features/formula/skills/renderPromptTemplate';
import { COCHRANE_HSSS_2024_PUBMED } from '../../../src/features/formula/skills/filterDesigner';
import * as ncbi from './ncbi';

jest.mock('dotenv', () => ({ config: jest.fn() }));
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const reply = (content: unknown[], stop_reason = 'end_turn') => ({ content, stop_reason, model: 'claude-fixed-response', usage: { input_tokens: 10, output_tokens: 2 } });
const text = (value: string) => reply([{ type: 'text', text: value }]);
const call = (name: string, input: unknown) => reply([{ type: 'tool_use', id: 'call1', name, input }], 'tool_use');
const extraction = () => text(JSON.stringify({ framework_type: 'pico', research_question: '合成疑問', study_design: 'RCT',
  inclusion_criteria: '合成組入', exclusion_criteria: '合成除外', blocks: [{ block_label: 'A', description: '概念 A' },
    { block_label: 'B', description: '概念 B' }], combination_expression: '#1 AND #2', suggested_filter_ids: ['RCTfilter'] }));
const formula = '## PubMed\n```\n#1 synthetic[tiab]\n#2 example[tiab]\n```\n';
const done = () => text('終了');
function setup(responses: (unknown | Response | Error)[] = [extraction(), done()], runs = 1, concurrency = 1, version = 'v1app') {
  const root = mkdtempSync(join(tmpdir(), 'p2f-app-'));
  const casesDir = join(root, 'cases'), harnessDir = join(root, 'harness');
  const rows = Array.from({ length: 10 }, (_, i) => review(i + 1));
  fixture(root, rows);
  const selected = rows.find((row) => splitReviews(rows).get(row.pmcid) === 'development')!;
  writeLines(join(casesDir, 'evaluable.jsonl'), rows.map((row) => record(row)));
  writeJson(join(casesDir, 'subsets.json'), { fixed: [selected.pmcid] });
  mkdirSync(join(casesDir, selected.pmcid));
  writeFileSync(join(casesDir, selected.pmcid, 'protocol.md'), '合成プロトコル');
  const conditionFile = join(harnessDir, version, 'conditions.json');
  writeJson(conditionFile, loadConditions(version));
  const bodies: Record<string, unknown>[] = [], searches: Record<string, string>[] = [];
  const fetchImpl = jest.fn<Promise<Response>, Parameters<typeof fetch>>(async (input, init) => {
    if (String(input).includes('eutils')) {
      const url = new URL(String(input));
      searches.push(Object.fromEntries(init?.method === 'POST' ? new URLSearchParams(String(init.body)) : url.searchParams));
      return json({ esearchresult: { count: searches[searches.length - 1]!.db === 'mesh' ? '0' : '12', idlist: [] } });
    }
    if (version === 'v1appast') {
      expect(String(input)).toBe('https://openrouter.ai/api/v1/chat/completions');
      expect(init?.headers).toMatchObject({ Authorization: 'Bearer FAKE_OPENROUTER_SECRET' });
    } else if (version === 'v1app') {
      expect(String(input)).toBe('https://api.anthropic.com/v1/messages');
    } else {
      const url = new URL(String(input));
      expect(url.hostname).toBe('generativelanguage.googleapis.com');
      expect(url.pathname).toBe(`/v1beta/models/${loadConditions(version).model}:generateContent`);
      expect(url.searchParams.get('key')).toBe('FAKE_GEMINI_SECRET');
    }
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    if (!responses.length) throw new Error('合成応答が不足しています');
    const value = responses.shift();
    if (value instanceof Error) throw value;
    return value instanceof Response ? value : json(value);
  });
  let elapsed = 0;
  const runtime: RunRuntime = { casesDir, harnessDir,
    env: { COCHRANE_BENCH_DIR: root, ANTHROPIC_API_KEY: 'FAKE_ANTHROPIC_SECRET', NCBI_API_KEY: 'FAKE_NCBI_SECRET',
      ...(version === 'v1appast' ? { OPENROUTER_API_KEY: 'FAKE_OPENROUTER_SECRET', P2F_COST_LIMIT_USD: '10' }
        : version !== 'v1app' ? { GEMINI_API_KEY: 'FAKE_GEMINI_SECRET' } : {}) },
    now: () => new Date(Date.parse('2026-01-01T00:00:00Z') + elapsed), stdout: jest.fn(), stderr: jest.fn(),
    sleep: jest.fn(async (ms) => { elapsed += ms; }), fetchImpl };
  const args = ['--runs', join(root, 'runs'), '--version', version, '--subset', 'fixed', '--runs-per-review', String(runs), '--concurrency', String(concurrency)];
  const dir = runPath(join(root, 'runs'), version, selected.pmcid, 1);
  const read = (name: string) => readFileSync(join(dir, name), 'utf8');
  const agent = () => JSON.parse(read('agent.json')) as Record<string, unknown>;
  return { args, runtime, dir, read, agent, responses, fetchImpl, bodies, searches, selected, conditionFile };
}
afterEach(() => jest.restoreAllMocks());

const geminiText = (value: string) => ({
  candidates: [{ content: { parts: [{ text: value }] } }],
  usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 },
  modelVersion: 'gemini-fixed-response', model: '優先しないモデル',
});
const geminiExtraction = () => geminiText(JSON.stringify({ framework_type: 'pico', research_question: '合成疑問 FAKE_GEMINI_SECRET',
  study_design: 'RCT', inclusion_criteria: '合成組入', exclusion_criteria: '合成除外',
  blocks: [{ block_label: 'A', description: '概念 A' }, { block_label: 'B', description: '概念 B' }],
  combination_expression: '#1 AND #2' }));
const geminiGeneration = () => ['synthetic', 'example'].flatMap((term) => [
  geminiText(JSON.stringify({ concept_summary: term, mesh_requirements: [], freeword_requirements: [term], rationale: 'FAKE_GEMINI_SECRET' })),
  geminiText(JSON.stringify({ suggestions: [] })),
  geminiText(JSON.stringify({ freewords: [{ query: `${term}[tiab]`, rationale: '合成語' }] })),
]);

test('Gemini の抽出・1 問 1 答の生成をアプリの既定で実行し、提出 1 回として採点できる', async () => {
  const s = setup([geminiExtraction(), ...geminiGeneration()], 1, 1, 'v1appgl');
  delete s.runtime.env.ANTHROPIC_API_KEY;
  expect(await main(s.args, s.runtime)).toBe(0);
  expect(s.agent()).toMatchObject({ status: 'completed', model: 'gemini-3.5-flash-lite', effort: null,
    respondedModels: ['gemini-fixed-response'], extractionCalls: 1, generationCalls: 6, promptTokens: 70, outputTokens: 14 });
  expect(readSubmissionState(s.dir)).toMatchObject({ submitAttempts: 1, submission: { number: 1,
    query: `(synthetic[tiab]) AND (example[tiab]) AND (${COCHRANE_HSSS_2024_PUBMED})` } });
  expect(s.read('submissions/1.md')).toContain('#RCTfilter');
  expect(existsSync(join(s.dir, 'submissions/0.md'))).toBe(false);
  expect(readBudget(s.dir)).toEqual({ measurements: 0, submissions: 1 });
  expect(s.read('tool-log.jsonl').trim().split('\n').map((line) => JSON.parse(line).command)).toEqual(['submit']);
  expect(s.bodies.map((body) => body.systemInstruction)).toEqual([
    EXTRACT_PROTOCOL_SYSTEM_PROMPT,
    ...Array.from({ length: 2 }, () => [BLOCK_DESIGNER_SYSTEM_PROMPT, MESH_SUGGESTER_SYSTEM_PROMPT, FREEWORD_DESIGNER_SYSTEM_PROMPT]).flat(),
  ].map((prompt) => ({ parts: [{ text: prompt }] })));
  expect(s.bodies.map((body) => (body.generationConfig as Record<string, unknown>).temperature)).toEqual([0.2, 0.3, 0.3, 0.4, 0.3, 0.3, 0.4]);
  for (const body of s.bodies) {
    expect(body).not.toHaveProperty('tools');
    expect(body.generationConfig).not.toHaveProperty('thinkingConfig');
  }
  for (const [url] of s.fetchImpl.mock.calls) {
    expect(String(url)).not.toContain('anthropic.com');
  }
  const checkFiles = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        checkFiles(path);
      } else {
        expect(readFileSync(path, 'utf8')).not.toContain('FAKE_GEMINI_SECRET');
      }
    }
  };
  checkFiles(s.dir);
  expect(JSON.stringify((s.runtime.stdout as jest.Mock).mock.calls)).not.toContain('FAKE_GEMINI_SECRET');
});

test('Gemini キーが無いと実行フォルダの作成・通信前に拒否する', async () => {
  const s = setup([], 1, 1, 'v1appgl');
  delete s.runtime.env.GEMINI_API_KEY;
  await expect(main(s.args, s.runtime)).rejects.toThrow('GEMINI_API_KEY が必要です');
  expect(s.fetchImpl).not.toHaveBeenCalled();
  expect(existsSync(s.dir)).toBe(false);
});

test('Gemini の抽出は不正応答を 3 回まで試し、生成の不正応答は error として作り直す', async () => {
  const failed = setup([geminiText('{}'), geminiText('{'), geminiText('{}')], 1, 1, 'v1appgl');
  expect(await main(failed.args, failed.runtime)).toBe(0);
  expect(failed.agent()).toMatchObject({ status: 'extraction_failed', extractionCalls: 3, generationCalls: 0 });
  const s = setup([geminiText('{}'), geminiExtraction(), geminiText('{')], 1, 1, 'v1appgl');
  expect(await main(s.args, s.runtime)).toBe(1);
  expect(s.agent()).toMatchObject({ status: 'error', extractionCalls: 2, generationCalls: 1 });
  expect(readSubmissionState(s.dir)).toMatchObject({ submitAttempts: 0, submission: null });
  s.responses.push(geminiExtraction(), ...geminiGeneration());
  expect(await main(s.args, s.runtime)).toBe(0);
  expect(s.agent().status).toBe('completed');
  expect(existsSync(`${s.dir}.failed-20260101T000000Z`)).toBe(true);
});

test('Gemini の通信再試行にも同じ期限と待機を使い、失敗時のキーを伏せる', async () => {
  const s = setup([json({}, 503), geminiExtraction(), new Error('FAKE_GEMINI_SECRET')], 1, 1, 'v1appgl');
  expect(await main(s.args, s.runtime)).toBe(1);
  expect(s.agent()).toMatchObject({ status: 'error', extractionCalls: 1, generationCalls: 1 });
  expect((s.runtime.sleep as jest.Mock).mock.calls).toEqual([[1000]]);
  expect(new Set(s.fetchImpl.mock.calls.map(([, init]) => init?.signal)).size).toBe(3);
  expect(s.read('agent.json')).not.toContain('FAKE_GEMINI_SECRET');
  expect(JSON.stringify((s.runtime.stdout as jest.Mock).mock.calls)).not.toContain('FAKE_GEMINI_SECRET');
});

test('アプリで抽出・生成し、承認したフィルタと結合式を展開して採点用に保存する', async () => {
  const s = setup([extraction(), call('write_formula', { content: formula }), call('tool', { command: 'check' }),
    call('tool', { command: 'count' }), call('tool', { command: 'submit' }), done()]);
  expect(await main(s.args, s.runtime)).toBe(0);
  expect(s.agent()).toMatchObject({ status: 'completed', model: 'claude-opus-5-5', effort: 'medium',
    respondedModels: ['claude-fixed-response'], extractionCalls: 1, generationCalls: 5, promptTokens: 60, outputTokens: 12 });
  expect(JSON.parse(s.read('extraction.json'))).toMatchObject({ frameworkType: 'pico', suggestedFilterIds: ['RCTfilter'], combinationExpression: '#1 AND #2' });
  const state = readSubmissionState(s.dir);
  expect(state.submitAttempts).toBe(1);
  expect(state.submission).toEqual({ number: 1, submittedAt: s.runtime.now().toISOString(),
    query: `(synthetic[tiab]) AND (example[tiab]) AND (${COCHRANE_HSSS_2024_PUBMED})` });
  expect(s.read('submissions/1.md')).toContain('#RCTfilter');
  expect(s.read('submissions/1.md')).toContain('#1 AND #2 AND #RCTfilter');
  expect(readBudget(s.dir)).toEqual({ measurements: 1, submissions: 1 });
  const logs = s.read('tool-log.jsonl').trim().split('\n').map((line) => JSON.parse(line));
  expect(logs.map((log) => log.command)).toEqual(['check', 'count', 'submit']);
  expect(logs[2]).toMatchObject({ result: '成功', args: '式ファイル 1 件', remaining: { measurements: 19, submissions: 3 } });
  expect(s.searches.length).toBeGreaterThan(1);
  for (const params of s.searches) expect(params).toMatchObject({ db: 'pubmed', retmax: '0', datetype: 'edat',
    mindate: '1800/01/01', maxdate: s.selected.cutoffDate.replace(/-/g, '/') });
  for (const body of s.bodies) { expect(body.output_config).toMatchObject({ effort: 'medium' }); expect(body).not.toHaveProperty('temperature'); }
  expect(config).not.toHaveBeenCalled();
  await main(s.args, s.runtime);
  expect(s.runtime.stdout).toHaveBeenCalledWith('済みで省略: 1 件\n');
});

test.each(['no_submission', 'extraction_failed', 'error'])('失敗状態 %s のファイルと再起動を区別する', async (status) => {
  const s = setup(status === 'no_submission' ? [extraction(), done()] : status === 'extraction_failed'
    ? [text('不正'), text('{}'), text('{')]: [new Error('FAKE_ANTHROPIC_SECRET FAKE_NCBI_SECRET https://secret.invalid/request')]);
  expect(await main(s.args, s.runtime)).toBe(status === 'error' ? 1 : 0);
  expect(s.agent().status).toBe(status);
  expect(existsSync(join(s.dir, 'submission.json'))).toBe(false);
  expect(existsSync(join(s.dir, 'submissions'))).toBe(false);
  expect(existsSync(join(s.dir, 'extraction.json'))).toBe(status === 'no_submission');
  expect(s.read('agent.json')).not.toMatch(/FAKE_ANTHROPIC_SECRET|FAKE_NCBI_SECRET|https:\/\//);
  const calls = s.fetchImpl.mock.calls.length;
  s.responses.push(extraction(), done());
  await main(s.args, s.runtime);
  expect(s.fetchImpl).toHaveBeenCalledTimes(calls + (status === 'error' ? 2 : 0));
  expect(existsSync(`${s.dir}.failed-20260101T000000Z`)).toBe(status === 'error');
  expect(JSON.stringify((s.runtime.stdout as jest.Mock).mock.calls)).not.toMatch(/FAKE_ANTHROPIC_SECRET|FAKE_NCBI_SECRET/);
});

test.each([undefined, '{', '{"status":"error"}'])('未記録・読めない・エラーの実行を退避する: %s', async (agent) => {
  const s = setup(); mkdirSync(s.dir, { recursive: true });
  if (agent !== undefined) writeFileSync(join(s.dir, 'agent.json'), agent);
  writeFileSync(join(s.dir, '途中.txt'), '保存');
  mkdirSync(`${s.dir}.failed-20260101T000000Z`);
  expect(await main(s.args, s.runtime)).toBe(0);
  expect(readFileSync(`${s.dir}.failed-20260101T000001Z/途中.txt`, 'utf8')).toBe('保存');
});

test.each(['max_tokens', 'refusal', 'unknown'])('抽出の停止理由が %s なら 3 回まで試し、失敗分も記録する', async (reason) => {
  const s = setup(Array.from({ length: 3 }, () => reply([], reason)));
  expect(await main(s.args, s.runtime)).toBe(0);
  expect(s.agent()).toMatchObject({ status: 'extraction_failed', extractionCalls: 3, generationCalls: 0,
    promptTokens: 30, outputTokens: 6, respondedModels: ['claude-fixed-response'] });
});

test('生成の拒否は提出なしとして記録し、抽出の再試行分も使用量に含める', async () => {
  const s = setup([reply([], 'max_tokens'), extraction(), reply([], 'refusal')]);
  expect(await main(s.args, s.runtime)).toBe(0);
  expect(s.agent()).toMatchObject({ status: 'no_submission', extractionCalls: 2, generationCalls: 1,
    promptTokens: 30, outputTokens: 6 });
  await main(s.args, s.runtime);
  expect(s.fetchImpl).toHaveBeenCalledTimes(3);
});

test.each(['end_turn', 'refusal'])('PubMed の通信失敗を提出なしにしない（%s）', async (reason) => {
  const s = setup([extraction(), call('write_formula', { content: formula }), call('tool', { command: 'count' }),
    reason === 'end_turn' ? done() : reply([], reason)]);
  const fetchImpl = s.runtime.fetchImpl;
  s.runtime.fetchImpl = async (input, init) => String(input).includes('eutils') ? json({}, 400) : fetchImpl(input, init);
  expect(await main(s.args, s.runtime)).toBe(1);
  expect(s.agent().status).toBe('error');
  expect(s.read('tool-log.jsonl')).toContain('測定失敗（結果不明）');
  expect(readBudget(s.dir)).toEqual({ measurements: 0, submissions: 0 });
});

test('HTTP 再試行は既定の待機を使い、各試行に別の期限を渡す', async () => {
  const s = setup([json({}, 529), json({}, 503), extraction(), done()]);
  expect(await main(s.args, s.runtime)).toBe(0);
  expect((s.runtime.sleep as jest.Mock).mock.calls).toEqual([[1000], [2000]]);
  const signals = s.fetchImpl.mock.calls.map(([, init]) => init?.signal);
  expect(new Set(signals).size).toBe(4);
  expect(s.agent()).toMatchObject({ extractionCalls: 1, generationCalls: 1 });
});

test('モデルの上限に達しても提出なしとして保存して再実行しない', async () => {
  const s = setup([extraction(), ...Array.from({ length: 60 }, () => call('write_formula', { content: formula }))]);
  expect(await main(s.args, s.runtime)).toBe(0);
  expect(s.agent()).toMatchObject({ status: 'no_submission', generationCalls: 60 });
  await main(s.args, s.runtime); expect(s.fetchImpl).toHaveBeenCalledTimes(61);
});

test('不合格・上限・MeSH の通知を記録し、最後の提出回数で保存する', async () => {
  const s = setup([extraction(), call('write_formula', { content: '不正' }), call('tool', { command: 'submit' }),
    call('write_formula', { content: formula }), call('tool', { command: 'mesh', argument: 'Synthetic' }),
    ...Array.from({ length: 4 }, () => call('tool', { command: 'submit' })), done()]);
  expect(await main(s.args, s.runtime)).toBe(0);
  const logs = s.read('tool-log.jsonl').trim().split('\n').map((line) => JSON.parse(line));
  expect(logs.map((log) => log.result)).toEqual(['検査不合格', '成功', '成功', '成功', '成功', '上限超過']);
  expect(logs[1]).toMatchObject({ command: 'mesh', args: '語 1 件' });
  expect(readBudget(s.dir)).toEqual({ measurements: 1, submissions: 4 });
  expect(readSubmissionState(s.dir).submission?.number).toBe(4);
  expect(existsSync(join(s.dir, 'submissions/4.md'))).toBe(true);
});

test('抽出が応答不正から回復でき、次の通信失敗は抽出失敗にしない', async () => {
  const s = setup([text('{}'), extraction(), done()]);
  expect(await main(s.args, s.runtime)).toBe(0);
  expect(s.agent()).toMatchObject({ status: 'no_submission', extractionCalls: 2 });
  const failed = setup([text('{}'), json({}, 401)]);
  expect(await main(failed.args, failed.runtime)).toBe(1);
  expect(failed.agent().status).toBe('error');
});

test('要求は 300 秒の signal を試行ごとに作り、時間切れをエラーにする', async () => {
  const s = setup();
  const controller = new AbortController();
  const timeout = jest.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
  s.runtime.fetchImpl = async (_input, init) => new Promise<Response>((_resolve, reject) => {
    init!.signal!.addEventListener('abort', () => reject(new Error('時間切れ')), { once: true });
    controller.abort();
  });
  expect(await main(s.args, s.runtime)).toBe(1);
  expect(timeout).toHaveBeenCalledWith(300_000);
  expect(s.agent().status).toBe('error');
});

test('外へ投げる例外でもキー・URL・ヘッダを残さない', async () => {
  const s = setup(); s.runtime.harnessDir = join(s.dir, 'FAKE_ANTHROPIC_SECRET', 'FAKE_NCBI_SECRET');
  await expect(main(s.args, s.runtime)).rejects.not.toThrow(/FAKE_ANTHROPIC_SECRET|FAKE_NCBI_SECRET/);
  const failed = setup([new Error('authorization: Bearer 非公開値\nhttps://secret.invalid/request FAKE_NCBI_SECRET')]);
  expect(await main(failed.args, failed.runtime)).toBe(1);
  expect(failed.read('agent.json')).not.toMatch(/非公開値|https:\/\/|FAKE_NCBI_SECRET/);
  expect(failed.agent().status).toBe('error');
});

test('並行する実行はレート制限を共有し、指定した並行数に収まる', async () => {
  const s = setup([], 3, 2), spy = jest.spyOn(ncbi, 'createDeps');
  let active = 0, peak = 0;
  s.runtime.fetchImpl = async (_input, init) => {
    active++; peak = Math.max(peak, active);
    await new Promise<void>((resolve) => setImmediate(resolve)); active--;
    return json(JSON.parse(String(init?.body)).tools ? done() : extraction());
  };
  expect(await main(s.args, s.runtime)).toBe(0); expect(peak).toBe(2);
  expect(spy).toHaveBeenCalledTimes(3);
  expect(new Set(spy.mock.calls.map(([options]) => options.rateLimiter)).size).toBe(1);
});

test('不正な引数・別の実行役・キーの欠落を通信前に拒否する', async () => {
  const s = setup();
  await expect(main([...s.args, '--concurrency', '2'], s.runtime)).rejects.toThrow('並行数は 1〜8');
  await expect(main([...s.args, '--unknown'], s.runtime)).rejects.toThrow('実行引数が不正です');
  delete s.runtime.env.ANTHROPIC_API_KEY;
  await expect(main(s.args, s.runtime)).rejects.toThrow('ANTHROPIC_API_KEY');
  writeJson(s.conditionFile, { ...loadConditions('v1app'), runner: 'gemini-api' });
  await expect(main(s.args, s.runtime)).rejects.toThrow('実行役が app-anthropic');
  expect(s.fetchImpl).not.toHaveBeenCalled();
});

test('対象が空でも集計を出す', async () => {
  const s = setup(); writeJson(join(s.runtime.casesDir!, 'subsets.json'), { fixed: [] });
  expect(await main(s.args, s.runtime)).toBe(0);
  expect(s.runtime.stdout).toHaveBeenCalledWith('対象: 0 件\n'); expect(s.fetchImpl).not.toHaveBeenCalled();
});

test.each([{ provider: 'anthropic' }, { thinkingLevel: 'medium' }, { seeds: { label: 'seed', max: 1 } },
  { table: false }, { table: true }, { hitsLimit: 10 }, { combine: { from: 'v1o', k: 3 } },
  { tools: ['submit', 'outside'] }, { tools: ['submit', 'titles'] }, { tools: ['submit', 'seeds'] }])('アプリに併用できない条件を拒否する: %j', (change) => {
  expect(() => validateConditions({ ...loadConditions('v1app'), ...change }, 'v1app')).toThrow('不正です');
});

test('手順書の本文はアプリの三つの定数と一致し、識別子を含まない', () => {
  const body = procedureBody(readFileSync(join(__dirname, '../harness/v1app2/procedure.md'), 'utf8'));
  expect(body).toBe('\n' + ['## ブロック抽出の指示', EXTRACT_PROTOCOL_AGENT_SYSTEM_PROMPT, '## 手順書',
    renderPromptTemplate(AGENT_DRAFT_PROCEDURE, { MAX_MEASUREMENTS: '20', MAX_SUBMISSIONS: '4' }),
    '## 設定', AGENT_DRAFT_SETTINGS].join('\n\n') + '\n');
  expect(findLeaks(body, [], new Set())).toEqual([]);
});

const routerReply = (content: string | null, name?: string, input?: unknown) => ({
  model: 'openai/gpt-6.3-astra', provider: 'OpenAI',
  choices: [{ message: { role: 'assistant', content,
    ...(name ? { tool_calls: [{ id: name, type: 'function', function: { name, arguments: JSON.stringify(input) } }] } : {}) },
  finish_reason: name ? 'tool_calls' : 'stop' }],
  usage: { cost: 0.125, prompt_tokens: 10, completion_tokens: 4,
    completion_tokens_details: { reasoning_tokens: 2 }, prompt_tokens_details: { cached_tokens: 3 } },
});
const routerExtraction = () => routerReply((extraction().content[0] as { text: string }).text.replace('合成疑問', '合成疑問 FAKE_OPENROUTER_SECRET'));
const routerSubmission = () => [routerExtraction(), routerReply(null, 'write_formula', { content: formula }),
  routerReply(null, 'tool', { command: 'submit' })];

test('OpenRouter でアプリの抽出指示と手順書を使い、再試行と提出を記録する', async () => {
  const s = setup([json({}, 503), ...routerSubmission(), { ...routerReply('終了'), usage: {} }], 1, 1, 'v1appast');
  delete s.runtime.env.ANTHROPIC_API_KEY;
  expect(await main(s.args, s.runtime)).toBe(0);
  expect(s.agent()).toMatchObject({ status: 'completed', effort: 'medium', provider: 'openai', respondedProviders: ['OpenAI'],
    respondedModels: ['openai/gpt-6.3-astra'], extractionCalls: 1, generationCalls: 3, httpAttempts: 5, cost: 0.375,
    promptTokens: 30, outputTokens: 12, reasoningTokens: 6, cachedTokens: 9, unknownCostCalls: 1,
    finishReasons: { stop: 2, tool_calls: 2 } });
  expect(readSubmissionState(s.dir).submission?.number).toBe(1);
  expect(s.bodies[1]!.messages).toContainEqual({ role: 'system', content: EXTRACT_PROTOCOL_AGENT_SYSTEM_PROMPT });
  expect(s.bodies[2]!.messages).toContainEqual({ role: 'system', content:
    renderPromptTemplate(AGENT_DRAFT_PROCEDURE, { MAX_MEASUREMENTS: '20', MAX_SUBMISSIONS: '4' }) + '\n\n' + AGENT_DRAFT_SETTINGS });
  for (const body of s.bodies) expect(body).not.toHaveProperty('temperature');
  const root = s.args[1]!;
  const ledger = readFileSync(join(root, 'cost-ledger.jsonl'), 'utf8');
  expect(ledger.trim().split('\n')).toHaveLength(5);
  expect(ledger).not.toMatch(/合成疑問|synthetic|合成プロトコル/);
  const check = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) check(path);
      else expect(readFileSync(path, 'utf8')).not.toContain('FAKE_OPENROUTER_SECRET');
    }
  };
  check(root);
  const output = JSON.stringify((s.runtime.stdout as jest.Mock).mock.calls);
  expect(output).not.toContain('FAKE_OPENROUTER_SECRET');
  expect(output).toContain('1.875 USD');
  s.runtime.harnessDir = join(root, 'FAKE_OPENROUTER_SECRET');
  await expect(main(s.args, s.runtime)).rejects.not.toThrow(/FAKE_OPENROUTER_SECRET/);
});

test.each([undefined, '0', '-1', 'Infinity', '誤り'])('費用上限が不正なら実行前に止める（%s）', async (limit) => {
  const s = setup([], 1, 1, 'v1appast');
  s.runtime.env.P2F_COST_LIMIT_USD = limit;
  await expect(main(s.args, s.runtime)).rejects.toThrow('P2F_COST_LIMIT_USD');
  expect(existsSync(s.args[1]!)).toBe(false);
  expect(s.fetchImpl).not.toHaveBeenCalled();
});

test('予約で費用上限を超えると送信も次の実行もしない', async () => {
  const s = setup([], 2, 1, 'v1appast');
  s.runtime.env.P2F_COST_LIMIT_USD = '1.49';
  expect(await main(s.args, s.runtime)).toBe(1);
  expect(s.fetchImpl).not.toHaveBeenCalled();
  expect(s.agent()).toMatchObject({ status: 'error', httpAttempts: 0 });
  expect(existsSync(join(s.dir, '..', 'run-2'))).toBe(false);
});

test.each([{ model: 'openai/other' }, { provider: 'Other' }, { status: 401 }, { status: 402 }, { status: 403 }])(
  '生成中の不一致や認証・残高エラーで後続を止める（%j）', async (change) => {
    const failure = 'status' in change ? json({ message: 'FAKE_OPENROUTER_SECRET' }, change.status) : { ...routerReply('終了'), ...change };
    const s = setup([routerExtraction(), failure], 2, 1, 'v1appast');
    expect(await main(s.args, s.runtime)).toBe(1);
    expect(s.agent()).toMatchObject({ status: 'error', httpAttempts: 2 });
    expect(s.read('agent.json')).not.toContain('FAKE_OPENROUTER_SECRET');
    expect(existsSync(join(s.dir, '..', 'run-2'))).toBe(false);
    expect(s.runtime.stdout).toHaveBeenCalledWith(expect.stringContaining('停止理由'));
  });

test('提出後の停止でも完了を残して後続を始めない', async () => {
  const s = setup([...routerSubmission(), json({}, 402)], 2, 1, 'v1appast');
  expect(await main(s.args, s.runtime)).toBe(1);
  expect(s.agent()).toMatchObject({ status: 'completed', httpAttempts: 4 });
  expect(existsSync(join(s.dir, '..', 'run-2'))).toBe(false);
});

test('停止時に並行実行中の一本は続け、新しい実行は始めない', async () => {
  const s = setup([json({}, 401), routerExtraction(), routerReply('終了')], 3, 2, 'v1appast');
  expect(await main(s.args, s.runtime)).toBe(1);
  expect(s.agent().status).toBe('error');
  const parent = join(s.dir, '..');
  expect(JSON.parse(readFileSync(join(parent, 'run-2', 'agent.json'), 'utf8')).status).toBe('no_submission');
  expect(existsSync(join(parent, 'run-3'))).toBe(false);
  expect(s.bodies).toHaveLength(3);
});

test('OpenRouter のキーが無い場合は実行前に止める', async () => {
  const s = setup([], 1, 1, 'v1appast');
  delete s.runtime.env.OPENROUTER_API_KEY;
  await expect(main(s.args, s.runtime)).rejects.toThrow('OPENROUTER_API_KEY');
  expect(existsSync(s.args[1]!)).toBe(false);
  expect(s.fetchImpl).not.toHaveBeenCalled();
});
