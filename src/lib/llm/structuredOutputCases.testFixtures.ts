import {
  designBlock, designFreewords, designSpecificQuery, expandQueryForRecall, extractProtocol,
  improveBlockExpression, interpretResult, optimizeQuery, pickBoundaryCases, pickSeedCandidates,
  proposeExcessFilters, suggestMesh,
} from '@/features/formula/skills';
import { annotateLostSample } from '@/features/formula/skills/annotateLostSample';
import { buildSelectionPrompt } from '../help-consult/prompt';
import type { LLMProvider } from './LLMProvider';

const researchQuestion = '架空の例。成人の不眠に対して、散歩は通常の生活より睡眠を改善するか。';
const criteria = { researchQuestion, inclusionCriteria: '成人の無作為化比較試験', exclusionCriteria: '小児のみ' };
const article = {
  pmid: '00000000', title: '架空例：成人の睡眠と歩行', year: null,
  abstract: '不眠の成人を歩行群と通常生活群に無作為に分けた。', meshHeadings: ['Walking'],
};
const blocks = [{ id: '1', expression: 'insomnia[tiab]' }, { id: '2', expression: 'walking[tiab]' }];
const conceptSummary = '散歩や歩行';

// 抽出の分岐に使う識別子だけを固定し、送信は渡されたプロバイダに任せる。
function extract(provider: LLMProvider, agent: boolean) {
  return extractProtocol(Object.values(criteria).join('\n'), {
    providerId: agent ? 'anthropic' : 'gemini',
    model: agent ? 'claude-opus-5-6' : 'gemini-3.6-flash',
    chat: provider.chat.bind(provider),
  });
}

export const structuredOutputCases: { name: string; run: (provider: LLMProvider) => Promise<unknown> }[] = [
  { name: 'interpretResult', run: provider => interpretResult({
    finalQuery: blocks.map(block => block.expression).join(' AND '),
    lines: blocks.map(({ id, expression }) => ({ blockId: id, expression })), missedArticles: [article],
  }, provider) },
  { name: 'annotateLostSample', run: provider => annotateLostSample({ criteria, articles: [article] }, provider) },
  { name: 'pickBoundaryCases', run: provider => pickBoundaryCases({ ...criteria, candidates: [article] }, provider) },
  { name: 'filterDesigner', run: provider => proposeExcessFilters({ studyDesign: 'RCT', hitCount: 15000 }, provider) },
  { name: 'optimizeQuery', run: provider => optimizeQuery({
    criteria, maxHits: 2000,
    formula: { blocks: [...blocks.map(block => ({ ...block, isCombination: false })),
      { id: '3', expression: '#1 AND #2', isCombination: true }], combinationExpression: '#1 AND #2' },
    approvedBlocks: blocks.map(({ id }) => ({ id, approvedBlockId: id, label: id === '1' ? '不眠' : '歩行' })),
  }, provider) },
  { name: 'extractProtocol（通常モデル用）', run: provider => extract(provider, false) },
  { name: 'extractProtocol（道具を使うモデル用）', run: provider => extract(provider, true) },
  { name: 'expandQueryForRecall', run: provider => expandQueryForRecall({ researchQuestion, blocks }, provider) },
  { name: 'freewordDesigner', run: provider => designFreewords({
    conceptSummary, freewordRequirements: ['歩行の同義語'], meshSuggestions: [{ descriptor: 'Walking' }],
  }, provider) },
  { name: 'designSpecificQuery', run: provider => designSpecificQuery({ ...criteria, blocks }, provider) },
  { name: 'meshSuggester', run: provider => suggestMesh({
    conceptSummary, meshRequirements: ['歩行'], seedMesh: { seedCount: 0, concepts: [], checkTags: [] },
  }, provider) },
  { name: 'improveBlock', run: provider => improveBlockExpression({
    researchQuestion, currentExpression: 'walking[tiab]', blockLabel: 'Walking',
    blockDescription: conceptSummary, userInstruction: '歩行の同義語を追加してください。',
  }, provider) },
  { name: 'blockDesigner', run: provider => designBlock({
    blockLabel: 'Walking', description: conceptSummary, researchQuestion,
  }, provider) },
  { name: 'pickSeedCandidates', run: provider => pickSeedCandidates({ ...criteria, candidates: [article] }, provider) },
  { name: 'ヘルプ相談の小節選択', run: provider => {
    const { messages, responseSchema } = buildSelectionPrompt([{
      id: 'save', kind: 'section', sectionId: 'query', sectionTitle: '検索式',
      title: '式の保存', when: ['式を保存するとき'], body: '保存ボタンを押します。',
    }], '検索式を保存するには？');
    return provider.chat(messages, { responseSchema });
  } },
];
