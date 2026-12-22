# sr-query-builder-plugin 要件定義書（草案 v0.1）

- **作成日**: 2026-04-17
- **ステータス**: 要件定義フェーズ（実装未着手）
- **対応サブモジュール**:
  - [tiab-review-plugin](../tiab-review-plugin/)（技術スタック参照）
  - [search-formula-developper](../search-formula-developper/)（移植元ロジックの参照）

## 1. プロジェクト概要

### 1.1 プロダクト名

**sr-query-builder-plugin**（MIT ライセンス・OSS の Chrome 拡張）

### 1.2 目的

システマティックレビュー（SR）／スコーピングレビューにおける文献検索式開発を、研究プロトコル入力から各データベース向け検索式の生成・検証・変換まで一気通貫で支援する。外部 CLI や Python 環境を必要とせず、ブラウザ単体で完結させる。

### 1.3 ユーザーストーリー（ハイレベル）

```
研究者: プロトコル（RQ / 組入除外基準 / 元テキスト）を入力（手入力 or md / docx アップロード）
  → AI が検索式ブロック（1〜5 個、PICO / PECO / PCC / SPIDER 等のフレームワークに依らない汎用構造）を抽出、ドラフト提示
  → 研究者がブロックを承認 or 編集（ラベル変更・統合・分割・結合式の調整）
  → AI が PubMed 検索式ドラフトを提案（ブロック設計、MeSH 考案、フリーワード、検索フィルターを考える。これは skills で実装）
  → 拡張が自動でシード論文捕捉率・行ごとヒット数・MeSH 分析を実施
  → AI が現式を 2 軸（MeSH 一段上 / フリーワード）で広げた拡張式の「外側」（margin = 拡張式 NOT 現式）から境界事例を数件ピックアップ、研究者が include/exclude を判定
  → include された外側論文から検索式の取りこぼしを可視化し、再検証・更新提案（§4.5）
  → 確定版の PubMed 検索式を CENTRAL / Embase / CT.gov / ICTRP に変換出力
  → 各 DB のダウンロード画面まで誘導（実際の nbib 取得はユーザーが手動）
```

### 1.4 スコープ境界

| カテゴリ | 本拡張の責務 | 責務外（他ツールに委譲） |
|---|---|---|
| プロトコル入力 | 手入力 / md / docx | — |
| 検索式作成 | AI ドラフト + 対話的ブラッシュアップ | — |
| 検索式検証 | シード捕捉率 / 行ごとヒット数 / MeSH 分析 / ブロック重複 | — |
| DB 変換 | CENTRAL / Embase(Dialog) / CT.gov / ICTRP | ERIC / Ovid（将来） |
| 抄録取得 | PubMed / CT.gov / ICTRP のダウンロード画面まで案内 | 実際のダウンロード操作 |
| スクリーニング | — | tiab-review-plugin |
| 重複除去 | — | tiab-review-plugin / 外部ツール |
| 全文 PDF 取得 | — | 別ツール |
| データ抽出 | — | 別拡張（未開発） |

## 2. 技術スタック

[tiab-review-plugin](../tiab-review-plugin/AGENTS.md) の構成に準拠：

| 項目 | 採用技術 |
|---|---|
| プラットフォーム | Chrome Extension Manifest V3 |
| UI | **ブラウザタブ全画面**（以降「メインビュー」と呼ぶ。Chrome の Side Panel API ではなく、`chrome.tabs.create({ url: chrome.runtime.getURL('app.html') })` で開く拡張オリジンのフルページ）+ Popup（拡張アイコンからプロジェクト選択等の補助操作）+ Options |
| 言語 | TypeScript / HTML / CSS |
| ビルド | webpack |
| 認証 | Google OAuth 2.0（`chrome.identity.getAuthToken`） |
| ストレージ | Google Sheets（主 DB）/ Google Drive（LLM ログの実体）/ `chrome.storage`（API キー、ローカルキャッシュ） |
| LLM（実装済み） | Gemini API / OpenRouter API / Anthropic API / OpenAI Responses API |
| docx パース | `fflate`（TS） |
| Node.js | ≥ 18 |

### 2.1 OAuth スコープ

```
https://www.googleapis.com/auth/drive.file          # Sheets 読み書き + LLM ログ保存用
```

`spreadsheets` スコープは要求しない。理由: センシティブスコープ（`spreadsheets` 等）を含むアプリを Production（一般公開）で運用するには、Google の OAuth 検証（app verification）を通す必要がある。検証を通さないまま Production に出すと「確認されていないアプリ」の警告が出たうえ、利用者 100 人で打ち止めになる（tiab-review-plugin が実際にこの上限に到達した実績がある）。一方 `drive.file` は非センシティブ（推奨）スコープに分類されるため、これ 1 本に絞れば OAuth 検証そのものが不要になり、利用者数の上限も付かない。Sheets API v4 は `drive.file` を正式な認可スコープとして受理する（公式ドキュメントに明記）ため、機能上の損失なくスコープを狭められる。本拡張が読み書きするのは本拡張自身が作成したスプレッドシートのみのため、`drive.file`（利用者が選択した／拡張が作成したファイルのみへのアクセス）でスコープを賄い、Sheets API の呼び出しもこの範囲で行う。GCP 側の OAuth 同意画面も 2026-08-15 に Production（一般公開）へ切り替え済み。

ユーザーのメールアドレスは OAuth スコープではなく、Chrome 拡張 API の `chrome.identity.getProfileUserInfo()` で取得する（§2.2 の `identity.email` permission を参照）。こちらはプロファイル情報の取得だけなので OAuth スコープを広げずに済む。

### 2.2 Manifest V3 要件

- `permissions`: `identity`, `identity.email`, `storage`
  - `identity.email` は `chrome.identity.getProfileUserInfo({ accountStatus: 'ANY' })` でユーザーのメールアドレスを取得するために必須。`created_by` / `decided_by` 列にはこの API で取得したメールを書き込む（OAuth の `userinfo.email` スコープは取得せず、Chrome の同期アカウント情報を使う）
  - メインビューを開く `chrome.tabs.create` は `"tabs"` permission が無くても動作する（`"tabs"` は他タブの URL / title / favicon など機微情報を読み取る場合にのみ必要）ため、`permissions` には含めない
- `host_permissions`:
  - `https://sheets.googleapis.com/*`
  - `https://www.googleapis.com/*`
  - `https://eutils.ncbi.nlm.nih.gov/*`（NCBI E-utilities）
  - `https://generativelanguage.googleapis.com/*`（Gemini API、将来拡張時に追加）
  - `https://id.nlm.nih.gov/*`（NLM MeSH RDF / SPARQL。MeSH 階層の取得）
- `oauth2.client_id` / `scopes`（上記 2.1）
- `action.default_popup`: `popup.html`（プロジェクト選択＋メインビュー起動）
- メインビューは `dist/app.html` に配置し、`chrome.tabs.create` で開く（Side Panel API は使わない）

## 3. データ設計

### 3.1 Google Sheets スキーマ

1 プロジェクト = 1 スプレッドシート = 1 Drive フォルダ。
タブは以下 10 個。

- Meta
- Protocol
- ProtocolBlocks
- SeedPapers
- FormulaVersions
- ValidationLog
- Conversions
- LLMApiLog
- Config
- OptimizationLog

プロジェクト識別子（`project_id`）と Drive フォルダ ID は **`Meta` タブに 1 行だけ保持**し、他タブの行には持たせない（1 スプレッドシート内は同一プロジェクトなので冗長）。
統合アプリはスプレッドシートの `Meta` タブを読めばプロジェクト ID と Drive 連携情報を取得できる。

**設計方針**: レビューの枠組みは PICO だけではない（PECO・PCC・SPIDER 等）。本拡張では固定の P/I/C/O カラムを持たず、「**1〜5 個の検索式ブロック**」を汎用的にモデル化する。各ブロックが `search_formula.md` の `#1`〜`#5` と 1:1 対応し、最終行の `combination_expression`（例: `#1 AND #2 AND #3`）でブロックを結合する。

**ブロック生成のフロー**（詳細は §4.2）:

1. ユーザーがプロトコルを入力（手入力 / md / docx）
2. `extract-protocol` skill がプロトコルを読み、**ブロックを自動抽出**してドラフトを生成（`block_label` も LLM が命名、ブロック数も LLM が決める）
3. ユーザーがメインビューで **承認 or 編集**（ラベル変更 / 統合・分割 / 順序変更 / 追加・削除）
4. 承認後に `Protocol` + `ProtocolBlocks` に保存

