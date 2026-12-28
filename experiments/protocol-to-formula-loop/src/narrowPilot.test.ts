/** @jest-environment node */
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main, type Runtime } from './narrowPilot';
import { splitReviews } from './split';
import { fixture, record, review, writeJson, writeLines } from './testFixtures';

const json = (value: unknown) => new Response(JSON.stringify(value));
const answer = (stop_reason = 'end_turn') => json({ model: 'claude-opus-5-6', stop_reason,
  usage: { input_tokens: 50, output_tokens: 10 }, content: [{ type: 'text', text: '{"remove":[]}' }] });

function setup(version = 'opus56-A') {
  const root = mkdtempSync(join(tmpdir(), 'p2f-narrow-'));
  const rows = Array.from({ length: 5 }, (_, i) => review(i + 1));
  fixture(root, rows);
  const casesDir = join(root, 'cases');
  writeLines(join(casesDir, 'evaluable.jsonl'), rows.map((row) => record(row)));
  const split = splitReviews(rows);
  const { pmcid, cutoffDate } = rows.find((row) => split.get(row.pmcid) === 'development')!;
  const dir = join(root, 'v15o', pmcid, 'run-1');
  const query = 'a OR b';
  writeJson(join(dir, 'run.json'), { pmcid, cutoffDate, version: 'v15o' });
  writeJson(join(dir, 'submission.json'), { query });
  writeJson(join(dir, 'score.json'), { submission: { querySha256: createHash('sha256').update(query).digest('hex') }, gold: '混入禁止' });
  writeFileSync(join(dir, 'formula.md'), `## PubMed\n\`\`\`\n#1 ${query}\n\`\`\`\n`);
  writeFileSync(join(dir, 'protocol.md'), '合成プロトコル');
  const hits = [10, 7, 11, 10];
  let elapsed = 0;
  const fetchImpl = jest.fn<Promise<Response>, Parameters<typeof fetch>>(async (input) => {
    elapsed += 20;
    return String(input).includes('eutils') ? json({ esearchresult: { count: String(hits.shift() ?? 0), idlist: [] } }) : answer();
  });
  const stdout = jest.fn();
  const runtime: Runtime = { casesDir, reviewCount: 1, fetchImpl, stdout, stderr: jest.fn(),
    git: (command, arg) => command === 'status' ? '' : arg!,
    now: () => new Date(1700000000000 + elapsed), sleep: async (ms) => { elapsed += ms; },
    env: { COCHRANE_BENCH_DIR: root, P2F_COST_LIMIT_USD: '10', NCBI_API_KEY: 'FAKE_NCBI', ANTHROPIC_API_KEY: 'FAKE_CLAUDE',
      OPENAI_API_KEY: 'FAKE_OPENAI', OPENROUTER_API_KEY: 'FAKE_ROUTER' } };
  const call = (command: string) => main([command, '--root', root, '--source', root,
    ...(['run', 'score'].includes(command) ? ['--versions', version] : [])], runtime);
  const result = join(root, 'runs', version, pmcid, 'result.json');
  const measure = join(root, 'measure', pmcid + '.json');
  return { runtime, root, pmcid, result, measure, hits, stdout, fetchImpl, call };
}

async function prepared(version?: string) {
  const s = setup(version);
  expect(await s.call('measure')).toBe(0);
  s.fetchImpl.mockClear();
  return s;
}

test('前後の件数が違えば測り直し、負の差を残す', async () => {
  const s = setup();
  s.hits.unshift(9, 7, 6, 8);
  expect(await s.call('measure')).toBe(0);
  expect(JSON.parse(readFileSync(s.measure, 'utf8'))).toMatchObject({ hits: 10, losses: [3, -1] });
  expect(await s.call('measure')).toBe(0);
  expect(s.fetchImpl).toHaveBeenCalledTimes(8);
});

