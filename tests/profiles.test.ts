import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { Profile } from "../src/contracts.js";
import { applySpendOverrides, parseConfig, ProfilePreflightSchema, ProfileSchema } from "../src/config.js";
import { SettingsSchema } from "../src/client/settings.js";
import { ProfileRegistry } from "../src/profiles.js";

const profile: Profile = {
  model: "gpt-6-astra",
  reasoning: "medium",
  maxOutputTokens: 2000,
  inputMicrousdPerMillion: 100,
  outputMicrousdPerMillion: 200,
  priceVersion: "test-prices",
};

it("validates Worker admission overrides and preserves explicit zero", () => {
  const source = readFileSync("config.example.json", "utf8");
  const original = parseConfig(source);
  const overrides = JSON.stringify({
    dailyMicrousd: 0,
    monthlyMicrousd: 125_000_000,
  });
  expect(parseConfig(source, overrides)).toEqual({
    ...original,
    limits: {
      ...original.limits,
      dailyMicrousd: 0,
      monthlyMicrousd: 125_000_000,
    },
  });
  expect(parseConfig(source, '{"monthlyMicrousd":125000000}').limits.dailyMicrousd)
    .toBe(original.limits.dailyMicrousd);
  expect(() => parseConfig(source, '{"dailyMicrousd":-1}')).toThrow();
  expect(() => parseConfig(source, '{"monthlyMicrousd":0}')).toThrow();
  expect(parseConfig(source, '{"dailyRequests":0}').limits).toEqual({
    ...original.limits,
    dailyRequests: 0,
  });
  expect(parseConfig(source, '{"requestMicrousd":0}').limits).toEqual({
    ...original.limits,
    requestMicrousd: 0,
  });
  expect(parseConfig(source, '{"dailyRequests":500,"requestMicrousd":1000}').limits)
    .toMatchObject({ dailyRequests: 500, requestMicrousd: 1000 });
  expect(() => parseConfig(source, '{"dailyRequests":10001}')).toThrow();
  expect(() => parseConfig(source, '{"requestMicrousd":-1}')).toThrow();
  expect(() => parseConfig(source, '{"maxConcurrent":0}')).toThrow();
  expect(() => applySpendOverrides(original.limits, '{"dailyRequests":0}')).toThrow();
  expect(() => applySpendOverrides(original.limits, '{"requestMicrousd":0}')).toThrow();
});

it("allows 50,000 output tokens only for the supported provider and model pairs", () => {
  const extended = { ...profile, maxOutputTokens: 50_000 };
  for (const pair of [
    { model: "gpt-6.2-astra" },
    { provider: "openai", model: "gpt-6.3-astra" },
    { provider: "anthropic", model: "claude-fable-5-2" },
  ]) {
    expect(ProfileSchema.safeParse({ ...extended, ...pair }).success).toBe(true);
    expect(ProfilePreflightSchema.safeParse({ ...extended, ...pair }).success).toBe(true);
    expect(ProfileSchema.safeParse({ ...extended, ...pair, maxOutputTokens: 50_001 }).success)
      .toBe(false);
    expect(ProfilePreflightSchema.safeParse({ ...extended, ...pair, maxOutputTokens: 50_001 }).success)
      .toBe(false);
  }
  expect(ProfileSchema.safeParse(extended).success).toBe(false);
  expect(ProfileSchema.safeParse({
    ...extended, provider: "anthropic", model: "gpt-6.3-astra",
  }).success).toBe(false);
  expect(ProfileSchema.safeParse({ ...extended, model: "claude-fable-5-2" }).success)
    .toBe(false);
});

it("accepts zero only for saved local daily spend", () => {
  const { limits } = parseConfig(readFileSync("config.example.json", "utf8"));
  const settings = {
    schemaVersion: 1,
    mode: "local",
    secretStore: "env",
    vaultwardenItem: "unused",
    localLimits: { ...limits, dailyMicrousd: 0 },
  };
  expect(SettingsSchema.safeParse(settings).success).toBe(true);
  for (const [field, value] of [
    ["dailyMicrousd", -1],
    ["monthlyMicrousd", 0],
    ["requestMicrousd", 0],
    ["dailyRequests", 0],
  ] as const) {
    expect(SettingsSchema.safeParse({
      ...settings,
      localLimits: { ...settings.localLimits, [field]: value },
    }).success).toBe(false);
  }
});
const databases: DatabaseSync[] = [];
function setup(
  seeds: Record<string, Profile> = { default: profile },
  migrate = true,
) {
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  if (migrate) db.exec(readFileSync("migrations/0002_profiles.sql", "utf8"));
  const d1 = {
    prepare(sql: string) {
      let args: unknown[] = [];
      return {
        bind(...values: unknown[]) {
          args = values;
          return this;
        },
        async first() {
          return db.prepare(sql).get(...(args as never[])) ?? null;
        },
        async all() {
          return {
            success: true,
            results: db.prepare(sql).all(...(args as never[])),
          };
        },
      };
    },
  } as unknown as D1Database;
  return { db, registry: new ProfileRegistry(d1, seeds), d1 };
}
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

