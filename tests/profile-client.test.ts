import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  listProfiles,
  profileCommand,
  resolveProfile,
  safeProfileError,
  type ProfileRecord,
} from "../src/client/profiles.js";
import { PROFILE_PIN_HEADER } from "../src/contracts.js";
import { makeProfilePin } from "../src/profile-pin.js";

const profile = {
  model: "gpt-6-astra",
  reasoning: "medium",
  maxOutputTokens: 4096,
  inputMicrousdPerMillion: 1_000_000,
  outputMicrousdPerMillion: 2_000_000,
  priceVersion: "synthetic-v1",
};
const fable: ProfileRecord = {
  id: "fable-medium",
  revision: 7,
  enabled: true,
  profile: { ...profile, provider: "anthropic", model: "claude-fable-5-2" },
};
const servers: Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  await Promise.all(
    servers
      .splice(0)
      .map(
        (server) =>
          new Promise<void>((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve())),
          ),
      ),
  );
});

async function fixture(legacy = false) {
  const records = new Map<string, ProfileRecord>([
    [
      "astra-medium",
      { id: "astra-medium", revision: 1, enabled: true, profile },
    ],
  ]);
  const requests: Array<{
    path: string;
    method: string;
    authorization?: string;
    body?: Record<string, unknown>;
  }> = [];
  let concurrentRecord: ProfileRecord | undefined;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = chunks.length
      ? JSON.parse(Buffer.concat(chunks).toString())
      : undefined;
    const path = new URL(request.url!, "http://127.0.0.1").pathname;
    requests.push({
      path,
      method: request.method!,
      authorization: request.headers.authorization,
      body,
    });
    const send = (status: number, value: object) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(value));
    };
    const token = request.headers.authorization;
    if (
      token !== "Bearer synthetic-review" &&
      token !== "Bearer synthetic-admin"
    )
      return send(401, { private: "token should not appear in errors" });
    if (path === "/profiles" && request.method === "GET")
      return send(200, { profiles: [...records.values()] });
    if (!legacy && path === "/v2/profiles" && request.method === "GET")
      return send(200, {
        profiles: [...records.values()].sort((a, b) => a.id < b.id ? -1 : 1),
        generation: "a".repeat(64),
        next_cursor: null,
      });
    if (
      !path.startsWith("/admin/profiles/") ||
      !["PUT", "DELETE"].includes(request.method!)
    )
      return send(404, {});
    if (token !== "Bearer synthetic-admin")
      return send(403, { private: "admin secret" });
    const id = decodeURIComponent(path.slice("/admin/profiles/".length));
    if (concurrentRecord) records.set(concurrentRecord.id, concurrentRecord);
    const previous = records.get(id);
    if (body.expected_revision !== (previous?.revision ?? 0))
      return send(409, { status: "conflict", private: "do not print body" });
    const record: ProfileRecord = {
      id,
      revision: (previous?.revision ?? 0) + 1,
      enabled: request.method === "PUT",
      ...(request.method === "PUT" ? { profile: body.profile } : {}),
    };
    records.set(id, record);
    return send(200, { status: "updated", record });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Missing synthetic server address");
  const endpoint = `http://127.0.0.1:${address.port}/mcp`;
  const deps = {
    endpoint,
    loadReviewToken: vi.fn(async () => "synthetic-review"),
    loadAdminToken: vi.fn(async () => "synthetic-admin"),
  };
  return {
    endpoint,
    deps,
    records,
    requests,
    race: (record: ProfileRecord) => {
      concurrentRecord = record;
    },
  };
}

const setArgs = (
  id = "future.medium",
  price = "1.234567",
  { model = "gpt-99-future", reasoning = "future_effort", maxOutputTokens = "8192" } = {},
) => [
  "set",
  id,
  "--model",
  model,
  "--reasoning",
  reasoning,
  "--max-output-tokens",
  maxOutputTokens,
  "--input-usd-per-million",
  price,
  "--output-usd-per-million",
  "2.000001",
  "--price-version",
  "explicit-price-v2",
];
const fableArgs = setArgs(fable.id, undefined, {
  model: "claude-fable-5-2",
  reasoning: "medium",
  maxOutputTokens: "30000",
});

