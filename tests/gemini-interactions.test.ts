import { expect, it, vi } from "vitest";
import type { Profile, ReviewInput } from "../src/contracts.js";
import { buildGeminiBody, normalizeGeminiResponse } from "../src/gemini.js";
import {
  buildCarbonInteractionBody,
  deleteCarbonInteraction,
  getCarbonInteraction,
  isCarbonInteractionId,
  submitCarbonInteraction,
} from "../src/gemini-interactions.js";

const key = "synthetic-carbon-interactions-key";
const id = "v1_synthetic-handle_01";
const endpoint = "https://generativelanguage.googleapis.com/v1/interactions";
const carbon: Profile = {
  provider: "gemini",
  model: "gemini-4-carbon",
  reasoning: "medium",
  maxOutputTokens: 16_384,
  inputMicrousdPerMillion: 4_000_000,
  outputMicrousdPerMillion: 20_000_000,
  priceVersion: "fixture",
};
const input: ReviewInput = {
  schema_version: 2,
  provider: "gemini",
  request_id: "synthetic-carbon-review",
  profile: "carbon-medium",
  input_sha256: "a".repeat(64),
  task_kind: "code",
  requirements: "Review the supplied source.",
  files: [
    { path: "sample.ts", content: "export const example = 1;", start_line: 1 },
  ],
  diff: "",
};
const usage = {
  total_input_tokens: 30,
  total_output_tokens: 15,
  total_thought_tokens: 8,
  total_cached_tokens: 2,
  total_tool_use_tokens: 0,
  total_tokens: 53,
};
const completed = {
  id,
  model: carbon.model,
  status: "completed",
  usage,
  steps: [
    {
      type: "thought",
      content: [{ type: "text", text: "hidden-thought-fixture" }],
    },
    {
      type: "model_output",
      content: [
        { type: "text", text: '{"summary":' },
        { type: "text", text: '"fixture"}' },
      ],
    },
  ],
};
const jsonFetch = (payload: unknown) =>
  vi.fn<typeof fetch>(async () => Response.json(payload));

it("maps the frozen review wire body to the stable Carbon background request", async () => {
  const original = buildGeminiBody(
    input,
    carbon,
    "system fixture",
    "frozen fixture",
  );
  const body = buildCarbonInteractionBody(original, carbon);
  expect(body).toEqual({
    model: "gemini-4-carbon",
    system_instruction: "system fixture",
    input: "frozen fixture",
    background: true,
    store: true,
    stream: false,
    generation_config: {
      thinking_level: "medium",
      thinking_summaries: "none",
      max_output_tokens: 16_384,
    },
    response_format: {
      type: "text",
      mime_type: "application/json",
      schema: original.generationConfig.responseJsonSchema,
    },
  });
  expect(() =>
    buildCarbonInteractionBody(original, { ...carbon, model: "gemini-4-neon" }),
  ).toThrow("UNSUPPORTED_CARBON_INTERACTION_PROFILE");
  expect(() =>
    buildCarbonInteractionBody(original, { ...carbon, reasoning: "low" }),
  ).toThrow("UNSUPPORTED_CARBON_INTERACTION_PROFILE");

  const serialized = JSON.stringify(body);
  const fetcher = jsonFetch({ id, status: "in_progress" });
  expect(await submitCarbonInteraction(key, serialized, fetcher)).toEqual({
    status: "accepted",
    id,
  });
  expect(fetcher).toHaveBeenCalledExactlyOnceWith(endpoint, {
    method: "POST",
    headers: {
      "x-goog-api-key": key,
      "Api-Revision": "2026-05-20",
      "Content-Type": "application/json",
    },
    body: serialized,
    signal: expect.any(AbortSignal),
    redirect: "manual",
  });
  expect(serialized).not.toContain(key);
});

