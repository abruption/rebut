import { expect, it, vi } from "vitest";
import { ProfileSchema } from "../src/config.js";
import { providerDiagnostic } from "../src/client/provider.js";
import { PROVIDER_TIMEOUT_MS } from "../src/timeouts.js";
import { inputHash, type Profile, type ReviewInput } from "../src/contracts.js";
import {
  buildReviewBody,
  estimateReservation,
  runReview,
} from "../src/review.js";

const profile: Profile = {
  provider: "gemini",
  model: "gemini-4-neon",
  reasoning: "low",
  maxOutputTokens: 1024,
  inputMicrousdPerMillion: 3_000_000,
  outputMicrousdPerMillion: 15_000_000,
  priceVersion: "test-rates",
};
const carbonProfile: Profile = {
  ...profile,
  model: "gemini-4-carbon",
  reasoning: "medium",
  inputMicrousdPerMillion: 4_000_000,
  outputMicrousdPerMillion: 20_000_000,
};
const key = "synthetic-gemini-api-key-for-tests-000";
const input: ReviewInput = {
  schema_version: 2,
  provider: "gemini",
  request_id: "gemini-fixture",
  profile: "gemini-neon",
  input_sha256: "a".repeat(64),
  task_kind: "code",
  requirements: "AC-1: Preserve inputs.",
  files: [
    {
      path: "packet.md",
      start_line: 1,
      content: "Label: original.ts:42\n42 | return [];\n",
    },
  ],
  diff: "",
};
const finding = {
  path: "packet.md",
  line: 2,
  end_line: 2,
  severity: "medium",
  title: "Entries discarded",
  explanation: "It always returns an empty array.",
  counterexample: "A nonempty array becomes empty.",
  remediation: "Return the entries.",
};
const review = {
  summary: "Entries are lost.",
  findings: [finding],
  additional_evidence: [],
};
const usageMetadata = {
  promptTokenCount: 300,
  cachedContentTokenCount: 50,
  candidatesTokenCount: 80,
  thoughtsTokenCount: 20,
  totalTokenCount: 400,
};
function googleResponse(output: unknown = review, model = profile.model) {
  return {
    modelVersion: model,
    responseId: "fixture-gemini",
    usageMetadata,
    candidates: [
      {
        finishReason: "STOP",
        content: {
          role: "model",
          parts: [
            {
              text: "hidden fixture reasoning",
              thought: true,
              thoughtSignature: "opaque",
            },
            { text: JSON.stringify(output) },
          ],
        },
      },
    ],
  };
}
const mock = (payload: unknown, status = 200) =>
  vi
    .fn<typeof fetch>()
    .mockImplementation(async () => Response.json(payload, { status }));

