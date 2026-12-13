import type { PubmedFormula } from '@/lib/search-formula-md';
import { convertToAllDatabases } from './generateAll';

describe('convertToAllDatabases', () => {
  const formula: PubmedFormula = {
    blocks: [
      { id: '1', expression: '"Diabetes"[Mesh]', isCombination: false },
      { id: '2', expression: 'metformin[tiab]', isCombination: false },
      { id: '3', expression: '#1 AND #2', isCombination: true },
    ],
    combinationExpression: '#1 AND #2',
  };

  test('4 DB 分の変換結果を順番（central/dialog/clinicaltrials/ictrp）で返す', () => {
    const results = convertToAllDatabases(formula);
    expect(results.map((r) => r.targetDb)).toEqual([
      'central',
      'dialog',
      'clinicaltrials',
      'ictrp',
    ]);
  });

  test('近接と入れ子の AND を含む OR の列を 4 DB に変換する', () => {
    const expression = '"Head One"[Mesh] OR "phrase one"[tiab] OR "alpha beta"[tiab:~3] OR "alphas beta"[tiab:~3]'
      + ' OR (("wide one"[tiab] OR wide*[tiab]) AND ("other two"[tiab] OR other*[tiab]))';
    const results = convertToAllDatabases({
      blocks: [{ id: '1', expression, isCombination: false }],
      combinationExpression: '#1',
    });
    expect(results.map((r) => r.convertedFormula.split('\n')[0])).toEqual([
      '#1 [mh "Head One"] OR "phrase one":ti,ab,kw OR ("alpha" NEAR/3 "beta"):ti,ab,kw OR ("alphas" NEAR/3 "beta"):ti,ab,kw'
        + ' OR (("wide one":ti,ab,kw OR wide*:ti,ab,kw) AND ("other two":ti,ab,kw OR other*:ti,ab,kw))',
      'S1 EMB.EXACT.EXPLODE("Head One") OR (TI("phrase one") OR AB("phrase one")) OR TI,AB(alpha N/3 beta) OR TI,AB(alphas N/3 beta)'
        + ' OR (((TI("wide one") OR AB("wide one")) OR (TI(wide*) OR AB(wide*)))'
        + ' AND ((TI("other two") OR AB("other two")) OR (TI(other*) OR AB(other*))))',
      '#1 "Head One" OR "phrase one" OR (alpha AND beta) OR (alphas AND beta) OR (("wide one" OR wide*) AND ("other two" OR other*))',
      '#1 "Head One" OR "phrase one" OR (alpha AND beta) OR (alphas AND beta) OR (("wide one" OR wide) AND ("other two" OR other))',
    ]);
  });

  test('各結果に convertedFormula が入っている', () => {
    for (const r of convertToAllDatabases(formula)) {
      expect(r.convertedFormula.length).toBeGreaterThan(0);
    }
  });
});
