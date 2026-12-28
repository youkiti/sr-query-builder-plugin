import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { config } from 'dotenv';
import { safeText } from './appRun';
import type { Study, Tier } from './bench';
import { comparePaired } from './compare';
import { scoreSubmission, type ScoredRun, type SubmissionOutcome } from './metrics';
import { quantile } from './narrowing';
import { costs, counts, mean, options, readScores, scoringInputs, sha, utcDay, type Result, type Runtime } from './narrowPilot';
import { writeJson } from './runDir';
import { readSelectLedger } from './selectLedger';
import { defaultRuntime } from './tool';

interface Review { pmcid: string; tier: Tier; studies: Study[]; evaluablePmids: string[] }
interface Answer { outcome: SubmissionOutcome; removed: number; failure?: string; result?: Result }
interface Row { review: Review; answers: Map<string, Answer> }

function collect(opts: ReturnType<typeof options>, runtime: Runtime) {
  const days = new Set<string>();
  const rows = scoringInputs(opts, runtime).map(({ review, entries }) => {
    const scores = readScores(opts.root, review.pmcid);
    const answers = new Map<string, Answer>();
    for (const [version, { query, result, removed }] of entries) {
      if (query === null) {
        answers.set(version, { outcome: { status: 'invalid_submission', reason: '選択失敗' }, failure: result!.failure, removed, result });
        continue;
      }
      const key = sha(query);
      const outcome = scores.outcomes[key];
      if (outcome?.status !== 'measured' && outcome?.status !== 'invalid_submission') throw new Error('未確定の採点があります');
      days.add(utcDay(scores.measuredAt[key]!));
      answers.set(version, { outcome, removed, result });
    }
    return { review, answers };
  });
  return { rows, day: singleDay(days) };
}

function singleDay(days: Set<string>) {
  if (days.size !== 1) throw new Error('測定日が同じ日ではありません');
  return [...days][0]!;
}

function scored(review: Review, answer: Answer) {
  const { outcome } = answer;
  const score = scoreSubmission(review.studies, review.evaluablePmids, outcome);
  if (score.status !== 'scored' || outcome.status === 'no_submission') throw new Error('未確定の採点があります');
  const pmids = new Set(outcome.status === 'measured' ? outcome.capturedPmids : []);
  const studies = new Set(review.studies.filter((s) => s.pmids.some((id) => pmids.has(id))).map((s) => s.id));
  return { score, pmids, studies };
}
type Captures = ReturnType<typeof scored>;
interface Pair {
  pmcid: string; tier: Tier; original: Captures; current: Captures; failure: string | null; removed: number;
}

function pairs(rows: Row[], version: string, secondary: boolean): Pair[] {
  return rows.map(({ review, answers }) => {
    const base = answers.get('original')!, answer = answers.get(version)!;
    if (base.outcome.status !== 'measured') throw new Error('元の式の件数がありません');
    const original = scored(review, base), candidate = scored(review, answer);
    const failure = answer.failure ?? (answer.outcome.status === 'invalid_submission' ? 'invalid_query'
      : !candidate.score.hits && original.score.hits > 0 ? 'zero_hits' : null);
    return { pmcid: review.pmcid, tier: review.tier, original, current: secondary && failure ? original : candidate,
      failure, removed: answer.removed };
  });
}

function distribution(values: number[]) {
  return { n: values.length, median: quantile(values, 0.5), q1: quantile(values, 0.25), q3: quantile(values, 0.75) };
}

function losses(data: Pair[], unit: 'studies' | 'pmids') {
  const recall = unit === 'studies' ? 'studyRecall' : 'pmidRecall';
  let captured = 0, lost = 0, gained = 0, reviewsWithLoss = 0, reviewsAllLost = 0, largestDrop = 0;
  const proportions: number[] = [];
  for (const { original, current } of data) {
    const before = original[unit], after = current[unit];
    const missing = [...before].filter((id) => !after.has(id)).length;
    captured += before.size;
    lost += missing;
    gained += [...after].filter((id) => !before.has(id)).length;
    if (before.size) proportions.push(missing / before.size);
    if (missing) reviewsWithLoss++;
    if (missing && missing === before.size) reviewsAllLost++;
    largestDrop = Math.max(largestDrop, original.score[recall] - current.score[recall]);
  }
  return { captured, lost, gained, pooled: captured ? lost / captured : null, mean: mean(proportions),
    excluded: data.length - proportions.length, reviewsWithLoss, reviewsAllLost, largestDrop };
}

function runs(data: Pair[], side: 'original' | 'current') {
  return data.map((row) => ({ pmcid: row.pmcid, tier: row.tier, runs: [row[side].score] }));
}

