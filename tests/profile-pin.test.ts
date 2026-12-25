import { describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inputHash, ReviewInputSchema, type ReviewInput } from "../src/contracts.js";
import { ProfileRegistry } from "../src/profiles.js";
import { makeProfilePin } from "../src/profile-pin.js";
import { SettingsSchema } from "../src/client/settings.js";
import { openLocalRuntime, DEFAULT_LOCAL_LIMITS, type LocalRuntime } from "../src/local.js";

const profile = {
  model: "fixture-model",
  maxOutputTokens: 8192,
  inputMicrousdPerMillion: 1000000,
  outputMicrousdPerMillion: 2000000,
  priceVersion: "fixture-v1",
};
const evidence = {
  task_kind: "code" as const,
  requirements: "Check",
  files: [{ path: "test.ts", start_line: 1, content: "const x = 1;" }],
  diff: "",
};

async function bundle(runtime: LocalRuntime, id: string, profile = "luna-test"): Promise<ReviewInput> {
  const selected = (await runtime.profiles.resolve(profile))!;
  const value: ReviewInput = {
    ...evidence, schema_version: 3, provider: "openai", profile, request_id: id,
    profile_pin: await makeProfilePin(profile, selected.revision, selected.profile),
    input_sha256: "",
  };
  value.input_sha256 = await inputHash(value);
  return value;
}

const settings = (requireProfilePin = false) => SettingsSchema.parse({
  schemaVersion: 1, mode: "local", secretStore: "env", vaultwardenItem: "unused",
  requireProfilePin,
  localLimits: { ...DEFAULT_LOCAL_LIMITS, maxConcurrent: 2 },
});

function provider() {
  return vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
    const { model } = JSON.parse(String(init?.body));
    return Response.json({
      id: "resp_fixture", model, status: "completed",
      usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120,
        input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 5 } },
      output: [{ type: "message", role: "assistant", status: "completed", phase: "final_answer",
        content: [{ type: "output_text", text: JSON.stringify({
          summary: "Synthetic", findings: [], additional_evidence: [],
        }) }] }],
    });
  });
}

function fixtureKey() {
  return vi.fn(async () => "synthetic-fixture-key");
}

async function fixture(run: (runtime: LocalRuntime, key: ReturnType<typeof fixtureKey>, fetcher: ReturnType<typeof provider>, directory: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "codex-profile-pin-"));
  const directory = join(root, "data");
  const key = fixtureKey();
  const fetcher = provider();
  const runtime = await openLocalRuntime(settings(), { directory, loadApiKey: key, fetcher });
  try {
    await run(runtime, key, fetcher, directory);
  } finally {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
}

