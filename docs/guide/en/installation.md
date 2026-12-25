# Installation and use

[한국어](../ko/installation.md) · **English** · [简体中文](../zh-CN/installation.md) · [日本語](../ja/installation.md)

[README](../../../README.en.md) · [Configuration](configuration.md) · [Operations](operations.md)

Requires Node.js 24+. macOS and Linux are tested. See the Windows section below for local MCP setup.

## CLI help and registration checks

Use `rebut help setup` or `rebut profile list --help` to see how to use a command.

Run `rebut setup --check --client codex` or `rebut setup --check --client claude` to inspect the Rebut launcher in the host configuration. Codex uses `CODEX_HOME` when set. Use `--codex-home PATH` to override it. Use `--claude-config PATH` for a custom Claude user file or when `CLAUDE_CONFIG_DIR` is set.

`current_launcher` means the registered launcher points to the same Node.js and Rebut CLI files and uses the selected client. The check distinguishes missing registrations (`not_registered`), missing files (`missing_launcher`), and different launchers (`different_launcher`). It also reports custom registrations (`custom_registration`), disabled Codex entries (`disabled`), and paths it could not verify (`unverified_launcher`). The command reads the selected user configuration and checks the launcher files. Check the running host for its connection status.

## Local MCP on Windows

On Windows, the local MCP reads the OpenAI API key from the `REBUT_OPENAI_API_KEY` environment variable. Choose a dedicated data directory in your Windows user profile, outside shared folders. Rebut starts with local defaults when that directory has no `config.json`. If the file exists, Rebut refuses to start. Commands that write settings, such as `rebut.cmd set mode local`, also return an error.

We installed `rebut-mcp@0.4.1` on Windows 10 x64 with Node.js 24. We ran a review with a simulated provider response in the Codex CLI App Server and the Claude Code CLI, then queried each original request from a fresh MCP process. A live OpenAI review attempt on 0.4.1 returned `unknown` with a transport error. Desktop app connections and Worker mode still need verification on Windows.

The example below is for a new installation. If you already use Rebut on Windows, keep your existing `REBUT_CONFIG_DIR` to retain access to request and usage records. To register with Claude Code, use `--client claude` on the last line.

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

If a global install needs administrator rights, use the user prefix with `npm.cmd install -g --prefix "$env:APPDATA\npm" rebut-mcp`. If PowerShell cannot find `rebut.cmd`, add `%APPDATA%\npm` to your user `PATH` in Windows environment variable settings and reopen PowerShell. Use the same `--prefix` when updating.