#### `Meta`

プロジェクトのアイデンティティ。**1 スプレッドシートに 1 行のみ**。プロジェクト作成時に書き込まれ、以後変更されない（`updated_at` 等は持たない）。

| 列 | 型 | 必須 | 説明 |
|---|---|---|---|
| project_id | string(uuid) | ✓ | 本拡張が UUID v4 で発行するプロジェクト識別子 |
| project_title | string | ✓ | ユーザーが付けたプロジェクト名 |
| spreadsheet_id | string | ✓ | 自己参照（デバッグ / 統合アプリ登録時の確認用） |
| drive_folder_id | string | ✓ | プロジェクトの Drive トップフォルダ ID。すべての付帯ファイル（`raw_protocols/`・`logs/`）はこの配下に配置 |
| schema_version | string | ✓ | 本拡張が書き込んだスキーマバージョン（例: `1.0`）。将来の移行用 |
| created_at | iso8601 | ✓ | |
| created_by | email | ✓ | プロジェクト作成者 |

> Drive の `drive_folder_id` があれば、拡張は「その配下の `logs/llm/{log_id}.json` を取りに行く」だけで LLM ログ本体にアクセスできる。`LLMApiLog.prompt_ref` / `response_ref` は将来的に folder 相対パス（`logs/llm/{log_id}.json`）に簡略化しても良い（MVP は絶対 URL のままで OK）。

#### `Protocol`

プロトコルのメタデータ。1 行 = 1 バージョン。

| 列 | 型 | 必須 | 説明 |
|---|---|---|---|
| version | int | ✓ | プロトコル改訂番号（1 から） |
| framework_type | enum | | `pico` / `peco` / `pcc` / `spider` / `custom` / null。LLM が推定してドラフトに入れ、ユーザーが変更可能。null 許容（custom と同義） |
| research_question | string | ✓ | RQ |
| inclusion_criteria | string | | 組入基準（改行区切り） |
| exclusion_criteria | string | | 除外基準（改行区切り） |
| study_design | string | | 対象デザイン（RCT / observational / any 等） |
| block_count | int | ✓ | 本プロトコルのブロック数（1〜5。`ProtocolBlocks` の整合性チェック用） |
| combination_expression | string | ✓ | ブロック結合式（例: `#1 AND #2 AND #3`、`(#1 AND #2) OR #3`）。MVP は全 AND を既定値としつつ、ユーザーが任意の論理式に編集可能。`search_formula.md` 最終行に出力される |
| source_type | enum | ✓ | `manual` / `markdown` / `docx` |
| source_filename | string | | アップロード時のファイル名（`manual` 時は null） |
| raw_text_ref | string(url) | | Drive に保存した元テキスト（`.md` / `.docx` から抽出したプレーンテキスト）の URL。`manual` 時は null |
| raw_text_preview | string | | 元テキストの先頭 500 文字（`manual` 時は null）。セル内で中身を一覧できるようにするため |
| raw_text_inline | string | | `manual` 時のフォーム入力（プロトコル全文テキストエリア）の本文を直接保存する。セル上限 50,000 字。`markdown` / `docx` では null（Drive 側が正本のため） |
| created_at | iso8601 | ✓ | |
| created_by | email | ✓ | |

> **元テキスト保存ポリシー**: `markdown` / `docx` アップロード時は Drive の `raw_protocols/{version}_{filename}.txt` に常に保存する（LLM ログと同じ監査性方針）。50,000 文字制限を気にせず原文を残せる。`manual` 入力は Drive を経由せず、`raw_text_inline` 列にシート上でそのまま保存する（セル上限に達することはほぼ想定しないが、超えた場合のみ §8 のフォールバックで Drive 退避→`raw_text_ref` 埋めへ切り替える）。いずれの経路でも監査に足る元テキストがプロジェクトに常に 1 箇所以上残る設計。

#### `ProtocolBlocks`

各ブロックの概念定義。1 行 = 1 ブロック（同じ `version` 内に 1〜5 行）。`search_formula.md` の `#N` と 1:1 対応。

| 列 | 型 | 必須 | 説明 |
|---|---|---|---|
| version | int | ✓ | `Protocol.version` への参照 |
| block_index | int | ✓ | 1〜5 |
| block_label | string | ✓ | LLM が付けたラベル。典型的には `Population` / `Intervention` / `Exposure` / `Concept` / `Context` / `Outcome` / `Sample` / `Phenomenon` / `Design` / `Evaluation` / `Research type` 等、または自由文字列。ユーザーが承認フェーズで書き換え可能 |
| description | string | ✓ | このブロックで捉えたい概念の自然言語記述。LLM の検索式生成プロンプト（`block-designer` skill）に渡す |
| ai_generated | bool | ✓ | LLM が生成したドラフトのままか、ユーザーが編集したか。監査用 |
| note | string | | 補足（なぜこの概念か、代替表現など） |

> **例**:
> - 介入研究 SR → `(Population, Intervention)` の 2 ブロック
> - 観察研究 → `(Population, Exposure)` の 2 ブロック
> - スコーピングレビュー → `(Population, Concept, Context)` の 3 ブロック
> - SPIDER（質的研究レビュー）→ `(Sample, Phenomenon of Interest, Design, Evaluation, Research type)` の 5 ブロック ← **上限**
> - 単純な有病率調査 → `(Population, Outcome)` の 2 ブロック
> - **ブロック数はフレームワークの要素数に固定しない**（issue #94）。1 ブロック = 検索式で AND 結合する 1 概念。P が「小児の肺炎」のように独立概念の AND で構成されるなら `(Children, Pneumonia, Intervention)` の 3 ブロックに分ける（同じ P に押し込むとブロック内で OR 結合されて「小児 OR 肺炎」になってしまう）。`extract-protocol` skill の prompt もこの方針で分割を指示する

#### `SeedPapers`

**方針**: ユーザーが入れた seed の入力履歴は**すべて保存する**（PMID が解決できなかった RIS 非 PubMed エントリも含む）。存在確認に失敗した PMID（タイポ・削除・統合済み等）や、そもそも PMID に辿り着けなかった RIS エントリは `is_valid=false` + `exclusion_reason` 付きで残し、検証ロジックではフィルタして無視する。これにより「入れたはずなのに消えてる」現象が起きず、監査要件（誰が何を入れようとしたか）も満たせる。

> **設計判断**: §11 当初案では PMID を取れなかった RIS エントリ用に `SkippedSeeds` タブを別途設ける案もあったが、タブを増やすと統合アプリ側の読み出しコストが上がるため、`SeedPapers` 内に `ingest_format=ris_no_pmid` 行として混在させ、`is_valid=false` フラグで検証対象から外す方式に統一した（§11 で確定）。

| 列 | 型 | 必須 | 説明 |
|---|---|---|---|
| pmid | string | | ユーザーが入力 / ファイルから抽出した PMID。`is_valid=false` の場合も値は保持（ユーザーがどの PMID を入れようとしたかの記録）。`ingest_format=ris_no_pmid` 行のみ null 可 |
| title | string | | PubMed E-utilities から自動取得。`is_valid=false` では null。`ris_no_pmid` 行のみ RIS の `TI` タグから直接転記 |
| year | int | | 同上。`ris_no_pmid` 行は RIS の `PY` / `Y1` から転記 |
| source | enum | ✓ | `initial`（初期登録） / `interactive`（対話的追加） |
| ingest_format | enum | ✓ | `pmid_direct`（ユーザーが PMID を直接入力）/ `nbib`（PubMed NBIB ファイル）/ `ris_pubmed`（RIS で `DB=PubMed` と明記）/ `ris_doi_resolved`（RIS 由来だが DOI を PubMed E-utilities で PMID に解決）/ `ris_pmid_field`（RIS の AN フィールドに PMID が入っていた）/ `ris_no_pmid`（RIS だが PMID に辿り着けなかった。検証対象外）/ `interactive`（対話的拡張で抽出） |
| original_db | string | | `ris_*` 由来の場合、RIS の `DB` タグに書かれていた元 DB（`PubMed` / `Embase` / `CENTRAL` / `Scopus` 等）。監査用。`pmid_direct` / `nbib` / `interactive` の場合は null |
| is_valid | bool | ✓ | E-utilities で存在確認できたか。検索式の捕捉率計算等ではこの列が `true` の行のみ対象にする。`ris_no_pmid` は常に `false` |
| exclusion_reason | enum | | `is_valid=false` の理由: `pmid_not_found`（E-utilities で PMID 不在）/ `duplicate_pmid`（同プロジェクト内で既存）/ `user_removed`（ユーザーが「削除」で論理削除）/ `user_disabled`（ユーザーがチェックボックスで一時無効化。再有効化で `is_valid=true` に戻る）/ `no_pmid_resolved`（RIS から PMID を一切解決できなかった）。`is_valid=true` では null |
| original_payload_ref | string(url) | | `ris_no_pmid` 行のみ、元 RIS エントリ全体を Drive の `raw_protocols/skipped_seeds/{seed_id}.ris` として保存した URL。他形式では null |
| user_decision | enum | | `include` / `exclude` / `maybe`（interactive 時必須） |
| decided_at | iso8601 | | |
| decided_by | email | | |
| note | string | | |

