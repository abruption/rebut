import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { makeProfilePin } from "../src/profile-pin.js";
import { inputHash } from "../src/contracts.js";
import { Ledger } from "../src/ledger.js";
import { handleReviewResume } from "../src/service.js";

const token = "synthetic-background-token";
const otherToken = "synthetic-background-other";
const handle = "v1_synthetic_interaction_1";
const output = {
  summary: "Synthetic private review output",
  findings: [],
  additional_evidence: [],
};
const carbon = {
  provider: "gemini",
  model: "gemini-4-carbon",
  reasoning: "medium",
  maxOutputTokens: 1024,
  inputMicrousdPerMillion: 4_000_000,
  outputMicrousdPerMillion: 20_000_000,
  priceVersion: "fixture",
};
const cfg = JSON.parse(readFileSync("config.example.json", "utf8"));
cfg.hostname = "127.0.0.1";
cfg.limits.maxConcurrent = 3;
cfg.profiles["carbon-one"] = carbon;
cfg.profiles["carbon-two"] = carbon;
const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");

type Mode =
  | "pending"
  | "complete"
  | "overcap"
  | "not_found"
  | "transient"
  | "create_error"
  | "unrecognized"
  | "delete_missing";
async function harness(enabled = true, pinAdmission = false) {
  const directory = await mkdtemp(join(tmpdir(), "codex-background-test-"));
  await chmod(directory, 0o700);
  let mode: Mode = "pending";
  const calls: { method: string; url: string; body?: unknown }[] = [];
  const options = () =>
    convertV4MiniflareOptions({
      resourcePersistencePath: directory,
      workers: [
        {
          name: "rebut",
          modules: [{ type: "ESModule", path: "dist/worker.js" }],
          compatibilityDate: "2026-11-12",
          compatibilityFlags: ["nodejs_compat", "enable_request_signal"],
          d1Databases: ["DB"],
          bindings: {
            REBUT_CONFIG: JSON.stringify(cfg),
            AUTH_TOKENS: JSON.stringify({
              test: digest(token),
              other: digest(otherToken),
            }),
            GEMINI_API_KEY: "fake-gemini",
            OPENAI_API_KEY: "fake-openai",
            REBUT_CARBON_BACKGROUND: enabled ? "true" : "false",
            REBUT_PROFILE_PIN_ADMISSION: pinAdmission ? "true" : "false",
          },
          outboundService: async (req) => {
            const method = req.method;
            const call: { method: string; url: string; body?: unknown } = {
              method,
              url: req.url,
            };
            calls.push(call);
            if (method === "POST") call.body = await req.json();
            if (
              req.url ===
              "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-carbon:streamGenerateContent?alt=sse"
            ) {
              const response = {
                modelVersion: carbon.model,
                usageMetadata: {
                  promptTokenCount: 100,
                  candidatesTokenCount: 20,
                  totalTokenCount: 120,
                },
                candidates: [
                  {
                    finishReason: "STOP",
                    content: {
                      role: "model",
                      parts: [{ text: JSON.stringify(output) }],
                    },
                  },
                ],
              };
              return new Response(`data: ${JSON.stringify(response)}\n\n`, {
                headers: { "content-type": "text/event-stream" },
              });
            }
            expect(req.url).toMatch(
              /^https:\/\/generativelanguage\.googleapis\.com\/v1\/interactions(?:\/v1_synthetic_interaction_1)?$/,
            );
            expect(req.headers.get("x-goog-api-key")).toBe("fake-gemini");
            if (method === "POST") {
              if (mode === "create_error")
                return new Response("fixture create error", { status: 503 });
              return Response.json({
                id: handle,
                model: carbon.model,
                status: "in_progress",
              });
            }
            if (method === "DELETE")
              return mode === "delete_missing"
                ? new Response(null, { status: 404 })
                : Response.json({});
            if (mode === "not_found")
              return new Response("fixture missing", { status: 404 });
            if (mode === "transient")
              return new Response("fixture transient", { status: 503 });
            if (mode === "pending")
              return Response.json({
                id: handle,
                model: carbon.model,
                status: "in_progress",
              });
            const count = mode === "overcap" ? 4000 : 30;
            return Response.json({
              id: handle,
              model: carbon.model,
              status: "completed",
              steps: [
                {
                  type: "user_input",
                  content: [
                    { type: "text", text: "Synthetic private input material" },
                  ],
                },
                ...(mode === "unrecognized"
                  ? [{ type: "unrecognized_type" }]
                  : []),
                {
                  type: "model_output",
                  content: [{ type: "text", text: JSON.stringify(output) }],
                },
              ],
              usage: {
                total_input_tokens: 100,
                total_output_tokens: count,
                total_cached_tokens: 0,
                total_thought_tokens: 10,
                total_tool_use_tokens: 0,
                total_tokens: 110 + count,
              },
            });
          },
        },
      ],
    });
  let worker = new Miniflare(options());
  const db = await worker.getD1Database("DB");
  for (const file of [
    "0001_ledger.sql",
    "0002_profiles.sql",
    "0003_budget_cycle.sql",
    "0004_profile_list_generation.sql",
    "0005_carbon_interactions.sql",
  ]) {
    const migration = readFileSync(`migrations/${file}`, "utf8");
    const trigger = migration.indexOf("CREATE TRIGGER");
    const ordinary = trigger < 0 ? migration : migration.slice(0, trigger);
    for (const sql of ordinary
      .split(";")
      .map((x) => x.trim())
      .filter(
        (x) =>
          x && !x.split("\n").every((line) => line.trim().startsWith("--")),
      ))
      await db.prepare(sql).run();
    if (trigger >= 0) await db.prepare(migration.slice(trigger)).run();
  }
  async function tool(name: string, args: unknown, bearer = token) {
    const response = await worker.dispatchFetch("http://127.0.0.1/mcp", {
      method: "POST",
      headers: {
        Host: "127.0.0.1",
        "content-type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-03-26",
        Authorization: `Bearer ${bearer}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    const text = await response.text();
    const raw = text.startsWith("event:")
      ? text
          .split("\n")
          .find((line) => line.startsWith("data:"))!
          .slice(5)
      : text;
    const envelope = JSON.parse(raw);
    return envelope.result?.content?.[0]?.text
      ? JSON.parse(envelope.result.content[0].text)
      : envelope;
  }
  return {
    calls,
    tool,
    database: () => worker.getD1Database("DB"),
    setMode(value: Mode) {
      mode = value;
    },
    setPinAdmission(value: boolean) {
      pinAdmission = value;
    },
    async coldRestart() {
      await worker.dispose();
      worker = new Miniflare(options());
    },
    async row(id: string) {
      return (await worker.getD1Database("DB"))
        .prepare(
          "SELECT * FROM requests WHERE principal = ? AND request_id = ?",
        )
        .bind("test", id)
        .first();
    },
    async close() {
      await worker.dispose();
      await rm(directory, { recursive: true, force: true });
    },
  };
}
async function input(id: string, background = true) {
  const value = {
    schema_version: 2 as const,
    provider: "gemini" as const,
    profile: "carbon-one",
    request_id: id,
    task_kind: "code" as const,
    requirements: "Synthetic private input material",
    diff: "",
    input_sha256: "",
    files: [
      {
        path: "fixture.ts",
        start_line: 1,
        content: "const privateFixture = 1;",
      },
    ],
    ...(background ? { gemini_background: true as const } : {}),
  };
  value.input_sha256 = await inputHash(value);
  return value;
}
const methodCount = (calls: { method: string }[], method: string) =>
  calls.filter((c) => c.method === method).length;

it("leaves the existing background reservation intact after a cancelled GET and settles on retry", async () => {
  const h = await harness();
  try {
    const request = await input("background-cancel");
    expect(await h.tool("review", request)).toMatchObject({ status: "reserved", background_state: "submitted" });
    const before = await h.row(request.request_id);
    const controller = new AbortController();
    const fetcher = vi.fn<typeof fetch>(() => new Promise(() => {}));
    const work = handleReviewResume(request, "test", {
      DB: await h.database(), REBUT_CONFIG: JSON.stringify(cfg), GEMINI_API_KEY: "fake-gemini",
    }, { signal: controller.signal, fetcher });
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    controller.abort();
    expect(await work).toMatchObject({ status: "reserved", background_state: "lookup_unavailable" });
    expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(await h.row(request.request_id)).toEqual(before);
    h.setMode("complete");
    expect(await h.tool("review_resume", request)).toMatchObject({ status: "completed", review: output });
    const settled = await h.row(request.request_id);
    expect(settled).toMatchObject({ state: "completed", background_interaction_id: handle });
    expect(Number(settled!.charged_microusd)).toBeGreaterThan(0);
    expect(await h.tool("review_resume", request)).toMatchObject({ status: "completed" });
    expect((await h.row(request.request_id))!.charged_microusd).toBe(settled!.charged_microusd);
    expect(methodCount(h.calls, "POST")).toBe(1);
    expect(methodCount(h.calls, "DELETE")).toBe(0);
    expect(fetcher.mock.calls[0]?.[0]).toBe(`https://generativelanguage.googleapis.com/v1/interactions/${handle}`);
  } finally {
    await h.close();
  }
});

it("persists a single submission through cold start, reconciles once, replays, and acknowledges", async () => {
  const h = await harness();
  try {
    const request = await input("background-cold");
    const starts = await Promise.all([
      h.tool("review", request),
      h.tool("review", request),
    ]);
    expect(
      starts.some(
        (r) => r.status === "reserved" && r.background_state === "submitted",
      ),
    ).toBe(true);
    expect(methodCount(h.calls, "POST")).toBe(1);
    expect(JSON.stringify(starts)).not.toContain(handle);
    expect(
      await h.tool("review_ack", { request_id: request.request_id }),
    ).toMatchObject({ status: "not_ready" });
    expect(methodCount(h.calls, "DELETE")).toBe(0);
    const initial = await h.row(request.request_id);
    expect(initial).toMatchObject({
      background_interaction_id: handle,
      state: "reserved",
    });
    expect(JSON.stringify(initial)).not.toMatch(
      /Synthetic private input material|privateFixture|Synthetic private review output/,
    );
    await h.coldRestart();
    const beforeStatus = h.calls.length;
    expect(
      await h.tool("review_status", { request_id: request.request_id }),
    ).toMatchObject({ status: "reserved" });
    expect(h.calls).toHaveLength(beforeStatus);
    expect(await h.tool("review_resume", request)).toMatchObject({
      status: "reserved",
    });
    expect(methodCount(h.calls, "POST")).toBe(1);
    h.setMode("complete");
    const results = await Promise.all([
      h.tool("review_resume", request),
      h.tool("review_resume", request),
    ]);
    expect(
      results.some(
        (r) => r.status === "completed" && r.review?.summary === output.summary,
      ),
    ).toBe(true);
    const settled = await h.row(request.request_id);
    expect(settled).toMatchObject({ state: "completed" });
    expect(Number(settled!.charged_microusd)).toBeGreaterThan(0);
    expect(JSON.stringify(settled)).not.toMatch(
      /Synthetic private input material|privateFixture|Synthetic private review output/,
    );
    const charged = settled!.charged_microusd;
    expect(await h.tool("review_resume", request)).toMatchObject({
      status: "completed",
      review: output,
    });
    expect((await h.row(request.request_id))!.charged_microusd).toBe(charged);
    expect(
      await h.tool("review_ack", { request_id: request.request_id }),
    ).toMatchObject({ status: "deleted" });
    expect(methodCount(h.calls, "DELETE")).toBe(1);
    const count = h.calls.length;
    expect(await h.tool("review_resume", request)).toMatchObject({
      status: "deleted",
    });
    expect(h.calls).toHaveLength(count);
  } finally {
    await h.close();
  }
}, 30000);

it.each(["not_found", "transient"] as const)(
  "retains a resumable reservation after %s lookup",
  async (mode) => {
    const h = await harness();
    try {
      const request = await input(`background-${mode}`);
      await h.tool("review", request);
      const original = await h.row(request.request_id);
      h.setMode(mode);
      expect(await h.tool("review_resume", request)).toMatchObject({
        status: "reserved",
        background_state: "lookup_unavailable",
      });
      expect(await h.row(request.request_id)).toMatchObject({
        state: "reserved",
        background_interaction_id: handle,
        charged_microusd: original!.charged_microusd,
      });
      h.setMode("complete");
      expect(await h.tool("review_resume", request)).toMatchObject({
        status: "completed",
        review: output,
      });
      expect(methodCount(h.calls, "POST")).toBe(1);
    } finally {
      await h.close();
    }
  },
  30000,
);

it("blocks wrong principal and wrong hash before provider lookup", async () => {
  const h = await harness();
  try {
    const request = await input("background-auth");
    await h.tool("review", request);
    const changed = { ...request, requirements: "changed material" };
    changed.input_sha256 = await inputHash(changed);
    const before = h.calls.length;
    expect((await h.tool("review_resume", changed)).status).not.toBe(
      "completed",
    );
    expect(
      (await h.tool("review_resume", request, otherToken)).status,
    ).not.toBe("completed");
    expect(
      (
        await h.tool(
          "review_ack",
          { request_id: request.request_id },
          otherToken,
        )
      ).status,
    ).not.toBe("deleted");
    expect(h.calls).toHaveLength(before);
    expect((await h.row(request.request_id))!.background_interaction_id).toBe(
      handle,
    );
  } finally {
    await h.close();
  }
}, 30000);

it("keeps ambiguous create uncertain without another paid submission", async () => {
  const h = await harness();
  try {
    h.setMode("create_error");
    const request = await input("background-create-error");
    expect(await h.tool("review", request)).toMatchObject({
      status: "unknown",
    });
    expect(await h.tool("review", request)).toMatchObject({
      status: "unknown",
    });
    expect(methodCount(h.calls, "POST")).toBe(1);
    expect((await h.row(request.request_id))!.state).toBe("unknown");
  } finally {
    await h.close();
  }
}, 30000);

it("recovers an unverified terminal response using the existing provider handle", async () => {
  const h = await harness();
  try {
    const request = await input("background-unknown-known-handle");
    await h.tool("review", request);
    h.setMode("unrecognized");
    const unverified = await h.tool("review_resume", request);
    expect(unverified).toMatchObject({
      status: "unknown",
      background_state: "lookup_unconfirmed",
    });
    expect(await h.row(request.request_id)).toMatchObject({
      state: "unknown",
      background_interaction_id: handle,
      charged_microusd: unverified.budget_reserved_microusd,
    });
    h.setMode("complete");
    expect(await h.tool("review_resume", request)).toMatchObject({
      status: "completed",
      review: output,
      budget_accounted_microusd: 1_200,
    });
    expect((await h.row(request.request_id))!.charged_microusd).toBe(1_200);
    expect(methodCount(h.calls, "POST")).toBe(1);
    expect(methodCount(h.calls, "GET")).toBe(2);
  } finally {
    await h.close();
  }
}, 30000);

it("requires explicit discard for unverified results and reports provider deletion uncertainty", async () => {
  const h = await harness();
  try {
    const request = await input("background-explicit-discard");
    await h.tool("review", request);
    h.setMode("unrecognized");
    const unverified = await h.tool("review_resume", request);
    expect(unverified.status).toBe("unknown");
    const ack = { request_id: request.request_id };
    expect(await h.tool("review_ack", ack)).toEqual({ status: "not_ready" });
    expect(methodCount(h.calls, "DELETE")).toBe(0);
    h.setMode("delete_missing");
    expect(
      await h.tool("review_ack", { ...ack, discard_unverified: true }),
    ).toEqual({
      status: "deletion_unconfirmed",
      deletion_http_status: 404,
    });
    expect((await h.row(request.request_id))!.background_deleted_at).toBeNull();
    h.setMode("complete");
    expect(
      await h.tool("review_ack", { ...ack, discard_unverified: true }),
    ).toEqual({ status: "deleted" });
    expect(await h.tool("review_resume", request)).toMatchObject({
      status: "deleted",
      budget_accounted_microusd: unverified.budget_accounted_microusd,
    });
    expect(methodCount(h.calls, "POST")).toBe(1);
  } finally {
    await h.close();
  }
}, 30000);

it("keeps a concurrent accounting correction when a settlement uses an older row", async () => {
  const h = await harness();
  try {
    const request = await input("background-accounting-cas");
    await h.tool("review", request);
    h.setMode("unrecognized");
    expect((await h.tool("review_resume", request)).status).toBe("unknown");
    const db = await h.database();
    const ledger = new Ledger(db);
    const prior = (await ledger.get("test", request.request_id))!;
    const corrected = prior.reserved_microusd + 1_000;
    await db
      .prepare(
        "UPDATE requests SET charged_microusd=? WHERE principal=? AND request_id=?",
      )
      .bind(corrected, "test", request.request_id)
      .run();
    expect(
      await ledger.finishBackground(prior, "completed", 1_200, {}),
    ).toBeNull();
    expect(await ledger.get("test", request.request_id)).toMatchObject({
      state: "unknown",
      charged_microusd: corrected,
    });
  } finally {
    await h.close();
  }
}, 30000);

it("accounts terminal output over the cap without exposing a review", async () => {
  const h = await harness();
  try {
    const request = await input("background-overcap");
    await h.tool("review", request);
    h.setMode("overcap");
    const result = await h.tool("review_resume", request);
    expect(result).toMatchObject({
      status: "invalid_output",
      invalid_output_reason: "usage_over_cap",
    });
    expect(result.review).toBeUndefined();
    const row = await h.row(request.request_id);
    expect(Number(row!.charged_microusd)).toBeGreaterThan(
      Number(row!.reserved_microusd),
    );
    expect(methodCount(h.calls, "POST")).toBe(1);
  } finally {
    await h.close();
  }
}, 30000);

it("does not start interactions when the Worker gate is disabled", async () => {
  const h = await harness(false);
  try {
    const request = await input("background-disabled");
    const result = await h.tool("review", request);
    expect(result.status).not.toBe("reserved");
    expect(h.calls.filter((c) => c.url.includes("/interactions"))).toHaveLength(
      0,
    );
  } finally {
    await h.close();
  }
}, 30000);

it("requires individual background consent for group siblings", async () => {
  const h = await harness();
  try {
    const first = await input("background-group-first");
    const result = await h.tool("review_many", {
      first,
      others: [
        {
          request_id: "background-group-other",
          provider: "gemini",
          profile: "carbon-two",
        },
      ],
    });
    expect(result.status).toBe("partial");
    expect(result.reviews[0].result).toMatchObject({
      status: "reserved",
      background_state: "submitted",
    });
    expect(result.reviews[1].result.status).toBe("completed");
    expect(
      h.calls.filter(
        (c) => c.url.includes("/interactions") && c.method === "POST",
      ),
    ).toHaveLength(1);
    expect(
      h.calls.filter((c) => c.url.includes(":streamGenerateContent")),
    ).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain(handle);
  } finally {
    await h.close();
  }
}, 30000);

it("recovers an admitted pinned background review after new admission is disabled", async () => {
  const h = await harness(true, true);
  try {
    const request = {
      ...await input("pinned-background"),
      schema_version: 3 as const,
      profile_pin: await makeProfilePin("carbon-one", 0, { ...carbon, provider: "gemini" }),
    };
    request.input_sha256 = await inputHash(request);
    expect(await h.tool("review", request)).toMatchObject({
      status: "reserved", profile_pin: request.profile_pin,
    });
    h.setPinAdmission(false);
    await h.coldRestart();
    expect(await h.tool("review", { ...request, request_id: "pinned-new" })).toMatchObject({ status: "profile_pin_unavailable" });
    expect(await h.tool("review_status", { request_id: "pinned-new" })).toMatchObject({ status: "not_found" });
    expect(await h.tool("review", request)).toMatchObject({ status: "reserved", profile_pin: request.profile_pin });
    h.setMode("complete");
    expect(await h.tool("review_resume", request)).toMatchObject({ status: "completed", profile_pin: request.profile_pin, review: output });
    expect(await h.tool("review_status", { request_id: request.request_id })).toMatchObject({ status: "completed", profile_pin: request.profile_pin });
    expect(methodCount(h.calls, "POST")).toBe(1);
  } finally {
    await h.close();
  }
}, 20000);
