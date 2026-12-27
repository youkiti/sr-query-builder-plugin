import { createHash } from 'node:crypto';
import { loadReviews, resolveBenchDir, TIERS, type BenchReview } from './bench';
import { casesDir } from './cases';
import { applyEvaluable, loadEvaluable } from './evaluable';
import { splitKey, splitReviews } from './split';

export const TEST_HALF_SALT = 'protocol-to-formula-loop/test-half';
export const TEST_HALF_SEED = 20261005;
export const TEST_SET_SIZE = 124;
export const TEST_HALF_SIZE = 62;
export const TEST_HALF_SHA256: string | null = 'b2eafba35d73e7e7f2dcff66c30cffba5e8fb7b746d7f3ecb054c9057ba37dd4';

export function hidePmcids(text: string): string {
  return text.replace(/PMC\d+/g, 'PMC-');
}

export function selectTestHalf<T extends BenchReview>(reviews: readonly T[], size = TEST_HALF_SIZE, seed = TEST_HALF_SEED) {
  const total = reviews.length;
  if (!Number.isInteger(size) || size < 1 || size > total) throw new Error('抽出件数は試験群の件数以下の正整数が必要です');
  if (new Set(reviews.map(splitKey)).size !== total) throw new Error('分割キーが重複しています');

  const groups = TIERS.map((tier, index) => {
    const rows = reviews.filter((review) => review.tier === tier);
    const product = size * rows.length;
    return { rows, index, count: Math.floor(product / total), remainder: product % total };
  }).sort((a, b) => b.remainder - a.remainder || b.rows.length - a.rows.length || a.index - b.index);
  const extra = size - groups.reduce((sum, group) => sum + group.count, 0);
  const chosen = new Set<T>();
  groups.forEach(({ rows, count }, index) => {
    const ordered = rows.map((review) => ({ review,
      hash: createHash('sha256').update(`${TEST_HALF_SALT}:${seed}:${splitKey(review)}`).digest('hex') }))
      .sort((a, b) => a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0);
    for (const { review } of ordered.slice(0, count + (index < extra ? 1 : 0))) chosen.add(review);
  });

  const selected = reviews.filter((review) => chosen.has(review));
  const rest = reviews.filter((review) => !chosen.has(review));
  if (selected.length !== size || selected.length + rest.length !== total || new Set([...selected, ...rest]).size !== total) {
    throw new Error('試験群の抽出件数または重複に誤りがあります');
  }
  return { selected, rest };
}

export function testHalfSha256(reviews: readonly Pick<BenchReview, 'pmcid'>[]): string {
  return createHash('sha256').update(reviews.map((review) => review.pmcid).sort().join('\n')).digest('hex');
}

export interface TestHalf { total: number; size: number; sha256: string | null }

export function resolveTestHalf<T extends BenchReview>(reviews: readonly T[],
  expected: TestHalf = { total: TEST_SET_SIZE, size: TEST_HALF_SIZE, sha256: TEST_HALF_SHA256 }): T[] {
  if (reviews.length !== expected.total) throw new Error('試験群の件数が一致しません');
  const { selected } = selectTestHalf(reviews, expected.size);
  if (expected.sha256 === null) throw new Error('まだ抽出していません');
  if (testHalfSha256(selected) !== expected.sha256) throw new Error('計画書に固定した抽出と一致しません');
  return selected;
}

function eligibleTestReviews(benchDir: string, output: string) {
  const reviews = loadReviews(benchDir);
  const splits = splitReviews(reviews);
  const records = loadEvaluable(output);
  return reviews.filter((review) => splits.get(review.pmcid) === 'test').map((review) => {
    const record = records.get(review.pmcid);
    if (!record) throw new Error('評価可能性の記録が不足しています');
    return applyEvaluable(review, record);
  }).filter((review) => review.eligible);
}

export function main(benchDir = resolveBenchDir(), output = casesDir()): number {
  let reviews;
  // 読み込み時の例外には個別の識別子が含まれることがある。
  try { reviews = eligibleTestReviews(benchDir, output); }
  catch { throw new Error('試験群または評価可能性の記録を読み込めません'); }
  if (reviews.length !== TEST_SET_SIZE) throw new Error('試験群の件数が一致しません');
  const { selected, rest } = selectTestHalf(reviews);
  const hash = testHalfSha256(selected);
  const status = TEST_HALF_SHA256 === null ? '未記入' : hash === TEST_HALF_SHA256 ? '一致' : '不一致';
  process.stdout.write(`シード: ${TEST_HALF_SEED}\nティア\t試験群\t抽出\t残り\n`);
  for (const tier of TIERS) {
    const counts = [reviews, selected, rest].map((rows) => rows.filter((row) => row.tier === tier).length);
    process.stdout.write(`${tier}\t${counts.join('\t')}\n`);
  }
  process.stdout.write(`計\t${reviews.length}\t${selected.length}\t${rest.length}\n`);
  const fixed = TEST_HALF_SHA256 === null ? status : `${TEST_HALF_SHA256}（${status}）`;
  process.stdout.write(`抽出の sha256: ${hash}\n固定値: ${fixed}\n`);
  return status === '不一致' ? 1 : 0;
}
if (require.main === module) {
  try { process.exitCode = main(); }
  catch (error) { process.stderr.write(`${String(error)}\n`); process.exitCode = 1; }
}
