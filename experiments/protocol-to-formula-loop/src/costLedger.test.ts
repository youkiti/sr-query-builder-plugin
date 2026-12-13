/** @jest-environment node */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCostLedger } from './costLedger';
import { FatalRunError } from './openrouterAppProvider';

const options = () => ({ path: join(mkdtempSync(join(tmpdir(), 'p2f-cost-')), 'cost-ledger.jsonl'), limitUsd: 1.5, unknownCostUsd: 0.75 });
const row = { at: '2026-01-01', version: 'v1appast', pmcid: 'PMC1', runIndex: 1, cost: null, model: null, provider: null,
  outcome: 'unknown' as const, promptTokens: 0, completionTokens: 0, reasoningTokens: 0, cachedTokens: 0 };

test.each([true, false])('末尾に改行がなくても二回追記できる（末尾の破損 %s）', (broken) => {
  const opts = options();
  const line = JSON.stringify({ ...row, cost: 0.1 });
  writeFileSync(opts.path, line + '\n' + (broken ? '{"途中":' : line));
  const ledger = createCostLedger(opts);
  for (let i = 0; i < 2; i++) {
    ledger.reserve();
    ledger.onAttempt({ ...row, cost: 0.1 });
  }
  expect(readFileSync(opts.path, 'utf8').trim().split('\n')).toEqual(Array(broken ? 3 : 4).fill(line));
  expect(createCostLedger(opts).total).toBeCloseTo(broken ? 0.3 : 0.4);
});

test('途中の破損は読み飛ばさない', () => {
  const opts = options();
  writeFileSync(opts.path, '{\n' + JSON.stringify(row));
  expect(() => createCostLedger(opts)).toThrow('途中');
});

test('並行送信を予約し、不明額は再開時も見積もり、HTTP 失敗は解放する', () => {
  const opts = options(), ledger = createCostLedger(opts);
  ledger.reserve();
  ledger.reserve();
  expect(ledger.reserve).toThrow(FatalRunError);
  ledger.onAttempt({ ...row, outcome: 'http_error', cost: 0 });
  ledger.reserve();
  ledger.onAttempt(row);
  ledger.onAttempt({ ...row, outcome: 'invalid' });
  expect(ledger.total).toBe(1.5);
  expect(createCostLedger(opts).reserve).toThrow(FatalRunError);
});
