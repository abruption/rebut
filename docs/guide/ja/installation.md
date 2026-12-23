# インストールと使い方

[한국어](../ko/installation.md) · [English](../en/installation.md) · [简体中文](../zh-CN/installation.md) · **日本語**

[README](../../../README.ja.md) · [設定](configuration.md) · [運用](operations.md)

Node.js 24 以上が必要です。macOS と Linux で検証しています。Windows のローカル MCP については下の節を参照してください。

## CLI ヘルプと登録の確認

`rebut help setup` や `rebut profile list --help` で、コマンドの使い方を確認できます。

`rebut setup --check --client codex` または `rebut setup --check --client claude` を実行すると、ホストの設定ファイルから Rebut の起動設定を確認できます。Codex は `CODEX_HOME` が設定されていればその場所を使います。`--codex-home PATH` で別の場所を指定できます。Claude のユーザー設定ファイルを別の場所に置いている場合や `CLAUDE_CONFIG_DIR` を設定している場合は、`--claude-config PATH` を指定してください。

`current_launcher` は、登録された Node.js と Rebut CLI が現在のコマンドと同じファイルを指し、ホストの指定も一致していることを示します。未登録（`not_registered`）、ファイルの欠落（`missing_launcher`）、異なる起動設定（`different_launcher`）を区別します。カスタム登録（`custom_registration`）、無効な Codex 登録（`disabled`）、確認できないパス（`unverified_launcher`）も表示します。このコマンドは、選択したユーザー設定ファイルと起動先のファイルを参照します。実際の接続状況はホスト側で確認してください。

## Windows のローカル MCP

Windows のローカル MCP は、環境変数 `REBUT_OPENAI_API_KEY` から OpenAI API キーを読み取ります。Windows のユーザープロファイル内に専用のデータフォルダーを指定し、共有フォルダーは避けてください。そのフォルダーに `config.json` がなければ、Rebut は既定のローカル設定で起動します。ファイルがある場合は起動せず、`rebut.cmd set mode local` などの設定を書き込むコマンドもエラーになります。

Windows 10 x64 と Node.js 24 で `rebut-mcp@0.4.1` をインストールしました。Codex CLI の App Server と Claude Code CLI で模擬応答を使ってレビューを完了し、新しい MCP プロセスから元のリクエストの状態を照会しました。0.4.1 で OpenAI API にレビューを依頼した際は、通信エラーで状態が `unknown` になりました。デスクトップアプリからの接続と Worker モードは、Windows での追加検証が必要です。

以下は初回インストールの例です。Windows ですでに Rebut を使っている場合は、リクエストと使用量の記録を引き継げるよう、これまでと同じ `REBUT_CONFIG_DIR` を指定してください。Claude Code に登録する場合は、最後の行で `--client claude` を指定します。

```powershell
npm.cmd install -g rebut-mcp
$env:REBUT_CONFIG_DIR = Join-Path $env:LOCALAPPDATA 'Rebut\local-mvp'
$rebutKey = Read-Host 'OpenAI API key' -AsSecureString
try {
    $env:REBUT_OPENAI_API_KEY = [System.Net.NetworkCredential]::new('', $rebutKey).Password
} finally {
    $rebutKey.Dispose()
    Remove-Variable rebutKey
}
rebut.cmd doctor --connect
rebut.cmd setup --client codex
```

グローバルインストールに管理者権限が必要な場合は、`npm.cmd install -g --prefix "$env:APPDATA\npm" rebut-mcp` でユーザー用の場所にインストールしてください。`rebut.cmd` が見つからない場合は、Windows の環境変数設定でユーザーの `PATH` に `%APPDATA%\npm` を追加し、PowerShell を開き直してください。更新時も同じ `--prefix` を指定してください。

