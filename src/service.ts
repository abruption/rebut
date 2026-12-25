import { z } from "zod";
import {
  ReviewInputSchema,
  ReviewVerifyInputSchema,
  encodeVerificationContext,
  inputHash,
  profileProvider,
  inputProvider,
  type Provider,
  type ReviewInput,
  type VerificationPrior,
} from "./contracts.js";
import { parseConfig, StoredProfileSchema } from "./config.js";
import { Ledger, type LedgerRow, type Reservation } from "./ledger.js";
import { ProfileRegistry } from "./profiles.js";
import { makeProfilePin, PROFILE_DIGEST_VERSION } from "./profile-pin.js";
import {
  buildCarbonBackgroundReviewBody,
  buildReviewBody,
  estimateReservation,
  finalizeCarbonInteraction,
  runReview,
} from "./review.js";
import { expandReviewMany, ReviewManySchema } from "./review-many.js";
import {
  deleteCarbonInteraction,
  getCarbonInteraction,
  isCarbonInteractionId,
  submitCarbonInteraction,
} from "./gemini-interactions.js";

export class ProviderKeyUnavailable extends Error {
  constructor() {
    super("PROVIDER_KEY_UNAVAILABLE");
  }
}
export interface ReviewEnvironment {
  DB: D1Database;
  REBUT_CONFIG: string;
  REBUT_BUDGET_LIMITS?: string;
  REBUT_PROFILE_PIN_ADMISSION?: string;
  REBUT_REQUIRE_PROFILE_PIN?: string;
  OPENAI_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  GEMINI_API_KEY?: string;
  REBUT_CARBON_BACKGROUND?: string;
}
export interface ReviewExecutionOptions {
  loadApiKey?: (provider: Provider) => Promise<string>;
  fetcher?: typeof fetch;
  signal?: AbortSignal;
}
export async function sha256(value: string) {
  return Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
    ),
  )
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
export function metadata(row: Pick<LedgerRow, "state" | "input_sha256" | "metadata" |
  "background_params" | "background_interaction_id" | "background_deleted_at">) {
  const saved = row.metadata ? JSON.parse(row.metadata) : {};
  const background = row.background_params != null;
  const hasHandle = isCarbonInteractionId(row.background_interaction_id);
  const backgroundState = row.background_deleted_at ? "deleted"
    : hasHandle ? (row.state === "reserved" ? "submitted"
      : row.state === "unknown" ? "lookup_unconfirmed" : "settled")
    : saved.unknown_reason === "execution_aborted_before_dispatch" ? "not_started"
    : row.state === "reserved" ? "submitting" : "submission_unconfirmed";
  return {
    ...saved,
    status: row.state,
    input_sha256: row.input_sha256,
    ...(background ? { execution_mode: "gemini_background", background_state: backgroundState } : {}),
    result_replay_available: background && row.state === "completed" && hasHandle && !row.background_deleted_at,
  };
}

export function statusMetadata(row: LedgerRow) {
  return {
    ...metadata(row),
    budget_reserved_microusd: row.reserved_microusd,
    budget_accounted_microusd: row.charged_microusd,
  };
}

export async function pendingMetadata(ledger: Ledger, principal: string) {
  const rows = await ledger.pending(principal);
  return {
    requests: rows.slice(0, 100).map((row) => ({
      ...statusMetadata(row),
      request_id: row.request_id,
      created_at: row.created_at,
      profile: row.profile,
    })),
    has_more: rows.length > 100,
  };
}
async function reviewFingerprint(input: ReviewInput, verificationHash?: string) {
  return sha256(
    JSON.stringify({
      input_sha256: input.input_sha256,
      profile: input.profile,
      ...(input.schema_version !== 1 ? { provider: input.provider } : {}),
      ...(verificationHash ? { operation: "review_verify", prior_context_sha256: verificationHash } : {}),
    }),
  );
}

