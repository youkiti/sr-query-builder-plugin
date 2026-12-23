import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { config } from 'dotenv';
import { resolveEffectiveModel } from '../../../src/lib/llm/modelRegistry';
import { redact } from '../../query-optimization-bench/ncbiEval';
import { main as appRun } from './appRun';
import { bootstrap, comparePaired, mulberry32 } from './compare';
import { loadConditions, type Conditions } from './conditions';
import type { EvaluableReview } from './evaluable';
import { aggregateVersion, scoreSubmission, type ReviewRuns, type SubmissionOutcome } from './metrics';
import { ncbiRate } from './ncbi';
import { readRun, runPath } from './runDir';
import { main as scoreRuns, readSubmissionState, scoreMatchesSubmission, type StoredScore } from './scoreRuns';
import { targetReviews, type RunRuntime } from './startRuns';
import { defaultRuntime } from './tool';

const experiment = resolve(__dirname, '..');
const triggers = { scheduled: '定時', release: 'リリース前', initial: '初回' };
const rules = {
  paired_difference: '平均再現率の差（今回 − 基準）の 95% 信頼区間の上限が 0 未満なら「下がった」',
  baseline_interval: '今回の平均再現率が基準の 95% 信頼区間の下限未満なら「下がった」',
};
type Rule = keyof typeof rules;
type Decision = 'below' | 'within';
const decisions: Record<Decision, string> = { below: '下がった', within: '下がっていない' };
type Interval = [number, number];
interface Target {
  version: string; label: string; defaultFor: 'anthropic' | 'gemini';
  baseline: { version?: string; measuredOn: string; studyRecall: number; allCapturedRate: number; missedStudies: number };
}
export interface Settings {
  subset: 'validation'; reviews: number; runsPerReview: number; baselineRunsPerReview: number; maxAttemptsPerTarget: number;
  bootstrap: { resamples: number; seed: number }; caseSetSha256: string; rule: Rule; ruleConfirmedOn: string | null; targets: Target[];
}
interface Revision { commit: string | null; dirty: boolean | null }
export interface Runtime extends RunRuntime {
  settings?: Settings; experimentDir?: string; revision?: Revision;
  generate?: typeof appRun; score?: typeof scoreRuns;
}
const read = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;
const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
const keys = ['ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'NCBI_API_KEY'];
const safe = (runtime: Runtime, value: unknown) => redact(String(value), keys.map((key) => runtime.env[key] ?? ''));

function atomic(path: string, text: string, exclusive = false): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temp, text, { flag: 'wx' });
    if (exclusive) linkSync(temp, path);
    else renameSync(temp, path);
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
}

function validDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !value.startsWith('0000') && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString().slice(0, 10) === value;
}

export function parseOptions(args: string[]) {
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!;
    if (values.has(key)) throw new Error('引数が重複しています');
    if (key === '--check-only') { values.set(key, '1'); continue; }
    if (!['--data', '--out', '--id', '--trigger', '--concurrency', '--allow-extra-attempts'].includes(key)
      || !args[i + 1]?.trim() || args[i + 1]!.startsWith('--')) throw new Error('未知の引数または値のない引数です');
    values.set(key, args[++i]!);
  }
  const data = values.get('--data'), out = values.get('--out'), id = values.get('--id');
  const trigger = values.get('--trigger');
  const concurrency = values.get('--concurrency') ?? '4', extra = values.get('--allow-extra-attempts');
  if (!data || !out || !id || !validDate(id) || !trigger || !Object.keys(triggers).includes(trigger)
    || !/^[1-8]$/.test(concurrency) || (extra !== undefined && !/^([1-9]|10)$/.test(extra))) {
    throw new Error('測定の引数が不足しているか不正です');
  }
  return { data: resolve(data), dir: resolve(out, id), id, trigger: trigger as keyof typeof triggers,
    concurrency, allowExtraAttempts: Number(extra ?? 0), checkOnly: values.has('--check-only') };
}
type Options = ReturnType<typeof parseOptions>;

