import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { expect, it, vi } from "vitest";
import { connectRemote } from "../src/client/connection.js";
import { inputHash } from "../src/contracts.js";
import { toolPayload } from "../src/client/tool-result.js";
import { Ledger } from "../src/ledger.js";
import { handleReview } from "../src/service.js";

const token = "synthetic-cancellation-fixture-token";
const modernVersion = "2026-07-28";
const legacyVersion = "2025-11-25";

it("opts the Worker into incoming request signals at its compatibility date", async () => {
  const config = await readFile("wrangler.jsonc", "utf8");
  expect(config).toMatch(/"compatibility_date"\s*:\s*"2026-11-12"/);
  expect(config).toMatch(
    /"compatibility_flags"\s*:\s*\[[^\]]*"enable_request_signal"/,
  );
});

async function listen(listener: RequestListener) {
  const server = createServer(listener).listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    address: `127.0.0.1:${(server.address() as AddressInfo).port}`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function reviewInput(id: string) {
  const args = {
    schema_version: 1 as const,
    request_id: id,
    profile: "luna-test",
    task_kind: "code" as const,
    requirements: id,
    files: [
      { path: "sample.ts", start_line: 1, content: "export const x = 1;" },
    ],
    diff: "",
    input_sha256: "",
  };
  args.input_sha256 = await inputHash(args);
  return args;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function awaitGate(
  gate: Promise<void>,
  description: string,
  timeoutMs = 5_000,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      gate,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(Error(`Timed out waiting for ${description}`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function providerGate() {
  return {
    entered: deferred(),
    closed: deferred(),
    release: deferred(),
    finished: deferred(),
    received: 0,
    disconnected: 0,
    completed: 0,
  };
}

const providerScript = `
  export default {
    fetch(request, env) {
      if (request.url !== "https://api.openai.com/v1/responses")
        return new Response(null, { status: 403 });
      return env.MOCK_PROVIDER.fetch(
        new Request("http://provider.mock/v1/responses", request),
        { signal: request.signal },
      );
    },
  };
`;

async function migrate(db: D1Database) {
  for (const migration of ["0001_ledger.sql", "0002_profiles.sql"]) {
    const sql = await readFile(`migrations/${migration}`, "utf8");
    await db.batch(
      sql
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => db.prepare(s)),
    );
  }
}

async function workerFixture(signalFlag: boolean, providerAddress: string) {
  const config = JSON.parse(await readFile("config.example.json", "utf8"));
  config.hostname = "127.0.0.1";
  config.limits.maxConcurrent = 3;
  return new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          name: "rebut",
          modules: [{ type: "ESModule", path: "dist/worker.js" }],
          compatibilityDate: "2026-11-12",
          compatibilityFlags: [
            "nodejs_compat",
            ...(signalFlag ? ["enable_request_signal"] : []),
          ],
          // Send real HTTP to the Worker rather than through Miniflare's ingress binding.
          unsafeDirectSockets: [{ host: "127.0.0.1", port: 0 }],
          d1Databases: ["DB"],
          bindings: {
            REBUT_CONFIG: JSON.stringify(config),
            AUTH_TOKENS: JSON.stringify({
              test: createHash("sha256").update(token).digest("hex"),
            }),
            OPENAI_API_KEY: "synthetic-provider-key",
          },
          outboundService: "provider-fixture",
        },
        {
          name: "provider-fixture",
          modules: true,
          script: providerScript,
          compatibilityDate: "2026-11-12",
          compatibilityFlags: ["enable_request_signal"],
          serviceBindings: {
            MOCK_PROVIDER: { external: { address: providerAddress, http: {} } },
          },
        },
      ],
    }),
  );
}

async function requestBody(request: AsyncIterable<Buffer>) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

type WireRequest = {
  method: string;
  rpcId?: number;
  version?: string;
  tool?: string;
  reviewId?: string;
  cancelledRpcId?: number;
  disconnected: boolean;
  status?: number;
};