describe("remote profile client", () => {
  it("lists and resolves revision-zero seed profiles and CAS replaces them at expected revision zero", async () => {
    const f = await fixture();
    f.records.set("astra-medium", {
      id: "astra-medium",
      revision: 0,
      enabled: true,
      profile,
    });
    const records = await listProfiles({
      endpoint: f.endpoint,
      loadToken: f.deps.loadReviewToken,
    });
    expect(records[0]?.revision).toBe(0);
    expect(resolveProfile(records, {})).toBe("astra-medium");
    await profileCommand(setArgs("astra-medium"), f.deps);
    expect(f.requests[2]?.body?.expected_revision).toBe(0);
    expect(f.records.get("astra-medium")?.revision).toBe(1);
  });
  it("exposes only fixed safe diagnostics to the CLI", () => {
    expect(
      safeProfileError(
        new Error("Profile authentication or authorization failed."),
      ),
    ).toBe("Profile authentication or authorization failed.");
    expect(
      safeProfileError(new Error("private source/token upstream failure")),
    ).toBeUndefined();
    expect(
      safeProfileError({
        message: "Profile authentication or authorization failed.",
      }),
    ).toBeUndefined();
    expect(safeProfileError("private")).toBeUndefined();
  });
  it("lists using reviewer authentication without loading admin credentials", async () => {
    const f = await fixture();
    expect(await profileCommand(["list"], f.deps)).toEqual({
      profiles: [...f.records.values()],
    });
    expect(f.deps.loadReviewToken).toHaveBeenCalledTimes(1);
    expect(f.deps.loadAdminToken).not.toHaveBeenCalled();
    expect(f.requests.map((request) => request.path)).toEqual(["/v2/profiles"]);
  });
  it("falls back once when the first request reaches an older Worker", async () => {
    const f = await fixture(true);
    expect(await profileCommand(["list"], f.deps)).toEqual({
      profiles: [...f.records.values()],
    });
    expect(f.requests.map((request) => request.path)).toEqual(["/v2/profiles", "/profiles"]);
    expect(f.deps.loadReviewToken).toHaveBeenCalledTimes(1);
  });
  it("reports a missing capability when a pin is requested from an older Worker", async () => {
    const f = await fixture(true);
    await expect(profileCommand(["list", "--with-pin"], f.deps)).rejects.toThrow(
      "Profile pin support is required",
    );
    expect(f.requests.map((request) => request.path)).toEqual([
      "/v2/profiles", "/profiles",
    ]);
    expect(f.deps.loadAdminToken).not.toHaveBeenCalled();
  });
  it("renders locally selected profile pins only when requested", async () => {
    const enabled = { id: "astra-medium", revision: 0, enabled: true, profile };
    const disabled = { id: "disabled", revision: 3, enabled: false };
    const registry = {
      list: async () => [enabled, disabled],
    } as unknown as import("../src/profiles.js").ProfileRegistry;
    expect(await profileCommand(["list"], { registry })).toEqual({
      profiles: [enabled, disabled],
    });
    expect(await profileCommand(["list", "--with-pin"], { registry })).toEqual({
      profiles: [
        {
          ...enabled,
          profile_pin: await makeProfilePin(enabled.id, enabled.revision, profile),
        },
        disabled,
      ],
    });
  });
  it("creates future models with exact explicit prices and uses admin authentication for snapshot and CAS", async () => {
    const f = await fixture();
    const output = await profileCommand(setArgs(), f.deps);
    expect(output).toEqual({
      status: "updated",
      record: {
        id: "future.medium",
        revision: 1,
        enabled: true,
        profile: {
          ...profile,
          model: "gpt-99-future",
          reasoning: "future_effort",
          maxOutputTokens: 8192,
          inputMicrousdPerMillion: 1234567,
          outputMicrousdPerMillion: 2000001,
          priceVersion: "explicit-price-v2",
        },
      },
    });
    expect(f.requests.map((request) => [request.method, request.path])).toEqual(
      [
        ["GET", "/v2/profiles"],
        ["PUT", "/admin/profiles/future.medium"],
      ],
    );
    expect(
      f.requests.every(
        (request) => request.authorization === "Bearer synthetic-admin",
      ),
    ).toBe(true);
    expect(f.requests[1]?.body?.expected_revision).toBe(0);
    expect(f.deps.loadReviewToken).not.toHaveBeenCalled();
    expect(JSON.stringify(output)).not.toContain("synthetic-admin");
  });
  it("updates a stored Fable profile with its inferred provider and snapshot revision", async () => {
    const f = await fixture();
    f.records.set(fable.id, fable);
    const output = await profileCommand(fableArgs, f.deps);
    const saved = f.records.get(fable.id);
    expect(output).toEqual({ status: "updated", record: saved });
    expect(saved).toMatchObject({
      revision: 8,
      enabled: true,
      profile: { provider: "anthropic", maxOutputTokens: 30_000 },
    });
    expect(f.requests.map(({ method, path }) => [method, path])).toEqual([
      ["GET", expect.stringMatching(/^\/(?:v2\/)?profiles$/)],
      ["PUT", "/admin/profiles/fable-medium"],
    ]);
    expect(f.requests[1]?.body).toMatchObject({
      expected_revision: 7,
      profile: { provider: "anthropic", maxOutputTokens: 30_000 },
    });
  });
  it.each([
    ["a malformed model", setArgs("future", undefined, { model: "invalid model" })],
    ["an unsupported extended limit", setArgs("future", undefined, { maxOutputTokens: "16385" })],
    ["an unsupported Fable effort with an extended limit", setArgs("fable", undefined, { model: "claude-fable-5-2", maxOutputTokens: "30000" })],
    ["a limit above 50,000", setArgs("fable", undefined, { model: "claude-fable-5-2", reasoning: "medium", maxOutputTokens: "50001" })],
    ["an explicit OpenAI model/limit mismatch", [...fableArgs, "--provider", "openai"]],
    ["an unsupported explicit Anthropic effort", [...setArgs(), "--provider", "anthropic"]],
    ["an unsupported explicit Gemini model", [...setArgs(), "--provider", "gemini"]],
  ])("rejects %s before loading credentials or accessing Worker profiles", async (_label, args) => {
    const f = await fixture();
    await expect(profileCommand(args, f.deps)).rejects.toThrow("Invalid profile configuration.");
    expect(f.requests).toEqual([]);
    expect(f.deps.loadAdminToken).not.toHaveBeenCalled();
    expect(f.deps.loadReviewToken).not.toHaveBeenCalled();
  });
  it.each([
    ["new", undefined],
    ["tombstoned", { id: fable.id, revision: 8, enabled: false }],
  ])("defaults a %s profile to OpenAI and rejects Fable's extended limit", async (_label, previous) => {
    const f = await fixture();
    if (previous) f.records.set(fable.id, previous);
    await expect(profileCommand(fableArgs, f.deps)).rejects.toThrow("Invalid profile configuration.");
    expect(f.requests.map(({ method, path }) => [method, path])).toEqual([
      ["GET", expect.stringMatching(/^\/(?:v2\/)?profiles$/)],
    ]);
    expect(f.records.get(fable.id)).toEqual(previous);
  });
  it.each([
    ["6", "revision conflict"],
    ["7", "Invalid profile configuration."],
  ])("checks revision %s before validating the inferred provider's policy", async (revision, message) => {
    const f = await fixture();
    f.records.set(fable.id, fable);
    const args = setArgs(fable.id, undefined, { model: "gpt-6.2-astra", maxOutputTokens: "30000" });
    await expect(profileCommand([...args, "--if-revision", revision], f.deps)).rejects.toThrow(message);
    expect(f.requests.map(({ method, path }) => [method, path])).toEqual([
      ["GET", expect.stringMatching(/^\/(?:v2\/)?profiles$/)],
    ]);
    expect(f.records.get(fable.id)).toEqual(fable);
  });
  it("reads revision for removal and supports explicit provider/revision without a snapshot", async () => {
    const f = await fixture();
    expect(await profileCommand(["remove", "astra-medium"], f.deps)).toEqual({
      status: "updated",
      record: { id: "astra-medium", revision: 2, enabled: false },
    });
    expect(f.requests[1]?.body).toEqual({ expected_revision: 1 });
    await profileCommand(
      [
        ...setArgs("astra-medium"),
        "--if-revision",
        "2",
        "--provider",
        "openai",
      ],
      f.deps,
    );
    expect(f.requests.map((request) => request.method)).toEqual([
      "GET",
      "DELETE",
      "PUT",
    ]);
    expect(f.requests[2]?.body?.expected_revision).toBe(2);
  });
  it("surfaces a CAS race safely and never retries the write", async () => {
    const f = await fixture();
    f.records.set(fable.id, fable);
    const concurrent = {
      ...fable,
      revision: 8,
      profile: { ...profile, maxOutputTokens: 2048 },
    };
    f.race(concurrent);
    await expect(profileCommand(fableArgs, f.deps)).rejects.toThrow(
      "revision conflict",
    );
    expect(f.requests.map((request) => request.method)).toEqual(["GET", "PUT"]);
    expect(f.requests[1]?.body).toMatchObject({
      expected_revision: 7,
      profile: { provider: "anthropic", maxOutputTokens: 30_000 },
    });
    expect(f.records.get(fable.id)).toEqual(concurrent);
  });
  it("does not accept reviewer credentials for administration or disclose token/error bodies", async () => {
    const f = await fixture();
    const stderr = vi.spyOn(process.stderr, "write");
    await expect(
      profileCommand(["remove", "astra-medium", "--if-revision", "1"], {
        ...f.deps,
        loadAdminToken: f.deps.loadReviewToken,
      }),
    ).rejects.toThrow("authentication or authorization");
    await expect(
      listProfiles({
        endpoint: f.endpoint,
        loadToken: async () => "synthetic-wrong",
      }),
    ).rejects.toThrow("authentication or authorization");
    expect(f.requests).toHaveLength(2);
    expect(stderr).not.toHaveBeenCalled();
  });
  it.each([
    "0",
    "-1",
    "0.0000001",
    "1e3",
    "NaN",
    "1000000.000001",
    "1.1234567",
  ])(
    "rejects invalid price %s before any HTTP or credential lookup",
    async (price) => {
      const deps = {
        endpoint: "https://synthetic.invalid/mcp",
        loadReviewToken: vi.fn(async () => "fake"),
        loadAdminToken: vi.fn(async () => "fake"),
      };
      const fetcher = vi.fn();
      vi.stubGlobal("fetch", fetcher);
      await expect(
        profileCommand(setArgs("future", price), deps),
      ).rejects.toThrow();
      expect(fetcher).not.toHaveBeenCalled();
      expect(deps.loadAdminToken).not.toHaveBeenCalled();
    },
  );
  it.each(["0.000001", "1000000"])(
    "accepts exact price boundary %s",
    async (price) => {
      const f = await fixture();
      await profileCommand(
        [...setArgs("boundary", price), "--if-revision", "0"],
        f.deps,
      );
      expect(f.records.get("boundary")?.profile?.inputMicrousdPerMillion).toBe(
        price === "0.000001" ? 1 : 1_000_000_000_000,
      );
    },
  );
  it.each([
    ["set", "invalid/id"],
    ["remove", "safe", "--if-revision", "-1"],
    ["remove", "safe", "--if-revision", "9007199254740992"],
    ["remove", "safe", "--unknown", "1"],
    ["remove", "safe", "--if-revision", "1", "--if-revision", "1"],
    setArgs().filter(
      (_, index, args) =>
        index !== args.indexOf("--price-version") &&
        index !== args.indexOf("--price-version") + 1,
    ),
  ])(
    "rejects malformed or incomplete command flags",
    async (...args: string[]) => {
      const f = await fixture();
      await expect(profileCommand(args, f.deps)).rejects.toThrow();
      expect(f.requests).toHaveLength(0);
    },
  );
  it.each([
    {},
    { profiles: [{ id: "safe", revision: 1, enabled: true }] },
    { profiles: [{ id: "safe", revision: -1, enabled: false }] },
    { profiles: [{ id: "../bad", revision: 1, enabled: false }] },
    {
      profiles: [
        {
          id: "safe",
          revision: 1,
          enabled: true,
          profile: { ...profile, maxOutputTokens: 16385 },
        },
      ],
    },
    {
      profiles: [
        { id: "safe", revision: 1, enabled: false },
        { id: "safe", revision: 2, enabled: false },
      ],
    },
  ])(
    "rejects malformed profile responses without disclosing payloads",
    async (value) => {
      const fetcher = vi.fn<typeof fetch>(async () => Response.json({
        generation: "a".repeat(64),
        next_cursor: null,
        ...value,
      }));
      vi.stubGlobal("fetch", fetcher);
      await expect(
        listProfiles({
          endpoint: "https://synthetic.invalid/mcp",
          loadToken: async () => "fake",
        }),
      ).rejects.toThrow("Invalid profile service response");
      expect(fetcher).toHaveBeenCalledTimes(1);
    },
  );
  it.each([302, 401, 403, 409, 503])(
    "does not retry HTTP %s or disclose private bodies",
    async (status) => {
      const fetcher = vi.fn<typeof fetch>(
        async () =>
          new Response("private token body", {
            status,
            headers: { Location: "https://elsewhere.invalid/profiles" },
          }),
      );
      vi.stubGlobal("fetch", fetcher);
      const error = await listProfiles({
        endpoint: "https://synthetic.invalid/mcp",
        loadToken: async () => "fake",
      }).catch((error: Error) => error);
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).not.toContain("private");
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(fetcher.mock.calls[0]?.[1]?.redirect).toBe("error");
    },
  );
  it("bounds streamed response bytes and malformed JSON", async () => {
    for (const body of ["x".repeat(65537), "not-json"]) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(body)),
      );
      await expect(
        listProfiles({
          endpoint: "https://synthetic.invalid/mcp",
          loadToken: async () => "fake",
        }),
      ).rejects.toThrow("Profile request failed");
    }
  });
  it("times out stalled fetch and body reads after fifteen seconds", async () => {
    vi.useFakeTimers();
    for (const fetcher of [
      vi.fn<typeof fetch>(() => new Promise(() => {})),
      vi.fn<typeof fetch>(
        async () => new Response(new ReadableStream({ start() {} })),
      ),
    ]) {
      vi.stubGlobal("fetch", fetcher);
      const failed = expect(
        listProfiles({
          endpoint: "https://synthetic.invalid/mcp",
          loadToken: async () => "fake",
        }),
      ).rejects.toThrow("Profile request failed");
      await vi.advanceTimersByTimeAsync(15000);
      await failed;
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
  });
});

