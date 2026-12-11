# 運用と復旧

[한국어](../ko/operations.md) · [English](../en/operations.md) · [简体中文](../zh-CN/operations.md) · **日本語**

[README](../../../README.ja.md) · [インストール](installation.md) · [設定](configuration.md)

## unknown 復旧

`reserved` は実行中または中断済みの可能性があり、`unknown` は結果・使用量が不明な状態です。どちらも課金済みの可能性があり、自動再試行・失効・返金はしません。1 件で既定の枠を使い、新しいレビューを止める場合があります。

1. 同じバックエンド・認証主体・`REBUT_CONFIG_DIR` で `rebut status REQUEST_ID` を照会します。ID を失った場合は `rebut status --pending` で予約中または不明なリクエストを最大 100 件確認できます。対応する Worker では認証主体本人のリクエストのみが表示され、`has_more` は省略された行があることを示します。旧 Worker では ID で照会します。どちらの照会もモデルを呼び出しません。 ローカル照会にプロバイダーのキーは不要で、Worker の照会には既存の接続トークンを使います。
2. ホストを止め、閉じた SQLite と設定をバックアップします。Worker D1 は Cloudflare export/Time Travel を使います。
3. 元の ID・入力ハッシュ・プロファイルと利用可能なプロバイダー要求/使用量の証拠を照合します。`not_found` だけでは未実行と判断せず、他のバックエンドや新 ID で再実行しません。
4. 不明なら行・全額会計予約・枠を保持します。独立した証拠のある運用者だけが正確な `(principal, request_id)` を照合・精算します。強制解除・返金・削除ツールはありません。
5. **別の新しいレビュー**を意図する運用者は、ローカル `rebut set max-concurrent N` で必要分だけ容量を追加できます（最大 10）。元の予約は維持し、元リクエストの解除や再実行許可ではありません。金額上限とカスタム上限スナップショットは維持し、ホストを再起動します。

`budget_reserved_microusd`・`budget_accounted_microusd` はアプリの会計値であり確定請求額ではありません。10 枠すべて不明なら証拠による精算まで停止します。その後は一時容量を意図した値へ戻して再起動します。行削除は重複防止を失うため復旧手段にしません。

## 診断

`rebut doctor` はローカル設定・認証情報、`doctor --connect` は選択したバックエンド・ツール一覧を確認します。有料レビューやプロバイダーアカウント権限の検証はしません。SSH の Keychain 失敗と同じ端末のログインセッションでの成功を区別してください。

新規 unknown 記録には可能な場合のみ `unknown_reason`、`provider_elapsed_ms`、プロバイダー ID、`upstream_status` を含めます。本文・例外文字列は保存しません。HTTP エラー後に本文待ちで timeout になる場合があるため併せて解釈します。経過時間は実行・請求完了の証拠ではなく、過去の欠落情報も復元しません。

Gemini のレビュー結果と `review_status` には `provider_diagnostics` が含まれる場合があります。ヘッダー受信、空でない本文データの初回受信、終了までの経過時間をミリ秒で示します。各値は観測できた場合に表示します。`response` には HTTP ステータス、サーバーとメディア型の分類、Cloudflare Ray ヘッダーの有無が含まれます。分類は応答経路を調べる手がかりです。最初の本文データはエラーページの一部である場合があります。

通常の Gemini 4 Carbon レビューは Google のストリーミング API を使用します。`first_event_elapsed_ms` は、最初の Gemini イベントを受信するまでの時間です。ストリームが終了し、使用量とレビュー結果を検証できた時点で完了となります。

SIGINT/SIGTERM は unknown 記録と終了を試みます。SIGKILL・クラッシュ・切断は reserved を残す場合があります。自動再実行はありません。

### Gemini Developer API