async function wireProxy(
  endpoint: string,
  wire: WireRequest[],
  legacy: boolean,
) {
  return listen(async (req, res) => {
    try {
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      const body = await requestBody(req);
      const envelope = JSON.parse(body);
      const entry: WireRequest = {
        method: envelope.method,
        rpcId: envelope.id,
        version: req.headers["mcp-protocol-version"] as string | undefined,
        tool: envelope.params?.name,
        reviewId:
          envelope.params?.arguments?.request_id ??
          envelope.params?.arguments?.first?.request_id,
        cancelledRpcId: envelope.params?.requestId,
        disconnected: false,
      };
      wire.push(entry);
      if (legacy && entry.method === "server/discover") {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: envelope.id,
            error: { code: -32601, message: "Method not found" },
          }),
        );
        return;
      }
      const upstream = request(
        endpoint,
        { method: "POST", headers: req.headers, agent: false },
        (response) => {
          entry.status = response.statusCode;
          res.writeHead(response.statusCode ?? 502, response.headers);
          response.pipe(res);
        },
      );
      upstream.on("error", () => {
        if (res.destroyed) return;
        if (res.headersSent) res.destroy();
        else res.writeHead(502).end();
      });
      res.once("close", () => {
        if (res.writableEnded) return;
        entry.disconnected = true;
        // A TCP FIN can look like a client that has finished sending and is
        // still waiting for the response. Reset this request's dedicated socket.
        upstream.socket?.resetAndDestroy();
        upstream.destroy();
      });
      upstream.end(body);
    } catch {
      if (!res.destroyed) res.writeHead(500).end();
    }
  });
}

function providerOutcome(model: string) {
  return {
    id: "resp_mock",
    model,
    status: "completed",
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
            text: JSON.stringify({
              summary: "Synthetic review",
              findings: [],
              additional_evidence: [],
            }),
          },
        ],
      },
    ],
  };
}

