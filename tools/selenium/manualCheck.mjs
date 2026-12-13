// 実機確認の半自動ハーネス（docs/manual-testing.md の Selenium 版）。
//
// 方針: Selenium が「操作 + 検証」を自動化し、人にしかできない箇所
// （Google ログイン / OAuth 同意 / API キー入力 / AI 送信の同意 / Anthropic・OpenRouter・OpenAI への送信の許可）だけコンソールで一時停止して
// ユーザーに委ねる。jest / Playwright（すべて stub）ではカバーできない
// 「本物の Chrome + 本物の Google API + 本物の Gemini / NCBI」の結合部を通す
// ためのツールであり、CI では実行しない。
//
// 前提（Chrome 137+ は --load-extension が使えないため、プロファイル方式を採る）:
//   1. npm run dev（dist/ を生成。.env の OAUTH_CLIENT_ID 必須）
//   2. node tools/selenium/manualCheck.mjs prepare
//      → 専用プロファイル（.selenium-profile/）の Chrome が開くので、
//        chrome://extensions でデベロッパーモード → dist/ を手動で 1 回読み込み、
//        Google アカウントにログインしておく（以後のセッションで再利用される）
//   3. node tools/selenium/manualCheck.mjs
//      → login → project → options → protocol → blocks → draft → export を順に実行
//
// 個別実行: node tools/selenium/manualCheck.mjs export
// PR #19（Methods 文案）確認: node tools/selenium/manualCheck.mjs export modelswitch editmodel
// ストア掲載用スクリーンショット: node tools/selenium/manualCheck.mjs --shots
//   → hosted/screenshots/ に s1〜s5 の 1280x800 PNG を保存する（詳細は docs/manual-testing.md）
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline';
import { Builder, By, until } from 'selenium-webdriver';
import chrome from 'selenium-webdriver/chrome.js';

const ROOT = path.resolve(new URL('../..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const DIST_DIR = path.join(ROOT, 'dist');
// プロファイルは環境変数 SR_SELENIUM_PROFILE で差し替え可能。
// 既に Google 認証済みの別プロファイル（例: sr-data-extraction-plugin/.selenium-profile）を
// 流用すると、Selenium での対話ログイン（Google の自動化検知で弾かれる箇所）を踏まずに済む。
// 流用先には本拡張の dist/ を 1 回読み込んでおくこと（拡張 ID: bckokafmjighegpjiocopkagghppnjld）。
const PROFILE_DIR = process.env.SR_SELENIUM_PROFILE
  ? path.resolve(process.env.SR_SELENIUM_PROFILE)
  : path.join(ROOT, '.selenium-profile');

// ---------------------------------------------------------------------------
// ユーティリティ
// ---------------------------------------------------------------------------

function log(message) {
  console.log(message);
}

function ok(message) {
  console.log(`  ✔ ${message}`);
}

function ng(message) {
  console.log(`  ✘ ${message}`);
}

/** コンソールで Enter を待つ（ログイン・同意などの手動ステップ） */
function pause(message) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(`\n>>> ${message}\n>>> 済んだら Enter: `, () => {
      rl.close();
      resolve();
    });
  });
}

/** manifest.json の key（固定公開鍵）から拡張 ID を導出する（SHA-256 先頭 16 バイト → a-p） */
function computeExtensionId() {
  const manifestPath = existsSync(path.join(DIST_DIR, 'manifest.json'))
    ? path.join(DIST_DIR, 'manifest.json')
    : path.join(ROOT, 'src', 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (typeof manifest.key !== 'string' || manifest.key === '') {
    throw new Error('manifest.json に key がありません（拡張 ID を固定できません）');
  }
  const hash = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest();
  return [...hash.subarray(0, 16)]
    .map((b) => String.fromCharCode(97 + (b >> 4)) + String.fromCharCode(97 + (b & 15)))
    .join('');
}

const EXTENSION_ID = computeExtensionId();
const POPUP_URL = `chrome-extension://${EXTENSION_ID}/popup/popup.html`;
const APP_URL = `chrome-extension://${EXTENSION_ID}/app/app.html`;
const OPTIONS_URL = `chrome-extension://${EXTENSION_ID}/options/options.html`;

// --- ストア掲載用スクリーンショット（--shots）関連の定数 -----------------------------
// Chrome ウェブストアのスクリーンショット規格に合わせたビューポートサイズ
const SHOTS_VIEWPORT_WIDTH = 1280;
const SHOTS_VIEWPORT_HEIGHT = 800;
// 出力先はリポジトリ内 1 か所固定。hosted/index.html・hosted/README.md がこのファイル名を参照する
const SHOTS_DIR = path.join(ROOT, 'hosted', 'screenshots');
// 撮影対象の 5 枚（ファイル名は変更しないこと。hosted/ 側のドキュメントと対応している）
const SHOTS_EXPECTED = ['s1-protocol', 's2-blocks', 's3-draft', 's4-validation', 's5-export'];
// shot() 呼び出しを実際に仕込んであるシーン名。--shots 指定時にこれらが 1 つも
// 選ばれていなければ（例: full だけを指定）0 枚のまま終わるので、main() で警告に使う
const SCENES_WITH_SHOTS = ['protocol', 'blocks', 'draft', 'export'];
// main() で --shots の有無に応じて設定するモジュールスコープのフラグ。
// シーン関数側は shot() 呼び出し 1 つで済ませたいので、都度引数で渡す代わりにここで持つ
let shotsEnabled = false;
// 実際に撮れたファイル名（拡張子抜き）の集合。終了時のサマリ表示に使う
const shotsTaken = new Set();

// LLM 実弾（ブロック抽出 / 検索式生成）の完了待ち上限
const LLM_TIMEOUT = 15 * 60 * 1000;
// ユーザー操作（キー入力・API キー入力など）の待ち上限
const USER_ACTION_TIMEOUT = 30 * 60 * 1000;

// S4 で保存するサンプルプロトコル（extract-protocol がこの raw text を読む）
const SAMPLE_PROTOCOL = `# 実機確認用プロトコル（サンプル）

## リサーチクエスチョン
成人の 2 型糖尿病患者において、SGLT2 阻害薬はプラセボと比較して心血管イベントを減らすか。

- P: 成人の 2 型糖尿病患者
- I: SGLT2 阻害薬
- C: プラセボまたは通常治療
- O: 主要心血管イベント（MACE）、心不全入院

## 組入基準
- ランダム化比較試験（RCT）
- 成人（18 歳以上）

## 除外基準
- 1 型糖尿病
- 動物実験
`;

/**
 * 再描画による stale element を吸収して読み直す。
 * app のビューはストア更新のたびに DOM を丸ごと作り直す（replaceChildren / innerHTML）ため、
 * 要素の取得〜読み取りの間に再描画が挟まると stale になる。読み取りを 1 つの
 * クロージャにまとめてリトライする
 */
async function retryOnStale(fn, attempts = 5) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (i >= attempts - 1 || !message.includes('stale element')) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
}

/** 表示中の要素を 1 つ返す（見つからなければ null） */
async function findVisible(driver, selector) {
  for (const element of await driver.findElements(By.css(selector))) {
    if (await element.isDisplayed().catch(() => false)) {
      return element;
    }
  }
  return null;
}

/**
 * 値を設定して input / change を発火する（Playwright の fill 相当）。
 * 長文の sendKeys を避けつつ、input 購読・submit 時読み取りの両方の実装に効かせる
 */
async function setValue(driver, element, value) {
  await driver.executeScript(
    'const el = arguments[0]; el.value = arguments[1];' +
      "el.dispatchEvent(new Event('input', { bubbles: true }));" +
      "el.dispatchEvent(new Event('change', { bubbles: true }));",
    element,
    value,
  );
}

/** LLM の送信先プロバイダごとの manifest の optional_host_permissions のオリジン（src/lib/llm/hostPermissions.ts と同じ値） */
const LLM_HOST_ORIGINS = {
  openai: 'https://api.openai.com/*',
  anthropic: 'https://api.anthropic.com/*',
  openrouter: 'https://openrouter.ai/*',
};
const PROVIDER_LABELS = { anthropic: 'Anthropic', openrouter: 'OpenRouter', gemini: 'Gemini', openai: 'OpenAI' };
const HOST_PERMISSION_DENIED_TEXT = '許可がないため、このプロバイダには送信できません';

