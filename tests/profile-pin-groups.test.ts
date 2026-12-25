import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/client";
import {
  createMcpHandler,
  InMemoryTransport,
  McpServer,
  type Transport,
} from "@modelcontextprotocol/server";
import {
  inputHash,
  ReviewInputSchema,
  type ReviewInput,
} from "../src/contracts.js";
import {
  expandReviewMany,
  ReviewManySchema,
  type ReviewMany,
} from "../src/review-many.js";
import { registerReviewPair } from "../src/client/review-pair.js";
import { serveStdio } from "../src/client/stdio.js";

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
  stdio.transport = undefined;
  stdio.ready = () => {};
});

async function groupFixture() {
  const first: ReviewInput = {
    schema_version: 3,
    request_id: "group-a",
    profile: "carbon-test",
    provider: "gemini",
    profile_pin: { revision: 1, digest_version: 1, digest: "a".repeat(64) },
    gemini_background: true,
    task_kind: "code",
    requirements: "Preserve value",
    files: [{ path: "sample.ts", start_line: 1, content: "return 1;" }],
    diff: "",
    input_sha256: "",
  };
  first.input_sha256 = await inputHash(first);
  const second: ReviewMany["others"][number] = {
    request_id: "group-b",
    profile: "claude-medium",
    provider: "anthropic",
    profile_pin: { revision: 3, digest_version: 1, digest: "b".repeat(64) },
    input_sha256: "",
  };
  const { gemini_background: _consent, ...evidence } = first;
  second.input_sha256 = await inputHash({ ...evidence, ...second });
  return { first, second, group: { first, others: [second] } };
}

async function legacyGroup(first: ReviewInput) {
  const { profile_pin: _pin, ...evidence } = first;
  const legacy: ReviewInput = { ...evidence, schema_version: 2 };
  legacy.input_sha256 = await inputHash(legacy);
  return {
    first: legacy,
    others: [
      {
        request_id: "group-b",
        profile: "claude-medium",
        provider: "anthropic" as const,
      },
    ],
  };
}

const groupResult = {
  isError: true,
  content: [
    {
      type: "text" as const,
      text: JSON.stringify({
        status: "partial",
        ledger_unconfirmed: ["group-b"],
      }),
    },
  ],
  structuredContent: { status: "partial", ledger_unconfirmed: ["group-b"] },
  _meta: { synthetic: "preserved" },
};

function readStatus(result: Awaited<ReturnType<Client["callTool"]>>) {
  const content = result.content[0];
  if (content?.type !== "text") throw new Error("Missing text result");
  return JSON.parse(content.text).status;
}

describe("profile-pinned group descriptors", () => {
  it("expands the frozen per-member hashes and does not copy the first pin or consent", async () => {
    const { first, group, second } = await groupFixture();
    const expanded = await expandReviewMany(ReviewManySchema.parse(group));
    expect(expanded.status).toBe("valid");
    if (expanded.status !== "valid") throw new Error("Invalid group fixture");
    expect(expanded.inputs[0]).toEqual(first);
    const { gemini_background: _consent, ...evidence } = first;
    expect(expanded.inputs[1]).toEqual({ ...evidence, ...second });
    expect(expanded.inputs[1].gemini_background).toBeUndefined();
    expect(expanded.inputs[1].profile_pin).toEqual(second.profile_pin);
    expect(expanded.inputs[1].input_sha256).toBe(second.input_sha256);

    for (const changed of [
      { ...second, input_sha256: first.input_sha256 },
      { ...second, profile_pin: first.profile_pin },
      { ...second, profile: "renamed-profile" },
    ]) {
      expect(
        await expandReviewMany(
          ReviewManySchema.parse({ first, others: [changed] }),
        ),
      ).toEqual({ status: "input_hash_mismatch" });
    }
    for (const missing of [
      { ...second, profile_pin: undefined },
      { ...second, input_sha256: undefined },
    ]) {
      expect(
        ReviewManySchema.safeParse({ first, others: [missing] }).success,
      ).toBe(false);
    }
    const third = {
      ...second,
      request_id: "group-c",
      profile: "astra-medium",
      provider: "openai" as const,
      profile_pin: { revision: 0, digest_version: 1, digest: "c".repeat(64) },
    };
    expect(
      await expandReviewMany(
        ReviewManySchema.parse({ first, others: [second, third] }),
      ),
    ).toEqual({ status: "input_hash_mismatch" });
    third.input_sha256 = await inputHash({ ...evidence, ...third });
    expect(
      (
        await expandReviewMany(
          ReviewManySchema.parse({ first, others: [second, third] }),
        )
      ).status,
    ).toBe("valid");
  });

  it("keeps the version 2 descriptor contract and computes its hash", async () => {
    const { first, second } = await groupFixture();
    const group = await legacyGroup(first);
    const expanded = await expandReviewMany(ReviewManySchema.parse(group));
    expect(expanded.status).toBe("valid");
    if (expanded.status !== "valid")
      throw new Error("Invalid legacy group fixture");
    expect(expanded.inputs[1].input_sha256).toBe(
      await inputHash(expanded.inputs[1]),
    );
    expect(expanded.inputs[1].profile_pin).toBeUndefined();
    expect(
      ReviewManySchema.safeParse({ ...group, others: [second] }).success,
    ).toBe(false);
  });
});