it("reads one saved ID and maps visible and reasoning usage without exposing thought text or the handle", async () => {
  const fetcher = jsonFetch({
    ...completed,
    steps: [
      {
        type: "user_input",
        content: [{ type: "text", text: "private echoed input" }],
      },
      ...completed.steps,
    ],
  });
  const result = await getCarbonInteraction(key, id, fetcher);
  expect(fetcher).toHaveBeenCalledExactlyOnceWith(`${endpoint}/${id}`, {
    method: "GET",
    headers: { "x-goog-api-key": key, "Api-Revision": "2026-05-20" },
    signal: expect.any(AbortSignal),
    redirect: "manual",
  });
  expect(result.status).toBe("terminal");
  if (result.status !== "terminal")
    throw new Error("Expected a terminal result");
  expect(normalizeGeminiResponse(result.payload)).toMatchObject({
    status: "completed",
    model: carbon.model,
    usage: {
      input_tokens: 30,
      output_tokens: 23,
      total_tokens: 53,
      input_tokens_details: { cached_tokens: 2 },
      output_tokens_details: { reasoning_tokens: 8 },
    },
    output: [
      { content: [{ type: "output_text", text: '{"summary":"fixture"}' }] },
    ],
  });
  expect(JSON.stringify(result)).not.toMatch(
    /private echoed input|hidden-thought-fixture|synthetic-handle|synthetic-carbon-interactions-key/,
  );
});

it("separates in-progress results from incomplete output and discards truncated text", async () => {
  expect(
    await getCarbonInteraction(
      key,
      id,
      jsonFetch({ id, model: carbon.model, status: "in_progress" }),
    ),
  ).toEqual({ status: "pending" });
  expect(
    await getCarbonInteraction(
      key,
      id,
      jsonFetch({ id, model: "gemini-4-neon", status: "in_progress" }),
    ),
  ).toEqual({ status: "unavailable" });
  const result = await getCarbonInteraction(
    key,
    id,
    jsonFetch({ ...completed, status: "incomplete" }),
  );
  if (result.status !== "terminal")
    throw new Error("Expected a terminal result");
  expect(normalizeGeminiResponse(result.payload)).toMatchObject({
    status: "incomplete",
    usage: { output_tokens: 23 },
  });
  expect(JSON.stringify(result)).not.toContain("fixture");
});

