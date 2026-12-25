import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { unstable_splitSqlQuery } from "wrangler";
import {
  listProfiles,
  resolveProfile,
  type ProfileRecord,
} from "../src/client/profiles.js";
import {
  GEMINI_PROFILE_HEADER,
  PROFILE_PIN_HEADER,
  type Profile,
} from "../src/contracts.js";
import { makeProfilePin } from "../src/profile-pin.js";

const origin = "http://127.0.0.1";
const path = "/v2/profiles";
const token = "synthetic-profile-review-token";
const adminToken = "synthetic-profile-admin-token";
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const options = { endpoint: `${origin}/mcp`, loadToken: async () => token };
const example = JSON.parse(readFileSync("config.example.json", "utf8"));
const standard: Profile = example.profiles["astra-medium"];
const large: Profile = {
  ...standard,
  model: "m".repeat(100),
  reasoning: "r".repeat(32),
  priceVersion: "\0".repeat(76) + "界".repeat(24),
};
const gemini: Profile = {
  ...standard,
  provider: "gemini",
  model: "gemini-4-neon",
  inputMicrousdPerMillion: 3_000_000,
  outputMicrousdPerMillion: 15_000_000,
};
const seeds = {
  "Z-seed": standard,
  SeedOverride: gemini,
  SeedTombstone: standard,
  "A-hidden": standard,
  SeedsGemini: gemini,
  "seed-lowercase": standard,
};

function worker(
  name: string,
  profiles: Record<string, Profile>,
  pinAdmissionEnabled = true,
) {
  return {
    name,
    modules: [{ type: "ESModule" as const, path: "dist/worker.js" }],
    compatibilityDate: "2026-11-12",
    compatibilityFlags: ["nodejs_compat"],
    d1Databases: { DB: "synthetic-profiles" },
    bindings: {
      REBUT_CONFIG: JSON.stringify({
        ...example,
        hostname: "127.0.0.1",
        profiles,
      }),
      AUTH_TOKENS: JSON.stringify({ reviewer: hash(token) }),
      ADMIN_TOKEN_SHA256: hash(adminToken),
      ...(pinAdmissionEnabled ? { REBUT_PROFILE_PIN_ADMISSION: "true" } : {}),
    },
  };
}

let mf: Miniflare;
let db: Awaited<ReturnType<Miniflare["getD1Database"]>>;
const timestamp = "2026-01-01T00:00:00Z";

function insert(id: string, profile: Profile | null) {
  // The statements used by the old Worker work with the new triggers in place.
  return db
    .prepare(
      `
    INSERT INTO review_profiles (id, revision, profile_json, updated_at) VALUES (?, 1, ?, ?)
    ON CONFLICT(id) DO NOTHING RETURNING id, revision, profile_json, updated_at
  `,
    )
    .bind(id, profile === null ? null : JSON.stringify(profile), timestamp);
}

async function migrate(file: string) {
  const sql = readFileSync(`migrations/${file}`, "utf8");
  await db.batch(unstable_splitSqlQuery(sql).map((query) => db.prepare(query)));
}

async function read(
  route: string,
  supportsGemini = true,
  bearer = token,
  supportsPins = false,
) {
  return mf.dispatchFetch(`${origin}${route}`, {
    headers: {
      Authorization: `Bearer ${bearer}`,
      ...(supportsGemini ? { [GEMINI_PROFILE_HEADER]: "1" } : {}),
      ...(supportsPins ? { [PROFILE_PIN_HEADER]: "1" } : {}),
    },
  });
}

interface Page {
  profiles: ProfileRecord[];
  generation: string;
  next_cursor: string | null;
}

beforeAll(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        worker("rebut", seeds),
        worker(
          "reordered",
          Object.fromEntries(Object.entries(seeds).reverse()),
        ),
        worker("changed", {
          ...seeds,
          "Z-seed": { ...standard, priceVersion: "updated" },
        }),
        worker("pin-admission-disabled", seeds, false),
      ],
    }),
  );
  db = await mf.getD1Database("DB", "rebut");
  await migrate("0002_profiles.sql");
  await insert("SeedOverride", standard).run();
  expect((await read(path)).status).toBe(503);
  expect((await read("/profiles")).status).toBe(200);
  await migrate("0004_profile_list_generation.sql");
  await db.batch([
    insert("A-hidden", gemini),
    insert("SeedTombstone", null),
    insert("Gemini-disabled", { ...gemini, outputMicrousdPerMillion: 14_999_999 }),
    ...Array.from({ length: 140 }, (_, index) =>
      insert(`bulk-${String(index).padStart(3, "0")}-${"x".repeat(52)}`, large),
    ),
  ]);
}, 20_000);

