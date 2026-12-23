# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 現在のフェーズ

- Anthropic の全モデルと `src/lib/llm/modelRegistry.ts` の許可リストにあるモデルでは、ブロック抽出が概念ブロック（原則 2 個まで）と検索フィルターを提案し、人が承認した後はモデルが道具（書式の検査・件数・MeSH の照会・提出。測定 20 回・提出 4 回・モデルの呼び出し 60 回まで）を呼びながら式を作る。フィルタの行と結合式は承認どおりにコードが足す。シードと目安件数はこの経路の初期式生成に使わない。手順書（`src/features/formula/agentDraft/procedure.ts`）は実験（`experiments/protocol-to-formula-loop`）の手順書 v1 から移し、版 1.1.0 で OR の候補の 1 つとして AND を許し、近接演算子も広く拾うために使うようにした。アプリの生成経路の Opus 5.5 で、検証群 74 件の平均感度は 1.0.0 の 0.945 から 0.960 に上がった（原著式が拾えた研究だけで数えると 0.969 から 0.981。件数は増えていない。2026-12-17、experiments/protocol-to-formula-loop/log.md）。既定モデルを Opus 5.6 に替えた同じ 74 件の測定では 0.970（件数の中央値は 1,365 から 2,492 に増えた。2026-12-23、同 log.md）。文面を変えるときは実験側で測り直す。Gemini と許可リストにない OpenRouter・OpenAI モデルは従来の 1 問 1 答の経路のまま。

**MVP 実装フェーズ**（2026-06 時点）。要件定義は完了し、`src/` 配下にフルページアプリ・Popup・Options・Background を含む実装と、unit 1100 件規模 / E2E 98 件のテストスイートが存在する。

