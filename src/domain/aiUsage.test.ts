import { formulaAiUsage, mergeAiUsage } from './aiUsage';

const empty = { models: [], firstUsedOn: null, lastUsedOn: null };
const known = { models: ['b', 'a'], firstUsedOn: '2026-12-11', lastUsedOn: '2026-12-13' };

test('空の利用は日付が入っていても無視する', () => {
  expect(mergeAiUsage()).toEqual(empty);
  expect(formulaAiUsage({ aiFirstUsedOn: '2026-12-01', aiLastUsedOn: '2026-12-31' })).toEqual(empty);
  expect(mergeAiUsage({ models: [], firstUsedOn: null, lastUsedOn: '2026-12-31' }, known)).toEqual(known);
});

test('モデルを出現順に一意にし、開始日の最小と終了日の最大を取る', () => {
  const other = formulaAiUsage({ modelsUsed: 'a;c;c', model: '旧', aiFirstUsedOn: '2026-12-10', aiLastUsedOn: '2026-12-12' });
  expect(mergeAiUsage(known, other)).toEqual({ ...known, models: ['b', 'a', 'c'], firstUsedOn: '2026-12-10' });
});

test('旧形式のモデルが混じると開始日は不明のまま、終了日は既知の最大を残す', () => {
  const legacy = formulaAiUsage({ model: 'a' });
  expect(legacy).toEqual({ ...empty, models: ['a'] });
  expect(mergeAiUsage(known, legacy)).toEqual({ ...known, firstUsedOn: null });
  expect(mergeAiUsage(legacy, known)).toEqual({ ...known, models: ['a', 'b'], firstUsedOn: null });
});

test('モデル不明の履歴は空の利用と併合しても残り、後から使用したモデルの開始日を不明にする', () => {
  const unknown = { ...empty, unknownHistory: true };
  const checkpoint = mergeAiUsage(unknown, empty);
  expect(checkpoint).toEqual(unknown);
  expect(mergeAiUsage(checkpoint, known)).toEqual({ ...known, firstUsedOn: null });
});
