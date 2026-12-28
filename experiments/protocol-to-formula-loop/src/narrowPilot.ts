import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { config } from 'dotenv';
import { expandFormula } from '../../../src/features/validation/expandFormula';
import { asLlmResponseError, createProvider, resolveProviderId, withRetry, type ChatResponse, type LlmResponseFailureKind } from '../../../src/lib/llm';
import { esearch } from '../../../src/lib/ncbi/eutils';
import { TokenBucket } from '../../../src/lib/ncbi/rateLimit';
import { parsePubmedFormulaMd } from '../../../src/lib/search-formula-md';
import { capturedGold, redact } from '../../query-optimization-bench/ncbiEval';
import { safeText } from './appRun';
import { meteredFetch } from './meteredFetch';
import type { SubmissionOutcome } from './metrics';
import { applyRemoval, buildMessages, extractCandidates, parseSelection, quantile, RemovalError, RESPONSE_SCHEMA, ruleSelection, type Removal } from './narrowing';
import { createDeps, isQueryRejection, isWildcardLimitRejection, ncbiRate } from './ncbi';
import { FatalRunError } from './openrouterAppProvider';
import { runPath, writeJson } from './runDir';
import { createSelectLedger, readSelectLedger, type Charge } from './selectLedger';
import { targetReviews, type RunRuntime } from './startRuns';
import { defaultRuntime } from './tool';

export interface Runtime extends RunRuntime { git?: (...args: string[]) => string; reviewCount?: number }
const models: Record<string, string> = {
  opus56: 'claude-opus-5-6', sonnet56: 'claude-sonnet-5-6', sonnet55: 'claude-sonnet-5-5',
  haiku55: 'claude-haiku-5-5', sol62: 'gpt-6.2-sol', qwen4: 'qwen/qwen4-35b-a3b',
};
const allVersions = Object.keys(models).flatMap((key) => [key + '-A', key + '-B']);
const modelFor = (version: string) => models[version.slice(0, -2)]!;
export const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const read = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8'));
const measurePath = (root: string, id: string) => join(root, 'measure', id + '.json');
const resultPath = (root: string, version: string, id: string) => join(root, 'runs', version, id, 'result.json');
const scorePath = (root: string, id: string) => join(root, 'scores', id + '.json');

function save(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  writeJson(path + '.tmp', value);
  renameSync(path + '.tmp', path);
}

export function options(command: string, args: string[]) {
  const flags = new Map<string, string>();
  const allowed = ['--root', '--source'];
  if (['run', 'score', 'report'].includes(command)) allowed.push('--versions');
  if (['run', 'score', 'measure'].includes(command)) allowed.push('--concurrency');
  if (command === 'run') allowed.push('--reviews');
  if (command === 'report') allowed.push('--output');
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]!, value = args[i + 1];
    if (!allowed.includes(key) || flags.has(key) || !value || value.startsWith('--')) throw new Error('実行引数が不正です');
    flags.set(key, value);
  }
  const root = flags.get('--root'), sources = flags.get('--source')?.split(',');
  const versions = flags.get('--versions')?.split(',') ?? [];
  const concurrency = Number(flags.get('--concurrency') ?? 1);
  const reviews = flags.has('--reviews') ? Number(flags.get('--reviews')) : undefined;
  if (!root || !sources || sources.includes('') || (allowed.includes('--versions') && !versions.length)
    || versions.some((v) => !allVersions.includes(v)) || new Set(versions).size !== versions.length
    || !Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 16
    || (reviews !== undefined && (!Number.isSafeInteger(reviews) || reviews < 1))) throw new Error('実行引数が不足しているか不正です');
  return { root, sources, versions, concurrency, reviews, output: flags.get('--output') };
}
type Options = ReturnType<typeof options>;

