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
    const fetcher = mock(googleResponse(output, selectedProfile.model));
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
      `https://generativelanguage.googleapis.com/v1beta/models/${selectedProfile.model}:generateContent`,
    );
    expect(headers.get("x-goog-api-key")).toBe(key);
    expect(headers.get("authorization")).toBeNull();
    expect(init?.redirect).toBe("manual");
    const body = JSON.parse(String(init?.body));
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