describe("profile-pinned pair adapter", () => {
  it("uses one group callback despite local concurrency and preserves group errors and recovery", async () => {
    const server = new McpServer({ name: "synthetic", version: "1" });
    const review = vi.fn(async () => groupResult);
    const many = vi.fn(
      async (_group: ReviewMany, _signal: AbortSignal) => groupResult,
    );
    registerReviewPair(server, review, 1, many);
    const [local, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "synthetic-pair-host", version: "1" });
    await client.connect(local);
    const { first, second, group } = await groupFixture();
    try {
      const invalid = await client.callTool({
        name: "review_pair",
        arguments: {
          first,
          second: { ...second, input_sha256: first.input_sha256 },
        },
      });
      expect(invalid.isError).toBe(true);
      expect(readStatus(invalid)).toBe("input_hash_mismatch");
      expect(many).not.toHaveBeenCalled();
      const result = await client.callTool({
        name: "review_pair",
        arguments: { first, second },
      });
      expect(result).toMatchObject(groupResult);
      expect(many).toHaveBeenCalledExactlyOnceWith(
        group,
        expect.any(AbortSignal),
      );
      many.mockRejectedValueOnce(new Error("Synthetic lost response"));
      const interrupted = await client.callTool({
        name: "review_pair",
        arguments: { first, second },
      });
      expect(interrupted.isError).toBe(true);
      expect(readStatus(interrupted)).toBe("request_failed");
      expect(JSON.stringify(interrupted.content)).toContain("review_status");
      expect(review).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it.each(["none", "old", "pin"] as const)(
    "checks the remote %s group schema before dispatch",
    async (capability) => {
      const calls: Array<{ name: string; args: unknown }> = [];
      const legacyReviewerSchema = z.strictObject({
        request_id: z.string(),
        profile: z.string(),
        provider: z.string(),
      });
      const oldGroupSchema = z.object({
        first: ReviewInputSchema,
        others: z.array(legacyReviewerSchema),
      });
      const handler = createMcpHandler(() => {
        const server = new McpServer({
          name: "synthetic-remote",
          version: "1",
        });
        server.registerTool(
          "review",
          { inputSchema: ReviewInputSchema },
          async (args) => {
            calls.push({ name: "review", args });
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    status: "completed",
                    review: { summary: "Synthetic" },
                  }),
                },
              ],
            };
          },
        );
        server.registerTool(
          "review_status",
          { inputSchema: z.object({ request_id: z.string() }) },
          async () => groupResult,
        );
        if (capability !== "none") {
          server.registerTool(
            "review_many",
            {
              inputSchema:
                capability === "pin" ? ReviewManySchema : oldGroupSchema,
            },
            async (args: unknown) => {
              calls.push({ name: "review_many", args });
              return groupResult;
            },
          );
        }
        return server;
      });
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>((input, init) =>
          handler.fetch(
            new Request(input, init) as Parameters<typeof handler.fetch>[0],
          ),
        ),
      );

      const [local, serverSide] = InMemoryTransport.createLinkedPair();
      stdio.transport = serverSide;
      const ready = new Promise<void>((resolve) => {
        stdio.ready = resolve;
      });
      const running = serveStdio({
        endpoint: "https://synthetic.invalid/mcp",
        loadToken: async () => "synthetic-not-a-credential",
      });
      await ready;
      const client = new Client({ name: "synthetic-pair-host", version: "1" });
      await client.connect(local);
      const { first, second, group } = await groupFixture();
      try {
        const invalid = await client.callTool({
          name: "review_pair",
          arguments: {
            first,
            second: { ...second, input_sha256: first.input_sha256 },
          },
        });
        expect(invalid.isError).toBe(true);
        expect(readStatus(invalid)).toBe("input_hash_mismatch");
        expect(calls).toHaveLength(0);
        const result = await client.callTool({
          name: "review_pair",
          arguments: { first, second },
        });
        if (capability === "pin") {
          expect(result).toMatchObject(groupResult);
          expect(calls).toEqual([{ name: "review_many", args: group }]);
          const invalidGroup = await client.callTool({
            name: "review_many",
            arguments: {
              first,
              others: [{ ...second, input_sha256: first.input_sha256 }],
            },
          });
          expect(invalidGroup.isError).toBe(true);
          expect(readStatus(invalidGroup)).toBe("input_hash_mismatch");
          expect(calls).toHaveLength(1);
          const direct = await client.callTool({
            name: "review_many",
            arguments: group,
          });
          expect(direct).toMatchObject(groupResult);
          expect(calls).toHaveLength(2);
        } else {
          expect(result.isError).toBe(true);
          expect(readStatus(result)).toBe("profile_pin_unsupported");
          expect(calls).toHaveLength(0);
        }
        const legacy = await legacyGroup(first);
        const previousCalls = calls.length;
        const legacyResult = await client.callTool({
          name: "review_pair",
          arguments: {
            first: legacy.first,
            second: legacy.others[0],
          },
        });
        expect(readStatus(legacyResult)).toBe("completed");
        expect(calls.slice(previousCalls).map(({ name }) => name)).toEqual([
          "review",
          "review",
        ]);
      } finally {
        await client.close();
        await running;
      }
    },
  );
});
