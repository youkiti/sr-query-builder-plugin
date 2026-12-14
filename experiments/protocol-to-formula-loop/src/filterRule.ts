import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { config } from 'dotenv';
import { evaluateSearch, redact } from '../../query-optimization-bench/ncbiEval';
import { requiredUnits, splitTopLevel, type RequiredUnit } from './formulaUnits';
import { scoreSubmission, type SubmissionOutcome } from './metrics';
import { createDeps } from './ncbi';
import { readRun, runPath, writeJson } from './runDir';
import { readSubmissionState, scoreMatchesSubmission, type StoredScore } from './scoreRuns';
import { parseRunOptions, targetReviews, type RunRuntime } from './startRuns';
import { validateFormulaMd } from './submission';
import { defaultRuntime } from './tool';

export const FILTER_RULE_MAX_HITS = 5000;

type Plan = { status: 'no_filter' } | { status: 'undetermined'; reason: string }
  | { status: 'ready'; filterIds: string[]; rebuiltQuery: string; unfilteredQuery: string };

const marker = 'randomized controlled trial[pt]';
const vocabulary = new Set([marker, 'controlled clinical trial[pt]', 'randomized[tiab]', 'placebo[tiab]',
  'drug therapy[sh]', 'randomly[tiab]', 'trial[tiab]', 'groups[tiab]']);

function normalize(expression: string): string {
  return expression.toLowerCase().replace(/"/g, '').trim().replace(/\s+/g, ' ')
    .replace(/ *\[[^\]]+\]/g, (tag) => tag.replace(/ /g, ''))
    .replace(/\[publicationtype\]/g, '[pt]').replace(/\[title\/abstract\]/g, '[tiab]')
    .replace(/\[subheading\]/g, '[sh]').replace(/\[mesh(?:terms)?\]/g, '[mh]');
}

function unwrap(expression: string): string {
  while (splitTopLevel(expression)?.wrapped) expression = expression.slice(1, -1).trim();
  return expression;
}

// 概念の行の OR の候補（語の組）の奥に RCT の語が入ることがあるので、最上位の OR に直接並ぶときだけフィルタを疑う。
function classifyUnit(expression: string): 'filter' | 'concept' | 'unclear' {
  if (!normalize(expression).includes(marker)) return 'concept';
  const parsed = splitTopLevel(unwrap(expression));
  if (!parsed) return 'unclear';
  let terms = parsed;
  if (parsed.operators.includes('NOT')) {
    if (parsed.operators.length !== 1 || normalize(unwrap(parsed.parts[1]!)).replace(/ /g, '')
      !== 'animals[mh]not(humans[mh]andanimals[mh])') return 'unclear';
    const left = splitTopLevel(unwrap(parsed.parts[0]!));
    if (!left) return 'unclear';
    terms = left;
  }
  const words = terms.parts.map((part) => normalize(unwrap(part)));
  if (terms.operators.some((op) => op !== 'OR')) return 'unclear';
  if (!words.includes(marker)) return terms === parsed ? 'concept' : 'unclear';
  // 語彙の一部だけの行は概念の行かもしれないので、手順書の 8 語がそろうときだけ外す。
  return words.every((word) => vocabulary.has(word)) && new Set(words).size === vocabulary.size ? 'filter' : 'unclear';
}

function rebuild(units: RequiredUnit[]): string {
  let query = units.filter((unit) => !unit.negative).map((unit) => `(${unit.expression})`).join(' AND ');
  for (const unit of units) if (unit.negative) query = `(${query}) NOT (${unit.expression})`;
  return query;
}

export function planFilterRemoval(formulaMd: string, submittedQuery: string): Plan {
  const validated = validateFormulaMd(formulaMd);
  if (!validated.ok) return { status: 'undetermined', reason: '式が無効です' };
  if (validated.query !== submittedQuery) return { status: 'undetermined', reason: '展開した式が提出と一致しません' };
  const { units, undetermined } = requiredUnits(validated.formula);
  if (undetermined) return { status: 'undetermined', reason: '式を必須の単位に分けられません' };
  const filterIds: string[] = [];
  const kept: RequiredUnit[] = [];
  for (const unit of units) {
    const kind = unit.negative ? 'concept' : classifyUnit(unit.expression);
    if (kind === 'concept') kept.push(unit);
    else if (kind === 'filter') filterIds.push(unit.id);
    else return { status: 'undetermined', reason: 'RCT フィルタと断定できない単位があります' };
  }
  if (!filterIds.length) return { status: 'no_filter' };
  if (!kept.some((unit) => !unit.negative)) return { status: 'undetermined', reason: '肯定の単位が残りません' };
  return { status: 'ready', filterIds, rebuiltQuery: rebuild(units), unfilteredQuery: rebuild(kept) };
}

interface RuleRecord {
  submission: StoredScore['submission'];
  scoreMeasuredAt: string;
  measuredAt: string;
  status: Plan['status'] | 'no_submission';
  reason: string | null;
  filterIds: string[];
  rebuilt: { hits: number } | null;
  matchesScore: boolean | null;
  unfilteredHits: number | null;
  applied: boolean;
  score: ReturnType<typeof scoreSubmission> & { outcome: SubmissionOutcome };
}