function settingsFor(runtime: Runtime): Settings {
  const s = runtime.settings ?? read<Settings>(join(experiment, 'remeasure.json'));
  if (s.ruleConfirmedOn !== null && (typeof s.ruleConfirmedOn !== 'string' || !validDate(s.ruleConfirmedOn))) {
    throw new Error('判定の規則の確認日が不正です');
  }
  if (s.subset !== 'validation' || !Object.keys(rules).includes(s.rule)
    || ![s.reviews, s.runsPerReview, s.baselineRunsPerReview, s.maxAttemptsPerTarget, s.bootstrap.resamples].every((n) => Number.isSafeInteger(n) && n > 0)
    || !Number.isSafeInteger(s.bootstrap.seed) || s.reviews * s.runsPerReview > s.maxAttemptsPerTarget || s.maxAttemptsPerTarget > 84
    || (!runtime.settings && (s.reviews !== 74 || s.runsPerReview !== 1 || s.baselineRunsPerReview !== 1 || s.maxAttemptsPerTarget !== 84
      || s.bootstrap.resamples !== 10000 || s.bootstrap.seed !== 20261005))
    || !Array.isArray(s.targets) || s.targets.length !== 2 || new Set(s.targets.map((t) => t.version)).size !== 2
    || new Set(s.targets.map((t) => t.defaultFor)).size !== 2
    || s.targets.some((t) => !['anthropic', 'gemini'].includes(t.defaultFor) || !t.label.trim()
      || !validDate(t.baseline.measuredOn) || ![t.baseline.studyRecall, t.baseline.allCapturedRate, t.baseline.missedStudies].every(Number.isFinite))) {
    throw new Error('再測定の設定が不正です');
  }
  return s;
}

