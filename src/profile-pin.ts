import { profileProvider, type Profile, type ProfilePin } from "./contracts.js";

export const PROFILE_DIGEST_VERSION = 1;

/** Hash the execution and pricing fields from the authoritative profile. */
export async function makeProfilePin(
  id: string,
  revision: number,
  profile: Profile,
): Promise<ProfilePin> {
  const serialized = JSON.stringify({
    domain: "rebut-profile-v1",
    id,
    provider: profileProvider(profile),
    model: profile.model,
    reasoning: profile.reasoning ?? null,
    maxOutputTokens: profile.maxOutputTokens,
    inputMicrousdPerMillion: profile.inputMicrousdPerMillion,
    outputMicrousdPerMillion: profile.outputMicrousdPerMillion,
    priceVersion: profile.priceVersion,
  });
  const bytes = new TextEncoder().encode(serialized);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return {
    revision,
    digest_version: PROFILE_DIGEST_VERSION,
    digest: Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join(""),
  };
}
