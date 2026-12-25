import {
  McpServer,
  fromJsonSchema,
  type JsonSchemaType,
} from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { registerReviewPair } from "./review-pair.js";
import { expandReviewMany, ReviewManySchema } from "../review-many.js";
import {
  connectRemote,
  REMOTE_FAILURE_MESSAGE,
  type RemoteOptions,
} from "./connection.js";

const REVIEW_GUIDANCE =
  "Use only when the user explicitly opts in to a review using the frozen profile provider. Keep the original request_id and backend after uncertainty and query review_status before another paid invocation. Do not automatically change reviewers, providers, or keys. Project default real API tests: luna-test (gpt-6-luna).";

function schemaObject(value: unknown): JsonSchemaType | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonSchemaType)
    : undefined;
}

function supportsProfilePinnedGroup(
  schema: JsonSchemaType | undefined,
): boolean {
  const first = schemaObject(schema?.properties?.first);
  const version = schemaObject(first?.properties?.schema_version);
  const others = schemaObject(schema?.properties?.others);
  const reviewer = schemaObject(others?.items);
  const pinSchema = (value: unknown) => {
    const pin = schemaObject(value);
    return ["revision", "digest_version", "digest"].every(
      (field) =>
        pin?.properties?.[field] &&
        Array.isArray(pin.required) &&
        pin.required.includes(field),
    );
  };
  return !!(
    (version?.const === 3 ||
      (Array.isArray(version?.enum) && version.enum.includes(3)) ||
      (Array.isArray(version?.anyOf) &&
        version.anyOf.some((choice) => schemaObject(choice)?.const === 3))) &&
    pinSchema(first?.properties?.profile_pin) &&
    pinSchema(reviewer?.properties?.profile_pin) &&
    schemaObject(reviewer?.properties?.input_sha256)?.type === "string"
  );
}

/** Runs until stdin closes or the process receives SIGINT/SIGTERM. */
export async function serveStdio(options: RemoteOptions): Promise<void> {
  // Modern MCP can abort one HTTP POST. Auto negotiation retains 2025-era support.
  const remote = await connectRemote(options, "auto");
  const server = new McpServer({ name: "rebut-mcp", version: "0.8.5" });
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= Promise.resolve().then(async () => {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      await Promise.allSettled([server.close(), remote.close()]);
      finish();
    }));
  const onSignal = () => {
    void close();
  };
  server.server.onclose = () => {
    void close();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    const { tools } = await remote.listTools();
    const supportsPinnedGroup = supportsProfilePinnedGroup(
      schemaObject(tools.find((tool) => tool.name === "review_many")?.inputSchema),
    );
    for (const tool of tools) {
      if (!["review", "review_status", "review_many", "review_resume", "review_ack", "review_verify"].includes(tool.name)) continue;
      server.registerTool(
        tool.name,
        {
          title: tool.title,
          description:
            tool.name === "review"
              ? `${tool.description ?? ""}\n\n${REVIEW_GUIDANCE}${options.preferredProfile ? "\nPreferred profile for new reviews: " + options.preferredProfile.id + " (model " + options.preferredProfile.model + ", reasoning " + (options.preferredProfile.reasoning ?? "provider default") + "). Explicit request profile remains authoritative." : options.clientProfileUnavailable ? "\nCould not resolve the configured client default. Select an enabled profile explicitly." : options.reviewUnavailable ? "\nThe shared review preference is unavailable. For a new bundle, use rebut collect --profile with an enabled profile." : ""}${options.client ? "\nFor new bundles, use rebut collect --client " + options.client + " to apply this client default." : ""}`.trim()
              : tool.description,
          inputSchema: fromJsonSchema<Record<string, unknown>>(
            tool.inputSchema as JsonSchemaType,
          ),
          ...(tool.outputSchema
            ? {
                outputSchema: fromJsonSchema(
                  tool.outputSchema as JsonSchemaType,
                ),
              }
            : {}),
          annotations: tool.annotations,
          icons: tool.icons,
          _meta: tool._meta,
        },
        async (args, extra) => {
          if (
            tool.name === "review_many" &&
            (args.first as Record<string, unknown> | undefined)?.schema_version === 3
          ) {
            const parsed = ReviewManySchema.safeParse(args);
            const expanded = parsed.success
              ? await expandReviewMany(parsed.data)
              : { status: "invalid_review_group" };
            const status = expanded.status !== "valid"
              ? expanded.status
              : supportsPinnedGroup ? undefined : "profile_pin_unsupported";
            if (status)
              return {
                isError: true,
                content: [{ type: "text", text: JSON.stringify({ status }) }],
              };
          }
          try {
            return await remote.callTool(
              { name: tool.name, arguments: args },
              ["review", "review_many", "review_verify", "review_resume"].includes(tool.name)
                ? { signal: extra.mcpReq.signal }
                : undefined,
            );
          } catch {
            return {
              isError: true,
              content: [{
                type: "text",
                text: tool.name === "review_many"
                  ? "Remote review group failed. Query review_status for every original request ID before any further paid invocation."
                  : REMOTE_FAILURE_MESSAGE,
              }],
            };
          }
        },
      );
    }
    if (
      !["review", "review_status"].every((name) =>
        tools.some((tool) => tool.name === name),
      )
    ) {
      throw new Error(REMOTE_FAILURE_MESSAGE);
    }
    registerReviewPair(
      server,
      (input, signal) =>
        remote.callTool({ name: "review", arguments: input }, { signal }),
      undefined,
      supportsPinnedGroup
        ? (input, signal) =>
            remote.callTool({ name: "review_many", arguments: input }, { signal })
        : undefined,
    );
    await server.connect(new StdioServerTransport());
    await finished;
  } catch {
    throw new Error(REMOTE_FAILURE_MESSAGE);
  } finally {
    await close();
  }
}
