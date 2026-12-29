# UI 状態マトリクス

- **作成日**: 2026-04-20
- **位置付け**: [docs/ui-review-strategy.md](ui-review-strategy.md) §3 Tier 1。各画面 × 各状態 × 受入基準を網羅し、目視レビューと AI レビュー（Claude / Codex 等）の共通スペックとする。
- **本ドキュメントの status（重要）**: **一部 target spec（未実装含む / 実装より先行）** である。現実装の写しではない箇所があり、Playwright 等で固定化する前に必ず実装と照合すること。実装と乖離が見つかった場合は「spec と実装のどちらを正とするか」を明示してから両方を直す（ここを曖昧にすると stale spec がテストで固定化される）。既知ドリフトは各節の **⚠️ drift** 注記で示す。
- **使い方**: 新規画面・新規状態を実装したら、必ずこの spec に状態を追加してから着手する。AI にレビューを頼むときは「`docs/ui-states.md` の状態 X が満たされているか」を依頼の起点にする。
- **更新ルール**: 表示／非表示・ステータス文言・`hidden` 属性の真偽は **画面ごとの章で 1 行 1 状態** にし、後続の Playwright (Tier 2) で `expect(locator).toBeVisible()` / `toBeHidden()` の根拠として参照する。

## 0. 共通レイヤ

すべての画面で以下を満たすこと。

- `[hidden]` 属性が付いた要素は **画面に出ない**。これは [src/styles/globals.css](../src/styles/globals.css) の `[hidden] { display: none !important }` で固定されている。新規 CSS が `display:` を直書きする場合、stylelint が警告するので Tier 0 のルールに従う。
- `chrome.*` API が未注入の状態でも HTML 単体が読める（Playwright でローカル `file://` 読込み + `addInitScript` で `chrome` を差し替える前提）。
- ステータス領域（`#popup-status` / `#options-status` / `#app-status`）は **空文字にしない**。空のまま残すとユーザーが何待ちか分からない。

---

## 1. Popup (`src/popup/popup.html`)

ポップアップは「未ログイン」「ログイン済」の 2 状態。プロジェクト選択は常にログイン済の中。

### 状態 A: 未ログイン

- **可視**: `#popup-status` / `#popup-auth`（説明文 + Google ログインボタン）/ `#open-options`
- **不可視 (`hidden=true`)**: `#popup-projects`
- **`hidden` 属性**: `#popup-auth` → `false`, `#popup-projects` → `true`
- **ステータス文言**: `ログインが必要です。`
- **入力可能要素**: `#login-button`, `#open-options`
- **回帰観点**: `#login-button` と `#popup-recent` のボタンが**同時に画面に出ない**こと（過去の specificity バグ）

### 状態 B-0: ログイン済 / 最近のプロジェクト 0 件

- **可視**: `#popup-status`, `#popup-projects` 配下：`#popup-account`（email + ログアウト）/ 新規作成フォーム / 既存 ID で開くフォーム / `#open-options`
- **不可視**: `#popup-auth`, `#popup-recent-section`
- **`hidden` 属性**: `#popup-auth` → `true`, `#popup-projects` → `false`, `#popup-recent-section` → `true`
- **ステータス文言**: `新しいプロジェクトを作成するか、スプレッドシート ID から開いてください。`
- **`#popup-email`**: 取得成功時はログイン中の email、失敗時は `(不明)`
- **入力可能要素**: `#popup-create-title`, `#popup-create-form button[type=submit]`, `#popup-open-id`, `#popup-open-form button[type=submit]`, `#logout-button`, `#open-options`

### 状態 B-N: ログイン済 / 最近のプロジェクト N 件 (1 ≤ N ≤ 5)

- **可視**: 状態 B-0 のすべて + `#popup-recent-section`（`#popup-recent` に N 個の `<li><button>`）
- **`hidden` 属性**: `#popup-recent-section` → `false`
- **ステータス文言**: `最近のプロジェクトから選ぶか、新しく作成してください。`
- **回帰観点**: ボタン押下で `currentProject` が当該プロジェクトに更新され、メインビュータブが 1 回開く

### 状態 C: ログイン処理中

- **直前**: 状態 A
- **遷移**: `#login-button` クリック直後 → `#login-button.disabled = true`、`#login-error` は空、Google 認可ウィンドウが開く前提
- **遷移後**: `signIn()` の結果で状態 A（失敗）または 状態 B-* （成功）