#### `FormulaVersions`

| 列 | 型 | 必須 | 説明 |
|---|---|---|---|
| version_id | string(uuid) | ✓ | |
| parent_version_id | string(uuid) | | 派生元バージョン |
| protocol_version | int | ✓ | この検索式が拠って生成された `Protocol.version`。プロトコル改訂後も当時の要件文脈を復元するためのキー |
| protocol_snapshot_ref | string(url or inline) | ✓ | 生成時点のプロトコル元テキストの**凍結スナップショット**。`markdown` / `docx` 経路ではその版の `Protocol.raw_text_ref` の Drive ファイル ID（= `raw_protocols/{version}_{filename}.txt` の ID）をコピー。`manual` 経路では同版の `Protocol.raw_text_inline` 本文をそのまま格納する。Protocol 側が後から編集された場合に備え、FormulaVersions タブ側で独立にスナップショットを持つ（追記型・上書きなし） |
| formula_md | string | ✓ | `search_formula.md` 派生フォーマットのマークダウン全文（`#N` 数値行に加え `#RCTfilter` のような名前付きブロックを許可。§4.4 参照） |
| created_by | enum | ✓ | `ai_draft` / `user_edit` / `auto_optimize` |
| created_at | iso8601 | ✓ | |
| note | string | | 変更理由・コメント |
| model | string | | この版の作成を支援した LLM モデル ID（例: `gemini-3.5-flash`）。`ai_draft` では生成に使ったモデル、`user_edit` では元ドラフトのモデルを引き継ぐ。`#/export` の「論文 Methods 用の文案」に埋め込む。**既存シートとの位置互換のため列は必ず末尾に追加する**（列導入前の行は空 = null 扱い） |
| saved_by | string(email) | | 保存した人のメール。古い行は null |
| app_version | string | | 保存時の拡張バージョン。Methods 文案で優先する |
| models_used | string | | 寄与した AI モデル ID を重複なく `;` 区切りで記録。手編集では元の版と採用した AI 提案のモデル、自動調整では初期式にした版と run のモデルを併合する（AI を呼ばずに終わった run のモデルは数えない） |
| ai_first_used_on | string(date) | | `models_used` に寄与した AI 呼び出しの最初の日（UTC、`YYYY-MM-DD`）。使える応答が返った呼び出しだけを、`LLMApiLog.timestamp` と同じ時刻で数える。`ai_draft` は式の生成の呼び出し、`auto_optimize` は run の呼び出し（外側の確認は式に寄与しないので除く）と初期式にした版、`user_edit` は元の版と採用した AI 提案を併合する。プロトコルからのブロック抽出や、採用しなかった提案の呼び出しは数えない。AI を使っていない版と、列の導入前の版では空。日付の無い版から派生して新しく AI を使った版では、最初の日が分からないのでこの列だけ空にする |
| ai_last_used_on | string(date) | | 同じ数え方での最後の日（UTC）。2 つの日付は `#/export` の Methods 文案に入れ、空のときはプレースホルダを残す |

> `formula_md` は 50,000 文字上限に当たる可能性は低いが、超えた場合は Drive へ退避して URL を格納する（`LLMApiLog` と同方針）。
>
> **履歴保持ポリシー**: `Protocol` タブと `FormulaVersions` タブはいずれも**追記型・上書き禁止**。`Protocol.version` は改訂のたびに新しい行を追加する。`FormulaVersions` は生成のたびに新しい `version_id` + `protocol_version` + `protocol_snapshot_ref` を記録し、過去の検索式がどのプロトコル版・どの元テキストから出たかを後から再現できる状態を保つ。

#### `ValidationLog`

| 列 | 型 | 必須 | 説明 |
|---|---|---|---|
| validation_id | string(uuid) | ✓ | |
| version_id | string(uuid) | ✓ | `FormulaVersions` への参照 |
| check_type | enum | ✓ | `line_hits` / `final_query` / `mesh` / `block_overlap` |
| total_hits | int | | 全体ヒット数（該当時） |
| capture_rate | float | | シード捕捉率（該当時） |
| captured_pmids | string | | カンマ区切り |
| missed_pmids | string | | カンマ区切り |
| detail_ref | string(url) | | 詳細レポート（行ごと内訳など）の Drive URL |
| executed_at | iso8601 | ✓ | |

#### `Conversions`

| 列 | 型 | 必須 | 説明 |
|---|---|---|---|
| conversion_id | string(uuid) | ✓ | |
| version_id | string(uuid) | ✓ | 変換元バージョン |
| target_db | enum | ✓ | `central` / `dialog` / `clinicaltrials` / `ictrp` |
| converted_formula | string | ✓ | 変換後マークダウン |
| warnings | string | | コンバータが出した警告 |
| exported_at | iso8601 | ✓ | |

#### `LLMApiLog`

| 列 | 型 | 必須 | 説明 |
|---|---|---|---|
| log_id | string(uuid) | ✓ | |
| timestamp | iso8601 | ✓ | |
| provider | enum | ✓ | `gemini` / `openai` / `anthropic` / `openrouter` |
| model | string | ✓ | モデル名（例: `gemini-2.5-pro`） |
| purpose | enum | ✓ | `draft_block` / `draft_agent` / `suggest_mesh` / `expand_freeword` / `design_filter` / `pick_boundary` / `pick_seed` / `design_specific_query` / `expand_recall` / `interpret_result` / `extract_protocol` / `improve_block` / `optimize_query` / `annotate_lost_sample` / `other` |
| prompt_ref | string(url) | ✓ | Drive に保存した full prompt JSON の URL |
| response_ref | string(url) | ✓ | Drive に保存した full response JSON の URL |
| prompt_summary | string | | 先頭 500 文字の抜粋（セル内表示用） |
| tokens_in | int | | |
| tokens_out | int | | |
| latency_ms | int | | |
| cost_estimate_usd | float | | プロバイダごとの単価で推定 |
| error | string | | 失敗時のエラーメッセージ |
| model_reported | string | | 応答が報告した実際のモデル版。応答に無ければ null |
| prompt_version | string | | purpose ごとのプロンプト版。抽出の分岐は `+anthropic` / `+standard` で区別 |
| executed_by | string(email) | | 呼び出しを実行した人のメール |

末尾追加の列は後方互換とし、Meta.schema_version は変更しない。追記前にセッション中一度、古い見出しが新見出しの先頭に一致するときだけ更新する。想定外の見出しは警告して維持する。ログ保存失敗は LLM の成功値・元の例外・費用集計に影響しない。

Drive の prompt.json は `log_id`, `timestamp`, `provider`, `model_requested`, `purpose`, `prompt_version`, `executed_by` を先頭に持ち、呼び出し側の値は `options_requested_by_caller`、実際の送信設定は `generation_settings_sent` に区別する。Gemini の変換済みスキーマは `response_schema_sent` に記録する。response.json は `model_reported` と `provider_reported` を持ち、生応答は `raw` に保持する。

> 50,000 文字制限を回避しつつ監査性を確保するため、フル payload は Drive の `{drive_folder_id}/logs/llm/{log_id}.json` として保存し、Sheet には URL と要約のみ格納する。

#### `Config`

| 列 | 型 | 必須 | 説明 |
|---|---|---|---|
| key | string | ✓ | 設定キー（`llm_provider`, `llm_model`, `export_nbib_count` など） |
| value | string | ✓ | |

> API キー本体は Sheet には保存せず、`chrome.storage.local` のみに保存する。

#### `OptimizationLog`

自動調整の基準・結果と、人による保留候補の除外・取り消しを、1 出来事 1 行で追記する。
行どうしは `run_id` で結び、過去の行は上書きしない。
関係しない列は空欄にする。

