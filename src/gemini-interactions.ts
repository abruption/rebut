import type { Profile } from "./contracts.js";
import {
  type buildGeminiBody,
  geminiReasoning,
  geminiUsage,
} from "./gemini.js";
import { readProviderText } from "./provider-response.js";

const endpoint = "https://generativelanguage.googleapis.com/v1/interactions";
const apiRevision = "2026-05-20";
const carbon = "gemini-4-carbon";
const requestTimeoutMs = 15_000;

export function buildCarbonInteractionBody(
  body: ReturnType<typeof buildGeminiBody>,
  profile: Profile,
) {
  if (
    profile.provider !== "gemini" ||
    profile.model !== carbon ||
    !geminiReasoning(profile.reasoning) ||
    body.generationConfig.thinkingConfig.thinkingLevel !==
      profile.reasoning.toUpperCase() ||
    body.generationConfig.maxOutputTokens !== profile.maxOutputTokens
  )
    throw new Error("UNSUPPORTED_CARBON_INTERACTION_PROFILE");
  return {
    model: carbon,
    system_instruction: body.systemInstruction.parts[0]!.text,
    input: body.contents[0]!.parts[0]!.text,
    background: true,
    store: true,
    stream: false,
    generation_config: {
      thinking_level: profile.reasoning,
      thinking_summaries: "none",
      max_output_tokens: profile.maxOutputTokens,
    },
    response_format: {
      type: "text",
      mime_type: "application/json",
      schema: body.generationConfig.responseJsonSchema,
    },
  } as const;
}

export function isCarbonInteractionId(value: unknown): value is string {
  return typeof value === "string" && /^v1_[A-Za-z0-9_-]{1,157}$/.test(value);
}

type InteractionRequestResult =
  { ok: true; payload: unknown } | { ok: false; httpStatus: number };

