import { z } from "zod";
import { inputHash, ReviewInputSchema, type ReviewInput } from "./contracts.js";

export const ReviewerSchema = z.strictObject({
  request_id: ReviewInputSchema.shape.request_id,
  profile: ReviewInputSchema.shape.profile,
  provider: ReviewInputSchema.shape.provider.unwrap(),
  gemini_background: ReviewInputSchema.shape.gemini_background,
  profile_pin: ReviewInputSchema.shape.profile_pin,
  input_sha256: ReviewInputSchema.shape.input_sha256.optional(),
});
type Reviewer = z.infer<typeof ReviewerSchema>;

export function validReviewerPin(first: ReviewInput, reviewer: Reviewer) {
  return first.schema_version === 3
    ? reviewer.profile_pin !== undefined && reviewer.input_sha256 !== undefined
    : reviewer.profile_pin === undefined && reviewer.input_sha256 === undefined;
}

export const ReviewManySchema = z
  .strictObject({
    first: ReviewInputSchema.describe(
      "An unchanged schema version 2 or 3 bundle from rebut collect.",
    ),
    others: z
      .array(ReviewerSchema)
      .min(1)
      .max(2)
      .describe(
        "One or two explicit reviewers receiving the same evidence. Schema version 3 requires each reviewer's own profile_pin and input_sha256; schema version 2 omits both.",
      ),
  })
  .superRefine(({ first, others }, ctx) => {
    for (const [index, reviewer] of others.entries()) {
      if (!validReviewerPin(first, reviewer))
        ctx.addIssue({
          code: "custom",
          path: ["others", index],
          message:
            "Each schema version 3 reviewer requires profile_pin and input_sha256. Omit both in schema version 2 groups.",
        });
    }
  });
export type ReviewMany = z.infer<typeof ReviewManySchema>;

export const REVIEW_MANY_GUIDANCE =
  "Run two or three paid reviews in parallel only after explicit user approval of the selected profiles. The backend admits the entire group against shared budget and concurrency limits. Keep every original request ID. If the response is lost or lists ledger_unconfirmed IDs, query review_status for the affected IDs on this backend. Never start replacement requests automatically.";

export async function expandReviewMany({ first, others }: ReviewMany) {
  const members = [first, ...others];
  if (
    (first.schema_version !== 2 && first.schema_version !== 3) ||
    others.some((reviewer) => !validReviewerPin(first, reviewer)) ||
    new Set(members.map(({ request_id }) => request_id)).size !==
      members.length ||
    new Set(members.map(({ profile }) => profile)).size !== members.length
  )
    return { status: "invalid_review_group" as const };
  if ((await inputHash(first)) !== first.input_sha256)
    return { status: "input_hash_mismatch" as const };
  const inputs: ReviewInput[] = [first];
  const {
    gemini_background: _firstConsent,
    profile_pin: _firstPin,
    input_sha256: firstHash,
    ...common
  } = first;
  for (const reviewer of others) {
    const next = ReviewInputSchema.safeParse({
      ...common,
      ...reviewer,
      ...(first.schema_version === 2 ? { input_sha256: firstHash } : {}),
    });
    if (!next.success) return { status: "invalid_review_group" as const };
    const hash = await inputHash(next.data);
    if (first.schema_version === 3) {
      if (hash !== next.data.input_sha256)
        return { status: "input_hash_mismatch" as const };
      inputs.push(next.data);
    } else {
      inputs.push({ ...next.data, input_sha256: hash });
    }
  }
  return { status: "valid" as const, inputs };
}
