import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  inputHash,
  ReviewInputSchema,
  type ReviewInput,
} from "../contracts.js";
import {
  expandReviewMany,
  ReviewerSchema,
  validReviewerPin,
  type ReviewMany,
} from "../review-many.js";

const ReviewPairSchema = z
  .strictObject({
    first: ReviewInputSchema.describe(
      "An unchanged schema version 2 or 3 bundle from rebut collect.",
    ),
    second: ReviewerSchema.describe(
      "Explicit second reviewer. Schema version 3 requires its own profile_pin and input_sha256; for schema version 2, Rebut computes the second input hash.",
    ),
  })
  .superRefine(({ first, second }, ctx) => {
    if (!validReviewerPin(first, second))
      ctx.addIssue({
        code: "custom",
        path: ["second"],
        message:
          "A schema version 3 second reviewer requires profile_pin and input_sha256. Omit both for schema version 2.",
      });
  });

type ReviewResult = {
  isError?: boolean;
  content: ReadonlyArray<{ type: string; text?: string }>;
};

function toolResult(value: object, isError = false) {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
  };
}

export function registerReviewPair(
  server: McpServer,
  callReview: (
    input: ReviewInput,
    signal: AbortSignal,
  ) => Promise<ReviewResult>,
  localMaxConcurrent?: number,
  callReviewMany?: (
    input: ReviewMany,
    signal: AbortSignal,
  ) => Promise<CallToolResult>,
) {
  server.registerTool(
    "review_pair",
    {
      description:
        "Use only when the user explicitly opts in to two paid reviews with distinct profiles. Dispatches through the active backend in parallel and shares its budget and concurrency limits. Schema version 3 pairs are admitted as one review_many group. Keep both request IDs. After a lost response, call review_status for each original ID on this backend. Never start replacement paid requests automatically.",
      inputSchema: ReviewPairSchema,
    },
    async ({ first, second }, extra) => {
      if (first.schema_version === 3) {
        const group = { first, others: [second] };
        const expanded = await expandReviewMany(group);
        if (expanded.status !== "valid")
          return toolResult({ status: expanded.status }, true);
        if (!callReviewMany)
          return toolResult(
            {
              status: "profile_pin_unsupported",
              message:
                "The active backend must support profile-pinned review_many for schema version 3 pairs.",
            },
            true,
          );
        const signal = extra.mcpReq.signal;
        if (signal.aborted)
          return toolResult(
            { status: "review_pair_cancelled_before_dispatch" },
            true,
          );
        try {
          return await callReviewMany(group, signal);
        } catch {
          return toolResult(
            {
              status: "request_failed",
              message:
                "Check review_status for every original request ID before any further paid invocation.",
            },
            true,
          );
        }
      }
      if (
        first.schema_version !== 2 ||
        first.request_id === second.request_id ||
        first.profile === second.profile
      ) {
        return toolResult(
          {
            status: "invalid_review_pair",
            message:
              "Use a schema version 2 first bundle, distinct request IDs, and distinct profiles.",
          },
          true,
        );
      }
      if ((await inputHash(first)) !== first.input_sha256)
        return toolResult({ status: "input_hash_mismatch" }, true);

      const { gemini_background: _firstConsent, ...common } = first;
      const candidate = { ...common, ...second };
      const parsed = ReviewInputSchema.safeParse(candidate);
      if (!parsed.success)
        return toolResult({ status: "invalid_second_bundle" }, true);
      const secondary = {
        ...parsed.data,
        input_sha256: await inputHash(parsed.data),
      };
      if (localMaxConcurrent !== undefined && localMaxConcurrent < 2)
        return toolResult(
          {
            status: "pair_concurrency_unavailable",
            message:
              "Local parallel review requires a concurrency limit of at least 2. Use rebut set max-concurrent 2 to opt in.",
          },
          true,
        );
      const signal = extra.mcpReq.signal;
      if (signal.aborted)
        return toolResult(
          { status: "review_pair_cancelled_before_dispatch" },
          true,
        );

      const reviews = await Promise.all(
        [first, secondary].map(async (input) => {
          const identity = {
            request_id: input.request_id,
            profile: input.profile,
            provider: input.provider,
            input_sha256: input.input_sha256,
          };
          try {
            const response = await callReview(input, signal);
            const [content] = response.content;
            const result =
              content?.type === "text" && content.text
                ? JSON.parse(content.text)
                : undefined;
            if (
              response.content.length === 1 &&
              typeof result?.status === "string"
            )
              return {
                ...identity,
                has_review:
                  !response.isError &&
                  result.status === "completed" &&
                  typeof result.review?.summary === "string",
                result,
              };
          } catch {
            // A lost response cannot establish whether the request ran.
          }
          return {
            ...identity,
            has_review: false,
            result: {
              status: "unknown",
              result_replay_available: false,
              message:
                "Query review_status with this original request ID on the same backend.",
            },
          };
        }),
      );
      const returned = reviews.filter(({ has_review }) => has_review).length;
      let status = "incomplete";
      if (returned === 2) status = "completed";
      else if (returned === 1) status = "partial";
      else if (reviews.every(({ result }) => result.status === "completed"))
        status = "completed_without_review";
      return toolResult({ status, reviews });
    },
  );
}
