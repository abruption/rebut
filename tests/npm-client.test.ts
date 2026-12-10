import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { Agent, getGlobalDispatcher } from "undici";
import {
  InMemoryTransport,
  McpServer,
  createMcpHandler,
  fromJsonSchema,
} from "@modelcontextprotocol/server";
import type { Transport } from "@modelcontextprotocol/server";
import {
  connectRemote,
  HANDSHAKE_OPTIONS,
  REMOTE_FAILURE_MESSAGE,
  TOOL_CALL_OPTIONS,
  validateEndpoint,
} from "../src/client/connection.js";
import { serveStdio } from "../src/client/stdio.js";
import { ReviewManySchema } from "../src/review-many.js";
import {
  inputHash,
  MAX_INPUT_BYTES,
  ReviewInputSchema,
  type ReviewInput,
} from "../src/contracts.js";

const stdio = vi.hoisted(() => ({
  transport: undefined as Transport | undefined,
  ready: () => {},
}));
vi.mock("@modelcontextprotocol/server/stdio", () => ({
  StdioServerTransport: class {
    constructor() {
      if (!stdio.transport) throw new Error("Missing synthetic transport");
      stdio.ready();
      return stdio.transport;
    }
  },
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  stdio.transport = undefined;
  stdio.ready = () => {};
});

const schema = {
  type: "object" as const,
  properties: {
    request_id: { type: "string" as const },
    source: { type: "string" as const },
  },
  required: ["request_id"],
  additionalProperties: false,
};
const result = {
  content: [{ type: "text" as const, text: "Synthetic review" }],
  structuredContent: { status: "completed", marker: [1, true] },
  _meta: { synthetic: "preserved" },
};
const remoteResult = {
  ...result,
  _meta: {
    ...result._meta,
    "io.modelcontextprotocol/serverInfo": { name: "synthetic", version: "1" },
  },
};
const options = {
  endpoint: "https://synthetic.invalid/mcp",
  loadToken: async () => "synthetic-not-a-credential",
};

function fixture(
  delayMs = 0,
  review?: (input: ReviewInput) => Promise<{ content: typeof result.content }>,
  supportsMany = false,
) {
  const calls: Array<{ name: string; args: unknown }> = [];
  const requests: Array<{ headers: Headers }> = [];
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: "synthetic", version: "1" });
    for (const name of ["review", "review_status", "unrelated_private_tool"]) {
      server.registerTool(
        name,
        {
          description: `Remote ${name}`,
          inputSchema:
            review && name === "review"
              ? ReviewInputSchema
              : fromJsonSchema<Record<string, unknown>>(schema),
        },
        async (args: Record<string, unknown>) => {
          calls.push({ name, args });
          if (review && name === "review")
            return review(ReviewInputSchema.parse(args));
          if (delayMs)
            await new Promise((resolve) => setTimeout(resolve, delayMs));
          return result;
        },
      );
    }
    if (supportsMany) {
      server.registerTool("review_many", { inputSchema: ReviewManySchema }, async (args) => {
        calls.push({ name: "review_many", args });
        return result;
      });
    }
    return server;
  });
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const request = new Request(input, init);
    requests.push({ headers: request.headers });
    return handler.fetch(request as Parameters<typeof handler.fetch>[0]);
  });
  vi.stubGlobal("fetch", fetcher);
  return { calls, requests, fetcher };
}