| 列 | 型 | 説明 |
|---|---|---|
| event | string | run_started / run_finished / candidate_excluded / candidate_exclusion_undone |
| run_id | string | 実行 ID |
| recorded_at | string(datetime) | 記録日時 |
| recorded_by | string(email) | 操作した人。取得できなければ空 |
| app_version | string | 開始時の拡張バージョン |
| max_hits | string(number) | 開始時の目安件数 |
| max_iterations | string(number) | 実際の反復上限。再開時は残予算 |
| seed_count | string(number) | 開始時のシード数 |
| model | string | 開始時に決まったモデル |
| resumed_from_run_id | string | 再開元の run ID。再開時のみ |
| status | string | 終了状態。achieved / needs_review / stopped / error |
| stop_reason | string | 終了時の停止理由（あれば） |
| final_hits | string(number) | 最良候補の件数（あれば） |
| captured_seed_count | string(number) | 最良候補の捕捉シード数（あれば） |
| candidate_id | string | 除外・取り消しの対象候補 ID |
| candidate_fingerprint | string | 対象試行の fingerprint |
| note | string | エラー文。メールと 20 文字以上の英数字を伏せ、200 文字まで |

`SkippedSeeds` を増やさない判断の例外として、独立したタブを設ける。
自動調整の証跡は人の監督と再現の記録で、既存のどのタブとも行の意味が違い、混ぜると読む側が行の種類で振り分ける必要が生じるためである。
タブの追加も末尾への列追加と同様に後方互換とし、`Meta.schema_version` は変更しない。
既存プロジェクトでは初回の記録時にタブを作り、見出しを書く。
記録失敗は警告にとどめ、自動調整と除外・取り消しの操作を待たせない。

### 3.2 chrome.storage スキーマ

| キー | 値の形 | 用途 |
|---|---|---|
| `apiKeys.gemini` | string | Gemini API キー（BYOK） |
| `apiKeys.openai` | string | OpenAI API キー（BYOK） |
| `apiKeys.anthropic` | string | Anthropic API キー（BYOK） |
| `apiKeys.openrouter` | string | OpenRouter API キー（BYOK） |
| `currentProject` | `{ projectId, spreadsheetId, driveFolderId, title }` | 現在開いているプロジェクト |
| `recentProjects` | 上記の配列（最大 10） | クイック切替 |
| `llmLogCache` | `LLMApiLog` の直近 N 件（送信前キュー含む） | オフライン耐性 |

### 3.3 Google Drive 構造

プロジェクト作成時に、Drive 配下にトップフォルダを 1 つ作り、その中にスプレッドシート本体と付帯ファイル用のサブフォルダを配置する。トップフォルダの ID は `Meta.drive_folder_id` に保存され、以後すべての付帯ファイルはこの相対配下に置かれる。

```
マイドライブ/
└── sr-query-builder/
    └── {project_title}_{project_id_short}/     ← drive_folder_id が指すフォルダ
        ├── spreadsheet                         # Google Sheets 本体
        ├── raw_protocols/
        │   └── {version}_{source_filename}.txt   # Protocol の元テキスト（md / docx から抽出）
        └── logs/
            ├── llm/
            │   └── {log_id}.json        # LLMApiLog の full payload
            └── validation/
                └── {validation_id}.json  # ValidationLog の詳細データ
```

統合アプリや他ツールはスプレッドシートの `Meta` タブから `drive_folder_id` を取得し、上記既知の相対パスで各ファイルに直接アクセスできる（全ファイルをリストアップするような Drive 検索は不要）。

## 4. 機能要件（MVP）

### 4.1 プロジェクト管理

#### 新規プロジェクト作成フロー

1. ユーザーがプロジェクトタイトルを入力
2. `project_id`（UUID v4）を発行
3. **Drive トップフォルダを作成**（`マイドライブ/sr-query-builder/{project_title}_{project_id_short}/`）→ `drive_folder_id` 取得
4. トップフォルダ配下に `raw_protocols/` / `logs/llm/` / `logs/validation/` のサブフォルダを作成
5. 新規スプレッドシートを作成（`spreadsheets.create`）→ `spreadsheet_id` 取得。Sheets API はマイドライブ直下にしか作成できないため、この時点ではまだトップフォルダの外にある
6. 作成したスプレッドシートを Drive API `files.update`（`addParents` / `removeParents`）でトップフォルダ配下へ移動
7. スプレッドシートに 9 タブを初期化
8. `Meta` タブに 1 行書き込み（`project_id` / `drive_folder_id` / `spreadsheet_id` / `schema_version=1.0` 等）
9. `chrome.storage.currentProject` に `{ projectId, spreadsheetId, driveFolderId, title }` を保存

#### 既存プロジェクト選択

- Drive Picker でスプレッドシートを選択
- `Meta` タブを読んでスキーマ検証（`schema_version` 確認、必須列存在確認）
- `drive_folder_id` を取得して `chrome.storage` に保存

#### プロジェクト切替

- `recentProjects` からワンクリック

### 4.2 プロトコル入力

入力形式は 3 系統。いずれも最終的に LLM による **ブロック自動抽出 → ユーザー承認・編集** のフローに合流する。

#### 入力形式

入力 UI は 3 系統で**排他**。どの系統でも、最終的に 1 本のプロトコル全文テキストが `extract-protocol` skill に渡り、RQ・組入/除外基準・ブロックが自動抽出される（ユーザーは次の「ブロック承認」画面で編集する）。入力フォーム側には RQ / 組入 / 除外基準の個別欄は**持たせない**（情報入力を二度手間にしないため）。

| 形式 | 処理 |
|---|---|
| 手入力 | プロトコル全文の 1 つのテキストエリアに貼り付け。そのまま `extract-protocol` skill に渡す |
| `protocol.md` アップロード | テンプレート（[templates/rq_template.md](../search-formula-developper/templates/rq_template.md)）互換のマークダウンを Drive に保存後、テキストを `extract-protocol` skill に渡す |
| `.docx` アップロード | `fflate` ベースの抽出（zip 展開 + `word/document.xml` 走査）でプレーンテキスト化 → Drive に保存 → `extract-protocol` skill に渡す |

#### ブロック抽出・承認フロー

1. **LLM 抽出（`extract-protocol` skill）**: 元テキストから `framework_type`・`research_question`・`inclusion_criteria` / `exclusion_criteria`・1〜5 個のブロック（`block_label` + `description`）・既定の `combination_expression`（全 AND）をドラフト出力
2. **ユーザー承認 UI**: メインビューでブロック一覧を表示。各ブロックは以下が編集可能：
   - `block_label`（自由文字列）
   - `description`
   - 順序変更（ドラッグ or 上下ボタン）
   - 追加 / 削除（上限 5）
   - `combination_expression` の編集（既定 `#1 AND #2 AND ...`、必要なら `(#1 AND #2) OR #3` 等に変更可）
3. **保存**: 承認時に `Protocol` に 1 行、`ProtocolBlocks` に `block_count` 行を追記（同じ `version` で紐付け）。ユーザーが編集したブロックは `ai_generated=false` で記録

> 手入力かつ元テキストが空の場合は LLM 抽出をスキップし、空のブロック 1 行でユーザーにゼロから編集させる。

#### プロトコル画面の再訪・改訂フロー（2026-06-13 確定）

ブロック承認後に `#/protocol` へ戻ったときの表示と、確定済みプロトコルの改訂手順。`Protocol` タブの追記型 versioning（§3.1）を UI 側から使えるようにする。

**再訪時の表示（優先順）**

1. store に未確定の `protocolDraft` があればそれを復元表示（同一セッション内の入力途中を失わない）
2. なければ Sheets の `Protocol` タブから**最新バージョンを読み込んで表示**（リロード後も確定済み内容が見える）
3. どちらもなければ従来どおり新規入力フォーム

**確定済みプロトコルの表示モード**

- 確定済みバージョンは**読み取り専用で表示**し、「編集する」ボタンを押して初めて編集モード（確定値プリセット済みフォーム）に入る。誤編集と意図しないバージョン分岐を防ぐ
- プロトコル画面に**バージョン切替 UI**（ドロップダウン等）を置き、過去バージョンを読み取り専用で閲覧できる
- 旧バージョン閲覧中も「このバージョンをベースに編集」を許可する。保存すると**最新 version + 1 として追記**（履歴は直線のまま。ブランチは作らない）

**改訂保存時の分岐**

編集モードで保存する際、「検索ブロックを作り直しますか？」を確認ダイアログで尋ねる：

