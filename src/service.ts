import {
  ReviewInputSchema,
  inputHash,
  profileProvider,
  inputProvider,
  type Provider,
  type ReviewInput,
} from "./contracts.js";
import { parseConfig } from "./config.js";
import { Ledger, type LedgerRow, type Reservation } from "./ledger.js";
import { ProfileRegistry } from "./profiles.js";
import { buildReviewBody, estimateReservation, runReview } from "./review.js";
import { expandReviewMany, ReviewManySchema } from "./review-many.js";

export class ProviderKeyUnavailable extends Error {
  constructor() {
    super("PROVIDER_KEY_UNAVAILABLE");
  }
}
export interface ReviewEnvironment {
  DB: D1Database;
  REBUT_CONFIG: string;
  REBUT_BUDGET_LIMITS?: string;
  OPENAI_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  GEMINI_API_KEY?: string;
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
export function metadata(row: {
  state: string;
  input_sha256: string;
  metadata: string | null;
}) {
  return {
    ...(row.metadata ? JSON.parse(row.metadata) : {}),
    status: row.state,
    input_sha256: row.input_sha256,
    result_replay_available: false,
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
async function reviewFingerprint(input: ReviewInput) {
  return sha256(
    JSON.stringify({
      input_sha256: input.input_sha256,
      profile: input.profile,
      ...(input.schema_version === 2 ? { provider: input.provider } : {}),
    }),
  );
}

async function prepareReview(
  input: ReviewInput,
  fingerprint: string,
  registry: ProfileRegistry,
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
  const body = JSON.stringify(buildReviewBody(input, profile));
  const snapshot = {
    requested_provider: provider,
    bundle_schema_version: input.schema_version,
    ...(input.result_format ? { output_schema_version: 2 } : {}),
    requested_model: profile.model,
    requested_reasoning: profile.reasoning,
    profile_revision: selected.revision,
    price_version: profile.priceVersion,
  };
  const reservation: Reservation = {
    id: input.request_id,
    fingerprint,
    hash: input.input_sha256,
    profile: input.profile,
    amount: estimateReservation(input, profile, body),
    metadata: snapshot,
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
    throw new ProviderKeyUnavailable();
  }
  if (!apiKey) throw new ProviderKeyUnavailable();
  checkAbort(options);
  return apiKey;
}

export async function handleReview(
  raw: unknown,
  principal: string,
  env: ReviewEnvironment,
  options: ReviewExecutionOptions = {},
) {
  const input = ReviewInputSchema.parse(raw),
    config = parseConfig(env.REBUT_CONFIG, env.REBUT_BUDGET_LIMITS);
  if ((await inputHash(input)) !== input.input_sha256)
    return { status: "input_hash_mismatch" };
  const ledger = new Ledger(env.DB);
  const fingerprint = await reviewFingerprint(input);
  const existing = await ledger.get(principal, input.request_id);
  if (existing)
    return existing.fingerprint === fingerprint
      ? metadata(existing)
      : { status: "conflict" };
  const prepared = await prepareReview(
    input,
    fingerprint,
    new ProfileRegistry(env.DB, config.profiles),
  );
  if (prepared.status !== "prepared") return prepared;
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
    if (result.status !== "prepared")
      return { ...result, request_id: input.request_id };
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
  { input, profile, provider, body, revision }: PreparedReview,
  apiKey: string,
  ledger: Ledger,
  row: LedgerRow,
  options: ReviewExecutionOptions,
  keepUnconfirmedResult = false,
) {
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
  const { review, ...outcomeInfo } = outcome;
  const info = {
    ...outcomeInfo,
    requested_provider: provider,
    bundle_schema_version: input.schema_version,
    ...(input.result_format ? { output_schema_version: 2 } : {}),
    requested_reasoning: profile.reasoning,
    profile_revision: revision,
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
    input_sha256: input.input_sha256,
    result_replay_available: false,
  };
}
