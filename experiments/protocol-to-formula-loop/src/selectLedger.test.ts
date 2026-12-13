/** @jest-environment node */
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FatalRunError } from './openrouterAppProvider';
import { createSelectLedger, readSelectLedger, type Charge } from './selectLedger';

const job = { version: 'v1selast', pmcid: 'PMC1', runIndex: 1 };
const end: Charge = { outcome: 'ok', cost: 0.1, listCost: 0.2, model: null, provider: null,
  promptTokens: 10, completionTokens: 2, cachedTokens: 3, cacheWriteTokens: 1, reasoningTokens: 1 };
const start = { ...job, type: 'start', at: '2026-12-13', id: 'a', reserve: 0.5 };
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'p2f-ledger-'));
  return { root, path: join(root, 'select-ledger.jsonl') };
}

test('待機中と強制終了の予約を含め、上限超過なら追記しない', () => {
  const { root, path } = setup();
  const ledger = createSelectLedger(root, 1);
  ledger.reserve(job, 0.5);
  const finish = ledger.reserve(job, 0.5);
  const before = readFileSync(path, 'utf8');
  expect(() => ledger.reserve(job, 0.1)).toThrow(FatalRunError);
  expect(readFileSync(path, 'utf8')).toBe(before);
  const stop = join(root, 'select-budget-stop.json');
  const saved = readFileSync(stop, 'utf8');
  expect(JSON.parse(saved)).toEqual({ at: expect.any(String), limit: 1, total: 1 });
  finish(end);
  const resumed = createSelectLedger(root, 1);
  expect(resumed.total).toBeCloseTo(0.6);
  expect(() => resumed.reserve(job, 0.5)).toThrow(FatalRunError);
  expect(readFileSync(stop, 'utf8')).toBe(saved);
  expect(resumed.unknownCostCalls).toBe(1);
  expect(readSelectLedger(root)).toMatchObject([{ ...job, unknown: true, cost: 0.5 }, { ...job, unknown: false, cost: 0.1, promptTokens: 10 }]);
});

test.each([true, false])('改行のない末尾を実行役だけが修復し二回追記する（破損 %s）', (broken) => {
  const { root, path } = setup();
  const data = JSON.stringify(start) + '\n' + (broken ? '{"中断":' : JSON.stringify({ ...start, id: 'b' }));
  writeFileSync(path, data);
  expect(readSelectLedger(root)).toHaveLength(broken ? 1 : 2);
  expect(readFileSync(path, 'utf8')).toBe(data);
  const ledger = createSelectLedger(root, 3);
  for (let i = 0; i < 2; i++) ledger.reserve(job, 0.5)(end);
  expect(createSelectLedger(root, 3).total).toBeCloseTo(broken ? 0.7 : 1.2);
});

const ended = { ...end, type: 'end', id: 'a' };
test.each(['{', JSON.stringify(start), JSON.stringify({ ...ended, id: 'b' }), JSON.stringify({ ...ended, cost: -1 }),
  JSON.stringify(ended) + '\n' + JSON.stringify(ended), '{"type":"start","id":"b","reserve":1e999}'])(
  '壊れた行や重複を拒否する: %s', (line) => {
    const { path, root } = setup();
    writeFileSync(path, JSON.stringify(start) + '\n' + line + '\n');
    expect(() => readSelectLedger(root)).toThrow();
  });

test('追記に失敗したら以後も送らない', () => {
  const { root, path } = setup();
  const ledger = createSelectLedger(root, 1);
  mkdirSync(path);
  expect(() => ledger.reserve(job, 0.5)).toThrow(FatalRunError);
  rmdirSync(path);
  expect(() => ledger.reserve(job, 0.5)).toThrow(FatalRunError);
});