- **プロファイル一覧に Gemini が表示されない場合** `rebut --version` と接続先のバックエンドを確認してください。Worker モードでは CLI と Worker の両方が 0.7.0 以降である必要があります。`rebut profile list` で Gemini プロファイルの登録と有効状態を確認します。[Gemini の設定](configuration.md#gemini-developer-api)
- **`400 FAILED_PRECONDITION` が発生した場合** `rebut status REQUEST_ID` で `upstream_status` と `upstream_error_code` を確認してください。Google プロジェクトの課金状況と、バックエンドが Google に接続する実行地域を確認します。Worker が地域制限を受けている場合は、対応地域に近い場所で実行するよう配置を調整できます。Rebut はエラーコードをリクエスト記録に保持します。結果が `unknown` の場合は元のリクエスト ID で状態を確認してください。[Google の請求状態](https://aistudio.google.com/docs/billing#verify-billing) · [Gemini の対応地域](https://aistudio.google.com/docs/available-regions) · [Worker の配置](https://developers.cloudflare.com/workers/configuration/placement/)

### Carbon のバックグラウンドレビュー

Worker の D1 に `0005_carbon_interactions.sql` を適用し、`REBUT_CARBON_BACKGROUND` を `true` に設定すると、新規のバックグラウンドレビューを受け付けます。新規受付を停止した後も、既存リクエストの再開と受領確認ができます。このモードは Worker 専用です。

1. `rebut collect --profile gemini-carbon --gemini-background gemini-carbon ...` でバンドルを収集します。プリセットでは `--gemini-background PROFILE_ID` で対象の Carbon プロファイルを指定します。固定済みバンドルの入力ハッシュに含まれる `gemini_background: true` は、そのレビューの入力と結果を Google が保存することへの同意を示します。グループ内では指定したメンバーにのみ適用されます。[Google のバックグラウンドデータ保持ポリシー](https://aistudio.google.com/docs/background-execution#data-retention)
2. `review` または `review_many` で一度だけ送信します。受け付けたバックグラウンドレビューは `reserved` と `background_state: submitted` で表示されます。`review_status` は D1 のメタデータを読み取ります。送信結果が不明で Google ID を失った場合は、元のリクエスト ID で `review_status` を確認し、再送信しないでください。
3. 元のリクエスト ID と入力ハッシュを含む Carbon の単件用バンドルを `review_resume` に渡します。グループで送信した場合は、対象の Carbon メンバーのプロバイダーを固定した元のバンドルを使用します。同じ ID とハッシュで個別に収集したバンドルを保存しておけます。処理中、または一時的に取得できない場合は、同じバンドルで再度 `review_resume` を呼び出します。この呼び出しは既存の Google インタラクションを照会します。再開の照会中にキャンセル信号が Worker に届くと、Worker は結果の待機を中止し、既存の Google インタラクションを保持します。従来のステートレス接続では、Worker が期限まで照会を続け、結果を精算することがあります。結果の取得には同じバンドルを使ってください。
4. 最終結果を取得して保存した後、Google に保存されたインタラクションを削除するには、`request_id` を `review_ack` に渡します。D1 にはリクエストのメタデータが残ります。Codex で `enabled_tools` を設定している場合は、`review_resume` と `review_ack` を追加してください。 検証できない `unknown` の Google 保存データを削除する場合は、`discard_unverified: true` を明示してください。

## 明示的に選ぶ追跡検証 (`review_verify`)

`review_verify` は、ローカルモードと更新済みの Worker で、選択した過去の指摘を現在の証拠と照合します。明示的に選択する新しい有料レビューです。通常の `review` は変更されません。既存の Codex MCP 登録で `enabled_tools` を制限している場合は、`review_verify` を追加してホストを再起動してください。選択したプロファイルの出力トークン上限と予算上限は引き続き適用されます。

`schema_version: 2` で、プロバイダーを `openai` または `anthropic` に固定した新しい `code` バンドルを準備します。Gemini は非対応です。必要に応じて `rebut collect --output-schema 1` を使い、`result_format` を省略してください。出力スキーマ 1 は入力スキーマ 1 を意味しません。承認済み要件を一字も変えず、その UTF-8 SHA-256 を維持します。現在の `bundle.request_id` は `prior.request_id` と異なる必要があります。過去の ID は複数の検証で再利用できる呼び出し元の参照であり、認証されたサーバー履歴ではありません。

`{bundle, prior: {request_id, result_sha256, requirements_sha256, findings: [{index, title, explanation}]}, prior_context_sha256}` を送信します。過去の指摘を 1–20 件選び、ゼロ始まりの 0–99 の範囲で重複しないインデックスを指定します。タイトルは 1–1,000 文字、説明は 1–4,000 文字です。`result_sha256` は呼び出し元が保存した過去の結果全体を固定する基準値です。出所の認証、サーバー側の結果マッピング、本文の再取得は行いません。選択した指摘から機密情報を除いてから、ハッシュを計算して送信します。過去のソースコードと結果全体はローカルに保管してください。

値の検証後、以下のフィールド順で ECMAScript `JSON.stringify` を使って過去のコンテキストを正規化します。各指摘も `index`、`title`、`explanation` の順です。送信する配列の順序を保ち、文字列外の空白を含まない JSON を使い、Unicode 正規化なしの UTF-8 でエンコードします。引用符と改行は JavaScript のエスケープ規則に従います。そのバイト列の SHA-256 が `prior_context_sha256` です。次の Node.js 例は、現在のバンドル、変更していない承認済み要件、選択した指摘の配列、ローカルに保存した過去の結果全体を読みます。呼び出し元の参照 `previous-001` は必要に応じて変更してください。出力されたオブジェクトを `review_verify` に送信します。

```js
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const bundle = JSON.parse(readFileSync("current.bundle.json", "utf8"));
const requirements = readFileSync("approved-requirements.txt", "utf8");
const selected = JSON.parse(readFileSync("selected-findings.json", "utf8"));
if (bundle.requirements !== requirements)
  throw new Error("Requirements changed");
const prior = {
  request_id: "previous-001",
  result_sha256: sha256(readFileSync("prior-result.json")),
  requirements_sha256: sha256(Buffer.from(requirements, "utf8")),
  findings: selected.map(({ index, title, explanation }) => ({
    index,
    title,
    explanation,
  })),
};
if (bundle.request_id === prior.request_id)
  throw new Error("Use a new request ID");
const input = {
  bundle,
  prior,
  prior_context_sha256: sha256(Buffer.from(JSON.stringify(prior), "utf8")),
};
process.stdout.write(JSON.stringify(input));
```

その場で返される応答の `verification` には `summary`、`assessments`、`new_findings`、`additional_evidence` が含まれます。評価状態は `not_present_in_current_evidence`、`still_present`、`insufficient_evidence` です。前の 2 状態には現在の証拠の有効な引用が必要で、引用がないか使えない場合は `insufficient_evidence` になります。Rebut が確認するのは、引用先の行が送信範囲内にあることです。証拠が評価を裏付けるかは、引用箇所と説明を照らし合わせて判断してください。この評価は過去の欠陥の修正を証明せず、自動的なマージ判定も行いません。返された結果をローカルに保存してください。タイムアウトや不確実な応答の後は、同じリクエスト ID とバックエンドで `review_status` を照会します。状態照会は本文の再取得や別の有料呼び出しの許可にはなりません。

## 更新とキー交換

0.3.0 は[インストール](installation.md#codex-登録と更新)の段階的な順序で更新します。カスタムディレクトリを維持し、登録前に `config.toml` 全体をバックアップします。[インストールコマンド](installation.md#codex-登録と更新)を参照してください。

0.2.0 専用フィールドを使う前に `config.json` もバックアップします。0.1.0 は新フィールドを拒否するため、Worker 利用者も旧設定の復元が必要な場合があります。ローカル台帳利用後に 0.1.0 へ下げても台帳復旧にはなりません。設定互換性のために台帳を削除しないでください。

Worker は同じ D1 を維持し、未適用マイグレーションだけを適用します。bearer 交換では `AUTH_TOKENS` のダイジェストとクライアントストアを更新し、principal ID は維持します。プロバイダーのキーを交換するときは、対応する Worker シークレット（`OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`GEMINI_API_KEY`）を更新します。管理者トークンを MCP 設定に入れないでください。`rebut remove` は登録だけを外します。

## 開発検証

```sh
npm ci --ignore-scripts
npm run typecheck
npm run build
npm test
npm run test:package
```

Worker テストはビルド結果を使います。自動テスト/package smoke はプロバイダーをモックし、有料 API 権限やモデル品質は証明しません。実際の API テスト既定は `luna-test`、運用既定は `astra-medium` です。Luna 成功から Astra の利用可否・品質を推定しません。過去の詳細は [0.2.0 ソース記録](https://github.com/abruption/rebut/tree/v0.2.0/docs/guide/ja)を参照してください。

ソース境界：`service.ts` はハッシュ・プロファイル・予約/会計、`review.ts` はプロバイダー/証拠検証、`local.ts` は stdio/SQLite、`worker.ts` は HTTP 認証/D1 を担当します。ローカルは 1 ディレクトリ、Worker はデプロイの共有台帳です。

## npm 公開

手動 `publish.yml` は main でタグ・ソース・版を検証し、`npm` Environment で所有者承認を受けます。ビルド/smoke に OIDC 書き込み権限はなく、検証済み tarball の公開ジョブだけが持ちます。PR マージ・GitHub Release イベントでは自動公開しません。

まず元の実行で公開ジョブの結果を確認してください。公開が失敗した場合や結果が不明な場合は、再実行する前にレジストリで公開済みかどうかを確認します。公開に成功した場合はレジストリのバージョンとハッシュを照合し、一時的なエラーで失敗した `Verify npm registry artifact` ジョブだけを再実行します。公開済みのバージョンを再公開しないでください。設定、承認、成果物の 7 日間の保存期間については[韓国語リリースチェックリスト](../../releases/release-checklist.ko.md#github-actions-trusted-publisher)を参照してください。このワークフローには Worker のデプロイや既存クライアントの更新は含まれません。

## 0.3.0 への更新

新設定や Anthropic プロファイルがあると、0.2.x は設定/一覧を拒否する場合があります。更新前に設定と閉じた台帳をバックアップし、0.3.0 で Anthropic プロファイルを無効化して互換設定を戻す手順を検討します。履歴や unknown 予約を削除しないでください。無関係な Claude 設定は再シリアライズしませんが、起動中ホストによる上書きを避けるため停止後に登録します。

通常の `rebut doctor` はプロファイルを解決せず SQLite も作らず、`profileResolution: not_checked` を表示します。明示した `--connect`・`--provider` だけがローカルストアを参照・初期化する場合があります。
