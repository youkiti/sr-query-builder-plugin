import type { AiUsage } from '@/domain/aiUsage';
import type { ProjectStoreDeps } from '@/features/project';
import type { OptimizationTrial, PreviousOptimizationRejection } from '@/features/formula/skills/optimizeQuery';
import type { PubmedFormula } from '@/lib/search-formula-md';
import { nowIso } from '@/utils/iso8601';
import type { OptimizationStopReason, QueryOptimizationResult } from './queryOptimizationService';
import { countLostSampleAnnotations, type OptimizationReviewSection } from './queryOptimizationReviewSections';
import type { BlocksDraft, ProtocolDraft } from '../store';

const CHECKPOINT_KEY = 'queryOptimizationCheckpoint';

// 同じ保存キーの読み取りから書き込み完了までを直列化する。失敗しても後続は処理する。
let checkpointUpdates: Promise<unknown> = Promise.resolve();
function serializeCheckpointUpdate<T>(update: () => Promise<T>): Promise<T> {
  const pending = checkpointUpdates.then(update);
  checkpointUpdates = pending.catch(() => undefined);
  return pending;
}

/** 再開予算とは独立して、同じプロジェクトで人が除外した式を引き継ぐ。 */
export function getHumanRejectedTrials(checkpoint: QueryOptimizationCheckpoint | null | undefined): PreviousOptimizationRejection[] {
  return [...(checkpoint?.inheritedHumanRejections ?? []), ...(checkpoint?.trials ?? [])
    .filter((trial) => checkpoint?.heldRejections?.[trial.candidateId])
    .map(({ formula, reason, fingerprint }) => ({ formula, reason, fingerprint, rejectedByHuman: true }))];
}

export interface OptimizationBudget {
  apiCalls: number;
  elapsedMs: number;
  evaluatedTrials: number;
}

export interface OptimizationResumeData {
  bestFormula: PubmedFormula | null;
  inputIdentity: string;
  /** 再開を重ねても元の上限と累積消費量を保持する。 */
  limits: OptimizationBudget;
  consumed: OptimizationBudget;
  previousRejectedTrials: PreviousOptimizationRejection[];
  resumedFromRunId?: string;
}

/** キー順を固定し、集合だけをソートする。現在式・書誌・出典メタデータは含めない。 */
export function createQueryOptimizationInputIdentity(
  protocol: ProtocolDraft, blocks: BlocksDraft, seedPmids: readonly string[], maxHits: number
): string {
  const normalize = (value: string) => value.replace(/\r\n?/g, '\n').trim();
  return JSON.stringify({
    criteria: [protocol.frameworkType, protocol.researchQuestion, protocol.inclusionCriteria,
      protocol.exclusionCriteria, protocol.studyDesign].map(normalize),
    blocks: blocks.blocks.map((block) => [block.blockLabel, block.description, block.note].map(normalize)),
    combinationExpression: normalize(blocks.combinationExpression),
    selectedFilterIds: blocks.selectedFilterIds ? [...new Set(blocks.selectedFilterIds)].sort() : null,
    seedPmids: [...new Set(seedPmids.map(normalize))].sort(), maxHits,
  });
}

export type OptimizationResumeAvailability =
  | { available: true; remaining: OptimizationBudget; data: OptimizationResumeData }
  | { available: false; reason: string };

export function getQueryOptimizationResumeAvailability(
  checkpoint: QueryOptimizationCheckpoint, inputIdentity: string | null
): OptimizationResumeAvailability {
  if (checkpoint.completion) return { available: false, reason: 'この実行は終了しています。' };
  const data = checkpoint.resume;
  if (!data?.bestFormula || !data.inputIdentity || !data.limits || !data.consumed) {
    return { available: false, reason: '再開に必要な最良候補・入力・予算の記録がありません。新しく実行してください。' };
  }
  if (!inputIdentity) return { available: false, reason: '再開に必要な入力を確認できません。開始設定を再読み込みしてください。' };
  if (data.inputIdentity !== inputIdentity) return { available: false,
    reason: '中断後に研究基準／ブロック／シード／目安件数が変わっているため再開できません。新しく実行してください。' };
  const keys = ['apiCalls', 'elapsedMs', 'evaluatedTrials'] as const;
  if (keys.some((key) => !Number.isSafeInteger(data.limits[key]) || data.limits[key] <= 0
    || !Number.isSafeInteger(data.consumed[key]) || data.consumed[key] < 0)) {
    return { available: false, reason: '予算の記録が不正なため再開できません。新しく実行してください。' };
  }
  const remaining = {
    apiCalls: data.limits.apiCalls - data.consumed.apiCalls,
    elapsedMs: data.limits.elapsedMs - data.consumed.elapsedMs,
    evaluatedTrials: data.limits.evaluatedTrials - data.consumed.evaluatedTrials,
  };
  if (keys.some((key) => remaining[key] <= 0)) return { available: false,
    reason: '自動調整の予算を使い切っているため再開できません。新しく実行してください。' };
  return { available: true, remaining, data };
}