function sseFrame(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\r\n\r\n`;
}

function streamMock(frames: unknown[]) {
  return vi.fn<typeof fetch>(async () => new Response(frames.map(sseFrame).join(""), {
    headers: { "content-type": "text/event-stream" },
  }));
}

it("times Carbon headers and the first nonempty bytes of a 524 response without leaking their values", async () => {
  let now = 1_000;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const encoder = new TextEncoder();
  const chunks = [
    new Uint8Array(0),
    encoder.encode("<html>synthetic-origin-error-body</html>"),
  ];
  const fetcher = vi.fn<typeof fetch>(async () => {
    now += 125_000;
    return new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        now += 3;
        const chunk = chunks.shift();
        if (chunk) controller.enqueue(chunk);
        else controller.close();
      },
    }, { highWaterMark: 0 }), {
      status: 524,
      headers: {
        server: "Cloudflare",
        "content-type": "text/html; charset=UTF-8",
        "cf-ray": "synthetic-ray-value",
        "x-private": "synthetic-private-header",
      },
    });
  });
  try {
    const result = await runReview(input, carbonProfile, key, fetcher);
    expect(result).toMatchObject({
      status: "unknown", unknown_reason: "provider_http_error", upstream_status: 524,
    });
    expect(result.provider_diagnostics).toEqual({
      transport: "stream_generate_content",
      phase: "processing_response",
      headers_elapsed_ms: 125_000,
      first_body_elapsed_ms: 125_006,
      end_elapsed_ms: 125_009,
      response: {
        http_status: 524, server_family: "cloudflare", content_type: "html", cf_ray_present: true,
      },
    });
    expect(JSON.stringify(result)).not.toMatch(
      /synthetic-origin-error-body|synthetic-ray-value|synthetic-private-header/,
    );
    expect(result.usage).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(1);
  } finally {
    clock.mockRestore();
  }
});

it("omits unobserved milestones before headers and from an empty body", async () => {
  let sendResponse!: (response: Response) => void;
  const lateResponse = new Promise<Response>((resolve) => { sendResponse = resolve; });
  const controller = new AbortController();
  const fetcher = vi.fn<typeof fetch>(() => lateResponse);
  const pending = runReview(input, profile, key, fetcher, controller.signal);
  controller.abort();
  const aborted = await pending;
  const diagnostics = {
    transport: "generate_content",
    phase: "awaiting_headers",
    end_elapsed_ms: expect.any(Number),
  };
  expect(aborted.unknown_reason).toBe("execution_aborted");
  expect(aborted.provider_diagnostics).toEqual(diagnostics);
  const body = new ReadableStream();
  sendResponse(new Response(body, { status: 524 }));
  await lateResponse;
  expect(aborted.provider_diagnostics).toEqual(diagnostics);
  expect(aborted.upstream_status).toBeUndefined();
  expect(fetcher).toHaveBeenCalledTimes(1);

  const empty = await runReview(input, profile, key, async () => new Response(null, {
    status: 200,
    headers: { server: "synthetic-private-server" },
  }));
  expect(empty.unknown_reason).toBe("response_body_missing");
  expect(empty.provider_diagnostics).toEqual({
    transport: "generate_content",
    phase: "reading_body",
    headers_elapsed_ms: expect.any(Number),
    end_elapsed_ms: expect.any(Number),
    response: {
      http_status: 200, server_family: "other", content_type: "absent", cf_ray_present: false,
    },
  });
});

it("preserves observed response headers when the shared deadline expires before body data", async () => {
  vi.useFakeTimers();
  try {
    const cancel = vi.fn();
    const fetcher = vi.fn<typeof fetch>(async () => new Response(new ReadableStream({ cancel }), {
      status: 524,
      headers: { "content-type": "text/html" },
    }));
    const pending = runReview(input, carbonProfile, key, fetcher);
    await vi.advanceTimersByTimeAsync(PROVIDER_TIMEOUT_MS);
    const result = await pending;
    expect(result).toMatchObject({
      status: "unknown",
      unknown_reason: "provider_timeout",
      upstream_status: 524,
      provider_diagnostics: {
        phase: "reading_body",
        headers_elapsed_ms: expect.any(Number),
        end_elapsed_ms: expect.any(Number),
        response: { http_status: 524, content_type: "html" },
      },
    });
    expect(result.provider_diagnostics).not.toHaveProperty("first_body_elapsed_ms");
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["completed", "incomplete", "invalid_output"] as const)(
  "retains Gemini timings and response classification for %s",
  async (status) => {
    const payload = googleResponse(status === "invalid_output" ? { malformed: true } : review);
    if (status === "incomplete") payload.candidates[0]!.finishReason = "MAX_TOKENS";
    const result = await runReview(input, profile, key, async () => Response.json(payload, {
      headers: { server: "ESF" },
    }));
    expect(result.status).toBe(status);
    expect(result.provider_diagnostics).toMatchObject({
      transport: "generate_content",
      phase: "processing_response",
      response: {
        http_status: 200, server_family: "google", content_type: "json", cf_ray_present: false,
      },
    });
    const timings = result.provider_diagnostics!;
    expect(timings.headers_elapsed_ms).toBeGreaterThanOrEqual(0);
    expect(timings.first_body_elapsed_ms).toBeGreaterThanOrEqual(timings.headers_elapsed_ms!);
    expect(timings.end_elapsed_ms).toBeGreaterThanOrEqual(timings.first_body_elapsed_ms!);
  },
);

it.each([
  {
    id: "gemini-neon",
    selectedProfile: profile,
    extended: false,
    level: "LOW",
    cost: 2400,
  },
  {
    id: "gemini-neon",
    selectedProfile: profile,
    extended: true,
    level: "LOW",
    cost: 2400,
  },
  {
    id: "gemini-carbon",
    selectedProfile: carbonProfile,
    extended: false,
    level: "MEDIUM",
    cost: 3200,
  },
  {
    id: "gemini-carbon",
    selectedProfile: carbonProfile,
    extended: true,
    level: "MEDIUM",
    cost: 3200,
  },
])(
  "validates provider wire, review format and citations ($id, v2=$extended)",
  async ({ id, selectedProfile, extended, level, cost }) => {
    const selected: ReviewInput = {
      ...input,
      profile: id,
      ...(extended
        ? { result_format: { version: 2, criterion_ids: ["AC-1"] } }
        : {}),
    };
    const output = extended
      ? {
          ...review,
          findings: [
            { ...finding, requirement_refs: ["AC-1"], reproduction: [] },
          ],
          requirement_coverage: [
            { criterion_ref: "AC-1", status: "assessed", evidence: [] },
          ],
        }
      : review;
    const payload = googleResponse(output, selectedProfile.model);
    const fetcher = selectedProfile.model === carbonProfile.model
      ? streamMock([payload])
      : mock(payload);
    const result = await runReview(selected, selectedProfile, key, fetcher);
    expect(result).toMatchObject({
      status: "completed",
      requested_provider: "gemini",
      actual_model: selectedProfile.model,
      usage: {
        input_tokens: 300,
        output_tokens: 100,
        cached_tokens: 50,
        reasoning_tokens: 20,
      },
      estimated_cost_microusd: cost,
      review: output,
    });
    const [url, init] = fetcher.mock.calls[0]!;
    const headers = new Headers(init?.headers);
    expect(url).toBe(
      `https://generativelanguage.googleapis.com/v1beta/models/${selectedProfile.model}` +
        (selectedProfile.model === carbonProfile.model
          ? ":streamGenerateContent?alt=sse"
          : ":generateContent"),
    );
    expect(headers.get("x-goog-api-key")).toBe(key);
    expect(headers.get("authorization")).toBeNull();
    expect(init?.redirect).toBe("manual");
    const body = JSON.parse(String(init?.body));
    expect(body).toEqual(buildReviewBody(selected, selectedProfile));
    expect(body.generationConfig).toMatchObject({
      maxOutputTokens: 1024,
      thinkingConfig: { thinkingLevel: level },
      responseMimeType: "application/json",
      responseJsonSchema: { type: "object", additionalProperties: false },
    });
    expect(
      body.generationConfig.responseJsonSchema.properties.findings.items
        .properties.line,
    ).toEqual({ type: "integer" });
    expect(body.tools).toBeUndefined();
    expect(JSON.parse(body.contents[0].parts[0].text).citation_ranges).toEqual([
      { path: "packet.md", ranges: [[1, 2]] },
    ]);
    expect(String(init?.body)).not.toContain(key);
    expect(JSON.stringify(result)).not.toMatch(/hidden fixture|opaque/);
    expect(await inputHash(input)).not.toBe(
      await inputHash({ ...input, provider: "openai" }),
    );
  },
);

