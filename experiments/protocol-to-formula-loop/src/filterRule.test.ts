/** @jest-environment node */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConditions } from './conditions';
import { main, planFilterRemoval } from './filterRule';
import { scoreSubmission, type SubmissionOutcome } from './metrics';
import { createRun, writeJson } from './runDir';
import { readSubmissionState } from './scoreRuns';
import { splitReviews } from './split';
import type { RunRuntime } from './startRuns';
import { validateFormulaMd } from './submission';
import { fixture, review, writeLines } from './testFixtures';

const terms = '(randomized controlled trial[pt] OR controlled clinical trial[pt] OR randomized[tiab] OR placebo[tiab] OR drug therapy[sh] OR randomly[tiab] OR trial[tiab] OR groups[tiab])';
const animals = '(animals[mh] NOT (humans[mh] AND animals[mh]))';
const filter = `${terms} NOT ${animals}`;
const formula = (...lines: string[]) => ['## PubMed/MEDLINE', '', '```', ...lines, '```', ''].join('\n');
function query(md: string): string {
  const result = validateFormulaMd(md);
  if (!result.ok) throw new Error(result.reasons.join('\n'));
  return result.query;
}
function plan(...lines: string[]) {
  const md = formula(...lines);
  return planFilterRemoval(md, query(md));
}

test.each(['2', 'RCTfilter'])('行 #%s の動物除外を含むフィルタだけを外す', (id) => {
  expect(plan('#1 pain[tiab]', `#${id} ${filter}`, `#3 #1 AND #${id}`)).toEqual({
    status: 'ready', filterIds: [id], rebuiltQuery: `(pain[tiab]) AND (${filter})`, unfilteredQuery: '(pain[tiab])',
  });
});

test('結合行に直接書いたフィルタを外し、独立した否定の単位は残す', () => {
  expect(plan('#1 pain[tiab]', `#2 #1 AND (${filter})`)).toEqual({
    status: 'ready', filterIds: ['inline-1'], rebuiltQuery: `((pain[tiab]) AND ${terms}) NOT (${animals})`,
    unfilteredQuery: `((pain[tiab])) NOT (${animals})`,
  });
});

test('出版日と限定語の概念を残し、別の否定行を順に付ける', () => {
  const concept = 'drug therapy[sh] OR aspirin[tiab]';
  const date = '2020[dp]';
  const result = plan(`#1 ${concept}`, `#2 ${date}`, `#3 ${filter}`, '#4 #1 AND #2 AND #3 NOT #5 NOT #6',
    '#5 child[tiab]', '#6 drug therapy[Subheading]');
  expect(result).toMatchObject({ status: 'ready', filterIds: ['3'],
    unfilteredQuery: `(((${concept}) AND (${date})) NOT ((child[tiab]))) NOT ((drug therapy[Subheading]))` });
});

test('引用符、大小文字、空白、タグの別名を吸収する', () => {
  const alias = '("Randomized  Controlled Trial" [Publication Type] OR "controlled clinical trial"[PT] OR Randomized[TIAB] OR placebo[tiab]'
    + ' OR randomly[tiab] OR groups[tiab] OR TRIAL[Title/Abstract] OR "drug therapy"[Subheading])'
    + ' NOT ("Animals"[MeSH Terms] NOT (Humans[Mesh] AND Animals[MH]))';
  expect(plan('#1 pain[tiab]', `#2 ((${alias}))`, '#3 #1 AND #2')).toMatchObject({ status: 'ready', unfilteredQuery: '(pain[tiab])' });
});

test.each(['randomized controlled trial[pt] OR pain[tiab]', 'randomized controlled trial[pt] OR drug therapy[sh]', `${terms} NOT child[tiab]`])('概念を巻き込む可能性がある %s は保留する', (line) => {
  expect(plan('#1 asthma[tiab]', `#2 ${line}`, '#3 #1 AND #2').status).toBe('undetermined');
});

test('概念の行の語の組の奥にある RCT の語では、その行を外さず保留にもしない', () => {
  const concept = 'primaquine[tiab] OR ((gametocyt*[tiab]) AND (random*[tiab] OR "randomized controlled trial"[pt]))';
  expect(plan(`#1 ${concept}`, '#2 malaria[tiab]', '#3 #1 AND #2')).toEqual({ status: 'no_filter' });
  expect(plan(`#1 ${concept}`, `#2 ${filter}`, '#3 #1 AND #2')).toMatchObject({ status: 'ready', filterIds: ['2'], unfilteredQuery: `(${concept})` });
  expect(plan('#1 asthma[tiab]', `#2 pain[tiab] AND ${terms}`, '#3 #1 AND #2').status).toBe('undetermined');
});

