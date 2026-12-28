/**
 * #/draft 画面スモーク（Tier 2 + Tier 3 a11y）。
 * docs/ui-deep-test-plan.md Phase B。
 */

import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { injectAppStub } from './fixtures/appStub';
import { fullStateScenario, FULL_APP_STATE } from './fixtures/scenarios/fullState';

const APP_URL = '/app/app.html#/draft';

test('English draft shows the auto-tuning heading and start action', async ({ page }) => {
  await injectAppStub(page, fullStateScenario({ extraStorage: { uiLanguage: 'en' } }));
  await page.goto(APP_URL);
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.locator('.optimization__setup h3')).toHaveText('Auto-tuning the search formula');
  await expect(page.locator('.optimization__start')).toHaveText('Create and auto-tune the formula');
});

test.describe('app-draft (#/draft)', () => {
  test('既存 formula 無し: .draft__generate は出ず、主操作は自動調整ボタンのみ', async ({ page }) => {
    await injectAppStub(
      page,
      fullStateScenario({
        preloadedState: {
          ...(await import('./fixtures/scenarios/fullState')).FULL_APP_STATE,
          currentFormulaVersionId: null,
          currentFormulaMarkdown: null,
        },
      })
    );
    await page.goto(APP_URL);

    // currentFormulaVersionId が null かつ blocks 承認済みなので /draft は通る
    // 主操作は自動調整カードの .optimization__start に一本化。
    // 現式が無いので補助操作行（.draft__generate）自体が描画されない。
    await expect(page.locator('.draft__generate')).toHaveCount(0);
    await expect(page.locator('.draft__actions--secondary')).toHaveCount(0);
    const startBtn = page.locator('.optimization__start');
    await expect(startBtn).toBeVisible();
    await expect(startBtn).toHaveText('検索式を作成・自動調整する');
    // 既存 formula の <pre> は出ない
    await expect(page.locator('.draft__formula')).toHaveCount(0);
  });

  test('既存 formula 有り: 補助操作行の「最初から作り直す」ボタンと pre が両方出る', async ({ page }) => {
    await injectAppStub(page, fullStateScenario());
    await page.goto(APP_URL);

    const btn = page.locator('.draft__generate');
    await expect(btn).toHaveText('最初から作り直す');
    // 補助操作行は自動調整カード（.optimization__setup）の直後に出る
    const setup = page.locator('.optimization__setup');
    await expect(setup).toBeVisible();
    await expect(page.locator('.draft__actions--secondary')).toBeVisible();
    await expect(page.locator('.draft__formula')).toBeVisible();
    await expect(page.locator('.draft__formula')).toContainText('ARDS');
  });

  test('draftRun=running 中: ボタン無効 + 進捗と経過時間が出る', async ({ page }) => {
    await injectAppStub(
      page,
      fullStateScenario({
        preloadedState: {
          ...FULL_APP_STATE,
          draftRun: {
            status: 'running',
            phase: 'generating',
            progressLabel: 'MeSH を提案中（ブロック 1/2）',
            startedAtMs: Date.now() - 65_000,
            error: null,
            removedMeshHeadings: [], replacedMeshHeadings: [], blockHits: [],
          },
        },
      })
    );
    await page.goto(APP_URL);

    const btn = page.locator('.draft__generate');
    await expect(btn).toBeDisabled();
    await expect(btn).toHaveText('実行中…');
    const status = page.locator('.draft__status');
    await expect(status).toContainText('MeSH を提案中（ブロック 1/2）');
    await expect(status).toContainText('経過 1分');
    // 1 秒ごとの ticker で経過表示が更新される
    const initial = await status.textContent();
    await expect
      .poll(async () => status.textContent(), { timeout: 5_000 })
      .not.toBe(initial);
  });

  test('draftRun=error: エラーボックスが見える状態で表示される', async ({ page }) => {
    await injectAppStub(
      page,
      fullStateScenario({
        preloadedState: {
          ...FULL_APP_STATE,
          draftRun: {
            status: 'error',
            phase: 'generating',
            progressLabel: '',
            startedAtMs: Date.now() - 10_000,
            error: 'Gemini API failed: HTTP 503',
            removedMeshHeadings: [], replacedMeshHeadings: [], blockHits: [],
          },
        },
      })
    );
    await page.goto(APP_URL);

    const errorBox = page.locator('.draft__error');
    await expect(errorBox).toBeVisible();
    await expect(errorBox).toContainText('生成に失敗しました');
    await expect(errorBox).toContainText('HTTP 503');
    // 失敗後は再試行できる
    await expect(page.locator('.draft__generate')).toBeEnabled();
  });

  test('a11y: axe violation zero', async ({ page }) => {
    await injectAppStub(page, fullStateScenario());
    await page.goto(APP_URL);
    await expect(page.locator('.draft__generate')).toBeVisible();
    const result = await new AxeBuilder({ page }).disableRules(['color-contrast']).analyze();
    expect(result.violations, JSON.stringify(result.violations, null, 2)).toEqual([]);
  });
});