| 選択 | 挙動 |
|---|---|
| 作り直す | 修正後プロトコルで `extract-protocol` skill を再実行し、初回と同じ `#/blocks` 承認フローへ遷移。承認時に新しい `Protocol.version` + `ProtocolBlocks` を追記 |
| 作り直さない | 新しい `Protocol.version` を追記し、**既存ブロック定義を新 version の行として `ProtocolBlocks` にコピー追記**する。どのバージョンでも Protocol ↔ ProtocolBlocks が同一 `version` で 1:1 に揃い、監査ログとして一貫する |

いずれの場合も `Protocol` タブは追記のみ（上書き禁止・既存ポリシーどおり）。**元のプロトコルは旧 version 行としてすべて保持される**。

**下流状態のリセット**

新しい `Protocol.version` が確定した時点で、store の検索式系状態（`currentFormulaVersionId` / `currentFormulaMarkdown` 等）をクリアし、ウィザードをブロック承認以降からやり直させる。旧プロトコル由来の検索式は `FormulaVersions` に `protocol_version` 付きで残るため失われない（§3.1 履歴保持ポリシー参照）。

### 4.3 シード論文登録

**MVP 方針**: 本拡張の検証ロジック（シード捕捉率チェック等）は PubMed 検索結果に対して行うため、**PubMed にインデックスされていない論文は seed として扱えない**。ただし、ingest 時に投入されたエントリは**すべて `SeedPapers` に保存**し、検証対象外のものは `is_valid=false` + `exclusion_reason` のフラグ付きで残す。検証ロジックは `is_valid=true` の行のみ対象にする。

これには以下が含まれる：

- E-utilities で存在確認が取れなかった PMID → `exclusion_reason=pmid_not_found`
- RIS から PMID に辿り着けなかったエントリ（DB タグなし・DOI 解決失敗等） → `exclusion_reason=no_pmid_resolved`、`pmid` 列は null、元 RIS エントリ本体は Drive に退避

タブを増やさない設計（§3.1 設計判断参照）のため、`SeedPapers` 内で全 ingest 履歴を一元管理する。

#### 受付フォーマットと必ず実行する存在確認

| 入力方法 | 処理 |
|---|---|
| **PMID 直接入力** | 各 PMID を E-utilities で fetch。成功 → `ingest_format=pmid_direct, is_valid=true`、title/year 補完。失敗 → `is_valid=false, exclusion_reason=pmid_not_found` でそのまま保存（title/year は null） |
| **NBIB アップロード** | 各エントリから PMID 抽出 → E-utilities で fetch（NBIB も古い / 統合された PMID が残り得るため **必ず確認**）。成功/失敗は直接入力と同じロジック。`ingest_format=nbib` |
| **RIS アップロード** | エントリごとに PMID 解決（下記 RIS ロジック）→ PMID が取れたら E-utilities で fetch → 成功/失敗フラグ付きで保存。PMID 自体が取れなかったエントリは `ingest_format=ris_no_pmid, is_valid=false, exclusion_reason=no_pmid_resolved` で同タブに保存し、元 RIS エントリ本体を Drive に退避 |

#### RIS ingest ロジック（エントリごと）

各エントリを順に以下の順序で判定。**最初にヒットした経路でその行の `ingest_format` と `original_db` を決定する**。PMID 取得後は上記と同じ E-utilities 存在確認ステップに入る。

1. `DB` タグが `PubMed` → `ingest_format=ris_pubmed`, `original_db=PubMed`
2. `AN`（PubMed-AN）タグ等に純粋な PMID が入っている → `ingest_format=ris_pmid_field`, `original_db=<DB タグ値 or null>`
3. `DO`（DOI）タグが存在 → E-utilities `esearch` で `{doi}[aid]` を検索 → 1 件に解決できたら PMID 補完 → `ingest_format=ris_doi_resolved`, `original_db=<DB タグ値>`
4. 上記いずれでも PMID に辿り着けない → `ingest_format=ris_no_pmid, is_valid=false, exclusion_reason=no_pmid_resolved` として `SeedPapers` に追加（`pmid` は null、`title` / `year` は RIS から転記）。元 RIS エントリ本体は `{drive_folder_id}/raw_protocols/skipped_seeds/{seed_id}.ris` に保存し、`original_payload_ref` に URL を格納

#### 重複 PMID の扱い

- 同一プロジェクト内で既に `is_valid=true` の同 PMID 行が存在する場合は、2 回目の ingest は `is_valid=false, exclusion_reason=duplicate_pmid` で追記（監査用に入力履歴を残すため、上書きや完全スキップはしない）
- ユーザーがチェックボックスで行を一時的に無効化した場合は `is_valid=false, exclusion_reason=user_disabled`（チェックを戻すと `is_valid=true, exclusion_reason=null` へ復帰）
- ユーザーが「削除」ボタンを押した場合は `is_valid=false, exclusion_reason=user_removed`（論理削除。再有効化 UI は提供しない）

#### ingest サマリ UI

- ingest 完了後、「登録: N 件（有効 K 件 / 無効 N-K 件）」のサマリを表示。無効内訳として `pmid_not_found` / `duplicate_pmid` / `no_pmid_resolved` の件数を列挙
- **無効（`is_valid=false`）**: `SeedPapers` に残るが検証対象外。ユーザーは一覧から「再試行」「チェックボックスで無効化」「削除」「そのまま残す」を選べる
  - **有効/無効チェックボックス**: 一覧の各行（有効行・`user_disabled` 行）の左端にチェックボックスを置く。OFF で `is_valid=false, exclusion_reason=user_disabled` に書き換え、行は一覧に表示されたまま（グレーアウト）。ON で `is_valid=true, exclusion_reason=null` に復帰する。完全に見えなくなる無効化を避け、いつでも往復できる一時除外として扱う
  - **「削除」ボタンは論理削除**に統一する（物理削除は行わない）。押下時の挙動は当該行を `is_valid=false, exclusion_reason=user_removed` に書き換えるだけで、行自体は `SeedPapers` に残す。§4.3 冒頭の「ingest されたものはすべて保存する」監査性方針と整合させるため。削除後はデフォルト一覧から消える
  - 再 ingest で同じ PMID が入ってきた場合も、既に `user_removed` / `user_disabled` 付きの行があれば `exclusion_reason=duplicate_pmid` の新規行を追記する（上書きしない）。「ユーザーが一度削除・無効化した事実」を監査ログとして残すため（`user_disabled` の復帰はチェックボックスで行う）
  - 一覧 UI はデフォルトで `is_valid=true` と `user_disabled` の行を表示し、「取込失敗・削除済みの行も表示」トグルで全件見られるようにする（ノイズで一覧が圧迫されるのを防ぐ）。`ris_no_pmid` 行は無効行ビュー上で別グルーピング表示し、タイトルと元 DB から手動で PMID を補完できる「PMID を入力する」ボタンを提供（補完成功時は新規 `pmid_direct` 行として追記、元の `ris_no_pmid` 行は `note` に紐付けを残す）

#### その他

- シード論文がない場合はスキップして次へ（§4.5 で対話的に追加）
- 対話的拡張（§4.5）で追加された seed は常に PubMed 由来なので `ingest_format=interactive`、`original_db=null`

### 4.4 検索式ドラフト作成（LLM、skills 構成）

AI による検索式作成を **4 つの skill（モジュール）** に分解する（各 skill は独立した LLM プロンプト＋後処理を持つ）。`search-formula-developper/.claude/skills/` の思想を Chrome 拡張内に移植するイメージ。

| Skill 名 | 責務 | 入力 | 出力 |
|---|---|---|---|
| `block-designer` | 各ブロック（`ProtocolBlocks` の 1 行）を検索式の 1 行 `#N` に展開する骨格設計 | ブロック description + RQ + seed 論文タイトル（あれば） | ブロックごとの概念骨格（MeSH 要件とフリーワード要件の振り分け） |
| `mesh-suggester` | 各ブロックに対応する MeSH 記述子を提案 | ブロック概念 + seed PMIDs の MeSH 要約（カバレッジ／MajorTopic／qualifier、あれば） | MeSH 候補リスト（階層情報付き） |
| `freeword-designer` | tiab / ti / ab 向けのフリーワード・同義語を展開 | ブロック概念 + MeSH 候補 + seed 論文のタイトル/抄録サンプル（あれば） | フリーワード候補（近接演算子付与も含む） |
| `filter-designer` | 下記ルールに従い検索フィルタを提案 | プロトコル + `study_design` + （必要時）検索結果件数 | `Filters:` 行（適用するフィルタのみ列挙） |

#### `filter-designer` の厳格ルール（LLM 過剰フィルタ対策）