describe("npm remote connection", () => {
  it.each([
    "https://host.example/mcp",
    "http://localhost:3100/mcp",
    "http://127.0.0.1/mcp",
    "http://[::1]/mcp",
  ])("allows bounded endpoint %s", (endpoint) => {
    expect(validateEndpoint(endpoint)).toBeInstanceOf(URL);
  });
  it.each([
    "http://example.com/mcp",
    "http://127.attacker.invalid/mcp",
    "ftp://localhost/mcp",
    "https://user:pass@example.com/mcp",
    "https://example.com/mcp?",
    "https://example.com/mcp#",
    "https://example.com/mcp?a=b",
    "bad endpoint",
  ])(
    "rejects unsafe endpoint %s before loading credentials",
    async (endpoint) => {
      const loadToken = vi.fn(async () => "synthetic");
      await expect(connectRemote({ endpoint, loadToken })).rejects.toThrow();
      expect(loadToken).not.toHaveBeenCalled();
    },
  );
  it("uses authenticated MCP without changing arguments/results and enforces finite timeouts", async () => {
    const f = fixture();
    const client = await connectRemote(options);
    try {
      expect((await client.listTools()).tools).toHaveLength(3);
      const args = { request_id: "original-id", source: "synthetic source" };
      expect(
        await client.callTool({ name: "review", arguments: args }),
      ).toEqual(result);
      expect(f.calls).toEqual([{ name: "review", args }]);
      expect(
        f.requests.every(
          (request) =>
            request.headers.get("authorization") ===
            "Bearer synthetic-not-a-credential",
        ),
      ).toBe(true);
      expect(
        f.fetcher.mock.calls.every(([, init]) => init?.redirect === "error"),
      ).toBe(true);
      expect(HANDSHAKE_OPTIONS).toEqual({
        timeout: 15000,
        maxTotalTimeout: 15000,
        resetTimeoutOnProgress: false,
      });
      expect(TOOL_CALL_OPTIONS).toEqual({
        timeout: 1830000,
        maxTotalTimeout: 1830000,
        resetTimeoutOnProgress: false,
      });
    } finally {
      await client.close();
    }
  });
  it.each(["legacy", "auto"] as const)(
    "cancels one %s credential lookup without dispatching its review",
    async (negotiation) => {
      const f = fixture();
      let blockNextLookup = false;
      let enter!: () => void;
      let stop!: () => void;
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      const stopped = new Promise<void>((resolve) => {
        stop = resolve;
      });
      const loadToken = vi.fn(async (signal?: AbortSignal) => {
        if (!blockNextLookup) return options.loadToken();
        blockNextLookup = false;
        enter();
        return new Promise<string>((_, reject) => {
          signal!.addEventListener("abort", () => {
            stop();
            reject(Error("Synthetic lookup was cancelled"));
          }, { once: true });
        });
      });
      const client = await connectRemote({ ...options, loadToken }, negotiation);
      loadToken.mockClear();
      const cancellation = new AbortController();
      try {
        blockNextLookup = true;
        const review = client.callTool({
          name: "review",
          arguments: { request_id: "cancel-during-auth" },
        }, { signal: cancellation.signal });
        const rejected = expect(review).rejects.toThrow();
        await entered;
        await client.callTool({
          name: "review_status",
          arguments: { request_id: "cancel-during-auth" },
        });
        cancellation.abort();
        await rejected;
        await stopped;
        expect(loadToken).toHaveBeenCalledTimes(2);
        expect(f.calls).toEqual([{
          name: "review_status",
          args: { request_id: "cancel-during-auth" },
        }]);
      } finally {
        cancellation.abort();
        await client.close();
      }
    },
  );
  it.each([401, 403, 302, 500])(
    "does not retry status %s or disclose response text",
    async (status) => {
      const fetcher = vi.fn<typeof fetch>(
        async () =>
          new Response("private remote error", {
            status,
            headers: { location: "https://another.invalid/mcp" },
          }),
      );
      vi.stubGlobal("fetch", fetcher);
      await expect(connectRemote(options)).rejects.toThrow(
        REMOTE_FAILURE_MESSAGE,
      );
      expect(fetcher).toHaveBeenCalledTimes(1);
    },
  );
  it("enforces tool/list budgets even when callers request longer or progress-reset timeouts", async () => {
    fixture();
    const call = vi
      .spyOn(Client.prototype, "callTool")
      .mockResolvedValue(result);
    const list = vi
      .spyOn(Client.prototype, "listTools")
      .mockResolvedValue({ tools: [] });
    const client = await connectRemote(options);
    try {
      const longer = {
        timeout: 3_600_000,
        maxTotalTimeout: 3_600_000,
        resetTimeoutOnProgress: true,
      };
      await client.listTools(undefined, longer);
      await client.callTool(
        { name: "review_status", arguments: { request_id: "same-id" } },
        longer,
      );
      expect(list).toHaveBeenLastCalledWith(undefined, HANDSHAKE_OPTIONS);
      expect(call).toHaveBeenLastCalledWith(
        { name: "review_status", arguments: { request_id: "same-id" } },
        TOOL_CALL_OPTIONS,
      );
    } finally {
      await client.close();
    }
  });
  it("receives a tool result beyond the former 65-second client deadline without another call", async () => {
    vi.useFakeTimers();
    const f = fixture(90_000);
    const client = await connectRemote(options);
    try {
      const pending = client
        .callTool({
          name: "review_status",
          arguments: { request_id: "same-id" },
        })
        .then(
          (value) => ({ value }),
          (error) => ({ error }),
        );
      await vi.advanceTimersByTimeAsync(90_000);
      expect(await pending).toEqual({ value: result });
      expect(f.calls).toEqual([
        { name: "review_status", args: { request_id: "same-id" } },
      ]);
    } finally {
      await client.close();
    }
  });
  it("bounds a stalled tool at 1830 seconds without another invocation", async () => {
    vi.useFakeTimers();
    const f = fixture(3_600_000);
    const client = await connectRemote(options);
    let settled = false;
    try {
      const pending = client
        .callTool({
          name: "review_status",
          arguments: { request_id: "same-id" },
        })
        .then(
          (value) => {
            settled = true;
            return { value };
          },
          (error) => {
            settled = true;
            return { error };
          },
        );
      await vi.advanceTimersByTimeAsync(1_829_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toHaveProperty("error");
      expect(f.calls).toHaveLength(1);
    } finally {
      await client.close();
    }
  });
  it("uses and destroys a private HTTP dispatcher without changing the global one", async () => {
    const globalDispatcher = getGlobalDispatcher();
    const f = fixture();
    const client = await connectRemote(options);
    const dispatcher = (
      f.fetcher.mock.calls[0]![1] as RequestInit & { dispatcher: Agent }
    ).dispatcher;
    expect(dispatcher).toBeInstanceOf(Agent);
    expect(dispatcher).not.toBe(globalDispatcher);
    await client.close();
    await client.close();
    expect(dispatcher.destroyed).toBe(true);
    expect(getGlobalDispatcher()).toBe(globalDispatcher);
  });
  it("bounds a stalled handshake at fifteen seconds without retrying", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn<typeof fetch>(() => new Promise(() => {}));
    vi.stubGlobal("fetch", fetcher);
    const connecting = connectRemote(options);
    const failure = expect(connecting).rejects.toThrow(REMOTE_FAILURE_MESSAGE);
    await vi.advanceTimersByTimeAsync(15000);
    await failure;
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe("npm stdio bridge", () => {
  it("exposes only review tools, preserves schema and data, and closes both transports", async () => {
    const f = fixture();
    const [local, serverSide] = InMemoryTransport.createLinkedPair();
    stdio.transport = serverSide;
    const ready = new Promise<void>((resolve) => {
      stdio.ready = resolve;
    });
    const running = serveStdio(options);
    await ready;
    const client = new Client({ name: "synthetic-host", version: "1" });
    await client.connect(local);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual([
        "review",
        "review_status",
        "review_pair",
      ]);
      expect(tools.slice(0, 2).map((tool) => tool.inputSchema)).toEqual([
        schema,
        schema,
      ]);
      expect(tools[0]?.description).toContain("explicitly opts in");
      expect(tools[0]?.description).toContain("luna-test (gpt-6-luna)");
      expect(tools[1]?.description).toBe("Remote review_status");
      const args = { request_id: "keep-this-id", source: "synthetic" };
      expect(
        await client.callTool({ name: "review", arguments: args }),
      ).toEqual(remoteResult);
      expect(f.calls).toEqual([{ name: "review", args }]);
      // Transport failures are sanitized instead of exposing remote exception messages.
      f.fetcher.mockRejectedValueOnce(
        new Error("private token/source failure"),
      );
      expect(
        await client.callTool({
          name: "review_status",
          arguments: { request_id: "keep-this-id" },
        }),
      ).toEqual({
        isError: true,
        content: [{ type: "text", text: REMOTE_FAILURE_MESSAGE }],
      });
      expect(f.calls).toHaveLength(1);
    } finally {
      await client.close();
      await running;
    }
  });
  it("dispatches a valid pair concurrently with the same evidence and preserves the first result after uncertainty", async () => {
    let bothEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      bothEntered = resolve;
    });
    const incoming: ReviewInput[] = [];
    const f = fixture(0, async (input) => {
      incoming.push(input);
      if (incoming.length === 2) bothEntered();
      await entered;
      if (input.provider === "anthropic")
        throw Error("synthetic interrupted review");
      return {
        ...result,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              status: "completed",
              review: { summary: "from first" },
            }),
          },
        ],
      };
    });
    const [local, serverSide] = InMemoryTransport.createLinkedPair();
    stdio.transport = serverSide;
    const ready = new Promise<void>((resolve) => {
      stdio.ready = resolve;
    });
    const running = serveStdio({ ...options, reviewUnavailable: true });
    await ready;
    const client = new Client({ name: "synthetic-pair-host", version: "1" });
    await client.connect(local);
    const first: ReviewInput = {
      schema_version: 2,
      provider: "openai",
      request_id: "pair-a",
      profile: "luna-test",
      task_kind: "code",
      requirements: "Frozen acceptance criteria",
      files: [{ path: "sample.ts", start_line: 1, content: "return 1;" }],
      diff: "Frozen diff",
      input_sha256: "",
    };
    first.input_sha256 = await inputHash(first);
    const second = {
      request_id: "pair-b",
      profile: "claude-medium",
      provider: "anthropic",
    };
    const pair = (first: ReviewInput, secondArgs: typeof second) =>
      client.callTool(
        { name: "review_pair", arguments: { first, second: secondArgs } },
        { timeout: 2500 },
      );
    try {
      for (const invalid of [
        [first, { ...second, profile: first.profile }],
        [first, { ...second, request_id: first.request_id }],
        [{ ...first, input_sha256: "f".repeat(64) }, second],
      ] as const) {
        expect((await pair(invalid[0], invalid[1])).isError).toBe(true);
      }
      const { provider: _provider, ...legacyEvidence } = first;
      const legacy: ReviewInput = { ...legacyEvidence, schema_version: 1 };
      expect((await pair(legacy, second)).isError).toBe(true);
      const oversizedSecond = {
        ...first,
        files: [{ path: "sample.ts", start_line: 1, content: "" }],
      };
      const byteLength = new TextEncoder().encode(
        JSON.stringify(oversizedSecond),
      ).byteLength;
      oversizedSecond.files[0]!.content = "x".repeat(
        MAX_INPUT_BYTES - byteLength,
      );
      oversizedSecond.input_sha256 = await inputHash(oversizedSecond);
      const tooLarge = await pair(oversizedSecond, second);
      expect(tooLarge.isError).toBe(true);
      expect(
        JSON.parse((tooLarge.content[0] as { text: string }).text),
      ).toEqual({
        status: "invalid_second_bundle",
      });
      expect(f.calls).toHaveLength(0);
      const outcome = await pair(first, second);
      expect(
        JSON.parse((outcome.content[0] as { text: string }).text),
      ).toMatchObject({
        status: "partial",
        reviews: [
          {
            request_id: "pair-a",
            provider: "openai",
            has_review: true,
            result: { status: "completed" },
          },
          {
            request_id: "pair-b",
            provider: "anthropic",
            has_review: false,
            result: { status: "unknown" },
          },
        ],
      });
      expect(incoming).toHaveLength(2);
      expect(
        incoming.find((input) => input.request_id === first.request_id),
      ).toEqual(first);
      const other = incoming.find(
        (input) => input.request_id === second.request_id,
      )!;
      expect(other).toEqual({
        ...first,
        ...second,
        input_sha256: await inputHash(other),
      });
      expect(other.input_sha256).not.toBe(first.input_sha256);
      await client.callTool({
        name: "review_status",
        arguments: { request_id: second.request_id },
      });
      expect(f.calls).toHaveLength(3);
      expect(f.calls.at(-1)).toEqual({
        name: "review_status",
        args: { request_id: second.request_id },
      });
    } finally {
      bothEntered();
      await client.close();
      await running;
    }
  });
  it("forwards one explicit group even when the shared review preference is unavailable", async () => {
    const fixtureServer = fixture(0, undefined, true);
    const [local, serverSide] = InMemoryTransport.createLinkedPair();
    stdio.transport = serverSide;
    const ready = new Promise<void>((resolve) => {
      stdio.ready = resolve;
    });
    const running = serveStdio({ ...options, reviewUnavailable: true });
    await ready;
    const client = new Client({ name: "synthetic-group-host", version: "1" });
    await client.connect(local);
    try {
      const first: ReviewInput = {
        schema_version: 2, provider: "openai", request_id: "group-a",
        profile: "luna-test", task_kind: "code", requirements: "Preserve value",
        files: [{ path: "sample.ts", start_line: 1, content: "return 1;" }],
        diff: "", input_sha256: "",
      };
      first.input_sha256 = await inputHash(first);
      const args = {
        first, others: [{ request_id: "group-b", profile: "claude-medium", provider: "anthropic" }],
      };
      expect(await client.callTool({ name: "review_many", arguments: args })).toEqual(remoteResult);
      expect(fixtureServer.calls).toEqual([{ name: "review_many", args }]);
    } finally {
      await client.close();
      await running;
    }
  });
  it("forwards frozen reviews and status despite an unavailable shared preference", async () => {
    const rejected = {
      content: [{
        type: "text" as const,
        text: JSON.stringify({ status: "profile_not_allowed" }),
      }],
    };
    const f = fixture(0, async (input) =>
      input.profile === "missing-profile" ? rejected : result,
    );
    const [local, serverSide] = InMemoryTransport.createLinkedPair();
    stdio.transport = serverSide;
    const ready = new Promise<void>((resolve) => {
      stdio.ready = resolve;
    });
    const running = serveStdio({ ...options, reviewUnavailable: true });
    await ready;
    const client = new Client({ name: "synthetic-host", version: "1" });
    await client.connect(local);
    try {
      const tools = (await client.listTools()).tools;
      expect(tools.map((t) => t.name)).toEqual([
        "review",
        "review_status",
        "review_pair",
      ]);
      expect(tools.find((tool) => tool.name === "review")?.description).toContain(
        "The shared review preference is unavailable.",
      );
      const bundle: ReviewInput = {
        schema_version: 2,
        provider: "anthropic",
        request_id: "original-review",
        profile: "claude-medium",
        task_kind: "code",
        requirements: "Frozen requirements\nAC-1: Keep order.",
        files: [{ path: "src/example.ts", start_line: 7, content: "const value = 1;\n" }],
        diff: "+const value = 1;\n",
        input_sha256: "",
        result_format: { version: 2, criterion_ids: ["AC-1"] },
      };
      bundle.input_sha256 = await inputHash(bundle);
      const review = (input: ReviewInput) =>
        client.callTool({ name: "review", arguments: input });
      const { profile: _profile, ...missingProfile } = bundle;
      expect((await client.callTool({
        name: "review", arguments: missingProfile,
      })).isError).toBe(true);
      expect(f.calls).toHaveLength(0);
      expect(await review(bundle)).toEqual(remoteResult);
      // Duplicates must reach the Worker rather than be cached or reidentified here.
      expect(await review(bundle)).toEqual(remoteResult);
      const invalid = {
        ...bundle,
        request_id: "invalid-review",
        profile: "missing-profile",
      };
      expect(await review(invalid)).toEqual({
        ...rejected,
        _meta: { "io.modelcontextprotocol/serverInfo": { name: "synthetic", version: "1" } },
      });
      expect(
        await client.callTool({
          name: "review_status",
          arguments: { request_id: bundle.request_id },
        }),
      ).toEqual(remoteResult);
      expect(f.calls).toEqual([
        { name: "review", args: bundle },
        { name: "review", args: bundle },
        { name: "review", args: invalid },
        { name: "review_status", args: { request_id: bundle.request_id } },
      ]);
      expect(f.requests.length).toBeGreaterThan(0);
      expect(f.requests.every(({ headers }) =>
        headers.get("authorization") === "Bearer synthetic-not-a-credential",
      )).toBe(true);
    } finally {
      await client.close();
      await running;
    }
  });
  it.each(["EOF", "SIGINT", "SIGTERM"])(
    "cleans up on %s without writing non-MCP stdout",
    async (event) => {
      fixture();
      const { StdioServerTransport } = await vi.importActual<
        typeof import("@modelcontextprotocol/server/stdio")
      >("@modelcontextprotocol/server/stdio");
      const input = new PassThrough();
      const output = new PassThrough();
      const chunks: Buffer[] = [];
      output.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      stdio.transport = new StdioServerTransport(input, output);
      const ready = new Promise<void>((resolve) => {
        stdio.ready = resolve;
      });
      const beforeInt = process.listenerCount("SIGINT");
      const beforeTerm = process.listenerCount("SIGTERM");
      const running = serveStdio(options);
      await ready;
      await Promise.resolve();
      if (event === "EOF") input.end();
      else process.emit(event as "SIGINT" | "SIGTERM");
      await running;
      expect(process.listenerCount("SIGINT")).toBe(beforeInt);
      expect(process.listenerCount("SIGTERM")).toBe(beforeTerm);
      expect(Buffer.concat(chunks).toString()).toBe("");
    },
  );
});