function admissionPolicy(input: ReviewInput, env: ReviewEnvironment) {
  if (input.schema_version === 3 && env.REBUT_PROFILE_PIN_ADMISSION !== "true")
    return {
      status: "profile_pin_unavailable" as const,
      message: "Enable schema 3 admission on this backend. Keep the original request ID.",
    };
  if (input.schema_version !== 3 && env.REBUT_REQUIRE_PROFILE_PIN === "true")
    return {
      status: "profile_pin_required" as const,
      message: "Query the original request ID before collecting a pinned bundle.",
    };
}

async function prepareReview(
  input: ReviewInput,
  fingerprint: string,
  registry: ProfileRegistry,
  prior?: VerificationPrior,
) {
  const selected = await registry.resolve(input.profile);
  if (!selected) return { status: "profile_not_allowed" as const };
  const profile = selected.profile;
  const provider = profileProvider(profile);
  if (inputProvider(input) !== provider)
    return {
      status: "provider_mismatch" as const,
      expected_provider: inputProvider(input),
      profile_provider: provider,
    };
  if (input.profile_pin) {
    if (input.profile_pin.digest_version !== PROFILE_DIGEST_VERSION)
      return {
        status: "profile_pin_unsupported" as const,
        supported_digest_version: PROFILE_DIGEST_VERSION,
        message: "Query the original request ID and check profile pin support before collecting again.",
      };
    const current = await makeProfilePin(input.profile, selected.revision, profile);
    if (
      input.profile_pin.revision !== current.revision ||
      input.profile_pin.digest !== current.digest
    )
      return {
        status: "profile_mismatch" as const,
        profile: input.profile,
        expected_pin: input.profile_pin,
        current_pin: current,
        digest_equal: input.profile_pin.digest === current.digest,
        current_profile: profile,
        message: "This attempt did not reserve budget. Query the original request ID before reviewing and confirming changed profile settings.",
      };
  }
  if (input.gemini_background && profile.model !== "gemini-4-carbon")
    return { status: "background_profile_unsupported" as const };
  const body = JSON.stringify(input.gemini_background
    ? buildCarbonBackgroundReviewBody(input, profile)
    : buildReviewBody(input, profile, prior));
  const snapshot = {
    requested_provider: provider,
    bundle_schema_version: input.schema_version,
    ...(input.result_format ? { output_schema_version: 2 } : {}),
    ...(prior ? { verification_schema_version: 1 } : {}),
    requested_model: profile.model,
    requested_reasoning: profile.reasoning,
    profile_revision: selected.revision,
    profile_pin: input.profile_pin ?? null,
    price_version: profile.priceVersion,
  };
  const reservation: Reservation = {
    id: input.request_id,
    fingerprint,
    hash: input.input_sha256,
    profile: input.profile,
    amount: estimateReservation(input, profile, body),
    metadata: snapshot,
    ...(input.gemini_background
      ? { backgroundParams: JSON.stringify({ profile, revision: selected.revision }) }
      : {}),
  };
  return {
    status: "prepared" as const,
    review: {
      input,
      reservation,
      profile,
      provider,
      body,
      revision: selected.revision,
      prior,
    },
  };
}

type PreparedReview = Extract<
  Awaited<ReturnType<typeof prepareReview>>,
  { status: "prepared" }
>["review"];

function checkAbort(options: ReviewExecutionOptions) {
  if (options.signal?.aborted) throw new Error("LOCAL_REVIEW_ABORTED");
}

async function loadProviderKey(
  provider: Provider,
  env: ReviewEnvironment,
  options: ReviewExecutionOptions,
) {
  checkAbort(options);
  let apiKey: string | undefined;
  try {
    apiKey = options.loadApiKey
      ? await options.loadApiKey(provider)
      : {
          openai: env.OPENAI_API_KEY,
          anthropic: env.ANTHROPIC_API_KEY,
          gemini: env.GEMINI_API_KEY,
        }[provider];
  } catch {
    checkAbort(options);
    throw new ProviderKeyUnavailable();
  }
  checkAbort(options);
  if (!apiKey) throw new ProviderKeyUnavailable();
  return apiKey;
}

export async function handleReview(
  raw: unknown,
  principal: string,
  env: ReviewEnvironment,
  options: ReviewExecutionOptions = {},
) {
  return handleSingleReview(ReviewInputSchema.parse(raw), principal, env, options);
}

