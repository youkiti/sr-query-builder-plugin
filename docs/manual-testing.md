# 実機確認手順（Selenium 半自動ハーネス）

- **位置付け**: jest（jsdom）+ Playwright（LLM / Google / NCBI をすべて stub）ではカバーできない
  「本物の Chrome 拡張ランタイム + 本物の Google / Gemini / NCBI API」の結合部を、実機で通し確認するためのチェックリスト。
- **実体**: [tools/selenium/manualCheck.mjs](../tools/selenium/manualCheck.mjs)。操作・検証を自動化し、
  人にしかできない **Google ログイン / OAuth 同意 / API キー入力 / AI 送信の同意 / Anthropic・OpenRouter・OpenAI への送信の許可** だけコンソールで一時停止する。
  CI では実行しない（`npm run manual:check`）。
- **使い方**: 該当シーンを実行 → 出力の ✔ / ✘ を確認 → NG があれば「結果メモ」に症状を書き残す。

## 0. 前提準備（初回のみ）

### 0-1. ビルドと拡張の読み込み

```bash
# .env に OAuth クライアント ID を設定（LOCAL / dev 用）
npm install            # selenium-webdriver を含む
npm run dev            # dist/ を生成（dist/manifest.json の client_id が実値であること）
npm run manual:check -- prepare   # 専用プロファイルの Chrome が開く
```

> 実機確認は**必ず `npm run dev`（`dist/`）を使う**。`npm run build`（本番ビルド）は `dist-release/` へ出力され、manifest から `key` を削除するため、unpacked 読込すると拡張 ID が固定値からずれて OAuth が通らない。

`prepare` で開いた Chrome で:

1. `chrome://extensions` の「デベロッパーモード」を ON
2. 「パッケージ化されていない拡張機能を読み込む」で `dist/` を選択

- Chrome 137+ は `--load-extension` が使えないため、専用プロファイル（`.selenium-profile/`。gitignore 済み）に
  **一度だけ手動で dist/ を読み込む**。以後の実行はこのプロファイルを再利用するので再読込は不要
  （`npm run dev` し直しても同じフォルダを指すため、`chrome://extensions` の「更新」だけでよい）。
- 拡張 ID は manifest.json の `key` から決定的に導出され **`bckokafmjighegpjiocopkagghppnjld`**。
  ハーネスが起動時に表示するので、GCP の OAuth クライアント設定との一致確認に使う。

### 0-1b. Google ログインは「通常の Chrome」で済ませる（重要）

本拡張の認証は `chrome.identity.getAuthToken`（ブラウザにサインイン済みのアカウントを使う方式）。
Selenium 制御下の Chrome で対話ログインを踏むと Google が
**「このブラウザまたはアプリは安全でない可能性があります」**で弾く（自動化検知）。

回避策: **通常の（Selenium ではない）Chrome を同じプロファイルで 1 回起動してログイン**しておく。
`getAuthToken` の認可はプロファイルにキャッシュされるため、以後 Selenium 実行は
`interactive:false` で無音にトークンを取得でき、Web ログイン画面を踏まない。

```powershell
# 1) このプロファイルを使う Chrome をすべて閉じてから、通常の Chrome を同プロファイルで起動
& "C:\Program Files\Google\Chrome\Application\chrome.exe" `
  --user-data-dir="C:\Users\youki\codes\sr-query-builder-plugin\.selenium-profile" `
  --profile-directory=Default --no-first-run
```

起動した通常 Chrome で:

1. `chrome://extensions` → デベロッパーモード ON → `dist/` を読み込む（未読込なら）
2. ツールバーの拡張アイコン → Popup の「ログイン」→ OAuth 同意を完了（通常 Chrome なので弾かれない）
3. ついでに拡張の Options を開き Gemini / NCBI API キーを保存しておくと `options` シーンが無停止で通る
4. **この Chrome を完全に終了**（プロファイルの排他ロックを解放するため）
5. 以後は `npm run manual:check` を実行 → `login` シーンは「ログイン済み」を検知してスキップされる

> `getAuthToken` はブラウザレベルのサインインを要求するため、`accounts.google.com` への Web ログインだけでは
> 足りない場合がある。その際は通常 Chrome の右上プロフィール → アカウント追加でプロファイルにサインインしてから
> 2. の Popup ログインを行う。

