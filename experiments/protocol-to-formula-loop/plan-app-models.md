# 他社モデルの比較（アプリの生成経路、2026-12-13）

Claude Opus 5.5 と同じ作り方（件数と MeSH を調べながら式を作る、アプリの Anthropic 用の経路）を、ほかの 5 モデルに使わせて、成績を Opus の基準（`v1app`）と比べる。条件と読み方は、最初の生成を流す前にここで固定し、結果を見て変えない。

## 決まったこと（2026-12-13、依頼者の決定）

- 測るモデルは GPT-6.3 Astra、GPT-6.2 Sol、Gemini 4 Neon、Gemini 4 Carbon、Qwen4。Qwen4 はオープンウェイトの版だけを測り、重みが公開されていない Max は測らない。OpenRouter にある Qwen4 のオープンウェイトは 35B-A3B の 1 種類だった（2026-12-13 に確認）。
- 作り方は Opus と同じ。従量課金の OpenRouter を使い、費用の合計が 50 ドルに達したら止める。
- 本数は、固定小集合 20 レビューを各モデル 1 本ずつ。

## 条件

| 版 | モデル | 提供元（固定） |
|---|---|---|
| `v1appast` | `openai/gpt-6.3-astra` | `openai` |
| `v1appsol` | `openai/gpt-6.2-sol` | `openai` |
| `v1appneo` | `google/gemini-4-neon` | `google-ai-studio` |
| `v1appcar` | `google/gemini-4-carbon` | `google-ai-studio` |
| `v1appq35` | `qwen/qwen4-35b-a3b` | `featherless/bf16` |

提供元は Claude が選んだ。OpenAI と Google は開発元の直接の窓口、Qwen4 は重みを圧縮せずに（bf16）動かしていると表示している提供元である。

**`v1app` とそろえるもの**: 対象のレビューと正解集合、ブロック抽出の指示、手順書、道具、上限（測定 20 回、提出 4 回、モデルの呼び出し 60 回、1 回の出力 16,000 トークン）、推論の強さの指定（medium）、温度を指定しないこと、最後に受け付けた提出 1 本だけを採点すること。

**そろえられないもの**:

- medium が指す推論の量は、モデルごとに違う。
- `v1app` は Anthropic の API に直接つなぎ、ほかは OpenRouter を通る。
- 手順書は Claude で作り込んだもので、ほかのモデルには合わせていない。差には、手順書との相性も混ざる。
- 基準は各レビュー 3 本（2026-10-08 に測定）、今回は 1 本。今回の値のほうが揺れやすい。

アプリは、Anthropic のモデルにだけこの作り方を使う。ほかのモデルは測定用の `src/openrouterAppProvider.ts` を通して同じ経路に載せた。したがってこの成績は、利用者がいまのアプリでこれらのモデルを選んだときの成績ではない。

## 結果の読み方

主な指標は平均再現率（研究単位）。`v1app` との差を同じレビューどうしで組にし、95% 信頼区間（レビュー単位のブートストラップ、10,000 回、種 20261005）と一緒に出す。計算は `p2f:compare` を使う。区分は第 6 ラウンド（[plan-round6.md](plan-round6.md) §5）と同じ線で、モデルごとに読む。

| 区分 | 条件 |
|---|---|
| Opus と並ぶ | 差が −0.03 より大きく、信頼区間が 0 をまたぐ |
| Opus を下回る | 差が −0.03 以下で、信頼区間の上限が 0 を下回る |
| Opus を上回る | 差が +0.03 以上で、信頼区間の下限が 0 を上回る |
| どちらとも言えない | 上のどれでもない |

- 「並ぶ」は、差があると言えなかったという意味で、同じ成績だと示したわけではない。
- 式を提出できなかった実行（提出なし、抽出の失敗）は、再現率 0 として分母に残す。20 本中 2 本を超えたモデルには「失敗による低下を含む」と添え、提出できた実行だけの値を参考に並べる。
- 通信などの失敗（`error`）は作り直す。モデルごとに 5 本まで。超えたらそのモデルを止めて報告する。
- 件数は区分に使わないが、`v1app` に対する件数の比の中央値を必ず書き、2 倍を超えたら区分の横に添える。
- 今日（2026-12-13）の再測定の Opus 0.926 と Gemini 3.5 Flash Lite 0.877 は参考として並べる。Flash Lite は調べずに 1 回で書かせる経路で、作り方が違う。

## この結果で決めないこと

- アプリの既定モデルや、勧めるモデル。固定小集合は、手順書を選ぶ過程で繰り返し使ったレビューである。
- モデルどうしの細かい順位。各レビュー 1 本では決められない。

## 流し方

実行フォルダの根に、基準の `v1app`（各 3 本）を置く。生成は、コミット済みで変更の無い作業ツリーから行う。まず `--subset smoke`（固定小集合に含まれる 5 レビュー）で、応答したモデルと提供元、道具の呼び出し、費用を確かめる。条件を変えずに済めば、その 5 本も本番の 20 本に数える。小集合から見積もった合計が 50 ドルを超えるときは、残りを流す前に依頼者に聞く。

```bash
P2F_COST_LIMIT_USD=50 npm run p2f:app -- --runs <根> --version v1appast --subset smoke --runs-per-review 1
P2F_COST_LIMIT_USD=50 npm run p2f:app -- --runs <根> --version v1appast --subset fixed --runs-per-review 1
npm run p2f:score -- --runs <根> --version v1appast --subset fixed --runs-per-review 1
npm run p2f:compare -- --runs <根> --base v1app --candidate v1appast --subset fixed --runs-per-review 3 --candidate-runs-per-review 1
npm run p2f:app-report -- --root <根> --base v1app --versions v1appast,v1appsol,v1appneo,v1appcar,v1appq35 --subset fixed
```

費用は送信ごとに `<根>/cost-ledger.jsonl` へ記録する。費用が分からない送信は 1 回 0.75 ドルとして合計に入れ、次の送信で上限を超えうるときは送らずに止まる。同じ根で複数のモデルを同時に流さない（上限の計算が別々になるため）。

### 疎通のあとで直したこと（2026-12-13、採点の前）

疎通の 25 本（5 モデル × 5 レビュー）はすべて提出まで進み、応答したモデルと提供元は指定どおりだった。生成の条件は変えず、この 25 本を本番の 20 本に数える。

OpenAI の 2 モデルは、OpenRouter に登録された依頼者自身の OpenAI のキーで動いていた。この場合 OpenRouter の `cost` は 0 で、OpenAI から請求される額は別の欄（`upstream_inference_cost`）に入る。費用の上限が効くように、この額も足して数えるよう `src/openrouterAppProvider.ts` を直した。直す前に流した 10 本は、トークン数と単価から台帳に補った。