登録後は、同じ PowerShell から Codex または Claude Code を起動します。すでに登録している場合は[登録の更新手順](#codex-登録と更新)を参照してください。このシェルから起動したプログラムはキーを引き継ぐ場合があります。ホストを終了した後、`Remove-Item Env:REBUT_OPENAI_API_KEY` でシェルからキーを削除できます。

`rebut.cmd doctor --provider` に `tls_certificate_error` が表示されたら、`tls_error_code` で証明書エラーの内容を確認してください。Windows が信頼する証明書を Node.js が拒否する場合は、Node.js 24.6 以降で PowerShell で `$env:NODE_USE_SYSTEM_CA = '1'` を設定すると、Windows が信頼する証明書も使えます。所属組織が追加した証明書も対象です。そのネットワークで API キーやレビュー資料を送信する際は、組織のポリシーに従ってください。同じシェルで診断を再実行して、接続を確認してください。この診断はモデルのメタデータだけを取得します。[Node.js `NODE_USE_SYSTEM_CA`](https://nodejs.org/download/release/v24.22.2/docs/api/cli.html#node_use_system_ca1)

Claude Code CLI をこの PowerShell から起動すると、設定が引き継がれます。Codex CLI でも同じ証明書ストアを使うには、Codex の設定ファイル（既定は `%USERPROFILE%\.codex\config.toml`）の `[mcp_servers.rebut.env]` セクションに `NODE_USE_SYSTEM_CA = "1"` を追加し、Codex を再起動してください。Rebut を登録し直してこの項目が消えた場合は、再度追加してください。

次回も同じ `REBUT_CONFIG_DIR` を指定してください。リクエストと使用量は、その下の `local\ledger.sqlite` に記録されます。結果が不明なときは、同じ `REBUT_CONFIG_DIR` と元の ID で `rebut.cmd status REQUEST_ID` を実行してください。[復旧手順](operations.md#unknown-復旧)を参照してください。

## ローカル MCP

macOS Keychain を使う新規インストール例：

```sh
npm install -g rebut-mcp
rebut set api-key
rebut setup --client codex
rebut doctor --connect
```

ホストを再起動するとローカル stdio サーバーが動きます。Cloudflare や HTTP サーバーは不要です。レビュー資料は自分のキーで OpenAI に送信します。`doctor --connect` は認証情報の利用可否と MCP ツールを確認し、有料レビューや API アカウント権限の検証は行いません。

既存の endpoint 設定は Worker モードを維持します。ローカルへの切り替えは `rebut set mode local`、キー設定、登録更新の順です。台帳は移行されません。

ほかの認証方式：

| 方式                   | 選択                                 | ローカル OpenAI キー                                         |
| ---------------------- | ------------------------------------ | ------------------------------------------------------------ |
| Keychain（macOS 既定） | `rebut set secret-store keychain`    | `rebut set api-key` の非表示入力                             |
| 環境変数（Linux 既定） | `rebut set secret-store env`         | 実際の MCP ホスト環境の `REBUT_OPENAI_API_KEY`               |
| Vaultwarden            | `rebut set secret-store vaultwarden` | `bw-get` を準備し、`rebut set vaultwarden-api-key-item NAME` |

Vaultwarden には、項目名を引数として受け取り秘密値を stdout に返す認証済み `bw-get` 実行ファイルが必要です。パスは MCP ホスト環境の `REBUT_BW_GET` で指定できます。

認証情報を CLI 引数や追跡ファイルに入れないでください。env 登録は変数名だけを保存します。`OPENAI_API_KEY` の共有は `rebut set api-key-env OPENAI_API_KEY` で明示し、自動フォールバックはしません。役割別項目は[設定](configuration.md)を参照してください。

## Rebut の更新

Rebut MCP を実行しているホストを終了し、`rebut update` を実行してください。現在使っている npm のグローバルインストールを確認し、`latest` タグが付いたバージョンを同じ場所にインストールします。インストール時だけ `--prefix` を指定した場合も、その場所が使われます。

`latest` がプレリリースを指している場合、コマンドはそこで停止します。インストールを確認できない場合や更新途中で npm が失敗した場合は、最初のインストールと同じ方法で、同じ場所にインストールし直してください。

そのインストール先の `rebut --version` でバージョンを確認し、ホストを再起動してください。再登録が必要なリリースの場合は、ホストに合わせて `rebut setup --client codex --replace` または `rebut setup --client claude --replace` を実行してください。

## Codex 登録と更新

```sh
npm install -g rebut-mcp
rebut setup --client codex --replace
rebut doctor --connect
```

登録先は `CODEX_HOME` または `~/.codex`、別の場所は `--codex-home PATH` で指定します。`setup --replace` 前に `config.toml` 全体をバックアップし、カスタム `REBUT_CONFIG_DIR` は setup を実行するシェルにも同じ値を渡してください。登録後はホストを再起動します。起動中プロセスは設定を再読み込みしません。

Codex の登録・削除・移行では編集対象以外のテキストを保持します。対象を安全に切り分けられない場合は保存前に停止します。`config.toml` をバックアップしてください。`mcp_servers` がインラインテーブルの場合は、Rebut の設定を 1 つの `rebut = { ... }` にまとめるか、マップ全体をサーバー別のテーブルに変換してから再試行してください。

0.2.x → 0.3.0 は **OpenAI 設定を維持して Worker コード → CLI/登録/ホスト再起動 → Claude キーとプロファイル有効化** の順です。0.1.x は先に CLI を 0.2.x に更新して長い期限に対応してください。プロバイダー/HTTP クライアント/Codex ツールの期限は 1,800/1,830/1,860 秒で、接続の維持を保証しません。他のホストも長いレビューに対応する期限が必要です。

`rebut remove --client codex` は登録だけを外し、設定・キー・台帳は削除しません。バックアップとダウングレードは[運用](operations.md)を参照してください。

## MCP 登録を npx に切り替える

`rebut update` が成功すると、Codex と Claude Code の対応する既存の npm 登録を npx に切り替えます。グローバルの CLI がすでに最新の場合も登録を確認します。Rebut 0.5.0 など移行機能がない版から更新する場合は、先に `rebut update` で新しい CLI を入れ、同じコマンドをもう一度実行してください。

別のプロファイルを使う場合は、ホストの設定ファイルがあるフォルダの絶対パスを `CODEX_HOME` または `CLAUDE_CONFIG_DIR` に指定してから更新します。

既存の設定とツールの承認設定は引き継がれます。どちらのホストもインストールスクリプトを無効にし、npx で `rebut-mcp@latest` を起動します。Codex は設定フォルダ内の `rebut-npx` から起動します。Claude Code は npx の `--prefix` で `.claude.json` の隣にある `.rebut-claude-npx` を指定します。この npm フォルダには自動生成された `package.json` だけを置いてください。ユーザーの npm レジストリとキャッシュの設定は引き続き使われます。

ホストを再起動し、Rebut のツールが表示されることを確認してください。Windows の Claude Code は、更新に使った Node インストール先の絶対パスから `npx` CLI を起動します。インストール先を変更した場合や、`rebut setup --check --client claude` に `legacy_npx_launcher` と表示された場合は、`rebut update` をもう一度実行してください。その他の登録では、ホストの `PATH` から Node.js 24 以降と `npx` が見つかる必要があります。デスクトップアプリの `PATH` は更新に使ったターミナルと異なることがあります。ホストの `PATH` が参照するものと同じ Node を使って更新してください。バージョン管理ツールの shim で実際の Node を確認できない場合は、直接起動の登録を維持します。移行するには、ホストの `PATH` で実際の Node の `bin` を shim より前に置いてください。対応する登録で移行に失敗した場合、元の登録を残し、両方のホストを確認してからエラーを返します。

キャッシュが空の場合はレジストリへの接続が必要です。キャッシュがあっても npm がレジストリを参照することがあり、再起動時に Rebut のバージョンが変わることがあります。起動タイムアウトを変更する場合はダウンロード時間も考慮してください。`rebut setup --check --client codex` または `rebut setup --check --client claude` で登録と npm フォルダを確認できます。`CLAUDE_CONFIG_DIR` を使う場合、確認コマンドの `--claude-config PATH` に `.claude.json` のフルパスを指定してください。

元の起動方法に戻すにはホストの設定ファイルをバックアップし、グローバルにインストールした Rebut から `rebut setup --client codex --replace` または `rebut setup --client claude --replace` を実行してください。環境変数、ツールの承認、タイムアウトの個別設定はバックアップを参照して設定し直してください。次回の `rebut update` が成功すると、直接起動の登録が再び切り替わることがあります。

## レビュー実行

```sh
umask 077
rebut collect --root /path/to/project --request-id review-001 --requirements 'AC-1: ソート順を維持する。AC-2: 空の結果を保持する。' --profile astra-medium -- src/example.ts > /protected/path/review-001.bundle.json
```

`--root` にはプロジェクトのディレクトリを指定してください。`/`、Windows のドライブルート、UNC 共有のルートなど、ファイルシステムのルートに解決されるパスは指定できません。そのファイルシステム内のプロジェクト用サブディレクトリを選んでください。

元のパスと行番号で引用するには、ソースファイルを元の相対パスで送信してください。MCP バンドルを直接作る場合は、`files[].path` に元の相対パス、`start_line` に抜粋の先頭行番号を入れ、行番号を追加していないテキストを使います。Markdown 文書を送った場合、指摘はその文書のパスと実際の行番号を引用します。本文にソースのパスを書いても、そのソースはバンドルに追加されません。

Issue や仕様にある、人が承認した受け入れ基準を使用します。可能であれば実装前に、その版をパッチとは別に固定してください。パッチの評価に必要なファイルを選び、作成者の要約は原則として `requirements` に入れません。

送信前に、固定した版が今回のレビューに引き続き適用されることを確認し、マスキング後のバンドルに含まれる実際の `requirements` を承認済みの基準と照合します。Rebut は送信された内容と一緒に渡されたハッシュが一致するかを確認します。誰が基準を承認したか、項目が欠けていないかは判定できません。修正で対象範囲が変わる場合や、マスキングで基準の意味が変わる場合は、送信前に基準の承認者に確認してください。

この例では AC-1 と AC-2 の両方を評価する根拠が必要です。AC-2 自体や評価に必要なコード・テストが欠けている場合、指摘がなくても AC-2 は未評価です。承認済みの基準がない場合や複数の基準が矛盾する場合は、先に基準を確定するか、一般的な不具合のレビューに範囲を絞ります。指摘がないことだけで受け入れ基準の充足やマージの承認は判断できません。

```sh
rebut review < /protected/path/review-001.bundle.json
rebut status review-001
```

バンドルに識別できる基準がある場合、指摘がなくても、評価した基準と根拠をレビュー担当モデルに要約させます。たとえば `summary` に「AC-1: src/example.ts:12–16 のソート処理を確認し、根拠のある指摘なし。AC-2: 未評価。」と記し、`additional_evidence` で空の結果を処理するコードパスや関連テストを求めます。

報告を承認済みの基準と送信した根拠に照らして確認してください。バンドルや報告に含まれない基準、根拠が足りない基準は未評価のままにします。モデルの要約は、人が根拠を照合する際の参考にしてください。受け入れやマージには通常の承認手順を使ってください。

レビューしてほしいファイルを指定してください。収集時には危険なファイル、シンボリックリンク、FIFO、バイナリを拒否し、一般的な秘密情報のパターンをマスクします。送信する前にバンドルを確認してください。`review` は有料で、`status` はメタデータを照会します。本文は再取得できないため、初回の応答を保存してください。

解決後のルートや選択したファイルのパスに `.npmrc`、`.yarnrc.yml`、`.pypirc`、`.netrc`、`.gitconfig`、`.docker`、`.kube` やクラウド認証情報ディレクトリなどの保護対象名があると、選択全体の収集を拒否します。大文字小文字は区別せず、すべての秘密情報を検出できるわけではありません。設定例をレビューするには、プレースホルダーだけの別ファイル `npm-registry-example.txt` を手作業で作成し、内容を確認して明示的に選択してください。実際の認証情報を名前変更やコピーで入れないでください。収集だけではレビューは送信されず、手作成のバンドルにはこの収集ポリシーは適用されません。

有料レビューはユーザーが明示的に選んだ場合にのみ実行してください。応答が `completed` なら、モデルと入力ハッシュを固定したバンドルおよびプロファイルと照合し、指摘の内容を原文で確認します。独立レビューには同じ資料を渡し、結果を共有しないでください。タイムアウトや `unknown` の場合は、新しい ID でやり直さず、同じバックエンドで元の ID を照会してください。[復旧手順](operations.md#unknown-復旧)を参照してください。

### Gemini で最初のレビューを実行する

Rebut 0.7.0 以降を使い、[Gemini のキーとプロファイルの設定](configuration.md#gemini-developer-api)を済ませてください。ローカルで環境変数を使う場合は、CLI を実行するシェルと MCP ホストプロセスにそれぞれ `REBUT_GEMINI_API_KEY` を設定します。Worker モードではクライアントと Worker を更新し、Worker にシークレット `GEMINI_API_KEY` を追加して、管理者トークンで Gemini プロファイルを作成します。

`src/example.ts` はレビュー対象のファイルに、`/protected/path` はアクセスを制限したディレクトリに置き換えてください。最後のコマンドでプロバイダーにレビューを送信すると、料金が発生する場合があります。

```sh
rebut profile list
rebut collect --root . --request-id gemini-001 \
  --requirements 'Preserve the current ordering' --profile gemini-neon \
  -- src/example.ts > /protected/path/gemini-001.bundle.json
```

送信前に、収集したバンドルの内容を確認してください。

```sh
rebut review --strict-exit < /protected/path/gemini-001.bundle.json
```

### 2 つのプロファイルで独立レビューする

ユーザーが 2 件の有料レビューを明示的に選んだ場合は、Codex または Claude Code で `review_pair` を使います。`first` には収集したスキーマ 2 のバンドル全体を、`second` には別の `request_id` と 2 つ目の `profile`、その `provider` を渡します。たとえば `first` を `astra-medium` / `openai` で収集し、`second` に `{"request_id":"review-002","profile":"claude-medium","provider":"anthropic"}` を渡せます。プロファイルは `rebut profile list` で確認してください。

2 件は同じ資料を使い、入力ハッシュはそれぞれのプロバイダーに固定されます。予算と同時実行上限はリクエストごとに適用され、片方だけ受け付けられる場合があります。ローカルの既定の同時実行上限は 1 です。ローカルで並列レビューを使うには `rebut set max-concurrent 2` を実行して MCP ホストを再起動します。ローカルの上限が 2 未満なら送信前に拒否されます。各結果にリクエスト ID と `has_review` が含まれ、本文が 1 件なら `partial`、0 件なら `incomplete` です。両方がすでに完了し、本文を再取得できない場合は `completed_without_review` です。応答が失われたら、同じバックエンドで元の 2 つの ID を使って `review_status` を呼び出してから、追加の有料呼び出しを検討します。状態照会で本文は再取得できません。

このツールは Rebut クライアントのローカルモードと Worker モードで使えます。既存の Codex 登録は `rebut setup --client codex --replace` で更新してホストを再起動してください。Claude Code は再起動してツール一覧を更新します。

ローカルで異なるプロバイダーを使う場合、Rebut プロセスには両方のキーが必要です。環境変数を使ったホスト登録は、既定では優先プロバイダーの変数だけを渡します。

### レビューの組み合わせを保存して並列実行する

3 つのプロバイダーを組み合わせる場合は、先に [Gemini のキーとプロファイルの設定](configuration.md#gemini-developer-api)を済ませ、選んだプロファイルのキーをすべて設定してください。

同じ資料を 2〜3 個のプロファイルに送るときは `review_many` を使います。`rebut preset set` で端末に組み合わせを保存し、`collect --preset` で使う組み合わせを指定します。例の `gemini-neon` は有効な Gemini プロファイル ID に置き換えてください。`rebut preset list` で一覧を表示し、`rebut preset remove NAME` で削除できます。

```sh
rebut profile list
rebut preset set cross-check astra-medium claude-medium gemini-neon
rebut collect --preset cross-check --root . --request-id review-003 \
  --requirements 'Preserve the current ordering' -- src/example.ts
```

収集した JSON をそのまま `review_many` に渡してください。この例のリクエスト ID は `review-003`、`review-003.2`、`review-003.3` です。API 呼び出しごとに料金が発生する場合があるため、ユーザーがプロファイルを承認してから実行します。バックエンドは全件分の同時実行枠と見積もり費用を確保してから開始します。接続が切れた場合や結果に `ledger_unconfirmed` がある場合は、同じバックエンドの `review_status` で該当する ID の状態を確認してください。

ローカルで 3 件を実行するときは `rebut set max-concurrent 3` を実行し、ホストを再起動します。Worker モードでは `review_many` 対応の Worker と必要な同時実行枠を用意してください。バックエンドには選んだプロバイダーすべての API キーが必要です。Codex の登録に `enabled_tools` の一覧がある場合は、そこに `review_many` を追加し、Codex を再起動してください。保存には Rebut の設定を書き込める環境が必要です。

## 任意の Worker デプロイ

複数端末で予算・リクエスト台帳を共有する場合に使います。ソース、自分の Cloudflare アカウント、D1 が必要です。

1. ソースをチェックアウトして `npm ci --ignore-scripts` を実行します。`wrangler.jsonc` を無視対象の `wrangler.private.json` にコピーし、アカウント・Worker 名・ホストを設定します。
2. `npx wrangler d1 create rebut-ledger --config wrangler.private.json` で D1 を作り、ID を非公開の `DB` バインディングに設定します。
3. Worker のデプロイ前に `npx wrangler d1 migrations apply rebut-ledger --remote --config wrangler.private.json` で未適用のマイグレーションをすべて適用します。プロファイル一覧のページ取得には `0004` が必要です。更新でも同じ D1 とリクエスト行を保持します。
4. `npx wrangler deploy --config wrangler.private.json` でデプロイします。設定前は 503 を返します。
5. `npx wrangler secret put NAME --config wrangler.private.json` の対話入力で以下を保存します。値を引数に入れないでください。

既存のカスタム Wrangler 設定で Worker を更新する際は、クライアントの切断を検知できるように `compatibility_flags` に `enable_request_signal` を追加してください。stdio ブリッジは MCP `2026-07-28` 接続でキャンセルを受けると、該当するレビューの POST を閉じます。2025 年版の MCP 接続は別のキャンセル通知を送信します。ステートレスな Worker はその通知を別リクエストとして処理し、元の POST は続行されます。キャンセル後は元の ID で `review_status` を照会してください。プロバイダーへの接続が閉じても、実行や請求の有無は確認できません。

| Worker シークレット  | 内容                                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------ |
| `OPENAI_API_KEY`     | OpenAI プロファイルを使うレビュー用                                                      |
| `ANTHROPIC_API_KEY`  | Anthropic プロファイルを使うレビュー用                                                   |
| `GEMINI_API_KEY`     | Gemini プロファイルを使うレビュー用                                                      |
| `REBUT_CONFIG`       | [設定例](../../../config.example.json)に合わせた JSON。`hostname` は実際の endpoint ホスト |
| `AUTH_TOKENS`        | 安定した principal ID → 独立したランダムな 256-bit bearer の SHA-256 ダイジェスト          |
| `ADMIN_TOKEN_SHA256` | プロファイル管理が必要な場合、別の管理者 bearer の SHA-256 ダイジェスト                    |

元の bearer は認証ストアに保存します。レビューと管理者のトークンを分け、交換時も principal ID は保持します。Bearer 認証であり OAuth は実装していません。

macOS クライアント設定：

```sh
rebut set endpoint https://YOUR_HOST/mcp
rebut set token
rebut setup --client codex --replace
rebut doctor --connect
```

エンドポイントを設定すると Worker モードになります。クライアントは Worker アクセストークンで接続し、プロバイダーの API キーは Worker に設定します。env/Vaultwarden 項目と管理者認証は[設定](configuration.md)を参照してください。Worker デプロイと npm 更新は別の操作です。

## Claude API と Claude Code — 0.3.0

0.3.0 以降はレビューのプロバイダーと MCP ホストを別々に選択します。ローカル macOS Keychain の例：

```sh
rebut set mode local
rebut set provider anthropic
rebut set api-key
rebut setup --client claude
rebut doctor --connect
```

プロバイダーを切り替えると既定プロファイルを選び、モデル/推論オーバーライドを解除します。同じ選択の繰り返しでは維持します。既存の OpenAI キー・プロファイル・台帳は削除しません。

登録前に Claude Code を止め、設定をバックアップします。`~/.claude.json` の Rebut ユーザー項目だけを更新します。別ファイルは `--claude-config PATH`、`CLAUDE_CONFIG_DIR` 使用時は必須です。異なる Rebut 登録は `--replace` が必要です。プロジェクト/管理設定の同名上書きは別途確認し、登録ファイルは 0600 で原子的に置換し、ACL/xattr は維持しません。再起動後 `/mcp` を確認してください。

env は `rebut set secret-store env` と実際のホスト環境の `REBUT_ANTHROPIC_API_KEY` を使います。Claude Code 認証を変えないため共有 `ANTHROPIC_API_KEY` の選択は非対応です。Keychain/Vaultwarden 登録はキー用 env プレースホルダーを追加しません。env setup もプロファイル取得時にローカル SQLite を初期化する場合があります。 env 登録は現在の既定プロファイルの変数を渡します。他プロバイダーの固定バンドルでキーがなければ予約前に失敗します。`doctor` がプロファイルを解決できた場合、`provider` にはそのプロバイダーが表示されます。照会しない場合や解決できない場合は、共有設定のプロバイダーが表示されます。`--client` で指定したクライアントに既定プロファイルがある場合、未照会や解決失敗のときは `provider` が省略されます。`keyConfigurationProvider` は `set api-key` の対象プロバイダーです。変更後は各ホストで `setup --replace` と再起動を行います。

任意のローカル専用 `rebut doctor --provider` はモデルメタデータだけを取得し、生成・レビュー予約・使用量記録は追加しません。プロファイル取得時にローカル SQLite を初期化する場合があります。`doctor --connect` は引き続き MCP 確認です。メタデータ到達は生成権限・残高・geo・構造化出力・品質の証明ではありません。