### 0-2. API キー・AI 送信の同意・送信の許可・保存前の確認

`options` シーンは Options 画面を開き、次を順に確かめる（キー本体はログに出さない）。事前に手で入れておいても可。

1. 同意の枠（「AI へ送る前に確認してください」）が出ていれば、送り先をログに出して待つ。枠の文面を読み「同意して続ける」を押すのは本人で、**スクリプトは押さない**。
   OpenAI に直接つなぐ場合は、OpenAI のキーを保存し、「使用モデル」で GPT-6.3 Astra または GPT-6.2 Sol を選ぶ。キーだけでは切り替わらない。
2. 保存済みモデルが Anthropic、OpenRouter、OpenAI のいずれかのとき、送信の許可が無ければスクリプトが「〇〇への送信を許可する」を押す。Chrome の確認が出るので、**「許可」を押すのは本人**。許可済みなら何も出ない。
3. どちらも結果を ✔ / ✘ で出す。

アプリ側の各シーン（`protocol`・`draft`・`full`）でも、プロバイダごとに最初の LLM 送信の前に同じ枠が出る。同じく本人が押す。枠を待つ間は LLM の待ち上限（15 分）に数えない（本人の操作待ちの上限は 30 分）。

最終レビューが「要確認」等のときは、「採用して保存」の後に「保存前の確認」の枠が出る。
ハーネスは題で枠を見分け、題と本文の要約をログに出す。本人が最終式を確かめて
「確かめたうえで保存する」か「中止する」を押す。**スクリプトは押さない**（`--auto` でも同じ）。
枠を待つ間は採用保存の待ち上限（60 秒）に数えず、本人の操作待ちの上限は 30 分。
「中止する」を押すと保存されないため、その後は中止した場合も含む旨の時間切れメッセージが出る。

拒否・中止したときの症状と対処:

| 症状 | 対処 |
|---|---|
| プロトコル保存エラー「設定画面で … への送信を許可してください」 | `npm run manual:check -- options` を流し直し、送信を許可する |
| プロトコル保存エラー「AI への送信に同意しなかったため中止しました」 | `npm run manual:check -- options` を流し直し（または該当シーンをもう一度流し）、「同意して続ける」を押す |

## 1. シーン一覧

```bash
# 既定（happy path 通し）: login → project → options → protocol → blocks → draft → export
npm run manual:check

# 個別 / 部分実行
npm run manual:check -- export                     # Methods 文案 + 4DB 変換だけ
npm run manual:check -- export modelswitch editmodel   # PR #19 の肝を集中確認
npm run manual:check -- draft export --keep        # 失敗しなくても終了時にブラウザを残す
```

| シーン | 内容 | 対応する手動確認手順（PR #19） |
|---|---|---|
| `prepare` | 専用プロファイルへ拡張を手動読込 + Google ログイン（初回のみ） | — |
| `login` | Popup ログイン（OAuth 同意は手動） | — |
| `project` | 新規プロジェクト作成（Sheets タブ + Drive フォルダ）→ メインビュー表示 | — |
| `options` | API キー保存・AI 送信の同意（本人が押す）・Anthropic / OpenRouter / OpenAI への送信の許可（本人が Chrome の確認で押す）+ 使用モデル確認 | — |
| `protocol` | サンプルプロトコル手入力 → `extract-protocol`（LLM）でブロック抽出（最初の送信の前に同意の枠が出たら本人が押す） | — |
| `blocks` | 抽出ブロックの承認 | — |
| `draft` | 目安100件・反復上限1回に設定 →「検索式を作成・自動調整する」→ 最終レビュー →「採用して保存」（最終レビューが「要確認」等なら「保存前の確認」の枠が出る。本人が最終式を確かめて押し、スクリプトは押さない）→「最初から作り直す」（LLM でブロック展開 + ヒット数（NCBI）+ 捕捉率・MeSH 検証）（最初の送信の前に同意の枠が出たら本人が押す） | — |
| `export` | **Methods 文案にモデル ID + version が埋まる / コピー成功** | 手順1・手順2 |
| `reload` | export を再読み込み → モデル ID が Sheets（FormulaVersions.model）から復元される | 手順3 |
| `modelswitch` | Options でモデル変更 → 文案は**生成時のまま**（切替後にならない）。切替先のモデルが Anthropic / OpenRouter / OpenAI なら送信の許可も確かめる | **手順4（肝）** |
| `editmodel` | `#/edit` で手編集して保存 → モデル ID が元ドラフトのまま引き継がれる | 手順5 |