describe("collection-time profile pins", () => {
  it("preserves legacy hashes and specifies schema 3 canonical vectors", async () => {
    const pin = await makeProfilePin("fixture", 0, profile);
    expect(pin).toEqual({ revision: 0, digest_version: 1, digest: "8372f74fe0d2b7b1e98ea48095e1294a4a3e62576af35049af34dc841c4dfa8a" });
    expect(await makeProfilePin("fixture", 1, { ...profile, provider: "openai" }))
      .toEqual({ ...pin, revision: 1 });
    const common = { ...evidence, profile: "fixture", request_id: "vector", input_sha256: "0".repeat(64) };
    expect(await inputHash({ ...common, schema_version: 1 })).toBe("d9ef3152c5c4f24ba7e009b0642da4abbf3a290a9807c6e8e1084db425ccf17a");
    expect(await inputHash({ ...common, schema_version: 2, provider: "openai" })).toBe("ea9f028a29ff55dcf7f1be06ec82d3894dc384b40e50a513c5b80eddfaa576d5");
    const pinned = { ...common, schema_version: 3 as const, provider: "openai" as const, profile_pin: pin };
    const hash = await inputHash(pinned);
    expect(hash).toBe("3dab86323125797bdc90f412a870ddf91968d3b21f4e91f403a40c69530874f8");
    expect(await inputHash({ ...pinned, profile: "other" })).not.toBe(hash);
    expect(await inputHash({ ...pinned, profile_pin: { ...pin, revision: 1 } })).not.toBe(hash);
    expect(ReviewInputSchema.safeParse({ ...pinned, profile_pin: undefined }).success).toBe(false);
    expect(ReviewInputSchema.safeParse({ ...pinned, schema_version: 2 }).success).toBe(false);
    for (const changed of [
      { model: "changed-model" }, { reasoning: "high" }, { maxOutputTokens: 4096 },
      { inputMicrousdPerMillion: 10 }, { outputMicrousdPerMillion: 20 }, { priceVersion: "new" },
    ]) expect((await makeProfilePin("fixture", 0, { ...profile, ...changed })).digest).not.toBe(pin.digest);
  });

  it("rejects same-provider drift and revision-only changes before any key or reservation", async () =>
    fixture(async (runtime, key, fetcher) => {
      const first = await bundle(runtime, "stale");
      const selected = (await runtime.profiles.resolve(first.profile))!;
      expect(await runtime.profiles.set(first.profile, selected.profile, 0)).toMatchObject({ status: "updated" });
      expect(await runtime.review(first)).toMatchObject({ status: "profile_mismatch", digest_equal: true });
      const second = await bundle(runtime, "stale-model");
      expect(await runtime.profiles.set(first.profile, { ...selected.profile, model: "changed-model" }, 1)).toMatchObject({ status: "updated" });
      expect(await runtime.review(second)).toMatchObject({
        status: "profile_mismatch", digest_equal: false, expected_pin: second.profile_pin,
        current_profile: { model: "changed-model" },
      });
      const unsupported = { ...second, profile_pin: { ...second.profile_pin!, digest_version: 2 } };
      unsupported.input_sha256 = await inputHash(unsupported);
      expect(await runtime.review(unsupported)).toMatchObject({ status: "profile_pin_unsupported" });
      const wrongProvider = { ...second, provider: "anthropic" as const };
      wrongProvider.input_sha256 = await inputHash(wrongProvider);
      expect(await runtime.review(wrongProvider)).toMatchObject({ status: "provider_mismatch" });
      expect(await runtime.profiles.remove(first.profile, 2)).toMatchObject({ status: "updated" });
      expect(await runtime.review(second)).toMatchObject({ status: "profile_not_allowed" });
      expect(await runtime.status(first.request_id)).toEqual({ status: "not_found" });
      expect(await runtime.status(second.request_id)).toEqual({ status: "not_found" });
      expect(key).not.toHaveBeenCalled();
      expect(fetcher).not.toHaveBeenCalled();
    }));

  it("replays admitted identity after profile change and legacy cutoff", async () =>
    fixture(async (runtime, key, fetcher, directory) => {
      const pinned = await bundle(runtime, "completed");
      const { profile_pin: _pin, ...common } = pinned;
      const legacy = { ...common, schema_version: 2 as const, request_id: "legacy" };
      legacy.input_sha256 = await inputHash(legacy);
      expect(await runtime.review(pinned)).toMatchObject({ status: "completed", profile_pin: pinned.profile_pin });
      expect(await runtime.review(legacy)).toMatchObject({ status: "completed", profile_pin: null });
      const selected = (await runtime.profiles.resolve(pinned.profile))!;
      await runtime.profiles.set(pinned.profile, { ...selected.profile, reasoning: "high" }, 0);
      await runtime.close();
      const reopened = await openLocalRuntime(settings(true), { directory, loadApiKey: key, fetcher });
      try {
        expect(await reopened.review(pinned)).toMatchObject({ status: "completed", profile_pin: pinned.profile_pin, result_replay_available: false });
        expect(await reopened.review(legacy)).toMatchObject({ status: "completed", profile_pin: null });
        expect(await reopened.review({ ...legacy, request_id: "new-legacy" })).toMatchObject({ status: "profile_pin_required" });
        expect(await reopened.status("new-legacy")).toEqual({ status: "not_found" });
        expect(fetcher).toHaveBeenCalledTimes(2);
      } finally {
        await reopened.close();
      }
    }));

  it("rejects a stale secondary member without admitting the first", async () =>
    fixture(async (runtime, key, fetcher) => {
      const first = await bundle(runtime, "group-first");
      const selected = (await runtime.profiles.resolve("luna-test"))!;
      await runtime.profiles.set("secondary", selected.profile, 0);
      const second = await bundle(runtime, "group-second", "secondary");
      const descriptor = ({ request_id, profile, provider, profile_pin, input_sha256 }: ReviewInput) =>
        ({ request_id, profile, provider, profile_pin, input_sha256 });
      await runtime.profiles.set("secondary", selected.profile, 1);
      const group = { first, others: [descriptor(second)] };
      expect(await runtime.reviewMany(group)).toMatchObject({ status: "profile_mismatch", request_id: second.request_id });
      expect(await runtime.status(first.request_id)).toEqual({ status: "not_found" });
      expect(await runtime.status(second.request_id)).toEqual({ status: "not_found" });
      expect(key).not.toHaveBeenCalled();
      expect(fetcher).not.toHaveBeenCalled();
      const currentSecond = await bundle(runtime, second.request_id, second.profile);
      const updatedGroup = { first, others: [descriptor(currentSecond)] };
      expect(await runtime.reviewMany(updatedGroup)).toMatchObject({ status: "completed" });
      expect(await runtime.status(first.request_id)).toMatchObject({ status: "completed", profile_pin: first.profile_pin });
      expect(await runtime.status(second.request_id)).toMatchObject({ status: "completed", profile_pin: currentSecond.profile_pin });
      await runtime.profiles.set("secondary", selected.profile, 2);
      expect(await runtime.reviewMany(updatedGroup)).toMatchObject({ status: "completed_without_review" });
      expect(fetcher).toHaveBeenCalledTimes(2);
    }));

  it("recovers a concurrently admitted ID when profile resolution loses the race", async () =>
    fixture(async (runtime, key, fetcher) => {
      const request = await bundle(runtime, "concurrent");
      const selected = (await runtime.profiles.resolve(request.profile))!;
      let allowKey!: () => void;
      let allowResolve!: () => void;
      let waitingForKey!: () => void;
      let waitingForResolve!: () => void;
      const keyEntered = new Promise<void>((resolve) => { waitingForKey = resolve; });
      const resolveEntered = new Promise<void>((resolve) => { waitingForResolve = resolve; });
      const keyGate = new Promise<void>((resolve) => { allowKey = resolve; });
      const resolveGate = new Promise<void>((resolve) => { allowResolve = resolve; });
      key.mockImplementationOnce(async () => {
        waitingForKey();
        await keyGate;
        return "synthetic-fixture-key";
      });
      const original = ProfileRegistry.prototype.resolve;
      const first = runtime.review(request);
      await keyEntered;
      const resolver = vi.spyOn(ProfileRegistry.prototype, "resolve").mockImplementationOnce(async function (this: ProfileRegistry, id) {
        waitingForResolve();
        await resolveGate;
        return original.call(this, id);
      });
      try {
        const duplicate = runtime.review(request);
        await resolveEntered;
        await runtime.profiles.set(request.profile, selected.profile, 0);
        allowKey();
        expect(await first).toMatchObject({ status: "completed", profile_pin: request.profile_pin });
        allowResolve();
        expect(await duplicate).toMatchObject({ status: "completed", result_replay_available: false, profile_pin: request.profile_pin });
        expect(fetcher).toHaveBeenCalledTimes(1);
      } finally {
        allowKey();
        allowResolve();
        resolver.mockRestore();
      }
    }));

});
