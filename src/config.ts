import { z } from "zod";
import { ProviderSchema, type Profile } from "./contracts.js";
import type { Limits } from "./ledger.js";
import { geminiModel, geminiReasoning } from "./gemini.js";
const SafeInt = z.number().int().positive().max(1_000_000_000_000);
const DailySpend = z.number().int().nonnegative().max(1_000_000_000_000);
export const LOCAL_BUDGET_ENV = "REBUT_LOCAL_BUDGET_LIMITS";
const standardOutputLimit = 16_384;
const extendedOpenAIModels = new Set(["gpt-6.2-astra", "gpt-6.3-astra"]);
const extendedAnthropicModel = "claude-fable-5-2";
const supportsAnthropicReasoning = (reasoning: string | undefined) =>
  reasoning === undefined ||
  ["low", "medium", "high", "xhigh", "max"].includes(reasoning);
const outputLimitError = {
  path: ["maxOutputTokens"],
  message: "This model supports up to 16,384 output tokens in Rebut.",
};
const ProfileFieldsSchema = z
  .strictObject({
    provider: ProviderSchema.optional(),
    model: z.string().regex(/^[a-zA-Z0-9._:-]{1,100}$/),
    reasoning: z
      .string()
      .regex(/^[a-z][a-z0-9_-]{0,31}$/)
      .optional(),
    maxOutputTokens: SafeInt.max(50_000),
    inputMicrousdPerMillion: SafeInt,
    outputMicrousdPerMillion: SafeInt,
    priceVersion: z.string().min(1).max(100),
  });

export const ProfilePreflightSchema = ProfileFieldsSchema.refine(
  (p) =>
    p.maxOutputTokens <= standardOutputLimit ||
    extendedOpenAIModels.has(p.model) ||
    (p.model === extendedAnthropicModel && supportsAnthropicReasoning(p.reasoning)),
  outputLimitError,
);

export const StoredProfileSchema = ProfileFieldsSchema
  .refine(
    (p) =>
      p.provider !== "anthropic" || supportsAnthropicReasoning(p.reasoning),
    "Unsupported Anthropic effort",
  )
  .refine(
    (p) =>
      p.provider === "gemini" ||
      p.maxOutputTokens <= standardOutputLimit ||
      (p.provider === "anthropic"
        ? p.model === extendedAnthropicModel
        : extendedOpenAIModels.has(p.model)),
    outputLimitError,
  );

/** A stored Gemini profile stays readable if the current execution policy changes. */
export function canExecuteProfile(profile: Profile): boolean {
  if (profile.provider !== "gemini") return true;
  const rates = geminiModel(profile.model);
  return !!rates &&
    geminiReasoning(profile.reasoning) &&
    profile.maxOutputTokens <= standardOutputLimit &&
    profile.inputMicrousdPerMillion >= rates.inputMicrousdPerMillion &&
    profile.outputMicrousdPerMillion >= rates.outputMicrousdPerMillion;
}

export const ProfileSchema = StoredProfileSchema.refine(
  canExecuteProfile,
  "Gemini needs a supported model and thinking level, at most 16,384 output tokens, and rates at least as high as standard pricing.",
);
export const LimitsSchema = z
  .object({
    dailyMicrousd: DailySpend,
    monthlyMicrousd: SafeInt,
    requestMicrousd: SafeInt,
    maxConcurrent: SafeInt.max(10),
    dailyRequests: SafeInt.max(10000),
  })
  .strict();
const SpendOverridesSchema = LimitsSchema.pick({
  dailyMicrousd: true,
  monthlyMicrousd: true,
})
  .partial()
  .strict();
const WorkerBudgetOverridesSchema = SpendOverridesSchema.extend({
  requestMicrousd: z.union([z.literal(0), LimitsSchema.shape.requestMicrousd]),
  dailyRequests: z.union([z.literal(0), LimitsSchema.shape.dailyRequests]),
}).partial().strict();
const ConfigSchema = z
  .object({
    profiles: z.record(
      z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
      StoredProfileSchema,
    ),
    limits: LimitsSchema,
    hostname: z.string().min(1).max(253),
  })
  .strict();
export interface Config {
  profiles: Record<string, Profile>;
  limits: Limits;
  hostname: string;
}
export function parseConfig(value: string, workerBudgetOverrides?: string): Config {
  const config = ConfigSchema.parse(JSON.parse(value));
  if (workerBudgetOverrides !== undefined) {
    const overrides = WorkerBudgetOverridesSchema.parse(JSON.parse(workerBudgetOverrides));
    config.limits = { ...config.limits, ...overrides };
  }
  return config;
}

export function applySpendOverrides(limits: Limits, value: string): Limits {
  const overrides = SpendOverridesSchema.parse(JSON.parse(value));
  return { ...limits, ...overrides };
}