`full` の新規作成通し確認も、同じ自動調整・採用保存・生成・検証の共通処理を使う。
自動調整は反復1回でも初期式生成・実測・外側の確認に数分かかる場合があり、採用保存後の
「最初から作り直す」も実 Gemini によるブロック展開を伴うため同様に数分かかる。
自動調整と「最初から作り直す」の待ち上限はそれぞれ15分。目安100件は通信回数や結果件数の
上限を保証しない。最終レビューが「要確認」等でも採用可能な候補があれば保存するため、
レビュー表示も確認する。

**手順を追加・変更してセレクタや前提条件を新しく使うときは harness contract も更新する
（issue #183）**: `manualCheck.mjs` は `.mjs` のため CI から見えず、`src/` の DOM 構造が変わっても
気づけない。依存するセレクタと前提条件を
[`tests/harness-contract/contract.ts`](../tests/harness-contract/contract.ts) の
`HARNESS_CONTRACT` に追記し、検証できるものは
[`tests/harness-contract/contract.test.ts`](../tests/harness-contract/contract.test.ts) にテストを
足す。描画までは用意できない場合は `verified: false` と理由を書いて宣言のみに留めてよい。

### ストア掲載用スクリーンショット（`--shots`）

> **通常は `npm run shots`（`tests/shots/`・Playwright・stub 環境・無人実行）を使う。**
> 本節で説明する `manual:check -- --shots` は、実際に Google/Gemini/NCBI API を叩いた
> 本物の画面を撮り直したいとき専用の代替手段（実 Chrome 拡張ランタイムでの結合確認を兼ねる分、
> ログイン・OAuth 同意・API キー入力の手動待ちが必要になる）。詳しくは
> [hosted/README.md](../hosted/README.md) の「デプロイ手順（初回）」を参照。

Chrome ウェブストアの掲載ページに使うスクリーンショットを、このハーネスで撮る機能。

- **目的**: ストア掲載用の 5 枚（研究プロトコル入力 / ブロック承認 / 検索式ドラフト生成 / 検証結果 / エクスポート）を、
  実際にアプリを動かした状態からまとめて取得する。
- **出力先とファイル名**: リポジトリ直下 `hosted/screenshots/` に固定のファイル名で保存する。
  `hosted/index.html` と `hosted/README.md` がこの 5 枚のファイル名を直接参照しているため、名前は変えないこと。

  | ファイル | 内容 |
  |---|---|
  | `s1-protocol.png` | 研究プロトコル入力画面（`#/protocol`） |
  | `s2-blocks.png` | 検索式ブロック承認画面（`#/blocks`） |
  | `s3-draft.png` | 検索式ドラフト画面（`#/draft`。自動調整した式を採用保存し、「最初から作り直す」で生成・検証した後の画面先頭） |
  | `s4-validation.png` | 検証結果（「最初から作り直す」で更新した捕捉率・MeSH 検証。`#/draft` 内の `.draft__validate-status` へスクロール） |
  | `s5-export.png` | 各 DB 変換・エクスポート画面（`#/export`） |

- **表示上の制約**: 現実装は検証完了時に `draftRun` のブロック件数を消すため、
  `.draft__block-hits` は完了後には残らない。行ごとの件数は検証結果パネルで確認する。
  `s3` は従来どおり画面先頭、`s4` は `.draft__validate-status` を撮影対象とするが、
  `s3` にブロック件数が映るという旧説明は成立しない。実際の構図は再撮影時の確認が必要。

- **サイズ**: Chrome ウェブストアの規格に合わせて正確に **1280×800 px** で保存する。`--shots` を付けると
  起動直後に 1 回だけウィンドウをリサイズしてビューポートをこのサイズに合わせ、保存後も PNG ヘッダから
  実サイズを検証して、ずれていれば `✘` でログに警告を出す。