describe("profile pagination", () => {
  const options = {
    endpoint: "https://synthetic.invalid/mcp",
    loadToken: async () => "fake",
  };
  const first = { id: "A-first", revision: 2, enabled: true, profile };
  const second = { id: "C-second", revision: 1, enabled: true, profile };
  const gen = "a".repeat(64);
  const page = (
    profiles: ProfileRecord[],
    next_cursor: string | null,
    generation = gen,
  ) => Response.json({ profiles, next_cursor, generation });

  it("requests pins on every page and preserves validated pins", async () => {
    const pinnedFirst = {
      ...first,
      profile_pin: await makeProfilePin(first.id, first.revision, profile),
    };
    const pinnedSecond = {
      ...second,
      profile_pin: await makeProfilePin(second.id, second.revision, profile),
    };
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(page([pinnedFirst], first.id))
      .mockResolvedValueOnce(page([pinnedSecond], null));
    vi.stubGlobal("fetch", fetcher);
    await expect(listProfiles(options, true)).resolves.toEqual([
      pinnedFirst, pinnedSecond,
    ]);
    expect(fetcher.mock.calls.map(([, init]) =>
      new Headers(init?.headers).get(PROFILE_PIN_HEADER),
    )).toEqual(["1", "1"]);
  });

  it("negotiates the legacy fallback and permits missing pins from an older Worker", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("Not found", { status: 404 }))
      .mockResolvedValueOnce(Response.json({ profiles: [first] }));
    vi.stubGlobal("fetch", fetcher);
    await expect(listProfiles(options, true)).resolves.toEqual([first]);
    expect(fetcher.mock.calls.map(([, init]) =>
      new Headers(init?.headers).get(PROFILE_PIN_HEADER),
    )).toEqual(["1", "1"]);
  });

  it("rejects unsolicited pins on ordinary profile lists", async () => {
    const pinned = {
      ...first,
      profile_pin: await makeProfilePin(first.id, first.revision, profile),
    };
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(page([pinned], null));
    vi.stubGlobal("fetch", fetcher);
    await expect(listProfiles(options)).rejects.toThrow("Invalid profile service response");
    expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).has(PROFILE_PIN_HEADER)).toBe(false);
  });

  it.each([
    { revision: 3 },
    { revision: Number.MAX_SAFE_INTEGER + 1 },
    { digest_version: 0 },
    { digest: "A".repeat(64) },
    { digest: "a".repeat(63) },
    { extra: true },
  ])("rejects an invalid negotiated pin (%o)", async (changes) => {
    const pin = {
      ...await makeProfilePin(first.id, first.revision, profile),
      ...changes,
    };
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValueOnce(
      Response.json({
        profiles: [{ ...first, profile_pin: pin }],
        generation: gen,
        next_cursor: null,
      }),
    ));
    await expect(listProfiles(options, true)).rejects.toThrow("Invalid profile service response");
  });

  it("rejects pins on disabled records", async () => {
    const pinned = {
      ...first,
      enabled: false,
      profile_pin: await makeProfilePin(first.id, first.revision, profile),
    };
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValueOnce(page([pinned], null)));
    await expect(listProfiles(options, true)).rejects.toThrow("Invalid profile service response");
  });

  it("follows an empty advancing page and uses the complete list for uniqueness and revisions", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(page([first], first.id))
      .mockResolvedValueOnce(page([], "B-hidden"))
      .mockResolvedValueOnce(page([second], null))
      .mockResolvedValueOnce(page([first], first.id))
      .mockResolvedValueOnce(page([second], null))
      .mockResolvedValueOnce(
        Response.json({
          status: "updated",
          record: { id: second.id, revision: 2, enabled: false },
        }),
      );
    vi.stubGlobal("fetch", fetcher);
    const listed = await listProfiles(options);
    expect(listed).toEqual([first, second]);
    expect(() => resolveProfile(listed, { model: profile.model })).toThrow(
      "exactly one",
    );
    expect(
      fetcher.mock.calls
        .slice(0, 3)
        .map(([url]) => new URL(String(url)).searchParams.get("after")),
    ).toEqual([null, first.id, "B-hidden"]);

    const removed = await profileCommand(["remove", second.id], {
      endpoint: options.endpoint,
      loadReviewToken: options.loadToken,
      loadAdminToken: options.loadToken,
    });
    expect(removed).toMatchObject({ record: { id: second.id, revision: 2 } });
    expect(fetcher.mock.calls[5]?.[1]).toMatchObject({
      method: "DELETE",
      body: JSON.stringify({ expected_revision: 1 }),
    });
  });

  it.each([
    [
      "changed generation",
      () => page([second], null, "b".repeat(64)),
      "Profiles changed",
    ],
    [
      "repeated cursor",
      () => page([], "B-cursor"),
      "Invalid profile service response",
    ],
    [
      "backward cursor",
      () => page([], first.id),
      "Invalid profile service response",
    ],
    [
      "cursor before a record",
      () => page([second], "C-earlier"),
      "Invalid profile service response",
    ],
    [
      "repeated record",
      () => page([first], null),
      "Invalid profile service response",
    ],
    [
      "out-of-order records",
      () => page([{ ...second, id: "D-later" }, second], null),
      "Invalid profile service response",
    ],
    [
      "missing terminator",
      () => Response.json({ generation: gen, profiles: [second] }),
      "Invalid profile service response",
    ],
    [
      "truncated body",
      () => new Response('{"profiles":['),
      "Profile request failed",
    ],
    [
      "short body",
      () =>
        new Response(
          JSON.stringify({
            profiles: [second],
            generation: gen,
            next_cursor: null,
          }),
          {
            headers: { "content-length": "5000" },
          },
        ),
      "Profile request failed",
    ],
    [
      "later 404",
      () => new Response("Not found", { status: 404 }),
      "Profile request failed",
    ],
    [
      "later 503",
      () => new Response(null, { status: 503 }),
      "Profile service unavailable",
    ],
  ] as const)(
    "rejects %s without a fallback or a write",
    async (_case, next, message) => {
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(page([first], "B-cursor"))
        .mockResolvedValueOnce(next());
      vi.stubGlobal("fetch", fetcher);
      await expect(
        profileCommand(["remove", first.id], {
          endpoint: options.endpoint,
          loadReviewToken: options.loadToken,
          loadAdminToken: options.loadToken,
        }),
      ).rejects.toThrow(message);
      expect(
        fetcher.mock.calls.map(([url, init]) => [
          new URL(String(url)).pathname,
          init?.method,
        ]),
      ).toEqual([
        ["/v2/profiles", "GET"],
        ["/v2/profiles", "GET"],
      ]);
    },
  );

  it("retains the legacy single-response byte limit", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("Not found", { status: 404 }))
      .mockResolvedValueOnce(new Response(" ".repeat(65_537)));
    vi.stubGlobal("fetch", fetcher);
    await expect(listProfiles(options)).rejects.toThrow(
      "Profile request failed",
    );
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])(
    "requires completion within 256 pages (terminal page present: %s)",
    async (complete) => {
      let pages = 0;
      const fetcher = vi.fn<typeof fetch>(async () => {
        pages++;
        return page(
          [],
          complete && pages === 256
            ? null
            : `ID-${String(pages).padStart(3, "0")}`,
        );
      });
      vi.stubGlobal("fetch", fetcher);
      if (complete) await expect(listProfiles(options)).resolves.toEqual([]);
      else
        await expect(listProfiles(options)).rejects.toThrow(
          "Profile request failed",
        );
      expect(fetcher).toHaveBeenCalledTimes(256);
    },
  );

  it.each([true, false])(
    "shares 15 seconds across requests (legacy fallback: %s)",
    async (legacy) => {
      vi.useFakeTimers();
      const fetcher = vi
        .fn<typeof fetch>()
        .mockImplementationOnce(
          () =>
            new Promise((resolve) =>
              setTimeout(() => {
                resolve(
                  legacy
                    ? new Response("Not found", { status: 404 })
                    : page([first], first.id),
                );
              }, 10_000),
            ),
        )
        .mockImplementationOnce(
          () =>
            new Promise((resolve) =>
              setTimeout(() => {
                resolve(
                  legacy
                    ? Response.json({ profiles: [first] })
                    : page([second], second.id),
                );
              }, 6_000),
            ),
        );
      vi.stubGlobal("fetch", fetcher);
      const failed = expect(
        profileCommand(["remove", first.id], {
          endpoint: options.endpoint,
          loadReviewToken: options.loadToken,
          loadAdminToken: options.loadToken,
        }),
      ).rejects.toThrow("Profile request failed");
      await vi.advanceTimersByTimeAsync(15_000);
      await failed;
      expect(fetcher.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual([
        "GET",
        "GET",
      ]);
    },
  );
});