describe("dynamic profile registry", () => {
  it("keeps policy-disabled Gemini rows and seeds readable, repairable, and unavailable to reviews", async () => {
    const neon: Profile = {
      provider: "gemini",
      model: "gemini-4-neon",
      reasoning: "low",
      maxOutputTokens: 1024,
      inputMicrousdPerMillion: 3_000_000,
      outputMicrousdPerMillion: 15_000_000,
      priceVersion: "new-rates",
    };
    const stale = { ...neon, outputMicrousdPerMillion: 14_999_999, priceVersion: "old-rates" };
    const retired = { ...neon, model: "gemini-4-retired" };
    const config = JSON.parse(readFileSync("config.example.json", "utf8"));
    config.profiles = { default: profile, retired };
    const { registry, db } = setup(parseConfig(JSON.stringify(config)).profiles);
    db.prepare("INSERT INTO review_profiles VALUES (?, ?, ?, ?)").run(
      "stale", 2, JSON.stringify(stale), "2026-11-30",
    );
    expect(await registry.list()).toContainEqual({
      id: "default", revision: 0, enabled: true, profile,
    });
    for (const [id, revision, stored] of [
      ["retired", 0, retired], ["stale", 2, stale],
    ] as const) {
      expect(await registry.list()).toContainEqual({ id, revision, enabled: false, profile: stored });
      expect(await registry.resolve(id)).toBeNull();
      await expect(registry.set(id, stored, revision)).rejects.toMatchObject({ code: "INVALID_PROFILE" });
      expect(await registry.remove(id, revision, false)).toEqual({ status: "conflict" });
    }
    expect(await registry.set("stale", neon, 2)).toEqual({
      status: "updated", record: { id: "stale", revision: 3, enabled: true, profile: neon },
    });
    expect(await registry.resolve("stale")).toEqual({ revision: 3, profile: neon });
    expect(await registry.remove("retired", 0)).toEqual({
      status: "updated", record: { id: "retired", revision: 1, enabled: false },
    });
  });

  it("resolves fallback seeds at revision zero and lists deterministically without prototype IDs", async () => {
    const { registry } = setup({
      z: profile,
      constructor: profile,
      A: profile,
    });
    expect(await registry.resolve("unknown")).toBeNull();
    expect(await registry.resolve("toString")).toBeNull();
    expect(await registry.resolve("constructor")).toEqual({
      profile,
      revision: 0,
    });
    expect((await registry.list()).map((row) => row.id)).toEqual([
      "A",
      "constructor",
      "z",
    ]);
    const resolved = await registry.resolve("A");
    resolved!.profile.model = "mutated";
    expect((await registry.resolve("A"))!.profile.model).toBe(profile.model);
  });

  it("creates a new model, updates revisions, and rejects stale writes without retrying", async () => {
    const { registry } = setup();
    const newer = { ...profile, model: "future-model", reasoning: "high" };
    expect(await registry.resolve("new.model-1")).toBeNull();
    expect(await registry.set("new.model-1", newer, 0)).toEqual({
      status: "updated",
      record: { id: "new.model-1", revision: 1, enabled: true, profile: newer },
    });
    expect(await registry.resolve("new.model-1")).toEqual({
      profile: newer,
      revision: 1,
    });
    expect(await registry.set("new.model-1", profile, 0)).toEqual({
      status: "conflict",
    });
    expect((await registry.set("new.model-1", profile, 1)).status).toBe(
      "updated",
    );
    expect(await registry.resolve("new.model-1")).toEqual({
      profile,
      revision: 2,
    });
    expect(await registry.remove("new.model-1", 1)).toEqual({
      status: "conflict",
    });
  });

  it("persists seed overrides and tombstones without falling back, and allows explicit reenable", async () => {
    const { registry, d1 } = setup();
    const override = { ...profile, reasoning: "high" };
    await registry.set("default", override, 0);
    expect(await registry.resolve("default")).toEqual({
      profile: override,
      revision: 1,
    });
    expect(await registry.remove("default", 1)).toEqual({
      status: "updated",
      record: { id: "default", revision: 2, enabled: false },
    });
    const restarted = new ProfileRegistry(d1, { default: profile });
    expect(await restarted.resolve("default")).toBeNull();
    expect(await restarted.list()).toEqual([
      { id: "default", revision: 2, enabled: false },
    ]);
    expect(await restarted.set("default", profile, 0)).toEqual({
      status: "conflict",
    });
    expect((await restarted.set("default", profile, 2)).status).toBe("updated");
    expect((await restarted.resolve("default"))!.revision).toBe(3);
    expect(await restarted.remove("unknown", 0)).toEqual({
      status: "conflict",
    });
  });

  it("can tombstone a seed directly at revision zero", async () => {
    const { registry } = setup();
    expect(await registry.remove("default", 0)).toEqual({
      status: "updated",
      record: { id: "default", revision: 1, enabled: false },
    });
    expect(await registry.resolve("default")).toBeNull();
  });

  it("allows only one simultaneous writer for initial and subsequent revisions", async () => {
    const { registry } = setup();
    const initial = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        registry.set("race", { ...profile, model: `model-${i}` }, 0),
      ),
    );
    expect(
      initial.filter((result) => result.status === "updated"),
    ).toHaveLength(1);
    expect(
      initial.filter((result) => result.status === "conflict"),
    ).toHaveLength(7);
    const updates = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        i % 2 ? registry.remove("race", 1) : registry.set("race", profile, 1),
      ),
    );
    expect(
      updates.filter((result) => result.status === "updated"),
    ).toHaveLength(1);
    expect(
      updates.filter((result) => result.status === "conflict"),
    ).toHaveLength(7);
    expect(
      (await registry.list()).find((row) => row.id === "race")!.revision,
    ).toBe(2);
  });

  it("rejects unsafe IDs, revisions, and profile values before mutation", async () => {
    const { registry, db } = setup();
    for (const id of ["", "_bad", "a/b", "x".repeat(65)]) {
      await expect(registry.resolve(id)).rejects.toMatchObject({
        code: "INVALID_PROFILE_ID",
      });
      await expect(registry.set(id, profile, 0)).rejects.toMatchObject({
        code: "INVALID_PROFILE_ID",
      });
    }
    for (const revision of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER])
      await expect(registry.remove("default", revision)).rejects.toMatchObject({
        code: "INVALID_REVISION",
      });
    await expect(
      registry.set("default", { ...profile, model: "secret invalid model" }, 0),
    ).rejects.toMatchObject({ code: "INVALID_PROFILE" });
    await expect(
      registry.set(
        "default",
        { ...profile, token: "private-value" } as Profile,
        0,
      ),
    ).rejects.toMatchObject({ code: "INVALID_PROFILE" });
    expect(
      db.prepare("SELECT COUNT(*) AS n FROM review_profiles").get()!.n,
    ).toBe(0);
  });

  it("fails closed for malformed JSON and invalid stored schemas, including before overwrites", async () => {
    for (const value of [
      "{broken",
      JSON.stringify({ ...profile, model: "bad model" }),
      JSON.stringify({ ...profile, token: "private-value" }),
    ]) {
      const { registry, db } = setup();
      db.prepare("INSERT INTO review_profiles VALUES (?, 1, ?, ?)").run(
        "default",
        value,
        "2026-11-13T00:00:00Z",
      );
      await expect(registry.resolve("default")).rejects.toMatchObject({
        code: "CORRUPT_PROFILE",
      });
      await expect(registry.list()).rejects.toMatchObject({
        code: "CORRUPT_PROFILE",
      });
      await expect(registry.set("default", profile, 1)).rejects.toMatchObject({
        code: "CORRUPT_PROFILE",
      });
      await expect(registry.remove("default", 1)).rejects.toMatchObject({
        code: "CORRUPT_PROFILE",
      });
    }
  });

  it("fails closed on unavailable storage instead of returning seeds", async () => {
    const { registry } = setup(undefined, false);
    await expect(registry.resolve("default")).rejects.toMatchObject({
      code: "PROFILE_STORAGE",
    });
    await expect(registry.list()).rejects.toMatchObject({
      code: "PROFILE_STORAGE",
    });
    await expect(registry.set("default", profile, 0)).rejects.toMatchObject({
      code: "PROFILE_STORAGE",
    });
    await expect(registry.remove("default", 0)).rejects.toMatchObject({
      code: "PROFILE_STORAGE",
    });
  });
});