### 状態 D: ログイン失敗（再表示）

- **可視/不可視**: 状態 A と同じ
- **`#login-error`**: `ログインに失敗しました。ブラウザに Google アカウントが追加されているか確認してください。`
- **`#login-button.disabled`**: `false` に戻り再操作可能

### エッジ

| ID | 入力例 | 期待される挙動 |
|---|---|---|
| E-Popup-1 | `#popup-create-title` が空のまま submit | `#popup-create-error` に「タイトルが必須」系メッセージ。メインビュータブは開かない |
| E-Popup-2 | `#popup-open-id` に存在しないシート ID | `#popup-open-error` に Meta タブ未検出メッセージ。タブは開かない |
| E-Popup-3 | プロジェクトタイトル 100 文字 | 横スクロール禁止。折返しか省略どちらでも良いが、`#open-options` ボタンに被ってはいけない |
| E-Popup-4 | `signOut()` 中に再クリック | `#logout-button.disabled` が一時的に `true`、完了後 `false` に戻る |

---

## 2. Options (`src/options/options.html`)

設定画面は単一状態。BYOK のキー入力のみ。

> ⚠️ **drift（実装との乖離）**: 本節のうち「マスク表示」「起動時 `読み込み中…`」「保存中の一時 disabled」「保存失敗時の赤系 UI」「`trim()` で空文字保存を抑止」「`type="password"` + `autocomplete="off"`」は **target spec（未実装）**。現実装（[src/options/bootstrap.ts](../src/options/bootstrap.ts)）は以下のみ：
> - 起動時に `chrome.storage.local` から Gemini / NCBI の値を読み、**生値を input に復元**（マスクなし）
> - `#options-status` は `"Gemini: 保存済み / NCBI: 未設定（3 req/s 枠）"` 形式で、`保存済み` or `未設定` の 2 値のみ。`読み込み中…` は出さない
> - 「保存」クリックで `chrome.storage.local.set` を 2 本並列発行し、成功時のみ `#options-status` を `"保存しました。"` に書き換える
> - `trim()` は行わない。空文字でも保存される。失敗時の UI は無い（`.catch` なし）
> - ボタンは保存中も disabled にならない
>
> Phase G（[ui-deep-test-plan.md](ui-deep-test-plan.md)）は **現実装に合わせたスモーク**を優先し、上記 target spec を満たす実装を追加するタイミングで本節と Phase G を同時更新する。

### 状態 A: 通常表示（現実装）

- **可視**: `.options__section` 全部 / `#gemini-api-key` / `#ncbi-api-key` / `#save-keys`
- **`#options-status`**: 起動完了後 `Gemini: 保存済み|未設定 / NCBI: 保存済み|未設定（3 req/s 枠）` のいずれかの組合せ
- **回帰観点**: `Gemini API Key` が空のまま「保存」してもクラッシュしない（成功ハンドラで `"保存しました。"` になる）

### 状態 B: 保存完了（現実装）

- **遷移**: `#save-keys` クリック → 2 本の `writeKey` 完了後に `#options-status` → `"保存しました。"`

### 状態 C（target / 未実装）: 保存実行中 / エラー

- 保存中ボタン disabled、失敗時赤系 UI、`trim()` 済み保存、空文字抑止 — 実装時にここを 1 節にまとめて昇格する

### エッジ

| ID | 入力例 | 期待される挙動 | status |
|---|---|---|---|
| E-Opt-1 | API Key に空白文字を含む長文 | `trim()` した上で保存、空文字抑止 | ⚠️ target |
| E-Opt-2 | NCBI Key だけ未入力 | OK。Gemini Key のみ保存される | 現実装で達成 |

---

## 3. App / メインビュー (`src/app/app.html`)

ハッシュルートで切り替わる。ルートは [src/app/router.ts](../src/app/router.ts) の `ROUTES` を正典とする。

共通レイアウト（[src/app/app.html](../src/app/app.html) 正典）:

- `header.app__header`: タイトル + `#app-status`（起動状態テキスト）+ `#app-context`（`aria-live="polite"`、ルート/プロジェクト文脈を読み上げる領域）
- `aside.app__sidebar > nav.app__nav`: SIDEBAR_ROUTES の各リンク
- `section#app-content`: 現在のビューがここに描画される