describe("profile resolution", () => {
  const records: ProfileRecord[] = [
    { id: "astra-medium", revision: 1, enabled: true, profile },
    {
      id: "future.high",
      revision: 2,
      enabled: true,
      profile: { ...profile, model: "future-model", reasoning: "high" },
    },
    { id: "disabled", revision: 3, enabled: false, profile },
  ];
  it("uses the installed default, model+default-medium, and explicit profile override", () => {
    expect(resolveProfile(records, {})).toBe("astra-medium");
    expect(resolveProfile(records, { model: "gpt-6-astra" })).toBe(
      "astra-medium",
    );
    expect(
      resolveProfile(records, { model: "future-model", reasoning: "high" }),
    ).toBe("future.high");
    expect(
      resolveProfile(records, {
        profile: "future.high",
        model: "other",
        reasoning: "none",
      }),
    ).toBe("future.high");
  });
  it("rejects disabled, missing, ambiguous and unavailable-default selections", () => {
    expect(() => resolveProfile(records, { profile: "disabled" })).toThrow();
    expect(() => resolveProfile(records, { model: "missing" })).toThrow();
    expect(() =>
      resolveProfile([...records, { ...records[0]!, id: "same-model" }], {
        model: "gpt-6-astra",
      }),
    ).toThrow("exactly one");
    expect(() => resolveProfile(records.slice(1), {})).toThrow("Default");
  });
});