- ユーザーフロー全 10 ルート（home → protocol → blocks → seeds → draft → expand → edit → export → done + history）の画面実装済み。検索式の生成と検証は `draft` タブに統合され、主操作は自動調整カードの「検索式を作成・自動調整する」（`.optimization__start`）に一本化している。現式があればそれを初期式に、無ければ AI で生成したうえで実測・調整を反復し、最終レビューを表示する（旧 `validate` ルートは廃止）。**自動調整はブロックごとのヒット数（line_hits）のライブ表示も、完了後の捕捉率・MeSH 検証も更新しない**（更新するのは検証フェーズ = `runValidationPhase` を経由する経路だけ）。現式があるときだけ、自動調整カードの直後に「検証のみ再実行」（`runRevalidateOnly`。LLM を呼ばず検証フェーズだけをやり直し、捕捉率・MeSH 検証を更新）「最初から作り直す」（`.draft__generate`。旧「生成して検証する」の生成→検証パイプラインそのもの。ブロックごとのヒット数をライブ表示しつつ検証まで実行）の補助操作を出す
- `#/expand` の inside モード（有効 seed 0 件）は既定で AI に specific（精度優先）な絞り込み式を設計させ、その relevance 上位 50 件から最大 5 件を人のレビューに回す（issue #93。`design-specific-query` skill / `purpose=design_specific_query`。チェックを外すと従来の現式上位）。specific 式が 0 件・構文エラー・設計失敗のときは現式へ自動フォールバックし、理由を画面に出す
- `#/draft` から検索式の自動調整を実行できる。生成時に括弧の無い AND/OR を含む検索語を括弧で囲んで通知し、研究デザインに RCT 以外を含むときは RCT フィルタを既定で付けない（`#/blocks` の選択が優先）。自動採用は既に捕捉している文献を失わない変更に限るため自動では件数は減らず、目安を超えて止まったときは検索戦略のレビューか目安件数の見直しを案内する。実測で失う集合のある保留候補が run ごとに 3 件そろうと要確認で停止する。全件捕捉後の削除のみで件数が同じ候補は、差集合で失う 0 件・増える 0 件を実測したときだけ冗長整理として自動採用する。目安件数と反復上限を指定し、実測・変更理由をライブ履歴で確認する。目安件数は調整ループだけでなく初期式生成のプロンプトにも目安として渡る（上限ではない）。最終レビューは目安件数と既知シードの捕捉を満たしました／要確認／停止／エラーを区別し、最後に一度だけ `auto_optimize` として採用保存、または未保存のまま `#/edit` へ渡せる。最終レビューは既知文献の捕捉・目安件数・外側の確認・削除影響の確認の 4 区分で表示・保存する。終了時に最良候補の外側を自動探索し、人が include した文献を保護して新しい run で再調整できる。初期実測後に AI を使わないブロック構造の診断を行い、AI 入力と最終レビューに表示する。診断ブロックを狭める案が 2 回続けて保留になったら停止し、目安件数の見直しを案内する。承認済み概念ブロックの式に括弧の無い AND/NOT と OR が同じ括弧グループ（括弧で囲まれていない同じ並び）に混在していないかも、結合式が単純な AND かどうかに関わらず毎回診断し、AI の変更案がこの混在を含む場合は実測前に却下する（PubMed は左から評価するため意図と違う集合になる。issue #202）。既知シードの捕捉は未知の適格研究の網羅性を保証しない。未捕捉シードがある間はシード × ブロック捕捉表と未捕捉書誌を AI に渡し、削除案は測定前に却下する。承認外ブロックが落としているシードは最終レビューで診断し #/blocks へ戻す導線を出す。候補は採用直前に差集合（変更前 NOT 変更後）を実測し、失う集合が 1 件でもあれば自動採用せず保留してレビューに回す（issue #106）。失う集合の書誌は種付き無作為抽出とし、評価済みの同一式は差集合の測定失敗時を除き測定前に却下する。最終レビューは保留候補ごとに「この候補を採用して保存」「これを初期式に再調整」「除外」の 3 操作を出す（issue #172）。保留候補ごとに AI の参考注釈を添えるが、採否には使わず、人の判定カードには表示しない。「この候補を採用して保存」は候補ごとのゲート（失う集合が既定 100 件以下なら全件取得して全件判定済み、超過なら最大 20 件の標本を全件判定済み。判定済みは保存済み exclude のみで、maybe は未確認、include があれば採用不可）を満たすときだけ押せ、run につき 1 回（最良候補・保留候補のどちらか）で、どちらが保存されたかを表示する。失う集合が既定 1,000 件を超える候補は判定結果にかかわらず採用できず、ボタン自体を出さない。標本をすべて exclude と判定しても否定できない適格文献の件数の上限（片側 95%）を保留候補カード・最終レビューに表示する。「除外」は人の判断としてチェックポイントへ残し、同じプロジェクトで次に始める run（中断からの再開・保留候補からの再調整を含む）では同じ式を測定前に却下する（AI 由来の却下・保留とは区別し、取り消すと記録も消える）。除外記録は新しい run の保存でも引き継ぎ、終了済み run の予算再開は許可しない。同じチェックポイントキーの更新は直列化し、除外・取消の保存中は全候補の「除外」「除外を取り消す」ボタンを無効化して保存中と表示し、成功・失敗のどちらでも再び操作可能にする。失敗時は表示を操作前へ戻して警告ログを残す。既知シード（SeedPapers にあり exclude / maybe でない文献）を失う保留候補は採用できない。最終的な最良候補が捕捉している既知シードを失う候補も採用できず、失う PMID を理由に表示する。最良候補または保留候補の捕捉集合が未測定なら、比較できないため採用不可とする。閾値超過では、標本として抽出した PMID の全件について書誌取得と exclude 判定の保存を要求し、取得漏れを標本の縮小とは扱わない（抽出情報のない旧記録は取得済み書誌を基準とする）。書誌の未取得と判定不足は理由文で区別する。未判定の initial シードは「未判定の既知シード」として PMID 付きの拒否理由を表示し、include 判定とは区別して判定件数・採用監査の判定済み件数に含めない。既知シードの判定カードは重複表示しない。SeedPapers の保存済み判定も PMID 単位でゲートへ引き継ぐ（exclude は判定済み、include は採用不可、maybe は未確認）。複数候補の標本に同じ PMID があっても一度の判定が双方へ効く。失う集合の実測と書誌取得が成功していれば、増える集合だけの測定失敗では手動採用を妨げない。採用保存の再試行で対象を切り替えた場合は、対象ごとに固定した版 ID・監査ファイル・検証ログを使い、同じ対象の再試行では重複を作らない。エラー後に対象を切り替える場合は、保存を始める前に前回試行の版 ID も照会する。既に保存済みなら新しい版を追加せず、前回の候補を採用済みとして確定・表示し、対象を切り替えても run につき 1 回の採用保存を守る。前回の版が存在しない場合のみ新しい対象へ進む。同じ版 ID の再試行では照会を増やさない。**自動調整のテストで `esearch` をスタブするときは、差集合クエリ（`term` に `) NOT (` を含む）を先に判定して 0 件を返すこと（削除影響の差集合取得は retmax: 10000。retmax 20 で判定しない）**。外側の確認の margin クエリも `(拡張式) NOT (現式)` の形で同じ判定に入る。既定の件数を返すと採用されるはずの候補がすべて「保留」になり、`achieved` 期待のテストが `needs_review` で落ちる（unit 3 ファイル・E2E 1 ファイルで実際に踏んだ）
- **`db=mesh` の `esummary` をテストでスタブするときは `ds_recordtype: 'descriptor'` と `ds_meshterms`（問い合わせた語を含む）を必ず入れること。** `fetchMeshTreeNumbers`（[src/lib/ncbi/mesh.ts](src/lib/ncbi/mesh.ts)）は候補レコードの中から「種別が descriptor で、かつ entry term に問い合わせ語を含むもの」を選ぶ。`ds_idxlinks` だけのスタブは候補として採られず、**tree number が静かに落ちて構造診断がすべて `unknown` になる**（`validationService.test.ts` と `experiments/query-optimization-bench/blockDiagnose.test.ts` の既存スタブで実際に踏んだ）。この選別は実 API の都合で必要なもので、`db=mesh` は同じ語に descriptor 以外のレコードも返す — 薬剤クラスは同名の薬理作用レコードを併せ持ち（`Hemostatics` → `82006490` と `68006490`。**両方の `ds_meshui` が `D006490` なので UI の接頭辞では区別できない**）、限定語は entry term が一致する（`Incidence[mh]` は NCBI 側で `"epidemiology"[Subheading]` に翻訳され、**別 descriptor の `Epidemiology` が返る**。語の一致を見ないと誤った階層を掴む。issue #186）
- 自動調整の通信予算は、run が発行する NCBI リクエストと `optimize_query` / `annotate_lost_sample` の実際の LLM 送信を再試行も含めて数える。外側の確認（margin 探索）は別枠とし、Google Sheets / Drive へのログ保存は数えない。
- `optimize_query` の応答は行動種別（`request_context` / `propose_changes` / `finish`）で判別する。`finish` は変更を出さない終了判断で、最良候補が既に目安件数と既知シードの捕捉を満たしていれば最終再検証（`conditions_met` / `revalidation_failed`）へ進み、満たしていなければ最終実測をせずに `ai_finished`（要確認）で終わる。**ただし、既知シードを全件捕捉していて（missedPmids が空）目安件数を超えている間は、`finish_kind: no_change_needed` を受け付けない**（保留候補が一切集まらなくなるため）。受け付けなかった finish も試行として残り（`finishRejectedReason`）、改善なし回数へ数えて停止せず次の AI 呼び出しへ進む（2 回続けば `no_improvement` で終了）。`needs_human_judgment` はこの状態でも従来どおり即 `ai_finished`。情報要求（`request_context`）は run あたり 3 回の別予算で反復上限（評価試行数）を消費しない。最良候補がすでに目安件数と既知シードの捕捉を満たしている間は差し戻さない。同一式の再提案は run あたり 3 回まで差し戻し、評価試行・改善なし回数を消費せずに次の 1 回の呼び出しで出し直しを求める（直後にまた同一式なら従来どおり改善なしに数える。issue #199）。`action` の無い旧形式の応答（テスト・デモのスタブ）は従来どおり `mesh_requests` の有無で解釈される。AI に渡す試行履歴（TRIALS）は要約（採否・件数・シード捕捉・失う/増える集合・理由・測定 ID）だけで、全式・語別件数を含む測定 JSON は渡さない。「保留・却下した変更の一覧」には対象ブロック（変更差分のブロックと変更案の対象ブロック。演算子・括弧だけの変更を含む）の変更後の式と、他ブロックが現在の式と同じかを載せ、同一式の再提案があれば先頭で注意する（issue #199）。全式・全測定の詳細は `request_context` の `trial_detail_ids`（candidateId 指定、1 回 3 件まで）で取り出し、取り出した詳細は次の 1 回の判断にだけ渡って消える（`MAX_TRIAL_DETAILS_PER_REQUEST`、[src/features/formula/skills/optimizeQuery.ts](src/features/formula/skills/optimizeQuery.ts)）。
- 未捕捉シードがある間は、対象ブロックのシード捕捉が増え、最終捕捉数が減らない候補を中間手として採用する（捕捉済みシードを失わず、差集合の採用条件も満たす場合）。候補の対象ブロックだけを esearch 1 通信で測り、変更前の行がない・測定失敗の場合は従来の最終捕捉数増加で判定する。最終捕捉数が増えない採用が承認済みブロック数と同じ回数続いたら要確認で停止し、中間手の採用理由は履歴と最終レビューの「既知文献の捕捉」に残す。
- `#/expand` の候補取得は外部 API の失敗を分類して案内を出し分ける（issue #109）。許可エラー（Sheets 403 / `drive.file` では 404 も同義）は「Google で許可する（Picker 許可。成功で自動再取得）」＋「スプレッドシートを開く」の導線を出し、レート制限・一時障害は「もう一度取得する」を出す。分類できない失敗には案内を出さない。NCBI の自動リトライ中は待ち秒数と `N / 6 回目` を `.expand__api-wait` に出す（既定のバックオフは合計 31 秒で、出さないと固まったように見える）。分類器は [src/lib/api-error/](src/lib/api-error/) に共通化してあるが、**接続済みなのは `#/expand` だけ**（`#/draft` / `#/edit` / `#/export` は未接続）
- P0 の検証ロジック（行ごとのヒット数 / シード捕捉率 / 全 DB 変換 / MeSH 抽出）は TypeScript へ移植済み（[src/features/validation/](src/features/validation/), [src/features/conversion/](src/features/conversion/)）
- 未実装・残タスクは「[未実装・既知のギャップ](#未実装既知のギャップ)」を参照

## 開発コマンド

```bash
npm run dev          # webpack 開発ビルド（dist/ へ出力。完了報告前に必ず通すこと）
npm run watch        # 開発ビルドの watch
npm run build        # 本番ビルド（dist-release/ へ出力。.env の OAUTH_CLIENT_ID 必須）
npm run build:picker # Google Picker 許可ページの JS（hosted/picker.js）。PICKER_* / GCP_PROJECT_NUMBER 必須
npm run dev:picker   # 同上の開発ビルド（キー未設定でも警告のみで通る。ローカル検証用）
npm run release:alpha # アルファ配布: dev ビルド → zip 化 → Drive アップロードを一発（詳細は「アルファ配布」節）
npm test             # jest（jsdom）unit テスト
npm run test:e2e     # Playwright E2E（実 Chromium + axe a11y。API はすべて stub）
npm run test:e2e:ui  # Playwright UI モード
npm run shots        # ストア掲載用スクリーンショット 5 枚を無人撮影（tests/shots/・stub 環境。hosted/screenshots/ へ出力）
npm run store:status # ストアの公開・審査状況を確認
npm run store:submit # 提出用 zip をアップロード・審査提出
npm run test:tools   # ストア提出 CLI の単体テスト
npm run typecheck    # tsc --noEmit
npm run lint         # eslint（src + tests）
npm run lint:css     # stylelint
npm run manual:check # Selenium 実機確認（本物の Chrome + Google/Gemini/NCBI。手動確認用・CI 非対象）
npm run video:setup  # 操作解説動画の環境構築（ffmpeg / VOICEVOX / 日本語フォント。冪等）
npm run video:record # シーン収録（video/scenes/ → video/build/scenes/。Linux は xvfb 経由）
npm run video:tts    # ナレーション音声合成（video/narration/ → video/build/audio/）
npm run video:assemble # 合成（build/ 一式 → final.mp4 / chapters.txt / 字幕 / 説明文）
npm run check:tours  # ヘルプツアーの通し検査（dist-demo を本物の Chromium に読み込み、全ツアーを 1 手順ずつ実行。先に build:demo。CI 外）
npm run video:tours  # ヘルプツアーごとの短い解説動画（.tmp の通し検査画像 + 辞書の文面 → video/build/tours/。--silent で無音の確認版）
```

**CI**: [.github/workflows/ci.yml](.github/workflows/ci.yml) を追加。`pull_request` と `master` への `push` で発火し、`verify` ジョブ（typecheck → lint → lint:css → test → test:tools → dev ビルド）と `e2e` ジョブ（Playwright Chromium 導入 → test:e2e）を並列実行する。本番ビルド（`npm run build`）は `.env` の `OAUTH_CLIENT_ID` を要求するため CI では回さない。E2E 失敗時は `test-results/`（trace・スクリーンショット）が artifact として 7 日間保持される。

単一テストの実行: `npx jest src/app/views/blocksView.test.ts`、E2E 単体: `npx playwright test tests/e2e/app-blocks.spec.ts`。

**Linux でも `npm test` は全通過する**（2026-08 の CI 整備で対応済み）。`tests/playwright-server.test.ts` の `safeJoin` テストのうち、Windows 形式（バックスラッシュ区切り）の traversal パスを検証する assertion は `process.platform === 'win32'` で条件分岐した別テストに切り出してあり、Linux では自動的にスキップされる（POSIX の `path` はバックスラッシュをパス区切りとして扱わないため、この assertion は Windows 上でしか意味のある検証にならない。`safeJoin` 本体は変更していない）。スラッシュ区切りの traversal 検証（`/../dist-evil/file.txt`）は全プラットフォームで維持している。

**カバレッジ閾値は実際には発火していない**: [jest.config.ts](jest.config.ts) は `coverageThreshold` に global 100%（branches / functions / lines / statements）を宣言しているが、`npm test` は `--coverage` を付けないため**この閾値は通常のテスト実行では一度も評価されない**。`npx jest --coverage` を実行すると実測は 95% 前後（2026-08 時点で stmts 95.3% / branches 91.3%）で、閾値割れとして赤くなる。ビュー層には構造的に到達不可能な catch 節（例: [src/app/views/editView.ts](src/app/views/editView.ts) の `applyBlockImprovement` の失敗経路）が元から残っており、**これは自分の変更が壊したものではない**。カバレッジを気にするときは「global 100% を満たすこと」ではなく「自分が足した分岐にテストが付いていること」を基準にすること。

**リモート / web セッションで E2E を回すとき**: `npx playwright install` はエージェントプロキシに 403 で弾かれるうえ、実行してはいけない。Chromium は `/opt/pw-browsers/` に導入済みだが、ビルド番号がプロジェクトの `@playwright/test` の要求と食い違うと `Executable doesn't exist at ...` で 5 件まとめて落ちる（**環境の問題であって変更の回帰ではない**）。ビルド番号だけでなくサブディレクトリ名も環境により異なる（`chrome-linux` / `chrome-linux64`）ため、まず `rg --files /opt/pw-browsers -g chrome` で実行ファイルを確認する。確認した実パスを指す一時設定を作って `--config` で渡す。以下は `chromium-1217/chrome-linux64/chrome` が存在する環境での例で、パスは実環境に合わせて置き換える:

```ts
// playwright.local.config.ts（一時ファイル。コミットしないこと）
import base from './playwright.config';
export default {
  ...base,
  use: { ...base.use, launchOptions: { executablePath: '/opt/pw-browsers/chromium-1217/chrome-linux64/chrome' } },
};
```

**codex（`codex exec`）のサンドボックスからは E2E を実行できない**: `--sandbox workspace-write` で走らせた実装エージェントに `npm run test:e2e` を回させると、[playwright.config.ts](playwright.config.ts) の `webServer` が `localhost:4400` を bind しようとして `listen EPERM` で落ちる（サンドボックスがネットワークの bind を許さない。**実装の回帰ではない**）。実装を codex へ委譲するときは、**ブリーフの「あなたが通すコマンド」から E2E を外し**（`npm run typecheck` / `npm run lint` / `npm run lint:css` / `npm test` までにする）、**E2E は親セッションで回すこと**。E2E のテストコード自体を codex に書かせるのは構わない（実行だけを親が引き受ける）。ブリーフに書き忘れると、実装側が `listen EPERM` を自分の変更の失敗として調べ直す往復が 1 回増える（実際に 3 回踏んだ）。

**複数の worktree で並行作業するとき、E2E を同時に走らせてはいけない**: [playwright.config.ts](playwright.config.ts) は `webServer` を `localhost:4400`（`E2E_PORT` 未設定時）に立て、`reuseExistingServer: !process.env.CI` を指定している。したがって **2 つ目の worktree で `npm run test:e2e` を始めると、1 つ目が立てたサーバを「既にレディ」とみなして再利用し、別 worktree の `dist/` を配信したままテストが走る**（`tools/playwright-server.js` は起動時の作業ディレクトリ配下の `dist/` を配信する）。自分の変更が反映されていない画面を検証することになり、**しかも普通に green になるので気づけない**。並行させるなら worktree ごとに別ポートを渡す（`E2E_PORT=4401 npm run test:e2e`）。ポートを分けないなら、E2E を回す worktree を 1 つに決めて他では実行しないこと。

worktree を追加したら `node_modules` は親から symlink すれば足りる（`npm install` を worktree ごとに走らせなくてよい）。ただし **symlink にすると `git status` に `?? node_modules` として出る**: `.gitignore` の指定が `node_modules/` と末尾スラッシュ付きでディレクトリにしか一致せず、symlink は「ファイル」なので無視されない。コミットはパス指定（`git add -- <file>`）で行い、`git add -A` を使わないこと。

**Claude Code cloud（claude.ai/code のクラウドセッション）で作業するとき**: クラウドは Ubuntu 24.04 のサンドボックス（root 実行）。`npm test` / `npm run typecheck` / `npm run lint` / dev ビルドは Linux 対応済みなのでそのまま通る。**依存インストールは環境設定の「Setup script」ではなく、リポジトリ内の SessionStart フック [.claude/hooks/session-start.sh](.claude/hooks/session-start.sh) が担う**（[.claude/settings.json](.claude/settings.json) に登録済み。マージ後は以後の全セッションで自動的に走る）。

- **Setup script に `npm ci` を置いてはいけない**: Setup script は Claude Code の起動前・VM のプロビジョニング段階で走るため、リポジトリのチェックアウトが揃っている保証がない。実際に Setup script を `npm ci && npx playwright install --with-deps chromium` にしていた時期は、`npm error code EUSAGE / The npm ci command can only install with an existing package-lock.json` でセッション作成そのものが失敗した（2026-08-12。`package-lock.json` はリポジトリにコミット済みで、単に「まだそこに無い」状態で走っていた）。公式ドキュメントも役割を「**Setup script** = VM 側のツールチェーン（`apt install` 等） / **SessionStart フック** = `npm install` のようなプロジェクト設定」と分けている。**環境の Setup script は空にしておく**（VM 側に足したいものがあるときだけ、非必須コマンドに `|| true` を付けて書く。非ゼロ終了はセッション作成失敗になる）
- フックは `CLAUDE_CODE_REMOTE=true` のときだけ動く（手元の Windows セッションでは no-op）。冪等で、`node_modules/.bin/{jest,tsc,webpack}` が揃っていれば何もしない（`resume` / `clear` でも呼ばれる）
- `npm ci` ではなく `npm install` を使う: 既存の `node_modules`（環境キャッシュのスナップショット）を再利用でき、`package.json` と lock が一時的にずれていてもセッションが死なない
- E2E 用の Chromium もフックが `playwright install chromium` で取得する（**取得失敗は非致命**。unit テスト / lint / ビルドは影響を受けない）。既定環境（Trusted ネットワーク）では実測で取得できて `npx playwright test` が通る（2026-08-12 実測。`/opt/pw-browsers` のプリインストールは chromium-1194 だが `@playwright/test` 1.59 は 1217 を要求するので、この取得が無いと `Executable doesn't exist` で落ちる）。ネットワークが None 等で取得できない環境では、ひとつ上の「リモート / web セッションで E2E を回すとき」の回避策（`executablePath` 直指定）に落とす
- Network allowlist は claude.ai の環境設定 UI 専用で、リポジトリ内からは制御できない（Playwright のブラウザ CDN は `cdn.playwright.dev` / `playwright.azureedge.net` / `playwright.download.prss.microsoft.com`）
- サブモジュール 2 つ（tiab-review-plugin / search-formula-developper。いずれも public）は jest / Playwright / webpack のどれからも参照されないため clone 後の init は不要（参照実装を読むときだけ `git submodule update --init <path>`）
- クラウドへ引き継がれるのはリポジトリ内の `CLAUDE.md` / `.claude/` / `.mcp.json` のみで、`~/.claude/` 配下の個人設定・スキル・メモリは引き継がれない

**操作解説動画（`video/`）**: YouTube 公開用の解説動画を Playwright 収録 + VOICEVOX 音声合成 + ffmpeg 合成で作るパイプライン。正典は [video/REQUIREMENTS.md](video/REQUIREMENTS.md)（PR 分割・受け入れ基準・QA/QC チェックリスト）、実行手順と過去に踏んだ失敗の再発防止メモは [video/README.md](video/README.md)。収録は dev ビルド（`dist/`）を読み込むので事前に `npm run dev` が要る。Chrome 拡張の録画には仮想ディスプレイが必要なため、Linux では `xvfb-run -a -s "-screen 0 1920x1080x24" node video/scripts/record.mjs` のように xvfb 経由で実行する。

**全 14 章を収録・QA 済みで、YouTube に一般公開済み**（<https://youtu.be/RqUFlmncuIE>。`hosted/index.html` / `hosted/help.html` に埋め込み済み）。収録はデモビルド（`npm run build:demo` → `dist-demo/`）を読み込む（`resolveExtensionDir()` が `dist-demo/` → `dist/` の順で解決する）。章ごとの初期状態は `?demoSeed=<プリセット名>`、進捗表示を映すための人工レイテンシは `?demoLatency=<係数>` で URL から渡す（`src/demo/`。係数の実測表は [video/REQUIREMENTS.md](video/REQUIREMENTS.md) §6-4）。**原稿 → TTS → 収録の順を守ること**（シーンが `loadCueDurations()` で音声の実尺を読んで画面を追従させるため）。

**dev ビルドと本番ビルドは出力先を分離している**（`dist/` と `dist-release/`）。**ローカルで実機確認するときは必ず dev ビルド（`dist/`）を読み込むこと**。本番ビルド（`dist-release/`）は webpack が manifest から `key` を削除しており、`key` の無い拡張を unpacked 読込すると Chrome が拡張 ID をパスから導出してしまい、OAuth クライアントに登録済みの `bckokafmjighegpjiocopkagghppnjld` と一致せず認証できない。

**実機確認（Selenium 半自動ハーネス）**: jest / Playwright（すべて stub）ではカバーできない「本物の Chrome 拡張ランタイム + 本物の Google / Gemini / NCBI API」の結合部は [tools/selenium/manualCheck.mjs](tools/selenium/manualCheck.mjs) で通し確認する。操作・検証を自動化し、ログイン / OAuth 同意 / API キー入力だけコンソールで一時停止する。初回は `npm run manual:check -- prepare` で専用プロファイル（`.selenium-profile/`）に dist/ を手動読込。詳細と手順書は [docs/manual-testing.md](docs/manual-testing.md)。

## アルファ配布（Chrome Web Store 申請前のテスター配布）

ストア申請前に、信頼できるテスターへ「パッケージ化されていない拡張機能」として zip を配る運用。リリースまでの中継フェーズ。手順書は [docs/alpha-test-guide.md](docs/alpha-test-guide.md)（テスター向け。Drive 同梱）。

```bash
npm run release:alpha                 # dev ビルド → zip → Drive アップロードを一発
npm run release:alpha -- -NoUpload    # zip 化まで（アップロードしない）
npm run release:alpha -- -SkipBuild   # 既存 dist をそのまま zip → アップロード
```

実体は [scripts/release-alpha.ps1](scripts/release-alpha.ps1)（**UTF-8 BOM 必須** — npm が呼ぶ Windows PowerShell 5.1 が BOM 無しだと日本語を文字化けさせ parse エラーになる）。

- **dev ビルドは拡張名に `(dev)` を自動付与**（webpack の `_locales` transform。production ビルドには付かない）。ストア版とテスター版を見分けるため
- **固定 `key`（manifest）により拡張機能 ID は常に `bckokafmjighegpjiocopkagghppnjld`**。誰がどの PC で unpacked 読み込みしても同一 ID になり、**既存の OAuth client_id がそのまま効く**。アルファ配布が成立する前提条件
- zip 名は `package.json` の `version` 由来（`sr-query-builder-plugin-dev-v<version>.zip`）。バージョンを上げるときは `package.json` と [src/manifest.json](src/manifest.json) の `version` を揃えて更新する
- source map（`*.map`）は除外して圧縮
- アップロードは `rclone` の `gdrive:` リモート経由、宛先は `.env` の `GOOGLE_DRIVE`（フォルダ URL でも ID でも可）。`docs/alpha-test-guide.md` も同時アップロード
- **自動化できない手動作業**: Drive ファイルの共有権限付与（rclone は転送のみ）。同意画面が Production（一般公開）のため、テスターの Gmail を OAuth テストユーザーに登録する作業はもう不要
- **本番リリース時の注意**: `npm run build`（production）は manifest から `key` を削除するが、初回ストアアップロード時だけ zip ルートに対応する `key.pem` を同梱すれば Chrome ウェブストアが同じ拡張 ID（`bckokafmjighegpjiocopkagghppnjld`）を導出するため、ストア用に別の OAuth client_id を作る必要はない。スコープは `drive.file` のみ（非センシティブ）なので Production 公開に OAuth 検証は不要。ただし **`src/manifest.json` の `oauth2.scopes` を狭めるだけでは不十分**: GCP 同意画面の「データアクセス」に登録済みのスコープ宣言は自動では消えないため、両方を揃えないと Production 公開時に検証要求が出る（`spreadsheets` の宣言を消し忘れていたため、2026-08-15 に実際にこれで詰まった）。同意画面は同日中に Production（一般公開）へ切り替え済み

## 本番リリース（Chrome ウェブストア提出用 zip）

Chrome ウェブストアへ提出・更新する zip を作る運用。**アルファ配布（`release:alpha`）とは別物**なので混同しないこと — `release:alpha` はテスター配布用（dev ビルド・拡張名に `(dev)` 付与・version バンプなし・key 除去なし・提出物としての検証なし）、`release`（本節）はストア提出用（本番ビルド・version バンプ必須・key 除去を検証・ストア提出用 zip の内容を機械検証）。

```bash
npm run release -- minor                 # 機能追加を含むリリース（patch / major / 明示 version も可）
npm run release -- minor -Submit         # push 後にストアへ審査提出
npm run release -- patch -NoPush         # push せずローカル commit + zip まで
npm run release -- minor -SkipCiCheck    # CI 状態チェックを省略（gh 未導入 / 未認証の環境）
npm run release -- minor -Force          # 前提チェックの警告（ブランチ不一致等）を停止ではなく警告に落とす
npm run release -- minor -IncludeKeyPem  # 初回ストアアップロード専用。key.pem を zip に同梱
npm run pack:release                     # 既存 dist-release/ だけをパッケージング（version バンプ・commit・push はしない）
```

実体は [tools/release/release.ps1](tools/release/release.ps1)（前提チェック → version バンプ → commit → 本番ビルド → [tools/release/pack.ps1](tools/release/pack.ps1) の実行 → push）と、パッケージング単体を担う [tools/release/pack.ps1](tools/release/pack.ps1)（既存 dist-release/ だけを検証・zip 化したいときはこちら単体で実行できる）。

- API 提出は [tools/release/storeApi.mjs](tools/release/storeApi.mjs)、詳細は [tools/release/README.md](tools/release/README.md)。`-Submit` は版上げ前にストアの認証と提出可否を確認し、`-NoPush` / `-IncludeKeyPem` とは併用不可。upload / publish は自動再試行せず、結果不明は終了コード 3。jest は `tools/` を拾わないため `npm run test:tools` と CI の別ステップで検証する。
- version は **`src/manifest.json` / `package.json` / `package-lock.json` の 3 箇所を揃える運用**。`release.ps1` が 3 箇所同時にバンプし、`pack.ps1` が不一致を検出して停止する
- **既定モデル・手順書（`src/features/formula/agentDraft/procedure.ts`）・`promptVersions.ts` を変えるリリースの前に、`npm run p2f:remeasure` で成績を測り直す**（流し方と判定の規則は [plan-remeasure.md](experiments/protocol-to-formula-loop/plan-remeasure.md)。従量課金の API を使い、3 か月ごとの定時の測定と同じ条件・同じ本数で流す）
- `key.pem`（リポジトリルート直下・gitignore 対象）は**初回ストアアップロードのときだけ** `-IncludeKeyPem` で zip に同梱する。以後の更新提出では同梱しない（Store がアイテムの拡張 ID を既に固定しているため）
- `src/manifest.json` の `key` フィールドは常に保持する（dev の unpacked 読込で拡張 ID を固定するため）。production ビルド（`dist-release/`）からの除去は webpack.config.js の CopyPlugin transform が自動で行い、`pack.ps1` はその除去が起きたことを確認するだけで、削除そのものはしない
- **CI チェックは 2026-08-09 から発火する**: `release.ps1` は `.github/workflows/` にファイルが 1 つでもあれば `gh run list` で `origin/master` の HEAD に対する run を見る。公開ページのデプロイ workflow（`deploy-pages.yml`）を追加したため、オートスキップ（`CI 未配置のためスキップ`）は終了した。実務上の挙動は次のとおり:
  - version バンプ commit は `hosted/**` に触らないので `deploy-pages` は発火しない → 直前の master HEAD に run が無ければ `CI run が見つかりません` の**警告のみ**で先へ進む
  - `hosted/**` を変えた直後にリリースすると、デプロイ実行中は「CI がまだ実行中です」で停止する（`-Force` / `-SkipCiCheck` で回避可）。デプロイ完了を待つのが本筋
  - version バンプ commit はテストにも触れないため `ci.yml`（`typecheck` / `lint` / `lint:css` / `test` / `dev` / `test:e2e`）も同様に発火しない。**`deploy-pages` や `ci.yml` の run 有無だけでテストが通ったことは保証されない**（このスクリプトが見るのは「直前の master HEAD に対する run の有無」であって、リリース対象のコミット自体を CI にかけているわけではない）。リリース前の検証はローカルで `typecheck → test → test:e2e → lint → build` を回すこと

## 公開ページ（GitHub Pages / `hosted/`）

Chrome ウェブストア審査・利用者向けに公開する静的ページ 4 枚（ランディング / 使い方ガイド / プライバシーポリシー / 利用規約）+ **Google Picker 許可ページ**（`picker.html`）+ 共通 `style.css` / `lang.js` / `screenshots/` の正典は [hosted/](hosted/) に置く。デプロイ先は GitHub Pages（ソースは **GitHub Actions**）。

- **プライバシーポリシーの公開 URL は Chrome ウェブストア審査の必須要件**。公開済み URL は `https://youkiti.github.io/sr-query-builder-plugin/privacy-policy.html`
- **プライバシーポリシーの正典は [docs/store/privacy-policy.md](docs/store/privacy-policy.md)**。`hosted/privacy-policy.html` はその転記＋英訳なので、**内容を変えるときは両方を直す**（乖離するとストア審査で参照される URL の内容とリポジトリの原稿がずれる）
- ja / en は**併記ではなく切替**（`lang.js` が `html[data-lang]` で表示側を絞る）。文言を足すときは両言語分を書くこと
- ストア掲載用スクリーンショットは `npm run shots`（Playwright + stub 環境。無人実行）で `hosted/screenshots/` へ出力する（1280×800 の 5 枚）。実 API を叩いた本物の画面で撮り直したいときは `npm run manual:check -- --shots` を使う
- **デプロイは自動**（[.github/workflows/deploy-pages.yml](.github/workflows/deploy-pages.yml)。`master` の `hosted/**` と Picker ページのビルド入力（`src/picker/**` 等）が変わると発火し、`npm run build:picker` → `hosted/` を `_site/` へ組み立てて `actions/deploy-pages` で公開する）。手動のコピー作業は不要。内容を変えずに再デプロイしたいときは Actions タブから `workflow_dispatch` で手動実行する。公開 URL は `https://youkiti.github.io/sr-query-builder-plugin/`（有効）
- **`hosted/picker.html` だけは拡張本体と結合している**（他の 4 ページは読み物）。共有スプレッドシートは `drive.file` スコープでは Picker で選択するまで開けないため、拡張が `chrome.identity.launchWebAuthFlow` でこのページを開き、選択された fileId をリダイレクトで受け取る。**`picker.js` はビルド成果物**（`.gitignore` 済み。正典は [src/picker/picker.ts](src/picker/picker.ts)、`npm run build:picker` が `hosted/` へ出力）。**ビルドに `PICKER_API_KEY` / `PICKER_WEB_CLIENT_ID` / `GCP_PROJECT_NUMBER`（repository variables）が要る。未登録だと PR の CI が green のままデプロイだけが落ちる**。Web OAuth クライアントは拡張用クライアントと同一 GCP プロジェクトに置くこと（`drive.file` の付与はプロジェクト単位のため、別プロジェクトだと選択させても読めない）。詳細は [hosted/README.md](hosted/README.md)
- **アプリの「?」メニューが `hosted/help.html` の `<section id>` と解説動画の章の開始秒を参照している。** id を変えたり動画を上げ直したりしたら [src/lib/guide/topics.ts](src/lib/guide/topics.ts) も直す（`topics.test.ts` が `hosted/` の実物と照合する）。
- **旧方式（`gh-pages` ブランチへ worktree 経由で手動 push）は廃止**。`gh-pages` ブランチは Pages のソースから外れており、push しても公開内容は変わらない（履歴として残置）。経緯と注意点は [hosted/README.md](hosted/README.md)
- スクリーンショットは `hosted/screenshots/*.png` としてリポジトリにコミット済みで、workflow はそれをコピーするだけ（CI で `npm run shots` は走らせない）。撮り直したら生成物をコミットすること
- 提出物一式の全体像・進捗は [docs/store/README.md](docs/store/README.md) を参照

## アーキテクチャ

詳細は [docs/architecture.md](docs/architecture.md)。vanilla TypeScript（UI フレームワーク不使用）+ webpack。

```
src/
├── app/            # メインビュー（フルページタブ）。app.html + hash ルーティング
│   ├── router.ts   # ルート定義（ROUTE_LABELS。home〜history + settings）
│   ├── store.ts    # in-memory ストア（store 自身は永続化しない）
│                   # chrome.storage.local へ書くのは各 service（currentProject / recentProjects /
│                   # blocksDraftBackup / queryOptimizationCheckpoint / 各 API キー / llm.selectedModel）
│   ├── guards.ts   # 前提条件ガード（プロトコル未入力なら #/blocks へ入れない等）
│   ├── bootstrap.ts# DI 配線（views × services × navigate）
│   ├── guide/      # ヘルプツアー（起動・ランナー・一覧・提案帯。定義と進捗は lib/guide/）
│   ├── services/   # 画面とドメインロジックの仲介（protocolService / blocksService / ...）
│   ├── styles/     # ビュー単位に分割した CSS（app.html が <link> で個別に読み込む）
│   └── views/      # 各ルートの描画関数（DOM 直組み。RenderView 型）
│                   # 検索式のトークナイザ等の純粋関数は lib/search-formula-md/expression.ts
│                   # にあり、views/formulaDisplay.ts はそれを再公開しているだけ（features
│                   # から views を import させないため。import 元は formulaDisplay のままでよい）
├── features/       # ドメインロジック（protocol / seeds / formula / validation / conversion / project）
├── lib/            # 横断ライブラリ（google: OAuth+Sheets+Drive / llm: LLMProvider 抽象+Gemini / OpenRouter / Anthropic / OpenAI / ncbi: E-utilities / api-error: 外部 API 失敗の分類 / combination-expression / search-formula-md / guide: ツアー定義と進捗の純関数 / i18n: 領域別の画面文言の日英辞書と表示言語の保存・同期）
├── popup/          # 認証・プロジェクト作成/選択の入口
├── options/        # BYOK 設定（Gemini / OpenRouter / Anthropic / OpenAI の API キー / NCBI API キー）
├── background/     # service-worker + Picker 許可フロー（pickerGrant.ts）
├── picker/         # Google Picker 許可ページの JS（拡張ではなく GitHub Pages 側で動く。
│                   # 出力は hosted/picker.js。webpack.picker.config.js が別途ビルドする）
└── manifest.json   # Manifest V3
```

- CSS: メインビューのスタイルは [src/app/styles/](src/app/styles/) にビュー単位で分割してある（`shell.css` が共通の外枠、以降は `#/draft` → `draft.css` のようにルートと 1:1）。**新しいスタイルは対応するビューのファイルへ書くこと。** 単一の `app.css` から分割したのは、複数の作業が並行するときに同じファイルの末尾へ追記し合って衝突するのを避けるため。ファイルを新設したら `app.html` に `<link>` を足す（webpack はディレクトリごとコピーするので `webpack.config.js` の編集は不要）。読み込み順＝カスケード順なので、`app.html` の `<link>` の並びを入れ替えないこと
- 状態管理: [store.ts](src/app/store.ts) の `AppState` が単一の真実。`protocolDraft` / `blocksDraft` 等は in-memory のみで、リロードで消える（Sheets が永続層）
- E2E hook: [app.ts](src/app/app.ts) は `window.__E2E_PRELOADED_STATE__` があればストアのシードに使う（テスト用 seam。本番動作には影響しない）
- ヘルプツアー: ヘッダーの「ツアー」ボタンから始める。`#/home` には未完了のときだけ提案帯が出る。**E2E の共通スタブ（[appStub.ts](tests/e2e/fixtures/appStub.ts)）は既定で提案帯を止めている**（ストレージの `guide_progress` に `suppressSuggestions: true` を入れる）。提案帯を検証する spec だけが `extraStorage` で `guide_progress` を明示的に渡す。撮影（`tests/shots/`）も同じスタブを使い、デモビルドは `src/demo/app-entry.ts` が同じ値を書く。ビューの要素に付けた `data-tour` はツアーの定義から参照されている。属性を消す・名前を変えると、そのツアーの手順が対象待ちになる（`src/lib/guide/tours/tours.test.ts` が定義と実装を照合する）。構成と、ツアーを 1 本足す手順は [docs/architecture.md](docs/architecture.md) の「2.4 ヘルプツアー」
- テスト戦略は [docs/ui-review-strategy.md](docs/ui-review-strategy.md)（Tier 0〜3）と [docs/ui-deep-test-plan.md](docs/ui-deep-test-plan.md) を参照。E2E は LLM / Google / NCBI をすべて `page.route()` + chrome stub でモックする
- [docs/ui-states.md](docs/ui-states.md) は一部 target spec（実装より先行）。spec をテストに固定化する前に必ず実装と照合し、乖離は同ドキュメントの ⚠️ drift 注記へ

## 未実装・既知のギャップ

- **自動調整の目安件数は固定値**: 既定は 2,000 件（自動調整専用。過大ヒット時フィルタ提案の 10,000 件とは別）。初期式の実測件数に対する比率で目安件数を決める相対目標は未実装で、評価ハーネスで同一初期式の対比較ができるようになってから判断する（[docs/query-optimization-plan.md](docs/query-optimization-plan.md)）
- **自動調整の復元と再開**: リロード後はチェックポイントを中断／完了済みの記録として表示する。入力（研究基準・承認ブロック・シード・目安件数）が一致し、通信・時間・評価試行の残予算がある中断記録だけ、利用者の操作で最良候補を初期式にした新しい run を開始できる。実測はすべてやり直し、過去の却下式・理由・fingerprint は未再検証の AI 文脈だけに使う。予算は元の上限から累積消費分を引く。復元したログは state に保持し、再開した run の最初の試行が届くまでは画面で読める。バックグラウンドでの自動再開や復元ログからの採用保存は行わない。旧形式で再開情報が不足する記録はログ表示に留める。シード 0 件では「目安件数と既知シードの捕捉を満たしました」とは表示しない。設計・実装状況は [docs/query-optimization-plan.md](docs/query-optimization-plan.md) を参照
- **P1 の画面接続は実装済み**: `editView` はチップ編集部品を使用し、`blockInspector` が語の寄与と MeSH 文脈を表示する。自動調整も語別計測・MeSH の追加取得を利用する。NCBI 通信は `eutils.ts` の共有レート制御を通る。画面未接続・レート制御未実装という旧記述は解消済み
- **LLM の選択**：Gemini・OpenRouter・Anthropic・OpenAI の 4 プロバイダが使える。既定モデルは `claude-opus-5-6`（保存済みの `claude-opus-5-5` は読み込み時に置き換える。過去の記録のモデル名は変えない）。モデルを保存していない利用者は、Anthropic のキーがあれば `claude-opus-5-6`、無くて Gemini のキーがあれば従来の `gemini-3.5-flash-lite` で動く（`resolveEffectiveModel`、`src/lib/llm/modelRegistry.ts`）。保存ボタンは、保存済みモデルが無いときに入力されたキーから同じ規則でモデルを決めて書く。Options とアプリ内設定で各 API キーとカスタムモデル ID（最大 20 件）を登録できる。OpenAI のキーだけではモデルを自動選択しない。Anthropic 以外で道具を使うのは OpenRouter の Qwen4 35B-A3B（Featherless 固定）と OpenAI 直接接続の GPT-6.3 Astra、GPT-6.2 Sol。3 モデルとも推論の強さは medium に固定する。Anthropic の構造化出力と道具の応答は `stop_reason` を先に見る。`schema_enforcement_failed` だけを `withRetry` で送り直し、`max_tokens`・`refusal`・想定外の終了は `LlmResponseError` として止める。捨てた応答も費用と LLMApiLog に残す（対応表は `src/lib/llm/AnthropicProvider.ts`）。スタブの応答には `stop_reason` を必ず入れる。
- E2E ジャーニー J1（新規作成→export 貫通）は draft 生成〜検証の主要経路を journey-draft-generate.spec.ts で回帰確認済み。J4（expand の i/e/m 判定・n/p 移動・Sheets append 録音）と J5（expand 取得時の Sheets 403 / NCBI 429 / LLM 500 の分類つき案内・再取得）は実装済み。Phase E の表で残っているのは OAuth 失効のモーダルと、エラー分類の他ビューへの展開（[docs/ui-deep-test-plan.md](docs/ui-deep-test-plan.md) Phase D/E）

## 目的（ゴール）

MIT ライセンスの OSS Chrome 拡張 **sr-query-builder-plugin**。ユーザーフロー：

1. 研究プロトコル（RQ・PICO・組入/除外基準）を入力（手入力 / `protocol.md` / `.docx` の 3 系統）。入力直後に「シード論文があれば PMID を登録」フローを提示
2. 生成 AI で PubMed 検索式のドラフトを作成
3. `search-formula-developper` 相当の検証ロジックで検証・最適化（シード論文捕捉率、MeSH 分析など）。途中で「この論文は組入対象ですか？」と候補をユーザーに尋ね、シード集合を動的に育てる
4. 最終的な PubMed 検索式を他データベース（CENTRAL / Embase(Dialog) / ClinicalTrials.gov / ICTRP）へ変換して出力し、PubMed の nbib ダウンロードボタンまで案内する

`search-formula-developper` は AI で作った検索式を人間と対話的に検証・変換する Python ツール群。本拡張はその対話部分をブラウザ UI として提供し、**ロジックは TypeScript へ移植**する（サブモジュールはリファレンス実装・テスト用データ源。本体からは呼び出さない）。

## 確定している要件（要件定義の合意事項）

### データ保存

- **Google Sheets を共有 DB として使用**（tiab-review-plugin と同じ思想）。監査ログ・バージョニング目的で、プロトコル・検索式ドラフト・検証結果・LLM API ログをすべてシートに残す。

#### Sheets タブ設計

詳細は [docs/requirements.md §3.1](docs/requirements.md) 参照。1 スプレッドシート = 1 プロジェクト = 1 Drive フォルダの紐づけで、**プロジェクト識別子は `Meta` タブに 1 行だけ保持**（他タブに `project_id` 列は持たせない）。

| タブ名 | 役割 |
|---|---|
| `Meta` | プロジェクト識別（`project_id` / `drive_folder_id` / `spreadsheet_id` / `schema_version`）。統合アプリは Meta タブだけ読めば紐づけできる |
| `Protocol` | RQ / フレームワーク種別（pico/peco/pcc/spider/custom）/ 組入除外基準 / `combination_expression` / 元テキストへの Drive URL（versioning あり） |
| `ProtocolBlocks` | 1〜5 個の検索式ブロック定義。`search_formula.md` の `#1`〜`#5` と 1:1 対応。PICO 固定ではなく汎用ブロックモデル。LLM が抽出 → ユーザーが承認/編集 |
| `SeedPapers` | PMID / title / source（`initial` or `interactive`）／ユーザー判定（include / exclude / maybe） |
| `FormulaVersions` | version_id / formula_md / created_at / created_by / parent_version_id / model（下書きを支援した LLM モデル ID。#/export の Methods 文案に使用） / saved_by / app_version / models_used / ai_first_used_on / ai_last_used_on（寄与した AI 呼び出しの最初と最後の日。UTC。数え方は docs/requirements.md §3.1） |
| `ValidationLog` | version_id / total_hits / capture_rate / captured_pmids / missed_pmids |
| `Conversions` | version_id / target_db / converted_formula / exported_at |
| `LLMApiLog` | timestamp / provider / model / purpose / prompt_ref / response_ref / tokens_in / tokens_out / latency_ms / error。フル payload は Drive の `{drive_folder_id}/logs/llm/{log_id}.json`、Sheet には URL と要約のみ |
| `Config` | LLM プロバイダ設定・API キーの参照（キー本体は `chrome.storage` 側） |
| `OptimizationLog` | 自動調整の基準・結果と、保留候補の除外の証跡。追記のみ |

### シード論文の対話的拡張フロー

検索式ドラフト後、現式を 2 軸（MeSH 一段上＋explode / フリーワード synonym）で広げた拡張式の**外側**（margin = 拡張式 NOT 現式）を検索し、その中から AI が**境界事例っぽい数件**を選んでユーザーに include / exclude / maybe をワンクリック判定させる。`include` は `SeedPapers` に `source=interactive` として追加される。margin は現式の外側なので、include されれば `check_final_query` 相当の再検証で捕捉率が 100% を割り、取りこぼしが顕在化する。あわせて「どの拡張語が拾えたか」を集計して検索式の**更新提案**（ブロック #N にこの語を足すと M 件回収）を提示する（採用は `#/draft` で手動）。**実験的機能（dev）** として UI に明示。詳細は [docs/requirements.md §4.5](docs/requirements.md)。

### Python CLI の移植方針

- **Python CLI を TypeScript へ移植**（Native Messaging は不採用。Chrome Web Store 配布でユーザーに Python 環境を要求しないため）。
- 移植元は [search-formula-developper/scripts/](search-formula-developper/scripts/)。NCBI E-utilities はブラウザから直接 `fetch`（CORS は `host_permissions` で解決）。
- 優先度: **P0**（移植済み）= check_search_lines / check_final_query / generate_all_database_search / extract_mesh。**P1** = check_block_overlap / check_mesh 系。**P2（対象外含む）** = ERIC 系・Ovid 変換・Rayyan CSV。

### LLM 戦略

- [LLMProvider](src/lib/llm/) を通じて Gemini、OpenRouter、Anthropic、OpenAI に接続する。OpenAI は Responses API を使う。モデル ID に `/` があれば OpenRouter、なければ `claude-` は Anthropic、`gpt-` は OpenAI、それ以外は Gemini に送る。OpenAI のキーだけを保存しても自動選択しない。「使用モデル」で GPT を選ぶ。
- API キーは **BYOK**。`chrome.storage` に保存し、Options 画面で設定する。
- AI の役割: 検索式ドラフト生成・MeSH 提案・シノニム展開・ブロック改善案・検証結果の解釈補助まで、ワークフロー全体のアシスタント。

### 出力物（MVP）とスコープ境界

- PubMed 検索式 `.md`（`search_formula.md` 互換: `## PubMed/MEDLINE` セクション、コードブロック、`#N` 行番号、最終行 `#N AND #M`。フォーマット定義は [search-formula-developper/CLAUDE.md](search-formula-developper/CLAUDE.md)）
- 他 DB 変換: CENTRAL / Embase(Dialog) / ClinicalTrials.gov / ICTRP
- **作らない**: PRISMA 用記述ブロック、Rayyan 連携、nbib ダウンロードの自動化（ボタンまで誘導するだけ）、スクリーニング、重複除去、全文 PDF 取得
- 本拡張の責務は「研究プロトコル → 検証済み検索式 → 各 DB で抄録をダウンロードするところまで案内」。スクリーニング以降は tiab-review-plugin / 外部ツールに引き渡す

### 統合アプリ視点の将来設計

将来、複数の SR 系 Chrome 拡張を束ねる **統合 Chrome 拡張** を構築する想定。このため：

- `project_id`（UUID v4）はプロジェクト作成時に本拡張が自動発行し、`Meta` タブに保持する
- データ受け渡しフォーマット（Sheets タブ設計 + エクスポート用 JSON スキーマ）を明文化し、統合アプリはスキーマだけ知っていればよい状態にする
- 下位アプリ間の遷移は「統合アプリが該当スプレッドシートを開く / 該当拡張のフルページタブを起動する」方式で、データコピーは原則行わない

## 技術スタック

[tiab-review-plugin](tiab-review-plugin/) に準拠：

- Chrome Extension Manifest V3（メインビューは `chrome.tabs.create` で開くフルページ。Side Panel API は使わない。補助的に Popup + Background）
- TypeScript / HTML / CSS（vanilla、フレームワーク不使用）+ webpack
- Google OAuth 2.0（`chrome.identity`）+ Google Sheets / Drive API
- LLM: Gemini API + OpenRouter API + Anthropic Messages API + OpenAI Responses API（`LLMProvider` 抽象経由。既定モデルは Claude Opus 5.6）
- テスト: jest（jsdom）+ Playwright（実 Chromium）+ `@axe-core/playwright`
- Node.js ≥ 18

## サブモジュール

| パス | 役割 | 参照すべきドキュメント |
|---|---|---|
| [tiab-review-plugin/](tiab-review-plugin/) | 技術スタックとアーキテクチャの参照実装（別の Chrome 拡張） | [tiab-review-plugin/AGENTS.md](tiab-review-plugin/AGENTS.md) |
| [search-formula-developper/](search-formula-developper/) | PubMed 検索式の検証・変換 CLI（Python 3.7+） | [search-formula-developper/CLAUDE.md](search-formula-developper/CLAUDE.md), [search-formula-developper/Readme.md](search-formula-developper/Readme.md) |

サブモジュール内で作業するときは、そのサブモジュールの CLAUDE.md / AGENTS.md を最優先する。ここ（ルート CLAUDE.md）は本体実装と「2 つをどう統合するか」を扱う。

### サブモジュール操作の注意

- サブモジュールは独立リポジトリ。ルートからの `git submodule update` と、サブモジュール内での `git pull` / コミットを混同しないこと。
- 新しいサブモジュールを追加する場合は `git submodule add <url> <path>` を使い、`.gitmodules` の差分をコミットする。

## 作業上の原則（tiab-review-plugin/AGENTS.md より継承）

- AI の結果に影響する変更（既定モデルとその版、プロンプトの文面と `promptVersions.ts` の版、生成設定の既定値、集計方法）は `CHANGELOG.md` の「未リリース」に必ず書く。

1. **ブランチ強制**: `main` / `master` / `develop` で直接作業しない。変更前に作業ブランチを切る。
   - **例外（意図的）**: `npm run release`（[tools/release/release.ps1](tools/release/release.ps1)）による version バンプ commit は `master` へ直接 push する。差分は `src/manifest.json` / `package.json` / `package-lock.json` の version 文字列 3 箇所のみで機能変更を含まず、スクリプト自身が push 前に「作業ツリーがクリーンであること」「本番ビルドと zip 化・検証が通ること」を機械的にゲートする。PR / レビュー待ちを挟む理由がないほど差分が小さく、かつ安全装置がスクリプト側にある場合に限った狭い例外であり、抜け穴として拡大解釈しないこと（機能変更を混ぜようとしても作業ツリーの汚れチェックで止まる）。
2. **日本語化**: ユーザー向けアーティファクト（計画書・タスク・要件書・コミットメッセージ・コード内コメント）は日本語で書く。思考プロセスだけ英語でよい。
3. **既存テスト保護**: 既存テストが落ちたら、まず実装のバグを疑う。テスト側を直す場合は「意図した仕様変更」であることをユーザーに確認する。
4. **ドキュメント同期**: 仕様や機能を変えたら、関連ドキュメント（README、仕様書、コメント）も同時に更新する。
5. **機密情報**: API キー・OAuth トークン等はログ／アーティファクト／チャット応答に絶対出さない。`.env` の扱いに注意。トークンをログに出すときは `token.substring(0, 8) + '...'` で省略する。
6. **自動化の限界**: ツール実行が複数回失敗したら執拗に再試行せず、状況を報告する。
7. **テスト通過後の dev ビルド検証**: 実装変更のテスト (`npm test`) が通ったら、作業完了を報告する前に必ず `npm run dev` を実行して webpack が成功することを確認する。型チェック・単体テストだけでは webpack の解決エラー（import パス・asset 参照など）を拾いきれないため。本番ビルド (`npm run build`) は `.env` の `OAUTH_CLIENT_ID` を要求するので、ローカル検証では dev ビルドを基準にする。ビルドが壊れた状態で「完了」報告をしない。
8. **UI 変更時は E2E も回す**: 画面・CSS・ルーティングに触れたら `npm run test:e2e` まで通す（axe の a11y 検証を含む）。
   - **ただし axe の `color-contrast` ルールは E2E の全 17 箇所で無効化してある**（`tests/e2e/*.spec.ts` の `new AxeBuilder({ page }).disableRules(['color-contrast'])`）。`tokens.css` のコントラスト初期値が MVP の範囲外という判断による意図的な設定で、[popup.spec.ts](tests/e2e/popup.spec.ts) にその旨のコメントがある。
   - 結果として、**「axe violation ゼロ」は新しく足した配色の妥当性を一切保証しない**。新規スタイルで文字色と背景色を同時に指定したら、コントラスト比は自分で確認すること（通常サイズ文字は WCAG AA で 4.5:1 以上、大きい文字は 3:1 以上）。
   - 実例: `--color-warning`（`#c57d1b`）を警告バナーの淡い背景（`#fdf3e3`）に載せると **3.02:1** で基準未満になる。文章体の通知（[blocks.css](src/app/styles/blocks.css) の `.blocks__draft-notice` 等）が文字色を指定せず既定の `--color-text` に委ねているのはこのため（同じ背景で 15.77:1）。警告であることはボーダーと文頭の記号で示す。
   - **要素を弱めるのに `opacity` を使わない。`color` を使う**: `opacity` は子孫をまとめて 1 グループとして合成するため、内側の色付きセグメント（`.draft__term--mesh` 等）が自分の文字色でコントラストを回復できない。`opacity: 0.5` で 3.28:1、`0.7` でも 3.80:1 まで落ちた実例が `.bins__delta-row--redundant`（blockInspector.css）と `.formula-diff__term--same`（edit.css）にある。どちらも `color: var(--color-text-muted)`（同じ背景で 4.93:1）へ置き換えて解消し、`opacity` に戻されると再発するので理由を両方の CSS にコメントで残してある。
   - **半透明の背景を重ねるときは合成後の実効色で計算する**: 淡い tint の上にさらに語ごとの半透明色が載る三層構造（`--color-bg-muted` → 差分 tint → `.draft__term--mesh`）では、tint 単体が薄く見えても MeSH の文字色が AA を割る。edit.css の差分 tint の alpha はこの計算で決めてあるので、「薄いから濃くしよう」と tint だけ単独で戻さないこと。
   - **`color-contrast` は無効化されているが `link-in-text-block`（WCAG 1.4.1）は有効**: `globals.css` が `a { text-decoration: none; }` を全体に効かせているため、リンクを平文の隣に置くと**色でしか区別できず** axe が violation を出す。`#/edit` で MeSH リンクを式の中に描画したときに実際に踏んだ（下線を edit.css / blockEditor.css に限定して付与して解消）。`#/draft` は `<span>` を描画していてリンクではないため対象外。
   - **`#/edit` では jsdom が green でも「見えている」ことは保証されない**: jsdom の `.click()` / `querySelector` は CSS の可視性を無視するが、Playwright の `fill()` / `toBeVisible()` は尊重する。生テキスト編集欄を `<details>` で畳んだ変更が unit テスト全通過のまま [journey-edit-save.spec.ts](tests/e2e/journey-edit-save.spec.ts) を 7 件中 6 件落とした。**しかも落ちたのは `app-edit.spec.ts` ではなかった**ので、`#/edit` に触るときは関連しそうな spec だけに絞らず E2E 全体を回すこと。
