import { appendFileSync, existsSync, readFileSync, truncateSync } from 'node:fs';
import { FatalRunError, type Attempt } from './openrouterAppProvider';

// 2026-12-13 の測定で 1 回の送信の最大は 0.23 ドルだった。その 6 倍ほどを、予約と、費用が分からない送信の見積もりに使う。提供元の単価から求めた上限ではない。
export const UNKNOWN_COST_USD = 1.5;
type Row = Attempt & { at: string; version: string; pmcid: string; runIndex: number };

export function readLedger(path: string, repair = false): Row[] {
  if (!existsSync(path)) return [];
  const data = readFileSync(path);
  const lines = data.toString('utf8').split('\n');
  const tail = lines.pop()!;
  const rows: Row[] = [];
  for (const line of lines) {
    try { rows.push(JSON.parse(line) as Row); }
    catch { throw new Error('費用台帳の途中に壊れた行があります'); }
  }
  if (tail) {
    try { rows.push(JSON.parse(tail) as Row); }
    catch {
      if (repair) truncateSync(path, data.lastIndexOf(10) + 1);
    }
    if (repair && rows.length > lines.length) appendFileSync(path, '\n');
  }
  if (rows.some((row) => !row || (row.cost !== null && (!Number.isFinite(row.cost) || row.cost < 0)))) {
    throw new Error('費用台帳の金額が不正です');
  }
  return rows;
}

export function createCostLedger({ path, limitUsd, unknownCostUsd }: { path: string; limitUsd: number; unknownCostUsd: number }) {
  if (!Number.isFinite(limitUsd) || limitUsd <= 0) throw new FatalRunError('P2F_COST_LIMIT_USD に正の有限数が必要です');
  let total = readLedger(path, true).reduce((sum, row) => sum + (row.cost ?? unknownCostUsd), 0);
  let inFlight = 0;
  let failed = false;
  return {
    get total() { return total; },
    reserve() {
      if (failed) throw new FatalRunError('費用台帳に記録できません');
      if (total + (inFlight + 1) * unknownCostUsd > limitUsd) throw new FatalRunError('費用の上限を超えるため送信できません');
      inFlight++;
    },
    onAttempt(row: Row) {
      inFlight--;
      total += row.cost ?? unknownCostUsd;
      try { appendFileSync(path, JSON.stringify(row) + '\n'); }
      catch {
        failed = true;
        throw new FatalRunError('費用台帳に記録できません');
      }
    },
  };
}