LLM は検索式生成時に、プロトコルに書かれていないフィルタ（`English[lang]` / `Humans[mh]` / 年代制限など）を勝手に追加しがちで、結果として**本来捕捉すべき論文を漏らす**ケースが頻発する。本 skill はこのドリフトを抑えるために、以下のホワイトリスト方式で動作する。

**デフォルトで適用するフィルタ**:

| 条件 | 適用するフィルタ |
|---|---|
| `study_design` が `RCT` / `randomized trial` を示し、RCT 以外のデザインを含まない（non-RCT・quasi-randomised 等は RCT と数えない） | **Cochrane Highly Sensitive Search Strategy（PubMed 版・2024 改訂版・sensitivity-maximizing バージョン）** を RCT ブロックとして挿入。最終結合式に `AND #RCTfilter` を追加。フィルタ文字列の冒頭に `# Cochrane HSSS PubMed 2024 (sensitivity-maximizing)` というコメント行を入れて版を明示する |
| プロトコルに年代指定あり（例: 組入基準に "2015 年以降" 等の明示） | その年範囲で `("YYYY/MM/DD"[Date - Publication] : "YYYY/MM/DD"[Date - Publication])` を追加 |

RCT と observational / cohort 等のデザインが混在する場合は RCT フィルタを既定で付けず、見つかった語を含む理由を `#/blocks` と生成完了後の `#/draft` に表示する。`#/blocks` の検索フィルターの明示的な選択（全解除を含む）は生成にも優先して反映し、その場合は既定判定の理由を表示しない。初期式生成では年代フィルタを追加しない。
手動で空のブロック下書きを始めた場合も、フィルターの選択は未設定（自動推論）のままとする。チェック状態は研究デザインから決まり、混在デザインでは既定判定の理由を表示する。

ブロック内で複数語を OR 結合するとき、フリーワードの引用符・括弧の外にある大文字の AND / OR / NOT を含む語全体を括弧で囲む。単独の語は変更しない。補完した語は生成完了後に一覧で通知し、フィルタの理由とともに保存用の注記にも残す。 自動調整が初期式を生成した場合も最終レビューに同じ通知を表示し、採用時の実行ログに保存する。

**デフォルトでは適用しないフィルタ**（LLM は自発的に足してはいけない）:

- `English[lang]`（言語制限）
- `Humans[mh]` / `Animal[mh]`（被験種制限 — 新規文献は MeSH 付与前なので取りこぼす）
- `Review[pt]` / その他 publication type 制限
- Cochrane RCT フィルター以外の出版タイプフィルタ（例: RCT なら `randomized controlled trial[pt]` 単体）

**例外**: 検索実行後に **ヒット数が過大**（閾値: **10,000 件超**）だった場合のみ、`filter-designer` が候補フィルタを複数提示し、**ユーザーに承認を求める**。ユーザー承認なしにフィルタを追加してはならない。

**プロンプト設計の含意**: `filter-designer` の LLM プロンプトには「**プロトコルに明示されていないフィルタは絶対に追加しないこと**。Cochrane RCT フィルタと明記された年代のみ許可」を明示する。

> `study_design` が RCT 以外（observational / scoping 等）の場合は本 skill はフィルタを提案しない（年代指定のみ扱う）。観察研究向けフィルタ（BMJ 観察研究フィルタ等）は P1 以降で検討。

- 4 skill の出力を統合して `search_formula.md` **派生フォーマット**（`## PubMed/MEDLINE` セクション、`#N` 数値行＋任意の名前付きブロック、最終行に `Protocol.combination_expression` の内容）に整形。Cochrane RCT フィルタは別ブロック（例: `#RCTfilter`）として挿入し、`combination_expression` に追記する
- **search_formula.md 互換方針の明示**: 本拡張のフォーマットは上流 `search-formula-developper` の `search_formula.md` を出発点としつつ、`#RCTfilter` のような名前付きブロックを許すよう拡張する。上流 Python スクリプトは `#N` 数値行のみを前提にパースしているため、**完全な逆方向互換は保証しない**。TS へ移植する検証・変換ロジック（`check_search_lines` / `check_final_query` / `generate_all_database_search` 等）は、ブロック識別子を「数値または英字トークン」として扱えるよう要件定義側に寄せて改修する（`ProtocolBlocks` と 1:1 対応するのは `#1`〜`#5` のみで、`#RCTfilter` 等の自動生成ブロックはユーザーブロックの一覧からは独立）
- `FormulaVersions` に `created_by=ai_draft` で保存
- 各 skill の LLM 呼び出しは個別に `LLMApiLog` に記録（`purpose` で識別: `draft_block` / `suggest_mesh` / `expand_freeword` / `design_filter`。対話的拡張（§4.5）では `expand_recall` / `pick_boundary`、漏れ分析では `interpret_result`、保留候補の参考注釈では `annotate_lost_sample`）

### 4.5 対話的シード拡張（margin 探索方式）

> **設計変更（2026-06）**: 旧方式は「現検索式のヒット集合の中から境界事例を選ぶ」ものだったが、それでは include しても捕捉率は構造的に 100% のまま（トートロジー）で、検索式を見直す材料にならなかった。現在は **現式の「外側」を意図的に検索して境界事例を拾う** 方式に変更している。**実験的機能（dev）** として UI に明示する。

- **拡張式の生成（2 軸）**: 現検索式の各概念ブロックを、AI（`expand-query-for-recall` skill）が 2 軸で広げた追加語で OR 拡張する。
  1. **MeSH 軸**: そのブロックの概念より一段広い（親）MeSH 記述子（`"Descriptor"[Mesh]`、explode 込み）
  2. **freeword 軸**: MeSH に付与されない同義語・略語・表記ゆれ（`"phrase"[tiab]`）
  - 研究デザイン/方法論フィルタのブロックは広げない。各ブロックの集合が広がるだけなので、AND 結合後の拡張式は必ず現式の上位集合（superset）になる。
- **外側（margin）の検索**: `margin = 拡張式 NOT 現式` の件数を PubMed で数える。現式は拡張式の部分集合なので `拡張式ヒット数 = 現式ヒット数 + margin ヒット数`。既存 `SeedPapers` の PMID は次ラウンドの候補から除外する（再提示防止）。
  - **取得方法は既定で per-term（issue #154）**: margin 全体を関連度順に一括取得するのではなく、拡張語 1 語ごとに `その語だけを足した拡張式 NOT 現式` の margin を数え、件数の小さい（＝的が絞られた）語から取得枠（既定 200 件）を均等配分して取得する（余りは件数の少ない語から 1 件ずつ。ある語の件数が割当より少なくても他の語へは再配分しない）。語ごとに取得した PMID は語の並び順（件数昇順）でラウンドロビンに重複除去して 1 列にする。評価ハーネス（`experiments/query-optimization-bench/`）での比較で、確認候補に届いた既知の取りこぼしが 4 件→9 件に増えたことを受けた変更。
  - 語ごとの取得結果が合計 0 件なのに margin 全体の件数が 1 件以上あるとき（複数の語が同時に効いて初めて外側に入る文献だけのケース）は、従来どおり margin 全体を関連度順で一括取得する方式（`retrieval: 'head'`）へフォールバックする。
- **境界事例の選定**: margin の上位を efetch し、AI（`pick-boundary-cases` skill）が「判定が迷いやすい」候補を数件（既定 5、上限 10）選ぶ。メインビューで 1 件ずつ Title + Abstract を表示し、ユーザーが `include` / `exclude` / `maybe` を判定。
- **判定の記録**: 判定はすべて `SeedPapers` に `source=interactive`、`user_decision=include|exclude|maybe` として追記する（監査性 + 再提示防止）。`exclude` / `maybe` の行は捕捉率計算など検証ロジックからは除外する（検証対象は `is_valid=true` かつ `user_decision=include`（初期登録行では null）のみ）。
- **ラウンド完了時の再検証 + 更新提案**: 1 ラウンド終了ごとに `check_final_query` 相当の再検証を自動実行し、捕捉率を表示する。**margin から拾った論文は定義上「現式の外側」なので、include されれば捕捉率は 100% を割り、検索式の取りこぼし（recall ギャップ）が顕在化する。** さらに、include された論文を「どの拡張語が拾えたか」でローカル照合（タイトル/抄録の部分一致・MeSH 見出しの一致）して集計し、「ブロック #N にこの語を足すと M 件回収」という **検索式の更新提案** を提示する（推定。MeSH の explode 関係までは見ないローカル近似）。
  - 採用は自動では行わない。ユーザーが `#/draft` で式を編集して取り込む。