async function requestInteraction(
  apiKey: string,
  fetcher: typeof fetch,
  request:
    { method: "POST"; body: string } | { method: "GET" | "DELETE"; id: string },
  signal?: AbortSignal,
): Promise<InteractionRequestResult | undefined> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    if (signal?.aborted) return undefined;
    return await Promise.race([
      new Promise<undefined>((resolve) => {
        onAbort = () => {
          controller.abort();
          resolve(undefined);
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(onAbort, requestTimeoutMs);
      }),
      (async (): Promise<InteractionRequestResult | undefined> => {
        const response = await fetcher(
          "id" in request
            ? `${endpoint}/${encodeURIComponent(request.id)}`
            : endpoint,
          {
            method: request.method,
            headers: {
              "x-goog-api-key": apiKey,
              "Api-Revision": apiRevision,
              ...(request.method === "POST"
                ? { "Content-Type": "application/json" }
                : {}),
            },
            ...(request.method === "POST" ? { body: request.body } : {}),
            signal: controller.signal,
            redirect: "manual",
          },
        );
        if (
          controller.signal.aborted ||
          !response.ok ||
          request.method === "DELETE"
        ) {
          void response.body?.cancel().catch(() => {});
          if (controller.signal.aborted) return;
          return response.ok
            ? { ok: true, payload: undefined }
            : { ok: false, httpStatus: response.status };
        }
        const chunks: string[] = [];
        await readProviderText(response, controller.signal, (value) =>
          chunks.push(value),
        );
        return { ok: true, payload: JSON.parse(chunks.join("")) as unknown };
      })(),
    ]);
  } catch {
    // Network, decoding, and parse failures may include sensitive upstream details.
    return undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const tokenCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

export async function submitCarbonInteraction(
  apiKey: string,
  body: string,
  fetcher: typeof fetch = fetch,
): Promise<
  | { status: "accepted"; id: string }
  | { status: "unconfirmed"; httpStatus?: number }
> {
  const result = await requestInteraction(apiKey, fetcher, {
    method: "POST",
    body,
  });
  if (!result) return { status: "unconfirmed" };
  if (!result.ok)
    return { status: "unconfirmed", httpStatus: result.httpStatus };
  const { payload } = result;
  if (!record(payload) || !isCarbonInteractionId(payload.id))
    return { status: "unconfirmed" };
  return { status: "accepted", id: payload.id };
}

function terminalEnvelope(interaction: Record<string, unknown>): unknown {
  if (interaction.status !== "completed" && interaction.status !== "incomplete")
    return null;
  if (!record(interaction.usage)) return null;
  const {
    total_input_tokens,
    total_output_tokens,
    total_thought_tokens,
    total_cached_tokens = 0,
    total_tool_use_tokens = 0,
    total_tokens,
    service_tier,
  } = interaction.usage;
  if (
    !tokenCount(total_input_tokens) ||
    total_input_tokens === 0 ||
    !tokenCount(total_output_tokens) ||
    !tokenCount(total_thought_tokens) ||
    !tokenCount(total_cached_tokens) ||
    total_tool_use_tokens !== 0 ||
    !tokenCount(total_tokens)
  )
    return null;
  const usageMetadata = {
    promptTokenCount: total_input_tokens,
    candidatesTokenCount: total_output_tokens,
    thoughtsTokenCount: total_thought_tokens,
    cachedContentTokenCount: total_cached_tokens,
    toolUsePromptTokenCount: total_tool_use_tokens,
    totalTokenCount: total_tokens,
    serviceTier: service_tier,
  };
  if (!geminiUsage(usageMetadata)) return null;
  const envelope = { modelVersion: carbon, usageMetadata };
  if (interaction.status === "incomplete") {
    return { ...envelope, candidates: [{ finishReason: "MAX_TOKENS" }] };
  }
  if (!Array.isArray(interaction.steps) || total_output_tokens === 0)
    return null;
  let receivedInput = false;
  let output: unknown[] | undefined;
  for (const step of interaction.steps) {
    if (!record(step)) return null;
    // Stored interactions can echo the original user turn. It is never an
    // output or a source of citation evidence.
    if (step.type === "user_input") {
      if (receivedInput || output) return null;
      receivedInput = true;
      continue;
    }
    if (step.type === "thought") continue;
    if (step.type !== "model_output" || output || !Array.isArray(step.content))
      return null;
    output = step.content;
  }
  if (!output) return null;
  const parts: { text: string }[] = [];
  for (const item of output) {
    if (!record(item) || item.type !== "text" || typeof item.text !== "string")
      return null;
    parts.push({ text: item.text });
  }
  if (!parts.some(({ text }) => text.length > 0)) return null;
  return {
    ...envelope,
    candidates: [{ finishReason: "STOP", content: { role: "model", parts } }],
  };
}

export async function getCarbonInteraction(
  apiKey: string,
  id: string,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<
  | { status: "pending" }
  | { status: "unavailable"; httpStatus?: number }
  | { status: "terminal"; payload: unknown }
> {
  if (!isCarbonInteractionId(id)) return { status: "unavailable" };
  const result = await requestInteraction(
    apiKey, fetcher, { method: "GET", id }, signal,
  );
  if (!result) return { status: "unavailable" };
  if (!result.ok)
    return { status: "unavailable", httpStatus: result.httpStatus };
  const { payload } = result;
  if (!record(payload) || payload.id !== id || payload.model !== carbon)
    return { status: "unavailable" };
  if (payload.status === "in_progress") return { status: "pending" };
  if (payload.status === "completed" || payload.status === "incomplete")
    return { status: "terminal", payload: terminalEnvelope(payload) };
  if (
    payload.status === "failed" ||
    payload.status === "cancelled" ||
    payload.status === "requires_action" ||
    payload.status === "requires_continuation"
  )
    return { status: "terminal", payload: null };
  return { status: "unavailable" };
}

export async function deleteCarbonInteraction(
  apiKey: string,
  id: string,
  fetcher: typeof fetch = fetch,
): Promise<
  { status: "deleted" } | { status: "unconfirmed"; httpStatus?: number }
> {
  if (!isCarbonInteractionId(id)) return { status: "unconfirmed" };
  const result = await requestInteraction(apiKey, fetcher, {
    method: "DELETE",
    id,
  });
  if (!result) return { status: "unconfirmed" };
  return result.ok
    ? { status: "deleted" }
    : { status: "unconfirmed", httpStatus: result.httpStatus };
}