- **個人情報のマスク**: ストアに公開する画像のため、撮影直前に DOM 上のメールアドレスらしきテキスト
  （署名中の Google アカウントなど。`#/protocol` の「作成者」欄に生の Protocol.createdBy が出る等）を
  `[masked-email]` に置換してから撮る。マスクした件数はログに出る。
- **テスト用プロジェクトで撮ること**: このオプションは実際にプロジェクトを作成・保存しながら画面を撮るため、
  本番データではなく `manual:check` 用のテストプロジェクト（サンプルプロトコルで作成されるもの）で撮影する。
  実データのプロジェクトを使い回さないこと。
- **実行例**:

  ```bash
  # 既定シーン（login → project → options → protocol → blocks → draft → export）を通しで実行し、5 枚すべて撮る。
  # --shots を付けたときだけ既定シーンが full ではなくこの並びになる（full は撮影処理を仕込んでいないため）
  npm run manual:check -- --shots

  # 1 枚だけ撮り直したいとき（対応するシーンだけ再実行。他の 4 枚は上書きされない）
  npm run manual:check -- export --shots
  npm run manual:check -- draft --shots
  ```

  `--shots` を付けない通常実行では、リサイズ・マスク・撮影・サマリのいずれも一切実行されない
  （既存の実行フローへの影響なし）。

### 目視でのみ確認する項目

ハーネスは DOM 上の検証までを自動化する。以下は Sheets / 別データを直接見て確認する:

- **手順6（旧プロジェクト）**: `model` 列導入前のシートを開くと文案に `{AI model}` が残り、note に置換案内が出る。
  `export` シーンには `--legacy` 相当の自動判定は入れていないため、旧シートを開いた状態で
  `npm run manual:check -- export` を回し、出力の note / プレースホルダの文言を目視で照合する。
- **手順7（FormulaVersions タブ）**: スプレッドシートの `FormulaVersions` タブで、新しい行の末尾に `model` 値が入り、
  旧行はそのまま（空欄）であることを確認する。

## 2. 手動チェックリスト（PR #19: Methods 文案）

| # | シーン | 操作 → 期待結果 | OK |
|---|---|---|---|
| 1 | `export` | `#/draft` 生成後に `#/export` で「Methods 用の文案」が出て、英語文に実モデル ID `(gemini-…)` と `version 0.1.0` が埋まる（`{AI model}` が残らない） | [ ] |
| 2 | `export` | 「英語版をコピー」「日本語版をコピー」で「〜の文案をコピーしました。」→ エディタに全文貼付できる | [ ] |
| 3 | `reload` | タブ再読み込み後もモデル ID が消えず残る（Sheets から復元） | [ ] |
| 4 | `modelswitch` | Options でモデルを切替えても文案のモデル ID は生成時のまま | [ ] |
| 5 | `editmodel` | `#/edit` で手編集保存後もモデル ID が元ドラフトのまま引き継がれる | [ ] |
| 6 | 目視 | 旧プロジェクト（model 列導入前）: 文案に `{AI model}` + note に置換案内 | [ ] |
| 7 | 目視 | `FormulaVersions` タブ: 新規行の末尾に model 値、旧行はそのまま | [ ] |

## 2b. 手動チェックリスト（issue #24: Google Picker で共有シートを開く）

Picker は **拡張の外（GitHub Pages）で本物の Google に繋がる**ため、jest / Playwright（すべて stub）でも Selenium ハーネスでも自動化していない。以下は完全に手動で確認する。

前提:

- GCP 側の準備が済んでいること（Picker API 有効化 / API キー（リファラー + API 制限）/ ウェブアプリ型 OAuth クライアント。すべて**拡張用クライアントと同一プロジェクト**。手順は [../README.md](../README.md)「Google Picker の設定」）
- `.env` に `PICKER_API_KEY` / `PICKER_WEB_CLIENT_ID` / `GCP_PROJECT_NUMBER` を設定済み
- ローカル検証なら追加で `.env` に `PICKER_PAGE_URL=http://localhost:8080/picker.html` を設定し、`npm run dev:picker` → `python -m http.server 8080 --directory hosted` → `npm run dev` の順で用意する（本番ページを使う場合はこの 3 行は不要）
- **他人のアカウントで作成し、自分に共有したスプレッドシート**（本拡張のスキーマで初期化済みのもの）を 1 つ用意する