export interface OptimizationTrialSummary {
  annotation?: { status: 'success' | 'failure'; counts: ReturnType<typeof countLostSampleAnnotations> };
  sample?: NonNullable<OptimizationTrial['impact']>['sample'];
  duplicateOf?: string;
  formulaDiff?: OptimizationTrial['formulaDiff'];
  /**
   * 旧形式の保存記録（このフィールド追加前）には無い。旧形式には finish・不正応答が存在しなかったため、
   * 未指定の試行は再開時の却下記録の対象に含める（従来どおり !accepted だけで判定する）。
   */
  kind?: OptimizationTrial['kind'];
  /** action: 'invalid'（行動種別の条件を満たさない応答）だった proposal 試行の印。式は最良式のまま。 */
  responseError?: string;
  candidateId: string;
  formula: PubmedFormula;
  totalHits: number | null;
  capturedSeedCount: number | null;
  accepted: boolean;
  held?: boolean;
  lostHits?: number | null;
  gainedHits?: number | null;
  reason: string;
  fingerprint: string | null;
}

export interface QueryOptimizationCompletion {
  reviewSections?: OptimizationReviewSection[];
  status: QueryOptimizationResult['status'];
  stopReason: OptimizationStopReason;
  unmetReasons: string[];
}

export interface QueryOptimizationCheckpoint {
  aiUsage?: AiUsage;
  blockDiagnosis?: QueryOptimizationResult['blockDiagnosis'];
  projectId: string;
  runId: string;
  savedAt: string;
  maxHits: number;
  trials: OptimizationTrialSummary[];
  /** 旧形式はログ表示のみ。復元した値は実測済みとして使わない。 */
  resume?: OptimizationResumeData;
  /** 未指定は実行途中（旧形式のチェックポイントも含む）。 */
  completion?: QueryOptimizationCompletion;
  /** 過去の run から引き継いだ人の除外式。現在の run の取消は heldRejections で管理する。 */
  inheritedHumanRejections?: PreviousOptimizationRejection[];
  /**
   * 最終レビューで人が「除外」を選んだ保留候補（candidateId をキーにする）。
   * 未指定（旧形式含む）は誰も除外していない状態として扱う。取り消すとキーごと消す。
   */
  heldRejections?: Record<string, { rejectedAt: string }>;
}

export interface InterruptedQueryOptimization extends QueryOptimizationCheckpoint {
  status: 'interrupted';
  needsRevalidation: true;
}

export interface CompletedQueryOptimization extends QueryOptimizationCheckpoint {
  status: 'completed';
  completion: QueryOptimizationCompletion;
  needsRevalidation: true;
}

interface SaveCheckpointOptions {
  aiUsage?: AiUsage;
  blockDiagnosis?: QueryOptimizationResult['blockDiagnosis'];
  projectId: string;
  runId: string;
  maxHits: number;
  trials: readonly OptimizationTrial[];
  resume: OptimizationResumeData;
  completion?: QueryOptimizationCompletion;
  now?: () => string;
}