export async function handleReviewVerify(
  raw: unknown,
  principal: string,
  env: ReviewEnvironment,
  options: ReviewExecutionOptions = {},
) {
  const { bundle, prior, prior_context_sha256 } = ReviewVerifyInputSchema.parse(raw);
  if ((await sha256(encodeVerificationContext(prior))) !== prior_context_sha256)
    return { status: "prior_context_hash_mismatch" };
  if ((await sha256(bundle.requirements)) !== prior.requirements_sha256)
    return { status: "requirements_hash_mismatch" };
  return handleSingleReview(bundle, principal, env, options, { prior, hash: prior_context_sha256 });
}

async function handleSingleReview(
  input: ReviewInput,
  principal: string,
  env: ReviewEnvironment,
  options: ReviewExecutionOptions,
  verification?: { prior: VerificationPrior; hash: string },
) {
  const config = parseConfig(env.REBUT_CONFIG, env.REBUT_BUDGET_LIMITS);
  if ((await inputHash(input)) !== input.input_sha256)
    return { status: "input_hash_mismatch" };
  const ledger = new Ledger(env.DB);
  const fingerprint = await reviewFingerprint(input, verification?.hash);
  const existing = await ledger.get(principal, input.request_id);
  if (existing)
    return existing.fingerprint === fingerprint
      ? metadata(existing)
      : { status: "conflict" };
  const rejected = admissionPolicy(input, env);
  if (rejected) return rejected;
  if (input.gemini_background && !(await backgroundAdmitted(env, ledger)))
    return { status: "background_unavailable" };
  const prepared = await prepareReview(
    input,
    fingerprint,
    new ProfileRegistry(env.DB, config.profiles),
    verification?.prior,
  );
  if (prepared.status !== "prepared") {
    // Another submission of this ID may have reserved while we resolved the
    // profile. A preparation failure only applies to this invocation.
    const concurrent = await ledger.get(principal, input.request_id);
    return concurrent
      ? concurrent.fingerprint === fingerprint
        ? metadata(concurrent)
        : { status: "conflict" }
      : prepared;
  }
  const apiKey = await loadProviderKey(prepared.review.provider, env, options);
  checkAbort(options);
  const reserved = await ledger.reserveAll(
    principal,
    [prepared.review.reservation],
    config.limits,
  );
  if (reserved.status === "existing") return metadata(reserved.rows[0]!);
  if (reserved.status !== "acquired") return { status: reserved.status };
  return executeReview(
    prepared.review,
    apiKey,
    ledger,
    reserved.rows[0]!,
    options,
  );
}

export async function handleReviewMany(
  raw: unknown,
  principal: string,
  env: ReviewEnvironment,
  options: ReviewExecutionOptions = {},
) {
  const expanded = await expandReviewMany(ReviewManySchema.parse(raw));
  if (expanded.status !== "valid") return { status: expanded.status };
  const { inputs } = expanded;
  const config = parseConfig(env.REBUT_CONFIG, env.REBUT_BUDGET_LIMITS);
  const ledger = new Ledger(env.DB);
  const identities = await Promise.all(
    inputs.map(async (input) => ({
      id: input.request_id,
      fingerprint: await reviewFingerprint(input),
    })),
  );
  const group = await sha256(JSON.stringify({ review_many: identities }));
  const members = identities.map(({ id }) => ({ id, fingerprint: group }));
  const existing = await ledger.findReservations(principal, members);
  if (existing)
    return existing.status === "existing"
      ? groupResult(inputs, existing.rows.map(metadata))
      : { status: existing.status };
  const rejected = admissionPolicy(inputs[0]!, env);
  if (rejected) return rejected;
  if (inputs.some(({ gemini_background }) => gemini_background) &&
      !(await backgroundAdmitted(env, ledger)))
    return { status: "background_unavailable" };

  if (config.limits.maxConcurrent < inputs.length) {
    return {
      status: "group_concurrency_unavailable",
      required_slots: inputs.length,
      max_concurrent: config.limits.maxConcurrent,
    };
  }
  const registry = new ProfileRegistry(env.DB, config.profiles);
  const prepared: PreparedReview[] = [];
  for (const input of inputs) {
    const result = await prepareReview(input, group, registry);
    if (result.status !== "prepared") {
      const concurrent = await ledger.findReservations(principal, members);
      if (concurrent)
        return concurrent.status === "existing"
          ? groupResult(inputs, concurrent.rows.map(metadata))
          : { status: concurrent.status };
      return { ...result, request_id: input.request_id };
    }
    prepared.push(result.review);
  }
  // Check that every selected route is configured before creating any claim.
  const keys = new Map<Provider, string>();
  for (const { provider } of prepared) {
    if (!keys.has(provider))
      keys.set(provider, await loadProviderKey(provider, env, options));
  }
  checkAbort(options);
  const reserved = await ledger.reserveAll(
    principal,
    prepared.map(({ reservation }) => reservation),
    config.limits,
  );
  if (reserved.status === "existing")
    return groupResult(inputs, reserved.rows.map(metadata));
  if (reserved.status !== "acquired") return { status: reserved.status };

  const outcomes = await Promise.all(
    prepared.map(async (review, index) => {
      try {
        return await executeReview(
          review,
          keys.get(review.provider)!,
          ledger,
          reserved.rows[index]!,
          options,
          true,
        );
      } catch {
        // A lost ledger write or response cannot establish whether the request ran.
        return {
          status: "unknown",
          ledger_status: "unconfirmed",
          result_replay_available: false,
        };
      }
    }),
  );
  return groupResult(inputs, outcomes);
}