> `aria-live="polite"` は **`#app-context` にのみ** 付与されている。`#app-status` に aria-live を期待する記述は誤り。ルート遷移時のスクリーンリーダ通知は `#app-context` の更新で検証する。

### 状態 A: プロジェクト未選択（不正アクセス）

- **遷移条件**: `chrome.storage.local.currentProject` が無い状態で `app.html` を直接開いた
- **可視**: `#app-status` にプロジェクト未選択を示すメッセージ。`#app-content` はガード経由で「ホームに戻る」案内
- **回帰観点**: タブが落ちず、ポップアップに戻る導線が必ず 1 つ以上ある

### 状態 B: ホーム (`#/home`)

- **可視**: `home` ビュー（プロジェクトメタ情報・最終更新日時・ナビ説明）
- **サイドバー**: 全 10 項目がレンダリングされる。`home` 自体はサイドバーに含めない（`SIDEBAR_ROUTES`）

### 状態 C: 各ステップ（protocol / blocks / seeds / draft / validate / expand / edit / export / done / history）

| ルート | 主な可視要素 | エッジ |
|---|---|---|
| `#/protocol` | **入力形式ラジオは 2 モード**（`manual` / `file`）。`file` モードは `.md` / `.markdown` / `.docx` を同一 input（`accept=".md,.markdown,.docx"`）で受け、内部で拡張子 → `sourceType: markdown \| docx` に振り分ける。組入/除外基準は AI が元テキストから抽出するためこの画面では入力しない（[src/app/views/protocolView.ts:8-13](../src/app/views/protocolView.ts#L8-L13) 参照）。**再訪時**は 3 モード分岐（requirements.md §4.2「プロトコル画面の再訪・改訂フロー」、2026-06-13 実装済み）: ①未承認 draft あり → 本文プリセット済みフォーム + `.protocol__draft-status`（「⚠ 未保存の下書き」バッジ。保存済み表示と視覚的に区別する）+ `.protocol__notice`、②承認済み（`protocolDraftPersisted=true`）→ `.protocol__readonly`（summary dl + `.protocol__version-label`）+ 「このプロトコルを編集する」+ `.protocol__load-versions` でバージョン切替（過去版は読み取り専用 + `.protocol__old-note`）、③どちらも無し → 空フォーム。改訂保存時は `.protocol__revise-confirm` パネルで「ブロックを作り直すか」を確認（再抽出 / 既存維持 / キャンセル） | docx パース失敗で UI が固まらない |
| `#/blocks` | LLM 抽出のブロック候補一覧。承認 / 編集ボタン | 0 ブロックでも空状態 UI を出す |
| `#/seeds` | PMID リスト + include/exclude/maybe ボタン + interactive 拡張ログ | 0 件と N 件で見た目が分岐する |
| `#/draft` | 見出しの下に、経験のある研究者か図書館員に確認を求める注意書きを常に表示。検索式をブロックごとの一覧表で表示。元の式は開いて読める。テキストワードのコピーと査読用 HTML の保存ができる。LLM ドラフト検索式の表示 + 再生成ボタン。生成の進捗・エラーは `store.draftRun` で管理し（LLM コスト集計の setState による全ビュー再描画で表示が消えないように）、実行中は `.draft__tracker`（全体進捗トラッカー: 確定 `progress` バー + 「ステップ N / 総数」カウンタ + 生成/検証 2 フェーズのステッパー。生成はブロックごとに 骨格→MeSH→フリーワード→件数 の 4 サブステップを ✓/⟳/○ で表示）と、`.draft__status` の進捗ラベル + 経過時間（1 秒ごと更新）を併記。全体位置は `store.draftRun.progress`（`DraftRunProgressDetail`）から算出する。ボタンは「実行中…」で無効化 | エラー時は `.draft__error`（role=alert、枠付き）に「生成に失敗しました: …」を出し、ボタンは再試行可能に戻る |
| `#/validate` | 行ごとヒット数 / 捕捉率 / missed PMIDs | 結果待ちはスピナ、失敗時はリトライボタン |
| `#/expand` | 境界事例論文の対話判定 UI（**実験的機能・dev** バナー `.expand__dev` を冒頭に表示）。現式を 2 軸（MeSH 一段上 / フリーワード）で広げた拡張式の外側（margin = 拡張式 NOT 現式）から候補を拾う。取得（fetchBoundaryCandidates）の進捗・取得結果は `store.expandRun` で管理し（最後の AI 選定 LLM の setState による全ビュー再描画で表示が消えないように。draft と同じ思想）、取得中は `.expand__tracker`（プロトコル取得→拡張語の提案→外側を検索→重複除去→候補論文の取得→AI 選定 の **6 段階**を `draft__step` チップ ✓/⟳/○ で表示）+ `.expand__status` の現在段階ラベル + 経過時間（1 秒ごと更新）を出す。取得完了後の候補一覧・判定・ラウンド再検証・更新提案（`.expand__proposals`）はビュー側ローカル DOM（recordDecision / 再検証は LLM を呼ばず再描画されないため）。有効 seed 0 件のときは inside モード（`.expand__inside-banner`）: 既定ではチェックボックス `.expand__inside-specific`（`store.expandInsideStrategy`、silent 更新）が on で、トラッカーは「specific 式の設計」を含む **6 段階**、AI が設計した式・設計意図・ヒット数を `.expand__specific`（`.expand__specific-query` は `<pre>`）に表示し、フォールバック時は `.expand__specific-fallback` に理由を添える。チェックを外すと従来の **5 段階**（現式の上位）で `.expand__specific` は出ない（issue #93） | 0 件のときは理由別の案内（拡張語が出ない / margin 0 / 既存 seed と重複 / specific 式の上位がすべて既存 seed と重複）。取得失敗時は `.expand__error` に生のメッセージを出し、`store.expandRun.errorKind`（`classifyApiError`）が `permission` / `rate_limit` / `temporary` のときは `.expand__error-panel--<kind>`（`role="alert"`）で「次に何をすればよいか」を併記する（許可エラーは「Google で許可する（Picker 許可。成功で自動再取得）」＋「スプレッドシートを開く」の導線を出す。レート制限・一時障害は「もう一度取得する」ボタン）。分類できない失敗（`other`）は案内を出さない。取得中の自動リトライ・レート制御の待機は `.expand__api-wait`（`role="status"`）に待ち秒数と `N / 6 回目` を出す（`store.expandRun.apiWait`。issue #109） |
| `#/edit` | 「一覧表で読む」で保存前の編集も確認できる。変更したブロックと組み合わせの件数は隠す。ブロックカード一覧 + 鉛筆インライン編集 + 「AI に改善させる」プロンプト欄（文脈開示の details）+ diff 表示。編集中 md 全文は `store.formulaEditDraft`、ブロック単位 AI 改善の進捗/提案/エラーは `store.blockImprovement` で管理し（LLM コスト集計の setState による全ビュー再描画で editView が `container.innerHTML=''` ごと作り直されても消えないように。draft/expand と同じ思想。issue #39）、「新バージョンとして保存」の進捗/確認メッセージ/エラーは `store.formulaSave`、編集メモは `store.formulaEditNote` で管理する（保存完了の setState も同じ全ビュー再描画を起こすため。issue #42）。いずれも `formulaVersionId` が `currentFormulaVersionId` と一致するときだけ有効（stale なら無視）。`formulaSave` が持つ版は `saving` / `error` が保存前の版、`saved` は**保存で採番された新しい版**（＝保存直後の `currentFormulaVersionId`）で、`保存しました（version_id: …）` に出す ID もこの値。プロンプト欄の開閉・入力途中テキストのみビュー側ローカル DOM。編集メモは打鍵ごとの全ビュー再描画（開いている編集フォームが壊れる）を避けるため、確定時（`change`）にだけ store へ書き、保存時は入力欄の値を直接読む | 鉛筆ボタンはホバー / フォーカス時に可視化（常時は控えめ）。AI プロンプト欄を開いた直後は文脈が「読み込み中…」、取得後にシード論文・捕捉率を表示。取得中は該当ブロックの「AI に改善させる」ボタンが disabled になり `.edit__block-pending` を表示。diff ペインが空でも縦スクロールが出ない。保存中は `.edit__status` が「保存中…」でボタン disabled、成功で「保存しました（version_id: …）」（再描画後も残る）、失敗は `.edit__error`。保存成功で版が変わるため編集メモは自動的に空へ戻り、md を編集し直すと保存ステータスは消える |
| `#/export` | 各 DB 変換結果（CENTRAL / Embase(Dialog) / ClinicalTrials.gov / ICTRP）+ コピー / DL ボタン。末尾に「論文 Methods 用の文案」セクション（`.export__methods`）: 生成 AI 支援の開示定型文を英/日で表示し、各文の「コピー」ボタンでクリップボードへ。文中のモデル ID は `store.currentFormulaModel`（FormulaVersions.model 由来）、使用日は `store.currentFormulaAiFirstUsedOn` / `currentFormulaAiLastUsedOn`（無ければ `{date}` / `{使用日}` を残す）、拡張バージョンは manifest から埋める | 1 つも変換結果が無い時は完了ボタンを出さない。モデル情報の無い旧バージョンでは `{AI model}` プレースホルダを残し、note で置換を案内 |
| `#/done` | PubMed nbib DL 案内 + 次ステップ（tiab-review-plugin への引き継ぎ） | 「もう一度エクスポート」リンクで `#/export` に戻る |
| `#/history` | FormulaVersions の一覧 | 0 件のとき「まだバージョンがありません」を出す |

すべての状態で、サイドバーから別ルートへ遷移すると `#app-context`（aria-live=polite）のテキストが更新され、スクリーンリーダに現在地が通知される。`#app-status` は aria-live を持たないので、ポライトネス検証の対象は `#app-context` 側。

### 操作ツアー

ヘッダーの「ツアー」ボタン（`#app-open-tours`）から、画面の実物に枠を付けて案内するツアーを始める。暗幕は出さない。ツアーの文面（提案帯・一覧・カード・ボタン）は日英の辞書から引く。アプリ本体の既存の文言は切り替わらない。構成は [architecture.md](architecture.md) の「2.4 ヘルプツアー」。

| 状態 | 表示・操作 |
|---|---|
| 初回提案 | `#/home` の先頭に `#guide-suggest-band`（「ツアーで進める」「あとで」「今後表示しない」）。どのツアーにも完了・却下の記録が無く（1 本でも終えるか途中でやめた後は出ない）、実行中のツアーも無く、「今後表示しない」を選んでおらず、このセッションで「あとで」を選んでいないときだけ。提案するのは「はじめての流れ」。自動では開始しない |
| 一覧 | 「ツアー」ボタンで `#guide-tour-list` を開閉する。ツアーごとの見出し・説明・「始める」と、完了済みなら見出しに「済み」。末尾に表示言語の切り替え（「日本語」「English」の 2 つ。現在の言語が `aria-pressed="true"`）。外側のクリック・Esc で閉じる |
| 実行中 | 対象の枠（`.guide-tour-highlight`）と、見出し・本文・n / m・操作ボタンを持つカード（`.guide-tour-card`）。n は実際に表示した手順数、m は n と現在の条件で省略されない後続手順数の合計。カードは対象の下・上・左・右の順に置き、収まらなければ対象との重なりが最小の隅へ退避する。対象は再描画後に探し直す |
| 対象待ち | 対象が無い・見えない・画面外の間は枠を隠し、カードを画面の右下に置いて待機の一文（`role="status"`）を出す。指定ルートと違う画面なら「この画面へ移動」を出す（ガードを通る遷移） |
| 完了 | 最後の「完了」でカードを閉じ、済みを保存する。一覧から再実行できる |
| あとで / 今後表示しない | 「あとで」は現在のセッションの提案を止める。「今後表示しない」は自動提案の停止を保存する。どちらも一覧からは開始できる |
| 再開 | タブを閉じて開き直すと、保存済みの手順（`stepId` で照合）から再開する。「ツアーを終える」は却下を保存して終了する |
| 他タブ | 保存値を正とし、同じツアーの手順変更に追従する。終了・別ツアーへの置換では閉じる。追従自体では再保存しない |
| 言語切替 | 一覧の「日本語」「English」で切り替え、`chrome.storage.local` の `uiLanguage` に保存する。一覧・実行中のカード・提案帯・ヘッダーのボタンの文面がその場で切り替わる。手順の位置・保存値は変えず、カードへフォーカスを移さない |

#### ツアーの一覧

ツアーは 4 本。始められる条件を満たさないツアーは、一覧・提案・「?」メニューの「ここからツアーを始める」に出ない（実行中の再開は止めない）。条件は `src/app/guards.ts` の `evaluateGuards` と同じ判定に揃える。手順数は、条件で飛ばされる手順を数えない前の総数。

| ID（題） | 始められる条件 | 手順数 | 概要 |
|---|---|---|---|
| `getting-started`（はじめての流れ） | なし | 10 | サイドバーの案内 → プロトコル入力（解析済みなら飛ばす）→ ブロック承認（一覧・検索フィルター・承認。承認済みなら承認の手順を飛ばす）→ シード論文の登録欄 |
| `draft-and-optimize`（検索式の作成と自動調整） | `#/draft` を開ける（ブロック承認済み） | 8 | 自動調整の設定 → 開始 → 試行履歴 → 最終レビュー → 保留候補（枠内は押せない）→ 補助操作。履歴・最終レビュー・保留候補は自動調整を実行するまで画面に無く、対象待ちのまま「次へ」で進める |
| `expand-seeds`（シードの拡張） | `#/expand` を開ける（検索式がある） | 5 | 境界事例の取得（有効なシードがあれば式の外側から、無ければ式に当たる論文から最初のシードの候補を選ぶ）→ 候補の判定（i / e / m、n / p）→ 更新提案。候補と更新提案は取得・判定後に現れ、それまでは対象待ち |
| `edit-and-export`（編集と書き出し） | `#/edit` を開ける | 8 | ブロックの編集 → インスペクタ（ブロックを開くまで対象待ち）→ 新バージョンとして保存 → エクスポートの実行 → 変換結果（実行するまで対象待ち） |

AI の呼び出しや Sheets への保存を伴う操作（プロトコルの解析、ブロックの承認、自動調整の開始、境界事例の取得、編集の保存）を押させる手順は、押さなくても「押さずに次へ」で進める。エクスポートの実行は状態に痕跡が残らないため、完了では進まず「次へ」で進める。

#### 「?」メニュー

各画面の見出し（`#app-content` の最初の `h2`）の直後（兄弟。見出しの読み上げ名を変えないため子にはしない）に「?」ボタン（`.guide-help-btn`、`aria-haspopup="dialog"`）が入る。見出しが無い画面には出ない。押すとボタンの近くに `.guide-help-menu`（`role="dialog"`、`aria-label` は画面の見出し）が開く。

| 状態 | 表示・操作 |
|---|---|
| 項目 | 「ヘルプを読む」（公開ヘルプの該当節。`?lang=` は現在の表示言語）、「この機能の動画を見る」（該当章の開始秒つき。章が無い画面では出ない）、「ここからツアーを始める」（その画面にツアーがあり、今使えるときだけ）、「ツアーの一覧」。リンクは新しいタブで開く |
| 開閉 | 開くと最初の項目へフォーカスし、「?」は `aria-expanded="true"`。同じ「?」でもう一度押す・外側のクリック・項目の選択で閉じる。Esc で閉じるとフォーカスは「?」へ戻る。別の「?」を押すと付け替える |
| 選択 | 「ここからツアーを始める」はそのツアーを開始し、「ツアーの一覧」はヘッダーの一覧を開く。どちらもメニューは閉じる |
| 描き直し・言語切替 | 画面の描き直しで「?」が作り直されても、同じ画面の「?」があればメニューは開いたまま付け替わり、無くなる（別の画面へ移る）と閉じる。一覧の言語切替でメニューの文面と「?」の `aria-label` がその場で替わる |

「次へ」または対象の操作によるイベントで進む。現在の画面を開く手順は、その画面にいる状態で始めると飛ばす。現在の画面で満たされる手順の対象を押したときも進む。Esc は実行中のツアーを終了しない。カードはフォーカスを閉じ込めず、手順変更時に進むボタン（無ければ終了ボタン）へフォーカスを移す。

---

## 4. キーボードショートカット

`docs/ui-flow.md` で定義された i / e / m を含むキー操作は、対応するビューがアクティブな時のみ反応する。Tier 2 で `page.keyboard.press('i')` 等の基本確認を行う。

---

## 5. レビュー時のチェックリスト（人 + AI 共通）

新しい画面 PR をレビューする時は次の順で見る:

1. 該当画面の章をこの spec から探す
2. 状態 ID（例: B-N）を 1 つずつ手元 / Playwright で再現できるか確認
3. 「`hidden` 属性のもの」が本当に**画面に見えていない**か確認（DOM 属性ではなく **bounding box** または `getComputedStyle().display !== 'none'` で見る）
4. ステータス文言・エラーメッセージの文字列がここに書いてある通りか
5. アクセシビリティは Tier 3 axe で自動検出するが、`aria-live` / `<label for>` の書き忘れだけは目視でも見る

不一致を見つけたら、まずこの spec が正しいかを疑い、両者を一緒に直す。
