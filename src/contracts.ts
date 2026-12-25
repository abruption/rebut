import { z } from "zod";

export const MAX_INPUT_BYTES = 128_000;
export const ProviderSchema = z.enum(["openai", "anthropic", "gemini"]);
export type Provider = z.infer<typeof ProviderSchema>;
export const GEMINI_PROFILE_HEADER = "x-rebut-supports-gemini";
export const PROFILE_PIN_HEADER = "x-rebut-profile-pin";

export function defaultReviewProfile(provider?: Provider): string | undefined {
  if (provider === "gemini") return undefined;
  return provider === "anthropic" ? "claude-medium" : "astra-medium";
}
export const safePath = (path: string): boolean =>
  path.length > 0 &&
  path.length <= 512 &&
  !/^[\/\\]|^[A-Za-z]:|[\\\x00-\x1f\x7f]/.test(path) &&
  path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
const PathSchema = z.string().refine(safePath, "Expected a safe relative path");
const SafeId = z
  .string()
  .min(1)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/);
const CriterionId = SafeId.max(40);
const MAX_CRITERIA = 12;
export const ReviewResultFormatSchema = z.strictObject({
  version: z.literal(2),
  criterion_ids: z.array(CriterionId).min(1).max(MAX_CRITERIA),
});
export type ReviewResultFormat = z.infer<typeof ReviewResultFormatSchema>;
export const ProfilePinSchema = z.strictObject({
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  digest_version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
});
export type ProfilePin = z.infer<typeof ProfilePinSchema>;
export const ReviewInputSchema = z
  .strictObject({
    schema_version: z
      .union([z.literal(1), z.literal(2), z.literal(3)])
      .describe(
        "Use 3 for new profile-pinned bundles. Schema 2 pins only the supplier; legacy 1 is OpenAI only.",
      ),
    provider: ProviderSchema
      .optional()
      .describe(
        "Required and hash-pinned for schemas 2 and 3. Legacy schema 1 new requests are OpenAI only.",
      ),
    request_id: SafeId.max(80),
    profile: SafeId.max(64),
    profile_pin: ProfilePinSchema.optional().describe(
      "Required and hash-pinned in schema 3. Omit in schemas 1 and 2.",
    ),
    gemini_background: z.literal(true).optional().describe(
      "Explicit consent to Google server-side storage for this Carbon review. Requests that omit it use the existing execution path.",
    ),
    input_sha256: z.string().regex(/^[a-f0-9]{64}$/),
    task_kind: z.enum(["code", "design", "text"]),
    requirements: z.string().max(16_000),
    files: z
      .array(
        z.strictObject({
          path: PathSchema,
          start_line: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
          content: z.string(),
        }),
      )
      .max(40),
    diff: z.string().max(100_000),
    result_format: ReviewResultFormatSchema.optional().describe(
      "Opt in to review output version 2. List the criterion IDs from ID: text lines in requirements.",
    ),
  })
  .superRefine((value, ctx) => {
    if (value.gemini_background && (value.schema_version === 1 || value.provider !== "gemini"))
      ctx.addIssue({
        code: "custom",
        path: ["gemini_background"],
        message: "Background execution requires a supplier-pinned Gemini bundle.",
      });
    if (value.result_format) {
      const ids = value.result_format.criterion_ids;
      const labels = value.requirements.split(/\r?\n/).flatMap((line) => {
        const label = /^([A-Za-z0-9][A-Za-z0-9_.-]{0,39}):(.*)$/.exec(line);
        return label ? [{ id: label[1], text: label[2]!.trim() }] : [];
      });
      if (
        value.schema_version === 1 ||
        new Set(ids).size !== ids.length ||
        ids.some((id) => {
          const matching = labels.filter((label) => label.id === id);
          return matching.length !== 1 || !matching[0]?.text;
        })
      )
        ctx.addIssue({
          code: "custom",
          path: ["result_format"],
          message:
            "Review output version 2 requires input schema 2 or 3 and unique IDs with one matching nonempty ID: text line per criterion",
        });
    }
    if (
      (value.schema_version !== 1 && value.provider === undefined) ||
      (value.schema_version === 1 && value.provider !== undefined)
    )
      ctx.addIssue({
        code: "custom",
        message: "Schemas 2 and 3 require provider; legacy schema 1 must omit it",
      });
    if ((value.schema_version === 3) !== (value.profile_pin !== undefined))
      ctx.addIssue({
        code: "custom",
        path: ["profile_pin"],
        message: "Schema 3 requires profile_pin; schemas 1 and 2 must omit it",
      });
    if (
      new TextEncoder().encode(JSON.stringify(value)).byteLength >
      MAX_INPUT_BYTES
    )
      ctx.addIssue({ code: "custom", message: "Input exceeds byte limit" });
    if (
      new Set(value.files.map((file) => file.path)).size !== value.files.length
    )
      ctx.addIssue({ code: "custom", message: "File paths must be unique" });
    if (!value.diff.trim() && !value.files.some((file) => file.content.trim()))
      ctx.addIssue({ code: "custom", message: "Source content is required" });
    for (const file of value.files) {
      if (
        !Number.isSafeInteger(
          file.start_line + file.content.split("\n").length - 1,
        )
      )
        ctx.addIssue({
          code: "custom",
          message: "Source line range exceeds safe integers",
        });
    }
  });
