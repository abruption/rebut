import {
  McpServer,
  fromJsonSchema,
  type JsonSchemaType,
} from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { registerReviewPair } from "./review-pair.js";
import {
  connectRemote,
  REMOTE_FAILURE_MESSAGE,
  type RemoteOptions,
} from "./connection.js";

const REVIEW_GUIDANCE =
  "Use only when the user explicitly opts in to a review using the frozen profile provider. Keep the original request_id and backend after uncertainty and query review_status before another paid invocation. Do not automatically change reviewers, providers, or keys. Project default real API tests: luna-test (gpt-6-luna).";

/** Runs until stdin closes or the process receives SIGINT/SIGTERM. */
export async function serveStdio(options: RemoteOptions): Promise<void> {
  // Modern MCP can abort one HTTP POST. Auto negotiation retains 2025-era support.
  const remote = await connectRemote(options, "auto");
  const server = new McpServer({ name: "rebut-mcp", version: "0.8.1" });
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
    for (const tool of tools) {
      if (!["review", "review_status", "review_many", "review_resume", "review_ack", "review_verify"].includes(tool.name)) continue;
      server.registerTool(
        tool.name,
        {
          title: tool.title,
          description:
            tool.name === "review"
              ? `${tool.description ?? ""}\n\n${REVIEW_GUIDANCE}${options.preferredProfile ? "\nPreferred profile for new reviews: " + options.preferredProfile.id + " (model " + options.preferredProfile.model + ", reasoning " + (options.preferredProfile.reasoning ?? "provider default") + "). Explicit request profile remains authoritative." : options.clientProfileUnavailable ? "\nCould not resolve the configured client default. Select an enabled profile explicitly." : options.reviewUnavailable ? "\nThe shared review preference is unavailable." : ""}${options.client ? "\nFor new bundles, use rebut collect --client " + options.client + " to apply this client default." : ""}`.trim()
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
          try {
            // Only the single-review path depends on the shared preference.
            // As with review_pair, groups select every reviewer explicitly.
            if (tool.name === "review" && options.reviewUnavailable)
              return {
                isError: true,
                content: [
                  {
                    type: "text" as const,
                    text: "Configured model preference is unavailable. Correct it with profile list/set before a new review. Existing request metadata remains available through review_status.",
                  },
                ],
              };
            return await remote.callTool(
              { name: tool.name, arguments: args },
              ["review", "review_many", "review_verify"].includes(tool.name)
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
    registerReviewPair(server, (input, signal) =>
      remote.callTool({ name: "review", arguments: input }, { signal }),
    );
    await server.connect(new StdioServerTransport());
    await finished;
  } catch {
    throw new Error(REMOTE_FAILURE_MESSAGE);
  } finally {
    await close();
  }
}