test.describe('#/draft 再検証・破棄確認の入口（issue #40）', () => {
  test('検証成功後（エラー無し）でも「検証のみ再実行」ボタンが常に出る（症状 A）', async ({ page }) => {
    await injectAppStub(page, fullStateScenario());
    await page.goto(APP_URL);

    await expect(page.locator('.draft__generate')).toBeVisible();
    await expect(page.locator('.draft__revalidate')).toBeVisible();
  });

  test('手編集版（user_edit）で再生成を押すと破棄確認が出て、「やめる」で式は変わらない（症状 B）', async ({
    page,
  }) => {
    await injectAppStub(
      page,
      fullStateScenario({
        preloadedState: { ...FULL_APP_STATE, currentFormulaCreatedBy: 'user_edit' },
      })
    );
    await page.goto(APP_URL);

    const confirm = page.locator('.draft__discard-confirm');
    await expect(confirm).toBeHidden();
    await page.locator('.draft__generate').click();
    await expect(confirm).toBeVisible();
    await expect(confirm).toContainText('破棄');
    await expect(confirm).toContainText(String(FULL_APP_STATE.currentFormulaVersionId));
    // 経路を特定しない文言であること（#/edit を名指ししない。レビュー指摘対応）
    await expect(confirm).not.toContainText('#/edit');
    // window.confirm が提供していたフォーカス移動を自前で用意している
    // （レビュー指摘対応: キーボード / スクリーンリーダー利用者への通知手段）
    await expect(confirm.locator('.draft__discard-confirm-btn')).toBeFocused();

    await confirm.locator('.draft__discard-cancel').click();
    await expect(confirm).toBeHidden();
    // 「やめる」は開いたきっかけの生成ボタンへフォーカスを戻す（レビュー指摘対応:
    // 戻さないとフォーカスが行き場を失って body に落ち、キーボード利用者が
    // 文書先頭へ飛ばされる）
    await expect(page.locator('.draft__generate')).toBeFocused();
    // キャンセルなので式は変わっていない（バージョン表示がそのまま残る）
    await expect(page.locator('.draft__info')).toContainText(
      String(FULL_APP_STATE.currentFormulaVersionId)
    );
  });

  test('a11y: 破棄確認 UI 表示中も axe violation zero', async ({ page }) => {
    await injectAppStub(
      page,
      fullStateScenario({
        preloadedState: { ...FULL_APP_STATE, currentFormulaCreatedBy: 'user_edit' },
      })
    );
    await page.goto(APP_URL);
    await page.locator('.draft__generate').click();
    await expect(page.locator('.draft__discard-confirm')).toBeVisible();
    const result = await new AxeBuilder({ page }).disableRules(['color-contrast']).analyze();
    expect(result.violations, JSON.stringify(result.violations, null, 2)).toEqual([]);
  });
});

test('一覧表を狭い画面で横に動かし、キーボードでコピーと開閉ができる', async ({ page }) => {
  const terms = Array.from({ length: 15 }, (_, i) => `term${i}[tiab]`);
  const md = ['## PubMed', '```', '#1 ' + terms.join(' OR ') + ' OR (a AND b)', '#2 x[mh]', '#3 #1 AND #2', '```'].join('\n');
  await page.setViewportSize({ width: 375, height: 812 });
  await injectAppStub(page, fullStateScenario({
    preloadedState: { ...FULL_APP_STATE, currentFormulaMarkdown: md },
  }));
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: {
      async writeText(text: string) { document.body.dataset.copied = text; },
    } });
  });
  await page.goto(APP_URL);
  const table = page.locator('.formula-table');
  await table.locator('button').first().focus();
  await expect(table).toBeVisible();
  const copy = table.getByRole('button', { name: 'テキストワードをコピー' });
  await expect(copy).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(table.locator('[aria-live]')).toHaveText('コピーしました');
  await expect(page.locator('body')).toHaveAttribute('data-copied', /term14\[tiab\]/);
  const widths = await page.evaluate(() => {
    const visible = document.documentElement.scrollWidth;
    const regions = Array.from(document.querySelectorAll<HTMLElement>('.formula-table__scroll'),
      el => ({ el, display: el.style.display }));
    try {
      for (const { el } of regions) el.style.display = 'none';
      return { visible, hidden: document.documentElement.scrollWidth };
    } finally {
      for (const { el, display } of regions) el.style.display = display;
    }
  });
  expect(widths.visible).toBe(widths.hidden);
  await page.keyboard.press('Tab');
  await expect(table.locator('a[download]')).toBeFocused();
  await page.keyboard.press('Tab');
  const region = table.getByRole('region').first();
  await expect(region).toBeFocused();
  expect(await region.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => region.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
  await page.keyboard.press('Tab');
  const toggle = region.locator('.formula-table__toggle');
  await expect(toggle).toBeFocused();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('Enter');
  await expect(region.getByText('term14[tiab]', { exact: true })).toBeVisible();
  await expect(toggle).toBeFocused();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const result = await new AxeBuilder({ page }).disableRules(['color-contrast']).analyze();
  expect(result.violations, JSON.stringify(result.violations, null, 2)).toEqual([]);
  await page.keyboard.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  const original = page.locator('.formula-table__original > summary');
  await original.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.draft__block--combination .draft__block-expr')).toBeVisible();
});