test('フィルタだけの式、OR 結合、無効な式、提出と違う式は保留する', () => {
  expect(plan(`#1 ${filter}`).status).toBe('undetermined');
  expect(plan('#1 pain[tiab]', `#2 ${filter}`, '#3 #1 OR #2').status).toBe('undetermined');
  expect(planFilterRemoval('', '').status).toBe('undetermined');
  expect(planFilterRemoval(formula('#1 pain[tiab]'), '別の式').status).toBe('undetermined');
});

test('名前だけのフィルタ、限定語、否定された RCT は外さない', () => {
  expect(plan('#1 pain[tiab]', '#RCTfilter drug therapy[Subheading]', `#2 ${filter}`, '#3 #1 AND #RCTfilter NOT #2'))
    .toEqual({ status: 'no_filter' });
});

const pmids = ['11111111', '22222222'];
function setup(unfilteredHits = 5000, rebuiltHits = 10, captured = [...pmids].reverse()) {
  const root = mkdtempSync(join(tmpdir(), 'p2f-filter-'));
  const casesDir = join(root, 'cases'), runs = join(root, 'runs'), out = join(root, 'out');
  const rows = Array.from({ length: 5 }, (_, i) => review(i + 1));
  fixture(root, rows);
  writeLines(join(root, 'data/processed/cc-by/gold/task2_search_screen.jsonl'), rows.map(({ pmcid }) =>
    ({ pmcid, included_pmids: pmids, pmid_to_study_id: {} })));
  writeLines(join(casesDir, 'evaluable.jsonl'), rows.map(({ pmcid, cutoffDate }) =>
    ({ pmcid, cutoffDate, measuredAt: '2026-01-01Z', existing: pmids, withinCutoff: pmids })));
  const selected = rows.find((row) => splitReviews(rows).get(row.pmcid) === 'development')!;
  writeJson(join(casesDir, 'subsets.json'), { smoke: [selected.pmcid] });
  const stdout = jest.fn();
  const runtime: RunRuntime = { casesDir, env: { COCHRANE_BENCH_DIR: root, P2F_NCBI_RPS: '100000' },
    now: () => new Date('2026-01-02Z'), stdout, stderr: jest.fn(), sleep: async () => undefined,
    fetchImpl: jest.fn(async (input) => {
      const params = new URL(String(input)).searchParams;
      expect(params.get('datetype')).toBe('edat');
      expect(params.get('maxdate')).toBe('2020/01/31');
      const rebuilt = params.get('term')!.includes('randomized');
      const ids = rebuilt ? captured : pmids;
      const result = params.get('retmax') === '0' ? { count: String(rebuilt ? rebuiltHits : unfilteredHits) }
        : { count: String(ids.length), idlist: ids };
      return new Response(JSON.stringify({ esearchresult: result }));
    }) };
  const protocolPath = join(root, 'protocol.md');
  writeFileSync(protocolPath, '合成プロトコル');
  const dir = createRun({ root: runs, version: 'v0', pmcid: selected.pmcid, runIndex: 1,
    cutoffDate: selected.cutoffDate, protocolPath, conditions: loadConditions('v0'), now: runtime.now });
  const md = formula('#1 pain[tiab]', `#2 ${filter}`, '#3 #1 AND #2');
  mkdirSync(join(dir, 'submissions'));
  writeFileSync(join(dir, 'submissions/1.md'), md);
  writeJson(join(dir, 'submission.json'), { number: 1, query: query(md) });
  const scorePath = join(dir, 'score.json');
  const outcome: SubmissionOutcome = { status: 'measured', hits: 10, capturedPmids: pmids };
  const studies = pmids.map((id) => ({ id, pmids: [id] }));
  const score = { ...scoreSubmission(studies, pmids, outcome), outcome, measuredAt: '2026-01-01Z',
    submission: readSubmissionState(dir).fingerprint, submitAttempts: 0 };
  writeJson(scorePath, score);
  const path = join(out, 'v0', selected.pmcid, 'run-1.json');
  const args = ['--runs', runs, '--version', 'v0', '--subset', 'smoke', '--runs-per-review', '1', '--out', out];
  return { args, runtime, path, scorePath, score, stdout, dir };
}