function groupResult(
  inputs: ReviewInput[],
  outcomes: Record<string, unknown>[],
) {
  const reviews = inputs.map((input, index) => {
    const result = outcomes[index]!;
    return {
      request_id: input.request_id,
      profile: input.profile,
      provider: input.provider,
      input_sha256: input.input_sha256,
      has_review: result.status === "completed" && result.review !== undefined,
      result,
    };
  });
  const returned = reviews.filter(({ has_review }) => has_review).length;
  const status =
    returned === reviews.length
      ? "completed"
      : returned > 0
        ? "partial"
        : reviews.every(({ result }) => result.status === "completed")
          ? "completed_without_review"
          : "incomplete";
  const ledgerUnconfirmed = reviews
    .filter(({ result }) => result.ledger_status === "unconfirmed")
    .map(({ request_id }) => request_id);
  return {
    status,
    reviews,
    ...(ledgerUnconfirmed.length
      ? { ledger_unconfirmed: ledgerUnconfirmed }
      : {}),
  };
}

async function executeReview(
  { input, profile, provider, body, revision, prior }: PreparedReview,
  apiKey: string,
  ledger: Ledger,
  row: LedgerRow,
  options: ReviewExecutionOptions,
  keepUnconfirmedResult = false,
) {
  if (input.gemini_background)
    return startBackground(body, apiKey, ledger, row, options);
  const principal = row.principal;
  let outcome;
  const started = Date.now();
  try {
    outcome = await runReview(
      input,
      profile,
      apiKey,
      options.fetcher,
      options.signal,
      body,
      prior,
    );
  } catch {
    outcome = {
      status: "unknown" as const,
      unknown_reason: options.signal?.aborted
        ? ("execution_aborted" as const)
        : ("review_execution_error" as const),
      provider_elapsed_ms: Math.min(
        Number.MAX_SAFE_INTEGER,
        Math.max(0, Date.now() - started),
      ),
      requested_model: profile.model,
      price_version: profile.priceVersion,
    };
  }
  const { review, verification, ...outcomeInfo } = outcome;
  const info = {
    ...outcomeInfo,
    requested_provider: provider,
    bundle_schema_version: input.schema_version,
    ...(input.result_format ? { output_schema_version: 2 } : {}),
    ...(prior ? { verification_schema_version: 1 } : {}),
    requested_reasoning: profile.reasoning,
    profile_revision: revision,
    profile_pin: input.profile_pin ?? null,
  };
  let ledgerStatus: "unconfirmed" | undefined;
  try {
    await ledger.finish(
      principal,
      input.request_id,
      row.claim,
      outcome.status,
      outcome.estimated_cost_microusd,
      info,
    );
  } catch (error) {
    if (!keepUnconfirmedResult) throw error;
    ledgerStatus = "unconfirmed";
  }
  return {
    ...info,
    ...(ledgerStatus ? { ledger_status: ledgerStatus } : {}),
    review,
    ...(verification ? { verification } : {}),
    input_sha256: input.input_sha256,
    result_replay_available: false,
  };
}

