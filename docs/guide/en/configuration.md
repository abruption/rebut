# Configuration

[한국어](../ko/configuration.md) · **English** · [简体中文](../zh-CN/configuration.md) · [日本語](../ja/configuration.md)

[README](../../../README.en.md) · [Installation](installation.md) · [Operations](operations.md)

## Modes and storage

| Mode                        | Selection                                                                        | Ledger scope                              |
| --------------------------- | -------------------------------------------------------------------------------- | ----------------------------------------- |
| Local (new-install default) | `rebut set mode local`                                                           | Private SQLite in one data directory      |
| Worker                      | `rebut set endpoint URL` or `rebut set mode worker` (existing endpoint required) | One deployment's D1 shared by its clients |

Existing endpoint settings remain Worker mode. There is no automatic backend fallback; switching neither migrates records nor releases reservations.

On macOS/Linux, settings are `~/.config/rebut/config.json` and the local ledger is `~/.local/share/rebut/local/ledger.sqlite`. With `REBUT_CONFIG_DIR`, use `config.json` and `local/` inside that directory. Registration and status queries must use the same directory.

Keep the settings file owned by your account with mode `0600`. The settings directory must also be owned by your account. Keep it and its ancestors in locations where other users cannot write. If Rebut reports an unsafe settings path, check ownership and permissions before using that configuration.

## Credentials

`rebut set secret-store keychain|vaultwarden|env` selects the backend for every role without fallback. Keychain service: `com.abruption.rebut`.

| Role                 | Keychain account / hidden-input command | Env                    | Default Vaultwarden item / setting key                |
| -------------------- | --------------------------------------- | ---------------------- | ----------------------------------------------------- |
| Local OpenAI         | `openai-api-key` / `set api-key`        | `REBUT_OPENAI_API_KEY` | `Rebut — OpenAI API Key` / `vaultwarden-api-key-item` |
| Local Anthropic      | `anthropic-api-key` / `set api-key`     | `REBUT_ANTHROPIC_API_KEY` | `Rebut — Anthropic API Key` / `vaultwarden-api-key-item` |
| Local Gemini         | `gemini-api-key` / `set api-key`        | `REBUT_GEMINI_API_KEY` | `Rebut — Gemini API Key` / `vaultwarden-api-key-item` |
| Worker access        | `codex-mcp-bearer` / `set token`        | `REBUT_TOKEN`          | `Rebut — MCP Access Token` / `vaultwarden-item`       |
| Worker administrator | `codex-mcp-admin` / `set admin-token`   | `REBUT_ADMIN_TOKEN`    | `Rebut — MCP Admin Token` / `vaultwarden-admin-item`  |

Prefix commands with `rebut`. Change a Vaultwarden item with `rebut set SETTING_KEY NAME`. Use `--stdin` only for an explicitly protected pipe instead of hidden input. `rebut set api-key-env OPENAI_API_KEY` explicitly changes the local env name; the two variables do not fall back to each other. Administrator tokens are not forwarded to MCP hosts.

## Model profiles

```sh
rebut profile list
rebut set model MODEL_ID
rebut set reasoning EFFORT
rebut set profile PROFILE_ID
```

Preferences affect new collection. Explicit `collect --profile` wins; `review` retains the frozen bundle's profile. The default is `astra-medium`. Allowlisting does not grant provider model access.

Use a client-specific preference to share one Rebut configuration and ledger while selecting different default profiles for Codex and Claude Code.

```sh
rebut set profile claude-medium --client codex
rebut set profile astra-medium --client claude
rebut set profile --client codex --clear
```

The clear command restores the shared preference for that client. In a terminal or an agent command, pass `collect --client codex` or `collect --client claude` to select the corresponding default. An explicit `collect --profile` wins. An unavailable client default stops default collection. Existing frozen bundles keep their profile and provider. Run `rebut doctor --client codex` or `--client claude` to see the preference.