function ratios(rows: { base: ScoredRun; candidate: ScoredRun }[]) {
  const valid = rows.filter(({ base, candidate }) => base.hits > 0 && !base.failed && !candidate.failed);
  return { ...distribution(valid.map(({ base, candidate }) => candidate.hits / base.hits)),
    medianHits: quantile(valid.map((r) => r.candidate.hits), 0.5), originalMedianHits: quantile(valid.map((r) => r.base.hits), 0.5) };
}

function summarize(version: string, data: Pair[], cost: ReturnType<typeof costs> | null, secondary: boolean) {
  const successful = data.filter((row) => !row.failure);
  const removed = successful.map((row) => row.removed);
  const included = secondary ? data : successful;
  // 捕捉 0 は NNR 無限大として分布に残す。0 件の式だけは NNR が定まらない。
  const nnr = included.flatMap(({ current }) => current.score.hits ? [current.score.hits / current.pmids.size] : []);
  return { version, cost, failures: counts(data.flatMap((row) => row.failure ? [row.failure] : [])),
    hitsRatio: ratios(data.map(({ original, current }) => ({ base: original.score, candidate: current.score }))),
    nnr: { ...distribution(nnr), infinite: nnr.filter((n) => n === Infinity).length },
    studies: losses(data, 'studies'), pmids: losses(data, 'pmids'),
    studyRecall: comparePaired(runs(data, 'original'), runs(data, 'current')).studyRecall,
    pmidRecallDifference: mean(data.map(({ original, current }) => current.score.pmidRecall - original.score.pmidRecall)),
    removed: { ...distribution(removed), max: removed.length ? Math.max(...removed) : null, zero: removed.filter((n) => !n).length } };
}

function aggregate(rows: Row[], versions: string[], ledger: ReturnType<typeof readSelectLedger>) {
  const treatment = (secondary: boolean) => {
    const all = [...versions, 'rule'];
    const data = new Map(all.map((v) => [v, pairs(rows, v, secondary)]));
    const summaries = all.map((v) => summarize(v, data.get(v)!, v === 'rule' ? null
      : costs(rows.map((row) => row.answers.get(v)!.result!), ledger), secondary));
    const compare = (base: string, candidate: string) => {
      const a = data.get(base)!, b = data.get(candidate)!;
      const studyRecall = comparePaired(runs(a, 'current'), runs(b, 'current')).studyRecall;
      const { n, median } = ratios(a.map((row, i) => ({ base: row.current.score, candidate: b[i]!.current.score })));
      return { base, candidate, studyRecall, hitsRatio: { n, median },
        lostStudiesDifference: losses(b, 'studies').lost - losses(a, 'studies').lost };
    };
    const pairwise = versions.flatMap((v) => {
      const a = v.slice(0, -1) + 'A';
      return v.endsWith('-B') && data.has(a) ? [compare(a, v), compare('rule', v)] : [compare('rule', v)];
    });
    return { versions: summaries, pairwise };
  };
  return { reviews: rows.length, primary: treatment(false), secondary: treatment(true) };
}

export function main(args: string[], runtime: Runtime = defaultRuntime()) {
  const opts = options('report', args);
  const { rows, day } = collect(opts, runtime);
  const report = { day, ...aggregate(rows, opts.versions, readSelectLedger(opts.root)) };
  const path = opts.output ?? join(runtime.reportsDir ?? resolve(__dirname, '../reports'), 'narrowing-pilot-development.json');
  mkdirSync(dirname(path), { recursive: true });
  writeJson(path, JSON.parse(JSON.stringify(report, (_key, value: unknown) => value === Infinity ? 'Infinity' : value)));
  const fmt = (value: number | null) => value === Infinity ? '∞' : value?.toFixed(4) ?? '-';
  const lines = ['|版|費用 USD|失敗|件数比の対象数|件数比の中央値|NNR 中央値|失った研究|研究の再現率差|95% 信頼区間|',
    '|---|---:|---:|---:|---:|---:|---:|---:|---|'];
  for (const row of report.primary.versions) {
    lines.push('|' + [row.version, fmt(row.cost?.total ?? null), row.failures.total, row.hitsRatio.n, fmt(row.hitsRatio.median),
      fmt(row.nnr.median), row.studies.lost, fmt(row.studyRecall.difference),
      row.studyRecall.confidenceInterval?.map(fmt).join(' 〜 ') ?? '-'].join('|') + '|');
  }
  runtime.stdout(lines.join('\n') + '\n');
  return 0;
}

if (require.main === module) {
  config();
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (error) { process.stderr.write(safeText(defaultRuntime(), String(error)) + '\n'); process.exitCode = 1; }
}