const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
export function caseSetSha256(reviews: EvaluableReview[], casesDir: string): string {
  const rows = [...reviews].sort((a, b) => order(a.pmcid, b.pmcid)).map(({ pmcid, tier, cutoffDate, studies }) => ({
    pmcid, tier, cutoffDate,
    studies: [...studies].sort((a, b) => order(a.id, b.id)).map(({ id, pmids }) => ({ id, pmids: [...pmids].sort() })),
    protocol: readFileSync(join(casesDir, pmcid, 'protocol.md'), 'utf8'),
  }));
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

function validationReviews(s: Settings, runtime: Runtime) {
  const reviews = targetReviews({ root: '', version: s.targets[0]!.version, subset: s.subset,
    runsPerReview: s.runsPerReview, openTestSet: false }, runtime).sort((a, b) => order(a.pmcid, b.pmcid));
  const actual = caseSetSha256(reviews, runtime.casesDir!);
  if (reviews.length !== s.reviews || new Set(reviews.map((r) => r.pmcid)).size !== s.reviews || actual !== s.caseSetSha256) {
    throw new Error(`対象集合が一致しません（${reviews.length} 件、実際の caseSetSha256: ${actual}）`);
  }
  return reviews;
}

function loadScores(root: string, version: string, reviews: EvaluableReview[], count: number, baseline?: Conditions) {
  const dates: string[] = [];
  const rows: ReviewRuns[] = reviews.map((review) => {
    const runs = Array.from({ length: count }, (_, i) => {
      const dir = runPath(root, version, review.pmcid, i + 1);
      if (baseline) {
        const error = new Error(`${version} の基準の実行記録が不正です`);
        let run: ReturnType<typeof readRun>;
        try { run = readRun(dir); } catch { throw error; }
        if (run.version !== version || run.pmcid !== review.pmcid || run.runIndex !== i + 1 || run.cutoffDate !== review.cutoffDate
          || run.conditions.model !== baseline.model || run.conditions.runner !== baseline.runner) throw error;
      }
      const saved = read<StoredScore & { outcome: SubmissionOutcome }>(join(dir, 'score.json'));
      const state = readSubmissionState(dir);
      const { outcome } = saved;
      if (!scoreMatchesSubmission(saved, state) || !Number.isFinite(Date.parse(saved.measuredAt))
        || !outcome || !['measured', 'invalid_submission', 'no_submission'].includes(outcome.status)
        || (outcome.status === 'measured' && (!state.submission || !Array.isArray(outcome.capturedPmids)))
        || (outcome.status === 'no_submission' && (state.submission || state.submitAttempts !== 0))) {
        throw new Error(`${version} の提出と採点記録が一致しません`);
      }
      const scored = scoreSubmission(review.studies, review.evaluablePmids, outcome);
      if (scored.status !== 'scored' || saved.status !== 'scored'
        || Object.entries(scored).some(([key, value]) => saved[key as keyof typeof scored] !== value)) {
        throw new Error(`${version} の採点記録が再集計と一致しません`);
      }
      dates.push(new Date(saved.measuredAt).toISOString());
      return scored;
    });
    return { pmcid: review.pmcid, tier: review.tier, runs };
  });
  dates.sort();
  return { rows, summary: aggregateVersion(rows), measuredFrom: dates[0]!, measuredTo: dates[dates.length - 1]! };
}

function preflight(options: Options, s: Settings, runtime: Runtime) {
  const reviews = validationReviews(s, runtime);
  const targets = s.targets.map((target) => {
    const { version, defaultFor, baseline } = target;
    const conditions = loadConditions(version, runtime.harnessDir);
    const { model, runner } = conditions;
    if (runner !== `app-${defaultFor}` || resolveEffectiveModel(null, { [defaultFor]: '有効' }) !== model) {
      throw new Error('既定モデルが変わっている。新しい版の harness と基準の測定が要る');
    }
    const baselineVersion = baseline.version ?? version;
    const baselineConditions = loadConditions(baselineVersion, runtime.harnessDir);
    // Opus の基準は費用に上限を設けた p2f:select（app）、定例は p2f:app（app-anthropic）で測る。
    // 生成のコードと推論の強さ（medium）は同じ。
    if (baselineConditions.model !== model || (baselineConditions.runner !== runner
      && !(defaultFor === 'anthropic' && baselineConditions.runner === 'app'))) {
      throw new Error(`${baselineVersion} の基準のモデルまたは実行役が ${version} と一致しません`);
    }
    const base = loadScores(join(options.data, 'baseline'), baselineVersion, reviews, s.baselineRunsPerReview, baselineConditions);
    for (const key of ['studyRecall', 'allCapturedRate', 'missedStudies'] as const) {
      if (Math.abs(base.summary[key]! - baseline[key]) > 1e-9) throw new Error(`${version} の基準値が一致しません（${key}）`);
    }
    const recalls = base.rows.map((row) => aggregateVersion([row]).studyRecall!);
    const baselineInterval = bootstrap(recalls, s.bootstrap.resamples, mulberry32(s.bootstrap.seed))!;
    runtime.stdout(`${version} 基準の平均再現率の 95% 信頼区間 ${baselineInterval.join('〜')}\n`);
    return { target, model, base: base.rows, baselineInterval };
  });
  if (!options.checkOnly) {
    ncbiRate(runtime.env);
    for (const key of keys) if (!runtime.env[key]?.trim()) throw new Error(`${key} が必要です`);
  }
  return targets;
}

interface Agent { status: string; promptTokens: number; outputTokens: number; respondedModels?: string[]; note?: unknown }
function inventory(root: string, version: string, reviews: EvaluableReview[], count: number, runtime: Runtime) {
  const pending = new Set(reviews.flatMap(({ pmcid }) =>
    Array.from({ length: count }, (_, i) => runPath(root, version, pmcid, i + 1))));
  const models = new Set<string>();
  let attempts = 0, started = 0, promptTokens = 0, outputTokens = 0;
  const folder = join(root, version);
  // 退避の直後に中断すると、退避先だけが残る。現行の実行とは独立に数える。
  for (const name of existsSync(folder) ? readdirSync(folder) : []) {
    if (!/^PMC\d+$/.test(name)) continue;
    const parent = join(folder, name);
    for (const file of readdirSync(parent)) {
      if (!/^run-\d+(?:\.failed-.*)?$/.test(file)) continue;
      const dir = join(parent, file);
      started++;
      let agent: Agent | null;
      try { agent = read<Agent>(join(dir, 'agent.json')); } catch { agent = null; }
      // 時間切れ・中断や理由の欠落時は、提供元で生成済みの可能性がある。
      if (agent?.status !== 'error' || agent.promptTokens !== 0 || agent.outputTokens !== 0
        || typeof agent.note !== 'string' || /timeout|abort/i.test(agent.note)) attempts++;
      if (!agent) continue;
      if (['completed', 'no_submission', 'extraction_failed'].includes(agent.status)) pending.delete(dir);
      if (Number.isSafeInteger(agent.promptTokens)) promptTokens += agent.promptTokens;
      if (Number.isSafeInteger(agent.outputTokens)) outputTokens += agent.outputTokens;
      if (Array.isArray(agent.respondedModels)) {
        for (const model of agent.respondedModels) if (typeof model === 'string') models.add(safe(runtime, model));
      }
    }
  }
  return { pending: pending.size, usage: { started, attempts, promptTokens, outputTokens, respondedModels: [...models].sort() } };
}

const delays = [60_000, 300_000];
const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
type Prepared = ReturnType<typeof preflight>[number];

export function decide(rule: Rule, current: number, paired: Interval, baseline: Interval): Decision {
  const below = rule === 'paired_difference' ? paired[1] < 0 : current < baseline[0];
  return below ? 'below' : 'within';
}

async function measure(options: Options, s: Settings, runtime: Runtime, prepared: Prepared) {
  const { target, model, base, baselineInterval } = prepared;
  const { version } = target;
  const root = join(options.dir, 'runs');
  const args = ['--runs', root, '--version', version, '--subset', s.subset, '--runs-per-review', String(s.runsPerReview)];
  const sleep = runtime.sleep ?? wait;
  const inspect = () => inventory(root, version, validationReviews(s, runtime), s.runsPerReview, runtime);
  const limit = s.maxAttemptsPerTarget + options.allowExtraAttempts;
  const withinBudget = ({ usage, pending }: ReturnType<typeof inspect>) => {
    const shortage = usage.attempts + pending - limit;
    if (shortage <= 0) return true;
    runtime.stderr(safe(runtime, `${version} は生成の上限に達しました。あと ${shortage} 本の枠が必要です\n`));
    return false;
  };
  for (let retry = 0; ; retry++) {
    // 待機後にも読み直し、未着手と作り直しの全件を一度に開始できる場合だけ呼ぶ。
    const before = inspect();
    if (!before.pending) break;
    if (!withinBudget(before)) return 4;
    const code = await (runtime.generate ?? appRun)([...args, '--concurrency', options.concurrency], runtime);
    if (code === 0) break;
    if (code !== 1) return 1;
    if (!withinBudget(inspect())) return 4;
    if (retry >= delays.length) return 1;
    await sleep(delays[retry]!);
  }
  const { pending, usage } = inspect();
  if (pending) throw new Error(`${version} の生成が未完です`);
  for (let retry = 0; ; retry++) {
    const code = await (runtime.score ?? scoreRuns)(args, runtime);
    if (code === 0) break;
    if (code !== 1 || retry >= delays.length) return 1;
    await sleep(delays[retry]!);
  }
  const { rows, summary, measuredFrom, measuredTo } = loadScores(root, version, validationReviews(s, runtime), s.runsPerReview);
  const { studyRecall, allCapturedRate, missedStudies, medianHits, failureRate, failures } = summary;
  const { difference, confidenceInterval } = comparePaired(base, rows, { ...s.bootstrap, allowUnequalRuns: true }).studyRecall;
  return { version, label: target.label, model, ...usage, measuredFrom, measuredTo, baseline: target.baseline,
    summary: { studyRecall: studyRecall!, allCapturedRate: allCapturedRate!, missedStudies, medianHits, failureRate: failureRate!, failures },
    difference: difference!, confidenceInterval: confidenceInterval!, baselineInterval,
    decision: decide(s.rule, studyRecall!, confidenceInterval!, baselineInterval) };
}
type Measurement = Exclude<Awaited<ReturnType<typeof measure>>, number>;
interface Manifest extends Revision {
  id: string; trigger: Options['trigger']; appVersion: string; settings: Settings; allowExtraAttempts: number;
}
interface Result extends Revision {
  id: string; trigger: Options['trigger']; appVersion: string; rule: Rule; allowExtraAttempts: number;
  reviews: number; runsPerReview: number; targets: Measurement[]; overall: Decision;
}

function revision(): Revision {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: experiment, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  try { return { commit: git('rev-parse', 'HEAD'), dirty: Boolean(git('status', '--porcelain')) }; }
  catch { return { commit: null, dirty: null }; }
}

const decimal = (n: number) => n.toFixed(3).replace('-', '−');
const percent = (n: number) => (100 * n).toFixed(1) + '%';
const amount = (n: number | null) => n === null ? '—' : n.toLocaleString('ja-JP', { maximumFractionDigits: 1 });
const interval = (ci: Interval) => ci.map(decimal).join('〜');
const delta = (t: Measurement) => `${t.difference >= 0 ? '+' : ''}${decimal(t.difference)}（${interval(t.confidenceInterval)}）`;

function recordTable(path: string, result: Result): void {
  const { id, trigger, rule, appVersion, commit } = result;
  const previous = existsSync(path) ? readFileSync(path, 'utf8') : '';
  let table = previous || `# 既定モデルの再測定

検証群の各レビューを ${result.runsPerReview} 本ずつ生成し、研究単位の平均再現率を初回、3 か月ごと、既定モデルや手順書を変えるリリース前に測る。
判定の規則: ${rules[rule]}。基準との差は今回から基準を引いた値。
検証群は、手順書の採否の判定・モデルの比較・既定モデルの確認に使ってきた集合で、未使用の集合ではない。変化の検知に限って使う。

| 測定日 | きっかけ | アプリの版とコミット | モデル | 平均再現率 | 基準との差（95% 信頼区間） | 全捕捉の割合 | 取りこぼし研究数 | ヒット件数の中央値 | 失敗率 | 判定 |
|---|---|---|---|---:|---:|---:|---:|---:|---:|---|
`;
  for (const t of result.targets) {
    const marker = `（${t.version}）`;
    if (table.split('\n').some((line) => line.startsWith(`| ${id} |`) && line.includes(marker))) continue;
    const m = t.summary;
    if (!table.endsWith('\n')) table += '\n';
    table += '| ' + [id, triggers[trigger], `${appVersion}（${commit?.slice(0, 7) ?? '不明'}）`, t.label + marker,
      decimal(m.studyRecall), delta(t), percent(m.allCapturedRate), amount(m.missedStudies), amount(m.medianHits),
      percent(m.failureRate), decisions[t.decision]].join(' | ') + ' |\n';
  }
  if (table !== previous) atomic(path, table);
}

function publish(repo: string, dir: string, result: Result): number {
  const { id, rule, overall } = result;
  const report = join(repo, 'reports', `remeasure-${id}.json`);
  if (!existsSync(report)) atomic(report, json(result), true);
  else if (!isDeepStrictEqual(read(report), result)) throw new Error('同じ測定日の異なるレポートが既にあります');
  recordTable(join(repo, 'remeasurements.md'), result);
  if (overall === 'within') return 0;
  const body = [
    `${id}（${triggers[result.trigger]}）にアプリ ${result.appVersion} で検証群 ${result.reviews} 件を各 ${result.runsPerReview} 本測定しました。`,
    `判定の規則は「${rules[rule]}」です。差は今回 − 基準で、括弧内は 95% 信頼区間です。`,
    ...result.targets.map((t) => `- ${t.label}（${t.model}）の平均再現率は今回 ${decimal(t.summary.studyRecall)}、`
      + `基準（${t.baseline.measuredOn}）${decimal(t.baseline.studyRecall)}（${interval(t.baselineInterval)}）、`
      + `差 ${delta(t)}、判定は「${decisions[t.decision]}」。応答モデルは ${t.respondedModels.join('、') || '不明'}。`),
    '記録は experiments/protocol-to-formula-loop/remeasurements.md にあります。',
    '提供元のモデル更新、アプリの変更、PubMed 側の変化、偶然の揺れを切り分けてください。',
  ].join('\n\n').replace(/@/g, '＠');
  atomic(join(dir, 'issue-title.txt'), `既定モデルの平均再現率の低下を確認する（${id}）\n`);
  atomic(join(dir, 'issue-body.md'), body + '\n');
  return 3;
}

// 同じ出力先で並行して残り枠を使わない。中断で残った印はプロセスの終了を確かめて無視する。
async function withMeasurementLock(dir: string, action: () => Promise<number>): Promise<number> {
  mkdirSync(dir, { recursive: true });
  const marker = `.remeasure-${process.pid}-${randomUUID()}`;
  const path = join(dir, marker);
  writeFileSync(path, '', { flag: 'wx' });
  try {
    for (const name of readdirSync(dir)) {
      const match = /^\.remeasure-(\d+)-/.exec(name);
      if (!match || name === marker) continue;
      try { process.kill(Number(match[1]), 0); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') continue;
        throw error;
      }
      throw new Error('同じ測定が実行中です');
    }
    return await action();
  } finally { unlinkSync(path); }
}

async function execute(options: Options, runtime: Runtime, s: Settings, current: Revision | null): Promise<number> {
  const { dir, id, trigger } = options;
  const repo = runtime.experimentDir ?? experiment;
  const manifestPath = join(dir, 'manifest.json'), resultPath = join(dir, 'result.json');
  const appVersion = read<{ version: string }>(resolve(experiment, '../../package.json')).version;
  const previous = existsSync(manifestPath) ? read<Manifest>(manifestPath) : null;
  if (previous && (previous.id !== id || previous.trigger !== trigger)) throw new Error('前回の測定条件と一致しません');
  if (existsSync(resultPath)) {
    // 測り終えた後にアプリの版や設定が進んでいても、測定時の条件のまま記録だけを足せるようにする。
    const result = read<Result>(resultPath);
    if (!previous || result.id !== id || result.trigger !== trigger || result.rule !== previous.settings.rule
      || result.appVersion !== previous.appVersion || result.commit !== previous.commit
      || !['within', 'below'].includes(result.overall)
      || !isDeepStrictEqual(result.targets.map((t) => t.version), previous.settings.targets.map((t) => t.version))) {
      throw new Error('測定結果が不正です');
    }
    runtime.stdout(`全体の判定 ${decisions[result.overall]}\n`);
    return publish(repo, dir, result);
  }
  if (!current) throw new Error('復元する測定結果がありません');
  if (previous && (previous.appVersion !== appVersion || !isDeepStrictEqual(previous.settings, s))) {
    throw new Error('前回の測定条件と一致しません');
  }
  if (existsSync(join(repo, 'reports', `remeasure-${id}.json`))) throw new Error('同じ測定日のレポートが既にあります');
  if (!previous && existsSync(join(dir, 'runs'))) throw new Error('実行記録に対応する manifest.json がありません');
  if (previous && previous.commit !== current.commit) throw new Error('前回のコミットと一致しません');
  const targets = preflight(options, s, runtime);
  // 追加枠は今回指定された分だけ許可し、記録には再開を通じた最大の指定値を残す。
  const allowExtraAttempts = Math.max(previous?.allowExtraAttempts ?? 0, options.allowExtraAttempts);
  const manifest: Manifest = { id, trigger, settings: s, appVersion, ...current, allowExtraAttempts };
  atomic(manifestPath, json(manifest));
  const completed: Measurement[] = [];
  let failure = 0;
  for (const target of targets) {
    try {
      const result = await measure(options, s, runtime, target);
      if (typeof result === 'number') failure = Math.max(failure, result);
      else completed.push(result);
    } catch (error) {
      runtime.stderr(safe(runtime, `${target.target.version} の測定が未完です。\n${String(error)}\n`));
      failure = Math.max(failure, 1);
    }
  }
  if (failure) return failure;
  const overall = completed.some((t) => t.decision === 'below') ? 'below' : 'within';
  const result: Result = { id, trigger, appVersion, commit: manifest.commit, dirty: manifest.dirty,
    rule: s.rule, reviews: s.reviews, runsPerReview: s.runsPerReview, allowExtraAttempts, targets: completed, overall };
  atomic(resultPath, json(result));
  runtime.stdout(`全体の判定 ${decisions[overall]}\n`);
  return publish(repo, dir, result);
}

export async function main(args: string[], runtime: Runtime = defaultRuntime()): Promise<number> {
  try {
    const options = parseOptions(args);
    const settings = settingsFor(runtime);
    const run = { ...runtime, casesDir: join(options.data, 'cases'), reportsDir: join(options.dir, 'reports') };
    if (options.checkOnly) { preflight(options, settings, run); return 0; }
    if (existsSync(join(options.dir, 'result.json'))) {
      return await withMeasurementLock(options.dir, () => execute(options, run, settings, null));
    }
    if (settings.ruleConfirmedOn === null) throw new Error('判定の規則が確認待ちです');
    const revisionInfo = runtime.revision ?? revision();
    if (revisionInfo.commit === null || revisionInfo.dirty !== false) {
      throw new Error('生成にはコミットが特定でき、未コミットの変更がない作業ツリーが必要です');
    }
    return await withMeasurementLock(options.dir, () => execute(options, run, settings, revisionInfo));
  } catch (error) {
    runtime.stderr(safe(runtime, error) + '\n');
    return 2;
  }
}

if (require.main === module) {
  config();
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