| # | 操作 → 期待結果 | OK |
|---|---|---|
| 1 | 共有シートの ID を Popup の「スプレッドシート ID で開く」に入れて開く → エラー文言ではなく許可導線（「Google で許可する」「再試行」）が出る | [ ] |
| 2 | 「Google で許可する」→ 許可ウィンドウが開き、Picker に**そのシートが表示される**（「共有アイテム」タブを含む）。選択 → ウィンドウが閉じ、メインビューのタブが自動で開く | [ ] |
| 3 | 同じシートをもう一度開く → Picker を経由せずそのまま開ける（付与は永続する） | [ ] |
| 4 | 許可ウィンドウを×で閉じる → 何も壊れない（popup が残っていれば「キャンセル」表示） | [ ] |
| 5 | Picker で**拡張にログイン中とは別の Google アカウント**を選ぶ → Picker を表示せず警告が出る（トークンは破棄される） | [ ] |
| 6 | Drive 共有されていないシートの ID で試す → Picker に何も出ない → ページ上の案内と「すべてのスプレッドシートから選ぶ」が機能する | [ ] |
| 7 | `picker.html` を拡張を通さず直接ブラウザで開く → 「拡張機能から開いてください」と表示され、許可ボタンが押せない | [ ] |
| 8 | 退行確認: 自分で新規作成したプロジェクトの作成・保存・再オープンが従来どおり動く（Picker を経由しない） | [ ] |

## 3. トラブルシューティング

| 症状 | 見るところ |
|---|---|
| 「このブラウザまたはアプリは安全でない可能性があります」でログイン不可 | Google の自動化検知。**§0-1b の通常 Chrome で先にログイン**して認可をプロファイルにキャッシュする（最も確実）。ハーネス側も `--disable-blink-features=AutomationControlled` + `excludeSwitches('enable-automation')` を付与済みだが、Web ログイン自体を踏まないのが根本回避 |
| ログインが `bad client id` 系で失敗 | 拡張 ID（0-1）と GCP の OAuth クライアント設定の一致。同意画面のテストユーザー登録 |
| Picker で選択したのに拡張から開けない（§2b-2） | **Web OAuth クライアントが拡張用クライアントと同一 GCP プロジェクトにあるか**。`drive.file` の付与はプロジェクト単位なので、別プロジェクトだと選択しても読めない |
| Picker 画面が出ずエラーになる | `PICKER_API_KEY` の API 制限（Picker API が有効か）とリファラー制限（配信元 URL が一致するか）。ローカル検証時は `http://localhost:8080/*` の登録漏れが多い |
| 許可ウィンドウで「このアプリは確認されていません」等で進めない | 同意画面が Testing 状態のため、使用する Google アカウントがテストユーザーに登録されているか |
| `dist/manifest.json の client_id が未設定` で即終了 | `.env` の `OAUTH_CLIENT_ID` を設定して `npm run dev` し直す |
| ガード状態のプレースホルダで止まる | 前段シーンが未実行（例: `export` の前に `draft`）。順に実行するか既定通しで回す |
| Options でボタンが押せない（`element click intercepted`） | 同意の枠が画面を覆っている。ブラウザで枠のボタンを押す。ハーネスは枠が消えるのを待つ |
| クリップボード読み取りが取れない | 権限依存。UI の「コピーしました」メッセージで代替確認（ハーネスも fallback 済み） |
| 拡張が読み込まれていない | `.selenium-profile/` の Chrome で `chrome://extensions` から dist/ を再読込 → 「更新」 |

## 4. 結果メモ

| 日付 | 実施者 | 範囲 | 結果 / 症状 |
|---|---|---|---|
| 2026-11-18 | Claude（同意・送信の許可・保存前の確認は本人） | 既定の通し（login → project → options → full）、v0.10.0、claude-haiku-5-5 | 全シーン ✔。自動調整は目安 100 件に対し約 9,900 件で「要確認」、保存前の確認を本人が押して保存。作り直し（#3: 9,554 件）と export の Methods 文案（モデル ID・version 0.10.0）まで通過。途中で、保存前の確認の枠が閉じた後に「最初から作り直す」が上端の固定表示に隠れてクリックを取られる問題を直した |
| | | | |
