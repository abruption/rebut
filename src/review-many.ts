import { z } from "zod";
import { inputHash, ReviewInputSchema, type ReviewInput } from "./contracts.js";

const ReviewerSchema = z.strictObject({
  request_id: ReviewInputSchema.shape.request_id,
  profile: ReviewInputSchema.shape.profile,
  provider: ReviewInputSchema.shape.provider.unwrap(),
  gemini_background: ReviewInputSchema.shape.gemini_background,
});
export const ReviewManySchema = z.strictObject({
  first: ReviewInputSchema.describe(
    "An unchanged schema version 2 bundle from rebut collect.",
  ),
  others: z
    .array(ReviewerSchema)
    .min(1)
    .max(2)
    .describe(
      "One or two explicit, supplier-pinned reviewers. Each receives the same evidence.",
    ),
});
export type ReviewMany = z.infer<typeof ReviewManySchema>;

export const REVIEW_MANY_GUIDANCE =
  "Run two or three paid reviews in parallel only after explicit user approval of the selected profiles. The backend admits the entire group against shared budget and concurrency limits. Keep every original request ID. If the response is lost or lists ledger_unconfirmed IDs, query review_status for the affected IDs on this backend. Never start replacement requests automatically.";

export async function expandReviewMany({ first, others }: ReviewMany) {
  const members = [first, ...others];
  if (
    first.schema_version !== 2 ||
    new Set(members.map(({ request_id }) => request_id)).size !==
      members.length ||
    new Set(members.map(({ profile }) => profile)).size !== members.length
  )
    return { status: "invalid_review_group" as const };
  if ((await inputHash(first)) !== first.input_sha256)
    return { status: "input_hash_mismatch" as const };
  const inputs: ReviewInput[] = [first];
  const { gemini_background: _firstConsent, ...common } = first;
  for (const reviewer of others) {
    const next = ReviewInputSchema.safeParse({ ...common, ...reviewer });
    if (!next.success) return { status: "invalid_review_group" as const };
    inputs.push({ ...next.data, input_sha256: await inputHash(next.data) });
  }
  return { status: "valid" as const, inputs };
}
