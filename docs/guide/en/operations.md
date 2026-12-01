# Operations and recovery

[한국어](../ko/operations.md) · **English** · [简体中文](../zh-CN/operations.md) · [日本語](../ja/operations.md)

[README](../../../README.en.md) · [Installation](installation.md) · [Configuration](configuration.md)

## Unknown recovery

`reserved` may still be running or interrupted; `unknown` has an uncertain result or usage. Either may be billed. Neither automatically retries, expires, or refunds. One unresolved request can occupy the default slot and block new reviews.

1. Query `rebut status REQUEST_ID` with the same backend, principal, and `REBUT_CONFIG_DIR`. If the ID is lost, `rebut status --pending` lists up to 100 reserved or unknown requests with `has_more`. On a supported Worker it lists only the authenticated principal’s requests. Older Workers support lookup by ID. Both queries return metadata and make zero model calls. Local lookups use no provider key. Worker lookups use the existing access token.
2. Stop hosts and back up the closed local SQLite ledger and settings. Back up Worker D1 using Cloudflare export/Time Travel.
3. Compare the original ID, input hash, profile, and available provider request/usage evidence. `not_found` alone does not prove non-execution; do not retry through a new ID or backend.
4. Preserve uncertain rows, full accounting reservations, and slots. Only an operator with independent evidence should reconcile the exact `(principal, request_id)`; the app offers no forced release/refund/deletion tool.
5. An operator intentionally starting a **different new review** can add only the required local capacity with `rebut set max-concurrent N` (maximum 10), retaining existing reservations. This neither releases the old request nor authorizes replay. Money ceilings still apply, custom limit snapshots remain intact, and hosts must restart.

`budget_reserved_microusd` and `budget_accounted_microusd` are app accounting values, not confirmed invoices. If all ten slots are uncertain, stop until evidence-based reconciliation. Restore temporary capacity to its intended value afterward and restart. Deleting rows removes deduplication and is not recovery.

## Diagnostics

`rebut doctor` checks local configuration/credentials; `doctor --connect` checks the selected backend and tool list. Neither is a paid review or a provider account-access test. Distinguish SSH Keychain failure from success in the same machine's logged-in session.

New unknown records may include `unknown_reason`, `provider_elapsed_ms`, provider IDs, and `upstream_status`. Bodies and exception strings are not retained. An HTTP error can precede a body-read timeout, so interpret fields together. Elapsed time is not proof of completed execution/billing, and missing historical fields are not reconstructed.

Gemini review outcomes and `review_status` can include `provider_diagnostics`. Header, first nonempty body, and end timings are elapsed milliseconds, and each milestone appears when observed. `response` contains the HTTP status, server and media type categories, and whether a Cloudflare Ray header was present. Treat those categories as hints about the response path. The first body bytes may come from an error page.

Gemini 4 Carbon uses Google's streaming endpoint. When Rebut receives a Gemini event, `first_event_elapsed_ms` records when the first one arrived. A completed review still requires a finished stream, validated usage, and a valid review result.

SIGINT/SIGTERM attempt to record unknown and close. SIGKILL, crashes, and network loss can leave reserved rows. No path automatically replays the call.

### Gemini Developer API

- **Gemini is missing from the profile list.** Check `rebut --version` and which backend you are connected to. In Worker mode, both the CLI and Worker need version 0.7.0 or later. Run `rebut profile list` to confirm that the Gemini profile exists and is enabled. [Gemini setup](configuration.md#gemini-developer-api)
- **Rebut records `400 FAILED_PRECONDITION`.** Run `rebut status REQUEST_ID` and check `upstream_status` and `upstream_error_code`. Check the Google project’s billing status and the region from which the backend reaches Google. If a region restriction affects your Worker, you can adjust its placement to run near a supported region. Rebut keeps the error code in the request record. While an outcome is `unknown`, query the original request ID. [Google billing status](https://aistudio.google.com/docs/billing#verify-billing) · [Gemini availability](https://aistudio.google.com/docs/available-regions) · [Worker placement](https://developers.cloudflare.com/workers/configuration/placement/)

## Upgrades and key rotation

For 0.3.0, follow the staged order in [installation](installation.md#codex-registration-and-updates). Retain custom directories and back up all of `config.toml` before registration. See [installation commands](installation.md#codex-registration-and-updates).

Back up `config.json` before using 0.2.0-only fields. Version 0.1.0 rejects them, including for Worker users, so a downgrade may need the older settings backup. Downgrading to 0.1.0 after using a local ledger is not ledger recovery. Never delete the ledger to restore settings compatibility.

Keep the same D1 and apply only pending migrations. For bearer rotation, update the `AUTH_TOKENS` digest and client credential store while preserving the principal ID. For provider key rotation, update the relevant Worker secret (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `GEMINI_API_KEY`). Do not place administrator tokens in MCP settings. `rebut remove` removes registration only.

## Development checks

```sh
npm ci --ignore-scripts
npm run typecheck
npm run build
npm test
npm run test:package
```

Worker tests use build output. Automated tests/package smoke mock the provider; they do not prove paid API access or model quality. Default actual API tests use `luna-test`; the operational default is `astra-medium`. Luna success does not establish Astra availability/quality. Historical details remain in the [0.2.0 source record](https://github.com/abruption/rebut/tree/v0.2.0/docs/guide/en).

Source boundaries: `service.ts` owns hashing, profiles, reservation/accounting; `review.ts` owns provider/evidence validation; `local.ts` supplies stdio/SQLite; `worker.ts` supplies HTTP authentication/D1. Local ledgers cover one directory; Workers share a deployment ledger.

## npm publication

Manual `publish.yml` runs from main, validates tag/source/version, and requires owner approval in the `npm` Environment. Building/smoke testing has no OIDC write permission; only publishing the verified tarball has it. PR merges and GitHub Release events do not publish.

Start with the publish job in the original run and check the registry for that version. If publication failed or its result is unclear, confirm whether npm already accepted it before rerunning anything. If it succeeded, compare the registry version and archive digest, then rerun only `Verify npm registry artifact` if verification hit a transient error. Do not publish the same version again. The [Korean release checklist](../../releases/release-checklist.ko.md#github-actions-trusted-publisher) covers setup, approval, and seven-day artifact retention. The workflow does not deploy Workers or update installed clients.

## Upgrading to 0.3.0

New settings or Anthropic profiles may cause 0.2.x to reject settings/profile lists. Back up settings and the closed ledger before upgrading. Review a rollback procedure that disables Anthropic profiles using 0.3.0 and restores compatible settings; never delete request history or unknown reservations. The updater does not reserialize unrelated Claude configuration, but a running host can overwrite changes, so stop it before registration.

Plain `rebut doctor` does not resolve profiles or initialize SQLite and reports `profileResolution: not_checked`. Explicit `--connect` or `--provider` may inspect/initialize the local profile store.