export type ReviewInput = z.infer<typeof ReviewInputSchema>;
const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const PriorFindingIndex = z.number().int().min(0).max(99);
const VerificationPriorSchema = z.strictObject({
  request_id: SafeId.max(80).describe("Caller reference, which may be used in more than one verification."),
  result_sha256: Sha256Schema.describe("Caller-recorded hash of the prior result. Rebut cannot authenticate it."),
  requirements_sha256: Sha256Schema.describe("SHA-256 of the unchanged approved requirements as UTF-8."),
  findings: z.array(z.strictObject({
    index: PriorFindingIndex,
    title: z.string().min(1).max(1000),
    explanation: z.string().min(1).max(4000),
  })).min(1).max(20),
});
export type VerificationPrior = z.infer<typeof VerificationPriorSchema>;
export const REVIEW_VERIFY_GUIDANCE =
  "Check selected prior hypotheses against a fresh frozen snapshot with OpenAI or Anthropic. This is a new paid review. Prior claims are caller-provided and unverified. Citation checks confirm submitted line ranges only. If delivery is uncertain, use review_status with the same verification request ID and backend.";
export const ReviewVerifyInputSchema = z.strictObject({
  bundle: ReviewInputSchema.describe("Use a fresh schema 3 (or legacy schema 2) code bundle with OpenAI or Anthropic and omit result_format."),
  prior: VerificationPriorSchema,
  prior_context_sha256: Sha256Schema,
}).superRefine((value, ctx) => {
  const { bundle, prior } = value;
  if (
    bundle.schema_version === 1 || bundle.task_kind !== "code" ||
    bundle.provider === "gemini" || bundle.result_format
  )
    ctx.addIssue({
      code: "custom",
      path: ["bundle"],
      message: "Verification requires a schema 2 or 3 OpenAI or Anthropic code bundle without result_format",
    });
  if (bundle.request_id === prior.request_id)
    ctx.addIssue({
      code: "custom",
      path: ["bundle", "request_id"],
      message: "Use a fresh verification request ID",
    });
  if (new Set(prior.findings.map(({ index }) => index)).size !== prior.findings.length)
    ctx.addIssue({
      code: "custom",
      path: ["prior", "findings"],
      message: "Prior finding indices must be unique",
    });
  if (new TextEncoder().encode(JSON.stringify(value)).byteLength > MAX_INPUT_BYTES)
    ctx.addIssue({ code: "custom", message: "Input exceeds byte limit" });
});