it.each([
  { tool: "review", signalFlag: true, legacy: false },
  { tool: "review", signalFlag: false, legacy: false },
  { tool: "review", signalFlag: true, legacy: true },
  { tool: "review_many", signalFlag: true, legacy: false },
])(
  "cancels $tool from stdio over HTTP ($signalFlag request signal, $legacy legacy)",
  async ({ tool, signalFlag, legacy }) => {
    const group = tool === "review_many";
    const memberIds = group ? ["cancelled", "cancelled-second"] : ["cancelled"];
    const gates = new Map(
      [...memberIds, "unrelated"].map((id) => [id, providerGate()]),
    );
    const provider = await listen(async (req, res) => {
      try {
        const body = JSON.parse(await requestBody(req));
        const { requirements } = JSON.parse(body.input);
        // Group members share evidence, so distinguish their connections by model.
        const id =
          group && body.model === "gpt-6.2-astra"
            ? "cancelled-second"
            : requirements;
        const gate = gates.get(id);
        if (req.url !== "/v1/responses" || !gate) {
          res.writeHead(404).end();
          return;
        }
        gate.received++;
        res.on("close", () => {
          if (!res.writableFinished) {
            gate.disconnected++;
            gate.closed.resolve();
          }
        });
        res.on("finish", () => {
          gate.completed++;
          gate.finished.resolve();
        });
        gate.entered.resolve();
        await gate.release.promise;
        if (res.destroyed) return;
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify(providerOutcome(body.model)));
      } catch {
        res.writeHead(500).end();
      }
    });
    const mf = await workerFixture(signalFlag, provider.address);
    let proxy: Awaited<ReturnType<typeof wireProxy>> | undefined;
    let directory: string | undefined;
    const caller = new Client(
      { name: "cancel-fixture", version: "1" },
      {
        versionNegotiation: { mode: "legacy" },
      },
    );
    let reader: Client | undefined;
    try {
      await migrate(await mf.getD1Database("DB"));
      const workerEndpoint = new URL(
        "/mcp",
        await mf.unsafeGetDirectURL("rebut"),
      ).href;
      const wire: WireRequest[] = [];
      proxy = await wireProxy(workerEndpoint, wire, legacy);
      directory = await mkdtemp(join(tmpdir(), "rebut-worker-cancel-"));
      await writeFile(
        join(directory, "config.json"),
        JSON.stringify({
          schemaVersion: 1,
          mode: "worker",
          secretStore: "env",
          vaultwardenItem: "unused",
          endpoint: `http://${proxy.address}/mcp`,
        }),
        { mode: 0o600 },
      );
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: ["bin/rebut.mjs", "mcp"],
        env: { REBUT_CONFIG_DIR: directory, REBUT_TOKEN: token },
      });
      await caller.connect(transport);
      reader = await connectRemote({
        endpoint: workerEndpoint,
        loadToken: async () => token,
      });
      const status = async (id: string) =>
        toolPayload(
          await reader!.callTool({
            name: "review_status",
            arguments: { request_id: id },
          }),
        );
      const request = await reviewInput("cancelled");
      const first = {
        ...request,
        schema_version: 2 as const,
        provider: "openai" as const,
      };
      first.input_sha256 = await inputHash(first);
      const args = group
        ? {
            first,
            others: [
              {
                request_id: "cancelled-second",
                profile: "astra-medium",
                provider: "openai",
              },
            ],
          }
        : request;
      const call = { name: tool, arguments: args };
      const unrelated = gates.get("unrelated")!;
      const controller = new AbortController();
      const cancelled = caller.callTool(call, { signal: controller.signal });
      void cancelled.catch(() => {});
      const other = caller.callTool({
        name: "review",
        arguments: await reviewInput("unrelated"),
      });
      void other.catch(() => {});
      await Promise.all(
        [...gates].map(([id, gate]) =>
          awaitGate(gate.entered.promise, `provider to receive ${id}`),
        ),
      );
      const post = wire.find(
        (entry) => entry.tool === tool && entry.reviewId === request.request_id,
      )!;
      expect(post.version).toBe(legacy ? legacyVersion : modernVersion);
      for (const id of memberIds) {
        expect(await status(id)).toMatchObject({ status: "reserved" });
      }
      controller.abort("synthetic cancellation");
      await expect(cancelled).rejects.toThrow("synthetic cancellation");
      const actuallyAborted = signalFlag && !legacy;
      if (legacy) {
        await expect
          .poll(() =>
            wire.find(({ method }) => method === "notifications/cancelled"),
          )
          .toMatchObject({ cancelledRpcId: post.rpcId, status: 202 });
        expect(post.disconnected).toBe(false);
      } else {
        await expect.poll(() => post.disconnected).toBe(true);
        expect(
          wire.some(({ method }) => method === "notifications/cancelled"),
        ).toBe(false);
      }
      if (!actuallyAborted) {
        for (const id of memberIds) gates.get(id)!.release.resolve();
      }
      const state = actuallyAborted ? "unknown" : "completed";
      const recorded = await Promise.all(
        memberIds.map(async (id) => {
          await expect.poll(() => status(id), { timeout: 20_000 }).toMatchObject({ status: state });
          const row = await status(id);
          if (actuallyAborted)
            expect(row).toMatchObject({
              unknown_reason: "execution_aborted",
              budget_accounted_microusd: row?.budget_reserved_microusd,
            });
          return row;
        }),
      );
      // Check the Worker ledger before the mock socket to identify which hop failed.
      await Promise.all(
        memberIds.map(async (id) => {
          const gate = gates.get(id)!;
          if (actuallyAborted) {
            await awaitGate(
              gate.closed.promise,
              `provider connection for ${id} to close`,
              20_000,
            );
          } else {
            await awaitGate(
              gate.finished.promise,
              `provider to complete ${id}`,
            );
          }
        }),
      );
      // The other review shares both the stdio process and remote MCP connection.
      unrelated.release.resolve();
      expect(toolPayload(await other)).toMatchObject({ status: "completed" });
      const replay = toolPayload(await reader.callTool(call));
      const metadata = { status: state, result_replay_available: false };
      expect(replay).toMatchObject(
        group
          ? {
              status: "incomplete",
              reviews: memberIds.map((request_id) => ({
                request_id,
                has_review: false,
                result: metadata,
              })),
            }
          : metadata,
      );
      expect(await Promise.all(memberIds.map(status))).toEqual(recorded);
      for (const id of memberIds) {
        expect(gates.get(id)).toMatchObject({
          received: 1,
          disconnected: actuallyAborted ? 1 : 0,
          completed: actuallyAborted ? 0 : 1,
        });
      }
      expect(unrelated).toMatchObject({
        received: 1,
        disconnected: 0,
        completed: 1,
      });
    } finally {
      for (const gate of gates.values()) gate.release.resolve();
      await Promise.allSettled([caller.close(), reader?.close()]);
      await proxy?.close();
      await mf.dispose();
      await provider.close();
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  },
  30_000,
);