it.each([
  ["missing usage", { ...completed, usage: undefined }],
  [
    "missing reasoning usage",
    { ...completed, usage: { ...usage, total_thought_tokens: undefined } },
  ],
  ["bad usage sum", { ...completed, usage: { ...usage, total_tokens: 54 } }],
  [
    "tool usage",
    { ...completed, usage: { ...usage, total_tool_use_tokens: 1 } },
  ],
  [
    "unsupported tier",
    { ...completed, usage: { ...usage, service_tier: "priority" } },
  ],
  ["missing output", { ...completed, steps: [] }],
  [
    "wrong output shape",
    {
      ...completed,
      steps: [
        { type: "model_output", content: [{ type: "image", data: "fixture" }] },
      ],
    },
  ],
  [
    "multiple output steps",
    { ...completed, steps: [completed.steps[1], completed.steps[1]] },
  ],
  ...["failed", "cancelled", "requires_action", "requires_continuation"].map(
    (status) => [status, { ...completed, status }] as const,
  ),
] as const)(
  "rejects terminal %s without exposing untrusted content or settling it as completed",
  async (_case, payload) => {
    const fetcher = jsonFetch(payload);
    expect(await getCarbonInteraction(key, id, fetcher)).toEqual({
      status: "terminal",
      payload: null,
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  },
);

it.each([
  { ...completed, model: "gemini-4-neon" },
  { ...completed, id: "v1_other-handle" },
  { ...completed, status: "new_status" },
])(
  "leaves an unrelated interaction or unknown provider state retryable",
  async (payload) => {
    expect(await getCarbonInteraction(key, id, jsonFetch(payload))).toEqual({
      status: "unavailable",
    });
  },
);

it("accepts omitted zero cached and tool-use counters when totals reconcile", async () => {
  const fetcher = jsonFetch({
    ...completed,
    usage: {
      ...usage,
      total_cached_tokens: undefined,
      total_tool_use_tokens: undefined,
    },
  });
  expect(await getCarbonInteraction(key, id, fetcher)).toMatchObject({
    status: "terminal",
    payload: {
      usageMetadata: { cachedContentTokenCount: 0, toolUsePromptTokenCount: 0 },
    },
  });
});

it("bounds Google identifiers to a single provider path segment", async () => {
  const fetcher = jsonFetch(completed);
  expect(isCarbonInteractionId(id)).toBe(true);
  for (const value of [
    null,
    "v1_",
    "v1_..",
    "v1_a\n",
    "v1_x%2Fmore",
    "https://other.test/",
    `v1_${"a".repeat(158)}`,
  ]) {
    expect(isCarbonInteractionId(value)).toBe(false);
    if (typeof value === "string") {
      expect(await getCarbonInteraction(key, value, fetcher)).toEqual({
        status: "unavailable",
      });
      expect(await deleteCarbonInteraction(key, value, fetcher)).toEqual({
        status: "unconfirmed",
      });
    }
  }
  expect(fetcher).not.toHaveBeenCalled();
});

it("returns bounded upstream status and consumes no error body or second attempt", async () => {
  const cancel = vi.fn();
  const failing = vi.fn<typeof fetch>(
    async () => new Response(new ReadableStream({ cancel }), { status: 524 }),
  );
  expect(await submitCarbonInteraction(key, "{}", failing)).toEqual({
    status: "unconfirmed",
    httpStatus: 524,
  });
  expect(await getCarbonInteraction(key, id, failing)).toEqual({
    status: "unavailable",
    httpStatus: 524,
  });
  expect(await deleteCarbonInteraction(key, id, failing)).toEqual({
    status: "unconfirmed",
    httpStatus: 524,
  });
  expect(failing).toHaveBeenCalledTimes(3);
  expect(cancel).toHaveBeenCalledTimes(3);
});

it("confirms an explicit delete on successful HTTP only", async () => {
  const fetcher = vi.fn<typeof fetch>(
    async () => new Response(null, { status: 204 }),
  );
  expect(await deleteCarbonInteraction(key, id, fetcher)).toEqual({
    status: "deleted",
  });
  expect(fetcher).toHaveBeenCalledExactlyOnceWith(`${endpoint}/${id}`, {
    method: "DELETE",
    headers: { "x-goog-api-key": key, "Api-Revision": "2026-05-20" },
    signal: expect.any(AbortSignal),
    redirect: "manual",
  });
  const absent = vi.fn<typeof fetch>(
    async () => new Response(null, { status: 404 }),
  );
  expect(await deleteCarbonInteraction(key, id, absent)).toEqual({
    status: "unconfirmed",
    httpStatus: 404,
  });
  expect(absent).toHaveBeenCalledTimes(1);
});

it("rejects malformed or oversized responses without retrying or exposing their bytes", async () => {
  for (const fetcher of [
    vi.fn<typeof fetch>(async () => new Response("not-json-fixture")),
    vi.fn<typeof fetch>(async () => new Response(new Uint8Array(1_000_001))),
    vi.fn<typeof fetch>(async () => {
      throw new Error(key);
    }),
    jsonFetch({ id: "v1_invalid/handle" }),
  ]) {
    expect(await submitCarbonInteraction(key, "{}", fetcher)).toEqual({
      status: "unconfirmed",
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  }
});

it("enforces a hard deadline on headers and streaming body reads", async () => {
  vi.useFakeTimers();
  try {
    const headersStall = vi.fn<typeof fetch>(() => new Promise(() => {}));
    const submit = submitCarbonInteraction(key, "{}", headersStall);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await submit).toEqual({ status: "unconfirmed" });
    expect(headersStall).toHaveBeenCalledTimes(1);
    expect(headersStall.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);

    const cancel = vi.fn();
    const bodyStall = vi.fn<typeof fetch>(
      async () => new Response(new ReadableStream({ cancel })),
    );
    const get = getCarbonInteraction(key, id, bodyStall);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await get).toEqual({ status: "unavailable" });
    expect(bodyStall).toHaveBeenCalledTimes(1);
    expect(bodyStall.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it("aborts a GET promptly even if fetch ignores cancellation and disposes its late body", async () => {
  const controller = new AbortController();
  const cancel = vi.fn();
  let respond!: (response: Response) => void;
  const fetcher = vi.fn<typeof fetch>(() => new Promise((resolve) => { respond = resolve; }));
  const pending = getCarbonInteraction(key, id, fetcher, controller.signal);
  controller.abort();
  expect(await pending).toEqual({ status: "unavailable" });
  expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  respond(new Response(new ReadableStream({ cancel })));
  await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  expect(fetcher).toHaveBeenCalledOnce();

  expect(await getCarbonInteraction(key, id, fetcher, controller.signal)).toEqual({ status: "unavailable" });
  expect(fetcher).toHaveBeenCalledOnce();
});

it("cancels a stalled GET body on caller abort", async () => {
  const controller = new AbortController();
  const cancel = vi.fn();
  const fetcher = vi.fn<typeof fetch>(async () => new Response(new ReadableStream({ cancel })));
  const pending = getCarbonInteraction(key, id, fetcher, controller.signal);
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
  controller.abort();
  expect(await pending).toEqual({ status: "unavailable" });
  await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
});