it("requires supported Gemini profiles with conservative standard rate floors", () => {
  expect(ProfileSchema.safeParse(profile).success).toBe(true);
  expect(ProfileSchema.safeParse(carbonProfile).success).toBe(true);
  for (const value of [
    { model: "unrecognized-gemini-model" },
    { model: "gemini-4-neon/alternate" },
    { reasoning: "max" },
    { reasoning: undefined },
    { inputMicrousdPerMillion: 2_999_999 },
    { outputMicrousdPerMillion: 14_999_999 },
    { maxOutputTokens: 16_385 },
  ])
    expect(ProfileSchema.safeParse({ ...profile, ...value }).success).toBe(
      false,
    );
  expect(ProfileSchema.safeParse({
    ...carbonProfile,
    inputMicrousdPerMillion: 3_999_999,
  }).success).toBe(false);
  expect(ProfileSchema.safeParse({
    ...carbonProfile,
    outputMicrousdPerMillion: 19_999_999,
  }).success).toBe(false);
  const carbonInput = { ...input, profile: "gemini-carbon" };
  const carbonBody = JSON.stringify(buildReviewBody(carbonInput, carbonProfile));
  expect(estimateReservation(carbonInput, carbonProfile, carbonBody)).toBe(
    (Buffer.byteLength(carbonBody) + 4096) * 4 + 1024 * 20,
  );
  expect(() =>
    buildReviewBody({ ...input, provider: "anthropic" }, profile),
  ).toThrow("PROVIDER_MISMATCH");
});