function loadInputs({ sources }: Options, runtime: Runtime) {
  const dirs = new Map<string, string>();
  for (const source of sources) {
    for (const pmcid of readdirSync(join(source, 'v15o'))) {
      if (!pmcid.startsWith('PMC')) continue;
      if (dirs.has(pmcid)) throw new Error('レビューが重複しています');
      dirs.set(pmcid, runPath(source, 'v15o', pmcid, 1));
    }
  }
  if (dirs.size !== (runtime.reviewCount ?? 53)) throw new Error('レビュー数が一致しません');
  return [...dirs.keys()].sort().map((pmcid) => {
    const dir = dirs.get(pmcid)!;
    const run = read<{ version: string; pmcid: string; cutoffDate: string }>(join(dir, 'run.json'));
    const { cutoffDate } = run;
    if (run.version !== 'v15o' || run.pmcid !== pmcid || !/^\d{4}-\d{2}-\d{2}$/.test(cutoffDate)
      || new Date(cutoffDate).toISOString().slice(0, 10) !== cutoffDate) throw new Error('実行条件が不正です');
    const protocol = readFileSync(join(dir, 'protocol.md'), 'utf8');
    const formula = parsePubmedFormulaMd(readFileSync(join(dir, 'formula.md'), 'utf8'));
    const { query } = read<{ query: string }>(join(dir, 'submission.json'));
    const fingerprint = read<{ submission: { querySha256: string } | null }>(join(dir, 'score.json')).submission;
    if (sha(query) !== fingerprint?.querySha256 || expandFormula(formula) !== query) throw new Error('保存済みの式が一致しません');
    const pieces = extractCandidates(formula);
    return { pmcid, cutoffDate, protocol, formula, query, pieces, candidatesSha256: sha(JSON.stringify(pieces.candidates)) };
  });
}
type Input = ReturnType<typeof loadInputs>[number];
interface Measurement { hits: number; losses: number[]; candidatesSha256: string; measuredAt: string }
function measurement(root: string, input: Input) {
  const raw = readFileSync(measurePath(root, input.pmcid), 'utf8');
  const data = JSON.parse(raw) as Measurement;
  if (data.candidatesSha256 !== input.candidatesSha256 || data.losses.length !== input.pieces.candidates.length
    || !data.losses.every(Number.isSafeInteger) || !Number.isSafeInteger(data.hits) || data.hits < 0) throw new Error('候補の測定記録が不正です');
  return { ...data, hash: sha(raw) };
}

function logError(root: string, runtime: Runtime, error: unknown, job: { version: string; pmcid: string }) {
  mkdirSync(root, { recursive: true });
  appendFileSync(join(root, 'errors.jsonl'), JSON.stringify({ ...job, at: runtime.now().toISOString(),
    error: safeText(runtime, String(error)) }) + '\n');
}

