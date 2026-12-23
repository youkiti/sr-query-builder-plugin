import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from 'dotenv';
import { asLlmResponseError, createProvider, LlmProviderError, resolveProviderId, withRetry, type ChatResponse, type LLMProvider } from '../../../src/lib/llm';
import { extractProtocol } from '../../../src/features/formula/skills/extractProtocol';
import { SkillResponseError } from '../../../src/features/formula/skills/parseSkillJson';
import { buildSeedContext, generateDraftFormula } from '../../../src/app/services/draftService';
import { parseManualProtocol } from '../../../src/features/protocol';
import { parsePubmedFormulaMd } from '../../../src/lib/search-formula-md';
import { expandFormula } from '../../../src/features/validation/expandFormula';
import { esearch } from '../../../src/lib/ncbi/eutils';
import { fetchMeshTreeNumbers, resolveMeshDescriptors } from '../../../src/lib/ncbi/mesh';
import { TokenBucket } from '../../../src/lib/ncbi/rateLimit';
import { redact } from '../../query-optimization-bench/ncbiEval';
import { casesDir } from './cases';
import { loadConditions } from './conditions';
import { createCostLedger, UNKNOWN_COST_USD } from './costLedger';
import { createOpenRouterAppProvider, FatalRunError, type Attempt } from './openrouterAppProvider';
import { meteredFetch, ResponseMismatch } from './meteredFetch';
import type { createSelectLedger } from './selectLedger';
import { parseOptions } from './geminiRun';
import { createDeps, ncbiRate } from './ncbi';
import { createRun, readRun, recordToolCall, runPath, type ToolResult } from './runDir';
import { targetReviews, type RunRuntime } from './startRuns';
import { defaultRuntime } from './tool';

type Status = 'completed' | 'no_submission' | 'extraction_failed' | 'error';
interface RouterStats {
  provider: string; respondedProviders: string[]; reasoningTokens: number; cachedTokens: number;
  cost: number; unknownCostCalls: number; httpAttempts: number; finishReasons: Record<string, number>;
}
export interface SelectRun {
  ledger: ReturnType<typeof createSelectLedger>;
  stopReason?: string;
}
interface RouterRun {
  ledger: ReturnType<typeof createCostLedger>;
  stopReason?: string;
}
export interface Agent extends Partial<RouterStats> {
  cacheWriteTokens?: number;
  status: Status; model: string; respondedModels: string[]; effort: 'low' | 'medium' | 'high' | null;
  extractionCalls: number; generationCalls: number; promptTokens: number; outputTokens: number;
  startedAt: string; finishedAt: string; note?: string;
}
// 保存する式や抽出結果には API キーの除去だけを掛ける（URL などの伏せ字で検索式を書き換えない）。
const secrets = (runtime: RunRuntime) => [runtime.env.OPENAI_API_KEY ?? '',
  runtime.env.ANTHROPIC_API_KEY ?? '', runtime.env.GEMINI_API_KEY ?? '', runtime.env.NCBI_API_KEY ?? '', runtime.env.OPENROUTER_API_KEY ?? ''];
