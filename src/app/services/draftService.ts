import { usesAgentDraft } from '@/lib/llm/modelRegistry';
import { getExtensionVersion } from '@/utils/extensionVersion';
import type { AppStore, ProtocolDraft, BlocksDraft } from '../store';
import type { MeshResolution } from '@/lib/ncbi/mesh';
import { blockTermCount, buildMeshTag, meshDescriptor, needsParentheses } from '@/features/formula/assembleFormulaMd';
import {
  assembleFormulaMd,
  buildBlockExpression,
  appendFormulaVersion,
  type AssembledFormula,
  type BlockOutputs,
} from '@/features/formula';
import {
  designBlock,
  buildFiltersFromSelection,
  getDefaultSelectedFilterIds,
  explainDefaultFilterSelection,
  designFreewords,
  suggestMesh,
  type BlockSkeleton,
  type FilterDesignerResult,
  type FreewordSuggestion,
  type MeshSuggestion,
  type SeedSample,
} from '@/features/formula/skills';
import { isSeedEligibleForValidation } from '@/domain/seedPaper';
import { listSeedPapers } from '@/features/seeds';
import { summarizeSeedMesh, type MeshForSeed, type SeedMeshSummary } from '@/features/validation';
import type { GoogleApiDeps } from '@/lib/google';
import { efetchArticles, type EfetchArticle, type EutilsDeps } from '@/lib/ncbi';
import { nowIso } from '@/utils/iso8601';
import { newUuid } from '@/utils/uuid';
import type { LlmProviderFactory } from './llmProviderService';
import { runAgentDraft } from '@/features/formula/agentDraft/runAgentDraft';
import type { AgentDraftDeps } from '@/features/formula/agentDraft/tools';
import { parsePubmedFormulaMd } from '@/lib/search-formula-md';

/**
 * ブロック承認後に走る「検索式ドラフト生成」サービス。
 *
 * 1. ブロックごとに block-designer → mesh-suggester → freeword-designer を逐次実行
 * 2. filter-designer は決定論的（LLM 不要）
 * 3. assembleFormulaMd で markdown を生成
 * 4. FormulaVersions タブに 1 行追記し、store.currentFormulaVersionId を更新
 *
 * 各 LLM 呼び出しは LlmProviderFactory から purpose 付きプロバイダを取り、
 * withLogging が LLMApiLog を別途記録する。各ステップの進捗は onProgress callback で通知する。
 */

export interface DraftProgress {
  /** 現在の処理ステップ（UI 表示用） */
  step:
    | 'agent'
    | 'block-designer'
    | 'mesh-suggester'
    | 'freeword-designer'
    | 'line-hits'
    | 'filter-designer'
    | 'assemble'
    | 'save'
    | 'done';
  /** 処理中のユーザーブロック index（0〜N-1）。filter-designer / assemble / save / done では未使用 */
  blockIndex?: number;
  /** ユーザーブロックの総数 */
  blockCount: number;
  agent?: {
    modelCalls: number;
    measurements: number;
    maxMeasurements: number;
    submissions: number;
    maxSubmissions: number;
    lastCommand: 'write_formula' | 'check' | 'count' | 'mesh' | 'submit' | null;
    lastExitCode: number | null;
  };
}

/**
 * 生成途中に計測した 1 概念ブロックのヒット数（line_hits の前倒し実行）。
 * 「ブロックが出来上がるごとに検索」を実現するためのもので、view のライブ表示と、
 * 完成後の検証（runValidation）での再 esearch 省略の両方に使う。
 */
export interface DraftBlockHit {
  /** ユーザーブロック index（0〜N-1） */
  blockIndex: number;
  /** 検索式上のブロック id（`#N` の N）。概念ブロックは String(blockIndex + 1) */
  blockId: string;
  /** ブロック名（blocksDraft.blockLabel） */
  blockLabel: string;
  /** 組み立てたブロック式（そのまま esearch に投げた文字列） */
  expression: string;
  /** ヒット数。計測前 / エラー時は null */
  hitCount: number | null;
  /** 計測エラー時のメッセージ。成功時は null */
  error: string | null;
}

