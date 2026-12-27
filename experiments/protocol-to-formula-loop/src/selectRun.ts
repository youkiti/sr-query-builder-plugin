import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { config } from 'dotenv';
import { resolveProviderId, usesAgentDraft } from '../../../src/lib/llm';
import { TokenBucket } from '../../../src/lib/ncbi/rateLimit';
import { runAgent, safeText, type Agent, type SelectRun } from './appRun';
import { casesDir } from './cases';
import { loadConditions } from './conditions';
import { ncbiRate } from './ncbi';
import { createRun, runPath, writeJson } from './runDir';
import { createSelectLedger } from './selectLedger';
import { targetReviews, type RunRuntime } from './startRuns';
import { hidePmcids } from './testHalf';
import { defaultRuntime } from './tool';

type Git = (...args: string[]) => string;
interface Runtime extends RunRuntime { git?: Git }
const gitCommand: Git = (...args) => execFileSync('git', args, {
  cwd: resolve(__dirname, '..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
}).trim();

function parse(args: string[]) {
  const flags = new Map<string, string>();
  let openTestSet = false;
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!, value = args[i + 1];
    if (key === '--open-test-set') {
      if (openTestSet) throw new Error('実行引数が不正です');
      openTestSet = true;
      continue;
    }
    if (!['--subset', '--runs', '--versions', '--runs-per-review', '--concurrency', '--reviews'].includes(key)
      || flags.has(key) || !value || value.startsWith('--')) throw new Error('実行引数が不正です');
    flags.set(key, value);
    i++;
  }
  const subset = flags.get('--subset') ?? 'validation';
  if (subset === 'test-half' && !openTestSet) throw new Error('試験群には --open-test-set が必要です');
  if (subset !== 'test-half' && (subset !== 'validation' || openTestSet)) throw new Error('実行引数が不正です');
  const root = flags.get('--runs'), versions = flags.get('--versions')?.split(',');
  const positive = (key: string) => {
    const value = Number(flags.get(key));
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${key} に正の整数が必要です`);
    return value;
  };
  const concurrency = positive('--concurrency');
  if (!root || !versions || new Set(versions).size !== versions.length || concurrency > 16) throw new Error('実行引数が不足しているか不正です');
  return { root, versions, subset, openTestSet, concurrency, runsPerReview: positive('--runs-per-review'), reviews: flags.has('--reviews') ? positive('--reviews') : undefined };
}

const byPmcid = (a: { pmcid: string }, b: { pmcid: string }) => a.pmcid < b.pmcid ? -1 : a.pmcid > b.pmcid ? 1 : 0;

export function hashInputs(reviews: ReturnType<typeof targetReviews>, runtime: RunRuntime) {
  const hash = createHash('sha256');
  for (const review of [...reviews].sort(byPmcid)) {
    const protocol = readFileSync(join(runtime.casesDir ?? casesDir(), review.pmcid, 'protocol.md'));
    hash.update(JSON.stringify(review)).update(`:${protocol.length}:`).update(protocol);
  }
  return hash.digest('hex');
}

function manifest({ root, versions, runsPerReview }: ReturnType<typeof parse>, args: string[], runtime: Runtime, inputs: string) {
  const git = runtime.git ?? gitCommand;
  if (git('status', '--porcelain')) throw new Error('作業ツリーに変更があります');
  const commit = git('rev-parse', 'HEAD'), at = runtime.now().toISOString();
  const experiment = 'experiments/protocol-to-formula-loop';
  const hashes = { inputs, src: git('rev-parse', 'HEAD:src'), harness: git('rev-parse', `HEAD:${experiment}/harness`),
    appRun: git('rev-parse', `HEAD:${experiment}/src/appRun.ts`), meteredFetch: git('rev-parse', `HEAD:${experiment}/src/meteredFetch.ts`) };
  const start = { at, commit, args };
  const initial = { commit, startedAt: at, versions, runsPerReview, ...hashes, starts: [start] };
  const path = join(root, 'select-manifest.json');
  mkdirSync(root, { recursive: true });
  if (!existsSync(path)) {
    writeFileSync(path, JSON.stringify(initial, null, 2) + '\n', { flag: 'wx' });
    return;
  }
  const saved = JSON.parse(readFileSync(path, 'utf8')) as typeof initial;
  for (const key of Object.keys(hashes) as (keyof typeof hashes)[]) {
    if (saved[key] !== hashes[key]) throw new Error(`${key} が最初の実行と異なります`);
  }
  saved.starts.push(start);
  writeJson(path + '.tmp', saved);
  renameSync(path + '.tmp', path);
}

export function countBackups(root: string, version: string) {
  const path = join(root, version);
  if (!existsSync(path)) return 0;
  let count = 0;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    count += readdirSync(join(path, entry.name), { withFileTypes: true })
      .filter((child) => child.isDirectory() && /^run-\d+\.failed-.+$/.test(child.name)).length;
  }
  return count;
}

export const finished = (status: unknown) => status === 'completed' || status === 'no_submission' || status === 'extraction_failed';

function done(dir: string) {
  try { return finished((JSON.parse(readFileSync(join(dir, 'agent.json'), 'utf8')) as Agent).status); }
  catch { return false; }
}

function backup(dir: string, stamp: number) {
  let path: string;
  do {
    path = `${dir}.failed-${new Date(stamp).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')}`;
    stamp += 1000;
  } while (existsSync(path));
  renameSync(dir, path);
}

async function execute(args: string[], runtime: Runtime) {
  const options = parse(args);
  const { root, versions, subset, openTestSet, concurrency, runsPerReview } = options;
  const limit = Number(runtime.env.P2F_COST_LIMIT_USD);
  if (!Number.isFinite(limit) || limit <= 0) throw new Error('P2F_COST_LIMIT_USD に正の有限数が必要です');
  const states = versions.map((version) => {
    const conditions = loadConditions(version, runtime.harnessDir);
    const id = resolveProviderId(conditions.model);
    if (conditions.runner !== 'app' || !usesAgentDraft(id, conditions.model)) throw new Error(`${version} はアプリの道具を使う版ではありません`);
    const key = `${id.toUpperCase()}_API_KEY`;
    if (!runtime.env[key]?.trim()) throw new Error(`${key} が必要です`);
    return { version, conditions, backups: countBackups(root, version), executed: 0, skipped: 0, rebuilt: 0, streak: 0, stop: '',
      counts: { completed: 0, no_submission: 0, extraction_failed: 0, error: 0 } };
  });
  if (!runtime.env.NCBI_API_KEY?.trim()) throw new Error('NCBI_API_KEY が必要です');
  const allReviews = targetReviews({ root, version: versions[0]!, runsPerReview, subset, openTestSet }, runtime, { allowTestHalf: true });
  const reviews = allReviews.sort(byPmcid).slice(0, options.reviews);
  const jobs = Array.from({ length: runsPerReview }, (_, i) =>
    reviews.flatMap((review) => states.map((state) => ({ review, state, runIndex: i + 1 })))).flat();
  const toolRuntime = { ...runtime, rateLimiter: new TokenBucket({ ratePerSecond: ncbiRate(runtime.env), capacity: 1,
    now: () => runtime.now().getTime(), sleep: runtime.sleep }) };
  manifest(options, args, runtime, hashInputs(allReviews, runtime));
  const ledger = createSelectLedger(root, limit, runtime.now);
  const control: SelectRun = { ledger };
  const log = (line: string) => {
    const text = safeText(runtime, line);
    runtime.stdout((subset === 'test-half' ? hidePmcids(text) : text) + '\n');
  };
  log(`対象: ${subset === 'test-half' ? '試験群の抽出' : '検証群'} ${reviews.length} 件、計 ${jobs.length} 本`);
  let next = 0, completed = 0, rebuildLimit = false;
  async function worker() {
    while (!control.stopReason && next < jobs.length) {
      const { review, state, runIndex } = jobs[next++]!;
      if (state.stop) continue;
      const { version, conditions } = state;
      const { pmcid, cutoffDate } = review;
      const dir = runPath(root, version, pmcid, runIndex);
      if (existsSync(dir)) {
        if (done(dir)) { state.skipped++; completed++; continue; }
        if (state.backups >= 20) {
          state.stop = '作り直しの上限 20 本に達しました';
          rebuildLimit = true;
          continue;
        }
        backup(dir, runtime.now().getTime());
        state.rebuilt++;
        state.backups++;
      }
      createRun({ root, version, pmcid, runIndex, cutoffDate, conditions, now: runtime.now,
        protocolPath: join(runtime.casesDir ?? casesDir(), pmcid, 'protocol.md') });
      state.executed++;
      const { status } = await runAgent(dir, toolRuntime, undefined, control);
      state.counts[status]++;
      state.streak = status === 'error' ? state.streak + 1 : 0;
      if (!state.stop && state.streak >= 3) state.stop = '3 本続けて error になりました';
      completed++;
      log(`${runtime.now().toISOString()} ${version} ${subset === 'test-half' ? '-' : pmcid} run-${runIndex} ${status} ${ledger.total} USD ${completed}/${jobs.length}`);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker().catch((error: unknown) => {
    control.stopReason ??= safeText(runtime, String(error));
  })));
  for (const state of states) {
    const counts = Object.entries(state.counts).map(([name, n]) => `${name}: ${n}`).join(' ');
    log(`${state.version} 今回実行: ${state.executed} 省略: ${state.skipped} 退避: ${state.rebuilt} ${counts}`);
    if (state.stop) log(`${state.version} 停止理由: ${state.stop}`);
  }
  log(`台帳の合計: ${ledger.total} USD（費用不明 ${ledger.unknownCostCalls} 件）`);
  if (control.stopReason) log(`停止理由: ${control.stopReason}`);
  if (ledger.limitReached) return 5;
  if (control.stopReason) return 1;
  if (rebuildLimit) return 4;
  return completed !== jobs.length || states.some((s) => s.counts.error) ? 1 : 0;
}

export async function main(args: string[], runtime: Runtime = defaultRuntime()): Promise<number> {
  try { return await execute(args, runtime); }
  catch (error) {
    const text = safeText(runtime, String(error));
    throw new Error(args.includes('test-half') ? hidePmcids(text) : text);
  }
}

if (require.main === module) {
  config();
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write(safeText(defaultRuntime(), String(error)) + '\n'); process.exitCode = 1;
  });
}