it("does not inherit a disabled record's retained provider on local or remote mutation", async () => {
  const previous: ProfileRecord = {
    id: "disabled-retained",
    revision: 2,
    enabled: false,
    profile: { ...profile, provider: "anthropic", model: "claude-opus-5-5" },
  };
  const localSet = vi.fn(
    async (
      id: string,
      value: import("../src/contracts.js").Profile,
      revision: number,
    ) => ({
      status: "updated" as const,
      record: { id, revision: revision + 1, enabled: true, profile: value },
    }),
  );
  const local = {
    list: async () => [previous],
    set: localSet,
  } as unknown as import("../src/profiles.js").ProfileRegistry;
  await profileCommand(setArgs(previous.id), { registry: local });
  expect(localSet.mock.calls[0]?.[1].provider).toBeUndefined();
  const f = await fixture();
  f.records.set(previous.id, previous);
  await profileCommand(setArgs(previous.id), f.deps);
  expect(f.records.get(previous.id)?.profile?.provider).toBeUndefined();
});

it("reads a policy-disabled Gemini profile and preserves its provider when repairing rates", async () => {
  const f = await fixture();
  const profile = {
    provider: "gemini" as const,
    model: "gemini-4-neon",
    reasoning: "low",
    maxOutputTokens: 1024,
    inputMicrousdPerMillion: 3_000_000,
    outputMicrousdPerMillion: 14_999_999,
    priceVersion: "old-rates",
  };
  const disabled = { id: "gemini-neon", revision: 7, enabled: false, profile };
  f.records.set(disabled.id, disabled);
  const listed = await listProfiles({ endpoint: f.endpoint, loadToken: f.deps.loadReviewToken });
  expect(listed).toContainEqual(disabled);
  expect(() => resolveProfile(listed, { profile: disabled.id })).toThrow("unavailable");
  const repair = await profileCommand([
    "set", disabled.id, "--model", profile.model, "--reasoning", profile.reasoning,
    "--max-output-tokens", "1024", "--input-usd-per-million", "3",
    "--output-usd-per-million", "15", "--price-version", "new-rates",
  ], f.deps);
  expect(repair).toMatchObject({
    status: "updated",
    record: { id: disabled.id, revision: 8, enabled: true, profile: { provider: "gemini" } },
  });
  expect(f.requests.slice(1).map(({ method, path }) => [method, path])).toEqual([
    ["GET", expect.stringMatching(/^\/(?:v2\/)?profiles$/)],
    ["PUT", "/admin/profiles/gemini-neon"],
  ]);
  expect(f.requests.at(-1)?.body).toMatchObject({
    expected_revision: 7,
    profile: { provider: "gemini", outputMicrousdPerMillion: 15_000_000 },
  });
});