test.each([5000, 5001])('除外後 %i 件の適用判定と再開、元の採点の保持', async (hits) => {
  const s = setup(hits);
  const before = readFileSync(s.scorePath, 'utf8');
  expect(await main(s.args, s.runtime)).toBe(0);
  const row = JSON.parse(readFileSync(s.path, 'utf8'));
  expect(row).toMatchObject({ status: 'ready', submission: s.score.submission, scoreMeasuredAt: s.score.measuredAt,
    rebuilt: { hits: 10 }, matchesScore: true, unfilteredHits: hits, applied: hits === 5000 });
  if (hits === 5000) expect(row.score).toMatchObject({ hits, allCaptured: true, outcome: { status: 'measured', hits, capturedPmids: pmids } });
  else expect(row.score).toEqual(s.score);
  expect(readFileSync(s.scorePath, 'utf8')).toBe(before);
  (s.runtime.fetchImpl as jest.Mock).mockClear();
  expect(await main(s.args, s.runtime)).toBe(0);
  expect(s.runtime.fetchImpl).not.toHaveBeenCalled();
  expect(JSON.parse(s.stdout.mock.calls[1]![0])).toEqual({ runs: 1, withFilter: 1, applied: Number(hits === 5000),
    undetermined: 0, mismatches: 0, measurementFailures: 0 });
  writeJson(s.scorePath, { ...s.score, measuredAt: '2026-01-03Z' });
  expect(await main(s.args, s.runtime)).toBe(0);
  expect(s.runtime.fetchImpl).toHaveBeenCalled();
});

test.each([{ hits: 11, ids: pmids }, { hits: 10, ids: pmids.slice(1) }])('組み直しの件数か捕捉が違えば元の採点を使う %#', async ({ hits, ids }) => {
  const s = setup(100, hits, ids);
  expect(await main(s.args, s.runtime)).toBe(0);
  expect(JSON.parse(readFileSync(s.path, 'utf8'))).toMatchObject({ matchesScore: false, unfilteredHits: 100, applied: false, score: s.score });
  expect(JSON.parse(s.stdout.mock.calls[0]![0])).toMatchObject({ mismatches: 1, applied: 0 });
});

test.each([true, false])('測定失敗時は記録を残さず再開時に測り直す（組み直しの失敗 %s）', async (first) => {
  const s = setup(100, 11);
  const fetchImpl = s.runtime.fetchImpl;
  s.runtime.fetchImpl = async (input, init) => {
    if (!first && new URL(String(input)).searchParams.get('term')!.includes('randomized')) return fetchImpl(input, init);
    return new Response(JSON.stringify({ esearchresult: { ERROR: '合成の障害' } }));
  };
  expect(await main(s.args, s.runtime)).toBe(1);
  expect(existsSync(s.path)).toBe(false);
  expect(JSON.parse(s.stdout.mock.calls[0]![0])).toMatchObject({ withFilter: 1, mismatches: first ? 0 : 1, measurementFailures: 1 });
  s.runtime.fetchImpl = fetchImpl;
  expect(await main(s.args, s.runtime)).toBe(0);
  expect(existsSync(s.path)).toBe(true);
});

test('フィルタを外した後に元の捕捉が減っていれば測定失敗として扱う', async () => {
  const s = setup();
  const fetchImpl = s.runtime.fetchImpl;
  s.runtime.fetchImpl = async (input, init) => {
    const params = new URL(String(input)).searchParams;
    if (params.get('term')!.includes('randomized') || params.get('retmax') === '0') return fetchImpl(input, init);
    return new Response(JSON.stringify({ esearchresult: { count: '1', idlist: pmids.slice(1) } }));
  };
  expect(await main(s.args, s.runtime)).toBe(1);
  expect(existsSync(s.path)).toBe(false);
});

test('外した後が 0 件なら測定失敗として扱う', async () => {
  const s = setup(0);
  expect(await main(s.args, s.runtime)).toBe(1);
  expect(existsSync(s.path)).toBe(false);
});

test('採点と提出が一致しなければ再開前に止める', async () => {
  const s = setup();
  writeFileSync(join(s.dir, 'tool-log.jsonl'), JSON.stringify({ command: 'submit' }) + '\n');
  await expect(main(s.args, s.runtime)).rejects.toThrow('採点記録');
  expect(s.runtime.fetchImpl).not.toHaveBeenCalled();
});

test.each(['no_filter', 'undetermined', 'no_submission'])('%s は通信せず元の採点を保存する', async (status) => {
  const s = setup();
  const md = formula('#1 pain[tiab]');
  writeFileSync(join(s.dir, 'submissions/1.md'), md);
  if (status === 'no_filter') writeJson(join(s.dir, 'submission.json'), { number: 1, query: query(md) });
  const score = { ...s.score, submission: readSubmissionState(s.dir).fingerprint };
  if (status === 'no_submission') Object.assign(score, { failed: true, failure: 'zero_hits', hits: 0,
    outcome: { status: 'measured', hits: 0, capturedPmids: [] } });
  writeJson(s.scorePath, score);
  expect(await main(s.args, s.runtime)).toBe(0);
  expect(s.runtime.fetchImpl).not.toHaveBeenCalled();
  expect(JSON.parse(readFileSync(s.path, 'utf8'))).toMatchObject({ status, applied: false, score });
});