// Hash the parsed values as compact ECMAScript JSON in this exact order, encoded as UTF-8.
export function encodeVerificationContext(prior: VerificationPrior): string {
  return JSON.stringify({
    request_id: prior.request_id,
    result_sha256: prior.result_sha256,
    requirements_sha256: prior.requirements_sha256,
    findings: prior.findings.map(({ index, title, explanation }) => ({ index, title, explanation })),
  });
}

export function inputProvider(
  input: Pick<ReviewInput, "schema_version" | "provider">,
): Provider {
  if (input.schema_version === 1) return "openai";
  if (!input.provider || !ProviderSchema.safeParse(input.provider).success)
    throw new Error("Provider pin required");
  return input.provider;
}

export async function inputHash(
  input: Pick<
    ReviewInput,
    | "schema_version"
    | "task_kind"
    | "requirements"
    | "files"
    | "diff"
    | "result_format"
    | "gemini_background"
  > & { provider?: Provider; profile?: string; profile_pin?: ProfilePin },
): Promise<string> {
  const pin = input.schema_version === 3
    ? ProfilePinSchema.parse(input.profile_pin)
    : undefined;
  if (pin && input.profile === undefined) throw new Error("Profile ID required");
  const bytes = new TextEncoder().encode(
    JSON.stringify({
      schema_version: input.schema_version,
      ...(input.schema_version !== 1 ? { provider: inputProvider(input) } : {}),
      ...(pin ? {
        profile: input.profile,
        profile_pin: {
          revision: pin.revision,
          digest_version: pin.digest_version,
          digest: pin.digest,
        },
      } : {}),
      ...(input.gemini_background ? { gemini_background: true } : {}),
      task_kind: input.task_kind,
      requirements: input.requirements,
      files: input.files.map(({ path, start_line, content }) => ({
        path,
        start_line,
        content,
      })),
      diff: input.diff,
      ...(input.result_format
        ? {
            result_format: {
              version: input.result_format.version,
              criterion_ids: input.result_format.criterion_ids,
            },
          }
        : {}),
    }),
  );
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export function profileProvider(profile: { provider?: Provider }): Provider {
  const provider = profile.provider ?? "openai";
  if (!ProviderSchema.safeParse(provider).success)
    throw new Error("Invalid provider");
  return provider;
}

export interface Profile {
  provider?: Provider;
  model: string;
  reasoning?: string;
  maxOutputTokens: number;
  inputMicrousdPerMillion: number;
  outputMicrousdPerMillion: number;
  priceVersion: string;
}

const EvidenceSchema = z.strictObject({
  path: PathSchema,
  line: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  end_line: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
export type ReviewEvidence = z.infer<typeof EvidenceSchema>;
const FindingSchema = z.strictObject({
  severity: z.enum(["critical", "high", "medium", "low"]),
  title: z.string().min(1).max(1000),
  explanation: z.string().min(1).max(16_000),
  ...EvidenceSchema.shape,
  counterexample: z.string().min(1).max(16_000),
  remediation: z.string().min(1).max(16_000),
});
export const ReviewSchema = z.strictObject({
  summary: z.string().min(1).max(16_000),
  additional_evidence: z.array(z.string().max(8000)).max(40),
  findings: z.array(FindingSchema).max(100),
});
const VerificationAssessmentSchema = z.strictObject({
  index: PriorFindingIndex,
  status: z.enum(["not_present_in_current_evidence", "still_present", "insufficient_evidence"]),
  explanation: z.string().min(1).max(4000),
  evidence: z.array(EvidenceSchema).max(3),
});
export const VerificationSchema = z.strictObject({
  summary: z.string().min(1).max(4000),
  assessments: z.array(VerificationAssessmentSchema).max(20),
  new_findings: z.array(FindingSchema).max(10),
  additional_evidence: z.array(z.string().max(1000)).max(10),
});
export type VerificationResult = z.infer<typeof VerificationSchema>;
// Keep the requested provider schema strict; tolerate a missing citation array on receipt.
export const VerificationOutputSchema = VerificationSchema.extend({
  assessments: z.array(VerificationAssessmentSchema.extend({
    evidence: VerificationAssessmentSchema.shape.evidence.default([]),
  })).max(20),
});
export const ExtendedReviewSchema = ReviewSchema.extend({
  findings: z
    .array(
      FindingSchema.extend({
        requirement_refs: z.array(CriterionId).max(MAX_CRITERIA),
        reproduction: z
          .array(
            z.strictObject({
              kind: z.enum(["command", "test", "scenario"]),
              suggestion: z.string().min(1).max(400),
            }),
          )
          .max(1),
      }),
    )
    .max(100),
  requirement_coverage: z
    .array(
      z.strictObject({
        criterion_ref: CriterionId,
        status: z.enum(["assessed", "unassessed"]),
        evidence: z.array(EvidenceSchema).max(3),
      }),
    )
    .max(MAX_CRITERIA),
});
export type ExtendedReview = z.infer<typeof ExtendedReviewSchema>;
export type Review = z.infer<typeof ReviewSchema> | ExtendedReview;
export function reviewResponseSchema(input: ReviewInput) {
  return input.result_format ? ExtendedReviewSchema : ReviewSchema;
}
export function reviewMaterial(input: ReviewInput) {
  return {
    task_kind: input.task_kind,
    requirements: input.requirements,
    files: input.files,
    diff: input.diff,
    ...(input.result_format
      ? { criterion_ids: input.result_format.criterion_ids }
      : {}),
  };
}
export interface ReviewUsage {
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  reasoning_tokens?: number;
}
export type InvalidOutputReason =
  | "unexpected_output_item"
  | "invalid_message"
  | "unsupported_message_phase"
  | "invalid_content"
  | "unsupported_content"
  | "missing_final_output"
  | "multiple_final_outputs"
  | "invalid_json"
  | "schema_mismatch"
  | "ungrounded_finding"
  | "invalid_requirement_coverage"
  | "invalid_verification_assessment"
  | "usage_over_cap";
export type UnknownReason =
  | "review_execution_error"
  | "execution_aborted"
  | "execution_aborted_before_dispatch"
  | "request_invalid"
  | "provider_timeout"
  | "provider_transport_error"
  | "provider_response_read_error"
  | "provider_stream_error"
  | "background_submission_unconfirmed"
  | "provider_http_error"
  | "response_too_large"
  | "response_body_missing"
  | "response_invalid_json"
  | "response_invalid_encoding"
  | "response_invalid_shape"
  | "model_mismatch"
  | "usage_invalid"
  | "response_status_unhandled";
/** Gemini transport metadata. No response header or body value is stored here. */
export interface GeminiProviderDiagnostics {
  transport: "generate_content" | "stream_generate_content";
  phase: "before_request" | "awaiting_headers" | "reading_body" | "processing_response";
  headers_elapsed_ms?: number;
  first_body_elapsed_ms?: number;
  first_event_elapsed_ms?: number;
  end_elapsed_ms: number;
  response?: {
    http_status: number;
    server_family: "cloudflare" | "google" | "other" | "absent";
    content_type: "json" | "html" | "event_stream" | "other" | "absent";
    cf_ray_present: boolean;
  };
}
export interface ReviewOutcome {
  requested_provider?: Provider;
  status: "completed" | "refused" | "incomplete" | "invalid_output" | "unknown";
  review?: Review;
  verification?: VerificationResult;
  output_schema_version?: 2;
  response_id?: string;
  api_request_id?: string;
  requested_model: string;
  actual_model?: string;
  usage?: ReviewUsage;
  estimated_cost_microusd?: number;
  price_version: string;
  upstream_status?: number;
  upstream_error_code?: string;
  /** Bounded diagnostic code only; never contains source, review text, or paths. */
  invalid_output_reason?: InvalidOutputReason;
  /** Allowlisted metadata only; never include exception strings or response bodies. */
  unknown_reason?: UnknownReason;
  provider_elapsed_ms?: number;
  provider_diagnostics?: GeminiProviderDiagnostics;
}