Start Codex or Claude Code from the same PowerShell session. If Rebut is already registered, see [how to refresh a registration](#codex-registration-and-updates). Programs started from this shell can inherit the key. After closing the host, you can remove the key from the shell with `Remove-Item Env:REBUT_OPENAI_API_KEY`.

If `rebut.cmd doctor --provider` reports `tls_certificate_error`, use `tls_error_code` to identify the certificate error. If Node.js rejects a certificate that Windows trusts, use Node.js 24.6 or later and set `$env:NODE_USE_SYSTEM_CA = '1'` in PowerShell to also use the certificates trusted by Windows. This includes certificates installed by your organization. Follow your organization's policy for sending API keys and review material on that network. Run the diagnostic again in that shell to check reachability. It only fetches model metadata. [Node.js `NODE_USE_SYSTEM_CA`](https://nodejs.org/download/release/v24.22.2/docs/api/cli.html#node_use_system_ca1)

Claude Code CLI inherits the setting when started from this PowerShell session. To use the same trust store with Codex CLI, add `NODE_USE_SYSTEM_CA = "1"` to the `[mcp_servers.rebut.env]` section in your Codex config (default: `%USERPROFILE%\.codex\config.toml`) and restart Codex. If re-registering Rebut removes the entry, add it back.

Use the same `REBUT_CONFIG_DIR` next time. The request and usage records are in `local\ledger.sqlite` under that directory. If a result is uncertain, run `rebut.cmd status REQUEST_ID` with the original ID and the same `REBUT_CONFIG_DIR`. See [recovery](operations.md#unknown-recovery).

## Local MCP

New installation using macOS Keychain:

```sh
npm install -g rebut-mcp
rebut set api-key
rebut setup --client codex
rebut doctor --connect
```

Restart the host to start the local stdio server. No Cloudflare account or HTTP server is required. Review material goes to OpenAI using your key. `doctor --connect` checks credential availability and MCP tools without a paid review; it does not validate API account access.

An existing endpoint keeps Worker mode. To switch, run `rebut set mode local`, configure the key, and refresh registration. Switching does not migrate the ledger.

Other credential backends:

| Backend                     | Selection                            | Local OpenAI key                                                 |
| --------------------------- | ------------------------------------ | ---------------------------------------------------------------- |
| Keychain (macOS default)    | `rebut set secret-store keychain`    | Hidden input with `rebut set api-key`                            |
| Environment (Linux default) | `rebut set secret-store env`         | `REBUT_OPENAI_API_KEY` in the actual MCP host environment        |
| Vaultwarden                 | `rebut set secret-store vaultwarden` | Prepare `bw-get`, then `rebut set vaultwarden-api-key-item NAME` |

Vaultwarden needs an authenticated `bw-get` executable that accepts the item name as an argument and returns the secret on stdout. Override its path with `REBUT_BW_GET` in the MCP host environment if needed.

Keep credentials out of CLI arguments and tracked files. Env registration stores variable names only. Sharing `OPENAI_API_KEY` requires explicit `rebut set api-key-env OPENAI_API_KEY`; there is no fallback. See [credential roles](configuration.md).

## Update Rebut

Stop any hosts running Rebut MCP, then run `rebut update`. The command verifies the active global npm installation and installs the version tagged `latest` in the same prefix, including a prefix specified only at install time with `--prefix`.

If `latest` points to a prerelease, the command stops. If the command cannot verify the installation or npm fails during the update, reinstall in the same prefix using your original installation method.

Check the version with `rebut --version` from that installation, then restart your hosts. If a release requires re-registration, run `rebut setup --client codex --replace` or `rebut setup --client claude --replace` for the host you use.

## Codex registration and updates

```sh
npm install -g rebut-mcp
rebut setup --client codex --replace
rebut doctor --connect
```

Registration uses `CODEX_HOME` or `~/.codex`; use `--codex-home PATH` for another location. Back up `config.toml` before `setup --replace`. Supply the same custom `REBUT_CONFIG_DIR` in the setup shell. Restart the host after registration; running processes do not reload settings.

Codex setup, removal and migration preserve text outside the registration being edited. If Rebut cannot safely isolate the entry, it stops before saving. Back up `config.toml`. For an inline `mcp_servers` map, group the Rebut fields under one `rebut = { ... }` member or convert the entire map to separate server tables before retrying.

For 0.2.x → 0.3.0, use **Worker code with existing OpenAI configuration → CLI/registration/host restart → Claude key/profile enablement**. From 0.1.x, upgrade the CLI to 0.2.x first for the long deadlines. Provider/HTTP client/Codex tool limits are 1,800/1,830/1,860 seconds. They do not guarantee connection survival; other hosts also need suitable tool limits.

`rebut remove --client codex` removes registration, not settings, credentials, or the ledger. Follow [operations](operations.md) for backups and downgrades.

## Updating an MCP registration to npx

When `rebut update` succeeds, it also switches supported existing npm registrations for Codex and Claude Code to npx. It checks registrations even when the global CLI is already current. If you start from Rebut 0.5.0 or another build without migration support, run `rebut update` once to install the new CLI and run the same command again to migrate.

For a nondefault profile, set `CODEX_HOME` or `CLAUDE_CONFIG_DIR` to the absolute path of the directory containing the host config before running the update.

Migration preserves settings and tool approvals. Both hosts run `rebut-mcp@latest` through npx with install scripts disabled. Codex starts from `rebut-npx` in its config directory. Claude Code uses npx’s `--prefix` to select `.rebut-claude-npx` next to `.claude.json`. Keep the generated `package.json` as the only file in the selected npm directory. User npm registry and cache settings still apply.

Restart the host and check that the Rebut tools appear. On Windows, Claude Code runs the `npx` CLI using absolute paths from the Node installation running the update. Run `rebut update` again after moving that installation or if `rebut setup --check --client claude` reports `legacy_npx_launcher`. Other registrations need Node.js 24 or newer and `npx` on the host's `PATH`. A desktop app can start with a different `PATH` from the update terminal. Run the update with the same Node installation the host resolves on its configured or inherited `PATH`. If a version manager shim cannot be verified, the update keeps the direct registration. Put the actual Node `bin` directory before the shim on the host’s `PATH` to migrate. If a supported registration cannot migrate, the command reports the host, preserves its registration, and exits with an error after checking both hosts.

An empty cache requires registry access. npm may query the registry with a populated cache, and the Rebut version can change on restart. Allow time for downloads when setting a custom startup timeout. Use `rebut setup --check --client codex` or `rebut setup --check --client claude` to inspect the registration and npm directory. When using `CLAUDE_CONFIG_DIR`, pass `--claude-config PATH` to the check with the full `.claude.json` path.

To switch back, back up the host config and use the global installation to run `rebut setup --client codex --replace` or `rebut setup --client claude --replace`. Reapply custom environment overrides, tool approvals, and timeouts from the backup. A later successful `rebut update` can migrate the direct registration again.

## Run a review

```sh
umask 077
rebut collect --root /path/to/project --request-id review-001 --requirements 'AC-1: Preserve sort order. AC-2: Retain empty results.' --profile astra-medium -- src/example.ts > /protected/path/review-001.bundle.json
```

Use a project directory for `--root`. Paths that resolve to the filesystem root, such as `/`, a Windows drive root, or a UNC share root, are rejected. Choose a project subdirectory on that filesystem.

Submit source files under their original relative paths to preserve citation coordinates. For a direct MCP bundle, use `files[].path`, a `start_line` that matches the excerpt’s first line, and the excerpt text without added line numbers. If you submit a Markdown packet, findings cite the packet’s own path and physical lines. A source path printed inside the packet does not add that source to the bundle.

Use the acceptance criteria a human approved in the issue or spec. Pin that version separately from the patch, ideally before implementation. Select the files needed to evaluate the patch and leave their summary out of `requirements` by default.

Before submitting, confirm the pinned version still applies and compare the actual masked `requirements` in the bundle with the approved criteria. Rebut checks that the submitted content matches its supplied hash. It cannot establish who approved the criteria or whether anything was omitted. If a correction changes the scope or masking changes a criterion’s meaning, check with the person who approved the criteria before submitting.

In this example, the reviewer needs evidence for both AC-1 and AC-2. If AC-2 or the code or tests needed to assess it are missing, treat AC-2 as unassessed, even when findings are empty. If approved criteria are missing or conflict, either resolve them first or scope the review to general defects. An empty findings list does not establish acceptance or authorize merging.

```sh
rebut review < /protected/path/review-001.bundle.json
rebut status review-001
```

If the bundle contains identifiable criteria, the reviewer is asked to summarize which it assessed and cite the evidence, even with no findings. For example, `summary` might report “AC-1: assessed from the sorting code in src/example.ts:12–16, no supported finding. AC-2: unassessed.” The `additional_evidence` would then ask for the empty-result code path or a relevant test.

Compare the report with the approved criteria and the evidence you sent. Keep a criterion unassessed if it is missing from the bundle or report, or if the cited evidence is insufficient. Use the model’s summary as a reference when checking the evidence. Follow your usual approval process for acceptance and merging.

Name the files you want the reviewer to see. The collector rejects unsafe files, symlinks, FIFOs, and binaries, and masks common secret patterns. Inspect the bundle before sending it. `review` starts a paid call. `status` fetches metadata. Save the first response. Status lookups cannot return the review body.

Collection blocks the entire selection if the resolved root or a selected file path contains protected credential-bearing names, including `.npmrc`, `.yarnrc.yml`, `.pypirc`, `.netrc`, `.gitconfig`, `.docker`, `.kube` and cloud credential directories. Matching is case-insensitive; this is not a complete secret detector. To review a configuration example, manually create a separately named `npm-registry-example.txt` containing only placeholders, inspect it, and explicitly select it. Never rename or copy real credentials into it. Collection alone does not submit a review; manually assembled bundles are outside this collection policy.

Run a paid review only when the user explicitly requests one. Once the response is `completed`, compare the returned model and input hash with the frozen bundle and profile. Check each finding against the source. Give independent reviewers the same material and keep their results separate. After a timeout or `unknown` response, check the original ID on the same backend. Do not retry with a new ID. See [recovery](operations.md#unknown-recovery).

### Run your first Gemini review

Complete [Gemini key and profile setup](configuration.md#gemini-developer-api) with Rebut 0.7.0 or later. In local environment-variable mode, set `REBUT_GEMINI_API_KEY` in the shell for direct CLI commands and in the MCP host process for MCP calls. In Worker mode, update the client and Worker, add the Worker's `GEMINI_API_KEY` secret, and use an administrator token to create the Gemini profile.

Replace `src/example.ts` with a file to review and `/protected/path` with a directory that has restricted access. The final command submits a review to the provider and can incur charges.

```sh
rebut profile list
rebut collect --root . --request-id gemini-001 \
  --requirements 'Preserve the current ordering' --profile gemini-neon \
  -- src/example.ts > /protected/path/gemini-001.bundle.json
```

Inspect the collected bundle before submitting it.

```sh
rebut review --strict-exit < /protected/path/gemini-001.bundle.json
```

### Review independently with two profiles

Use `review_pair` when the user explicitly selects two paid reviews. Save the two profiles with `rebut preset set cross-check astra-medium claude-medium`, then collect with `rebut collect --preset cross-check ...`. Pass the collected `first` bundle as `first` and the sole `others[0]` descriptor as `second`, including that member's own `profile_pin` and `input_sha256`. Inspect the selected profiles with `rebut profile list --with-pin`.

Schema 3 pairs reserve budget and concurrency for both members together. They require a backend supporting schema 3 grouped admission. Explicit schema 2 pairs retain the separate-call behavior, where only one member may be admitted. Local concurrency defaults to one. Run `rebut set max-concurrent 2` and restart the MCP host to enable parallel local review. New pairs require a local limit of at least two. Each result includes its request ID and `has_review`. The pair is `partial` when it includes one review body and `incomplete` when it includes none. When both requests completed earlier and neither body can be replayed, the status is `completed_without_review`. If the response is lost, use `review_status` with both original IDs on the same backend before considering any further paid call. Status lookups do not replay review bodies.

The tool is available in the Rebut client in local and Worker modes. For an existing Codex registration, run `rebut setup --client codex --replace` and restart the host. Restart Claude Code to refresh the tool list. When local reviewers use different providers, the Rebut process needs both keys. Environment-based host registration forwards only the preferred provider variable by default.

### Save and run a review combination

To include all three providers, complete [Gemini key and profile setup](configuration.md#gemini-developer-api) and configure the keys for the selected profiles.

Use `review_many` to send the same material to two or three profiles. Save the combination on this device with `rebut preset set` and select it explicitly with `collect --preset`. Replace `gemini-neon` with your enabled Gemini profile ID. Use `rebut preset list` to view combinations and `rebut preset remove NAME` to delete one.

```sh
rebut profile list
rebut preset set cross-check astra-medium claude-medium gemini-neon
rebut collect --preset cross-check --root . --request-id review-003 \
  --requirements 'Preserve the current ordering' -- src/example.ts
```

Pass the collected JSON as the arguments to `review_many`. The example uses the request IDs `review-003`, `review-003.2`, and `review-003.3`. Each provider call can incur charges. Run the group after the user approves the selected profiles. The backend starts the reviews after reserving capacity and estimated cost for the entire group. If the connection drops or the result lists `ledger_unconfirmed` IDs, check the affected request IDs with `review_status` on the same backend.

For three local reviews, set `rebut set max-concurrent 3` and restart the host. Worker mode needs a Worker that offers `review_many` and has enough capacity. The backend needs keys for every selected provider. If your Codex registration has an `enabled_tools` list, add `review_many` to that list and restart Codex. Saving combinations requires a platform that supports writing Rebut settings.

## Optional Worker deployment

Use a Worker to share budgets and request history across devices. Deployment requires a source checkout, your Cloudflare account, and D1.

1. Check out the source and run `npm ci --ignore-scripts`. Copy `wrangler.jsonc` to ignored `wrangler.private.json`; set your account, Worker name, and host configuration.
2. Create D1 with `npx wrangler d1 create rebut-ledger --config wrangler.private.json` and put its ID in the private `DB` binding.
3. Apply all pending migrations with `npx wrangler d1 migrations apply rebut-ledger --remote --config wrangler.private.json` before deploying the Worker. Migration `0004` enables paginated profile reads. Keep the same D1 and request rows on upgrades.
4. Deploy with `npx wrangler deploy --config wrangler.private.json`. Before configuration, the Worker returns 503.
5. Store these secrets through the interactive `npx wrangler secret put NAME --config wrangler.private.json` prompt, never as argument values.

When upgrading a Worker with an existing custom Wrangler configuration, add `enable_request_signal` to `compatibility_flags` to detect client disconnects. On cancellation, the stdio bridge closes the individual review POST on a `2026-07-28` MCP connection. A 2025-era MCP connection sends a separate cancellation notification. The stateless Worker handles it separately and the original POST continues. After a cancellation, use `review_status` with the original ID. Closing a connection to a provider leaves execution and billing unverified.

| Worker secret        | Value                                                                                          |
| -------------------- | ---------------------------------------------------------------------------------------------- |
| `OPENAI_API_KEY`     | For reviews using OpenAI profiles                                                              |
| `ANTHROPIC_API_KEY`  | For reviews using Anthropic profiles                                                           |
| `GEMINI_API_KEY`     | For reviews using Gemini profiles                                                              |
| `REBUT_CONFIG`       | JSON matching [the example](../../../config.example.json), with the actual endpoint `hostname` |
| `AUTH_TOKENS`        | Stable principal ID → SHA-256 digest of a separate random 256-bit bearer token                 |
| `ADMIN_TOKEN_SHA256` | Digest of a separate administrator bearer, if profile management is needed                     |

Keep original bearers in your credential store. Separate review and administrator tokens, and retain principal IDs when rotating tokens. Authentication is Bearer, not OAuth.

Client setup on macOS:

```sh
rebut set endpoint https://YOUR_HOST/mcp
rebut set token
rebut setup --client codex --replace
rebut doctor --connect
```

Setting an endpoint selects Worker mode. The client connects with the Worker access token. Configure provider API keys on the Worker. See [configuration](configuration.md) for env/Vaultwarden roles and administrator credentials. Worker deployment is separate from npm updates.

## Claude API and Claude Code — 0.3.0

Version 0.3.0+ selects the review provider and MCP host separately. Local macOS Keychain example:

```sh
rebut set mode local
rebut set provider anthropic
rebut set api-key
rebut setup --client claude
rebut doctor --connect
```

Switching providers selects its default profile and clears model/reasoning overrides; selecting the same provider preserves them. Existing OpenAI keys, profiles, and ledger history are not deleted.

Stop Claude Code and back up its config before registration. Only the Rebut user entry in `~/.claude.json` is updated. Use `--claude-config PATH` for another file; this is required when `CLAUDE_CONFIG_DIR` is set. A conflicting Rebut entry requires `--replace`. Project/managed same-name overrides must be checked separately. Registration atomically replaces the file with mode 0600; ACLs/xattrs are not retained. Restart Claude Code and inspect `/mcp`.

For env storage, select `rebut set secret-store env` and supply `REBUT_ANTHROPIC_API_KEY` to the actual host. Shared `ANTHROPIC_API_KEY` selection is not supported, avoiding changes to Claude Code authentication. Keychain/Vaultwarden registration adds no provider env placeholder. Env setup may also initialize local SQLite while resolving profiles. Env registration forwards the current default profile provider variable. A frozen other-provider bundle without its env key fails before reservation. When `doctor` resolves a profile, `provider` shows the selected provider. If the profile has not been checked or cannot be resolved, `doctor` shows the shared provider. If `--client` selects a host with its own default, `doctor` omits `provider` when the profile cannot be resolved or was not checked. `keyConfigurationProvider` identifies the provider used by `set api-key`. Re-register each host with `setup --replace` and restart after provider/backend/env changes.

Optional local-only `rebut doctor --provider` retrieves model metadata without generation, review reservations, or usage records. Resolving profiles may initialize local SQLite. `doctor --connect` remains an MCP check. Metadata reachability does not prove generation access, balance, geo, structured-output support, or quality.