const redactKeys = (runtime: RunRuntime, text: string) => redact(text, secrets(runtime));
export const safeText = (runtime: RunRuntime, text: string) => redactKeys(runtime, text)
  .replace(/https?:\/\/[^\s"<>]+/gi, '[URL]')
  .replace(/(?:authorization|x-api-key|api-key|headers?)\s*[:=][^\r\n]*/gi, '[REDACTED]');

export async function runAgent(dir: string, runtime: RunRuntime, router?: RouterRun, select?: SelectRun): Promise<Agent> {
  const run = readRun(dir);
  const control = select ?? router;
  const providerId = select ? resolveProviderId(run.conditions.model) : run.conditions.runner === 'app-gemini' ? 'gemini' : 'anthropic';
  const agent: Agent = { status: 'error', model: run.conditions.model, respondedModels: [], effort: providerId === 'anthropic' ? 'medium' : null,
    extractionCalls: 0, generationCalls: 0, promptTokens: 0, outputTokens: 0, startedAt: runtime.now().toISOString(), finishedAt: '' };
  const stats: RouterStats | undefined = control ? { provider: run.conditions.provider ?? providerId, respondedProviders: [],
    reasoningTokens: 0, cachedTokens: 0, cost: 0, unknownCostCalls: 0, httpAttempts: 0, finishReasons: Object.create(null) } : undefined;
  if (control) agent.effort = run.conditions.thinkingLevel!;
  let fatal: string | undefined;
  let mismatch = false;
  const save = (name: string, value: unknown) => writeFileSync(join(dir, name), JSON.stringify(value,
    (key, item: unknown) => typeof item === 'string' ? (key === 'note' ? safeText : redactKeys)(runtime, item) : item, 2) + '\n');
  let extracting = true;
  let measurementFailed = false;
  try {
    const record = (attempt: Attempt) => {
      if (!stats) return;
      stats.httpAttempts++;
      stats.cost += attempt.cost ?? 0;
      if (attempt.cost === null) stats.unknownCostCalls++;
      stats.reasoningTokens += attempt.reasoningTokens;
      stats.cachedTokens += attempt.cachedTokens;
      agent.promptTokens += attempt.promptTokens;
      agent.outputTokens += attempt.completionTokens;
      if (attempt.model && !agent.respondedModels.includes(attempt.model)) agent.respondedModels.push(attempt.model);
      if (attempt.provider && !stats.respondedProviders.includes(attempt.provider)) stats.respondedProviders.push(attempt.provider);
    };
    const original = select
      ? createProvider({ provider: providerId, apiKey: runtime.env[`${providerId.toUpperCase()}_API_KEY`]!, model: agent.model,
        ...(providerId === 'anthropic' ? { effort: 'medium' as const } : {}),
        fetch: meteredFetch({ model: agent.model, provider: run.conditions.provider, secrets: secrets(runtime),
          fetch: runtime.fetchImpl, ledger: select.ledger, job: run, onAttempt: (charge) => {
            record(charge);
            agent.cacheWriteTokens = (agent.cacheWriteTokens ?? 0) + charge.cacheWriteTokens;
          } }) })
      : router && stats
        ? createOpenRouterAppProvider({ apiKey: runtime.env.OPENROUTER_API_KEY!, model: agent.model, provider: stats.provider,
          effort: run.conditions.thinkingLevel!, fetch: runtime.fetchImpl, beforeRequest: router.ledger.reserve,
          onAttempt: (attempt) => {
            record(attempt);
            router.ledger.onAttempt({ at: runtime.now().toISOString(), version: run.version, pmcid: run.pmcid, runIndex: run.runIndex, ...attempt });
          } })
        : providerId === 'gemini'
          ? createProvider({ provider: 'gemini', apiKey: runtime.env.GEMINI_API_KEY!, model: run.conditions.model, fetch: runtime.fetchImpl })
          : createProvider({ provider: 'anthropic', apiKey: runtime.env.ANTHROPIC_API_KEY!,
            model: run.conditions.model, effort: 'medium', fetch: runtime.fetchImpl });
    const recordResponse = (reply: ChatResponse) => {
      if (stats) {
        if (reply.finishReason) stats.finishReasons[reply.finishReason] = (stats.finishReasons[reply.finishReason] ?? 0) + 1;
        return;
      }
      agent.promptTokens += reply.tokensIn ?? 0; agent.outputTokens += reply.tokensOut ?? 0;
      const model = reply.modelReported
        ?? (reply.raw && typeof reply.raw === 'object' && 'model' in reply.raw ? reply.raw.model : undefined);
      if (typeof model === 'string' && !agent.respondedModels.includes(model)) agent.respondedModels.push(model);
    };
    const recorded = async <T extends ChatResponse>(call: () => Promise<T>): Promise<T> => {
      try {
        const reply = await call();
        recordResponse(reply);
        return reply;
      } catch (error) {
        const failed = asLlmResponseError(error);
        if (failed) recordResponse(failed.response);
        throw error;
      }
    };
    const wrap = (inner: LLMProvider, invoke: typeof recorded): LLMProvider => ({ providerId, model: agent.model,
      chat: (messages, options) => invoke(() => inner.chat(messages, options)),
      ...(inner.chatWithTools ? {
        chatWithTools: (system, messages, tools, options) => invoke(() => inner.chatWithTools!(system, messages, tools, options)),
      } : {}),
    });
    // 再試行で捨てた応答も送信ごとに記録し、抽出・生成の呼び出しは再試行の外で数える。
    const retried = withRetry(wrap(original, recorded), {
      createSignal: () => AbortSignal.timeout(300_000), sleep: runtime.sleep, maxAttempts: 6,
      ...(select ? { isRetryable: (error: unknown) => asLlmResponseError(error)?.kind === 'schema_enforcement_failed'
        || (error instanceof LlmProviderError && error.status !== null
          && (error.status === 429 || (error.status >= 500 && error.status <= 599))) } : {}),
    });
    const counted = async <T extends ChatResponse>(call: () => Promise<T>): Promise<T> => {
      if (extracting) agent.extractionCalls++; else agent.generationCalls++;
      try { return await call(); }
      catch (error) {
        // 提出後に生成側が失敗を吸収した場合も、後続の実行は始めない。
        if (control && error instanceof Error && (error instanceof FatalRunError || error.name === 'FatalRunError'
          || (error instanceof LlmProviderError && [401, 402, 403].includes(error.status ?? 0)))) {
          mismatch = error instanceof ResponseMismatch;
          fatal = safeText(runtime, error.message);
          control.stopReason ??= fatal;
        }
        throw error;
      }
    };
    const provider = wrap(retried, counted);
    const parsed = parseManualProtocol(readFileSync(join(dir, 'protocol.md'), 'utf8'));
    const extract = async () => {
      for (let attempt = 1; ; attempt++) {
        try { return await extractProtocol(parsed.plainText, provider); }
        catch (error) {
          const kind = asLlmResponseError(error)?.kind;
          if (attempt >= 3 || (!(error instanceof SkillResponseError)
            && kind !== 'truncated' && kind !== 'refusal' && kind !== 'unexpected_stop')) throw error;
        }
      }
    };
    const draft = await extract();
    save('extraction.json', draft);
    extracting = false;
    const deps = createDeps({ env: runtime.env, fetchImpl: runtime.fetchImpl, cutoffDate: run.cutoffDate,
      sleep: runtime.sleep, timeoutMs: runtime.timeoutMs, rateLimiter: runtime.rateLimiter });
    let submissions = 0;
    const result = await generateDraftFormula({
      protocol: { frameworkType: draft.frameworkType, researchQuestion: draft.researchQuestion,
        inclusionCriteria: draft.inclusionCriteria, exclusionCriteria: draft.exclusionCriteria, studyDesign: draft.studyDesign,
        sourceType: parsed.sourceType, sourceFilename: parsed.sourceFilename === '' ? null : parsed.sourceFilename,
        rawTextRef: null, rawTextPreview: parsed.preview, rawTextInline: parsed.plainText },
      blocks: { blocks: draft.blocks.map((block) => ({ ...block, aiGenerated: true, note: '' })),
        combinationExpression: draft.combinationExpression,
        ...(draft.suggestedFilterIds !== undefined ? { selectedFilterIds: draft.suggestedFilterIds, filterSelectionSource: 'ai' as const } : {}) },
      seedContext: buildSeedContext([]),
    }, {
      llmFactory: { providerId, model: run.conditions.model, forPurpose: () => provider },
      countBlockHits: async (query) => (await esearch(query, deps, { retmax: 0 })).count,
      resolveMeshDescriptors: (terms) => resolveMeshDescriptors(terms, deps),
      fetchMeshTreeNumbers: (terms) => fetchMeshTreeNumbers(terms, deps),
      onProgress: (progress) => {
        const step = progress.agent;
        if (progress.step !== 'agent' || !step) return;
        submissions = step.submissions;
        const command = step.lastCommand;
        if (!command || command === 'write_formula') return;
        const results: Record<number, ToolResult> = { 0: '成功', 1: '検査不合格', 2: '上限超過', 3: '測定失敗（結果不明）' };
        recordToolCall(dir, { measurements: step.measurements, submissions }, { at: runtime.now().toISOString(), command,
          args: command === 'mesh' ? '語 1 件' : '式ファイル 1 件', result: results[step.lastExitCode ?? 1]!,
          remaining: { measurements: step.maxMeasurements - step.measurements, submissions: step.maxSubmissions - submissions } });
        if (step.lastExitCode === 3) measurementFailed = true;
      },
    });
    if (providerId === 'gemini') {
      // 1 問 1 答の生成結果を、採点用の提出 1 回として記録する。
      submissions = 1;
      recordToolCall(dir, { measurements: 0, submissions }, {
        at: runtime.now().toISOString(), command: 'submit', args: 'アプリの生成結果 1 件', result: '成功',
        remaining: { measurements: run.conditions.maxMeasurements, submissions: run.conditions.maxSubmissions - submissions },
      });
    }
    mkdirSync(join(dir, 'submissions'), { recursive: true });
    writeFileSync(join(dir, 'submissions', `${submissions}.md`), redactKeys(runtime, result.markdown));
    save('submission.json', { number: submissions, submittedAt: runtime.now().toISOString(),
      query: expandFormula(parsePubmedFormulaMd(result.markdown)) });
    agent.status = 'completed';
  } catch (error) {
    const responseError = asLlmResponseError(error);
    if (extracting) {
      agent.status = error instanceof SkillResponseError || responseError ? 'extraction_failed' : 'error';
    } else {
      // モデルの応答による失敗を通信失敗と同じように作り直すと成績が良いほうへ偏る。
      // 測定が失敗した場合は通信が原因かもしれないので、作り直しの対象に残す。
      const noSubmission = responseError || (error instanceof Error && error.message.startsWith('AI が検索式を提出できませんでした'));
      agent.status = !measurementFailed && noSubmission ? 'no_submission' : 'error';
    }
    agent.note = safeText(runtime, String(error));
  }
  if (fatal && (mismatch || agent.status !== 'completed')) {
    agent.status = 'error';
    agent.note = fatal;
  }
  if (stats) Object.assign(agent, stats);
  agent.finishedAt = runtime.now().toISOString();
  save('agent.json', agent);
  return agent;
}

async function execute(args: string[], runtime: RunRuntime): Promise<number> {
  const options = parseOptions(args);
  const conditions = loadConditions(options.version, runtime.harnessDir);
  const openRouter = conditions.runner === 'app-openrouter';
  if (!openRouter && conditions.runner !== 'app-anthropic' && conditions.runner !== 'app-gemini') {
    throw new Error('実行役が app-anthropic、app-gemini、app-openrouter のいずれかの版を指定してください');
  }
  const key = openRouter ? 'OPENROUTER_API_KEY' : conditions.runner === 'app-gemini' ? 'GEMINI_API_KEY' : 'ANTHROPIC_API_KEY';
  if (!runtime.env[key]) {
    throw new Error(`${key} が必要です`);
  }
  const router: RouterRun | undefined = openRouter ? { ledger: createCostLedger({
    path: join(options.root, 'cost-ledger.jsonl'), limitUsd: Number(runtime.env.P2F_COST_LIMIT_USD), unknownCostUsd: UNKNOWN_COST_USD,
  }) } : undefined;
  let cost = 0, unknownCostCalls = 0;
  const reviews = targetReviews(options, runtime);
  const jobs = reviews.flatMap((review) => Array.from({ length: options.runsPerReview }, (_, i) => ({ review, runIndex: i + 1 })));
  const counts = { completed: 0, no_submission: 0, extraction_failed: 0, error: 0 };
  let skipped = 0, rebuilt = 0, executed = 0, promptTokens = 0, outputTokens = 0, next = 0;
  const toolRuntime = { ...runtime, rateLimiter: new TokenBucket({ ratePerSecond: ncbiRate(runtime.env), capacity: 1,
    now: () => runtime.now().getTime(), sleep: runtime.sleep }) };
  await Promise.all(Array.from({ length: options.concurrency }, async () => {
    while (!router?.stopReason && next < jobs.length) {
      const { review, runIndex } = jobs[next++]!;
      const dir = runPath(options.root, options.version, review.pmcid, runIndex);
      if (existsSync(dir)) {
        let status: unknown;
        try { status = (JSON.parse(readFileSync(join(dir, 'agent.json'), 'utf8')) as Agent).status; } catch { status = 'error'; }
        if (status === 'completed' || status === 'no_submission' || status === 'extraction_failed') { skipped++; continue; }
        let stamp = runtime.now().getTime();
        let backup: string;
        do { backup = `${dir}.failed-${new Date(stamp).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')}`; stamp += 1000; }
        while (existsSync(backup));
        renameSync(dir, backup); rebuilt++;
      }
      createRun({ root: options.root, version: options.version, pmcid: review.pmcid, runIndex, cutoffDate: review.cutoffDate,
        protocolPath: join(runtime.casesDir ?? casesDir(), review.pmcid, 'protocol.md'), conditions, now: runtime.now });
      executed++;
      const agent = await runAgent(dir, toolRuntime, router);
      cost += agent.cost ?? 0;
      unknownCostCalls += agent.unknownCostCalls ?? 0;
      counts[agent.status]++; promptTokens += agent.promptTokens; outputTokens += agent.outputTokens;
    }
  }));
  for (const line of [`対象: ${jobs.length} 件`, `今回実行: ${executed} 件`, `済みで省略: ${skipped} 件`, `作り直し: ${rebuilt} 件`,
    ...Object.entries(counts).map(([status, count]) => `${status}: ${count} 件`), `入力トークン: ${promptTokens}`, `出力トークン: ${outputTokens}`]) runtime.stdout(safeText(runtime, line + '\n'));
  if (router) {
    runtime.stdout(`今回の費用（判明分）: ${cost} USD（費用不明 ${unknownCostCalls} 件）\n台帳の合計（不明分の見積もり込み）: ${router.ledger.total} USD\n`);
    if (router.stopReason) runtime.stdout(`停止理由: ${router.stopReason}\n`);
  }
  return counts.error || router?.stopReason ? 1 : 0;
}

export async function main(args: string[], runtime: RunRuntime = defaultRuntime()): Promise<number> {
  try { return await execute(args, runtime); }
  catch (error) { throw new Error(safeText(runtime, String(error))); }
}
if (require.main === module) {
  config();
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write(safeText(defaultRuntime(), String(error)) + '\n'); process.exitCode = 1;
  });
}