/** 最新キーに要約を残す。測定全体やシード書誌・ツリーは保存しない。 */
export async function saveQueryOptimizationCheckpoint(
  { projectId, runId, maxHits, trials, resume, now = nowIso, completion, blockDiagnosis, aiUsage }: SaveCheckpointOptions,
  deps: ProjectStoreDeps
): Promise<QueryOptimizationCheckpoint> {
  return serializeCheckpointUpdate(async () => {
    const previous = await deps.read<QueryOptimizationCheckpoint | null>(CHECKPOINT_KEY);
    const checkpoint: QueryOptimizationCheckpoint = {
      ...(previous?.projectId === projectId ? {
        inheritedHumanRejections: previous.runId === runId ? previous.inheritedHumanRejections ?? [] : getHumanRejectedTrials(previous),
        ...(previous.runId === runId && previous.heldRejections ? { heldRejections: previous.heldRejections } : {}),
      } : {}),
      projectId, runId, maxHits, savedAt: now(),
      ...(aiUsage ? { aiUsage } : {}),
      ...(blockDiagnosis ? { blockDiagnosis: JSON.parse(JSON.stringify(blockDiagnosis)) as NonNullable<QueryOptimizationResult['blockDiagnosis']> } : {}),
      resume: JSON.parse(JSON.stringify(resume)) as OptimizationResumeData,
      ...(completion ? { completion: {
        status: completion.status, stopReason: completion.stopReason, unmetReasons: [...completion.unmetReasons],
        ...(completion.reviewSections ? { reviewSections: completion.reviewSections.map((section) => ({ ...section, lines: [...section.lines] })) } : {}),
      } } : {}),
      trials: trials.map((trial) => ({
        candidateId: trial.candidateId,
        kind: trial.kind,
        ...(trial.responseError ? { responseError: trial.responseError } : {}),
        ...(trial.impact?.annotation ? { annotation: { status: trial.impact.annotation.status,
          counts: countLostSampleAnnotations(trial.impact.annotation) } } : {}),
        ...(trial.impact?.sample ? { sample: { ...trial.impact.sample, pmids: [...trial.impact.sample.pmids] } } : {}),
        ...(trial.duplicateOf ? { duplicateOf: trial.duplicateOf } : {}),
        ...(trial.formulaDiff ? { formulaDiff: trial.formulaDiff.map((block) => ({
          ...block, added: [...block.added], removed: [...block.removed],
        })) } : {}),
        formula: {
          blocks: trial.formula.blocks.map(({ id, expression, isCombination }) => ({ id, expression, isCombination })),
          combinationExpression: trial.formula.combinationExpression,
        },
        totalHits: trial.after?.totalHits ?? null,
        capturedSeedCount: trial.after?.capturedPmids?.length ?? null,
        accepted: trial.accepted,
        held: trial.held ?? false,
        lostHits: trial.impact?.lostHits ?? null,
        gainedHits: trial.impact?.gainedHits ?? null,
        reason: trial.reason,
        fingerprint: trial.after?.fingerprint ?? null,
      })),
    };
    await deps.write({ [CHECKPOINT_KEY]: checkpoint });
    return checkpoint;
  });
}

/** 終了記録がない run だけを中断として復元する。完了済みでも新しい測定は必要。 */
export async function getQueryOptimizationCheckpoint(
  projectId: string,
  deps: ProjectStoreDeps
): Promise<InterruptedQueryOptimization | CompletedQueryOptimization | null> {
  await checkpointUpdates;
  const checkpoint = await deps.read<QueryOptimizationCheckpoint | null>(CHECKPOINT_KEY);
  if (!checkpoint || checkpoint.projectId !== projectId) return null;
  if (checkpoint.completion) return { ...checkpoint, completion: checkpoint.completion, status: 'completed', needsRevalidation: true };
  return { ...checkpoint, status: 'interrupted', needsRevalidation: true };
}

export async function clearQueryOptimizationCheckpoint(deps: ProjectStoreDeps): Promise<void> {
  await serializeCheckpointUpdate(() => deps.write({ [CHECKPOINT_KEY]: null }));
}

/** 同じ実行の終了記録だけに、人の判定を反映した確認状況を追記する。 */
export async function updateQueryOptimizationReviewSections(
  projectId: string, runId: string,
  reviewSections: OptimizationReviewSection[],
  deps: ProjectStoreDeps,
  owns: () => boolean = () => true
): Promise<void> {
  await serializeCheckpointUpdate(async () => {
    const checkpoint = await deps.read<QueryOptimizationCheckpoint | null>(CHECKPOINT_KEY);
    if (!owns() || !checkpoint?.completion || checkpoint.projectId !== projectId || checkpoint.runId !== runId) return;
    await deps.write({ [CHECKPOINT_KEY]: { ...checkpoint, completion: { ...checkpoint.completion, reviewSections } } });
  });
}

/**
 * 保留候補の「除外」判断を同じ実行の終了記録へ追記・取り消す。
 * 同じプロジェクトの次の run が、この候補を測定前に却下できるようにする。
 */
export async function updateQueryOptimizationHeldRejections(
  projectId: string, runId: string,
  heldRejections: Record<string, { rejectedAt: string }>,
  deps: ProjectStoreDeps,
  owns: () => boolean = () => true
): Promise<'saved' | 'skipped'> {
  return serializeCheckpointUpdate(async () => {
    const checkpoint = await deps.read<QueryOptimizationCheckpoint | null>(CHECKPOINT_KEY);
    if (!owns() || !checkpoint?.completion || checkpoint.projectId !== projectId || checkpoint.runId !== runId) {
      return 'skipped';
    }
    await deps.write({ [CHECKPOINT_KEY]: { ...checkpoint, heldRejections } });
    return 'saved';
  });
}