export interface DraftServiceDeps {
  google: GoogleApiDeps;
  store: AppStore;
  /** seed 論文の MeSH を NCBI efetch で取得するための E-utilities deps */
  eutils: EutilsDeps;
  /** skill 呼び出しに使う LLM プロバイダファクトリ */
  llmFactory: LlmProviderFactory;
  /** 進捗通知 callback（UI が prog バーを進める用） */
  onProgress?: (progress: DraftProgress) => void;
  /**
   * ブロック式のヒット数を計測する（esearch count）。注入された場合のみ、
   * 各概念ブロックが出来上がった直後に呼んで line_hits を前倒し計測する。
   * draftService 自身は NCBI を直接叩かず、配線側（bootstrap）が esearch を渡す。
   */
  countBlockHits?: (expression: string) => Promise<number>;
  resolveMeshDescriptors?: (descriptors: string[]) => Promise<Map<string, MeshResolution>>;
  fetchMeshTreeNumbers?: AgentDraftDeps['meshTrees'];
  /** 1 ブロックの計測が確定するたびに呼ぶ（view のライブ表示更新用） */
  onBlockCounted?: (hit: DraftBlockHit) => void;
  /** テスト時に差し替え可能な UUID / 時刻 */
  newUuid?: () => string;
  now?: () => string;
}

export interface DraftGeneration {
  agentNote?: string;
  formula: AssembledFormula['formula'];
  markdown: string;
  filter: FilterDesignerResult;
  filterNotice: string | null;
  parenthesizedTerms: { blockIndex: number; blockId: string; blockLabel: string; term: string }[];
  blockSkeletons: BlockSkeleton[];
  meshSuggestions: MeshSuggestion[][];
  removedMeshHeadings: { blockIndex: number; blockId: string; blockLabel: string; descriptor: string }[];
  replacedMeshHeadings: { blockIndex: number; blockId: string; blockLabel: string; from: string; to: string[] }[];
  freewordSuggestions: FreewordSuggestion[][];
  /** 生成途中に計測した概念ブロックごとのヒット数。countBlockHits 未注入なら空配列 */
  blockHits: DraftBlockHit[];
}

/** 保存時にだけ版 ID を付与する。 */
export interface DraftResult extends DraftGeneration {
  versionId: string;
}

/** 保存先やストアを持たない生成入力。シード文脈は呼び出し側で固定する。 */
export interface DraftGenerationInput {
  protocol: ProtocolDraft;
  blocks: BlocksDraft;
  seedContext: SeedContext;
  targetHits?: number;
}

/** LLM と計測・進捗の副作用は注入元が管理する。保存なし用途ではロガーなしの LLM を渡す。 */
export type DraftGenerationDeps = Pick<
  DraftServiceDeps, 'llmFactory' | 'onProgress' | 'countBlockHits' | 'onBlockCounted' | 'resolveMeshDescriptors' | 'fetchMeshTreeNumbers'
>;

export interface DraftGenerationOptions {
  targetHits?: number;
}

const noopProgress: (p: DraftProgress) => void = () => undefined;

/**
 * 検索式ドラフトを生成して Sheets に保存し、store の currentFormulaVersionId を更新する。
 * @throws 先にプロジェクト選択・プロトコル入力・ブロック承認が済んでいないときは明示的なエラー
 */