it("rejects out-of-bundle evidence and preserves truncated and blocked states", async () => {
  const invalid = await runReview(
    input,
    profile,
    key,
    mock(
      googleResponse({
        ...review,
        findings: [{ ...finding, path: "original.ts" }],
      }),
    ),
  );
  expect(invalid).toMatchObject({
    status: "invalid_output",
    invalid_output_reason: "ungrounded_finding",
  });
  for (const [finishReason, status] of [
    ["MAX_TOKENS", "incomplete"],
    ["SAFETY", "refused"],
  ] as const) {
    const got = await runReview(
      input,
      profile,
      key,
      mock({ ...googleResponse(), candidates: [{ finishReason }] }),
    );
    expect(got.status).toBe(status);
    expect(got.review).toBeUndefined();
  }
  expect(
    await runReview(
      input,
      profile,
      key,
      mock({
        modelVersion: profile.model,
        usageMetadata: { promptTokenCount: 300, totalTokenCount: 300 },
        promptFeedback: { blockReason: "SAFETY" },
      }),
    ),
  ).toMatchObject({ status: "refused", usage: { output_tokens: 0 } });
});

it("keeps unusable responses uncertain and exposes only bounded metadata", async () => {
  for (const variant of [
    undefined,
    { ...usageMetadata, totalTokenCount: 1 },
    { ...usageMetadata, toolUsePromptTokenCount: 1 },
    { ...usageMetadata, cachedContentTokenCount: 301 },
    { ...usageMetadata, serviceTier: "priority" },
  ]) {
    const result = await runReview(
      input,
      profile,
      key,
      mock({ ...googleResponse(), usageMetadata: variant }),
    );
    expect(result).toMatchObject({
      status: "unknown",
      unknown_reason: "usage_invalid",
    });
    expect(result.estimated_cost_microusd).toBeUndefined();
  }
  const wrong = await runReview(
    input,
    profile,
    key,
    mock({ ...googleResponse(), modelVersion: "gemini-4-neon-preview" }),
  );
  expect(wrong).toMatchObject({
    status: "unknown",
    unknown_reason: "model_mismatch",
  });
  for (const [status, code] of [
    [403, "PERMISSION_DENIED"],
    [429, "RESOURCE_EXHAUSTED"],
    [503, "UNAVAILABLE"],
  ] as const) {
    const fetcher = mock({ error: { status: code, message: key } }, status);
    const error = await runReview(input, profile, key, fetcher);
    expect(error).toMatchObject({
      status: "unknown",
      unknown_reason: "provider_http_error",
      upstream_status: status,
      upstream_error_code: code,
    });
    expect(JSON.stringify(error)).not.toContain(key);
    expect(fetcher).toHaveBeenCalledTimes(1);
  }
});