/** モデル ID からプロバイダを決める（src/lib/llm/modelRegistry.ts の resolveProviderId と同じ規則） */
function providerOfModel(modelId) {
  if (modelId.includes('/')) return 'openrouter';
  if (modelId.startsWith('claude-')) return 'anthropic';
  if (modelId.startsWith('gpt-')) return 'openai';
  return 'gemini';
}

/** 送り先の文字列からプロバイダを見分ける。判別できなければ null */
function providerOfDestination(destination) {
  for (const provider of ['Anthropic', 'Gemini', 'OpenRouter', 'OpenAI']) {
    if (destination.includes(provider)) return provider.toLowerCase();
  }
  return null;
}

/** プロトコル保存エラーが送信の許可・同意の不足なら、次の手を案内する */
function logConsentHint(errorText) {
  if (errorText.includes('への送信を許可')) {
    log('  → 先に options シーンを流し、送信を許可してください（npm run manual:check -- options）');
  }
  if (errorText.includes('送らずに中止') || errorText.includes('同意しなかったため中止')) {
    log('  → 同意しなかったため中止されました。もう一度流して『同意して続ける』を押してください');
  }
}

/**
 * 表示中の確認の枠（.confirmation-modal）の題・送り先の行・本文の要約を読む。
 * 枠が無ければ null。1 回の executeScript で読み、再描画による stale を避ける
 */
async function confirmationModalSummary(driver) {
  return driver.executeScript(() => {
    const modal = document.querySelector('.confirmation-modal');
    if (modal === null) return null;
    const title = modal.querySelector('h2')?.textContent.trim() ?? '';
    const destination = modal.querySelector('p')?.textContent.trim() ?? '';
    const summary = (modal.querySelector('h2')?.nextElementSibling?.textContent ?? '')
      .replace(/\s+/g, ' ').trim().slice(0, 200);
    return { title, destination, summary };
  });
}

/**
 * 確認の枠が出ていれば、題で種類を見分け、本人が枠を閉じるまで待つ。
 * 確認は本人の操作なので、スクリプトは枠のボタンを押さない（--auto でも同じ）。
 * 枠が出ていなければ false、出ていて待ち終えたら true。上限を超えたら Error
 */