const BackgroundParamsSchema = z.strictObject({
  profile: StoredProfileSchema.refine(
    (profile) => profile.provider === "gemini" && profile.model === "gemini-4-carbon",
  ),
  revision: z.number().int().nonnegative(),
});

async function backgroundAdmitted(env: ReviewEnvironment, ledger: Ledger) {
  return env.REBUT_CARBON_BACKGROUND === "true" && await ledger.backgroundReady();
}

// D1 may acknowledge an update late or lose the acknowledgement after commit.
async function observedBackgroundRow(
  ledger: Ledger,
  row: LedgerRow,
  write: () => Promise<LedgerRow | null>,
): Promise<LedgerRow> {
  try {
    const updated = await write();
    if (updated) return updated;
  } catch {
    // Only trust a persisted write. Reads and further validation happen below.
  }
  const current = await ledger.get(row.principal, row.request_id);
  if (!current || current.claim !== row.claim || current.fingerprint !== row.fingerprint)
    throw Error("BACKGROUND_CLAIM_UNCONFIRMED");
  return current;
}

async function startBackground(
  body: string,
  apiKey: string,
  ledger: Ledger,
  row: LedgerRow,
  options: ReviewExecutionOptions,
) {
  const prior = JSON.parse(row.metadata ?? "{}");
  if (options.signal?.aborted) {
    const current = await observedBackgroundRow(ledger, row, () => ledger.finishBackground(
      row, "incomplete", 0, { ...prior, unknown_reason: "execution_aborted_before_dispatch" },
    ));
    return current.state === "incomplete"
      ? statusMetadata(current)
      : { ...statusMetadata(current), ledger_status: "unconfirmed" };
  }

  // Keep the original create alive long enough to persist the accepted ID even
  // if the caller disconnects. The transport has its own short deadline.
  const result = await submitCarbonInteraction(apiKey, body, options.fetcher);
  if (result.status === "accepted") {
    const current = await observedBackgroundRow(ledger, row, () =>
      ledger.attachBackgroundInteraction(row, result.id));
    return current.background_interaction_id === result.id
      ? statusMetadata(current)
      : { ...statusMetadata(current), ledger_status: "unconfirmed" };
  }
  const current = await observedBackgroundRow(ledger, row, () => ledger.finishBackground(
    row, "unknown", undefined, {
      ...prior,
      unknown_reason: "background_submission_unconfirmed",
      ...(result.httpStatus === undefined ? {} : { upstream_status: result.httpStatus }),
    },
  ));
  return current.state === "unknown"
    ? statusMetadata(current)
    : { ...statusMetadata(current), ledger_status: "unconfirmed" };
}

