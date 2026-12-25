import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { encodeVerificationContext, GEMINI_PROFILE_HEADER, PROFILE_PIN_HEADER, inputHash } from "../src/contracts.js";
import { makeProfilePin } from "../src/profile-pin.js";
import { Ledger } from "../src/ledger.js";
let mf: Miniflare,
  calls = 0;
let malformedProviderBody = false;
let anthropicCalls = 0;
let geminiCalls = 0;
const token = "synthetic-test-token-not-a-secret";
const recoveryToken = "synthetic-recovery-token-not-a-secret";
const otherToken = "synthetic-other-token-not-a-secret";
const cfg = JSON.parse(readFileSync("config.example.json", "utf8"));
cfg.hostname = "127.0.0.1";

async function migrateLedgerAndProfiles(db: D1Database) {
  for (const statement of (
    readFileSync("migrations/0001_ledger.sql", "utf8") +
    readFileSync("migrations/0002_profiles.sql", "utf8")
  )
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean))
    await db.prepare(statement).run();
}

function workerOptions(maxConcurrent = cfg.limits.maxConcurrent, pinAdmission = false, requirePin = false) {
  return convertV4MiniflareOptions({
      workers: [
        {
          name: "rebut",
          modules: [{ type: "ESModule", path: "dist/worker.js" }],
          compatibilityDate: "2026-11-12",
          compatibilityFlags: ["nodejs_compat", "enable_request_signal"],
          d1Databases: ["DB"],
          bindings: {
            REBUT_CONFIG: JSON.stringify({ ...cfg, limits: { ...cfg.limits, maxConcurrent } }),
            ...(pinAdmission ? { REBUT_PROFILE_PIN_ADMISSION: "true" } : {}),
            ...(requirePin ? { REBUT_REQUIRE_PROFILE_PIN: "true" } : {}),
            AUTH_TOKENS: JSON.stringify({
              test: createHash("sha256").update(token).digest("hex"),
              other: createHash("sha256").update(otherToken).digest("hex"),
              recovery: createHash("sha256")
                .update(recoveryToken)
                .digest("hex"),
            }),
            OPENAI_API_KEY: "fake",
            ANTHROPIC_API_KEY: "fake-anthropic",
            GEMINI_API_KEY: "fake-gemini",
            ADMIN_TOKEN_SHA256: createHash("sha256")
              .update("synthetic-admin-token-not-a-secret")
              .digest("hex"),
          },
          outboundService: async (req) => {
            const geminiCarbonStream = req.url === "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-carbon:streamGenerateContent?alt=sse";
            if (geminiCarbonStream || req.url === "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:generateContent") {
              geminiCalls++;
              expect(req.headers.get("x-goog-api-key")).toBe("fake-gemini");
              expect(req.headers.get("authorization")).toBeNull();
              const body = (await req.json()) as {
                contents: Array<{ parts: Array<{ text: string }> }>;
              };
              const material = JSON.parse(body.contents[0]!.parts[0]!.text);
              if (material.requirements === "Synthetic Gemini group HTTP 524") {
                return new Response("<html>private provider error fixture</html>", {
                  status: 524,
                  headers: {
                    server: "cloudflare",
                    "content-type": "text/html",
                    "cf-ray": "private-ray-fixture",
                  },
                });
              }
              const candidatesTokenCount =
                material.requirements === "Synthetic Gemini overage" ? 4000 : 20;
              const response = {
                modelVersion: geminiCarbonStream ? "gemini-4-carbon" : "gemini-4-neon",
                usageMetadata: {
                  promptTokenCount: 100, candidatesTokenCount, thoughtsTokenCount: 10,
                  totalTokenCount: 110 + candidatesTokenCount,
                },
                candidates: [{
                  finishReason: "STOP",
                  content: { role: "model", parts: [{ text: JSON.stringify({
                    summary: "Synthetic Gemini Worker review",
                    findings: [], additional_evidence: [],
                  }) }] },
                }],
              };
              if (!geminiCarbonStream) return Response.json(response);
              const first = {
                modelVersion: response.modelVersion,
                candidates: [{ content: response.candidates[0]!.content }],
              };
              const terminal = {
                modelVersion: response.modelVersion,
                usageMetadata: response.usageMetadata,
                candidates: [{ finishReason: "STOP" }],
              };
              return new Response(
                `data: ${JSON.stringify(first)}\n\ndata: ${JSON.stringify(terminal)}\n\n`,
                { headers: { "content-type": "text/event-stream" } },
              );
            }
            if (req.url === "https://api.anthropic.com/v1/messages") {
              anthropicCalls++;
              expect(req.headers.get("x-api-key")).toBe("fake-anthropic");
              expect(req.headers.get("authorization")).toBeNull();
              const body = (await req.json()) as any;
              expect(body.model).toBe("claude-opus-5-5");
              return new Response(
                JSON.stringify({
                  id: "msg_worker",
                  type: "message",
                  role: "assistant",
                  model: body.model,
                  stop_reason: "end_turn",
                  usage: { input_tokens: 100, output_tokens: 20 },
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        summary: "Synthetic Claude Worker review",
                        findings: [],
                        additional_evidence: [],
                      }),
                    },
                  ],
                }),
                { headers: { "request-id": "req_worker_claude" } },
              );
            }
            expect(req.url).toBe("https://api.openai.com/v1/responses");
            calls++;
            if (malformedProviderBody)
              return new Response("private malformed provider body", {
                headers: { "x-request-id": "req_malformed_fixture" },
              });
            const request = (await req.json()) as {
              model: string;
              text: { format: { name: string } };
            };
            const verification = request.text.format.name === "rebut_review_verify";
            return new Response(
              JSON.stringify({
                id: "resp_mock",
                status: "completed",
                model: request.model,
                usage: {
                  input_tokens: 100,
                  output_tokens: 20,
                  total_tokens: 120,
                  input_tokens_details: { cached_tokens: 0 },
                  output_tokens_details: { reasoning_tokens: 10 },
                },
                output: [
                  {
                    type: "message",
                    role: "assistant",
                    status: "completed",
                    content: [
                      {
                        type: "output_text",
                        text: JSON.stringify(verification ? {
                          summary: "Synthetic verification",
                          assessments: [{
                            index: 4,
                            status: "not_present_in_current_evidence",
                            explanation: "The submitted constant is now 1.",
                            evidence: [{ path: "sample.ts", line: 1, end_line: 1 }],
                          }],
                          new_findings: [], additional_evidence: [],
                        } : {
                          summary: "No supported defects.",
                          findings: [],
                          additional_evidence: [],
                        }),
                      },
                    ],
                  },
                ],
              }),
              {
                headers: {
                  "content-type": "application/json",
                  "x-request-id": "req_mock",
                },
              },
            );
          },
        },
      ],
    });
}