- ユーザーは「もう 1 ラウンド」か「検索式の修正に戻る」を選べる。
- **AI の役割と LLMApiLog**: 拡張語提案は `purpose=expand_recall`、境界事例選定は `purpose=pick_boundary` で記録する。

**初期シードのブートストラップ（inside モード）**: 上記の margin 方式は「既にシードがあり、取りこぼしを顕在化させたい」局面で意味を持つが、**有効 seed（`isSeedEligibleForValidation`）が 1 件も無い段階では捕捉率の基準そのものが無く、外側を探しても判断材料にならない**。そこで有効 seed 0 件のときは式を広げず、**現式の内側**（現式ヒット集合）から「組入基準に明確に合致しそうな代表例」を AI（`pick-seed-candidates` skill。`pick-boundary-cases` と対になる skill で、迷う境界事例ではなく核となる代表例を選ぶ）が数件選ぶ `inside` モードに分岐する。include すれば初期シード集合が育ち、次回以降は margin モードへ自動的に戻る。inside モードでは `expand_recall` / `pick_boundary` は呼ばず、AI 選定は `purpose=pick_seed` で記録する。margin 特有の値（`marginHits` / 更新提案）は inside モードでは意味を持たないため画面には出さない。

**inside モードの母集団: specific 式（既定）と現式（issue #93）**: 現式は感度優先でヒット数が多く、その上位（NCBI 既定の最新順）から AI に選ばせるだけでは「明確に該当する論文」が母集団に入っている保証が無い。そこで inside モードは既定で、AI（`design-specific-query` skill、`purpose=design_specific_query`）に**精度優先の specific な絞り込み式**を 1 本設計させる — 現式の概念ブロックをすべて AND で結合し、MeSH は Major Topic（`[Majr]`）、フリーワードはタイトル限定（`[ti]`）、同義語の羅列なし、研究デザインがあれば Publication Type を付加 — その式を `sort=relevance`（Best Match 順）・上位 50 件で検索した集合を母集団にし、`pick-seed-candidates` が**最大 5 件**を人のレビュー（include / exclude / maybe）に回す。設計した式・設計意図・ヒット数は候補の上に表示し、ユーザーが「どの式の上位から選んだか」を確認できるようにする。specific 式が作れない（応答が壊れている / 空 / 括弧不整合）・0 件・PubMed の構文エラーのときは**現式の relevance 上位へ自動フォールバック**し、その理由を画面に添える（API キー欠落や通信エラーはフォールバックせずエラー表示）。`#/expand` のチェックボックス「AI に specific な絞り込み式を設計させる」（`store.expandInsideStrategy`。既定 on）を外すと、従来どおり現式そのものの上位（既定順・最大 20 件を評価）を母集団にする。margin モード（有効 seed ≥ 1）ではこの設定は無視される。

### 4.6 検索式検証（CLI 移植機能、P0）

| 機能 | UI | 移植元スクリプト |
|---|---|---|
| 行ごとヒット数 | 検索式の各行の横にヒット数バッジを表示 | `check_search_lines.py` |
| シード捕捉率 | 「✅ 5/5 captured」のサマリ + 漏れ PMID の原因分析（AI） | `check_final_query.py` |
| MeSH 抽出・階層可視化 | Mermaid ダイアグラムをメインビューに表示 | `extract_mesh.py` |
| 全 DB 変換 | ワンクリックで CENTRAL / Embase / CT.gov / ICTRP を生成・ダウンロード | `generate_all_database_search.py` |

> **検証対象 seed の選別**: シード捕捉率・MeSH 抽出等の全検証機能は `SeedPapers.is_valid=true` の行のみを対象にする。`is_valid=false`（`pmid_not_found` / `duplicate_pmid` / `user_removed` / `user_disabled`）は計算から除外する。UI には「有効 seed: K 件（全 N 件中）」と明示する。

### 4.7 検索式編集

- メインビュー上でマークダウンエディタ（シンタックスハイライト）
- 行単位で「このブロックを AI に改善させる」ボタン → 該当 skill（`block-designer` / `mesh-suggester` / `freeword-designer` / `filter-designer` のうち対応するもの）を再実行 → 差分表示 → accept / reject
- accept 時は `FormulaVersions` に `created_by=user_edit` または `auto_optimize` で新バージョン追記
- **掛け合わせ行（例: `#3 #1 AND #2`）は語の編集対象外**（issue #88）。他ブロック ID への参照を含む行は検索の実体を持たず、語を書き換えて参照を失うと `expandFormula.ts` の起点選択が最後の行へフォールバックし、#1/#2 抜きの式で捕捉率が計算される
- **掛け合わせ行の「組み合わせ方」だけは編集できる**（issue #91）。掛け合わせ行に出る「組み合わせ方を編集」トグルで、参照と論理演算子の組み替え（`#1 AND #2` → `(#1 OR #2) AND #3` 等）を行える。検証は `src/lib/combination-expression` の `validateCombinationExpression` に一任しており、`#<id>` / `AND` / `OR` / `NOT` / `(` / `)` 以外のトークン（`asthma[tiab]` のようなキーワード）は構文エラーとして弾かれるため、この経路からキーワードを書き込むことはできない。参照先は `#Filter1` のようなフィルタブロックを含む全ブロック ID（自分自身を除く）。保存は概念ブロック側と同じ `applyBlockImprovement` を通るため、#88 の参照整合性ガード（掛け合わせ行は書き換え後も参照を 1 つ以上含まなければならない）も適用される
- **AI 改善へ他ブロックの式と共有語を渡す**（issue #89）: 「AI に改善させる」submit 時、兄弟ブロック（結合行を除く）のうち自分の式と語を共有するものの ID・式・共有語を improve-block skill へ渡し、「#1 と重複するキーワードを消して」等の指示が根拠なしの推測で過剰削除しないようにする。同じ重複語はブロック・インスペクタの「他ブロックとの重複」セクションからも AI を介さず直接削除できる
- **AI 改善は追加指示で会話を続けられる**（issue #90）: 提案後に「指示を追加してやり直す」で「これは違う、こうして」と続けて指示でき、improve-block skill は直近 5 turn までの会話履歴（指示 → 提案）を踏まえて直前の提案を土台に修正する（毎回ゼロから作り直さない）。やり取りは「これまでのやり取り」に一覧表示され、accept / reject で破棄される。提案そのものを手直ししてから採用したいときは「提案を編集してから採用する」で編集後の式を直接反映できる

### 4.8 変換・エクスポート

- 確定版 `version_id` を選び、4 DB を一括変換して `Conversions` に保存
- 各変換結果を `.md` ファイルとしてダウンロードボタン提供
- 各 DB の実行方法を案内（PubMed は `https://pubmed.ncbi.nlm.nih.gov/?term=...` を開く、CT.gov / ICTRP も同様）

### 4.9 LLM プロバイダ抽象化

- 道具を使って検索式を作るのは Anthropic の全モデルと `modelRegistry.ts` の許可リストでプロバイダとモデル ID が一致するもの（OpenRouter の `qwen/qwen4-35b-a3b` と OpenAI 直接接続の `gpt-6.3-astra`・`gpt-6.2-sol`）。
- `LLMProvider` インターフェースは **低レベル**（`chat` と任意の `chatWithTools`）のみ。skill ごとのロジックは skill 側に持つ。これにより skill（何をしたいか）と provider（誰に頼むか）を直交させる
- `GeminiProvider` / `OpenRouterProvider` / `AnthropicProvider` / `OpenAIProvider` を実装済み
- Gemini / OpenRouter / Anthropic / OpenAI の選択モデルに応じたプロバイダで各 skill を実行する。`openai/...` は OpenRouter 経由の 1 問 1 答になる。
- OpenAI のキーだけを保存しても自動選択しない。「使用モデル」で GPT を選び、Chrome の送信許可と利用者の同意を得てから Responses API に送る。ヘルプ相談には OpenAI のキーを使わない。
- 全 skill は呼び出しごとに `LLMApiLog` + Drive にログを残す（`purpose` 列で skill を識別）

## 5. 機能要件（MVP 後 / P1 以降）

- ブロック重複分析（`check_block_overlap.py` 移植）: 各 OR 要素の寄与度を可視化（ロジック層は移植済み・UI 未接続。[src/features/validation/freewordDelta.ts](src/features/validation/freewordDelta.ts)）
- MeSH 用語単発チェック（`check_mesh.py` / `check_mesh_overlap.py`）（ロジック層は移植済み・UI 未接続。[src/features/validation/blockMeshTree.ts](src/features/validation/blockMeshTree.ts) + [src/lib/ncbi/meshRdf.ts](src/lib/ncbi/meshRdf.ts)）
- 検索式バージョン間 diff ビュー
- Ovid → PubMed 変換（P2）