function manifest(root: string, args: string[], runtime: Runtime, inputs: Input[], used: Map<string, ReturnType<typeof measurement>>) {
  const git = runtime.git ?? ((...params: string[]) => execFileSync('git', params, {
    cwd: resolve(__dirname, '..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }).trim());
  if (git('status', '--porcelain')) throw new Error('作業ツリーに変更があります');
  const blob = (name: string) => git('rev-parse', `HEAD:experiments/protocol-to-formula-loop/src/${name}.ts`);
  const hashes = { src: git('rev-parse', 'HEAD:src'), narrowing: blob('narrowing'), meteredFetch: blob('meteredFetch'),
    inputs: sha(JSON.stringify(inputs.map(({ pmcid, cutoffDate, query, protocol, candidatesSha256 }) =>
      [pmcid, cutoffDate, query, protocol, candidatesSha256]))) };
  const start = { at: runtime.now().toISOString(), commit: git('rev-parse', 'HEAD'), args };
  const measurements: Record<string, string> = {};
  for (const [id, data] of used) measurements[id] = data.hash;
  const path = join(root, 'narrow-manifest.json');
  const initial = { ...hashes, measurements, starts: [start] };
  if (!existsSync(path)) {
    writeFileSync(path, JSON.stringify(initial, null, 2) + '\n', { flag: 'wx' });
    return;
  }
  const saved = read<typeof initial>(path);
  for (const key of Object.keys(hashes) as (keyof typeof hashes)[]) {
    if (saved[key] !== hashes[key]) throw new Error('初回と入力かコードが異なります');
  }
  for (const [id, hash] of Object.entries(saved.measurements)) {
    if ((measurements[id] ?? sha(readFileSync(measurePath(root, id), 'utf8'))) !== hash) throw new Error('初回と測定記録が異なります');
  }
  Object.assign(saved.measurements, measurements);
  saved.starts.push(start);
  save(path, saved);
}

async function workers<T>(jobs: T[], concurrency: number, work: (job: T, stopped: () => boolean) => Promise<void>) {
  let next = 0;
  // 巻き添えで止まったほかの担当の理由ではなく、最初に止まった理由を返す。
  const errors: unknown[] = [];
  const stopped = () => errors.length > 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (!stopped() && next < jobs.length) {
      try { await work(jobs[next++]!, stopped); }
      catch (error) { errors.push(error); }
    }
  }));
  if (stopped()) throw errors[0];
}

function depsFor(runtime: Runtime) {
  const { env, fetchImpl, sleep, timeoutMs } = runtime;
  const rateLimiter = new TokenBucket({ ratePerSecond: ncbiRate(env), capacity: 1, now: () => runtime.now().getTime(), sleep });
  return (cutoffDate: string) => createDeps({ env, fetchImpl, sleep, timeoutMs, cutoffDate, rateLimiter });
}

const rejected = (error: unknown) => isQueryRejection(error) || isWildcardLimitRejection(error);
const narrow = (input: Input, numbers: number[]) => expandFormula(applyRemoval(input.formula, input.pieces.candidates, numbers));

async function measure({ root, concurrency }: Options, inputs: Input[], runtime: Runtime) {
  const deps = depsFor(runtime);
  let failed = 0, refusals = 0, negative = 0, skipped = 0;
  await workers(inputs, concurrency, async (input) => {
    const { pmcid, query, candidatesSha256 } = input;
    const path = measurePath(root, pmcid);
    if (existsSync(path) && read<Measurement>(path).candidatesSha256 === candidatesSha256) {
      negative += measurement(root, input).losses.filter((v) => v < 0).length;
      skipped++;
      return;
    }
    const client = deps(input.cutoffDate);
    const count = async (q: string) => (await esearch(q, client, { retmax: 0 })).count;
    try {
      for (let round = 0; round < 3; round++) {
        const hits = await count(query), losses: number[] = [];
        for (const c of input.pieces.candidates) losses.push(hits - await count(narrow(input, [c.number])));
        if (hits !== await count(query)) continue;
        save(path, { hits, losses, candidatesSha256, measuredAt: runtime.now().toISOString() });
        negative += losses.filter((v) => v < 0).length;
        return;
      }
    } catch (error) {
      if (rejected(error)) refusals++;
      logError(root, runtime, error, { version: 'measure', pmcid });
    }
    failed++;
  });
  runtime.stdout(`対象 ${inputs.length} 件、省略 ${skipped} 件、負の差 ${negative} 件、失敗 ${failed} 件（拒否 ${refusals} 件）\n`);
  return failed ? 1 : 0;
}

function developmentReviews(root: string, inputs: Input[], runtime: Runtime) {
  const gold = targetReviews({ root, version: 'v15o', subset: 'development', runsPerReview: 1, openTestSet: false }, runtime);
  const byId = new Map(gold.map((review) => [review.pmcid, review]));
  if (gold.length !== inputs.length) throw new Error('開発群の件数が一致しません');
  if (inputs.some(({ pmcid, cutoffDate }) => byId.get(pmcid)?.cutoffDate !== cutoffDate)) throw new Error('開発群か検索日が一致しません');
  return byId;
}

type Failure = 'format' | 'range' | 'duplicate' | 'too_many' | 'empty_block' | LlmResponseFailureKind;
export interface Result {
  version: string; pmcid: string; status: 'selected' | 'failed'; failure?: Failure; remove: Removal[];
  query: string | null; querySha256: string | null; promptTokens: number; completionTokens: number; reasoningTokens: number;
  cost: number; httpAttempts: number; elapsedMs: number; respondedModel: string | null; respondedProvider: string | null;
  finishReason: string | null; rawText: string; finishedAt: string; promptSha256: string;
}

function httpStatus(error: unknown) {
  return error instanceof Error && error.name === 'LlmProviderError' && 'status' in error && typeof error.status === 'number'
    ? error.status : 0;
}

function stopFailure(provider: string, reason: string | null): Failure | undefined {
  if (provider === 'anthropic' || reason === (provider === 'openai' ? 'completed' : 'stop')) return;
  if (reason === 'length' || reason === 'max_output_tokens') return 'truncated';
  if (reason === 'refusal' || reason === 'content_filter') return 'refusal';
  return 'unexpected_stop';
}

async function select(input: Input, data: Measurement, version: string, runtime: Runtime,
  ledger: ReturnType<typeof createSelectLedger>, stopped: () => boolean): Promise<Result> {
  const { pmcid, protocol, pieces } = input;
  const messages = buildMessages({ protocol, ...pieces, hits: data.hits, losses: version.endsWith('-B') ? data.losses : undefined });
  const model = modelFor(version), provider = resolveProviderId(model);
  const secrets = ['ANTHROPIC', 'OPENAI', 'OPENROUTER', 'GEMINI', 'NCBI'].map((key) => runtime.env[key + '_API_KEY'] ?? '');
  const attempts: Charge[] = [];
  let cost = 0;
  const metered = meteredFetch({ model, provider: provider === 'openrouter' ? 'featherless/bf16' : undefined,
    secrets, fetch: runtime.fetchImpl, job: { version, pmcid, runIndex: 1 }, onAttempt: (charge) => attempts.push(charge),
    ledger: { ...ledger, reserve(job, amount) {
      const end = ledger.reserve(job, amount);
      return (charge) => {
        end(charge);
        cost += charge.cost ?? amount;
      };
    } },
  });
  const client = createProvider({ provider, model, apiKey: runtime.env[provider.toUpperCase() + '_API_KEY']!,
    effort: provider === 'anthropic' ? 'medium' : undefined, fetch: metered });
  let signal: AbortSignal, started = 0;
  const retried = withRetry(client, {
    maxAttempts: 6, sleep: runtime.sleep,
    createSignal: () => {
      if (stopped()) throw new FatalRunError('実行を停止しました');
      // 待ち時間と先行する失敗を除き、回答を得た最後の送信だけを測る。
      started = runtime.now().getTime();
      signal = AbortSignal.timeout(300_000);
      return signal;
    },
    isRetryable: (error) => {
      const status = httpStatus(error);
      return status === 429 || (status >= 500 && status <= 599)
        || (signal.aborted && (error === signal.reason || (error instanceof Error && error.name === 'AbortError')));
    },
  });
  let reply: ChatResponse, failure: Failure | undefined;
  try {
    reply = await retried.chat(messages, { responseSchema: RESPONSE_SCHEMA, responseFormat: 'json', maxOutputTokens: 16000 });
    failure = stopFailure(provider, reply.finishReason ?? null);
  } catch (error) {
    const failed = asLlmResponseError(error);
    if (!failed) throw error;
    reply = failed.response;
    failure = failed.kind;
  }
  const finished = runtime.now(), last = attempts[attempts.length - 1]!;
  const rawText = redact(reply.text, secrets);
  let remove: Removal[] = [], query: string | null = null;
  if (!failure) {
    const parsed = parseSelection(rawText, pieces.candidates.length);
    if (!parsed.ok) failure = parsed.reason;
    else {
      remove = parsed.remove;
      try { query = narrow(input, remove.map((item) => item.number)); }
      catch (error) {
        if (!(error instanceof RemovalError)) throw error;
        failure = error.kind;
      }
    }
  }
  const sum = (key: 'promptTokens' | 'completionTokens' | 'reasoningTokens') => attempts.reduce((n, c) => n + c[key], 0);
  return { version, pmcid, status: failure ? 'failed' : 'selected', failure, remove, query, querySha256: query === null ? null : sha(query),
    promptTokens: sum('promptTokens'), completionTokens: sum('completionTokens'), reasoningTokens: sum('reasoningTokens'),
    cost, httpAttempts: attempts.length, elapsedMs: finished.getTime() - started, respondedModel: last.model, respondedProvider: last.provider,
    finishReason: reply.finishReason == null ? null : safeText(runtime, reply.finishReason), rawText,
    finishedAt: finished.toISOString(), promptSha256: sha(JSON.stringify(messages)) };
}

async function run(opts: Options, args: string[], inputs: Input[], runtime: Runtime) {
  const { root, versions, concurrency } = opts;
  const limit = Number(runtime.env.P2F_COST_LIMIT_USD);
  if (!(limit > 0 && limit <= 30)) throw new Error('P2F_COST_LIMIT_USD は正の数で 30 以下にしてください');
  for (const version of versions) {
    const key = resolveProviderId(modelFor(version)).toUpperCase() + '_API_KEY';
    if (!runtime.env[key]?.trim()) throw new Error(`${key} が必要です`);
  }
  // 開発群以外のプロトコルをモデルに送らないよう、送信の前に照合する。
  developmentReviews(root, inputs, runtime);
  const reviews = inputs.slice(0, opts.reviews);
  const used = new Map(reviews.map((input) => [input.pmcid, measurement(root, input)]));
  manifest(root, args, runtime, inputs, used);
  const ledger = createSelectLedger(root, limit, runtime.now);
  const jobs = reviews.flatMap((input) => versions.map((version) => ({ input, version })));
  let errors = 0, skipped = 0, finished = 0;
  try {
    await workers(jobs, concurrency, async ({ input, version }, stopped) => {
      const { pmcid } = input;
      const path = resultPath(root, version, pmcid);
      if (existsSync(path)) { skipped++; return; }
      let result: Result;
      try { result = await select(input, used.get(pmcid)!, version, runtime, ledger, stopped); }
      catch (error) {
        if (error instanceof Error && ['FatalRunError', 'ResponseMismatch'].includes(error.name)) throw error;
        logError(root, runtime, error, { version, pmcid });
        if ([401, 402, 403].includes(httpStatus(error))) throw error;
        errors++;
        return;
      }
      save(path, result);
      finished++;
    });
  } catch (error) {
    runtime.stderr(safeText(runtime, String(error)) + '\n');
    errors++;
  }
  runtime.stdout(`完了 ${finished} 件、省略 ${skipped} 件、エラー ${errors} 件、台帳 ${ledger.total} USD（費用不明 ${ledger.unknownCostCalls} 件）\n`);
  return ledger.limitReached ? 5 : errors ? 1 : 0;
}

export const mean = (values: number[]) => values.length ? values.reduce((n, value) => n + value, 0) / values.length : null;
export function counts(kinds: string[]) {
  const byKind: Record<string, number> = Object.create(null);
  for (const kind of kinds) byKind[kind] = (byKind[kind] ?? 0) + 1;
  return { total: kinds.length, byKind };
}

export function costs(results: Result[], ledger: ReturnType<typeof readSelectLedger>, estimateOnly = false) {
  const ids = new Set(results.map((r) => r.pmcid));
  const rows = ledger.filter((row) => row.version === results[0]?.version && ids.has(row.pmcid));
  // 見積もりの残り単価には捨てた送信を含めず、既払い分は台帳全体で足す。
  const total = estimateOnly ? results.reduce((n, r) => n + r.cost, 0) : rows.reduce((n, row) => n + row.cost, 0);
  const tokens = (key: 'promptTokens' | 'completionTokens' | 'reasoningTokens') => {
    const values = results.map((r) => r[key]);
    return { mean: mean(values), median: quantile(values, 0.5) };
  };
  const elapsed = results.map((r) => r.elapsedMs);
  return { calls: results.length, mean: results.length ? total / results.length : null, total,
    unknownCostCalls: rows.filter((r) => r.unknown).length, promptTokens: tokens('promptTokens'),
    completionTokens: tokens('completionTokens'), reasoningTokens: tokens('reasoningTokens'),
    elapsedMs: { median: quantile(elapsed, 0.5), max: elapsed.length ? Math.max(...elapsed) : null } };
}

function estimate(root: string, inputs: Input[], runtime: Runtime) {
  const ledger = readSelectLedger(root);
  const ledgerTotal = ledger.reduce((n, row) => n + row.cost, 0);
  const versions = allVersions.map((version) => {
    const results = inputs.map((input) => resultPath(root, version, input.pmcid)).filter((path) => existsSync(path)).map((path) => read<Result>(path));
    return { version, failures: counts(results.flatMap((r) => r.failure ? [r.failure] : [])), ...costs(results, ledger, true) };
  });
  const project = (rows: typeof versions) => rows.some((r) => r.mean === null) ? null
    : rows.reduce((n, row) => n + row.mean! * (inputs.length - row.calls), ledgerTotal);
  const reduced = versions.filter((row) => !row.version.startsWith('sonnet56-'));
  const projected = { all: project(versions), withoutSonnet56: project(reduced),
    limitedB: project(reduced.filter((r) => r.version.endsWith('-A') || ['opus56-B', 'haiku55-B', 'qwen4-B'].includes(r.version))) };
  runtime.stdout(JSON.stringify({ versions, ledgerTotal, unknownCostCalls: ledger.filter((r) => r.unknown).length, projected }, null, 2) + '\n');
  return 0;
}

interface Scores { outcomes: Record<string, SubmissionOutcome>; measuredAt: Record<string, string> }
export const readScores = (root: string, pmcid: string) => read<Scores>(scorePath(root, pmcid));

export function scoringInputs(opts: Options, runtime: Runtime, inputs = loadInputs(opts, runtime)) {
  const { root, versions } = opts;
  const byId = developmentReviews(root, inputs, runtime);
  return inputs.map((input) => {
    const { pmcid, pieces, query } = input;
    const review = byId.get(pmcid)!;
    const numbers = ruleSelection(pieces.candidates, measurement(root, input).losses);
    const rule = narrow(input, numbers);
    const entries = new Map<string, { query: string | null; removed: number; result?: Result }>();
    entries.set('original', { query, removed: 0 });
    entries.set('rule', { query: rule, removed: numbers.length });
    for (const version of versions) {
      const result = read<Result>(resultPath(root, version, pmcid));
      if (result.version !== version || result.pmcid !== pmcid || !(result.status === 'failed'
        ? result.failure && result.query === null
        : result.status === 'selected' && !result.failure && typeof result.query === 'string'
          && sha(result.query) === result.querySha256 && result.query === narrow(input, result.remove.map((item) => item.number)))) {
        throw new Error('選択結果が不正です');
      }
      entries.set(version, { query: result.query, removed: result.remove.length, result });
    }
    return { review, entries };
  });
}

export function utcDay(at: string) {
  if (typeof at !== 'string' || !Number.isFinite(Date.parse(at))) throw new Error('測定日時が不正です');
  return new Date(at).toISOString().slice(0, 10);
}

async function score(opts: Options, inputs: Input[], runtime: Runtime) {
  const jobs = scoringInputs(opts, runtime, inputs);
  const deps = depsFor(runtime);
  let unresolved = 0, measured = 0, skipped = 0;
  await workers(jobs, opts.concurrency, async ({ review, entries }) => {
    const path = scorePath(opts.root, review.pmcid), client = deps(review.cutoffDate);
    const today = () => runtime.now().toISOString().slice(0, 10);
    const day = today();
    let scores: Scores = { outcomes: {}, measuredAt: {} };
    if (existsSync(path)) {
      const saved = readScores(opts.root, review.pmcid);
      if (Object.keys(saved.outcomes).every((key) => utcDay(saved.measuredAt[key]!) === day)) scores = saved;
      else save(path, scores);
    }
    const queries = new Set([...entries.values()].flatMap(({ query }) => query === null ? [] : [query]));
    for (const query of queries) {
      const key = sha(query), prior = scores.outcomes[key];
      if (prior?.status === 'measured' || prior?.status === 'invalid_submission') { skipped++; continue; }
      let outcome: SubmissionOutcome;
      try {
        const { count: hits } = await esearch(query, client, { retmax: 0 });
        const capturedPmids = hits ? await capturedGold(query, review.evaluablePmids, client) : [];
        if (capturedPmids.length > hits) throw new Error('捕捉数が総件数を超えています');
        outcome = { status: 'measured', hits, capturedPmids };
      } catch (error) {
        if (!rejected(error)) { unresolved++; continue; }
        outcome = { status: 'invalid_submission', reason: safeText(runtime, String(error)) };
      }
      const at = runtime.now().toISOString();
      if (utcDay(at) !== day) { unresolved++; break; }
      scores.outcomes[key] = outcome;
      scores.measuredAt[key] = at;
      save(path, scores);
      measured++;
    }
  });
  runtime.stdout(`測定 ${measured} 件、省略 ${skipped} 件、未確定 ${unresolved} 件\n`);
  return unresolved ? 1 : 0;
}

export async function main(args: string[], runtime: Runtime = defaultRuntime()): Promise<number> {
  const command = args[0] ?? '';
  const opts = options(command, args.slice(1));
  const inputs = loadInputs(opts, runtime);
  switch (command) {
    case 'measure': return measure(opts, inputs, runtime);
    case 'run': return run(opts, args, inputs, runtime);
    case 'estimate': return estimate(opts.root, inputs, runtime);
    case 'score': return score(opts, inputs, runtime);
    default: throw new Error('実行する処理を指定してください');
  }
}

if (require.main === module) {
  config();
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write(safeText(defaultRuntime(), String(error)) + '\n'); process.exitCode = 1;
  });
}