it("rejects zero-input telemetry and any explicit thought text without its token count", async () => {
  const original = googleResponse();
  const zeroInput = {
    ...usageMetadata,
    promptTokenCount: 0,
    cachedContentTokenCount: 0,
    totalTokenCount: 100,
  };
  for (const finishReason of ["STOP", "MAX_TOKENS", "SAFETY"]) {
    for (const variant of [
      zeroInput,
      { ...usageMetadata, thoughtsTokenCount: undefined, totalTokenCount: 380 },
      { ...usageMetadata, thoughtsTokenCount: 0, totalTokenCount: 380 },
    ]) {
      const result = await runReview(
        input,
        profile,
        key,
        mock({
          ...original,
          candidates: [{ ...original.candidates[0], finishReason }],
          usageMetadata: variant,
        }),
      );
      expect(result).toMatchObject({
        status: "unknown",
        unknown_reason: "usage_invalid",
      });
      expect(result.estimated_cost_microusd).toBeUndefined();
      expect(result.review).toBeUndefined();
    }
  }
  // An explicit prompt block with no candidate can legitimately use zero tokens.
  expect(
    await runReview(
      input,
      profile,
      key,
      mock({
        modelVersion: profile.model,
        promptFeedback: { blockReason: "SAFETY" },
        usageMetadata: { promptTokenCount: 0, totalTokenCount: 0 },
      }),
    ),
  ).toMatchObject({ status: "refused", estimated_cost_microusd: 0 });
  const contradictory = await runReview(
    input,
    profile,
    key,
    mock({
      modelVersion: profile.model,
      promptFeedback: { blockReason: "SAFETY" },
      usageMetadata: {
        promptTokenCount: 300,
        candidatesTokenCount: 1,
        totalTokenCount: 301,
      },
    }),
  );
  expect(contradictory).toMatchObject({
    status: "unknown",
    unknown_reason: "usage_invalid",
  });
  expect(contradictory.estimated_cost_microusd).toBeUndefined();
  const candidate = original.candidates[0]!;
  const emptyThought = await runReview(
    input,
    profile,
    key,
    mock({
      ...original,
      usageMetadata: {
        ...usageMetadata,
        thoughtsTokenCount: undefined,
        totalTokenCount: 380,
      },
      candidates: [
        {
          ...candidate,
          content: {
            role: "model",
            parts: [{ thought: true, text: "" }, candidate.content.parts[1]],
          },
        },
      ],
    }),
  );
  expect(emptyThought).toMatchObject({
    status: "completed",
    usage: { output_tokens: 80 },
  });
});

it.each([null, "bad-feedback", { blockReason: 42 }])(
  "keeps a malformed prompt feedback envelope uncertain (%j)",
  async (promptFeedback) => {
    const result = await runReview(
      input,
      profile,
      key,
      mock({ ...googleResponse(), promptFeedback }),
    );
    expect(result).toMatchObject({
      status: "unknown",
      unknown_reason: "response_invalid_shape",
    });
    expect(result.review).toBeUndefined();
  },
);

it("settles verified terminal overages without a review while keeping other responses uncertain", async () => {
  const original = googleResponse();
  const over = {
    ...original,
    usageMetadata: {
      ...usageMetadata,
      candidatesTokenCount: 4000,
      totalTokenCount: 4320,
    },
  };
  for (const finishReason of ["STOP", "MAX_TOKENS", "SAFETY"]) {
    const result = await runReview(
      input,
      profile,
      key,
      mock({
        ...over,
        candidates: [{ ...original.candidates[0], finishReason }],
      }),
    );
    expect(result).toMatchObject({
      status: "invalid_output",
      invalid_output_reason: "usage_over_cap",
      estimated_cost_microusd: 61_200,
    });
    expect(result.estimated_cost_microusd).toBeGreaterThan(
      estimateReservation(input, profile),
    );
    expect(result.review).toBeUndefined();
  }
  const inputOverage = await runReview(
    input,
    profile,
    key,
    mock({
      ...original,
      usageMetadata: {
        ...usageMetadata,
        promptTokenCount: 100_000,
        totalTokenCount: 100_100,
      },
    }),
  );
  expect(inputOverage).toMatchObject({
    status: "invalid_output",
    invalid_output_reason: "usage_over_cap",
    estimated_cost_microusd: 301_500,
  });
  for (const [variant, reason] of [
    [
      { ...over, promptFeedback: { blockReason: 42 } },
      "response_invalid_shape",
    ],
    [
      { ...over, candidates: [{ finishReason: "OTHER" }] },
      "response_status_unhandled",
    ],
  ] as const) {
    const result = await runReview(input, profile, key, mock(variant));
    expect(result).toMatchObject({ status: "unknown", unknown_reason: reason });
    expect(result.estimated_cost_microusd).toBeUndefined();
    expect(result.review).toBeUndefined();
  }
});

it("checks Gemini metadata via GET without making a generation request", async () => {
  const fetcher = mock({ name: "models/gemini-4-neon" });
  expect(await providerDiagnostic(profile, key, fetcher)).toMatchObject({
    status: "metadata_reachable",
  });
  const [url, init] = fetcher.mock.calls[0]!;
  expect(url).toBe(
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon",
  );
  expect(init?.method).toBe("GET");
  expect(new Headers(init?.headers).get("x-goog-api-key")).toBe(key);
});

