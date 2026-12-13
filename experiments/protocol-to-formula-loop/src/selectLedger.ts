import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FatalRunError, type Attempt } from './openrouterAppProvider';

export interface Job { version: string; pmcid: string; runIndex: number }
export interface Charge extends Attempt { listCost: number | null; cacheWriteTokens: number }
interface Start extends Job { type: 'start'; id: string; at: string; reserve: number }
interface End extends Charge { type: 'end'; id: string; at: string }
const amount = (value: number) => Number.isFinite(value) && value >= 0;
const ledgerPath = (root: string) => join(root, 'select-ledger.jsonl');

export const budgetStopPath = (root: string) => join(root, 'select-budget-stop.json');

function load(path: string, repair: boolean) {
  const starts = new Map<string, Start>(), ends = new Map<string, End>();
  if (existsSync(path)) {
    const data = readFileSync(path);
    const lines = data.toString('utf8').split('\n');
    const tail = lines.pop()!;
    if (tail) {
      let complete = false;
      try { JSON.parse(tail); complete = true; } catch { /* 最終行だけは書きかけを許す。 */ }
      if (complete) lines.push(tail);
      if (repair) {
        if (complete) appendFileSync(path, '\n');
        else truncateSync(path, data.lastIndexOf(10) + 1);
      }
    }
    for (const line of lines) {
      let row: Start | End;
      try { row = JSON.parse(line); }
      catch { throw new Error('費用台帳の途中に壊れた行があります'); }
      if (!row || typeof row.id !== 'string' || !row.id) throw new Error('費用台帳の識別子が不正です');
      if (row.type === 'start') {
        if (starts.has(row.id)) throw new Error('費用台帳の開始行が重複しています');
        if (!amount(row.reserve)) throw new Error('費用台帳の予約額が不正です');
        if (!row.version || !row.pmcid || !Number.isSafeInteger(row.runIndex) || row.runIndex < 1) throw new Error('費用台帳の開始行が不正です');
        starts.set(row.id, row);
      } else if (row.type === 'end') {
        if (!starts.has(row.id) || ends.has(row.id)) throw new Error('費用台帳の終了行に対応する未終了の開始行がありません');
        if (![row.cost, row.listCost].every((n) => n === null || amount(n))) throw new Error('費用台帳の金額が不正です');
        ends.set(row.id, row);
      } else throw new Error('費用台帳の行の種別が不正です');
    }
  }
  return [...starts.values()].map(({ version, pmcid, runIndex, id, reserve }) => {
    const end = ends.get(id);
    return { version, pmcid, runIndex, id, reserve, cost: end?.cost ?? reserve, unknown: end?.cost == null,
      listCost: end?.listCost ?? null, promptTokens: end?.promptTokens ?? 0, completionTokens: end?.completionTokens ?? 0,
      reasoningTokens: end?.reasoningTokens ?? 0, cachedTokens: end?.cachedTokens ?? 0, cacheWriteTokens: end?.cacheWriteTokens ?? 0 };
  });
}

export const readSelectLedger = (root: string) => load(ledgerPath(root), false);

export function createSelectLedger(root: string, limit: number, now = () => new Date()) {
  if (!Number.isFinite(limit) || limit <= 0) throw new FatalRunError('P2F_COST_LIMIT_USD に正の有限数が必要です');
  const path = ledgerPath(root);
  const rows = load(path, true);
  let total = rows.reduce((sum, row) => sum + row.cost, 0);
  let unknown = rows.filter((row) => row.unknown).length;
  let failed = false, limitReached = false;
  function append(row: Start | End) {
    try {
      if (failed) throw new Error();
      appendFileSync(path, JSON.stringify(row) + '\n');
    } catch {
      failed = true;
      throw new FatalRunError('費用台帳に記録できません');
    }
  }
  return {
    get total() { return total; },
    get unknownCostCalls() { return unknown; },
    get limitReached() { return limitReached; },
    reserve({ version, pmcid, runIndex }: Job, reserve: number) {
      if (failed) throw new FatalRunError('費用台帳に記録できません');
      if (!amount(reserve)) throw new FatalRunError('予約額が不正です');
      if (total + reserve > limit) {
        limitReached = true;
        try {
          writeFileSync(budgetStopPath(root), JSON.stringify({ at: now().toISOString(), limit, total }) + '\n', { flag: 'wx' });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
            failed = true;
            throw new FatalRunError('費用台帳に記録できません');
          }
        }
        throw new FatalRunError('費用の上限を超えるため送信できません');
      }
      const id = randomUUID();
      append({ type: 'start', id, at: now().toISOString(), version, pmcid, runIndex, reserve });
      total += reserve;
      unknown++;
      let ended = false;
      return (charge: Charge) => {
        if (ended || ![charge.cost, charge.listCost].every((n) => n === null || amount(n))) throw new FatalRunError('費用台帳の終了行が不正です');
        append({ type: 'end', id, at: now().toISOString(), ...charge });
        ended = true;
        if (charge.cost !== null) {
          total += charge.cost - reserve;
          unknown--;
        }
      };
    },
  };
}
