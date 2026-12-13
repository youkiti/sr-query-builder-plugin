import { test, expect } from '@playwright/test';
import { SHEET_HEADERS } from '../../src/domain/sheetsSchema';
import { injectAppStub } from './fixtures/appStub';
import { fullStateScenario, FULL_APP_STATE, FULL_BLOCKS_DRAFT } from './fixtures/scenarios/fullState';
import {
  registerSheetsStub, registerDriveStub, registerMeshRdfStub, registerNcbiStub, registerOpenRouterStub,
} from './fixtures/apiStubs';

test('Qwen4 で検索式がない状態から道具で初期式を作り、自動調整の最終レビューに表示する', async ({ page }) => {
  test.setTimeout(90_000);
  const model = 'qwen/qwen4-35b-a3b';
  await registerSheetsStub(page, { tabs: {
    FormulaVersions: [[...SHEET_HEADERS.FormulaVersions]],
    SeedPapers: [[...SHEET_HEADERS.SeedPapers]],
    LLMApiLog: [[...SHEET_HEADERS.LLMApiLog]],
  } });
  await registerDriveStub(page);
  await registerMeshRdfStub(page);
  await registerNcbiStub(page, { esearch: (url) => {
    const term = new URL(url).searchParams.get('term') ?? '';
    if (term.includes(') NOT (')) return { count: '0', idlist: [] };
    return { count: '50', idlist: [] };
  } });
  const content = '## PubMed/MEDLINE\n\n```\n#1 "hypoxemia"[tiab]\n#2 "ECMO"[tiab]\n```';
  const calls = [
    { name: 'write_formula', arguments: JSON.stringify({ content }) },
    ...['check', 'count', 'submit'].map((command) => ({ name: 'tool', arguments: JSON.stringify({ command }) })),
  ];
  const requests = await registerOpenRouterStub(page, (body) => {
    if (body.tools) {
      const index = body.messages.filter((message) => message.role === 'tool').length;
      const fn = calls[index];
      return fn ? { content: null, tool_calls: [{ id: 'call_' + index, type: 'function', function: fn }] }
        : { content: '検索式を提出しました。' };
    }
    if (JSON.stringify(body.response_format ?? {}).includes('finish_kind')) {
      return { content: JSON.stringify({ action: 'finish', finish_kind: 'no_change_needed',
        rationale: '変更は不要です。', measurement_ids: [], mesh_requests: [], trial_detail_ids: [],
        target_block_id: '', proposed_expression: '', added_terms: [], removed_terms: [], replaced_terms: [] }) };
    }
    return { content: JSON.stringify({ blocks: [] }) };
  });
  await injectAppStub(page, fullStateScenario({
    preloadedState: { ...FULL_APP_STATE, blocksDraft: { ...FULL_BLOCKS_DRAFT, selectedFilterIds: [] },
      currentFormulaMarkdown: null, currentFormulaVersionId: null, currentFormulaModel: null },
    extraStorage: { 'apiKeys.openrouter': 'dummy', 'llm.selectedModel': model },
  }));
  await page.goto('/app/app.html#/draft');
  await page.locator('.optimization__start').click();
  const formula = page.locator('.optimization__final-formula');
  await expect(formula).toBeVisible({ timeout: 60_000 });
  await expect(formula).toContainText('"hypoxemia"[tiab]');
  for (const body of requests) {
    expect(body).toMatchObject({ model, provider: { only: ['featherless/bf16'], allow_fallbacks: false },
      reasoning: { effort: 'medium' } });
  }
  const turns = requests.filter((body) => body.tools);
  expect(turns).toHaveLength(5);
  expect(turns[0]!.tools).toMatchObject([
    { type: 'function', function: { name: 'write_formula', parameters: { required: ['content'] } } },
    { type: 'function', function: { name: 'tool', parameters: { required: ['command'],
      properties: { command: { enum: ['check', 'count', 'mesh', 'submit'] } } } } },
  ]);
  expect(turns[4]!.messages.filter((m) => m.role === 'tool')).toEqual(
    ['書きました', '検査に通りました', '全体: 50 件', '提出 1 を受け付けました'].map((text, i) => ({
      role: 'tool', tool_call_id: 'call_' + i, content: expect.stringContaining(text),
    }))
  );
  expect(requests.some((body) => JSON.stringify(body.response_format ?? {}).includes('finish_kind'))).toBe(true);
});