export async function generateDraft(deps: DraftServiceDeps, options: DraftGenerationOptions = {}): Promise<DraftResult> {
  const state = deps.store.getState();
  if (state.project === null) {
    throw new Error('プロジェクトが選択されていません');
  }
  if (state.protocolDraft === null) {
    throw new Error('protocolDraft が未設定です。プロトコル入力を先に行ってください');
  }
  if (state.blocksDraft === null || state.blocksDraft.blocks.length === 0) {
    throw new Error('blocksDraft が未設定です。ブロック承認を先に行ってください');
  }
  const project = state.project;
  const protocol = state.protocolDraft;
  const blocks = state.blocksDraft;
  const notifyProgress = deps.onProgress ?? noopProgress;

  const blockCount = blocks.blocks.length;
  const seedContext = await collectSeedContext(project.spreadsheetId, deps);
  const generated = await generateDraftFormula({ protocol, blocks, seedContext, targetHits: options.targetHits }, deps);

  notifyProgress({ step: 'save', blockCount });
  const versionId = (deps.newUuid ?? newUuid)();
  const createdAt = (deps.now ?? nowIso)();
  // 生成に実際に使ったモデル ID を版に記録する（export 画面の Methods 文案用）
  const model = deps.llmFactory.model;
  const dates = deps.llmFactory.usedOn?.();
  await appendFormulaVersion(
    project.spreadsheetId,
    {
      versionId,
      parentVersionId: state.currentFormulaVersionId,
      protocolVersion: state.currentProtocolVersion ?? 0,
      protocolSnapshotRef: protocol.rawTextRef ?? protocol.rawTextInline ?? '',
      formulaMd: generated.markdown,
      createdBy: 'ai_draft',
      createdAt,
      note: [
        generated.agentNote,
        generated.removedMeshHeadings.length > 0
          ? `MeSH 辞書に無い見出しを外しました: ${generated.removedMeshHeadings.map((item) => `#${item.blockId} ${item.descriptor}`).join('、')}` : '',
        generated.replacedMeshHeadings.length > 0
          ? `MeSH の同義語を正式な見出しに置き換えました: ${generated.replacedMeshHeadings.map((item) => `#${item.blockId} ${item.from} → ${item.to.join('、')}`).join('、')}` : '',
        generated.filterNotice,
        generated.parenthesizedTerms.length > 0
          ? `検索語の中の AND / OR を括弧で囲みました: ${generated.parenthesizedTerms.map((item) => `#${item.blockId} ${item.blockLabel}: (${item.term})`).join('、')}` : '',
      ].filter(Boolean).join('／').slice(0, generated.agentNote ? 500 : undefined) || null,
      model,
      modelsUsed: model,
      aiFirstUsedOn: dates?.first ?? null,
      aiLastUsedOn: dates?.last ?? null,
      appVersion: getExtensionVersion(),
      savedBy: deps.llmFactory.executedBy ?? null,
    },
    deps.google
  );

  deps.store.setState((s) => ({
    ...s,
    currentFormulaVersionId: versionId,
    currentFormulaMarkdown: generated.markdown,
    currentFormulaModel: model,
    currentFormulaModelsUsed: model,
    currentFormulaAiFirstUsedOn: dates?.first ?? null,
    currentFormulaAiLastUsedOn: dates?.last ?? null,
    currentFormulaAppVersion: getExtensionVersion(),
    currentFormulaCreatedBy: 'ai_draft',
  }));

  notifyProgress({ step: 'done', blockCount });
  return { versionId, ...generated };
}