it.each([
  { phase: "before reserve", state: undefined, calls: 0 },
  { phase: "after reserve commit", state: "unknown", calls: 0 },
  { phase: "before settlement commit", state: "completed", calls: 1 },
  { phase: "after settlement commit", state: "completed", calls: 1 },
  { phase: "failed settlement", state: "reserved", calls: 1 },
] as const)(
  "preserves accounting when cancellation arrives $phase",
  async ({ phase, state, calls }) => {
    const mf = await workerFixture(true, "127.0.0.1:1");
    const entered = deferred();
    const release = deferred();
    async function pause() {
      entered.resolve();
      await release.promise;
    }
    try {
      const db = await mf.getD1Database("DB");
      await migrate(db);
      const env = {
        DB: db,
        REBUT_CONFIG: await readFile("config.example.json", "utf8"),
      };
      const args = await reviewInput("phase-review");
      const ledger = new Ledger(db);
      const lookup = () => ledger.get("test", args.request_id);
      const fetcher = vi.fn<typeof fetch>(async () =>
        Response.json(providerOutcome("gpt-6-luna")),
      );
      const controller = new AbortController();
      const options = {
        signal: controller.signal,
        fetcher,
        loadApiKey: async () => {
          if (phase === "before reserve") await pause();
          return "synthetic-provider-key";
        },
      };

      if (phase === "after reserve commit") {
        const reserveAll = Ledger.prototype.reserveAll;
        vi.spyOn(Ledger.prototype, "reserveAll").mockImplementation(
          async function (this: Ledger, ...params) {
            const reservation = await reserveAll.apply(this, params);
            await pause();
            return reservation;
          },
        );
      }
      if (phase.includes("settlement")) {
        const finish = Ledger.prototype.finish;
        vi.spyOn(Ledger.prototype, "finish").mockImplementation(async function (
          this: Ledger,
          ...params
        ) {
          if (phase === "after settlement commit")
            await finish.apply(this, params);
          await pause();
          if (phase === "failed settlement")
            throw Error("synthetic D1 failure");
          if (phase === "before settlement commit")
            await finish.apply(this, params);
        });
      }
      const work = handleReview(args, "test", env, options);
      void work.catch(() => {});
      await awaitGate(entered.promise, phase);
      const before = await lookup();
      if (phase === "before reserve") expect(before).toBeNull();
      else
        expect(before?.state).toBe(
          phase === "after settlement commit" ? "completed" : "reserved",
        );
      controller.abort();
      release.resolve();
      if (phase === "before reserve" || phase === "failed settlement") {
        await expect(work).rejects.toThrow();
      } else {
        expect(await work).toMatchObject({ status: state });
      }

      const recorded = await lookup();
      expect(recorded?.state).toBe(state);
      if (recorded) {
        expect(recorded.reserved_microusd).toBe(before?.reserved_microusd);
        if (state === "unknown" || state === "reserved")
          expect(recorded.charged_microusd).toBe(recorded.reserved_microusd);
        else
          expect(recorded.charged_microusd).toBeLessThan(
            recorded.reserved_microusd,
          );
        if (state === "unknown")
          expect(JSON.parse(recorded.metadata!)).toMatchObject({
            unknown_reason: "execution_aborted_before_dispatch",
          });
        // Existing IDs remain readable even after cancellation and cannot be charged twice.
        expect(await handleReview(args, "test", env, options)).toMatchObject({
          status: state,
        });
        expect(await lookup()).toEqual(recorded);
      }
      expect(fetcher).toHaveBeenCalledTimes(calls);
    } finally {
      release.resolve();
      vi.restoreAllMocks();
      await mf.dispose();
    }
  },
  15_000,
);