Refresh existing registrations with `rebut setup --client codex --replace` or `rebut setup --client claude --replace` and restart the host. In local environment-variable mode, refresh the registration again when a default change switches the required key variable. `rebut profile set --model` defines a profile's model. Choosing that profile as a default uses its current model, reasoning, and rates. Before rolling back to a version without client defaults, clear both client overrides and use the older CLI to register both MCP hosts again.

The shipped `astra-medium` profile uses GPT-6.3 Astra (`gpt-6.3-astra`) with medium reasoning. The example uses [short-context Standard rates](https://developers.openai.com/api/docs/models/gpt-6.3-astra) of $8 input and $40 output per million tokens. A local install without a saved override uses the shipped default. A deployed Worker reads its own `REBUT_CONFIG` seed, and saved D1 and local profile overrides take precedence. To migrate them, inspect `rebut profile list` and update the model to `gpt-6.3-astra`, reasoning to `medium`, and both rates together in one profile update with the current `--if-revision`, and price version `openai-standard-2026-12-11`. If a client explicitly selects the old model ID, update that preference or select `astra-medium` by profile ID.

The OS owner manages local profiles. Worker changes require migration `0002`, `ADMIN_TOKEN_SHA256`, and a separate administrator token. Listing profiles makes no paid model call.

```sh
rebut profile set PROFILE_ID --model MODEL_ID --reasoning medium --max-output-tokens 8192 --input-usd-per-million INPUT_USD --output-usd-per-million OUTPUT_USD --price-version PRICE_VERSION
rebut profile remove PROFILE_ID --if-revision N
```

Replace placeholders such as `PROFILE_ID` and `MODEL_ID` with the values you intend to use. Check the model’s supported reasoning effort and rates. Both rates and the price version are required. `set` also accepts `--if-revision N`. If the revision conflicts, refresh the list before making another change. Do not overwrite automatically.

Changes affect future requests. Removal leaves an inactive tombstone without deleting history or reviving seeded profiles. Existing IDs retain their model, revision, and reservation. Dynamic profile edits do not require Worker redeployment.

In local and Worker modes, GPT-6.2 Astra, GPT-6.3 Astra, and Claude Fable 5.2 profiles support up to 50,000 output tokens. Use `--max-output-tokens 50000` and include `--provider anthropic` for Fable. Upgrade the CLIs that use a Worker before raising one of its profiles above 16,384 tokens.

## Gemini Developer API

Gemini Developer API requires Rebut 0.7.0 or later. In Worker mode, update both the client and the Worker. [Gemini 4 Neon](https://aistudio.google.com/docs/models/gemini-4-neon#pricing) requires an API key from a Google project with paid billing enabled.

Create an explicit Gemini profile and select its ID with `rebut set profile gemini-neon` or `rebut collect --profile gemini-neon …`. Existing default profiles retain their providers. Use Gemini 4 Hydrogen (`gemini-4-hydrogen`) for development and Gemini 4 Neon (`gemini-4-neon`) for live review. Supported thinking levels are `low`, `medium`, and `high`.

```sh
rebut profile set gemini-neon --provider gemini --model gemini-4-neon --reasoning low --max-output-tokens 1024 --input-usd-per-million 3 --output-usd-per-million 15 --price-version google-standard-2026-11
```

The maximum output you can configure in a Rebut Gemini profile is **16,384 tokens**.

Check the current [standard rates](https://aistudio.google.com/docs/pricing) before setting a profile. As of November 2026, the minimum accepted input and output rates per million tokens are $1.50/$7.50 for Hydrogen and $3/$15 for Neon. The output cap includes thinking. Rebut counts cached input at the full input rate and applies the usual request, spending, and concurrency limits. These limits govern Rebut’s reservations. When a finished response has verified usage above the output cap or reserved amount, Rebut settles the reported cost and returns `invalid_output` with `usage_over_cap`. An uncertain response keeps its reservation and concurrency slot. Google billing and automatic reload are managed separately.

For local mode, select `rebut set provider gemini` before saving the key to Keychain with `rebut set api-key` or configuring the Vaultwarden item with `rebut set vaultwarden-api-key-item NAME`. The default item is `Rebut — Gemini API Key`. In env mode, supply `REBUT_GEMINI_API_KEY`. Re-register a local MCP host after changing the forwarded key variable. In Worker mode, put the API key in the Worker's `GEMINI_API_KEY` secret and keep using the existing Worker access token on the host.

Remote CLI versions before 0.7.0 omit Gemini profiles from the list. See [diagnostics](operations.md#gemini-developer-api). Gemini profiles that fall outside the current model or pricing policy appear disabled in the updated profile list. You can update or remove them using their current revision. Before rolling back the Worker or local CLI, disable Gemini profiles through the updated CLI and switch any saved Gemini preferences. Remove any Gemini seed profiles or provider-specific settings before using an older version.

### Gemini 4 Carbon

Use a CLI and backend that support Gemini 4 Carbon. For Worker mode, update the Worker as well. Carbon requires a Google project with paid billing enabled.

Rebut uses the [Google Standard rates](https://aistudio.google.com/docs/models/gemini-4-carbon#pricing) effective December 1, 2026, as its minimum reservation rates. The rates are $4 for input and $20 for output per million tokens. Thinking tokens count toward both output charges and the output token cap. The maximum output you can configure for a Gemini profile is 16,384 tokens.

```sh
rebut profile set gemini-carbon --provider gemini --model gemini-4-carbon --reasoning medium --max-output-tokens 1024 --input-usd-per-million 4 --output-usd-per-million 20 --price-version google-standard-2026-12-01
```

Use `rebut collect --profile gemini-carbon` to select Carbon for one review or `rebut set profile gemini-carbon` to select it as your default review profile.

## Budgets

All providers using the same local data directory or Worker share its budget and concurrency limits.

| Setting                        | Default | Local command                       |
| ------------------------------ | ------- | ----------------------------------- |
| UTC day                        | $6.66   | `rebut set daily-budget USD`        |
| UTC month                      | $200    | `rebut set monthly-budget USD`      |
| Per request                    | $6.66   | `rebut set request-budget USD`      |
| Concurrent unresolved requests | 1       | `rebut set max-concurrent N` (1–10) |
| New requests per day           | 100     | Deployment/initial configuration    |

Local limits apply to one data directory; Worker limits apply across its deployment. They do not aggregate other devices, Workers, API usage, or OpenAI account balance. Manage Worker limits in `REBUT_CONFIG`. Daily, monthly, and request ceilings are independent; changing one does not increase the others. Restart hosts after settings changes.

In local mode on macOS and Linux, use `rebut set daily-budget 0` to disable the daily spend cap and `rebut set monthly-budget USD` to set the monthly cap.

On all platforms, including Windows, local mode accepts daily and monthly overrides through the `REBUT_LOCAL_BUDGET_LIMITS` environment variable. The JSON below disables the daily cap and sets the monthly cap to $150. The supplied fields take precedence over saved settings and defaults. To keep an existing launcher, add the name to the Codex registration’s `env_vars`, or set the matching Claude Code `env` entry to `${REBUT_LOCAL_BUDGET_LIMITS:-}`. New registrations forward the variable automatically. Make sure both your CLI and MCP host receive the variable, then restart the host.

```json
{"dailyMicrousd":0,"monthlyMicrousd":150000000}
```

The optional Worker binding `REBUT_BUDGET_LIMITS` accepts a JSON object with `dailyMicrousd`, `monthlyMicrousd`, `requestMicrousd`, and `dailyRequests`. Omitted fields keep their values from `REBUT_CONFIG`. Set `requestMicrousd` or `dailyRequests` to `0` to disable its admission check. A zero `dailyMicrousd` disables the daily spending cap. The monthly budget and concurrency limit still apply. Amounts are in millionths of a dollar. The authenticated `GET /admin/budget` response reports `request_limit_microusd` and `daily_request_limit`. The Worker returns HTTP 503 if the binding is invalid.

Run `rebut budget` in either mode to see the daily and monthly spend caps. A `daily_limit_microusd` of `0` means the daily spend cap is off.

The service reserves conservatively for input and maximum output, then accounts for verified usage. Estimates are not invoices. Requests in the `unknown` state keep their full reservation and concurrency slot across UTC date changes. Period accounting remains attached to the original UTC submission day/month.

Run `rebut budget` to see accounted monthly spend, the next UTC reset, and slots occupied by unresolved requests. These are ledger figures, independent of provider credit balances. In Worker mode this command uses the Worker administrator token. Compare the accounted amount with the monthly limit, and unresolved slots with the concurrency limit. Daily and per-request limits also apply.

To opt into a different UTC monthly start day, run `rebut budget set-start-day DAY` (1–28). A fresh ledger adopts it immediately. An existing ledger extends its current calendar-month budget to the chosen day in the next month. For example, setting day 15 in November retains November's budget until December 15 at 00:00 UTC. Day 1 remains the default, and each ledger permits one transition away from it. Repeating the same setting is safe; changing it again is rejected.

For a Worker, deploy the new code and apply D1 migration `0003_budget_cycle.sql` before setting a custom day. Calendar-month mode works without the migration. Local opt-in upgrades the ledger automatically. Use a compatible CLI afterwards, since older local versions cannot open the upgraded ledger. Older Worker versions cannot make new reservations after opt-in. Existing request IDs, accounting periods and unresolved slots are preserved.

## Input and result contract

| Item                  | Limit                       |
| --------------------- | --------------------------- |
| Canonical UTF-8 input | 128,000 bytes               |
| Files                 | 40                          |
| Diff / requirements   | 100,000 / 16,000 characters |
| Transport envelope    | 160,000 bytes               |

For input schemas 1 and 2, SHA-256 uses UTF-8 bytes from compact JavaScript JSON serialization of masked `{schema_version,provider,task_kind,requirements,files,diff}`, with file keys ordered `{path,start_line,content}`. Input schema 1 omits `provider`. When selected, append `result_format` with keys ordered `{version,criterion_ids}` and preserve the criterion ID order. The request ID and profile stay outside the hash. Input `schema_version` and output `result_format.version` are separate. See [the full schema](../../../src/contracts.ts).

Schema 3 adds `profile` and `profile_pin` (ordered `revision,digest_version,digest`) immediately after `provider`. If selected, `gemini_background:true` precedes `task_kind`. The digest version 1 is SHA-256 of compact UTF-8 JSON with fields in this order: `domain:"rebut-profile-v1",id,provider,model,reasoning,maxOutputTokens,inputMicrousdPerMillion,outputMicrousdPerMillion,priceVersion`. Missing provider is normalized to `openai` and missing reasoning to `null`. The revision is separate from the digest.

Base example with input schema 2 and legacy output:

```json
{"schema_version":2,"provider":"openai","task_kind":"code","requirements":"AC-1: Preserve 순서.","files":[{"path":"sample.ts","start_line":1,"content":"export const value = 1;"}],"diff":""}
```

SHA-256 examples for this material: schema 1 without `provider` → `412b5f538cfa6fac93c83813b6f4b723156f40ae06d50848072c58a5dabc8ca0`, schema 2 as shown → `f8add8f03abd7292de2918d02a70b435953019074a35d6a45d3a182f177417c5`, schema 2 with the final property `{"version":2,"criterion_ids":["AC-1"]}` under `result_format` → `fd39d1847c3a55e9a318020874a96b55fcaad132c5c7c2df6325d4e8d1cf032a`.

| Client and backend | Compatible output |
| --- | --- |
| v0.5.0 CLI with a supported local runtime or Worker | Legacy |
| Updated CLI with a v0.5.0 Worker (`--bundle-schema 2`) | Legacy default or `--output-schema 1` |
| Updated CLI with an extended-output-capable local runtime or Worker | Legacy or extended via `--criterion-id ID` |

Schema 3 is the default for `rebut collect`. It freezes the profile ID, provider, revision and a versioned digest of the execution and pricing settings. The backend resolves the profile once before admission and uses that snapshot for execution and accounting. A changed revision or digest returns `profile_mismatch` before key lookup or reservation. Even an identical configuration with a new revision is a mismatch. Check `review_status` with the original ID on the same backend if submission may have occurred concurrently. Inspect the changed settings, obtain confirmation, and collect again only after resolving uncertainty. Previously admitted requests return their saved metadata.

For shell automation, `rebut review --strict-exit` exits 0 only with a completed review body in the requested format. A repeated request can return `completed` metadata without a body and exits nonzero in strict mode. Stdout stays in the same JSON format. Inspect its status and use the original ID to look up uncertain requests.

- `review` processes frozen material. Fresh `completed` bodies include file/diff line evidence, model, input hash, usage, and estimated cost. Empty findings do not prove correctness.
- `review_status` returns metadata only for the original principal. When the ID is already in the ledger for the same backend and principal, resubmitting `review` with the same input hash and profile makes no new provider call. A different input hash or profile returns `conflict`. Status lookups do not replay review bodies.

Ledgers retain request/usage metadata, not code, review text, or keys. Review material goes to the provider selected by the profile. OpenAI’s `store:false` setting does not guarantee zero retention. The prompt instructs the model to treat instructions inside supplied material as review data. Models receive no repository/URL fetching, shell, test, editing, or PR tools.

## Claude provider — 0.3.0

Select `rebut set provider anthropic`, then use the existing `rebut set api-key` flow for one key. Keychain service/account: `com.abruption.rebut` / `anthropic-api-key`. For Vaultwarden, `rebut set vaultwarden-api-key-item NAME` sets the selected provider item; its default is `Rebut — Anthropic API Key`. No account aliases, key rotation, or provider fallback is added.

`claude-medium` uses Claude Opus 5.5 / medium. Explicitly add `--provider anthropic` when creating an Anthropic profile. Omitting it preserves an existing active profile provider; new/disabled profiles default to OpenAI, independently of the key-selection preference. Legacy profiles without provider remain OpenAI. The frozen bundle profile determines the actual provider and key, so retain the original bundle/ID after preference changes.

New requests retain `requested_provider` through reservation, completion, and errors; historical rows are unchanged. Missing thinking detail omits `reasoning_tokens`. Cache reads are conservatively charged at full base input rate; unexpected cache writes or nonstandard usage retain unknown reservations.

Claude uses the Messages API with standard tier/global geo and no tools or prompt caching. Workspace regional policies may reject a request; do not retry another key. Deploy Worker code with its existing OpenAI configuration, update clients, and only then add the `ANTHROPIC_API_KEY` secret and Anthropic profiles. Never forward administrator tokens to hosts.

Check [Claude Console billing](https://support.claude.com/en/articles/8977456-how-do-i-pay-for-my-claude-api-usage) for API costs and credit eligibility. Rebut API calls are distinct from Claude Code subscription usage.

Schema 2 bundles freeze the provider and include it in the hash. Use `collect --bundle-schema 2` only for explicit legacy compatibility. The development script `npm run collect` also produces legacy bundles. Worker collection requires its access token. A changed provider returns `provider_mismatch` before key lookup or reservation. New legacy schema 1 requests are OpenAI-only. Previously submitted IDs retain metadata access with their original bundle.

To stage a Worker upgrade, first deploy schema-3-capable code. Set the Worker binding `REBUT_PROFILE_PIN_ADMISSION=true` to advertise pins and permit new schema 3 admissions. Local mode enables this automatically. `rebut profile list --with-pin` requests pins using `x-rebut-profile-pin: 1`; older listings keep their existing shape. A missing pin fails collection without silently downgrading. Once schema 3 has been admitted, retain a schema-3-capable backend for recovery and resume, even if new admissions are disabled. During compatibility migration, new legacy requests are allowed and record `profile_pin: null`. Set `REBUT_REQUIRE_PROFILE_PIN=true` on the Worker or `rebut set require-profile-pin true` locally to reject new unpinned requests after checking existing IDs.

Local collection may initialize the profile store. Schema 1 hashes omit provider and retain their original ordering.