afterEach(() => vi.unstubAllGlobals());
afterAll(async () => mf?.dispose());

it.each([true, false])(
  "pages the same merged records as the legacy Worker route (Gemini: %s)",
  async (supportsGemini) => {
    const legacy = await read("/profiles", supportsGemini);
    const legacyBody = await legacy.text();
    expect(Buffer.byteLength(legacyBody)).toBeGreaterThanOrEqual(69_514);
    const original: { profiles: ProfileRecord[] } = JSON.parse(legacyBody);
    expect(Object.keys(original)).toEqual(["profiles"]);
    expect(original.profiles).toContainEqual({
      id: "SeedOverride",
      revision: 1,
      enabled: true,
      profile: standard,
    });
    expect(original.profiles).toContainEqual({
      id: "SeedTombstone",
      revision: 1,
      enabled: false,
    });
    expect(original.profiles).toContainEqual({
      id: "Z-seed",
      revision: 0,
      enabled: true,
      profile: standard,
    });
    expect(original.profiles.some(({ id }) => id === "A-hidden")).toBe(
      supportsGemini,
    );
    expect(original.profiles.some(({ id }) => id === "SeedsGemini")).toBe(
      supportsGemini,
    );

    const empty = (await (await read(`${path}?limit=1`, false)).json()) as Page;
    expect(empty).toMatchObject({ next_cursor: "A-hidden", profiles: [] });
    const collected: ProfileRecord[] = [];
    const generations = new Set<string>();
    let cursor: string | null = null;
    for (let index = 0; index < 4; index++) {
      const response = await read(
        cursor ? `${path}?after=${cursor}` : path,
        supportsGemini,
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const body = await response.text();
      expect(Buffer.byteLength(body)).toBeLessThanOrEqual(65_536);
      const page: Page = JSON.parse(body);
      if (index === 0) {
        expect(Buffer.byteLength(body)).toBeGreaterThan(64_000);
        expect(page.profiles.length).toBeLessThan(128);
        expect(page.next_cursor).toBe(page.profiles.at(-1)?.id);
      }
      collected.push(...page.profiles);
      generations.add(page.generation);
      cursor = page.next_cursor;
      if (cursor === null) break;
    }
    expect(generations.size).toBe(1);
    expect(cursor).toBeNull();
    expect(collected).toEqual(original.profiles);
  },
);

it.each([true, false])(
  "negotiates the same enabled profile pins on both list routes and sizes pinned pages (Gemini: %s)",
  async (supportsGemini) => {
    const legacyResponse = await read("/profiles", supportsGemini, token, true);
    expect(legacyResponse.status).toBe(200);
    const legacy = await legacyResponse.json() as { profiles: ProfileRecord[] };
    const original = await (await read("/profiles", supportsGemini)).json() as {
      profiles: ProfileRecord[];
    };
    expect(legacy.profiles.map(({ profile_pin, ...record }) => record)).toEqual(
      original.profiles,
    );
    for (const entry of legacy.profiles) {
      if (!entry.enabled) expect(entry).not.toHaveProperty("profile_pin");
      else expect(entry.profile_pin).toEqual(
        await makeProfilePin(entry.id, entry.revision, entry.profile!),
      );
    }
    expect(legacy.profiles.find(({ id }) => id === "Z-seed")?.profile_pin?.revision).toBe(0);
    expect(legacy.profiles.find(({ id }) => id === "SeedOverride")?.profile_pin?.revision).toBe(1);
    expect(legacy.profiles.find(({ id }) => id === "SeedTombstone")).not.toHaveProperty("profile_pin");
    if (supportsGemini) {
      const disabled = legacy.profiles.find(({ id }) => id === "Gemini-disabled");
      expect(disabled).toMatchObject({ enabled: false, profile: { provider: "gemini" } });
      expect(disabled).not.toHaveProperty("profile_pin");
    }

    const plain = await (await read(path, supportsGemini)).json() as Page;
    let cursor: string | null = null;
    const collected: ProfileRecord[] = [];
    const generations = new Set<string>();
    for (let index = 0; index < 4; index++) {
      const response = await read(
        cursor ? `${path}?after=${cursor}` : path, supportsGemini, token, true,
      );
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(Buffer.byteLength(body)).toBeLessThanOrEqual(65_536);
      const page = JSON.parse(body) as Page;
      if (cursor === null) {
        expect(page.profiles.length).toBeLessThan(plain.profiles.length);
        expect(page.generation).not.toBe(plain.generation);
      }
      collected.push(...page.profiles);
      generations.add(page.generation);
      cursor = page.next_cursor;
      if (cursor === null) break;
    }
    expect(cursor).toBeNull();
    expect(generations.size).toBe(1);
    expect(collected).toEqual(legacy.profiles);
  },
);

it("preserves the ordinary response when profile pin admission is disabled", async () => {
  const disabled = await mf.getWorker("pin-admission-disabled");
  for (const route of [path, "/profiles"]) {
    const response = await disabled.fetch(`${origin}${route}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        [GEMINI_PROFILE_HEADER]: "1",
        [PROFILE_PIN_HEADER]: "1",
      },
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(await (await read(route)).text());
  }
});

it("uses a stable seed order and binds the generation to seed contents and provider visibility", async () => {
  const response = await read(`${path}?after=zzz`, true, adminToken);
  expect(response.status).toBe(200);
  const current = (await response.json()) as Page;
  expect(current).toMatchObject({ profiles: [], next_cursor: null });
  const reordered = await mf.getWorker("reordered");
  const changed = await mf.getWorker("changed");
  const headers = {
    Authorization: `Bearer ${token}`,
    [GEMINI_PROFILE_HEADER]: "1",
  };
  const same = (await (
    await reordered.fetch(`${origin}${path}`, { headers })
  ).json()) as Page;
  const different = (await (
    await changed.fetch(`${origin}${path}`, { headers })
  ).json()) as Page;
  const hidden = (await (await read(path, false)).json()) as Page;
  expect(same.generation).toBe(current.generation);
  expect(different.generation).not.toBe(current.generation);
  expect(hidden.generation).not.toBe(current.generation);
});

it.each([
  "limit=0",
  "limit=129",
  "limit=1e1",
  "after=",
  "after=%2f",
  "after=A&after=B",
  "limit=1&limit=2",
])("rejects an invalid page query %s", async (query) =>
  expect((await read(`${path}?${query}`)).status).toBe(400),
);

it("keeps reviewer and admin authentication for the new read route", async () => {
  expect((await read(path, true, "invalid-synthetic-token")).status).toBe(401);
  expect((await read(path)).status).toBe(200);
  expect((await read(path, true, adminToken)).status).toBe(200);
  expect(
    (
      await mf.dispatchFetch(`${origin}${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
      })
    ).status,
  ).toBe(405);
});