async function waitForConfirmationIfShown(driver, where) {
  const first = await confirmationModalSummary(driver).catch(() => null);
  if (first === null) {
    return false;
  }
  const isAiConsent = first.title === 'AI へ送る前に確認してください';
  if (isAiConsent) {
    log(`\n>>> [${where}] AI への送信の確認が出ています: ${first.title} / ${first.destination}`);
    log('>>> ブラウザで内容を読み、『同意して続ける』か『送らずに中止する』を押してください（スクリプトは押しません）');
  } else if (first.title === '保存前の確認') {
    log(`\n>>> [${where}] 保存の確認が出ています: ${first.title} / ${first.summary}`);
    log('>>> 人が最終式を確かめて『確かめたうえで保存する』か『中止する』を押してください（スクリプトは押しません）');
  } else {
    log(`\n>>> [${where}] 確認の枠が出ています: ${first.title}`);
    log('>>> ブラウザで内容を読み、本人が枠を閉じてください（スクリプトは押しません）');
  }
  const deadline = Date.now() + USER_ACTION_TIMEOUT;
  while ((await confirmationModalSummary(driver).catch(() => null)) !== null) {
    if (Date.now() > deadline) {
      throw new Error(`確認の枠が閉じられません: ${first.title}（${where}）`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  if (!isAiConsent) return true;
  const provider = providerOfDestination(first.destination);
  if (provider === null) {
    log('  （送り先のプロバイダを判別できなかったため、同意の記録は確認しません）');
    return true;
  }
  const label = PROVIDER_LABELS[provider];
  const consent = await driver
    .executeAsyncScript(
      'const cb = arguments[arguments.length - 1];' +
        'try { chrome.storage.local.get("aiConsent", (o) => cb(o.aiConsent || null)); }' +
        'catch (e) { cb(null); }',
    )
    .catch(() => null);
  if (consent !== null && consent[provider] && consent[provider].version === '1') {
    ok(`${label} への送信に同意しました`);
  } else {
    ng(`${label} への送信に同意しませんでした（この後の LLM 送信は中止されます）`);
  }
  return true;
}

/**
 * driver.wait の代わりの自前ポーリング（500ms 間隔）。毎回まず確認の枠が閉じるのを待ち、
 * 枠を待っていた時間は timeoutMs から差し引かない（本人の操作待ちを LLM の上限に数えないため）。
 * predicate の例外は外へ伝える。truthy な値をそのまま返し、時間切れは Error(message)
 */
async function waitUntil(driver, predicate, timeoutMs, message) {
  let deadline = Date.now() + timeoutMs;
  for (;;) {
    const before = Date.now();
    if (await waitForConfirmationIfShown(driver, message)) {
      deadline += Date.now() - before;
    }
    const value = await predicate();
    if (value) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(message);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

async function hostPermissionGranted(driver, provider) {
  return driver.executeAsyncScript(
    'const cb = arguments[arguments.length - 1];' +
      'try { chrome.permissions.contains({ origins: [arguments[0]] }, (r) => cb(r === true)); }' +
      'catch (e) { cb(null); }',
    LLM_HOST_ORIGINS[provider],
  );
}

/**
 * Options 画面を開いた状態で、Anthropic / OpenRouter / OpenAI への送信の許可を確かめる。
 * 無ければ「〇〇への送信を許可する」を押して Chrome の確認を出し、本人が「許可」を押すのを待つ。
 * Chrome の確認（ブラウザの UI）はスクリプトから押せない
 */
async function ensureHostPermission(driver, provider) {
  if (provider === 'gemini') {
    log('  Gemini は送信の許可が要りません');
    return;
  }
  const label = PROVIDER_LABELS[provider];
  const granted = await hostPermissionGranted(driver, provider).catch(() => null);
  if (granted === null) {
    ng(`${label} への送信の許可を確かめられません（chrome.permissions が使えない）`);
    throw new Error('送信の許可の確認に失敗');
  }
  if (granted) {
    ok(`${label} への送信は許可済みです`);
    return;
  }
  await waitForConfirmationIfShown(driver, 'options');
  const buttonXpath = `//button[normalize-space(.)='${label} への送信を許可する']`;
  const clickButton = async () => driver.findElement(By.xpath(buttonXpath)).click();
  try {
    await clickButton();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!message.includes('element click intercepted')) throw err;
    await waitForConfirmationIfShown(driver, 'options');
    await clickButton();
  }
  log(`\n>>> Chrome の確認で『許可』を押してください（${label} への送信。スクリプトは押しません）`);
  const deadline = Date.now() + USER_ACTION_TIMEOUT;
  for (;;) {
    if (await hostPermissionGranted(driver, provider).catch(() => false)) {
      ok(`${label} への送信を許可しました`);
      return;
    }
    // 許可ボタンはプロバイダごとに「ボタン → 結果の行」の順に並ぶ。先頭の行は別のプロバイダの結果の
    // ことがあるので、押したボタンの直後の行を読む
    const status = await driver
      .findElement(By.xpath(`${buttonXpath}/following-sibling::p[contains(concat(' ', normalize-space(@class), ' '), ' llm-permission__status ')][1]`))
      .then((element) => element.getText())
      .then((text) => text.trim())
      .catch(() => '');
    if (status.includes(HOST_PERMISSION_DENIED_TEXT)) {
      ng(`${label} への送信が許可されませんでした`);
      throw new Error('送信の許可が得られませんでした');
    }
    if (Date.now() > deadline) {
      throw new Error(`${label} への送信の許可が得られません（時間切れ）`);
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

/** いずれかのセレクタが表示されるまで待ち、一致したセレクタ文字列を返す */
async function waitForAnyVisible(driver, selectors, timeoutMs, what) {
  let matched = null;
  await waitUntil(
    driver,
    async () => {
      for (const selector of selectors) {
        if ((await findVisible(driver, selector)) !== null) {
          matched = selector;
          return true;
        }
      }
      return false;
    },
    timeoutMs,
    what,
  );
  return matched;
}

/** 要素のテキストを返す（stale・不在は空文字扱い） */
async function textOf(driver, selector) {
  return retryOnStale(async () => {
    const element = await findVisible(driver, selector);
    return element === null ? '' : (await element.getText()).trim();
  }).catch(() => '');
}

/** すべての一致要素のテキストを配列で返す（stale は再取得） */
async function textsOf(driver, selector) {
  return retryOnStale(async () => {
    const elements = await driver.findElements(By.css(selector));
    return Promise.all(elements.map((el) => el.getText()));
  }).catch(() => []);
}

/**
 * 指定した段階の完了・失敗をブラウザ内の 1 コールで判定し、stale element を避ける。
 * 自動調整中に残る以前の検証結果や、検証中に残る最終レビューでは完了にしない。
 * 返り値: 'error' | 'review' | 'saved' | 'validated' | ''（処理中）
 */
async function draftOutcome(driver, phase) {
  return driver.executeScript((expected) => {
    const visible = (selector) => {
      const el = document.querySelector(selector);
      return el && el.offsetParent !== null ? el : null;
    };
    if (expected === 'review') {
      if (visible('.optimization__review')) return 'review';
      if (visible('.optimization__setup [role="alert"]')?.textContent.trim()) return 'error';
    } else if (expected === 'saved') {
      if (visible('.optimization__save-error')?.textContent.trim()) return 'error';
      if (visible('.optimization__save-status')?.textContent.includes('保存しました')) return 'saved';
    } else {
      if (visible('.draft__error')?.textContent.trim()) return 'error';
      if (visible('.draft__validate-status')) return 'validated';
    }
    return '';
  }, phase);
}

/** 自動調整 → 最終レビュー → 採用保存 → 検証を、個別シーンと通し確認で共用する。 */
async function optimizeAndValidateDraft(driver) {
  const state = await waitForAnyVisible(
    driver, ['.optimization__start', '.view__placeholder'], 30000, '#/draft が表示されません',
  );
  if (state === '.view__placeholder') {
    throw new Error(`検索式画面がガード状態です: ${await textOf(driver, '.view__placeholder')}（先に blocks を承認）`);
  }
  await driver.wait(async () => {
    const error = await textOf(driver, '.optimization__setup [role="alert"]');
    if (error) throw new Error(`自動調整の設定エラー: ${error}`);
    return retryOnStale(async () => driver.findElement(By.css('.optimization__start')).isEnabled());
  }, 60000, '自動調整の設定を読み込めません');

  // draftView の makeInput は label の直下に input を置く。反復上限は details 内。
  await retryOnStale(async () => {
    const details = await driver.findElement(By.css('.optimization__setup details'));
    if ((await details.getAttribute('open')) === null) {
      await details.findElement(By.css('summary')).click();
    }
  });
  for (const [label, value] of [['目安件数', '100'], ['反復上限', '1']]) {
    await retryOnStale(async () => {
      const input = await driver.findElement(By.xpath(
        `//section[contains(concat(' ', normalize-space(@class), ' '), ' optimization__setup ')]//label[normalize-space(.)='${label}']/input`,
      ));
      await setValue(driver, input, value);
    });
  }
  await retryOnStale(async () => driver.findElement(By.css('.optimization__start')).click());
  log('  自動調整を実行中（目安100件・反復上限1回。初期式生成・実測・外側の確認で数分かかります）…');
  const review = await waitUntil(driver, async () => draftOutcome(driver, 'review'), LLM_TIMEOUT, '自動調整が完了しません');
  if (review === 'error') {
    throw new Error(`自動調整エラー: ${await textOf(driver, '.optimization__setup [role="alert"]')}`);
  }
  ok(`最終レビュー: ${await textOf(driver, '.optimization__review h3')}`);
  await retryOnStale(async () => {
    const adopt = await driver.findElement(By.xpath(
      "//section[contains(concat(' ', normalize-space(@class), ' '), ' optimization__review ')]//button[normalize-space(.)='採用して保存']",
    ));
    if (!(await adopt.isEnabled())) {
      throw new Error(`採用できる候補がありません: ${await textOf(driver, '.optimization__review')}`);
    }
    await adopt.click();
  });
  const saved = await waitUntil(driver, async () => draftOutcome(driver, 'saved'), 60000, '採用保存が完了しません（保存前の確認で中止した場合を含む）');
  if (saved === 'error') {
    throw new Error(`採用保存エラー: ${await textOf(driver, '.optimization__save-error')}`);
  }

  // 採用保存の直後に「最初から作り直す」（.draft__generate）で生成（実 Gemini による
  // ブロック展開）→ 検証まで一気に流し直す。実機でしか確かめられない生成の結合部を
  // 通し確認の対象に含めるため、LLM を呼ばない「検証のみ再実行」（.draft__revalidate）
  // ではなくこちらを使う（issue #180）。採用保存は createdBy='auto_optimize' になり
  // 'user_edit' ではないため、破棄確認パネル（.draft__discard-confirm）は出ない。
  // 保存前の確認の枠が閉じるとフォーカスが「採用して保存」へ戻って画面が下へずれ、
  // ボタンが上端の固定表示の下に隠れてクリックを取られる。押す前に画面の中央へ寄せる
  await retryOnStale(async () => {
    const generate = await driver.findElement(By.css('.draft__generate'));
    await driver.executeScript("arguments[0].scrollIntoView({ block: 'center' });", generate);
    await generate.click();
  });
  log('  「最初から作り直す」実行中（LLM でブロック展開 → NCBI でヒット数 → 捕捉率検証。数分かかります）…');
  const validated = await waitUntil(driver, async () => draftOutcome(driver, 'validated'), LLM_TIMEOUT, '生成・検証が完了しません');
  if (validated === 'error') {
    throw new Error(`生成・検証エラー: ${await textOf(driver, '.draft__error')}`);
  }
}

/**
 * 既に開いている app.html のタブへ切り替え、#/home をフル読み込みして
 * bootstrap（Sheets からの hydration 込み）を通してから目的の hash へ遷移する。
 * ガード付きルート（draft / export など）を直接フル読み込みすると、hydration 前の
 * ガード判定で描画されないため、#/home を経由して store 復元を待ってから hash を変える。
 * hydration が setState を発火すると現在ルートは再描画されるので、目的ルートで
 * 前提が満たされ次第そのビューが出る
 */
async function switchToApp(driver, hash) {
  const handles = await driver.getAllWindowHandles();
  let found = false;
  for (const handle of handles) {
    await driver.switchTo().window(handle);
    if ((await driver.getCurrentUrl()).startsWith(APP_URL)) {
      found = true;
      break;
    }
  }
  if (!found) {
    // app タブが無ければ現在のタブで開く（project シーン未実行時の保険）
    await driver.switchTo().window(handles[0]);
  }
  await driver.get(`${APP_URL}#/home`);
  await driver.wait(
    async () => (await findVisible(driver, '.home__summary')) !== null,
    60000,
    '#/home が表示されません',
  );
  if (hash !== '#/home') {
    await driver.executeScript('location.hash = arguments[0];', hash);
  }
}

/**
 * アプリ内 hash 遷移（フルリロードしない）。protocolDraft / blocksDraft は in-memory のため、
 * protocol→blocks→draft の間は switchToApp（driver.get でリロード）ではなくこれを使い、
 * 抽出したブロックや採番前のドラフトを失わないようにする。
 */
async function hashGoto(driver, hash) {
  await driver.executeScript('location.hash = arguments[0];', hash);
  await new Promise((r) => setTimeout(r, 600));
}

/**
 * beforeHandles に無い新規タブのうち、URL が prefix で始まるものが開くのを待って
 * そのハンドルを返す（切替えた状態で返る）。
 */
async function waitForWindowWithUrl(driver, beforeHandles, prefix, timeoutMs, what) {
  const checked = new Set(beforeHandles);
  let found = null;
  await driver.wait(
    async () => {
      for (const handle of await driver.getAllWindowHandles()) {
        if (checked.has(handle)) {
          continue;
        }
        checked.add(handle);
        try {
          await driver.switchTo().window(handle);
          if ((await driver.getCurrentUrl()).startsWith(prefix)) {
            found = handle;
            return true;
          }
        } catch {
          // 確認中に閉じられたタブは無視する
        }
      }
      return false;
    },
    timeoutMs,
    `${what} のタブが開きません`,
  );
  return found;
}

// --- ストア掲載用スクリーンショット（--shots）-------------------------------------

/**
 * --shots のときだけ、起動直後に 1 回だけウィンドウをリサイズしてビューポートを
 * 1280x800（Chrome ウェブストアのスクリーンショット規格）に合わせる。
 * takeScreenshot() はビューポートをそのまま撮るため、ウィンドウ全体
 * （outerWidth/outerHeight）ではなくビューポート（innerWidth/innerHeight）側を
 * 目標値に合わせる必要があり、その差分（タブバー・アドレスバー等の chrome 分）を
 * 実測してから window.setRect する。シーンの途中で何度もリサイズすると
 * 既存の待機・アサーションが不安定になるため、呼び出しはここ 1 箇所のみに限定する。
 *
 * window.innerWidth/innerHeight は CSS px だが、takeScreenshot() が返す PNG は
 * デバイス px（devicePixelRatio 倍）になる。Windows のディスプレイ拡大率が
 * 125%/150% 等（このハーネスを動かすノート PC では既定でまず 100% ではない）だと
 * CSS px 基準でリサイズしても実際の PNG は 1280x800 の devicePixelRatio 倍
 * （例: 150% なら 1920x1200）になってしまう。起動オプション側で
 * --force-device-scale-factor=1 を付けて devicePixelRatio を 1 に固定しているため、
 * ここでは CSS px = デバイス px の前提で計算してよい。
 *
 * chromedriver 起動直後（about:blank 等、ページ遷移前）は環境によって
 * executeScript が拒否され例外になることがある。ここで失敗して run 全体が
 * 落ちるのを避けるため try/catch で包み、失敗時は警告のみ出して続行する
 * （実際に撮れた PNG のサイズは shot() 側で毎回検証しているので、そこで検知できる）。
 */
async function resizeForShots(driver) {
  try {
    const [chromeWidth, chromeHeight] = await driver.executeScript(
      'return [window.outerWidth - window.innerWidth, window.outerHeight - window.innerHeight];',
    );
    await driver.manage().window().setRect({
      width: SHOTS_VIEWPORT_WIDTH + chromeWidth,
      height: SHOTS_VIEWPORT_HEIGHT + chromeHeight,
    });
    log(
      `  [shots] ビューポートを ${SHOTS_VIEWPORT_WIDTH}x${SHOTS_VIEWPORT_HEIGHT} に合わせてウィンドウをリサイズしました` +
        `（chrome 余白: ${chromeWidth}x${chromeHeight}）`,
    );
  } catch (err) {
    ng(
      `[shots] ウィンドウのリサイズに失敗しました（${err instanceof Error ? err.message : String(err)}）。` +
        '画像サイズが 1280x800 からズレる可能性があります（各撮影後のサイズ検証ログを確認してください）',
    );
  }
}

/**
 * ストア掲載用スクリーンショットに個人が特定できる情報（署名中の Google アカウントの
 * メールアドレス等）が写らないよう、撮影直前に DOM 上のメールアドレスらしきテキストを
 * プレースホルダへ置換する。protocolView.ts の「作成者」欄（.protocol__summary の dd。
 * Protocol.createdBy が Google アカウントのメールアドレスそのまま入る。src/app/views/
 * protocolView.ts の buildSummary を参照）は行ごとに専用の class を持たない dl/dt/dd
 * 構造のため、特定セレクタではなく '@' を含むテキストノードを走査する汎用フォールバックで
 * マスクする（他の画面に同種の表示が増えても効く）。
 */
async function maskEmails(driver) {
  const maskedCount = await driver.executeScript(
    "const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);" +
      'const targets = [];' +
      'while (walker.nextNode()) {' +
      '  if (walker.currentNode.nodeValue.indexOf("@") >= 0) targets.push(walker.currentNode);' +
      '}' +
      'for (const node of targets) {' +
      '  node.nodeValue = node.nodeValue.replace(/\\S*@\\S*/g, "[masked-email]");' +
      '}' +
      'return targets.length;',
  );
  if (maskedCount > 0) {
    log(`  [shots] メールアドレスらしきテキストを ${maskedCount} 箇所マスクしました`);
  }
}

/**
 * PNG バイナリ（Buffer）の幅・高さを IHDR チャンクから読む（追加依存を増やさないための
 * 自前パーサ）。PNG シグネチャ 8 バイトの直後が IHDR チャンクで、長さ(4B) + 'IHDR'(4B) に
 * 続けて幅・高さが各 4B（ビッグエンディアン）で入っている。
 */
function pngDimensions(buffer) {
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
  };
}

/**
 * --shots のときだけスクリーンショットを撮り、hosted/screenshots/{name}.png に保存する。
 * フラグ off のときは何もせず即 return するため、既存シーンの流れ・挙動には一切影響しない。
 * scrollToSelector を渡すとその要素が見える位置へスクロールしてから撮る（省略時は先頭へ戻す）。
 * 撮影直前にメールアドレスをマスクし、保存後は PNG の実サイズが 1280x800 かを検証して
 * ずれていれば警告ログを出す（リサイズがブラウザ側で反映しきれていない場合の検知用）。
 */
async function shot(driver, name, scrollToSelector = null) {
  if (!shotsEnabled) {
    return;
  }
  await driver.executeScript(
    scrollToSelector
      ? "const el = document.querySelector(arguments[0]); if (el) { el.scrollIntoView({ block: 'start' }); }"
      : 'window.scrollTo(0, 0);',
    scrollToSelector,
  );
  await new Promise((resolve) => setTimeout(resolve, 200));
  await maskEmails(driver);
  const base64 = await driver.takeScreenshot();
  const buffer = Buffer.from(base64, 'base64');
  mkdirSync(SHOTS_DIR, { recursive: true });
  const dest = path.join(SHOTS_DIR, `${name}.png`);
  writeFileSync(dest, buffer);
  const { width, height } = pngDimensions(buffer);
  if (width === SHOTS_VIEWPORT_WIDTH && height === SHOTS_VIEWPORT_HEIGHT) {
    ok(`[shots] ${name}.png を保存しました（${width}x${height}）`);
  } else {
    ng(
      `[shots] ${name}.png のサイズが ${width}x${height} です` +
        `（期待値 ${SHOTS_VIEWPORT_WIDTH}x${SHOTS_VIEWPORT_HEIGHT} とズレています。リサイズ処理を確認してください）`,
    );
  }
  shotsTaken.add(name);
}

// ---------------------------------------------------------------------------
// シーン
// ---------------------------------------------------------------------------

async function scenePrepare(driver) {
  log('\n[prepare] 専用プロファイルの初期設定（初回のみ）');
  log(`  拡張 ID（manifest key から導出。読み込み後に一致すること）: ${EXTENSION_ID}`);
  log(`  dist: ${DIST_DIR}`);
  await driver.get('chrome://extensions');
  await pause(
    [
      '開いた Chrome で次を実施してください:',
      '  1. chrome://extensions 右上の「デベロッパーモード」を ON',
      `  2. 「パッケージ化されていない拡張機能を読み込む」で ${DIST_DIR} を選択`,
      '  3. 別タブで https://accounts.google.com を開き、確認用 Google アカウントにログイン',
    ].join('\n'),
  );
  await driver.get(POPUP_URL);
  try {
    await driver.wait(until.elementLocated(By.css('#popup-status')), 5000);
    ok(`拡張を検出しました（${EXTENSION_ID}）。プロファイルは ${PROFILE_DIR} に永続化されます`);
  } catch {
    ng('拡張が読み込まれていません。dist/ の読み込みと拡張 ID を確認してください');
    throw new Error('prepare 未完了');
  }
}

async function sceneLogin(driver) {
  log('\n[login] Popup ログイン');
  await driver.get(POPUP_URL);
  await driver.wait(until.elementLocated(By.css('#popup-status')), 10000);
  await driver.wait(
    async () =>
      (await findVisible(driver, '#popup-auth')) !== null ||
      (await findVisible(driver, '#popup-projects')) !== null,
    15000,
    'Popup の認証状態が確定しません',
  );
  if ((await findVisible(driver, '#popup-projects')) !== null) {
    ok(`ログイン済み: ${await textOf(driver, '#popup-email')}`);
    return;
  }
  await driver.findElement(By.css('#login-button')).click();
  log('  OAuth 同意画面が開きます。承認してください（最大 5 分待機）…');
  await driver.wait(
    async () => (await findVisible(driver, '#popup-projects')) !== null,
    5 * 60 * 1000,
    'ログインが完了しません（#popup-projects が表示されない）',
  );
  const email = await textOf(driver, '#popup-email');
  if (email === '' || email === '—') {
    ng('ログイン後のメールアドレスが表示されていません');
  } else {
    ok(`ログイン成功: ${email}`);
  }
  const error = await textOf(driver, '#login-error');
  if (error !== '') {
    ng(`ログインエラー表示: ${error}`);
    throw new Error('login 失敗');
  }
}

async function sceneProject(driver) {
  log('\n[project] 新規プロジェクト作成');
  await driver.get(POPUP_URL);
  await driver.wait(
    async () => (await findVisible(driver, '#popup-projects')) !== null,
    15000,
    '未ログインです。先に login シーンを実行してください',
  );
  const now = new Date();
  const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(
    now.getDate(),
  ).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`;
  const title = `実機確認 ${stamp}`;
  await driver.findElement(By.css('#popup-create-title')).sendKeys(title);
  await driver.findElement(By.css('#popup-create-form button[type=submit]')).click();
  log(`  「${title}」を作成中（Sheets タブ + Drive フォルダ生成。1 分程度かかります）…`);
  // 作成成功時、popup は chrome.tabs.create で app タブを開くが、popup を「通常タブ」として
  // 開いている Selenium ではそのタブを取りこぼす。代わりに chrome.storage.local の
  // currentProject が採番されるのを待ち、こちらから直接 app を開く（より確実）。
  const created = await driver.wait(
    async () => {
      const cp = await driver
        .executeAsyncScript(
          'const cb = arguments[arguments.length - 1];' +
            'try { chrome.storage.local.get("currentProject", (o) => cb(o.currentProject || null)); }' +
            'catch (e) { cb(null); }',
        )
        .catch(() => null);
      return cp && cp.title === title ? cp : false;
    },
    3 * 60 * 1000,
    'プロジェクトが作成されません（currentProject が採番されない）',
  );
  ok(`プロジェクト作成: ${created.title}（${String(created.projectId).slice(0, 8)}）`);
  await switchToApp(driver, '#/home');
  const homeText = await textOf(driver, '#app-content');
  if (homeText.includes('現在のプロジェクト:') && !homeText.includes('プロジェクトが選択されていません')) {
    ok(`メインビュー表示: ${homeText.split('\n')[0]}`);
  } else {
    ng('メインビューにプロジェクト名が出ません');
    throw new Error('project 失敗');
  }
}

/** Options の状態確定後、Gemini の同意の枠（detectGeminiTier 経由で非同期に出る）を最大 3 秒待ってから片付ける */
async function settleOptionsConsent(driver) {
  const until3s = Date.now() + 3000;
  while (Date.now() < until3s && (await confirmationModalSummary(driver).catch(() => null)) === null) {
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  await waitForConfirmationIfShown(driver, 'options');
}

async function readSelectedModel(driver) {
  const modelSelect = await findVisible(driver, '#llm-model-select');
  return modelSelect === null ? '' : ((await modelSelect.getAttribute('value')) ?? '');
}

async function sceneOptions(driver) {
  log('\n[options] API キーの保存・AI 送信の同意・送信の許可 + モデル選択');
  await driver.get(OPTIONS_URL);
  await driver.wait(until.elementLocated(By.css('#options-status')), 10000);
  await driver.wait(async () => {
    const text = await textOf(driver, '#options-status');
    return text !== '' && !text.includes('読み込み中');
  }, 15000, 'Options の状態が確定しません');
  await settleOptionsConsent(driver);

  const model = await readSelectedModel(driver);
  if (model !== '' || (await findVisible(driver, '#llm-model-select')) !== null) {
    ok(`使用モデル（llm-model-select）: ${model === '' ? '(未選択)' : model}`);
  }
  await ensureHostPermission(driver, providerOfModel(model));

  const status = await textOf(driver, '#options-status');
  if (status.includes('保存済み') || status.includes('設定済み')) {
    ok(`API キーは保存済みです（${status}）`);
    return;
  }
  log('\n>>> 開いた Options 画面で Gemini API キーを入力し「保存」を押してください');
  log('>>> （「保存しました。」の表示を自動検知します。キーの値はログに出しません）');
  await waitUntil(driver, async () => {
    const text = await textOf(driver, '#options-status');
    return text.includes('保存しました');
  }, USER_ACTION_TIMEOUT, 'API キーが保存されません');
  ok('Gemini API キーを保存しました');
  await settleOptionsConsent(driver);
  await ensureHostPermission(driver, providerOfModel(await readSelectedModel(driver)));
}

async function sceneProtocol(driver) {
  log('\n[protocol] プロトコル入力 → ブロック抽出（LLM）');
  await switchToApp(driver, '#/protocol');
  const state = await waitForAnyVisible(
    driver,
    ['.protocol__form', '.protocol__readonly', '.protocol__error', '.view__placeholder'],
    30000,
    '#/protocol が表示されません',
  );
  if (state === '.view__placeholder') {
    ng(`プロトコル画面がガード状態です: ${await textOf(driver, '.view__placeholder')}`);
    throw new Error('protocol 失敗');
  }
  if (state === '.protocol__readonly') {
    ok(`既に保存済み: ${(await textOf(driver, '.protocol__summary')).replace(/\s+/g, ' ').slice(0, 80)}`);
    await shot(driver, 's1-protocol');
    return;
  }
  // 手入力ラジオは既定で checked。textarea#inline に本文を入れて submit
  const manualRadio = await findVisible(driver, 'input[name=sourceMode][value=manual]');
  if (manualRadio !== null && !(await manualRadio.isSelected())) {
    await manualRadio.click();
  }
  await setValue(driver, await driver.findElement(By.css('textarea#inline')), SAMPLE_PROTOCOL);
  await driver.findElement(By.css('.protocol__submit')).click();
  log('  プロトコル保存 + ブロック抽出中（extract-protocol の LLM 実弾。数十秒かかります）…');
  const result = await waitForAnyVisible(
    driver,
    ['.protocol__readonly', '.protocol__error'],
    LLM_TIMEOUT,
    'プロトコルの保存が完了しません',
  );
  if (result === '.protocol__error') {
    const perr = await textOf(driver, '.protocol__error');
    ng(`保存エラー: ${perr}`);
    logConsentHint(perr);
    throw new Error('protocol 失敗');
  }
  ok(`保存完了（読み取り専用へ遷移）: ${(await textOf(driver, '.protocol__summary')).replace(/\s+/g, ' ').slice(0, 80)}`);
  await shot(driver, 's1-protocol');
}

async function sceneBlocks(driver) {
  log('\n[blocks] ブロック承認');
  await switchToApp(driver, '#/blocks');
  const state = await waitForAnyVisible(
    driver,
    ['.blocks__list', '.blocks__error', '.view__placeholder'],
    60000,
    '#/blocks が表示されません',
  );
  if (state === '.view__placeholder') {
    ng(`ブロック画面がガード状態です: ${await textOf(driver, '.view__placeholder')}（先に protocol を実行）`);
    throw new Error('blocks 失敗');
  }
  const items = await driver.findElements(By.css('.blocks__item'));
  ok(`抽出ブロック: ${items.length} 個`);
  if (items.length === 0) {
    ng('ブロックが 0 個です（extract-protocol の結果が空）');
    throw new Error('blocks 失敗');
  }
  // 承認すると #/seeds へ遷移してしまうため、一覧が見えている今のうちに撮る
  await shot(driver, 's2-blocks');
  const approve = await driver.wait(
    until.elementLocated(By.css('.blocks__btn-primary')),
    15000,
  );
  if (!(await approve.isEnabled())) {
    ng(`承認ボタンが無効です: ${await textOf(driver, '.blocks__approve-reason')}`);
    throw new Error('blocks 失敗');
  }
  await approve.click();
  log('  承認して次へ（Protocol / ProtocolBlocks を Sheets に追記）…');
  // 承認後は #/seeds へ遷移する。遷移 or エラーを待つ
  await driver.wait(
    async () =>
      (await findVisible(driver, '.blocks__error')) !== null ||
      !(await driver.getCurrentUrl()).includes('#/blocks'),
    60000,
    '承認処理が完了しません',
  );
  const err = await textOf(driver, '.blocks__error');
  if (err !== '') {
    ng(`承認エラー: ${err}`);
    throw new Error('blocks 失敗');
  }
  ok('ブロック承認完了（次のルートへ遷移）');
}

async function sceneDraft(driver) {
  log('\n[draft] 検索式の自動調整 → 採用保存 → 検証');
  await switchToApp(driver, '#/draft');
  await optimizeAndValidateDraft(driver);
  const hits = await textsOf(driver, '.validate__line-hits li');
  for (const hit of hits) {
    ok(`ヒット数: ${hit.replace(/\s+/g, ' ')}`);
  }
  // s3: 採用した検索式を検証した後の画面先頭。撮影位置は従来どおり。
  await shot(driver, 's3-draft');
  const summary = await textOf(driver, '.draft__validate-status');
  if (summary !== '') {
    ok(`検証サマリ: ${summary.replace(/\s+/g, ' ')}`);
    // s4: 捕捉率・MeSH 検証（.draft__validate-status 以下）までスクロールして撮る
    await shot(driver, 's4-validation', '.draft__validate-status');
  }
  ok('検索式の自動調整・採用保存・検証が完了しました');
}

/** #/export の Methods 文案（英語）のフルテキストを返す（無ければ空） */
async function readMethodsEnglish(driver) {
  const texts = await textsOf(driver, '.export__methods-text');
  return texts.length > 0 ? texts[0].trim() : '';
}

/** Methods 文案の中身を検証して英語テキストを返す */
async function assertMethods(driver, { expectLegacy = false } = {}) {
  const texts = await driver.findElements(By.css('.export__methods-text'));
  if (texts.length !== 2) {
    ng(`Methods 文案が 2 本（英日）ありません（${texts.length} 本）`);
    throw new Error('export 失敗');
  }
  const en = (await texts[0].getText()).trim();
  const ja = (await texts[1].getText()).trim();
  const note = await textOf(driver, '.export__methods-note');

  // 拡張バージョン（manifest.version = package.json 由来）が埋まっていること
  if (/version\s+\d+\.\d+\.\d+/.test(en)) {
    ok(`英語文にバージョンが埋め込み済み: ${en.match(/version\s+\d+\.\d+\.\d+/)[0]}`);
  } else {
    ng('英語文に version が埋まっていません');
  }

  if (expectLegacy) {
    // 旧プロジェクト（model 列導入前）: プレースホルダが残り、note が置換案内を出す
    if (en.includes('{AI model}') || ja.includes('{AI モデル名}')) {
      ok('旧バージョン: {AI model} プレースホルダが残っています（想定どおり）');
    } else {
      ng('旧バージョンなのにプレースホルダが残っていません');
    }
    if (note.includes('置き換え')) {
      ok('note に手動置換の案内が出ています');
    } else {
      ng('note に置換案内が出ていません');
    }
  } else {
    // 現行: 実際に生成に使ったモデル ID が埋まり、プレースホルダは残らない
    if (en.includes('{AI model}')) {
      ng('英語文に {AI model} プレースホルダが残っています（モデル ID 未記録の可能性）');
    } else {
      ok('英語文に {AI model} プレースホルダは残っていません');
    }
    ok(`英語文（先頭 120 字）: ${en.slice(0, 120).replace(/\s+/g, ' ')}…`);
  }
  return en;
}

async function sceneExport(driver) {
  log('\n[export] Methods 文案（PR #19）+ 4 DB 変換');
  await switchToApp(driver, '#/export');
  const state = await waitForAnyVisible(
    driver,
    ['.export__methods', '.export__actions', '.view__placeholder'],
    60000,
    '#/export が表示されません',
  );
  if (state === '.view__placeholder') {
    ng(`エクスポート画面がガード状態です: ${await textOf(driver, '.view__placeholder')}（先に draft を実行）`);
    throw new Error('export 失敗');
  }
  // 手順1: モデル ID + バージョン埋め込み
  await driver.wait(
    async () => (await findVisible(driver, '.export__methods-text')) !== null,
    30000,
    'Methods 文案が表示されません',
  );
  await assertMethods(driver);

  // 手順2: コピーボタン → クリップボード
  const copyButtons = await driver.findElements(By.css('.export__methods-copy'));
  if (copyButtons.length >= 1) {
    await copyButtons[0].click();
    await driver.wait(async () => {
      const s = await textOf(driver, '.export__methods-status');
      return s.includes('コピーしました');
    }, 10000, 'コピー成功メッセージが出ません');
    ok(`コピー成功メッセージ: ${await textOf(driver, '.export__methods-status')}`);
    const clip = await driver
      .executeScript('return navigator.clipboard.readText();')
      .catch(() => null);
    if (typeof clip === 'string' && clip.length > 0) {
      ok(`クリップボードに ${clip.length} 文字入りました（先頭: ${clip.slice(0, 40).replace(/\s+/g, ' ')}…）`);
    } else {
      log('  （クリップボード読み取りは権限により取得不可。UI メッセージで確認済み）');
    }
  }
  // s5: 各 DB 変換・エクスポート画面（Methods 文案 + 変換ボタン）
  await shot(driver, 's5-export');
  log('  → FormulaVersions タブ末尾の model 列（手順7）は Sheets 側で目視確認してください');
}

async function sceneReload(driver) {
  log('\n[reload] リロード後にモデル ID が Sheets から復元されるか（手順3）');
  await switchToApp(driver, '#/export');
  await driver.wait(
    async () => (await findVisible(driver, '.export__methods-text')) !== null,
    60000,
    'Methods 文案が表示されません',
  );
  const before = await readMethodsEnglish(driver);
  // フル再読み込み（新しい bootstrap → Sheets hydration）
  await switchToApp(driver, '#/export');
  await driver.wait(
    async () => (await findVisible(driver, '.export__methods-text')) !== null,
    60000,
    'リロード後に Methods 文案が表示されません',
  );
  const after = await assertMethods(driver);
  if (after.includes('{AI model}')) {
    ng('リロード後にモデル ID が失われ、プレースホルダに戻りました');
    throw new Error('reload 失敗');
  }
  if (before === after) {
    ok('リロード前後で Methods 文案（モデル ID 込み）が一致（Sheets から復元）');
  } else {
    log('  ⚠ リロード前後でテキストに差分があります（モデル ID 部分を目視で確認してください）');
  }
}

async function sceneModelSwitch(driver) {
  log('\n[modelswitch] Options でモデル変更後も文案は「生成時のまま」か（手順4・今回の肝）');
  await switchToApp(driver, '#/export');
  await driver.wait(
    async () => (await findVisible(driver, '.export__methods-text')) !== null,
    60000,
    'Methods 文案が表示されません',
  );
  const before = await readMethodsEnglish(driver);
  ok(`変更前の文案（先頭 80 字）: ${before.slice(0, 80).replace(/\s+/g, ' ')}…`);

  // Options で別モデルへ切替 → 保存
  await driver.get(OPTIONS_URL);
  await driver.wait(until.elementLocated(By.css('#llm-model-select')), 10000);
  await settleOptionsConsent(driver);
  const select = await driver.findElement(By.css('#llm-model-select'));
  const options = await select.findElements(By.css('option'));
  const current = (await select.getAttribute('value')) ?? '';
  let switched = null;
  for (const opt of options) {
    const value = (await opt.getAttribute('value')) ?? '';
    if (value !== '' && value !== current && !(await opt.getAttribute('disabled'))) {
      switched = value;
      break;
    }
  }
  if (switched === null) {
    log('  選択肢が 1 つしかないためモデル切替はスキップ（比較のみ実施）');
  } else {
    await setValue(driver, select, switched);
    const saveBtn = await findVisible(driver, '#save-keys');
    if (saveBtn !== null) {
      await saveBtn.click();
      await driver.wait(async () => {
        const s = await textOf(driver, '#options-status');
        return s.includes('保存しました') || s.includes('保存済み');
      }, 15000, 'モデル切替が保存されません').catch(() => undefined);
    }
    ok(`Options のモデルを ${current || '(未選択)'} → ${switched} に切替えて保存`);
    // スクリプトの change はユーザー操作でないため、アプリの自動要求は拒否される。許可はここで確かめる
    await ensureHostPermission(driver, providerOfModel(switched));
  }

  // export に戻って文案が変わっていないこと（生成時のモデルのまま）
  await switchToApp(driver, '#/export');
  await driver.wait(
    async () => (await findVisible(driver, '.export__methods-text')) !== null,
    60000,
    'Methods 文案が表示されません',
  );
  const after = await readMethodsEnglish(driver);
  if (before === after) {
    ok('Options のモデルを変えても文案は生成時のまま（PR #19 の「正確に」を確認）');
  } else {
    ng('Options 変更後に文案が変わってしまいました（生成時のモデルが固定されていない）');
    log(`    before: ${before.slice(0, 120)}`);
    log(`    after : ${after.slice(0, 120)}`);
    throw new Error('modelswitch 失敗');
  }
}

async function sceneEditModel(driver) {
  log('\n[editmodel] #/edit で手編集して保存 → 文案のモデル ID が引き継がれるか（手順5）');
  await switchToApp(driver, '#/export');
  await driver.wait(
    async () => (await findVisible(driver, '.export__methods-text')) !== null,
    60000,
    'Methods 文案が表示されません',
  );
  const before = await readMethodsEnglish(driver);

  await switchToApp(driver, '#/edit');
  const state = await waitForAnyVisible(
    driver,
    ['.edit__actions', '.view__placeholder'],
    30000,
    '#/edit が表示されません',
  );
  if (state === '.view__placeholder') {
    ng(`編集画面がガード状態です: ${await textOf(driver, '.view__placeholder')}`);
    throw new Error('editmodel 失敗');
  }
  const note = await findVisible(driver, '.edit__note-input');
  if (note !== null) {
    await setValue(driver, note, '実機確認: モデル引き継ぎテスト');
  }
  const saveBtn = await driver.findElement(By.css('.edit__actions button'));
  await saveBtn.click();
  log('  「新バージョンとして保存」実行中…');
  // 実行中は `.edit__status` が「保存中…」になるため、部分一致の「保存」では完了前に
  // 抜けてしまう。完了文言（「保存しました」）で待つこと（issue #42 で store 化され、
  // この文言は再描画後も残るようになった）。
  await driver.wait(
    async () =>
      (await findVisible(driver, '.edit__error')) !== null ||
      (await textOf(driver, '.edit__status')).includes('保存しました') ||
      !(await driver.getCurrentUrl()).includes('#/edit'),
    60000,
    '保存が完了しません',
  );
  const err = await textOf(driver, '.edit__error');
  if (err !== '') {
    ng(`保存エラー: ${err}`);
    throw new Error('editmodel 失敗');
  }
  ok('手編集を新バージョンとして保存しました');

  await switchToApp(driver, '#/export');
  await driver.wait(
    async () => (await findVisible(driver, '.export__methods-text')) !== null,
    60000,
    'Methods 文案が表示されません',
  );
  const after = await assertMethods(driver);
  if (after.includes('{AI model}')) {
    ng('編集後にモデル ID がプレースホルダに戻りました（親ドラフトから引き継がれていない）');
    throw new Error('editmodel 失敗');
  }
  if (before === after) {
    ok('編集後もモデル ID が元ドラフトのまま引き継がれています');
  } else {
    log('  ⚠ 編集前後で文案に差分あり（モデル ID 部分が一致しているか目視確認してください）');
  }
}

/**
 * protocol → blocks → draft → export を「1 ページ文脈」で通す統合シーン。
 * protocolDraft / blocksDraft は in-memory（承認時にだけ Sheets へ書く）ため、
 * 各ステップ間は switchToApp（リロード）ではなく hashGoto（アプリ内 hash 遷移）で移動し、
 * 抽出したブロックや採番前のドラフトを失わないようにする。protocol 送信は成功時に
 * アプリが #/blocks へ自動遷移する（bootstrap.ts の navigate('blocks')）。
 */
async function sceneFull(driver) {
  log('\n[full] protocol → blocks → draft → export（1 ページ文脈で in-memory 状態を保持）');
  await switchToApp(driver, '#/protocol');
  let st = await waitForAnyVisible(
    driver,
    ['.protocol__form', '.protocol__readonly', '.protocol__error', '.view__placeholder'],
    30000,
    '#/protocol が表示されません',
  );
  if (st === '.view__placeholder') {
    ng(`プロトコル画面がガード状態です: ${await textOf(driver, '.view__placeholder')}`);
    throw new Error('full 失敗');
  }
  if (st === '.protocol__form') {
    const manualRadio = await findVisible(driver, 'input[name=sourceMode][value=manual]');
    if (manualRadio !== null && !(await manualRadio.isSelected())) {
      await manualRadio.click();
    }
    await setValue(driver, await driver.findElement(By.css('textarea#inline')), SAMPLE_PROTOCOL);
    await driver.findElement(By.css('.protocol__submit')).click();
    log('  プロトコル保存 + ブロック抽出中（extract-protocol の LLM 実弾。成功で #/blocks へ自動遷移）…');
    await waitUntil(
      driver,
      async () =>
        (await findVisible(driver, '.protocol__error')) !== null ||
        (await findVisible(driver, '.blocks__item')) !== null,
      LLM_TIMEOUT,
      'ブロック抽出が完了しません',
    );
    const perr = await textOf(driver, '.protocol__error');
    if (perr !== '') {
      ng(`プロトコル保存エラー: ${perr}`);
      logConsentHint(perr);
      throw new Error('full 失敗');
    }
    ok('プロトコル保存 + ブロック抽出 完了（#/blocks へ自動遷移）');
  } else {
    ok('プロトコルは保存済み → #/blocks へ');
    await hashGoto(driver, '#/blocks');
  }

  // --- blocks 承認 ---
  await driver.wait(
    async () => (await findVisible(driver, '.blocks__item')) !== null,
    30000,
    'ブロック一覧が表示されません',
  );
  const items = await driver.findElements(By.css('.blocks__item'));
  ok(`抽出ブロック: ${items.length} 個`);
  const approve = await driver.findElement(By.css('.blocks__btn-primary'));
  if (!(await approve.isEnabled())) {
    ng(`承認ボタンが無効です: ${await textOf(driver, '.blocks__approve-reason')}`);
    throw new Error('full 失敗');
  }
  await approve.click();
  log('  ブロック承認（Protocol / ProtocolBlocks を Sheets に追記）…');
  await driver.wait(
    async () =>
      (await findVisible(driver, '.blocks__error')) !== null ||
      !(await driver.getCurrentUrl()).includes('#/blocks'),
    60000,
    '承認処理が完了しません',
  );
  const berr = await textOf(driver, '.blocks__error');
  if (berr !== '') {
    ng(`承認エラー: ${berr}`);
    throw new Error('full 失敗');
  }
  ok('ブロック承認完了');

  // --- draft 自動調整 → 採用保存 → 検証 ---
  await hashGoto(driver, '#/draft');
  await optimizeAndValidateDraft(driver);
  for (const hit of await textsOf(driver, '.validate__line-hits li')) {
    ok(`ヒット数: ${hit.replace(/\s+/g, ' ')}`);
  }
  const summary = await textOf(driver, '.draft__validate-status');
  if (summary !== '') ok(`検証サマリ: ${summary.replace(/\s+/g, ' ')}`);
  ok('検索式の自動調整・採用保存・検証 完了（FormulaVersions を Sheets に保存）');

  // --- export（同一文脈で hash 遷移）---
  await hashGoto(driver, '#/export');
  await driver.wait(
    async () =>
      (await findVisible(driver, '.export__methods-text')) !== null ||
      (await findVisible(driver, '.view__placeholder')) !== null,
    30000,
    '#/export が表示されません',
  );
  if ((await findVisible(driver, '.export__methods-text')) === null) {
    ng(`エクスポートがガード状態です: ${await textOf(driver, '.view__placeholder')}`);
    throw new Error('full 失敗');
  }
  await assertMethods(driver);
  const copyBtns = await driver.findElements(By.css('.export__methods-copy'));
  if (copyBtns.length >= 1) {
    await copyBtns[0].click();
    await driver.wait(
      async () => (await textOf(driver, '.export__methods-status')).includes('コピーしました'),
      10000,
      'コピー成功メッセージが出ません',
    );
    ok(`コピー成功メッセージ: ${await textOf(driver, '.export__methods-status')}`);
  }
  ok('export の Methods 文案 検証 完了（PR #19 手順1・2）');
  log('  → 手順3-7（reload / modelswitch / editmodel / 目視）は formula が Sheets 保存済みのため別途実行可');
}

const SCENES = {
  prepare: scenePrepare,
  login: sceneLogin,
  project: sceneProject,
  options: sceneOptions,
  protocol: sceneProtocol,
  blocks: sceneBlocks,
  draft: sceneDraft,
  full: sceneFull,
  export: sceneExport,
  reload: sceneReload,
  modelswitch: sceneModelSwitch,
  editmodel: sceneEditModel,
};

// ---------------------------------------------------------------------------
// エントリポイント
// ---------------------------------------------------------------------------

async function main() {
  const rawArgs = process.argv.slice(2);
  const keep = rawArgs.includes('--keep');
  // --auto: stdin を使わない（別プロセスからの起動用）。失敗時は一時停止せず
  // スクリーンショット + DOM を .selenium-profile/ へ保存して終了する
  const auto = rawArgs.includes('--auto');
  // --shots: ストア掲載用スクリーンショット（hosted/screenshots/ へ s1〜s5 の 1280x800 PNG）を撮る。
  // 付けない場合はこのフラグに関する処理（リサイズ・マスク・撮影・サマリ）は一切実行されない
  shotsEnabled = rawArgs.includes('--shots');
  const args = rawArgs.filter((a) => !a.startsWith('--'));
  // --shots の既定シーンは full ではなく個別シーン（protocol/blocks/draft/export）にする。
  // full は 1 ページ文脈で通す統合シーンで shot() の呼び出しを仕込んでいないため、
  // 既定のまま full を使うと --shots を付けても 1 枚も撮れない。
  const names =
    args.length > 0
      ? args
      : shotsEnabled
        ? ['login', 'project', 'options', 'protocol', 'blocks', 'draft', 'export']
        : ['login', 'project', 'options', 'full'];
  for (const name of names) {
    if (!(name in SCENES)) {
      console.error(`未知のシーン: ${name}（使用可能: ${Object.keys(SCENES).join(' / ')}）`);
      process.exit(1);
    }
  }
  // --shots を付けたのに撮影対象のシーン（protocol/blocks/draft/export）が 1 つも
  // 選ばれていない場合（例: `full --shots`）は 0 枚のまま無言で終わるので、先に警告しておく。
  // 実行は止めない（--shots 以外の目的でそのシーンを回したいケースもあるため）
  if (shotsEnabled && !names.some((name) => SCENES_WITH_SHOTS.includes(name))) {
    log(
      `\n[shots] 警告: 指定されたシーン（${names.join(' / ')}）には撮影処理（${SCENES_WITH_SHOTS.join(' / ')}）が` +
        '含まれていないため、--shots を付けても 1 枚も撮れません。',
    );
  }
  if (!existsSync(path.join(DIST_DIR, 'manifest.json'))) {
    console.error('dist/ がありません。先に npm run dev を実行してください');
    process.exit(1);
  }
  const distManifest = JSON.parse(readFileSync(path.join(DIST_DIR, 'manifest.json'), 'utf8'));
  if (distManifest.oauth2?.client_id?.includes('__OAUTH_CLIENT_ID__')) {
    console.error('dist/manifest.json の client_id が未設定です。.env を設定して npm run dev し直してください');
    process.exit(1);
  }

  log(`拡張 ID: ${EXTENSION_ID}`);
  log(`プロファイル: ${PROFILE_DIR}`);
  log(`実行シーン: ${names.join(' → ')}`);
  log('（このプロファイルの Chrome が既に開いている場合は先に閉じてください）');

  // Google の「このブラウザは安全でない可能性があります」による OAuth ブロックは、
  // chromedriver が既定で付ける自動化フラグ（--enable-automation / navigator.webdriver）を
  // Google が検知して弾くもの。以下でその痕跡を減らす。それでも Web ログインが弾かれる場合は
  // docs/manual-testing.md の「Google ログインが弾かれるとき」を参照（同一プロファイルへ通常の
  // Chrome で 1 回ログインしておくと、以後 Selenium はそのセッションを再利用する）
  const chromeArgs = [
    `--user-data-dir=${PROFILE_DIR}`,
    '--profile-directory=Default',
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1400,1000',
    '--disable-blink-features=AutomationControlled',
    // renderer 切断（Unable to receive message from renderer）対策の定番。
    // /dev/shm 枯渇によるレンダラークラッシュを避ける
    '--disable-dev-shm-usage',
  ];
  if (shotsEnabled) {
    // --shots のときだけ devicePixelRatio を 1 に固定する。resizeForShots() は
    // window.innerWidth/innerHeight（CSS px）を 1280x800 に合わせて window.setRect するが、
    // driver.takeScreenshot() が返す PNG はデバイス px（CSS px × devicePixelRatio）。
    // Windows のディスプレイ拡大率が 100% でない環境（125%/150% 等。このハーネスを動かす
    // ノート PC では既定でまず 100% ではない）だと、CSS px 基準でリサイズしても
    // 保存される PNG は 1280x800 の devicePixelRatio 倍（150% なら 1920x1200）になってしまう。
    // ここで CSS px = デバイス px に揃えておくことで resizeForShots() の計算が成立する。
    // --shots を付けない通常実行の起動引数はここでは変えない。
    chromeArgs.push('--force-device-scale-factor=1');
  }
  const options = new chrome.Options().addArguments(...chromeArgs).excludeSwitches('enable-automation');
  const driver = await new Builder().forBrowser('chrome').setChromeOptions(options).build();

  if (shotsEnabled) {
    await resizeForShots(driver);
  }

  let failed = false;
  try {
    for (const name of names) {
      await SCENES[name](driver);
    }
    log('\nすべてのシーンが完了しました。');
  } catch (err) {
    failed = true;
    console.error(`\n中断: ${err instanceof Error ? err.message : String(err)}`);
    console.error('結果は docs/manual-testing.md の結果メモに記録してください。');
    if (auto) {
      try {
        writeFileSync(
          path.join(PROFILE_DIR, 'last-failure.png'),
          await driver.takeScreenshot(),
          'base64',
        );
        writeFileSync(path.join(PROFILE_DIR, 'last-failure.html'), await driver.getPageSource());
        console.error(`失敗時の状態を保存しました: ${path.join(PROFILE_DIR, 'last-failure.png')} / .html`);
      } catch {
        // 取得できない状態（ブラウザごと落ちた等）は諦める
      }
    }
  } finally {
    if (shotsEnabled) {
      log('\n[shots] 撮影サマリ:');
      for (const name of SHOTS_EXPECTED) {
        if (shotsTaken.has(name)) {
          ok(`${name}.png`);
        } else {
          ng(`${name}.png は撮れませんでした`);
        }
      }
    }
    if (!auto && (keep || failed)) {
      await pause('ブラウザを開いたままにしています。目視確認が済んだら Enter で終了します');
    }
    await driver.quit().catch(() => undefined);
  }
  process.exit(failed ? 1 : 0);
}

void main();
