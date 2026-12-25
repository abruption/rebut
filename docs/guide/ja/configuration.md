# 設定

[한국어](../ko/configuration.md) · [English](../en/configuration.md) · [简体中文](../zh-CN/configuration.md) · **日本語**

[README](../../../README.ja.md) · [インストール](installation.md) · [運用](operations.md)

## モードと保存先

| モード               | 選択                                                                            | 台帳の範囲                                  |
| -------------------- | ------------------------------------------------------------------------------- | ------------------------------------------- |
| ローカル（新規既定） | `rebut set mode local`                                                          | 1 つのデータディレクトリ内の private SQLite |
| Worker               | `rebut set endpoint URL` または `rebut set mode worker`（既存 endpoint が必要） | デプロイの D1 を複数クライアントで共有      |

既存 endpoint は Worker のままです。障害時に自動で切り替えず、切り替えても記録・予約を移行または解除しません。

macOS/Linux の設定は `~/.config/rebut/config.json`、ローカル台帳は `~/.local/share/rebut/local/ledger.sqlite` です。`REBUT_CONFIG_DIR` 指定時はその中の `config.json` と `local/` を使います。登録と状態照会も同じディレクトリを使ってください。

設定ファイルは現在のアカウントの所有とし、パーミッションを `0600` にします。設定ディレクトリも同じアカウントが所有し、上位のパスも含めて他のユーザーが書き込めない場所に置きます。設定パスが安全でないと表示された場合は、所有者と権限を確認してください。

## 認証情報

`rebut set secret-store keychain|vaultwarden|env` は全役割のバックエンドを選び、自動フォールバックはありません。Keychain サービスは `com.abruption.rebut` です。

| 役割                 | Keychain アカウント / 非表示入力コマンド | env                    | Vaultwarden 既定項目 / 設定キー                       |
| -------------------- | ---------------------------------------- | ---------------------- | ----------------------------------------------------- |
| ローカル OpenAI        | `openai-api-key` / `set api-key`         | `REBUT_OPENAI_API_KEY` | `Rebut — OpenAI API Key` / `vaultwarden-api-key-item` |
| ローカル Anthropic     | `anthropic-api-key` / `set api-key`      | `REBUT_ANTHROPIC_API_KEY` | `Rebut — Anthropic API Key` / `vaultwarden-api-key-item` |
| ローカル Gemini        | `gemini-api-key` / `set api-key`         | `REBUT_GEMINI_API_KEY` | `Rebut — Gemini API Key` / `vaultwarden-api-key-item` |
| Worker 接続          | `codex-mcp-bearer` / `set token`         | `REBUT_TOKEN`          | `Rebut — MCP Access Token` / `vaultwarden-item`       |
| Worker 管理者        | `codex-mcp-admin` / `set admin-token`    | `REBUT_ADMIN_TOKEN`    | `Rebut — MCP Admin Token` / `vaultwarden-admin-item`  |

コマンドの先頭は `rebut` です。Vaultwarden 項目変更は `rebut set SETTING_KEY NAME`。明示した保護されたパイプ入力に限り `--stdin` を使います。`rebut set api-key-env OPENAI_API_KEY` はローカル変数名の明示変更で、変数間のフォールバックはありません。管理者トークンは MCP ホストに渡しません。

## モデルプロファイル

```sh
rebut profile list
rebut set model MODEL_ID
rebut set reasoning EFFORT
rebut set profile PROFILE_ID
```

設定は新規収集に適用します。明示した `collect --profile` が優先され、`review` は固定バンドルのプロファイルを維持します。既定は `astra-medium` です。許可リストはプロバイダーのモデル権限を与えません。

1 つの設定と台帳を共有しながら、Codex と Claude Code に別々の既定レビュープロファイルを設定できます。

```sh
rebut set profile claude-medium --client codex
rebut set profile astra-medium --client claude
rebut set profile --client codex --clear
```