beforeAll(async () => {
  mf = new Miniflare(workerOptions());
  const db = await mf.getD1Database("DB");
  await migrateLedgerAndProfiles(db);
}, 20000);

afterAll(async () => {
  await mf?.dispose();
});
async function decode(r: any) {
  const text = await r.text();
  if (text.startsWith("event:"))
    return JSON.parse(
      text
        .split("\n")
        .find((l: string) => l.startsWith("data:"))!
        .slice(5),
    );
  return JSON.parse(text);
}
async function rpc(
  method: string,
  params?: unknown,
  authenticated: boolean | string = true,
  worker = mf,
) {
  return worker.dispatchFetch("http://127.0.0.1/mcp", {
    method: "POST",
    headers: {
      Host: "127.0.0.1",
      "content-type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-03-26",
      ...(authenticated
        ? {
            Authorization: `Bearer ${typeof authenticated === "string" ? authenticated : token}`,
          }
        : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}
it("rejects nonauthenticated and cross origin requests without provider calls", async () => {
  expect((await rpc("tools/list", {}, false)).status).toBe(401);
  expect(
    (
      await mf.dispatchFetch("http://127.0.0.1/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Origin: "https://evil.invalid",
        },
      })
    ).status,
  ).toBe(403);
  expect(calls).toBe(0);
});
it("rejects invalid Worker auth configuration and permits an absent administrator", async () => {
  const ordinaryDigest = createHash("sha256").update(token).digest("hex");
  const separateAdminDigest = createHash("sha256")
    .update("separate-synthetic-admin-token")
    .digest("hex");
  const principals = JSON.stringify({ test: ordinaryDigest });
  const authCases: Array<{
    valid: boolean;
    bindings: { AUTH_TOKENS: string; ADMIN_TOKEN_SHA256?: string };
  }> = [
    {
      valid: false,
      bindings: {
        AUTH_TOKENS: JSON.stringify({
          first: ordinaryDigest,
          second: ordinaryDigest,
        }),
        ADMIN_TOKEN_SHA256: separateAdminDigest,
      },
    },
    { valid: false, bindings: { AUTH_TOKENS: principals, ADMIN_TOKEN_SHA256: ordinaryDigest } },
    { valid: false, bindings: { AUTH_TOKENS: "{", ADMIN_TOKEN_SHA256: separateAdminDigest } },
    { valid: false, bindings: { AUTH_TOKENS: principals, ADMIN_TOKEN_SHA256: "invalid" } },
    { valid: true, bindings: { AUTH_TOKENS: principals, ADMIN_TOKEN_SHA256: "" } },
    { valid: true, bindings: { AUTH_TOKENS: principals } },
  ];
  for (const [index, { valid, bindings }] of authCases.entries()) {
    const isolated = new Miniflare(
      convertV4MiniflareOptions({
        workers: [
          {
            name: `auth-config-${index}`,
            modules: [{ type: "ESModule", path: "dist/worker.js" }],
            compatibilityDate: "2026-11-12",
            compatibilityFlags: ["nodejs_compat", "enable_request_signal"],
            d1Databases: ["DB"],
            bindings: {
              REBUT_CONFIG: JSON.stringify(cfg),
              ...bindings,
            },
          },
        ],
      }),
    );
    try {
      const routes = valid ? ["/mcp", "/admin/budget"] : ["/mcp", "/profiles", "/admin/budget"];
      for (const path of routes) {
        const response = await isolated.dispatchFetch(
          "http://127.0.0.1" + path,
          {
            headers: {
              Host: "127.0.0.1",
              Authorization: `Bearer ${token}`,
            },
          },
        );
        if (!valid) {
          expect(response.status).toBe(503);
          expect(await response.text()).toBe("Service not configured");
        } else {
          expect(response.status).toBe(path === "/mcp" ? 405 : 401);
        }
      }
    } finally {
      await isolated.dispose();
    }
  }
});
it("lists real MCP tools and runs synthetic review exactly once", async () => {
  const listed = await rpc("tools/list", {});
  expect(listed.status).toBe(200);
  const body = (await decode(listed)) as any;
  expect(body.result.tools.map((t: any) => t.name)).toEqual([
    "review",
    "review_verify",
    "review_many",
    "review_status",
    "review_resume",
    "review_ack",
    "review_pending",
  ]);
  const input = {
    schema_version: 1 as const,
    task_kind: "code" as const,
    requirements: "Preserve value",
    files: [
      {
        path: "sample.ts",
        start_line: 1,
        content: "export const value = 1;\n",
      },
    ],
    diff: "",
    request_id: "synthetic-1",
    profile: "astra-medium",
    input_sha256: "",
  };
  input.input_sha256 = await inputHash(input);
  const results = await Promise.all([
    rpc("tools/call", { name: "review", arguments: input }),
    rpc("tools/call", { name: "review", arguments: input }),
  ]);
  const outcomes = await Promise.all(
    results.map(async (r) =>
      JSON.parse(((await decode(r)) as any).result.content[0].text),
    ),
  );
  expect(outcomes.some((o) => o.status === "completed")).toBe(true);
  expect(calls).toBe(1);
  const duplicate = await rpc("tools/call", {
    name: "review",
    arguments: input,
  });
  expect(
    JSON.parse(((await decode(duplicate)) as any).result.content[0].text)
      .result_replay_available,
  ).toBe(false);
  expect(calls).toBe(1);
  const status = await rpc("tools/call", {
    name: "review_status",
    arguments: { request_id: "synthetic-1" },
  });
  const metadata = JSON.parse(
    ((await decode(status)) as any).result.content[0].text,
  );
  expect(metadata).toMatchObject({
    status: "completed",
    requested_model: "gpt-6.3-astra",
    actual_model: "gpt-6.3-astra",
    price_version: "openai-standard-2026-12-11",
    estimated_cost_microusd: 1600,
    budget_accounted_microusd: 1600,
  });
  expect(metadata.review).toBeUndefined();
});
it("rejects oversize transport without paying", async () => {
  expect(
    (
      await mf.dispatchFetch("http://127.0.0.1/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: "x".repeat(160001),
      })
    ).status,
  ).toBe(413);
  expect(calls).toBe(1);
});
const adminToken = "synthetic-admin-token-not-a-secret";
async function profileHttp(
  path: string,
  method = "GET",
  body?: unknown,
  bearer = token,
  supportsGemini = false,
) {
  return mf.dispatchFetch("http://127.0.0.1" + path, {
    method,
    headers: {
      Host: "127.0.0.1",
      Authorization: `Bearer ${bearer}`,
      "content-type": "application/json",
      ...(supportsGemini ? { [GEMINI_PROFILE_HEADER]: "1" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}
it("separates profile administration from review access and applies revisions without model execution", async () => {
  const before = calls;
  const profiles = await profileHttp("/profiles");
  expect(profiles.status).toBe(200);
  const initial = (await profiles.json()) as any;
  expect(
    initial.profiles.find((p: any) => p.id === "astra-medium").revision,
  ).toBe(0);
  const profile = {
    ...cfg.profiles["astra-medium"],
    model: "future-responses-model",
    reasoning: "future_effort",
  };
  expect(
    (
      await profileHttp("/admin/profiles/future", "PUT", {
        expected_revision: 0,
        profile,
      })
    ).status,
  ).toBe(401);
  const created = await profileHttp(
    "/admin/profiles/future",
    "PUT",
    { expected_revision: 0, profile },
    adminToken,
  );
  expect(created.status).toBe(200);
  expect(((await created.json()) as any).record).toMatchObject({
    id: "future",
    revision: 1,
    enabled: true,
    profile: { model: "future-responses-model", reasoning: "future_effort" },
  });
  expect(
    (
      await profileHttp(
        "/admin/profiles/future",
        "PUT",
        { expected_revision: 0, profile },
        adminToken,
      )
    ).status,
  ).toBe(409);
  expect(
    (
      await profileHttp(
        "/admin/profiles/future",
        "DELETE",
        { expected_revision: 1 },
        adminToken,
      )
    ).status,
  ).toBe(200);
  const listed = (await (await profileHttp("/profiles")).json()) as any;
  expect(listed.profiles.find((p: any) => p.id === "future")).toMatchObject({
    enabled: false,
    revision: 2,
  });
  expect(calls).toBe(before);
});
it("retains original resolved model and revision for a completed ID after profile changes and disabling", async () => {
  const profile = {
    ...cfg.profiles["astra-medium"],
    model: "gpt-6.2-astra",
    maxOutputTokens: 50_000,
    priceVersion: "openai-standard-2026-11-18",
  };
  expect(
    (
      await profileHttp(
        "/admin/profiles/mutable",
        "PUT",
        { expected_revision: 0, profile },
        adminToken,
      )
    ).status,
  ).toBe(200);
  const input = {
    schema_version: 1 as const,
    task_kind: "code" as const,
    requirements: "Preserve value",
    files: [
      {
        path: "sample.ts",
        start_line: 1,
        content: "export const value = 1;\n",
      },
    ],
    diff: "",
    request_id: "profile-snapshot-1",
    profile: "mutable",
    input_sha256: "",
  };
  input.input_sha256 = await inputHash(input);
  const outcome = JSON.parse(
    (
      await decode(
        await rpc("tools/call", { name: "review", arguments: input }),
      )
    ).result.content[0].text,
  );
  expect(outcome).toMatchObject({
    status: "completed",
    requested_model: "gpt-6.2-astra",
    profile_revision: 1,
  });
  const after = calls;
  expect(
    (
      await profileHttp(
        "/admin/profiles/mutable",
        "PUT",
        {
          expected_revision: 1,
          profile: cfg.profiles["astra-medium"],
        },
        adminToken,
      )
    ).status,
  ).toBe(200);
  expect(
    (
      await profileHttp(
        "/admin/profiles/mutable",
        "DELETE",
        { expected_revision: 2 },
        adminToken,
      )
    ).status,
  ).toBe(200);
  const duplicate = JSON.parse(
    (
      await decode(
        await rpc("tools/call", { name: "review", arguments: input }),
      )
    ).result.content[0].text,
  );
  expect(duplicate).toMatchObject({
    status: "completed",
    requested_model: "gpt-6.2-astra",
    profile_revision: 1,
  });
  expect(calls).toBe(after);
  const disabled = JSON.parse(
    (
      await decode(
        await rpc("tools/call", {
          name: "review",
          arguments: { ...input, request_id: "profile-snapshot-2" },
        }),
      )
    ).result.content[0].text,
  );
  expect(disabled.status).toBe("profile_not_allowed");
  expect(calls).toBe(after);
});

it("persists safe unknown diagnostics without releasing budget or invoking the provider again", async () => {
  const input = {
    schema_version: 1 as const,
    task_kind: "code" as const,
    requirements: "Synthetic unknown diagnostic",
    files: [
      { path: "sample.ts", start_line: 1, content: "export const value = 1;" },
    ],
    diff: "",
    request_id: "synthetic-unknown-diagnostic",
    profile: "astra-medium",
    input_sha256: "",
  };
  input.input_sha256 = await inputHash(input);
  const before = calls;
  malformedProviderBody = true;
  try {
    const outcome = JSON.parse(
      (
        await decode(
          await rpc("tools/call", { name: "review", arguments: input }),
        )
      ).result.content[0].text,
    );
    expect(outcome).toMatchObject({
      status: "unknown",
      unknown_reason: "response_invalid_json",
      api_request_id: "req_malformed_fixture",
    });
    const row = await (
      await mf.getD1Database("DB")
    )
      .prepare(
        "SELECT state,reserved_microusd,charged_microusd,metadata FROM requests WHERE request_id=?",
      )
      .bind(input.request_id)
      .first<any>();
    expect(row.state).toBe("unknown");
    expect(row.charged_microusd).toBe(row.reserved_microusd);
    const totals = await (
      await mf.getD1Database("DB")
    )
      .prepare(
        "SELECT SUM(charged_microusd) AS total, COUNT(*) AS count, SUM(state IN ('reserved','unknown')) AS active FROM requests",
      )
      .first<any>();
    expect(cfg.limits.maxConcurrent).toBe(1);
    expect(totals.active).toBe(1);
    expect(row.reserved_microusd).toBeLessThanOrEqual(
      cfg.limits.requestMicrousd,
    );
    expect(totals.total + row.reserved_microusd).toBeLessThanOrEqual(
      cfg.limits.dailyMicrousd,
    );
    expect(totals.total + row.reserved_microusd).toBeLessThanOrEqual(
      cfg.limits.monthlyMicrousd,
    );
    expect(totals.count + 1).toBeLessThanOrEqual(cfg.limits.dailyRequests);
    expect(JSON.parse(row.metadata)).toMatchObject({
      unknown_reason: "response_invalid_json",
      api_request_id: "req_malformed_fixture",
    });
    expect(row.metadata).not.toContain("private malformed");
    const replay = JSON.parse(
      (
        await decode(
          await rpc("tools/call", { name: "review", arguments: input }),
        )
      ).result.content[0].text,
    );
    expect(replay).toMatchObject({
      status: "unknown",
      unknown_reason: "response_invalid_json",
      result_replay_available: false,
    });
    const blocked = JSON.parse(
      (
        await decode(
          await rpc("tools/call", {
            name: "review",
            arguments: { ...input, request_id: "synthetic-unknown-blocked" },
          }),
        )
      ).result.content[0].text,
    );
    expect(blocked.status).toBe("limit_exceeded");
    expect(calls).toBe(before + 1);
  } finally {
    malformedProviderBody = false;
    // Isolated fixture cleanup so this unknown does not occupy the slot for unrelated tests.
    await (
      await mf.getD1Database("DB")
    )
      .prepare("DELETE FROM requests WHERE request_id=?")
      .bind(input.request_id)
      .run();
  }
});

it("routes a Claude profile through its own Worker secret with persistent deduplication", async () => {
  const input = {
    schema_version: 2 as const,
    provider: "anthropic" as const,
    task_kind: "code" as const,
    requirements: "Synthetic Claude",
    files: [{ path: "fixture.ts", start_line: 1, content: "return 1;" }],
    diff: "",
    request_id: "synthetic-claude-worker",
    profile: "claude-medium",
    input_sha256: "",
  };
  input.input_sha256 = await inputHash(input);
  const before = anthropicCalls;
  const result = JSON.parse(
    (
      await decode(
        await rpc("tools/call", { name: "review", arguments: input }),
      )
    ).result.content[0].text,
  );
  expect(result).toMatchObject({
    status: "completed",
    requested_provider: "anthropic",
    api_request_id: "req_worker_claude",
  });
  const replay = JSON.parse(
    (
      await decode(
        await rpc("tools/call", { name: "review", arguments: input }),
      )
    ).result.content[0].text,
  );
  expect(replay.result_replay_available).toBe(false);
  expect(anthropicCalls).toBe(before + 1);
  const row = await (
    await mf.getD1Database("DB")
  )
    .prepare("SELECT metadata FROM requests WHERE request_id=?")
    .bind(input.request_id)
    .first<any>();
  expect(JSON.parse(row.metadata).requested_provider).toBe("anthropic");
  expect(row.metadata).not.toContain("fake-anthropic");
});

it("keeps Worker metadata available without a provider key and never reserves a missing-key request", async () => {
  for (const only of ["openai", "anthropic", "neither"]) {
    const missing = only === "anthropic" ? "astra-medium" : "claude-medium";
    let outbound = 0;
    const isolated = new Miniflare(
      convertV4MiniflareOptions({
        workers: [
          {
            name: "missing-provider",
            modules: [{ type: "ESModule", path: "dist/worker.js" }],
            compatibilityDate: "2026-11-12",
            compatibilityFlags: ["nodejs_compat", "enable_request_signal"],
            d1Databases: ["DB"],
            bindings: {
              REBUT_CONFIG: JSON.stringify(cfg),
              AUTH_TOKENS: JSON.stringify({
                test: createHash("sha256").update(token).digest("hex"),
              }),
              ...(only === "openai"
                ? { OPENAI_API_KEY: "fake-openai" }
                : only === "anthropic"
                  ? { ANTHROPIC_API_KEY: "fake-anthropic" }
                  : {}),
            },
            outboundService: async () => {
              outbound++;
              throw Error("must not call provider");
            },
          },
        ],
      }),
    );
    try {
      const db = await isolated.getD1Database("DB");
      for (const statement of (
        readFileSync("migrations/0001_ledger.sql", "utf8") +
        readFileSync("migrations/0002_profiles.sql", "utf8")
      )
        .split(";")
        .map((x) => x.trim())
        .filter(Boolean))
        await db.prepare(statement).run();
      const raw = {
        schema_version: 2 as const,
        provider:
          missing === "astra-medium"
            ? ("openai" as const)
            : ("anthropic" as const),
        request_id: "missing-provider-key",
        profile: missing,
        input_sha256: "",
        task_kind: "code" as const,
        requirements: "Synthetic",
        files: [{ path: "a.ts", start_line: 1, content: "return 1;" }],
        diff: "",
      };
      raw.input_sha256 = await inputHash(raw);
      const request = async (method: string, params: unknown) =>
        decode(
          await isolated.dispatchFetch("http://127.0.0.1/mcp", {
            method: "POST",
            headers: {
              Host: "127.0.0.1",
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream",
              "MCP-Protocol-Version": "2025-03-26",
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          }),
        );
      const failure = await request("tools/call", {
        name: "review",
        arguments: raw,
      });
      expect(failure.result.isError).toBe(true);
      expect(JSON.parse(failure.result.content[0].text).status).toBe(
        "provider_key_unavailable",
      );
      const status = await request("tools/call", {
        name: "review_status",
        arguments: { request_id: raw.request_id },
      });
      expect(JSON.parse(status.result.content[0].text).status).toBe(
        "not_found",
      );
      expect(
        (await db.prepare("SELECT COUNT(*) AS n FROM requests").first<any>()).n,
      ).toBe(0);
      expect(outbound).toBe(0);
    } finally {
      await isolated.dispose();
    }
  }
}, 20000);

it("lists only the caller's pending rows, formats authoritative amounts, and truncates at 100", async () => {
  const db = await mf.getD1Database("DB");
  const before = calls + anthropicCalls;
  const insert = (
    principal: string,
    id: string,
    state: string,
    reserved: number,
    charged: number,
  ) =>
    db
      .prepare(
        "INSERT INTO requests (principal,request_id,fingerprint,input_sha256,profile,claim,created_at,day,month,state,reserved_microusd,charged_microusd,metadata) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
      )
      .bind(
        principal,
        id,
        "fixture-fingerprint",
        "fixture-hash",
        "fixture-profile",
        "fixture-claim",
        "2026-11-23T00:00:00.000Z",
        "2026-11-23",
        "2026-11",
        state,
        reserved,
        charged,
        JSON.stringify({
          request_id: "wrong-id",
          budget_reserved_microusd: 99999,
        }),
      );
  await db.batch([
    ...Array.from({ length: 101 }, (_, i) =>
      insert(
        "recovery",
        "pending-" + String(i).padStart(3, "0"),
        i % 2 ? "unknown" : "reserved",
        42,
        7,
      ),
    ),
    insert("other", "pending-private", "unknown", 88, 80),
    insert("recovery", "pending-ignored", "completed", 43, 9),
  ]);
  try {
    const call = async (bearer: string, name: string, args: object) =>
      JSON.parse(
        (
          await decode(
            await rpc("tools/call", { name, arguments: args }, bearer),
          )
        ).result.content[0].text,
      );
    const own = await call(recoveryToken, "review_pending", {});
    expect(own.requests).toHaveLength(100);
    expect(own.has_more).toBe(true);
    expect(own.requests[0]).toMatchObject({
      request_id: "pending-000",
      status: "reserved",
      profile: "fixture-profile",
      budget_reserved_microusd: 42,
      budget_accounted_microusd: 7,
      result_replay_available: false,
    });
    expect(Object.keys(own.requests[0]).sort()).toEqual([
      "budget_accounted_microusd",
      "budget_reserved_microusd",
      "created_at",
      "input_sha256",
      "profile",
      "request_id",
      "result_replay_available",
      "status",
    ]);
    expect(own.requests.at(-1).request_id).toBe("pending-099");
    expect(
      own.requests.some(
        (request: any) => "principal" in request || "review" in request,
      ),
    ).toBe(false);
    expect(await call(otherToken, "review_pending", {})).toMatchObject({
      requests: [
        {
          request_id: "pending-private",
          status: "unknown",
          budget_reserved_microusd: 88,
          budget_accounted_microusd: 80,
        },
      ],
      has_more: false,
    });
    expect(
      await call(recoveryToken, "review_status", {
        request_id: "pending-private",
      }),
    ).toEqual({ status: "not_found" });
    expect(
      await call(otherToken, "review_status", { request_id: "pending-000" }),
    ).toEqual({ status: "not_found" });
    expect(
      await call(recoveryToken, "review_status", { request_id: "pending-100" }),
    ).toMatchObject({
      status: "reserved",
      budget_reserved_microusd: 42,
      budget_accounted_microusd: 7,
    });
    expect(calls + anthropicCalls).toBe(before);
  } finally {
    await db
      .prepare("DELETE FROM requests WHERE request_id LIKE 'pending-%'")
      .run();
  }
}, 20000);

async function migrateMonthlyCycle(db: D1Database) {
  // The trigger body contains a semicolon and must be applied as one statement.
  const migration = readFileSync("migrations/0003_budget_cycle.sql", "utf8");
  const trigger = migration.indexOf("CREATE TRIGGER");
  for (const statement of migration
    .slice(0, trigger)
    .split(";")
    .map((s) => s.trim())) {
    if (
      statement &&
      !statement.split("\n").every((line) => line.startsWith("--"))
    )
      await db.prepare(statement).run();
  }
  await db.prepare(migration.slice(trigger)).run();
}

it("keeps budget aggregates and the one-time schedule behind Worker admin auth", async () => {
  const request = (path: string, method: string, bearer: string) =>
    mf.dispatchFetch("http://127.0.0.1" + path, {
      method,
      headers: { Authorization: `Bearer ${bearer}` },
    });
  const admin = "synthetic-admin-token-not-a-secret";
  const path = "/admin/budget";
  const before = calls + anthropicCalls;
  expect((await request(path, "GET", token)).status).toBe(401);
  expect((await request(path + "/start-day/15", "PUT", token)).status).toBe(
    401,
  );
  expect(await (await request(path, "GET", admin)).json()).toMatchObject({
    monthly_start_day: 1,
    effective_at: null,
    max_concurrent: cfg.limits.maxConcurrent,
  });
  expect((await request(path + "/start-day/15", "PUT", admin)).status).toBe(
    503,
  );
  const db = await mf.getD1Database("DB");
  await migrateMonthlyCycle(db);
  const update = await request(path + "/start-day/15", "PUT", admin);
  expect(update.status).toBe(200);
  expect(await update.json()).toMatchObject({
    status: "configured",
    monthly_start_day: 15,
  });
  expect((await request(path + "/start-day/2", "PUT", admin)).status).toBe(409);
  expect(await (await request(path, "GET", admin)).json()).toMatchObject({
    monthly_start_day: 15,
    monthly_limit_microusd: cfg.limits.monthlyMicrousd,
    effective_at: expect.any(String),
    next_reset_at: expect.any(String),
  });
  // Exercise the guard in the D1 emulator using the legacy insert shape.
  await expect(
    db
      .prepare(
        `INSERT INTO requests
    (principal,request_id,fingerprint,input_sha256,profile,claim,created_at,day,month,state,reserved_microusd,charged_microusd)
    VALUES ('test','old-writer','f','h','p','c','2026-11-15T00:00:00.000Z','2026-11-15','2026-11','reserved',1,1)`,
      )
      .run(),
  ).rejects.toThrow(/budget_schedule_changed/);
  expect(calls + anthropicCalls).toBe(before);
}, 20000);

it("reports Worker spend overrides and retains the other atomic reservation limits", async () => {
  const admin = "synthetic-budget-override-admin-not-a-secret";
  let providerCalls = 0;
  const options = (spendLimits: string) => convertV4MiniflareOptions({
      workers: [{
        name: "budget-override",
        modules: [{ type: "ESModule", path: "dist/worker.js" }],
        compatibilityDate: "2026-11-12",
        compatibilityFlags: ["nodejs_compat", "enable_request_signal"],
        d1Databases: ["DB"],
        bindings: {
          REBUT_CONFIG: JSON.stringify({
            ...cfg,
            limits: {
              ...cfg.limits,
              dailyMicrousd: 1,
              requestMicrousd: 1,
              dailyRequests: 1,
              maxConcurrent: 3,
            },
          }),
          REBUT_BUDGET_LIMITS: spendLimits,
          AUTH_TOKENS: JSON.stringify({
            test: createHash("sha256").update(token).digest("hex"),
          }),
          ADMIN_TOKEN_SHA256: createHash("sha256").update(admin).digest("hex"),
          OPENAI_API_KEY: "synthetic",
        },
        outboundService() {
          providerCalls++;
          return new Response("{}", { status: 429 });
        },
      }],
    });
  const overrideWorker = new Miniflare(
    options('{"dailyMicrousd":0,"monthlyMicrousd":125000000,"dailyRequests":0,"requestMicrousd":0}'),
  );
  try {
    const db = await overrideWorker.getD1Database("DB");
    await migrateLedgerAndProfiles(db);
    await migrateMonthlyCycle(db);
    const ledger = new Ledger(db);
    const now = new Date("2026-11-09T12:00:00Z");
    expect(await ledger.scheduleMonthlyCycle(15, now)).toMatchObject({ status: "configured" });
    const budget = () => overrideWorker.dispatchFetch("http://127.0.0.1/admin/budget", {
      headers: { Authorization: `Bearer ${admin}` },
    });
    const response = await budget();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      daily_limit_microusd: 0,
      monthly_limit_microusd: 125_000_000,
      daily_request_limit: 0,
      request_limit_microusd: 0,
      monthly_start_day: 15,
      max_concurrent: 3,
    });

    const limits = {
      dailyMicrousd: 0,
      monthlyMicrousd: 10,
      requestMicrousd: 6,
      maxConcurrent: 10,
      dailyRequests: 10,
    };
    const reserve = (id: string, amount: number, overrides: Partial<typeof limits> = {}) =>
      ledger.reserve("test", id, id, "hash", "profile", amount, { ...limits, ...overrides }, now);
    expect(await reserve("over-request", 7)).toMatchObject({ status: "limit_exceeded" });
    expect(await reserve("at-month", 6)).toMatchObject({ status: "acquired" });
    expect(await reserve("remainder", 4)).toMatchObject({ status: "acquired" });
    expect(await reserve("over-month", 1)).toMatchObject({ status: "limit_exceeded" });
    expect(await reserve("over-count", 1, { monthlyMicrousd: 100, dailyRequests: 2 }))
      .toMatchObject({ status: "limit_exceeded" });
    expect(await reserve("over-slots", 1, { monthlyMicrousd: 100, maxConcurrent: 2 }))
      .toMatchObject({ status: "limit_exceeded" });
    expect(await reserve("over-positive-daily", 1, { monthlyMicrousd: 100, dailyMicrousd: 10 }))
      .toMatchObject({ status: "limit_exceeded" });
    expect(await reserve("at-month", 6)).toMatchObject({ status: "existing" });
    for (const id of ["at-month", "remainder"]) {
      const reservation = await ledger.get("test", id);
      expect(reservation?.state).toBe("reserved");
      await ledger.finish("test", id, reservation!.claim, "completed", undefined, {});
    }

    const input = {
      schema_version: 1 as const,
      request_id: "worker-spend-override",
      profile: "luna-test",
      task_kind: "code" as const,
      requirements: "Synthetic only",
      files: [{ path: "sample.ts", start_line: 1, content: "export const value = 1;" }],
      diff: "",
      input_sha256: "",
    };
    for (const sequence of [1, 2]) {
      const request = { ...input, request_id: `${input.request_id}-${sequence}` };
      request.input_sha256 = await inputHash(request);
      const review = await overrideWorker.dispatchFetch("http://127.0.0.1/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2025-03-26",
        },
        body: JSON.stringify({
          jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: "review", arguments: request },
        }),
      });
      expect(review.status).toBe(200);
      const result = await decode(review);
      expect(providerCalls, JSON.stringify(result)).toBe(sequence);
      expect((await ledger.get("test", request.request_id))?.reserved_microusd)
        .toBeGreaterThan(1);
    }

    await overrideWorker.setOptions(options(""));
    const invalid = await budget();
    expect(invalid.status).toBe(503);
    expect(await invalid.text()).toBe("Service not configured");
  } finally {
    await overrideWorker.dispose();
  }
}, 20000);

it("advertises Gemini only to capable clients and protects active profiles from legacy writes", async () => {
  const profile = {
    provider: "gemini",
    model: "gemini-4-neon",
    reasoning: "low",
    maxOutputTokens: 1024,
    inputMicrousdPerMillion: 3_000_000,
    outputMicrousdPerMillion: 15_000_000,
    priceVersion: "fixture-rates",
  };
  const id = "gemini-neon";
  const path = "/admin/profiles/" + id;
  const body = { expected_revision: 0, profile };
  expect((await profileHttp(path, "PUT", body, adminToken)).status).toBe(409);
  expect((await profileHttp(path, "PUT", body, token, true)).status).toBe(401);
  expect((await profileHttp(path, "PUT", body, adminToken, true)).status).toBe(200);

  const legacy = await profileHttp("/profiles");
  const capable = await profileHttp("/profiles", "GET", undefined, token, true);
  expect((await legacy.json() as any).profiles.some((row: any) => row.id === id)).toBe(false);
  expect((await capable.json() as any).profiles).toContainEqual({
    id, revision: 1, enabled: true, profile,
  });
  expect((await profileHttp(path, "DELETE", { expected_revision: 1 }, adminToken)).status).toBe(409);
  expect((await profileHttp(path, "PUT", {
    expected_revision: 1, profile: cfg.profiles["astra-medium"],
  }, adminToken)).status).toBe(409);
  const input = {
    schema_version: 2 as const,
    provider: "gemini" as const,
    task_kind: "code" as const,
    requirements: "Synthetic Gemini review",
    files: [{ path: "fixture.ts", start_line: 1, content: "return 1;" }],
    diff: "",
    request_id: "gemini-worker-fixture",
    profile: id,
    input_sha256: "",
  };
  input.input_sha256 = await inputHash(input);
  const before = geminiCalls;
  for (const replay of [false, true]) {
    const result = JSON.parse((await decode(await rpc("tools/call", {
      name: "review", arguments: input,
    }))).result.content[0].text);
    expect(result).toMatchObject({
      status: "completed", requested_provider: "gemini",
      usage: { output_tokens: 30, reasoning_tokens: 10 },
      result_replay_available: false,
    });
    expect(Boolean(result.review)).toBe(!replay);
  }
  expect(geminiCalls).toBe(before + 1);
  const over = {
    ...input, request_id: "gemini-worker-overage", requirements: "Synthetic Gemini overage",
  };
  over.input_sha256 = await inputHash(over);
  for (const replay of [false, true]) {
    const result = JSON.parse((await decode(await rpc("tools/call", {
      name: "review", arguments: over,
    }))).result.content[0].text);
    expect(result).toMatchObject({
      status: "invalid_output",
      invalid_output_reason: "usage_over_cap",
      estimated_cost_microusd: 60_450,
      result_replay_available: false,
    });
    expect(result.review).toBeUndefined();
    expect(geminiCalls).toBe(before + 2);
    if (!replay) {
      const ledger = new Ledger(await mf.getD1Database("DB"));
      const row = await ledger.get("test", over.request_id);
      expect(row?.state).toBe("invalid_output");
      expect(row?.charged_microusd).toBe(60_450);
      expect(row?.reserved_microusd).toBeLessThan(60_450);
    }
  }
  expect((await profileHttp(path, "DELETE", { expected_revision: 1 }, adminToken, true)).status).toBe(200);
});

it("keeps legacy profile reads available and allows a capable client to repair a stale Gemini row", async () => {
  const id = "gemini-expired-price-fixture";
  const valid = {
    provider: "gemini", model: "gemini-4-neon", reasoning: "low",
    maxOutputTokens: 1024, inputMicrousdPerMillion: 3_000_000,
    outputMicrousdPerMillion: 15_000_000, priceVersion: "new-rates",
  };
  const stale = { ...valid, outputMicrousdPerMillion: 14_999_999, priceVersion: "old-rates" };
  const db = await mf.getD1Database("DB");
  await db.prepare("INSERT INTO review_profiles VALUES (?, ?, ?, ?)")
    .bind(id, 4, JSON.stringify(stale), "2026-11-30").run();
  const legacy = await profileHttp("/profiles");
  expect(legacy.status).toBe(200);
  const legacyProfiles = (await legacy.json() as any).profiles;
  expect(legacyProfiles).toContainEqual(expect.objectContaining({ id: "astra-medium", enabled: true }));
  expect(legacyProfiles.some((record: any) => record.id === id)).toBe(false);
  const capable = await profileHttp("/profiles", "GET", undefined, token, true);
  expect(capable.status).toBe(200);
  expect((await capable.json() as any).profiles).toContainEqual({
    id, revision: 4, enabled: false, profile: stale,
  });
  const path = "/admin/profiles/" + id;
  expect((await profileHttp(path, "DELETE", { expected_revision: 4 }, adminToken)).status).toBe(409);
  expect((await profileHttp(path, "PUT", {
    expected_revision: 4, profile: cfg.profiles["astra-medium"],
  }, adminToken)).status).toBe(409);
  const bundle = {
    schema_version: 2 as const, provider: "gemini" as const, profile: id,
    request_id: "stale-gemini-must-not-run", task_kind: "code" as const,
    requirements: "Synthetic stale profile", diff: "", input_sha256: "",
    files: [{ path: "fixture.ts", start_line: 1, content: "return 1;" }],
  };
  bundle.input_sha256 = await inputHash(bundle);
  const before = geminiCalls;
  const result = JSON.parse((await decode(await rpc("tools/call", {
    name: "review", arguments: bundle,
  }))).result.content[0].text);
  expect(result).toEqual({ status: "profile_not_allowed" });
  expect(geminiCalls).toBe(before);
  expect(await new Ledger(db).get("test", bundle.request_id)).toBeNull();
  expect((await profileHttp(path, "PUT", { expected_revision: 4, profile: stale }, adminToken, true)).status).toBe(400);
  const repaired = await profileHttp(path, "PUT", { expected_revision: 4, profile: valid }, adminToken, true);
  expect(repaired.status).toBe(200);
  expect((await repaired.json() as any).record).toEqual({ id, revision: 5, enabled: true, profile: valid });
  expect((await profileHttp(path, "DELETE", { expected_revision: 5 }, adminToken, true)).status).toBe(200);
});

it.each([false, true])("calls a three-provider group once and preserves its outcomes (Gemini 524: %s)", async (geminiTimeout) => {
  const isolated = new Miniflare(workerOptions(3));
  try {
    const db = await isolated.getD1Database("DB");
    await migrateLedgerAndProfiles(db);
    await db.prepare("INSERT INTO review_profiles VALUES (?, ?, ?, ?)")
      .bind("group-carbon", 1, JSON.stringify({
        provider: "gemini", model: "gemini-4-carbon", reasoning: "medium",
        maxOutputTokens: 1024, inputMicrousdPerMillion: 4_000_000,
        outputMicrousdPerMillion: 20_000_000, priceVersion: "fixture",
      }), "2026-11-30").run();
    const first = {
      schema_version: 2 as const, provider: "openai" as const,
      request_id: "worker-group-a", profile: "astra-medium",
      task_kind: "code" as const,
      requirements: geminiTimeout ? "Synthetic Gemini group HTTP 524" : "Synthetic group review",
      diff: "",
      files: [{ path: "fixture.ts", start_line: 1, content: "export const value = 1;" }],
      input_sha256: "",
    };
    first.input_sha256 = await inputHash(first);
    const others = [
      { request_id: "worker-group-b", provider: "anthropic", profile: "claude-medium" },
      { request_id: "worker-group-c", provider: "gemini", profile: "group-carbon" },
    ];
    const tool = async (name: string, args: object, auth = token) => {
      const response = await rpc("tools/call", { name, arguments: args }, auth, isolated);
      const envelope = await decode(response);
      return JSON.parse(envelope.result.content[0].text);
    };
    const before = [calls, anthropicCalls, geminiCalls];
    const groups = await Promise.all([
      tool("review_many", { first, others }),
      tool("review_many", { first, others }),
    ]);
    const liveStatus = geminiTimeout ? "partial" : "completed";
    const completed = groups.find((result) => result.status === liveStatus);
    expect(completed?.reviews.map(({ provider, has_review }: any) => [provider, has_review]))
      .toEqual([["openai", true], ["anthropic", true], ["gemini", !geminiTimeout]]);
    expect(groups.filter((result) => result.status === liveStatus)).toHaveLength(1);
    expect([calls, anthropicCalls, geminiCalls]).toEqual(before.map((count) => count + 1));
    for (const id of [first.request_id, ...others.map(({ request_id }) => request_id)]) {
      const status = await tool("review_status", { request_id: id });
      if (geminiTimeout && id === others[1]!.request_id) {
        expect(status).toMatchObject({
          status: "unknown",
          upstream_status: 524,
          unknown_reason: "provider_http_error",
          provider_diagnostics: {
            transport: "stream_generate_content",
            response: {
              http_status: 524, server_family: "cloudflare", content_type: "html",
              cf_ray_present: true,
            },
            headers_elapsed_ms: expect.any(Number),
            first_body_elapsed_ms: expect.any(Number),
            end_elapsed_ms: expect.any(Number),
          },
        });
        expect(status.provider_diagnostics).toEqual(completed.reviews[2].result.provider_diagnostics);
        expect(status.budget_accounted_microusd).toBe(status.budget_reserved_microusd);
        expect(status.budget_reserved_microusd).toBeGreaterThan(0);
        expect(JSON.stringify(status)).not.toMatch(/private provider error fixture|private-ray-fixture/);
      } else {
        expect(status.status).toBe("completed");
        if (id === others[1]!.request_id) {
          expect(status.provider_diagnostics).toMatchObject({
            transport: "stream_generate_content",
            phase: "processing_response",
            first_body_elapsed_ms: expect.any(Number),
            first_event_elapsed_ms: expect.any(Number),
          });
          expect(status.provider_diagnostics).toEqual(completed.reviews[2].result.provider_diagnostics);
        } else {
          expect(status.provider_diagnostics).toBeUndefined();
        }
      }
      expect(await tool("review_status", { request_id: id }, otherToken)).toEqual({ status: "not_found" });
    }
    expect(await tool("review_many", { first, others })).toMatchObject({
      status: geminiTimeout ? "incomplete" : "completed_without_review",
    });
    expect(await tool("review_many", { first, others: [others[1], others[0]] })).toEqual({
      status: "conflict",
    });
    expect([calls, anthropicCalls, geminiCalls]).toEqual(before.map((count) => count + 1));
  } finally {
    await isolated.dispose();
  }
}, 20000);

it("returns live verification without retaining prior context or the result in D1", async () => {
  const tool = async (name: string, args: object, auth = token) => {
    const response = (await decode(await rpc("tools/call", { name, arguments: args }, auth))) as {
      result: { content: [{ text: string }] };
    };
    return JSON.parse(response.result.content[0].text);
  };
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const bundle = {
    schema_version: 2 as const,
    provider: "openai" as const,
    task_kind: "code" as const,
    requirements: "Preserve value",
    files: [{ path: "sample.ts", start_line: 1, content: "export const value = 1;\n" }],
    diff: "",
    request_id: "worker-verification",
    profile: "astra-medium",
    input_sha256: "",
  };
  bundle.input_sha256 = await inputHash(bundle);
  const prior = {
    request_id: "not-in-this-ledger",
    requirements_sha256: hash(bundle.requirements),
    result_sha256: hash("old report"),
    findings: [{ index: 4, title: "Private prior claim", explanation: "Value was wrong" }],
  };
  const input = { bundle, prior, prior_context_sha256: hash(encodeVerificationContext(prior)) };
  const before = calls;
  const live = await tool("review_verify", input);
  expect(live).toMatchObject({
    status: "completed",
    verification_schema_version: 1,
    result_replay_available: false,
    verification: { assessments: [{ index: 4, status: "not_present_in_current_evidence" }] },
  });
  const metadata = await tool("review_status", { request_id: bundle.request_id });
  expect(metadata).toMatchObject({ status: "completed", budget_accounted_microusd: 1600 });
  expect(await tool("review_verify", input)).not.toHaveProperty("verification");
  expect(await tool("review", bundle)).toEqual({ status: "conflict" });
  expect(await tool("review_status", { request_id: bundle.request_id }, otherToken)).toEqual({ status: "not_found" });
  const db = await mf.getD1Database("DB");
  const row = await new Ledger(db).get("test", bundle.request_id);
  const stored = JSON.stringify(row);
  expect(stored).not.toMatch(/Private prior claim|Synthetic verification|not-in-this-ledger/);
  expect(stored).not.toContain(input.prior_context_sha256);
  expect(stored).not.toContain(prior.requirements_sha256);
  expect(stored).not.toContain(prior.result_sha256);
  expect(calls).toBe(before + 1);
});

it("negotiates profile pins, rejects stale Worker admissions, and returns frozen metadata", async () => {
  const worker = new Miniflare(workerOptions(2, true, true));
  const before = calls;
  try {
    const db = await worker.getD1Database("DB");
    await migrateLedgerAndProfiles(db);
    const profiles = await worker.dispatchFetch("http://127.0.0.1/profiles", {
      headers: { Host: "127.0.0.1", Authorization: `Bearer ${token}`, [PROFILE_PIN_HEADER]: "1" },
    });
    expect(profiles.status).toBe(200);
    const response = await profiles.json() as any;
    const selected = response.profiles.find((p: any) => p.id === "luna-test");
    const pin = await makeProfilePin("luna-test", 0, cfg.profiles["luna-test"]);
    expect(selected.profile_pin).toEqual(pin);
    const bundle = {
      schema_version: 3 as const, provider: "openai" as const, profile: "luna-test",
      profile_pin: pin, request_id: "worker-pin", task_kind: "code" as const,
      requirements: "Synthetic profile pin", diff: "",
      files: [{ path: "sample.ts", start_line: 1, content: "return 1;" }], input_sha256: "",
    };
    bundle.input_sha256 = await inputHash(bundle);
    const tool = async (name: string, args: unknown) => {
      const result = await decode(await rpc("tools/call", { name, arguments: args }, true, worker));
      return JSON.parse(result.result.content[0].text);
    };
    const { profile_pin: _pin, ...common } = bundle;
    const legacy = { ...common, schema_version: 2 as const, request_id: "worker-pin-legacy" };
    legacy.input_sha256 = await inputHash(legacy);
    expect(await tool("review", legacy)).toMatchObject({ status: "profile_pin_required" });
    const changed = await worker.dispatchFetch("http://127.0.0.1/admin/profiles/luna-test", {
      method: "PUT",
      headers: { Host: "127.0.0.1", Authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ expected_revision: 0, profile: cfg.profiles["luna-test"] }),
    });
    expect(changed.status).toBe(200);
    expect(await tool("review", bundle)).toMatchObject({ status: "profile_mismatch", digest_equal: true });
    expect(await tool("review_status", { request_id: bundle.request_id })).toEqual({ status: "not_found" });
    expect(calls).toBe(before);
    bundle.profile_pin = { ...pin, revision: 1 };
    bundle.input_sha256 = await inputHash(bundle);
    expect(await tool("review", bundle)).toMatchObject({ status: "completed", profile_pin: bundle.profile_pin });
    expect(await tool("review", bundle)).toMatchObject({ status: "completed", profile_pin: bundle.profile_pin, result_replay_available: false });
    const verificationBundle = { ...bundle, request_id: "worker-pin-verify" };
    const hash = (value: string) => createHash("sha256").update(value).digest("hex");
    const prior = {
      request_id: "prior-fixture",
      requirements_sha256: hash(verificationBundle.requirements),
      result_sha256: hash("synthetic prior"),
      findings: [{ index: 4, title: "Fixture", explanation: "Recheck the result" }],
    };
    const verification = {
      bundle: verificationBundle, prior, prior_context_sha256: hash(encodeVerificationContext(prior)),
    };
    expect(await tool("review_verify", verification)).toMatchObject({
      status: "completed", profile_pin: bundle.profile_pin, verification_schema_version: 1,
    });
    expect(await tool("review_verify", verification)).toMatchObject({
      status: "completed", profile_pin: bundle.profile_pin, result_replay_available: false,
    });
    expect(calls).toBe(before + 2);
  } finally {
    await worker.dispose();
  }
}, 20000);