it("changes generation on committed old-Worker writes and rejects ambiguous cross-generation selection", async () => {
  const model = "synthetic-uniqueness-probe";
  const existing = { ...standard, model };
  await insert("A-unique", existing).run();
  const first = (await (await read(path)).json()) as Page;
  expect(resolveProfile(first.profiles, { model })).toBe("A-unique");
  await insert("A-unique", large).run();
  expect(((await (await read(path)).json()) as Page).generation).toBe(
    first.generation,
  );

  const update = db
    .prepare(
      `
    UPDATE review_profiles SET revision = revision + 1, profile_json = ?, updated_at = ?
    WHERE id = ? AND revision = ? RETURNING id, revision, profile_json, updated_at
  `,
    )
    .bind(JSON.stringify(existing), timestamp, "z-other", 1);
  for (const mutate of [
    () => insert("z-other", standard).run(),
    () => update.run(),
    () =>
      db
        .prepare("DELETE FROM review_profiles WHERE id = ?")
        .bind("z-other")
        .run(),
  ]) {
    let pages = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (url) => {
        const response = await (
          await mf.getWorker("rebut")
        ).fetch(String(url), {
          headers: {
            Authorization: `Bearer ${token}`,
            [GEMINI_PROFILE_HEADER]: "1",
          },
        });
        if (++pages === 1) await mutate();
        return new Response(await response.arrayBuffer(), {
          status: response.status,
          headers: Object.fromEntries(response.headers.entries()),
        });
      }),
    );
    const select = vi.fn((records: ProfileRecord[]) =>
      resolveProfile(records, { model }),
    );
    await expect(listProfiles(options).then(select)).rejects.toThrow(
      "Profiles changed",
    );
    expect(select).not.toHaveBeenCalled();
    expect(pages).toBe(2);
    const list = await listProfiles(options);
    if (list.find(({ id }) => id === "z-other")?.profile?.model === model)
      expect(() => resolveProfile(list, { model })).toThrow("exactly one");
    else expect(resolveProfile(list, { model })).toBe("A-unique");
  }
});
