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

Standard Gemini 4 Carbon reviews use Google's streaming endpoint. When Rebut receives a Gemini event, `first_event_elapsed_ms` records when the first one arrived. A completed review still requires a finished stream, validated usage, and a valid review result.

SIGINT/SIGTERM attempt to record unknown and close. SIGKILL, crashes, and network loss can leave reserved rows. No path automatically replays the call.

### Gemini Developer API

- **Gemini is missing from the profile list.** Check `rebut --version` and which backend you are connected to. In Worker mode, both the CLI and Worker need version 0.7.0 or later. Run `rebut profile list` to confirm that the Gemini profile exists and is enabled. [Gemini setup](configuration.md#gemini-developer-api)
- **Rebut records `400 FAILED_PRECONDITION`.** Run `rebut status REQUEST_ID` and check `upstream_status` and `upstream_error_code`. Check the Google project’s billing status and the region from which the backend reaches Google. If a region restriction affects your Worker, you can adjust its placement to run near a supported region. Rebut keeps the error code in the request record. While an outcome is `unknown`, query the original request ID. [Google billing status](https://aistudio.google.com/docs/billing#verify-billing) · [Gemini availability](https://aistudio.google.com/docs/available-regions) · [Worker placement](https://developers.cloudflare.com/workers/configuration/placement/)

### Carbon background reviews

Apply `0005_carbon_interactions.sql` to Worker D1 and set `REBUT_CARBON_BACKGROUND` to `true` to admit new background reviews. Turning off admission still allows retrieval and acknowledgement of existing requests. This mode requires a Worker.

1. Collect with `rebut collect --profile gemini-carbon --gemini-background gemini-carbon ...`. For a preset, pass `--gemini-background PROFILE_ID` for the included Carbon member. The input hash includes the frozen bundle’s `gemini_background: true` flag. The flag gives consent for Google to store that review’s input and result. In a group, consent applies only to the selected member. [Google background retention policy](https://aistudio.google.com/docs/background-execution#data-retention)
2. Submit once with `review` or `review_many`. A submitted background review appears as `reserved` with `background_state: submitted`. `review_status` reads D1 metadata. If submission is uncertain and the Google ID was lost, check `review_status` with the original request ID and do not submit again.
3. Call `review_resume` with the original flat Carbon bundle and request ID, including the input hash. For a group, use the exact Carbon member’s provider-pinned bundle. You can keep an individually collected copy with the same ID and hash. If the review is pending or lookup is temporarily unavailable, call `review_resume` again with the same bundle. This only checks the existing Google interaction. When cancellation reaches the Worker during a resume lookup, the Worker stops waiting for the result and preserves the existing Google interaction. With legacy stateless connections, the Worker may finish the lookup and settle the result before its deadline. Use the same bundle to retrieve the result.
4. After retrieving and saving the final result, call `review_ack` with `request_id` when you want to delete the stored Google interaction. D1 retains request metadata. If your Codex configuration uses `enabled_tools`, include `review_resume` and `review_ack`. To discard the Google copy of an unverified `unknown` result, explicitly pass `discard_unverified: true`.

## Opt-in follow-up verification (`review_verify`)

`review_verify` checks selected prior findings against current evidence in local mode and on an upgraded Worker. It is a new paid review that you select explicitly; ordinary `review` is unchanged. If an existing Codex MCP registration restricts `enabled_tools`, opt in by adding `review_verify` and restarting the host. The selected profile's output-token cap and budget limits still apply.

Prepare a fresh `code` bundle with `schema_version: 2`, pinned to `openai` or `anthropic`; Gemini is not supported. Use `rebut collect --output-schema 1` as needed to omit `result_format` (output schema 1 does not mean input schema 1). Keep the exact same approved requirements and their UTF-8 SHA-256. The current `bundle.request_id` must differ from `prior.request_id`. Prior IDs are caller references that may be reused in multiple verifications, not authenticated server history.

Submit `{bundle, prior: {request_id, result_sha256, requirements_sha256, findings: [{index, title, explanation}]}, prior_context_sha256}`. Select 1–20 prior findings with unique zero-based indices from 0–99; titles are 1–1,000 characters and explanations 1–4,000. `result_sha256` anchors the complete prior result saved by the caller; it does not authenticate its provenance, create a server-side result map, or enable body replay. Remove secrets from the selected finding text before hashing and submitting it. Keep prior source and the complete result local.

After validating the values, build the canonical prior context with ECMAScript `JSON.stringify` in exactly the field order shown below, including each finding's `index`, `title`, `explanation` order. Preserve the submitted array order, use compact JSON with no whitespace outside strings, encode as UTF-8 without Unicode normalization, and use JavaScript's quote/newline escaping. SHA-256 of those bytes is `prior_context_sha256`. This Node.js example reads a current bundle, the unchanged approved requirements, a selected-findings array, and the complete locally saved prior result; replace the caller reference `previous-001` as needed. Submit the emitted object to `review_verify`.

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

A live response's `verification` contains `summary`, `assessments`, `new_findings`, and `additional_evidence`. Assessment statuses are `not_present_in_current_evidence`, `still_present`, or `insufficient_evidence`. The first two require usable citations to current evidence; absent or unusable citations become `insufficient_evidence`. Rebut checks the submitted line ranges. Compare the citation and explanation yourself to judge whether the evidence supports the assessment. These assessments do not prove a historical repair or give an automated merge verdict. Save the live result locally: after timeout or uncertainty, query `review_status` with the same request ID and backend. Status lookup does not replay the body or authorize another paid call.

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