/** 検索式を生成する。Sheets / Drive への書き込みや store 更新、版の採番は行わない。 */
export async function generateDraftFormula(
  input: DraftGenerationInput,
  deps: DraftGenerationDeps
): Promise<DraftGeneration> {
  if (usesAgentDraft(deps.llmFactory.providerId, deps.llmFactory.model)) return generateAgentDraftFormula(input, deps);
  const { protocol, blocks, seedContext } = input;
  if (blocks.blocks.length === 0) {
    throw new Error('blocksDraft が未設定です。ブロック承認を先に行ってください');
  }
  const notifyProgress = deps.onProgress ?? noopProgress;
  const blockCount = blocks.blocks.length;
  const skeletons: BlockSkeleton[] = [];
  const meshes: MeshSuggestion[][] = [];
  const freewords: FreewordSuggestion[][] = [];
  const blockHits: DraftBlockHit[] = [];
  const removedMeshHeadings: DraftGeneration['removedMeshHeadings'] = [];
  const replacedMeshHeadings: DraftGeneration['replacedMeshHeadings'] = [];
  const parenthesizedTerms: DraftGeneration['parenthesizedTerms'] = [];

  for (let i = 0; i < blockCount; i += 1) {
    const block = blocks.blocks[i];
    /* istanbul ignore if -- index は blockCount 範囲内 */
    if (!block) {
      continue;
    }
    notifyProgress({ step: 'block-designer', blockIndex: i, blockCount });
    const skeleton = await designBlock(
      {
        blockLabel: block.blockLabel,
        description: block.description,
        researchQuestion: protocol.researchQuestion,
        seedTitles: seedContext.titles,
        targetHits: input.targetHits,
      },
      deps.llmFactory.forPurpose('draft_block')
    );
    skeletons.push(skeleton);

    notifyProgress({ step: 'mesh-suggester', blockIndex: i, blockCount });
    let mesh = await suggestMesh(
      {
        conceptSummary: skeleton.conceptSummary,
        meshRequirements: skeleton.meshRequirements,
        seedMesh: seedContext.meshSummary,
      },
      deps.llmFactory.forPurpose('suggest_mesh')
    );
    if (deps.resolveMeshDescriptors) {
      const descriptors = mesh.map((candidate) => {
        const descriptor = meshDescriptor(candidate);
        const slash = descriptor.indexOf('/');
        const heading = descriptor.slice(0, slash).trim();
        const subheading = descriptor.slice(slash + 1).trim();
        return slash >= 0 && heading && subheading
          ? { candidate, descriptor, heading, subheading }
          : { candidate, descriptor, heading: descriptor, subheading: '' };
      });
      const resolutions = await deps.resolveMeshDescriptors([...new Set(descriptors.map((item) => item.heading).filter(Boolean))]);
      const seen = new Set<string>();
      mesh = descriptors.flatMap(({ candidate, descriptor, heading, subheading }) => {
        const resolution = resolutions.get(heading);
        const blockRef = { blockIndex: i, blockId: String(i + 1), blockLabel: block.blockLabel };
        if (resolution?.status === 'missing') {
          removedMeshHeadings.push({ ...blockRef, descriptor });
          return [];
        }
        let candidates = [candidate];
        if (resolution?.status === 'resolved') {
          const resolvedDescriptors = resolution.headings.map((h) => subheading ? `${h}/${subheading}` : h);
          if (resolution.headings.some((h) => h.toLowerCase() !== heading.toLowerCase())) {
            replacedMeshHeadings.push({ ...blockRef, from: descriptor, to: resolvedDescriptors });
          }
          candidates = resolvedDescriptors.map((resolvedDescriptor) => ({ ...candidate, descriptor: resolvedDescriptor,
            tagSyntax: buildMeshTag({ descriptor: resolvedDescriptor, tagSyntax: candidate.tagSyntax }) }));
        }
        return candidates.filter((item) => {
          const key = buildMeshTag(item).toLowerCase();
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
      });
    }
    meshes.push(mesh);

    notifyProgress({ step: 'freeword-designer', blockIndex: i, blockCount });
    const meshSuggestionsRef: Array<{ descriptor: string }> = [];
    for (const m of mesh) {
      meshSuggestionsRef.push({ descriptor: m.descriptor });
    }
    const fw = await designFreewords(
      {
        conceptSummary: skeleton.conceptSummary,
        freewordRequirements: skeleton.freewordRequirements,
        meshSuggestions: meshSuggestionsRef,
        seedSamples: seedContext.samples,
      },
      deps.llmFactory.forPurpose('expand_freeword')
    );
    freewords.push(fw);
    if (blockTermCount({ skeleton, mesh, freewords: fw }) > 1) {
      for (const freeword of fw) {
        const term = freeword.query.trim();
        if (needsParentheses(term)) {
          parenthesizedTerms.push({ blockIndex: i, blockId: String(i + 1), blockLabel: block.blockLabel, term });
        }
      }
    }

    // ブロックが出来上がった瞬間に単体ヒット数を計測する（line_hits の前倒し）。
    // countBlockHits が注入されていない（テスト等）場合はスキップする。
    if (deps.countBlockHits) {
      const expression = buildBlockExpression({ skeleton, mesh, freewords: fw });
      notifyProgress({ step: 'line-hits', blockIndex: i, blockCount });
      let hit: DraftBlockHit = {
        blockIndex: i,
        blockId: String(i + 1),
        blockLabel: block.blockLabel,
        expression,
        hitCount: null,
        error: null,
      };
      try {
        hit = { ...hit, hitCount: await deps.countBlockHits(expression) };
      } catch (err) {
        hit = { ...hit, error: err instanceof Error ? err.message : String(err) };
      }
      blockHits.push(hit);
      deps.onBlockCounted?.(hit);
    }
  }

  notifyProgress({ step: 'filter-designer', blockCount });
  const filter = buildFiltersFromSelection(
    blocks.selectedFilterIds ?? getDefaultSelectedFilterIds(protocol.studyDesign)
  );
  const filterNotice = blocks.selectedFilterIds === undefined
    ? explainDefaultFilterSelection(protocol.studyDesign).rctSkippedReason : null;

  notifyProgress({ step: 'assemble', blockCount });
  // skeletons / meshes / freewords は同ループで同じ順序に push しているので常に同じ長さ
  const blockOutputs: BlockOutputs[] = [];
  for (let i = 0; i < skeletons.length; i += 1) {
    blockOutputs.push({
      skeleton: skeletons[i] as BlockSkeleton,
      mesh: meshes[i] as MeshSuggestion[],
      freewords: freewords[i] as FreewordSuggestion[],
    });
  }
  const assembled = assembleFormulaMd({
    baseCombinationExpression: blocks.combinationExpression,
    blocks: blockOutputs,
    filterResult: filter,
  });

  return {
    formula: assembled.formula,
    markdown: assembled.markdown,
    filter,
    filterNotice,
    parenthesizedTerms,
    blockSkeletons: skeletons,
    meshSuggestions: meshes,
    freewordSuggestions: freewords,
    blockHits,
    removedMeshHeadings,
    replacedMeshHeadings,
  };
}

/** 道具を使う初期式生成では seedContext と targetHits を使わず、承認済みの構造から作る。 */
async function generateAgentDraftFormula(input: DraftGenerationInput, deps: DraftGenerationDeps): Promise<DraftGeneration> {
  const { protocol, blocks } = input;
  const blockCount = blocks.blocks.length;
  if (!blockCount) throw new Error('blocksDraft が未設定です。ブロック承認を先に行ってください');
  const { countBlockHits, resolveMeshDescriptors, fetchMeshTreeNumbers } = deps;
  const missing = [!countBlockHits && 'countBlockHits', !resolveMeshDescriptors && 'resolveMeshDescriptors',
    !fetchMeshTreeNumbers && 'fetchMeshTreeNumbers'].filter(Boolean);
  if (!countBlockHits || !resolveMeshDescriptors || !fetchMeshTreeNumbers) {
    throw new Error(`検索式の生成に必要な依存が未設定です: ${missing.join('、')}`);
  }
  const filter = buildFiltersFromSelection(
    blocks.selectedFilterIds ?? getDefaultSelectedFilterIds(protocol.studyDesign)
  );
  const filterNotice = blocks.selectedFilterIds === undefined
    ? explainDefaultFilterSelection(protocol.studyDesign).rctSkippedReason : null;
  const blockSkeletons = blocks.blocks.map(() => ({ conceptSummary: '', meshRequirements: [], freewordRequirements: [], rationale: '' }));
  const combinationExpression = assembleFormulaMd({
    baseCombinationExpression: blocks.combinationExpression,
    blocks: blockSkeletons.map((skeleton) => ({ skeleton, mesh: [], freewords: [] })),
    filterResult: filter,
  }).formula.combinationExpression!;
  const maxMeasurements = 20;
  const maxSubmissions = 4;
  const notify = (agent: NonNullable<DraftProgress['agent']>): void => deps.onProgress?.({ step: 'agent', blockCount, agent });
  notify({ modelCalls: 0, measurements: 0, submissions: 0, maxMeasurements, maxSubmissions, lastCommand: null, lastExitCode: null });
  const result = await runAgentDraft({
    provider: deps.llmFactory.forPurpose('draft_agent'), protocol,
    blocks: blocks.blocks.map((block, index) => ({ id: String(index + 1), name: block.blockLabel, description: block.description })),
    filters: filter.filters, combinationExpression, maxMeasurements, maxSubmissions,
    deps: { count: countBlockHits, resolveMesh: (term) => resolveMeshDescriptors([term]), meshTrees: fetchMeshTreeNumbers },
    onStep: (step) => notify({ modelCalls: step.modelCalls, measurements: step.measurements, submissions: step.submissions,
      maxMeasurements, maxSubmissions, lastCommand: step.type === 'write_formula' ? 'write_formula' : step.command, lastExitCode: step.exitCode }),
  });
  if (!result.submission) {
    throw new Error(`AI が検索式を提出できませんでした（モデルの呼び出し ${result.modelCalls} 回、測定 ${result.measurements} 回、提出の試行 ${result.submissions} 回）`);
  }
  const markdown = result.submission.md;
  return { agentNote: [`agent_draft: status=${result.status}`, result.note ? `note=${result.note}` : '',
    result.finalReport ? `finalReport=${result.finalReport}` : ''].filter(Boolean).join('; ').slice(0, 500),
    markdown, formula: parsePubmedFormulaMd(markdown), filter, filterNotice, blockSkeletons,
    meshSuggestions: blocks.blocks.map(() => []), freewordSuggestions: blocks.blocks.map(() => []),
    parenthesizedTerms: [], removedMeshHeadings: [], replacedMeshHeadings: [], blockHits: [] };
}

/** ドラフト生成の各 skill へ渡す seed 論文コンテクスト。 */
export interface SeedContext {
  /** block-designer 用のタイトル一覧（先頭 MAX_SEED_TITLES 件） */
  titles: string[];
  /** freeword-designer 用のタイトル/抄録サンプル（先頭 MAX_SEED_SAMPLES 件） */
  samples: SeedSample[];
  /** mesh-suggester 用の MeSH 要約（カバレッジ・MajorTopic・qualifier） */
  meshSummary: SeedMeshSummary;
}

/** block-designer に渡すタイトル数の上限。 */
const MAX_SEED_TITLES = 30;
/** freeword-designer に渡す抄録付きサンプル数の上限（トークン節約）。 */
const MAX_SEED_SAMPLES = 10;

const EMPTY_SEED_CONTEXT: SeedContext = {
  titles: [],
  samples: [],
  meshSummary: { seedCount: 0, concepts: [], checkTags: [] },
};

/**
 * efetch 済みの記事一覧から、各 skill に渡すタイトル・抄録・MeSH 要約を組み立てる純粋関数。
 * 取得の成否（0 件・efetch 失敗）は呼び出し側（collectSeedContext / ハーネス）の責務とし、
 * ここでは articles をそのまま集計するだけにする（拡張本体とベンチハーネスで共有するため）。
 */
export function buildSeedContext(articles: EfetchArticle[]): SeedContext {
  if (articles.length === 0) {
    return EMPTY_SEED_CONTEXT;
  }
  const titles = articles
    .map((a) => a.title?.trim())
    .filter((t): t is string => Boolean(t))
    .slice(0, MAX_SEED_TITLES);
  const samples: SeedSample[] = articles
    .slice(0, MAX_SEED_SAMPLES)
    .map((a) => ({ title: a.title, abstract: a.abstract }));
  const meshRecords: MeshForSeed[] = articles.map((a) => ({
    pmid: a.pmid,
    title: a.title,
    meshHeadings: a.meshHeadings,
    meshDetails: a.meshDetails,
  }));
  const meshSummary = summarizeSeedMesh(meshRecords, articles.length);
  return { titles, samples, meshSummary };
}

/**
 * 適格 seed 論文（isSeedEligibleForValidation）を NCBI efetch で 1 回だけ引き、
 * 各 skill に渡すタイトル・抄録・MeSH 要約をまとめて返す（requirements.md §4.4）。
 *
 * seed 0 件や efetch 失敗時はドラフト生成を止めず、空のコンテクストで続行する
 * （取得失敗は警告ログ程度に留める）。
 */
async function collectSeedContext(
  spreadsheetId: string,
  deps: DraftServiceDeps
): Promise<SeedContext> {
  try {
    const seeds = await listSeedPapers(spreadsheetId, deps.google);
    const eligiblePmids = seeds
      .filter((seed) => isSeedEligibleForValidation(seed))
      .map((seed) => seed.pmid)
      .filter((pmid): pmid is string => pmid !== null);
    if (eligiblePmids.length === 0) {
      return EMPTY_SEED_CONTEXT;
    }
    const articles = await efetchArticles(eligiblePmids, deps.eutils);
    return buildSeedContext(articles);
  } catch (err) {
    // seed コンテクスト取得に失敗してもドラフト生成は継続する（seed なし扱い）。
    console.warn('[draft] seed 論文のコンテクスト取得に失敗したため空で続行します', err);
    return EMPTY_SEED_CONTEXT;
  }
}