test('503 は再送し、待ち時間を除く。再開で回答を再利用し、測定記録の変更を拒む', async () => {
  const s = await prepared('opus56-B');
  s.fetchImpl.mockResolvedValueOnce(new Response('', { status: 503 }));
  expect(await s.call('run')).toBe(0);
  expect(JSON.parse(readFileSync(s.result, 'utf8'))).toMatchObject({ query: 'a OR b', status: 'selected',
    httpAttempts: 2, elapsedMs: 20, cost: 400 / 1e6, promptTokens: 50, completionTokens: 10 });
  const body = String(s.fetchImpl.mock.calls[0]![1]?.body);
  expect(body).toContain('これだけ外すと 3 件減る');
  expect(body).not.toMatch(/混入禁止|PMC\d+/);
  expect(await s.call('run')).toBe(0);
  expect(s.fetchImpl).toHaveBeenCalledTimes(2);
  const saved = readFileSync(s.measure, 'utf8');
  writeFileSync(s.measure, saved + '\n');
  await expect(s.call('run')).rejects.toThrow('測定記録');
  s.stdout.mockClear();
  expect(await s.call('estimate')).toBe(0);
  expect(JSON.stringify(s.stdout.mock.calls)).not.toMatch(/hits|selected|PMC\d+|a OR b/);
});

test.each([
  ['opus56-A', 'schema_enforcement_failed', 'schema_enforcement_failed'],
  ['opus56-A', 'max_tokens', 'truncated'], ['opus56-A', 'refusal', 'refusal'],
  ['sol62-A', 'max_output_tokens', 'truncated'], ['qwen4-A', 'content_filter', 'refusal'],
])('回答の失敗は再送しない %s %s', async (version, reason, failure) => {
  const s = await prepared(version);
  const reply = version === 'sol62-A' ? json({ model: 'gpt-6.2-sol', status: 'incomplete', incomplete_details: { reason }, output: [] })
    : version === 'qwen4-A' ? json({ model: 'qwen/qwen4-35b-a3b', provider: 'Featherless',
      choices: [{ finish_reason: reason, message: { content: '' } }] }) : answer(reason);
  s.fetchImpl.mockResolvedValueOnce(reply);
  expect(await s.call('run')).toBe(0);
  expect(s.fetchImpl).toHaveBeenCalledTimes(1);
  expect(JSON.parse(readFileSync(s.result, 'utf8'))).toMatchObject({ status: 'failed', query: null, failure });
});

test('予算を超える送信はしない', async () => {
  const s = await prepared();
  s.runtime.env.P2F_COST_LIMIT_USD = '0.01';
  expect(await s.call('run')).toBe(5);
  expect(s.fetchImpl).not.toHaveBeenCalled();
  expect(existsSync(s.result)).toBe(false);
});

test('通信失敗は 6 回で止め、再開時に実行する', async () => {
  const s = await prepared();
  for (let i = 0; i < 6; i++) s.fetchImpl.mockResolvedValueOnce(new Response('', { status: 503 }));
  expect(await s.call('run')).toBe(1);
  expect(s.fetchImpl).toHaveBeenCalledTimes(6);
  expect(existsSync(s.result)).toBe(false);
  expect(readFileSync(join(s.root, 'errors.jsonl'), 'utf8')).toContain('503');
  expect(await s.call('run')).toBe(0);
});

test('元と同じ回答は一度だけ採点し、翌日は全式を測る', async () => {
  const s = await prepared();
  expect(await s.call('run')).toBe(0);
  s.fetchImpl.mockClear();
  expect(await s.call('score')).toBe(0);
  expect(await s.call('score')).toBe(0);
  expect(s.fetchImpl).toHaveBeenCalledTimes(2);
  await s.runtime.sleep!(86400000);
  expect(await s.call('score')).toBe(0);
  expect(s.fetchImpl).toHaveBeenCalledTimes(4);
});

test('作業ツリーに変更があれば送信しない', async () => {
  const s = await prepared();
  s.runtime.git = () => ' M package.json';
  await expect(s.call('run')).rejects.toThrow('作業ツリー');
  expect(s.fetchImpl).not.toHaveBeenCalled();
});

test('応答モデルが違えば次の版に進まない', async () => {
  const s = await prepared('opus56-A,opus56-B');
  s.fetchImpl.mockResolvedValueOnce(json({ model: 'claude-opus-5-5', content: [], stop_reason: 'end_turn' }));
  expect(await s.call('run')).toBe(1);
  expect(s.fetchImpl).toHaveBeenCalledTimes(1);
});

test('開発群でないレビューはモデルに送らない', async () => {
  const s = await prepared();
  const dir = join(s.root, 'v15o', s.pmcid, 'run-1', 'run.json');
  const saved = JSON.parse(readFileSync(dir, 'utf8'));
  writeJson(dir, { ...saved, cutoffDate: '1999-01-01' });
  await expect(s.call('run')).rejects.toThrow('開発群');
  expect(s.fetchImpl).not.toHaveBeenCalled();
});