## 6. 非機能要件

| カテゴリ | 要件 |
|---|---|
| パフォーマンス | 1 プロジェクトあたりシード 100 件・検索式 30 行・LLM ログ 1,000 件までストレスなく動作 |
| オフライン耐性 | LLM / NCBI API 呼び出し失敗時はローカルキューに退避、復旧時に同期 |
| 監査性 | 全 LLM 呼び出しの full payload を Drive に保存（再現性・学術的透明性のため） |
| セキュリティ | API キーはログ・レスポンスに絶対に出力しない。出力前に `token.substring(0, 8) + '...'` でサニタイズ |
| i18n | UI 日本語優先、英語は将来対応 |
| アクセシビリティ | キーボードショートカット（include/exclude/maybe 判定、次へ / 前へ） |

## 7. キーボードショートカット（対話的シード拡張画面）

tiab-review-plugin と合わせる：

- `i` : Include
- `e` : Exclude
- `m` : Maybe
- `n` / `→` : 次へ
- `p` / `←` : 前へ

## 8. エラーハンドリング方針

- **OAuth 失効**: `chrome.identity.removeCachedAuthToken` → 再取得を促す UI
- **Sheets API 権限不足**: シート共有設定への導線表示
- **NCBI クォータ超過**: 指数バックオフ（初回 1 秒、最大 32 秒）
- **LLM API エラー**: `LLMApiLog` にエラー記録、ユーザーへ再試行ボタン提示
- **50,000 文字セル超過**: 自動的に Drive へ退避、Sheet には URL を格納

## 9. 将来の統合アプリとの接続設計

- 本拡張が発行する `project_id`（UUID v4）・`spreadsheet_id`・`drive_folder_id` がプロジェクトの一次キー。すべて `Meta` タブに格納されており、統合アプリはスプレッドシートを 1 つ読めばこれらを取得できる
- 統合アプリ（未開発）は自身の「プロジェクトレジストリ用スプレッドシート」を持ち、ユーザーが各下位拡張のスプレッドシートを **手動で紐づけ**する（`project_id` 自動マージは行わない。手動選択の方がミスが少ないと判断）
- 紐づけ時、統合アプリは下位拡張の `Meta` タブを読んで `project_id` / `drive_folder_id` をレジストリに転記
- 下位アプリ間の遷移は「該当スプレッドシートを開く」または「該当拡張のメインビューを新規タブで起動する」方式。データコピーは行わない
- エクスポート用 JSON スキーマを定義し、tiab-review-plugin 等が import しやすい形を保つ（MVP 後期に確定）

## 10. 想定リスクと対策

| リスク | 影響 | 対策 |
|---|---|---|
| `search-formula-developper` の CLI ロジック TS 移植工数が膨らむ | MVP スケジュール遅延 | P0 4 スクリプトに絞り込み、MVP 段階では `check_block_overlap` 等は諦める |
| LLM のトークン消費が BYOK ユーザーのコスト負担に直結 | ユーザー離脱 | `LLMApiLog.cost_estimate_usd` で累積コスト可視化、プロンプト最適化 |
| 50,000 文字 / セル制限 | データ欠損 | Drive 退避で回避（実装済み方針） |
| OAuth スコープ過大で Chrome Web Store 審査遅延 | リリース遅延 | `drive.file` の 1 スコープのみに限定済み（`spreadsheets` / `drive.readonly` 等は要求しない。§2.1） |
| Gemini API 仕様変更 | 検索式生成不能 | プロバイダ抽象化で即座に別 LLM へ切替可能に |
| LLM が勝手にフィルタを追加（`English[lang]` / `Humans[mh]` 等）→ 感度低下で seed 捕捉漏れ | 検索品質低下（SR 方法論上の致命傷） | `filter-designer` skill をホワイトリスト方式に固定（Cochrane HSSS PubMed 2024 sensitivity-maximizing + 明示された年代のみ）。他フィルタは「ヒット数 10,000 件超 → ユーザー承認」経路でのみ追加 |

## 11. 未決事項と確定事項

### 11.1 確定事項（2026-04-17 確定）

| 項目 | 決定内容 | 反映先 |
|---|---|---|
| スキップされた seed 論文の扱い | `SkippedSeeds` タブは作らず、`SeedPapers` 内に `ingest_format=ris_no_pmid, is_valid=false, exclusion_reason=no_pmid_resolved` の行として保存。元 RIS エントリ本体は Drive に退避 | §3.1 SeedPapers / §4.3 |
| `filter-designer` のヒット過大閾値 | **10,000 件超** | §4.4 |
| Cochrane HSSS のバージョン | **PubMed 版 2024 改訂版・sensitivity-maximizing バージョン**を既定。フィルタ文字列冒頭に版コメントを残す | §4.4 / §10 |
| MVP リリース判定基準 | **本拡張のために新規に書いたコード（`src/` 配下の TS）に対するテストカバレッジ 100 %**（行・分岐とも）。テストは本実装フェーズで Claude が書いたものを正本とする。サブモジュール（`tiab-review-plugin` / `search-formula-developper`）は対象外 | 実装フェーズ |
| ディレクトリ構造 | Claude が起案（[docs/architecture.md](architecture.md) 参照）。承認は実装着手のタイミングで取る | docs/architecture.md |
| サードパーティライセンス表記 | Claude が起案。`THIRD_PARTY_NOTICES.md` をルート直下に作成し、`fflate` / `jstat` 等を MIT 表記でまとめる | 実装フェーズ（依存追加時） |
| CI / CD | MVP では不要。リリース判定が固まってから別途検討 | （MVP 対象外） |

### 11.1.1 確定事項（2026-06-13 確定: プロトコル再訪・改訂フロー）

| 項目 | 決定内容 | 反映先 |
|---|---|---|
| プロトコル画面再訪時の表示 | 未確定 `protocolDraft` 優先、なければ Sheets の `Protocol` 最新バージョンを読み込んで表示 | §4.2 |
| 確定済みプロトコルの初期モード | 読み取り専用 + 「編集する」ボタンで編集モードへ | §4.2 |
| 過去バージョンの閲覧 UI | プロトコル画面内のバージョン切替（読み取り専用）。旧版ベースの編集も許可し、保存は常に最新 +1 として追記（直線履歴） | §4.2 |
| 改訂保存時のブロック扱い | 「ブロックを作り直すか」を確認。作り直す → LLM 再抽出 → `#/blocks` 承認フロー。作り直さない → 既存ブロックを新 version へコピー追記して 1:1 整合を維持 | §4.2 |
| 改訂時の下流状態 | store の検索式系状態（`currentFormulaVersionId` 等）をリセットし、ブロック以降をやり直す。旧検索式は `FormulaVersions` に残る | §4.2 |

### 11.2 実装時に Claude が起案 → 開発者がレビュー・修正

以下は要件定義時点では確定させず、実装着手時に Claude がドラフトを書き、実際の動作で検証してから開発者が修正する：

- `extract-protocol` skill のプロンプトテンプレート（RQ / ブロック / 結合式の抽出方法）
- 4 skill（`block-designer` / `mesh-suggester` / `freeword-designer` / `filter-designer`）の LLM プロンプトテンプレート
- 対話的シード拡張（§4.5）の拡張語提案（`expand-query-for-recall`）・境界事例抽出（`pick-boundary-cases`）プロンプト
- フリーワード展開時のシノニム / 異綴り展開プロンプト

### 11.3 モックアップ（要件定義フェーズで作成）

- UI 画面遷移図 → [docs/ui-flow.md](ui-flow.md)
- ブロック承認 UI ワイヤーフレーム → [docs/ui-block-approval.md](ui-block-approval.md)

## 12. 参考リンク

- [tiab-review-plugin AGENTS.md](../tiab-review-plugin/AGENTS.md)
- [search-formula-developper CLAUDE.md](../search-formula-developper/CLAUDE.md)
- [search-formula-developper Readme](../search-formula-developper/Readme.md)
- [Chrome Extension Manifest V3](https://developer.chrome.com/docs/extensions/mv3/)
- [Google Sheets API](https://developers.google.com/sheets/api)
- [NCBI E-utilities](https://www.ncbi.nlm.nih.gov/books/NBK25501/)