`--clear` はそのクライアントを共有の既定値に戻します。シェルやエージェントから `collect --client codex` または `collect --client claude` を指定するとクライアント別の既定値が適用されます。明示した `collect --profile` が優先されます。既定のプロファイルが使用できない場合は既定値での収集が失敗し、既存のバンドルのプロファイルとプロバイダーは保持されます。`rebut doctor --client codex` または `--client claude` で設定を確認できます。

既存の登録を `rebut setup --client codex --replace` または `rebut setup --client claude --replace` で更新し、ホストを再起動してください。ローカルの環境変数方式で必要なキー変数が変わった場合は再登録します。モデルは `rebut profile set --model` でプロファイルに定義します。既定値に選んだプロファイルのモデル・推論・料金が適用されます。 クライアント別の既定値をサポートしない版へ戻す場合は、両方の設定を先に解除し、旧版の CLI で両方の MCP ホストを再登録してください。

同梱の `astra-medium` プロファイルは GPT-6.3 Astra（`gpt-6.3-astra`）と medium の推論を使用します。例の[短いコンテキストの Standard 料金](https://developers.openai.com/api/docs/models/gpt-6.3-astra)は100万トークン当たり入力 $8、出力 $40 です。保存済みの上書きがないローカル環境には同梱の既定値が適用されます。デプロイ済みの Worker は自身の `REBUT_CONFIG` を初期値として使い、D1 とローカルでは保存済みの上書きが優先されます。移行するには `rebut profile list` を確認し、モデル `gpt-6.3-astra`、推論 `medium`、両方の料金と料金バージョン `openai-standard-2026-12-11` を、現在の `--if-revision` で一度に更新してください。旧モデル ID を明示しているクライアントでは、その設定を更新するか、プロファイル ID で `astra-medium` を選択してください。

ローカルは OS 所有者が管理します。Worker の変更には `0002`、`ADMIN_TOKEN_SHA256`、別の管理者トークンが必要です。一覧取得は有料モデルを呼びません。

```sh
rebut profile set PROFILE_ID --model MODEL_ID --reasoning medium --max-output-tokens 8192 --input-usd-per-million INPUT_USD --output-usd-per-million OUTPUT_USD --price-version PRICE_VERSION
rebut profile remove PROFILE_ID --if-revision N
```

`PROFILE_ID` や `MODEL_ID` などのプレースホルダーは実際の値に置き換えてください。モデルが対応する推論レベルと料金を確認し、入力料金・出力料金・料金バージョンを指定します。`set` でも `--if-revision N` を使えます。リビジョンが競合した場合は一覧を確認し直してください。自動で上書きしないでください。

変更は後続リクエストに適用します。削除は無効化 tombstone を残し、履歴を消したり初期プロファイルを復活させたりしません。既存 ID のモデル・リビジョン・予約は維持します。動的変更に Worker 再デプロイは不要です。

ローカルと Worker のどちらでも、GPT-6.2 Astra、GPT-6.3 Astra、Claude Fable 5.2 のプロファイルで出力上限を最大 50,000 トークンに設定できます。CLI では `--max-output-tokens 50000` を使用し、Fable では `--provider anthropic` も指定します。Worker のプロファイルで出力上限を 16,384 トークンを超える値に引き上げる前に、その Worker を使う CLI を更新してください。

## Gemini Developer API

Gemini Developer API を使うには Rebut 0.7.0 以降が必要です。Worker モードではクライアントと Worker の両方を更新してください。[Gemini 4 Neon](https://aistudio.google.com/docs/models/gemini-4-neon#pricing) には、有料プランを利用できる Google プロジェクトの API キーが必要です。

Gemini のプロファイルを作り、`rebut set profile gemini-neon` または `rebut collect --profile gemini-neon …` で選択します。既定のプロファイルのプロバイダーは維持されます。開発には Gemini 4 Hydrogen（`gemini-4-hydrogen`）、実際のレビューには Gemini 4 Neon（`gemini-4-neon`）を使えます。推論レベルは `low`、`medium`、`high` です。

```sh
rebut profile set gemini-neon --provider gemini --model gemini-4-neon --reasoning low --max-output-tokens 1024 --input-usd-per-million 3 --output-usd-per-million 15 --price-version google-standard-2026-11
```

Rebut の Gemini プロファイルで設定できる最大出力は **16,384 トークン**です。

プロファイルを設定する前に最新の[標準料金](https://aistudio.google.com/docs/pricing)を確認してください。2026 年 11 月時点の 100 万トークンあたりの最低設定額は、入力・出力それぞれ Hydrogen が $1.50/$7.50、Neon が $3/$15 です。出力上限には思考トークンも含まれます。Rebut はキャッシュされた入力にも通常の入力単価を適用して計上し、従来のリクエスト数、支出、同時実行数の上限を適用します。上限は Rebut のリクエスト前の予約に適用されます。終了済みの応答で、確認済みの利用量が出力上限または予約額を超えた場合は、報告された費用を精算して `invalid_output` と `usage_over_cap` を返します。応答が不確かな場合は予約と同時実行枠を維持します。Google 側の請求と自動チャージは Google で管理します。

ローカルモードでは、`rebut set provider gemini` の後に `rebut set api-key` で Keychain に保存するか、`rebut set vaultwarden-api-key-item NAME` で Vaultwarden の項目を指定します。既定の項目名は `Rebut — Gemini API Key` です。環境変数は `REBUT_GEMINI_API_KEY` を使います。渡す変数を変更した場合はローカル MCP ホストを登録し直してください。Worker モードでは Worker のシークレット `GEMINI_API_KEY` にキーを設定し、ホストでは従来の Worker アクセストークンを使います。

0.7.0 より前のリモート CLI では、一覧に Gemini プロファイルが表示されません。[診断手順](operations.md#gemini-developer-api)を参照してください。現在のモデルや料金の条件を満たさない Gemini プロファイルは新版の一覧に無効と表示されます。現在のリビジョンを指定して更新または削除できます。Worker またはローカル CLI を旧版に戻す前に、新版の CLI で Gemini プロファイルを無効にし、保存された Gemini の選択を切り替えてください。シードやユーザー設定に残った Gemini の項目も整理してください。

### Gemini 4 Carbon

Gemini 4 Carbon に対応する CLI とバックエンドを使ってください。Worker モードでは Worker も更新してください。Carbon には有料プランを利用できる Google プロジェクトが必要です。

Rebut は、2026 年 12 月 1 日から適用される [Google の Standard 料金](https://aistudio.google.com/docs/models/gemini-4-carbon#pricing)を予約単価の下限に使います。100 万トークンあたり入力 $4、出力 $20 です。 思考トークンも出力料金と出力上限に含まれます。Rebut の Gemini プロファイルで設定できる最大出力は 16,384 トークンです。

```sh
rebut profile set gemini-carbon --provider gemini --model gemini-4-carbon --reasoning medium --max-output-tokens 1024 --input-usd-per-million 4 --output-usd-per-million 20 --price-version google-standard-2026-12-01
```

今回のレビューで Carbon を使うには `rebut collect --profile gemini-carbon`、既定のレビュープロファイルにするには `rebut set profile gemini-carbon` を使います。

## 予算

同じローカルデータディレクトリまたは Worker を使うすべてのプロバイダーが、予算と同時実行の上限を共有します。

| 項目                 | 既定  | ローカルコマンド                     |
| -------------------- | ----- | ------------------------------------ |
| UTC 日               | $6.66 | `rebut set daily-budget USD`         |
| UTC 月               | $200  | `rebut set monthly-budget USD`       |
| リクエスト単位       | $6.66 | `rebut set request-budget USD`       |
| 同時未解決リクエスト | 1     | `rebut set max-concurrent N`（1–10） |
| 1 日の新規リクエスト | 100   | デプロイ/初期設定                    |

ローカルはディレクトリ単位、Worker はデプロイ全体の制限です。他端末・Worker・API 使用や OpenAI 残高は合算しません。Worker は `REBUT_CONFIG` で管理します。日・月・単位上限は独立し、1 つの変更で他が増えることはありません。変更後はホストを再起動します。

macOS と Linux のローカルモードでは、`rebut set daily-budget 0` で日ごとの支出上限を解除し、`rebut set monthly-budget USD` で月間の支出上限を設定できます。

Windows を含むすべての環境のローカルモードでは、環境変数 `REBUT_LOCAL_BUDGET_LIMITS` で日ごと・月ごとの支出上限を変更できます。以下の JSON を設定すると、日ごとの支出上限を解除し、月間の上限を 150 ドルに設定します。指定した項目は保存済みの設定や既定値より優先されます。既存の起動コマンドを使い続けるには、Codex の登録にある `env_vars` に変数名を追加するか、Claude Code の `env` で同じ名前の値を `${REBUT_LOCAL_BUDGET_LIMITS:-}` に設定してください。新規登録では変数が自動で渡されます。CLI と MCP ホストの両方に環境変数を渡し、ホストを再起動してください。

```json
{"dailyMicrousd":0,"monthlyMicrousd":150000000}
```

Worker の任意バインディング `REBUT_BUDGET_LIMITS` は `dailyMicrousd`、`monthlyMicrousd`、`requestMicrousd`、`dailyRequests` を JSON オブジェクトとして受け付けます。省略した項目には `REBUT_CONFIG` の値が使われます。`requestMicrousd` または `dailyRequests` を `0` にすると、対応する受け付け上限を無効にできます。`dailyMicrousd` の `0` は日次支出上限を無効にします。月次予算と同時実行数の上限は引き続き適用されます。金額の単位は 100 万分の 1 ドルです。管理者認証付きの `GET /admin/budget` で `request_limit_microusd` と `daily_request_limit` を確認できます。バインディングが無効な場合、Worker は HTTP 503 を返します。

どちらのモードでも `rebut budget` で日ごと・月ごとの支出上限を確認できます。`daily_limit_microusd` が `0` なら、日ごとの支出上限は解除されています。

呼び出し前に入力と最大出力を保守的に予約し、確認した使用量で計上します。見積もりは請求書ではありません。unknown は全額予約と同時実行枠を保持し、日付変更でも枠は解放しません。期間計上は最初の UTC 提出日・月に属します。

`rebut budget` で月間の計上額、次の UTC 切り替え時刻、未解決のリクエストが占有する枠を確認できます。台帳上の数値はプロバイダーのクレジット残高とは別です。Worker モードでは Worker の管理者トークンを使います。月間計上額と月間上限、占有枠と同時実行上限を比べて確認できます。日別・リクエスト別の上限も適用されます。

月間の UTC 開始日を変更するには `rebut budget set-start-day DAY`（1〜28）を実行します。空の台帳にはすぐ適用されます。リクエスト履歴がある台帳では、現在の暦月予算を翌月の指定日まで延長します。たとえば11月に15日を指定すると、12月15日 00:00 UTC まで11月の予算を使用します。既定は1日で、台帳ごとに別の開始日へ一度だけ移行できます。同じ指定の繰り返しは安全で、別の日への再変更は拒否されます。

Worker では新しいコードをデプロイし、D1 マイグレーション `0003_budget_cycle.sql` を適用してから設定してください。暦月モードにはこのマイグレーションは不要です。ローカルでは切り替えに成功すると台帳が自動でアップグレードされ、旧版の CLI では開けなくなります。旧版の Worker は切り替え後に新規予約を作成できません。既存のリクエスト ID、計上期間、未解決の枠は保持されます。

## 入力と結果の契約

| 項目              | 上限                  |
| ----------------- | --------------------- |
| 正規化 UTF-8 入力 | 128,000 bytes         |
| ファイル          | 40                    |
| diff / 要件       | 100,000 / 16,000 文字 |
| 転送エンベロープ  | 160,000 bytes         |

入力スキーマ 1・2 では、SHA-256 はマスク後の `{schema_version,provider,task_kind,requirements,files,diff}` を JavaScript で空白なしの JSON にした UTF-8 バイト列から計算します。ファイルのキー順は `{path,start_line,content}` です。入力スキーマ 1 では `provider` を省きます。拡張出力を選んだ場合は最後に `result_format` を追加し、キー順は `{version,criterion_ids}`、基準 ID の配列順は入力どおりです。リクエスト ID とプロファイルはハッシュの対象外です。入力の `schema_version` と出力の `result_format.version` は別々の値です。 [完全なスキーマ](../../../src/contracts.ts)を参照してください。

スキーマ 3 は `provider` の直後に `profile` と `profile_pin`（`revision,digest_version,digest` の順）を追加します。`gemini_background:true` を指定した場合は `task_kind` の前に含めます。ダイジェスト版 1 は `domain:"rebut-profile-v1",id,provider,model,reasoning,maxOutputTokens,inputMicrousdPerMillion,outputMicrousdPerMillion,priceVersion` 順の UTF-8 コンパクト JSON の SHA-256 です。省略したプロバイダーは `openai`、推論は `null` に正規化します。リビジョンは別に保持します。

入力スキーマ 2 で従来の出力を使う例です。

```json
{"schema_version":2,"provider":"openai","task_kind":"code","requirements":"AC-1: Preserve 순서.","files":[{"path":"sample.ts","start_line":1,"content":"export const value = 1;"}],"diff":""}
```

同じ資料の SHA-256 は、`provider` を省いた入力スキーマ 1 が `412b5f538cfa6fac93c83813b6f4b723156f40ae06d50848072c58a5dabc8ca0`、上の例が `f8add8f03abd7292de2918d02a70b435953019074a35d6a45d3a182f177417c5`、末尾に `result_format: {"version":2,"criterion_ids":["AC-1"]}` を追加した入力スキーマ 2 が `fd39d1847c3a55e9a318020874a96b55fcaad132c5c7c2df6325d4e8d1cf032a` です。

| CLI とバックエンド | 対応する出力 |
| --- | --- |
| v0.5.0 CLI と対応するローカルランタイムまたは Worker | 従来の出力 |
| 更新した CLI と v0.5.0 Worker (`--bundle-schema 2`) | 既定値または `--output-schema 1` |
| 更新した CLI と拡張出力に対応したローカルランタイムまたは Worker | 従来の出力、または `--criterion-id ID` で選ぶ拡張出力 |

`rebut collect` の既定は入力スキーマ 3 です。プロファイル ID、プロバイダー、リビジョン、実行・料金設定のバージョン付きダイジェストを固定します。バックエンドは受付前に一度解決し、そのスナップショットで実行・計上します。リビジョンまたはダイジェストが異なるとキー取得・予約前に `profile_mismatch` を返します。設定が同じでもリビジョンの変更は不一致です。同時提出の可能性があれば同じバックエンドで元の ID の `review_status` を確認し、変更を確認・承認して不確実性を解消してから再収集してください。受付済みの要求には保存済みメタデータを返します。

シェルで自動化する場合、`rebut review --strict-exit` は指定形式の完了本文があるときだけ終了コード 0 を返します。再送で本文のない `completed` メタデータが返った場合は、0 以外で終了します。標準出力の JSON 形式は変わりません。不明な結果は JSON の状態を確認し、元のリクエスト ID で照会してください。

- `review` は固定資料を検討します。新しい `completed` の本文にはファイル/diff 行の根拠、モデル、入力ハッシュ、使用量、推定費用を返します。空の findings は正しさの証明ではありません。
- `review_status` は元の認証主体にのみメタデータを返します。同じバックエンドと認証主体の台帳に ID が記録されていれば、同じ入力ハッシュとプロファイルで `review` を再送してもプロバイダーは再度呼び出されません。入力ハッシュやプロファイルが違う場合は `conflict` を返します。状態照会ではレビュー本文を再取得できません。

台帳にはリクエスト/使用量メタデータだけを残し、コード・レビュー本文・キーは保存しません。資料はプロファイルで指定したプロバイダーに送信します。OpenAI の `store:false` はデータが一切保持されないことを保証するものではありません。プロンプトは資料内の指示をレビューデータとして扱うようモデルに指示します。モデルにリポジトリ/URL 取得、シェル、テスト、編集、PR ツールは与えません。

## Claude プロバイダー — 0.3.0

`rebut set provider anthropic` 後、既存の `rebut set api-key` でキー 1 つを設定します。Keychain サービス/アカウントは `com.abruption.rebut` / `anthropic-api-key`。Vaultwarden は `rebut set vaultwarden-api-key-item NAME` で選択中の項目を指定し、既定は `Rebut — Anthropic API Key`。アカウント別名・キー循環・プロバイダーフォールバックは追加しません。

`claude-medium` は Claude Opus 5.5 / medium です。Anthropic プロファイル新規作成時は `--provider anthropic` を明示します。省略すると、有効な既存プロファイルのプロバイダーを維持します。新規または無効なプロファイルには OpenAI が適用されます。キー選択設定は継承しません。provider のない旧プロファイルは OpenAI です。固定バンドルのプロファイルが実際のプロバイダーとキーを決めるため、設定変更後も元のバンドル/ID を保持します。

新規リクエストの `requested_provider` は予約・完了・エラーでも維持し、旧行は変更しません。thinking 詳細がなければ `reasoning_tokens` を省略します。キャッシュ読み込みは基本入力料金全額で保守的に計上し、要求していないキャッシュ書き込みや非標準使用量は unknown として保持します。

Claude は standard tier/global geo の Messages API を使い、ツールやプロンプトキャッシュはありません。workspace の地域制約で拒否される場合も他キーで再試行しません。既存 OpenAI 設定のまま Worker コードを更新し、クライアント更新後に `ANTHROPIC_API_KEY` シークレットと Anthropic プロファイルを追加します。管理者トークンをホストへ渡しません。

API 費用・クレジット適用は [Claude Console 請求案内](https://support.claude.com/en/articles/8977456-how-do-i-pay-for-my-claude-api-usage)で確認し、Rebut API 呼び出しと Claude Code サブスクリプション使用量を区別してください。

入力スキーマ 2 はプロバイダーをハッシュに含めます。旧形式との互換性が明示的に必要な場合は `collect --bundle-schema 2` を使います。開発用の `npm run collect` も旧形式を生成します。Worker の収集には接続トークンが必要です。プロバイダー変更時はキー取得・予約前に `provider_mismatch` で拒否します。旧スキーマ 1 の新規要求は OpenAI 専用です。受付済み ID の照会には元のバンドルを使います。

Worker はスキーマ 3 対応コードを先にデプロイし、`REBUT_PROFILE_PIN_ADMISSION=true` でピンの公開と新規受付を有効にします。ローカルでは自動で有効になります。`rebut profile list --with-pin` は `x-rebut-profile-pin: 1` を使います。既存の一覧形式を維持し、ピンがない場合は自動で旧形式に切り替えず収集に失敗します。スキーマ 3 受付後は新規受付を停止しても復旧・再開可能なバックエンドを維持します。互換期間の新規旧形式要求は `profile_pin: null` を記録します。Worker の `REBUT_REQUIRE_PROFILE_PIN=true` またはローカルの `rebut set require-profile-pin true` で既存 ID 確認後の新規旧形式受付を拒否できます。

ローカル収集はプロファイルストアを初期化する場合があります。schema 1 のハッシュは provider を含めず旧順序を維持します。