export async function handleReviewResume(
  raw: unknown,
  principal: string,
  env: ReviewEnvironment,
  options: ReviewExecutionOptions = {},
) {
  const input = ReviewInputSchema.parse(raw);
  if (!input.gemini_background) return { status: "background_consent_required" };
  if (await inputHash(input) !== input.input_sha256) return { status: "input_hash_mismatch" };
  const ledger = new Ledger(env.DB);
  const row = await ledger.get(principal, input.request_id);
  if (!row?.background_params) return { status: "not_found" };
  // A grouped reservation has the group's fingerprint. The member hash
  // and profile still bind the exact evidence, provider, and storage consent.
  if (row.input_sha256 !== input.input_sha256 || row.profile !== input.profile)
    return { status: "conflict" };
  const handle = row.background_interaction_id;
  if (row.background_deleted_at)
    return { ...statusMetadata(row), status: "deleted" };
  if (!isCarbonInteractionId(handle) || !["reserved", "unknown", "completed"].includes(row.state))
    return statusMetadata(row);

  const frozen = BackgroundParamsSchema.parse(JSON.parse(row.background_params));
  const result = await getCarbonInteraction(
    await loadProviderKey("gemini", env, options),
    handle,
    options.fetcher,
    options.signal,
  );
  if (result.status === "unavailable")
    return {
      ...statusMetadata(row), background_state: "lookup_unavailable", result_replay_available: false,
      ...(result.httpStatus === undefined ? {} : { lookup_http_status: result.httpStatus }),
    };
  if (result.status === "pending") return statusMetadata(row);

  const outcome = finalizeCarbonInteraction(input, frozen.profile, row.reserved_microusd, result.payload);
  const { review, ...settlement } = outcome;
  const digest = review ? await sha256(JSON.stringify(review)) : undefined;
  const info = {
    ...settlement,
    requested_provider: "gemini",
    bundle_schema_version: input.schema_version,
    ...(input.result_format ? { output_schema_version: 2 } : {}),
    requested_reasoning: frozen.profile.reasoning,
    profile_revision: frozen.revision,
    ...(input.profile_pin || Object.hasOwn(JSON.parse(row.metadata ?? "{}"), "profile_pin")
      ? { profile_pin: input.profile_pin ?? null }
      : {}),
    ...(digest === undefined ? {} : { result_sha256: digest }),
  };
  if (row.state === "unknown" && (outcome.status === "unknown" ||
      (row.charged_microusd > row.reserved_microusd &&
        (outcome.estimated_cost_microusd ?? 0) < row.charged_microusd)))
    return statusMetadata(row);
  const current = row.state !== "completed"
    ? await observedBackgroundRow(ledger, row, () =>
      ledger.finishBackground(row, outcome.status, outcome.estimated_cost_microusd, info))
    : row;
  const persisted = statusMetadata(current);
  if (current.background_deleted_at)
    return { ...persisted, status: "deleted" };
  if (current.state === "reserved" || (row.state === "unknown" && current.state === "unknown"))
    return { ...persisted, ledger_status: "unconfirmed" };
  if (review && current.state === "completed" && current.background_interaction_id === handle &&
      !current.background_deleted_at && persisted.result_sha256 === digest
  ) return { ...persisted, review };
  return current.state === "completed"
    ? { ...persisted, result_replay_available: false }
    : persisted;
}

export const ReviewAckSchema = z.strictObject({
  request_id: ReviewInputSchema.shape.request_id,
  discard_unverified: z.literal(true).optional().describe(
    "Explicitly delete the Google operation even if its terminal result could not be verified.",
  ),
});

export async function handleReviewAck(
  raw: unknown,
  principal: string,
  env: ReviewEnvironment,
  options: ReviewExecutionOptions = {},
) {
  const { request_id, discard_unverified } = ReviewAckSchema.parse(raw);
  const ledger = new Ledger(env.DB);
  const row = await ledger.get(principal, request_id);
  if (!row?.background_params) return { status: "not_found" };
  if (row.background_deleted_at) return { status: "deleted" };
  const handle = row.background_interaction_id;
  const terminal = ["completed", "incomplete", "invalid_output", "refused"].includes(row.state);
  const verified = terminal &&
    JSON.parse(row.metadata ?? "{}").operator_previous_state !== "unknown";
  const discardable = row.state === "unknown" || (terminal && !verified);
  if (!isCarbonInteractionId(handle) || (!verified && !(discardable && discard_unverified)))
    return { status: "not_ready" };
  const deletion = await deleteCarbonInteraction(
    await loadProviderKey("gemini", env, options), handle, options.fetcher,
  );
  if (deletion.status === "unconfirmed") {
    const current = await ledger.get(principal, request_id);
    return current?.background_deleted_at
      ? { status: "deleted" }
      : {
          status: "deletion_unconfirmed",
          ...(deletion.httpStatus === undefined ? {} : { deletion_http_status: deletion.httpStatus }),
        };
  }
  const current = await observedBackgroundRow(ledger, row, () => ledger.markBackgroundDeleted(row));
  return { status: current.background_deleted_at ? "deleted" : "deletion_unconfirmed" };
}