it("leaves a timed-out Gemini dispatch uncertain and makes one attempt", async () => {
  vi.useFakeTimers();
  try {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(() => new Promise(() => {}));
    const pending = runReview(input, profile, key, fetcher);
    await vi.advanceTimersByTimeAsync(PROVIDER_TIMEOUT_MS);
    expect(await pending).toMatchObject({
      status: "unknown",
      unknown_reason: "provider_timeout",
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it("assembles Carbon SSE across CRLF and UTF-8 chunks while excluding thoughts", async () => {
  const output = { ...review, summary: "항목이 사라집니다." };
  const text = JSON.stringify(output);
  const frames = [
    { modelVersion: carbonProfile.model, candidates: [{ index: 0, content: { role: "model", parts: [{ text: "private thought", thought: true }] } }] },
    { modelVersion: carbonProfile.model, candidates: [{ index: 0, content: { role: "model", parts: [{ text: text.slice(0, 15) }] } }] },
    { modelVersion: carbonProfile.model, candidates: [{ index: 0, content: { role: "model", parts: [{ text: text.slice(15) }] }, finishReason: "STOP" }], usageMetadata },
  ];
  const bytes = new TextEncoder().encode(frames.map(sseFrame).join(""));
  const fetcher = vi.fn<typeof fetch>(async () => new Response(new ReadableStream({
    start(controller) {
      // One-byte chunks split all multibyte characters and every CRLF boundary.
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } }));
  const result = await runReview(input, carbonProfile, key, fetcher);
  expect(result).toMatchObject({ status: "completed", actual_model: carbonProfile.model, review: output,
    usage: { input_tokens: 300, output_tokens: 100, reasoning_tokens: 20 },
    provider_diagnostics: { transport: "stream_generate_content", first_event_elapsed_ms: expect.any(Number) },
  });
  expect(JSON.stringify(result)).not.toContain("private thought");
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("records the first complete data event before a 125 second gap and continues the same request", async () => {
  vi.useFakeTimers();
  try {
    const payload = googleResponse(review, carbonProfile.model);
    const encoder = new TextEncoder();
    const fetcher = vi.fn<typeof fetch>(async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(": keepalive\r\n\r\n"));
        setTimeout(() => controller.enqueue(encoder.encode(sseFrame({
          modelVersion: carbonProfile.model,
        }))), 10);
        setTimeout(() => { controller.enqueue(encoder.encode(sseFrame(payload))); controller.close(); }, 125_010);
      },
    }), { headers: { "content-type": "text/event-stream" } }));
    const pending = runReview(input, carbonProfile, key, fetcher);
    await vi.advanceTimersByTimeAsync(125_010);
    const result = await pending;
    expect(result).toMatchObject({ status: "completed", provider_diagnostics: {
      transport: "stream_generate_content", first_event_elapsed_ms: 10, end_elapsed_ms: 125_010,
    } });
    expect(fetcher).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});

it("keeps interrupted or incomplete Carbon streams uncertain and never reuses early usage", async () => {
  const response = googleResponse(review, carbonProfile.model);
  const early = { modelVersion: carbonProfile.model, usageMetadata, candidates: [
    { index: 0, content: response.candidates[0]!.content },
  ] };
  const terminalWithoutUsage = { modelVersion: carbonProfile.model, candidates: [
    { index: 0, finishReason: "STOP" },
  ] };
  for (const body of [
    sseFrame(early),
    sseFrame(early) + sseFrame(terminalWithoutUsage),
    sseFrame(early) + 'data: {"candidates":',
  ]) {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(body, { headers: { "content-type": "text/event-stream" } }));
    const result = await runReview(input, carbonProfile, key, fetcher);
    expect(result.status).toBe("unknown");
    expect(result.review).toBeUndefined();
    expect(result.estimated_cost_microusd).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(1);
  }
  const interrupted = vi.fn<typeof fetch>(async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(sseFrame(early))); controller.error(new Error("interrupted")); },
  }), { headers: { "content-type": "text/event-stream" } }));
  const result = await runReview(input, carbonProfile, key, interrupted);
  expect(result.status).toBe("unknown");
  expect(result.review).toBeUndefined();
  expect(interrupted).toHaveBeenCalledTimes(1);
});