export async function main(args: string[], runtime: RunRuntime = defaultRuntime()): Promise<number> {
  const index = args.indexOf('--out');
  const out = args[index + 1];
  if (index < 0 || !out || out.startsWith('--')) throw new Error('--out に出力先を指定してください');
  const options = parseRunOptions([...args.slice(0, index), ...args.slice(index + 2)], '--runs');
  const pathFromRuns = relative(options.root, join(out, options.version));
  if (!isAbsolute(pathFromRuns) && pathFromRuns !== '..' && !pathFromRuns.startsWith(`..${sep}`)) {
    throw new Error('出力先は実行フォルダの外に指定してください');
  }
  const { env, fetchImpl, sleep, now, stdout } = runtime;
  const base = createDeps({ env, fetchImpl, sleep });
  const counts = { runs: 0, withFilter: 0, applied: 0, undetermined: 0, mismatches: 0, measurementFailures: 0 };
  const countPlan = (status: RuleRecord['status']) => {
    if (status === 'ready') counts.withFilter++;
    if (status === 'undetermined') counts.undetermined++;
  };
  for (const review of targetReviews(options, runtime)) for (let i = 1; i <= options.runsPerReview; i++) {
    const dir = runPath(options.root, options.version, review.pmcid, i);
    const info = readRun(dir);
    if (info.version !== options.version || info.pmcid !== review.pmcid || info.runIndex !== i
      || info.cutoffDate !== review.cutoffDate) throw new Error('実行条件が採点対象と一致しません');
    const state = readSubmissionState(dir);
    const scorePath = join(dir, 'score.json');
    if (!existsSync(scorePath)) throw new Error('先に採点してください');
    const score = JSON.parse(readFileSync(scorePath, 'utf8')) as StoredScore & { outcome: SubmissionOutcome };
    if (!scoreMatchesSubmission(score, state) || score.status !== 'scored') throw new Error('採点記録が現在の提出と一致しません');
    const path = runPath(out, options.version, review.pmcid, i) + '.json';
    const saved = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as RuleRecord : null;
    counts.runs++;
    if (saved && saved.scoreMeasuredAt === score.measuredAt && isDeepStrictEqual(saved.submission, state.fingerprint)) {
      countPlan(saved.status);
      if (saved.matchesScore === false) counts.mismatches++;
      if (saved.applied) counts.applied++;
      continue;
    }
    const { submission, fingerprint } = state;
    const plan = submission && !score.failed
      ? planFilterRemoval(readFileSync(join(dir, 'submissions', `${submission.number}.md`), 'utf8'), submission.query)
      : { status: 'no_submission' } as const;
    countPlan(plan.status);
    const row: RuleRecord = { submission: fingerprint, scoreMeasuredAt: score.measuredAt, measuredAt: '', status: plan.status,
      reason: plan.status === 'undetermined' ? plan.reason : null, filterIds: [], rebuilt: null,
      matchesScore: null, unfilteredHits: null, applied: false, score };
    if (plan.status === 'ready') {
      if (score.outcome?.status !== 'measured') throw new Error('採点記録に測定結果がありません');
      row.filterIds = plan.filterIds;
      const deps = { ...createDeps({ env, fetchImpl, sleep, cutoffDate: info.cutoffDate }), rateLimiter: base.rateLimiter };
      const rebuilt = await evaluateSearch(plan.rebuiltQuery, review.evaluablePmids, deps);
      if (rebuilt.status === 'failure') { counts.measurementFailures++; continue; }
      row.rebuilt = { hits: rebuilt.hits };
      row.matchesScore = rebuilt.hits === score.hits && isDeepStrictEqual(new Set(rebuilt.capturedPmids), new Set(score.outcome.capturedPmids));
      if (!row.matchesScore) counts.mismatches++;
      const result = await evaluateSearch(plan.unfilteredQuery, review.evaluablePmids, deps);
      // 条件を 1 つ外した集合は元の集合を必ず含む。捕捉が減っていたら測定の食い違いとして測り直す。
      const lost = result.status === 'success' && row.matchesScore
        && score.outcome.capturedPmids.some((pmid) => !result.capturedPmids.includes(pmid));
      if (result.status === 'failure' || lost) { counts.measurementFailures++; continue; }
      row.unfilteredHits = result.hits;
      row.applied = row.matchesScore && result.hits > 0 && result.hits <= FILTER_RULE_MAX_HITS;
      if (row.applied) {
        counts.applied++;
        const outcome: SubmissionOutcome = { ...result, status: 'measured' };
        row.score = { ...scoreSubmission(review.studies, review.evaluablePmids, outcome), outcome };
      }
    }
    row.measuredAt = now().toISOString();
    mkdirSync(dirname(path), { recursive: true });
    writeJson(path, row);
  }
  stdout(JSON.stringify(counts) + '\n');
  return counts.measurementFailures ? 1 : 0;
}
if (require.main === module) {
  config();
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write(redact(String(error), [process.env.NCBI_API_KEY ?? '']) + '\n'); process.exitCode = 1;
  });
}
