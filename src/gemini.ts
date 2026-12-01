import { z } from "zod";
import {
  reviewResponseSchema,
  type Profile,
  type ReviewInput,
} from "./contracts.js";

const models = new Map([
  [
    "gemini-4-hydrogen",
    { inputMicrousdPerMillion: 1_500_000, outputMicrousdPerMillion: 7_500_000 },
  ],
  [
    "gemini-4-neon",
    {
      inputMicrousdPerMillion: 3_000_000,
      outputMicrousdPerMillion: 15_000_000,
    },
  ],
  [
    "gemini-4-carbon",
    {
      // Standard rates effective December 1, 2026, after the launch discount.
      inputMicrousdPerMillion: 4_000_000,
      outputMicrousdPerMillion: 20_000_000,
    },
  ],
]);
const thinkingLevels = ["low", "medium", "high"] as const;
export const geminiModel = (model: string) => models.get(model);
export const geminiReasoning = (
  value: string | undefined,
): value is (typeof thinkingLevels)[number] =>
  thinkingLevels.some((level) => level === value);
export const geminiProfilePolicy = { models: [...models], thinkingLevels };

export function geminiModelUrl(model: string): string {
  if (!geminiModel(model)) throw Error("UNSUPPORTED_GEMINI_MODEL");
  return `https://generativelanguage.googleapis.com/v1beta/models/${model}`;
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Gemini receives structural constraints. Rebut still checks all bounds and citations. */
function schema(value: unknown): Record<string, unknown> {
  if (!record(value) || typeof value.type !== "string" || "$ref" in value)
    throw Error("UNSUPPORTED_REVIEW_SCHEMA");
  const {
    type,
    required,
    additionalProperties,
    enum: choices,
    description,
  } = value;
  return {
    type,
    required,
    additionalProperties,
    enum: choices,
    description,
    ...(record(value.properties)
      ? {
          properties: Object.fromEntries(
            Object.entries(value.properties).map(([name, child]) => [
              name,
              schema(child),
            ]),
          ),
        }
      : {}),
    ...(value.items === undefined ? {} : { items: schema(value.items) }),
  };
}

export function buildGeminiBody(
  input: ReviewInput,
  profile: Profile,
  instructions: string,
  material: string,
) {
  if (!geminiModel(profile.model) || !geminiReasoning(profile.reasoning))
    throw Error("UNSUPPORTED_GEMINI_PROFILE");
  return {
    systemInstruction: { parts: [{ text: instructions }] },
    contents: [{ role: "user", parts: [{ text: material }] }],
    generationConfig: {
      maxOutputTokens: profile.maxOutputTokens,
      thinkingConfig: { thinkingLevel: profile.reasoning.toUpperCase() },
      responseMimeType: "application/json",
      responseJsonSchema: schema(
        z.toJSONSchema(reviewResponseSchema(input), { target: "draft-7" }),
      ),
    },
  };
}

const tokenCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;
const standardTiers = new Set([
  "standard",
  "STANDARD",
  "SERVICE_TIER_STANDARD",
]);

export function geminiUsage(value: unknown) {
  if (!record(value)) return;
  const input = value.promptTokenCount;
  const visible = value.candidatesTokenCount ?? 0;
  const reasoning = value.thoughtsTokenCount ?? 0;
  const cached = value.cachedContentTokenCount ?? 0;
  const tier = value.serviceTier;
  if (
    !tokenCount(input) ||
    !tokenCount(visible) ||
    !tokenCount(reasoning) ||
    !tokenCount(cached) ||
    cached > input ||
    (value.toolUsePromptTokenCount ?? 0) !== 0 ||
    (tier !== undefined &&
      (typeof tier !== "string" || !standardTiers.has(tier)))
  )
    return;
  const output = visible + reasoning;
  if (
    !Number.isSafeInteger(input + output) ||
    value.totalTokenCount !== input + output
  )
    return;
  return {
    input_tokens: input,
    output_tokens: output,
    total_tokens: input + output,
    input_tokens_details: { cached_tokens: cached },
    output_tokens_details: { reasoning_tokens: reasoning },
  };
}

const refused = new Set([
  "SAFETY",
  "RECITATION",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "SPII",
  "MODEL_ARMOR",
]);
const promptBlocks = new Set([
  "SAFETY",
  "OTHER",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "IMAGE_SAFETY",
]);
const contentKeys = new Set(["text", "thought", "thoughtSignature"]);

/** Convert the Google envelope into the shared validator's internal representation. */
export function normalizeGeminiResponse(raw: unknown) {
  if (!record(raw)) return { __gemini_shape_invalid: true };
  const base = {
    id: raw.responseId,
    model: raw.modelVersion,
    usage: geminiUsage(raw.usageMetadata),
    __gemini_reasoning_reported:
      record(raw.usageMetadata) &&
      tokenCount(raw.usageMetadata.thoughtsTokenCount),
  };
  const candidates = raw.candidates;
  let content: { type: string; text?: string }[];
  const feedback = raw.promptFeedback;
  if (feedback !== undefined && !record(feedback))
    return { ...base, __gemini_shape_invalid: true };
  const block = feedback?.blockReason;
  if (block !== undefined && typeof block !== "string")
    return { ...base, __gemini_shape_invalid: true };
  if (typeof block === "string" && block !== "BLOCK_REASON_UNSPECIFIED") {
    if (
      !promptBlocks.has(block) ||
      (candidates !== undefined &&
        (!Array.isArray(candidates) || candidates.length !== 0))
    )
      return { ...base, __gemini_shape_invalid: true };
    if (base.usage && base.usage.output_tokens !== 0)
      return { ...base, usage: undefined };
    content = [{ type: "refusal" }];
  } else {
    if (
      !Array.isArray(candidates) ||
      candidates.length !== 1 ||
      !record(candidates[0])
    )
      return { ...base, __gemini_shape_invalid: true };
    const candidate = candidates[0];
    const parts = record(candidate.content)
      ? candidate.content.parts
      : undefined;
    if (
      base.usage?.input_tokens === 0 ||
      (Array.isArray(parts) &&
        parts.some(
          (part) =>
            record(part) &&
            part.thought === true &&
            typeof part.text === "string" &&
            part.text.length > 0,
        ) &&
        !base.usage?.output_tokens_details.reasoning_tokens)
    )
      return { ...base, usage: undefined };
    if (candidate.finishReason === "MAX_TOKENS")
      return { ...base, status: "incomplete" };
    if (
      typeof candidate.finishReason === "string" &&
      refused.has(candidate.finishReason)
    ) {
      content = [{ type: "refusal" }];
    } else {
      if (candidate.finishReason !== "STOP")
        return { ...base, status: "unhandled" };
      if (
        !record(candidate.content) ||
        candidate.content.role !== "model" ||
        !Array.isArray(candidate.content.parts)
      )
        return { ...base, __gemini_shape_invalid: true };
      const text: string[] = [];
      for (const part of candidate.content.parts) {
        if (
          !record(part) ||
          Object.keys(part).some((key) => !contentKeys.has(key)) ||
          (part.thought !== undefined && typeof part.thought !== "boolean")
        )
          return { ...base, __gemini_shape_invalid: true };
        if (part.thought === true) continue;
        if (typeof part.text !== "string")
          return { ...base, __gemini_shape_invalid: true };
        text.push(part.text);
      }
      const joined = text.join("");
      if (
        joined &&
        (!record(raw.usageMetadata) ||
          !tokenCount(raw.usageMetadata.candidatesTokenCount) ||
          raw.usageMetadata.candidatesTokenCount === 0)
      )
        return { ...base, usage: undefined };
      content = joined ? [{ type: "output_text", text: joined }] : [];
    }
  }
  return {
    ...base,
    status: "completed",
    output: [
      {
        type: "message",
        role: "assistant",
        status: "completed",
        phase: "final_answer",
        content,
      },
    ],
  };
}

const errorCodes = new Set([
  "INVALID_ARGUMENT",
  "UNAUTHENTICATED",
  "PERMISSION_DENIED",
  "NOT_FOUND",
  "FAILED_PRECONDITION",
  "RESOURCE_EXHAUSTED",
  "INTERNAL",
  "UNAVAILABLE",
  "DEADLINE_EXCEEDED",
]);
export const geminiErrorCode = (value: unknown): string | undefined =>
  typeof value === "string" && errorCodes.has(value) ? value : undefined;