it("rejects oversized and inconsistent Carbon SSE responses without retrying", async () => {
  const valid = googleResponse(review, carbonProfile.model);
  for (const [frame, expected] of [
    [{ ...valid, modelVersion: "gemini-4-carbon-preview" }, { status: "unknown", unknown_reason: "model_mismatch" }],
    [{ ...valid, candidates: [...valid.candidates, valid.candidates[0]] }, { status: "unknown", unknown_reason: "response_invalid_shape" }],
    [{ ...valid, candidates: [{ ...valid.candidates[0], index: 1 }] }, { status: "unknown", unknown_reason: "response_invalid_shape" }],
    [googleResponse({ malformed: true }, carbonProfile.model), { status: "invalid_output", invalid_output_reason: "schema_mismatch" }],
  ] as const) {
    const fetcher = streamMock([frame]);
    const result = await runReview(input, carbonProfile, key, fetcher);
    expect(result).toMatchObject(expected);
    if (expected.status === "unknown") expect(result.estimated_cost_microusd).toBeUndefined();
    expect(result.review).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(1);
  }
  const oversized = vi.fn<typeof fetch>(async () => new Response("x".repeat(1_000_001), {
    headers: { "content-type": "text/event-stream" },
  }));
  expect(await runReview(input, carbonProfile, key, oversized)).toMatchObject({
    status: "unknown", unknown_reason: "response_too_large",
  });
  expect(oversized).toHaveBeenCalledTimes(1);
});

