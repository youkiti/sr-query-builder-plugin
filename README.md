# sr-query-builder-plugin

研究プロトコル（RQ / PICO / PECO / PCC / SPIDER / custom など）から PubMed 検索式を生成・検証し、CENTRAL / Embase(Dialog) / ClinicalTrials.gov / ICTRP 向けに変換する MIT ライセンスの OSS Chrome 拡張です。

**[Chrome ウェブストアでインストール →](https://chromewebstore.google.com/detail/sr-query-builder-plugin/bckokafmjighegpjiocopkagghppnjld)**

> **ステータス**: Chrome ウェブストアで**公開中**。`master` ブランチは次版を開発中です。プロトコル入力 → ブロック承認 → シード論文 → 検索式ドラフト → 検証 → エクスポートの各ルートと unit / E2E テストスイートを実装済みですが、P1 分析ロジック（ブロック重複・MeSH 分析）などは未実装です。詳細は [docs/requirements.md](docs/requirements.md)・[docs/architecture.md](docs/architecture.md)・[CLAUDE.md](CLAUDE.md) の「未実装・既知のギャップ」を参照してください。

## 公開ページ

- [ランディングページ](https://youkiti.github.io/sr-query-builder-plugin/)
- [使い方ガイド](https://youkiti.github.io/sr-query-builder-plugin/help.html)
- [プライバシーポリシー](https://youkiti.github.io/sr-query-builder-plugin/privacy-policy.html)
- [利用規約](https://youkiti.github.io/sr-query-builder-plugin/terms-of-service.html)

## 使う人向け

検索式の作成経験がある研究者か図書館員が使うことを想定しています。AI が作る検索式は関係のない文献を多く拾うことがあり、precision（適合率）を上げるには、経験のある人の確認と調整が必要なためです。[Chrome ウェブストアからインストール](https://chromewebstore.google.com/detail/sr-query-builder-plugin/bckokafmjighegpjiocopkagghppnjld)してください。使い方は[使い方ガイド](https://youkiti.github.io/sr-query-builder-plugin/help.html)にまとめています。研究プロトコル・検索式・検証結果などのデータは開発者のサーバーではなく利用者ご自身の Google スプレッドシート / Google Drive に保存されます（詳細は[プライバシーポリシー](https://youkiti.github.io/sr-query-builder-plugin/privacy-policy.html)を参照）。

<a id="benchmark"></a>

## ベンチマーク（モデルごとの成績）

設定画面の「使用モデル」の横にある「?」は、この節を開きます。既定のモデルを Claude Opus 5.6 にした根拠も、次の表です。

### 既定のモデルの成績（検証群 74 件）

公開済みのシステマティックレビュー 74 件について、プロトコルだけを渡して PubMed 検索式を作らせ、そのレビューが組み入れた研究をどれだけ拾えたかを測りました。3 行とも、このアプリの生成経路で、1 レビューにつき 1 本ずつ作った値です。

| モデル（推論の強さ） | 測定日 | 平均再現率（95% 信頼区間） | 全捕捉の割合 | ヒット件数（中央値） | 失敗した本数（74 本中） | 所要時間（1 本、中央値） | 費用（1 本） |
|---|---|---|---|---|---|---|---|
| **Claude Opus 5.6（medium）。Anthropic の既定** | 2026-12-23 | **0.970（0.957〜0.981）** | 66.2% | 2,492 | 0 | 74 秒 | 約 0.22 ドル（割引なしで約 0.47 ドル） |
| **Gemini 3.5 Flash Lite（指定なし、1 問 1 答）。Gemini のキーだけのときの既定** | 2026-12-23 | **0.813（0.754〜0.866）** | 32.4% | 4,393 | 1（0 件） | 29 秒 | 約 0.008 ドル以下 |
| 参考: Claude Opus 5.5（medium）。前の既定 | 2026-12-17 | 0.960（0.944〜0.975） | 62.2% | 1,365 | 0 | 54 秒 | 約 0.15 ドル（割引なしで約 0.28 ドル） |

- Opus 5.6 と 5.5 の平均再現率の差は +0.010（95% 信頼区間 0.003〜0.019）でした。測る前に決めた条件（差の信頼区間の下限が −0.03 を上回り、失敗した本数が 5.5 以下）を満たしたので、既定を 5.6 に替えました。確かめたのは大きく劣らないことで、5.6 が優れていることを示すための測定ではありません。
- **5.6 の式はヒット件数が多くなりました。** 中央値は 1,365 件から 2,492 件、同じレビューどうしの比の中央値は 1.21 倍です。費用と所要時間も増えました。
- 5.5 と 5.6 は測った日が違うので、差にはその間の PubMed 側の変化も混ざりえます。各 1 本なので、生成のたびの揺れも分けられません。
- この 74 件は、手順書を採用するかどうかの判定やモデルの比較に使ってきたレビューで、まったく使っていない集合ではありません。
- 費用は、Opus が実際の請求額（キャッシュの割引を入れた額）の平均、Gemini がトークン数にアプリの料金表を掛けた上限です。
- 下にある 20 件の表とは、レビューも手順書の版も違います。値を直接比べないでください。
- 条件は[計画書](experiments/protocol-to-formula-loop/plan-opus56-default.md)、詳しい結果は[実験の記録](experiments/protocol-to-formula-loop/log.md)の「既定モデルを Opus 5.6 に替える確認」の節にあります。

### 過去の測定: 固定小集合 20 件でのモデルの比較

ここから下は、既定が Claude Opus 5.5 だったときの記録です。

公開済みのシステマティックレビュー 20 件について、プロトコルだけを渡して PubMed 検索式を作らせ、そのレビューが組み入れた研究をどれだけ拾えたかを測りました（2026-10-08 測定。Gemini 3.5 Flash Lite の行だけ 2026-11-07 測定。1 レビューにつき 3 本ずつ作り、1 本の値は 3 本の平均です）。

| モデル（推論の強さ） | 動かし方 | 平均再現率 | 全捕捉の割合 | ヒット件数（中央値） | 3 本束ねの平均再現率 ※1 | 所要時間（1 本、中央値） | 費用（1 本） |
|---|---|---|---|---|---|---|---|
| **Claude Opus 5.5（medium）** | **このアプリの生成経路** | **0.934** | **60.0%** | **1,040** | 測っていない | 64 秒 | 約 0.28 ドル以下 ※2 |
| **Gemini 3.5 Flash Lite（指定なし）** | **このアプリの生成経路（1 問 1 答）** | **0.822** ※6 | **41.7%** | **4,270** | 測っていない | 23 秒 | 約 0.008 ドル以下 ※7 |
| Claude Opus 5.5（medium） | 実験用の実行環境 | 0.948 | 61.7% | 1,087 | 0.965 | 48 秒 | 金額は出していない |
| gpt-6-astra（medium） | 実験用の実行環境（codex） | 0.945 | 61.7% | 1,634 | 0.955 | 97 秒 | 金額は出していない ※3 |
| Claude Sonnet 5.5（medium） | 実験用の実行環境 | 0.905 | 55.0% | 1,297 | 0.934 | 30 秒 | 金額は出していない |
| Gemini 3.8 Flash（high） | 実験用の実行環境 | 0.861 | 46.7% | 694 | 0.869 ※4 | 300 秒 | 約 0.5 ドル ※5 |
| Claude Haiku 5.5（指定なし） | 実験用の実行環境 | 0.860 | 45.0% | 901 | 0.907 | - | 金額は出していない |
| GLM-5.3（high） | 実験用の実行環境（OpenRouter） | 0.826 | 45.0% | 629 | 0.885 | 67 秒 | 0.028 ドル |
| Qwen3.8 27B（high） | 実験用の実行環境（OpenRouter） | 0.812 | 43.3% | 718 | 0.880 | 166 秒 | 0.020 ドル |

- **平均再現率**: レビューが組み入れた研究のうち、式が拾えた割合（研究単位）。
- **全捕捉の割合**: 組み入れた研究を 1 つも落とさなかった実行の割合。
- **ヒット件数**: 作った式の PubMed でのヒット件数。20 件の中央値。
- ※1 同じ条件で作った 3 本を OR で束ねた式の成績です。**このアプリには束ねる機能が無いので、アプリでは出せない値です。**
- ※2 2026-10-08 の料金表で、キャッシュの割引を入れずに計算した上限です。
- ※3 ChatGPT のサブスクリプションの利用枠で実行しました。
- ※4 束ねた式 20 件のうち 1 件は、ワイルドカードが PubMed の上限（256 個）を超えて実行できず、再現率 0 として数えています。
- ※5 60 本あまりの合計（約 30 ドル。キャッシュの割引を入れない計算）を本数で割った値です。
- ※6 60 本のうち 1 本は PubMed のヒットが 0 件で、再現率 0 として数えています。Opus 5.5 の行との平均再現率の差は −0.111（95% 信頼区間 −0.183〜−0.048。レビュー単位のブートストラップ）です。
- ※7 アプリの料金表（入力 100 万トークンあたり 0.3 ドル、出力 2.5 ドル）で、キャッシュの割引を入れずに計算しました。60 本の合計は約 0.46 ドルです。

**表に無いモデルは、このアプリでは測っていません。** Gemini 2.0 Flash（無料プランを検出したときの切り替え先）は、Google が 2026-06-01 に提供を終えており、生成の要求が通らないため測れませんでした。

Haiku の推論の強さは、アプリでは medium で送ります。表は実験用の実行環境での値です。

### 過去の測定: 他社のモデルを Opus 5.5 と同じ作り方で動かした比較

すぐ上の 20 件の表の 1 行目（Claude Opus 5.5、このアプリの生成経路）と同じ作り方、つまり件数と MeSH を調べながら式を作る経路を、測定用のコードで他社の 5 モデルに使わせました（2026-12-13 測定。同じ 20 件、OpenRouter 経由、推論の強さは medium。**1 レビューにつき 1 本だけ**で、上の表の 3 本の平均とは本数が違います）。

| モデル | 平均再現率 | Opus 5.5（0.934）との差（95% 信頼区間） | 全捕捉の割合 | ヒット件数（中央値） | 0 件で失敗した本数 | 所要時間（1 本、中央値） | 費用（1 本） ※8 |
|---|---|---|---|---|---|---|---|
| **Claude Opus 5.5（基準。上の表の 1 行目、3 本の平均）** | **0.934** | 基準 | 60% | 1,040 | 0 | 64 秒 | 約 0.28 ドル以下 ※2 |
| GPT-6.3 Astra | 0.956 | +0.022（−0.000〜0.049） | 55% | 1,062 | 0 | 79 秒 | 約 0.22 ドル |
| Qwen4 35B-A3B（提供元 Featherless） | 0.925 | −0.009（−0.045〜0.029） | 50% | 1,006 | 0 | 35 秒 | 約 0.002 ドル |
| GPT-6.2 Sol | 0.921 | −0.013（−0.034〜0.009） | 55% | 857 | 0 | 45 秒 | 約 0.04 ドル |
| Gemini 4 Neon | 0.619 | −0.314（−0.514〜−0.127） | 50% | 987 ※9 | 7 | 186 秒 | 約 0.36 ドル |
| Gemini 4 Carbon | 0.564 | −0.370（−0.582〜−0.170） | 35% | 1,118 ※9 | 8 | 345 秒 | 約 0.83 ドル |
| 参考: Gemini 4 Neon（結合式の書き間違いだけを直した場合） ※10 | 0.948 | +0.015（0.002〜0.030） | 65% | 1,223 | 出していない | 同上 | 同上 |
| 参考: Gemini 4 Carbon（結合式の書き間違いだけを直した場合） ※10 | 0.957 | +0.024（0.002〜0.048） | 65% | 1,469 | 出していない | 同上 | 同上 |

- ※8 送信ごとに記録した費用の、20 本の合計を 20 で割った値です。20 本の合計は、Astra 4.31 ドル、Qwen4 0.04 ドル、Sol 0.80 ドル、Neon 7.27 ドル、Carbon 16.52 ドルでした。
- ※9 0 件で失敗した実行を除いた中央値です。
- **この比較表は測定用のコードで動かした値です。** アプリでは Anthropic のモデル、Qwen4 35B-A3B、OpenAI に直接つないだ GPT-6.3 Astra と GPT-6.2 Sol がこの作り方を使います。表の Astra と Sol は OpenRouter 経由で測った値で、アプリの直接連携での値は下の「おすすめモデルを決め直すための比較」にあります。Qwen4 は表と同じ提供元（Featherless）・推論の強さ（medium）で動き、アプリの実装での値も下の節にあります。
- Astra、Qwen4、Sol は、Opus 5.5 との差があるとは言えませんでした。同じ成績だと示したわけではなく、各 1 本なのでモデルどうしの順位も決められません。
- Gemini の 2 モデルが下回ったのは、概念ブロックをつなぐ結合式を `1 AND #2` のように書き間違えた実行が合わせて 17 本あり、うち 15 本で検索の結果が 0 件になったためです。アプリでは概念ブロックの確認画面がこの書き方をエラーにしますが、この測定にはその確認がありません。書き間違えの原因は調べていません。
- ※10 結果を見た後に足した参考の計算です。書き間違えた 17 本の結合式だけを「全ブロックの AND」に直し、モデルが書いた各ブロックの式は変えずに採点し直しました。モデルは間違った結合式の件数（0 件など）を見ながらブロックの式を作っていたので、初めから正しい結合式で作らせた値ではありません。
- 詳しい表は[実験の記録](experiments/protocol-to-formula-loop/log.md)の「他社モデルの比較」の節と、[集計の出力](experiments/protocol-to-formula-loop/reports/app-models-fixed.json)にあります。

### 過去の測定: おすすめモデルを決め直すための比較（検証群 74 件）

先頭の表と同じ 74 件で、手順書を 1.1.0 に変える前に、アプリの接続と生成コードをそのまま使い、道具を呼びながら式を作る 4 モデルを比べました（2026-12-13 測定。1 レビューにつき 3 本、計 888 本。推論の強さは medium）。**条件をすべて満たした候補は無く、この時点のおすすめは Claude Opus 5.5 のままでした。**

| モデル | 平均再現率 | Opus 5.5 との差（95% 信頼区間） | 全捕捉の割合 | ヒット件数（中央値） | 失敗した本数（222 本中） | 所要時間（1 本、中央値） | 費用（1 本） ※11 | 判定 |
|---|---|---|---|---|---|---|---|---|
| **Claude Opus 5.5** | **0.945** | 基準 | 56.8% | 1,467 | 0 | 47 秒 | 約 0.14 ドル | 基準 |
| GPT-6.3 Astra | 0.963 | +0.018（0.007〜0.032） | 65.3% | 2,821 | 0 | 81 秒 | 約 0.21 ドル | 不合格（件数） |
| GPT-6.2 Sol | 0.913 | −0.031（−0.065〜−0.005） | 53.6% | 1,283 | 2 | 42 秒 | 約 0.03 ドル | 不合格（再現率、失敗） |
| Qwen4 35B-A3B（提供元 Featherless） | 0.896 | −0.049（−0.074〜−0.024） | 48.2% | 3,993 | 2 | 69 秒 | 約 0.003 ドル | 不合格（再現率、失敗、件数） |

- 条件は測定の前に決めました。差の 95% 信頼区間の下限が −0.03 を上回ること、失敗した本数が Opus 5.5 以下であること、ヒット件数の中央値が Opus 5.5 の 1.5 倍以下であることの 3 つです。合格したモデルと Opus 5.5 のうち、費用が最も低いものをおすすめの候補にします。
- Astra は Opus 5.5 より多くの研究を拾いましたが、ヒット件数が多く、費用も高くなりました。
- ※11 実際の請求額（キャッシュの割引を入れた額）を本数で割った値です。割引を入れない場合は、Opus 5.5 が約 0.25 ドル、Astra が約 0.62 ドル、Sol が約 0.09 ドル、Qwen4 が約 0.004 ドルです。
- この 74 件も、手順書を採用するかどうかの判定に使ったレビューで、まったく使っていない集合ではありません。
- 条件は[計画書](experiments/protocol-to-formula-loop/plan-select-default.md)、詳しい結果は[実験の記録](experiments/protocol-to-formula-loop/log.md)の「おすすめモデルの比較」の節と[集計の出力](experiments/protocol-to-formula-loop/reports/select-default-validation.json)にあります。

### 読むときの注意

- 今の手順書（1.1.0）で測ったのは、先頭の表の Opus の 2 行だけです。「過去の測定」の表で道具を呼んで検索式を作った成績は、1.1.0 に変える前の文面で測った値です。
- **20 件のモデル比較の表で、アプリのコードをそのまま動かしたのは先頭の 2 行だけです。** ほかの行は、同じ手順書を実験用の実行環境で動かした結果で、アプリでそのモデルを選んだときの成績ではありません。アプリでは、Gemini のモデルと、Qwen4 35B-A3B を除く OpenRouter のモデルは、1 問 1 答で式を作ります。Gemini 4 Neon・Carbon や Astra・Sol を OpenRouter の ID（GPT なら `openai/...`）で追加した場合も 1 問 1 答です。表の Gemini 3.8 Flash の行は道具を呼ぶ実験用の経路の値で、アプリで選んだときの成績ではありません。
- Gemini 3.5 Flash Lite の行は、Opus の行と経路もモデルも違います。差がどちらから来たかは分けられません。
- 「過去の測定」の最初の 2 つの表の 20 件は、手順書を選ぶ過程で繰り返し使ったレビューです。それ以外のレビューで同じ成績になるかは確かめていません。
- モデルのあいだの差には、推論の強さ、API の形式、提供元の違いが混ざっています。
- 実験には人の確認が入っていません。アプリでは、概念ブロックを人が直してから式を作るので、実際の成績は確認のしかたで上下します。
- 測ったのは、式を最初に作る部分だけです。そのあとの自動調整は対象に入っていません。
- 既知の研究を拾えたことは、未知の適格研究を漏らさないことを保証しません。
- 評価は開発者自身によるもので、第三者による独立した検証はまだありません。第三者による検証を歓迎します。下の実験の記録と集計の出力、このリポジトリのソース（MIT ライセンス）を使えます。結果や質問は [Issues](https://github.com/youkiti/sr-query-builder-plugin/issues) か、アプリの「?」メニューの「相談する」で知らせてください。

条件・数え方・信頼区間・ほかの比較は、[実験の記録](experiments/protocol-to-formula-loop/log.md)（第 4〜6 ラウンドと「アプリの生成経路での確認」の 2 節）と [集計の出力](experiments/protocol-to-formula-loop/reports/) にあります。既定の 2 モデルは 3 か月ごとに同じ 74 件で測り直し、[再測定の記録](experiments/protocol-to-formula-loop/remeasurements.md)に足します（[決まり](experiments/protocol-to-formula-loop/plan-remeasure.md)）。

## 開発する人向け

ソースからビルドして動作確認・開発したい方向けの手順です。ストアからインストールするだけの一般利用者にはこの節は不要です。

### 主なドキュメント

- [要件定義書](docs/requirements.md)
- [画面遷移図](docs/ui-flow.md)
- [ブロック承認 UI ワイヤーフレーム](docs/ui-block-approval.md)
- [アーキテクチャ / ディレクトリ構造](docs/architecture.md)
- [ライブラリアンフローチャート](docs/librarian-flowchart.md)
- [UI レビュー戦略](docs/ui-review-strategy.md)
- [UI 状態マトリクス](docs/ui-states.md)

### 開発環境

- Node.js ≥ 18
- npm ≥ 10

```bash
npm install
cp .env.example .env  # OAuth クライアント ID を設定
npm run dev           # 開発ビルド（dist/ へ出力）
npm run watch         # 差分ビルド
npm run build         # 本番ビルド（dist-release/ へ出力）
npm run pack:release  # dist-release/ をストア提出用 zip に変換（要 npm run build）
npm run lint
npm run lint:css      # stylelint（[hidden] 規約の固定化）
npm run typecheck
npm run test
npm run test:coverage
npm run test:e2e      # Playwright スモーク（事前に `npx playwright install chromium` が必要）
```

### UI レビュー層（[docs/ui-review-strategy.md](docs/ui-review-strategy.md)）

`npm run lint:css` は CSS の `[hidden]` リセット規約を固定化する Tier 0、`npm run test:e2e` は実 Chromium で app 全 11 ルート + popup + options の可視状態・ガード・ジャーニー・axe a11y 監査を回す Tier 2 / Tier 3（[docs/ui-deep-test-plan.md](docs/ui-deep-test-plan.md) Phase A〜G）。各ケースは [docs/ui-states.md](docs/ui-states.md) の状態 ID に対応する。

テストの CI は [ci.yml](.github/workflows/ci.yml) に配置済みです。ローカルでも以下を確認します:

```bash
npm run lint && npm run lint:css && npm run typecheck && npm test && npm run test:e2e
```

### 拡張の読み込み方法（開発時）

以下は自前ビルドを Chrome に読み込んで動作確認するための手順です。ストアからインストールする一般利用者には不要です（OAuth クライアント ID の発行も開発用）。

1. Google Cloud Console で OAuth クライアント（アプリケーションタイプ: Chrome 拡張）を作成
2. クライアント ID を `.env` の `LOCAL_OAUTH_CLIENT_ID` に設定
3. `npm run dev` で `dist/` を生成
4. Chrome の `chrome://extensions` で「デベロッパーモード」を ON にし、「パッケージ化されていない拡張機能を読み込む」で `dist/` を選択

### Google Picker（共有スプレッドシートを開く導線）の設定

OAuth スコープは `drive.file` の 1 本のみで、Drive 全体は読みません。その代わり、**他人が作って共有したスプレッドシートは、利用者が Google ピッカーでそのファイルを選択するまで開けません**（403/404 になる）。この選択画面は Manifest V3 の CSP により拡張内に置けないため、GitHub Pages 側の [hosted/picker.html](hosted/picker.html) でホストし、拡張は `chrome.identity.launchWebAuthFlow` でそれを開いて選択結果を受け取ります（実装は [src/picker/picker.ts](src/picker/picker.ts) と [src/lib/google/pickerUrl.ts](src/lib/google/pickerUrl.ts)）。

この導線を動かすには、**拡張用 OAuth クライアントと同一の GCP プロジェクト**で以下を用意します（`drive.file` の付与はプロジェクト単位のため、別プロジェクトのクライアントで選択させても拡張側からは読めません）。

1. Google Picker API（`picker.googleapis.com`）を有効化する（`photospicker.googleapis.com` は別物）
2. API キーを発行し、**発行と同時に**「HTTP リファラー制限（`https://youkiti.github.io/*` と `http://localhost:8080/*`）」「API 制限（Picker API のみ）」を設定する
3. OAuth クライアント（アプリケーションタイプ: **ウェブアプリケーション**）を作成し、承認済み JavaScript 生成元に `https://youkiti.github.io` と `http://localhost:8080` を登録する
4. 上記 2 つと GCP プロジェクト番号を `.env`（`PICKER_API_KEY` / `PICKER_WEB_CLIENT_ID` / `GCP_PROJECT_NUMBER`）と GitHub の repository **variables** に設定する

3 値はいずれも公開配信される JS に埋め込まれるため構造上秘匿できません（secrets ではなく variables に置くのはこのため）。API キーはリファラー制限と API 制限で守ります。ローカルでの確認手順とデプロイの仕組みは [hosted/README.md](hosted/README.md) を参照。

## ライセンス

- 本拡張: [MIT](LICENSE)
- サードパーティライブラリ: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)

## 資金源・利益相反 / Funding and competing interests

本ツールの開発は JSPS 科研費（JP25K13585）と AMED（課題管理番号 26rea522132h0001「大規模言語モデルによる予防・健康づくり領域のシステマティックレビュー民主化」）の助成を受けています。開発者は AI サービスの提供元（Anthropic、Google、OpenRouter、OpenAI）から報酬を受けていません。

Development is supported by JSPS KAKENHI Grant Number JP25K13585 and AMED under Grant Number JP26rea522132. The developer receives no compensation from the AI service providers (Anthropic, Google, OpenRouter, OpenAI).

大規模言語モデルの呼び出しには電力を使います。自動調整の反復上限は必要な分だけにしてください。

Calls to large language models use electricity. Set the automatic adjustment iteration limit only as high as needed.