it("accepts a terminal Carbon prompt refusal with final usage", async () => {
  const fetcher = streamMock([{ modelVersion: carbonProfile.model,
    promptFeedback: { blockReason: "SAFETY" },
    usageMetadata: { promptTokenCount: 0, totalTokenCount: 0 },
  }]);
  expect(await runReview(input, carbonProfile, key, fetcher)).toMatchObject({
    status: "refused", estimated_cost_microusd: 0,
    provider_diagnostics: { transport: "stream_generate_content", first_event_elapsed_ms: expect.any(Number) },
  });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it.each([
  ["STOP", "completed"],
  ["MAX_TOKENS", "incomplete"],
  ["SAFETY", "refused"],
] as const)("settles a Carbon %s terminal frame whose content omits empty parts", async (finishReason, status) => {
  const fetcher = streamMock([
    {
      modelVersion: carbonProfile.model,
      candidates: [{ content: { role: "model", parts: [{ text: JSON.stringify(review) }] } }],
    },
    {
      candidates: [{ content: { role: "model" }, finishReason }],
      usageMetadata,
    },
  ]);
  const result = await runReview(input, carbonProfile, key, fetcher);
  expect(result).toMatchObject({
    status,
    usage: { input_tokens: 300, output_tokens: 100, reasoning_tokens: 20 },
    estimated_cost_microusd: 3_200,
  });
  expect(result.review).toEqual(status === "completed" ? review : undefined);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it.each([
  ["application/json", '{"candidates":[]}', "response_invalid_shape", undefined],
  ["text/event-stream", 'event: error\ndata: {"message":"private provider error"}\n\n', "provider_stream_error", undefined],
  ["text/event-stream", 'data: {"error":{"status":"UNAVAILABLE","message":"private provider error"}}\n\n', "provider_stream_error", "UNAVAILABLE"],
] as const)("leaves an unexpected %s Carbon response uncertain", async (type, body, reason, code) => {
  const fetcher = vi.fn<typeof fetch>(async () => new Response(body, {
    headers: { "Content-Type": type },
  }));
  const result = await runReview(input, carbonProfile, key, fetcher);
  expect(result).toMatchObject({ status: "unknown", unknown_reason: reason });
  expect(result.upstream_error_code).toBe(code);
  expect(result.estimated_cost_microusd).toBeUndefined();
  expect(JSON.stringify(result)).not.toContain("private provider error");
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("cannot replace terminal Carbon usage with conflicting lower usage", async () => {
  const terminal = googleResponse(review, carbonProfile.model);
  const larger = {
    ...usageMetadata, candidatesTokenCount: 2_000, totalTokenCount: 2_320,
  };
  const conflicting = streamMock([
    { ...terminal, usageMetadata: larger },
    { usageMetadata },
  ]);
  const rejected = await runReview(input, carbonProfile, key, conflicting);
  expect(rejected).toMatchObject({ status: "unknown", unknown_reason: "usage_invalid" });
  expect(rejected.estimated_cost_microusd).toBeUndefined();
  expect(rejected.review).toBeUndefined();
  expect(conflicting).toHaveBeenCalledTimes(1);

  const consistent = streamMock([terminal, { usageMetadata }]);
  expect(await runReview(input, carbonProfile, key, consistent)).toMatchObject({
    status: "completed", estimated_cost_microusd: 3_200,
  });
  const sparse = { promptTokenCount: 300, candidatesTokenCount: 80, totalTokenCount: 380 };
  const normalized = streamMock([
    { ...terminal, usageMetadata: sparse, candidates: [{
      finishReason: "STOP",
      content: { role: "model", parts: [{ text: JSON.stringify(review) }] },
    }] },
    { usageMetadata: {
      ...sparse, thoughtsTokenCount: 0, cachedContentTokenCount: 0,
      toolUsePromptTokenCount: 0, serviceTier: "STANDARD",
    } },
  ]);
  expect(await runReview(input, carbonProfile, key, normalized)).toMatchObject({
    status: "completed", usage: { reasoning_tokens: 0 }, estimated_cost_microusd: 2_800,
  });
  const { usageMetadata: terminalUsage, ...withoutUsage } = terminal;
  const lateUsage = vi.fn<typeof fetch>(async () => new Response(
    sseFrame(withoutUsage) + sseFrame({ usageMetadata: terminalUsage }) + ": trailing keepalive",
    { headers: { "Content-Type": "text/event-stream" } },
  ));
  expect(await runReview(input, carbonProfile, key, lateUsage)).toMatchObject({
    status: "completed", estimated_cost_microusd: 3_200,
  });
});

it("rejects Carbon streams that never supply the model role or mix candidates with a prompt block", async () => {
  const terminal = googleResponse(review, carbonProfile.model);
  const [{ content, ...candidate }] = terminal.candidates;
  const blocked = {
    modelVersion: carbonProfile.model,
    promptFeedback: { blockReason: "SAFETY" },
    usageMetadata: { promptTokenCount: 0, totalTokenCount: 0 },
  };
  for (const frames of [
    [{ ...terminal, candidates: [{ ...candidate, content: { parts: content.parts } }] }],
    [{ ...blocked, candidates: null }],
    [{ candidates: [{ content: { role: "model", parts: [] } }] }, blocked],
  ]) {
    const result = await runReview(input, carbonProfile, key, streamMock(frames));
    expect(result).toMatchObject({ status: "unknown", unknown_reason: "response_invalid_shape" });
    expect(result.estimated_cost_microusd).toBeUndefined();
  }
});

it("cancels a Carbon stream after the first event without settling partial usage", async () => {
  const stop = new AbortController();
  let notify!: () => void;
  const nextRead = new Promise<void>((resolve) => { notify = resolve; });
  const cancel = vi.fn();
  let first = true;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (first) {
        first = false;
        controller.enqueue(new TextEncoder().encode(sseFrame({
          modelVersion: carbonProfile.model,
          candidates: [{ content: { role: "model", parts: [{ text: "partial" }] } }],
          usageMetadata,
        })));
      } else {
        notify();
        return new Promise(() => {});
      }
    },
    cancel,
  }, { highWaterMark: 0 });
  const fetcher = vi.fn<typeof fetch>(async () => new Response(body, {
    headers: { "Content-Type": "text/event-stream" },
  }));
  const pending = runReview(input, carbonProfile, key, fetcher, stop.signal);
  await nextRead;
  stop.abort();
  const result = await pending;
  expect(result).toMatchObject({
    status: "unknown",
    unknown_reason: "execution_aborted",
    provider_diagnostics: { first_event_elapsed_ms: expect.any(Number) },
  });
  expect(result.usage).toBeUndefined();
  expect(result.estimated_cost_microusd).toBeUndefined();
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(fetcher).toHaveBeenCalledTimes(1);
});
