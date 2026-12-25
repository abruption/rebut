import { constants } from "node:fs";
import { lstat, mkdir, open, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { createNodeHttpTransport } from "./client/http.js";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import {
  defaultReviewProfile,
  REVIEW_VERIFY_GUIDANCE,
  ReviewInputSchema,
  ReviewVerifyInputSchema,
  type Provider,
  type ReviewInput,
} from "./contracts.js";
import { ReviewManySchema, REVIEW_MANY_GUIDANCE } from "./review-many.js";
import { registerReviewPair } from "./client/review-pair.js";
import { applySpendOverrides, LOCAL_BUDGET_ENV, parseConfig } from "./config.js";
import {
  handleReview,
  handleReviewMany,
  handleReviewVerify,
  pendingMetadata,
  statusMetadata,
  ProviderKeyUnavailable,
} from "./service.js";
import { Ledger, monthlyCycleInsert } from "./ledger.js";
import { validMonthlyStartDay } from "./budget-cycle.js";
import { ProfileRegistry } from "./profiles.js";
import { resolveProfile } from "./client/profiles.js";
import {
  settingsPath,
  type Settings,
  type McpClient,
} from "./client/settings.js";
import { loadToken } from "./client/secrets.js";

const PRINCIPAL = "local";
export const DEFAULT_LOCAL_LIMITS = Object.freeze({
  dailyMicrousd: 6_660_000,
  monthlyMicrousd: 200_000_000,
  requestMicrousd: 6_660_000,
  maxConcurrent: 1,
  dailyRequests: 100,
});
export function localDirectory(): string {
  return process.env.REBUT_CONFIG_DIR
    ? join(dirname(settingsPath()), "local")
    : join(homedir(), ".local", "share", "rebut", "local");
}
export async function localConfig(settings: Settings) {
  const defaults = JSON.parse(
    await readFile(new URL("../config.example.json", import.meta.url), "utf8"),
  );
  return parseConfig(
    JSON.stringify({
      ...defaults,
      hostname: "localhost",
      limits: settings.localLimits ?? DEFAULT_LOCAL_LIMITS,
    }),
  );
}
async function privatePath(path: string, directory: boolean) {
  const stat = await lstat(path);
  if (
    stat.isSymbolicLink() ||
    (directory ? !stat.isDirectory() : !stat.isFile()) ||
    (!directory && stat.nlink !== 1)
  )
    throw Error("LOCAL_STORAGE_UNSAFE");
  if (
    process.platform !== "win32" &&
    ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.())
  )
    throw Error("LOCAL_STORAGE_UNSAFE");
}
function adapter(database: DatabaseSync): D1Database {
  return {
    prepare(sql: string) {
      let args: SQLInputValue[] = [];
      return {
        bind(...values: SQLInputValue[]) {
          args = values;
          return this;
        },
        async first<T>() {
          return (database.prepare(sql).get(...args) ?? null) as T | null;
        },
        async all<T>() {
          return {
            success: true,
            results: database.prepare(sql).all(...args) as T[],
          };
        },
        async run() {
          database.prepare(sql).run(...args);
          return { success: true };
        },
      };
    },
  } as unknown as D1Database;
}
export async function openLocalRuntime(
  settings: Settings,
  options: {
    directory?: string;
    fetcher?: typeof fetch;
    loadApiKey?: (provider: Provider) => Promise<string>;
  } = {},
) {
  const config = await localConfig(settings);
  const spendOverrides = process.env[LOCAL_BUDGET_ENV];
  // Claude Code expands an unset forwarded variable to an empty string.
  if (spendOverrides) {
    try {
      config.limits = applySpendOverrides(config.limits, spendOverrides);
    } catch {
      throw Error("LOCAL_BUDGET_OVERRIDE_INVALID");
    }
  }
  // Read package assets before taking SQLite's write lock: no async I/O while
  // another process could block the event loop waiting for that lock.
  const migrations = await Promise.all(
    ["0001_ledger.sql", "0002_profiles.sql", "0003_budget_cycle.sql"].map(
      (name) =>
        readFile(new URL("../migrations/" + name, import.meta.url), "utf8"),
    ),
  );
  const directory = resolve(options.directory ?? localDirectory());
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await privatePath(directory, true);
  const path = join(directory, "ledger.sqlite");
  try {
    const file = await open(
      path,
      constants.O_CREAT |
        constants.O_EXCL |
        constants.O_RDWR |
        (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    await file.close();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  await privatePath(path, false);
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(path);
  let initialized = false;
  try {
    database.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE;");
    const version = Number(
      database.prepare("PRAGMA user_version").get()?.user_version,
    );
    if (!Number.isInteger(version) || version < 0 || version > 3)
      throw Error("LOCAL_SCHEMA_UNSUPPORTED");
    if (version < 1) database.exec(migrations[0]!);
    if (version < 2) database.exec(migrations[1]!);
    if (version < 2) database.exec("PRAGMA user_version=2;");
    database.exec("COMMIT;");
    initialized = true;
  } finally {
    if (!initialized) {
      try {
        database.exec("ROLLBACK");
      } catch {}
      database.close();
    }
  }
  const db = adapter(database);
  const env = {
    DB: db,
    REBUT_CONFIG: JSON.stringify(config),
    REBUT_PROFILE_PIN_ADMISSION: "true",
    ...(settings.requireProfilePin ? { REBUT_REQUIRE_PROFILE_PIN: "true" } : {}),
  };
  const profiles = new ProfileRegistry(db, config.profiles);
  const ledger = new Ledger(db);
  function setFirstCustomBudgetCycle(day: number, now: Date) {
    // Keep the schema upgrade and opt-in in the same synchronous transaction.
    database.exec("BEGIN IMMEDIATE;");
    try {
      const version = Number(
        database.prepare("PRAGMA user_version").get()?.user_version,
      );
      if (version === 3) {
        database.exec("COMMIT;");
        return false;
      }
      if (version !== 2) throw Error("LOCAL_SCHEMA_UNSUPPORTED");
      database.exec(migrations[2]!);
      const { sql, args } = monthlyCycleInsert(day, now);
      if (!database.prepare(sql).run(...args).changes) {
        database.exec("ROLLBACK;");
        return true;
      }
      database.exec("PRAGMA user_version=3; COMMIT;");
      return true;
    } catch (error) {
      try {
        database.exec("ROLLBACK;");
      } catch {}
      throw error;
    }
  }
  const shutdown = new AbortController();
  const http = createNodeHttpTransport();
  const providerFetch = options.fetcher ?? http.fetch;
  const active = new Set<Promise<object>>();
  let closing: Promise<void> | undefined;
  async function runLocalReview(
    handler: typeof handleReview | typeof handleReviewMany | typeof handleReviewVerify,
    raw: unknown,
    signal?: AbortSignal,
  ) {
    if (shutdown.signal.aborted) throw Error("LOCAL_RUNTIME_CLOSED");
    const reviewSignal = AbortSignal.any([
      shutdown.signal,
      ...(signal ? [signal] : []),
    ]);
    const work = handler(raw, PRINCIPAL, env, {
      fetcher: providerFetch,
      loadApiKey:
        options.loadApiKey ??
        ((provider) => loadToken(settings, "provider", provider, reviewSignal)),
      signal: reviewSignal,
    });
    active.add(work);
    try {
      return await work;
    } finally {
      active.delete(work);
    }
  }
  return {
    path,
    config,
    profiles,
    budget: () => ledger.budget(config.limits),
    async scheduleMonthlyCycle(day: number, now = new Date()) {
      if (!validMonthlyStartDay(day)) throw Error("INVALID_MONTHLY_START_DAY");
      if (day !== 1 && setFirstCustomBudgetCycle(day, now))
        return ledger.monthlyCycleSetting(day);
      return ledger.scheduleMonthlyCycle(day, now);
    },
    review: (raw: unknown, signal?: AbortSignal) =>
      runLocalReview(handleReview, raw, signal),
    reviewVerify: (raw: unknown, signal?: AbortSignal) =>
      runLocalReview(handleReviewVerify, raw, signal),
    reviewMany: (raw: unknown, signal?: AbortSignal) =>
      runLocalReview(handleReviewMany, raw, signal),
    pending: () => pendingMetadata(ledger, PRINCIPAL),
    async status(id: string) {
      const row = await ledger.get(PRINCIPAL, id);
      return row ? statusMetadata(row) : { status: "not_found" };
    },
    close() {
      return (closing ??= (async () => {
        shutdown.abort();
        await Promise.allSettled([...active]);
        try {
          await http.close();
        } finally {
          database.close();
        }
      })());
    },
  };
}
export type LocalRuntime = Awaited<ReturnType<typeof openLocalRuntime>>;
const toolResult = (value: object) => ({
  content: [
    {
      type: "text" as const,
      text: JSON.stringify({ backend: "local", ...value }),
    },
  ],
});
export async function localMcpServer(
  runtime: LocalRuntime,
  settings: Settings,
  client?: McpClient,
) {
  const clientProfile = client && settings.clientProfiles?.[client];
  const records = await runtime.profiles.list();
  const hasPreference = !!(
    settings.defaultModel ||
    settings.defaultReasoning ||
    settings.defaultProfile ||
    clientProfile
  );
  let preferred: string | undefined,
    unavailable = false;
  try {
    preferred = resolveProfile(records, {
      profile: clientProfile ?? settings.defaultProfile,
      provider: settings.provider,
      model:
        settings.defaultModel || settings.defaultReasoning
          ? (settings.defaultModel ??
            records.find(
              (r) =>
                r.id === defaultReviewProfile(settings.provider) && r.enabled,
            )?.profile?.model)
          : undefined,
      reasoning: settings.defaultReasoning,
    });
  } catch {
    unavailable = hasPreference;
  }
  const server = new McpServer({ name: "rebut-mcp", version: "0.8.5" });
  const singleReview = async (
    handler: typeof runtime.review,
    input: unknown,
    signal: AbortSignal,
  ) => {
    // Preferences are collection/description hints. The explicit frozen
    // request profile and existing-ID metadata remain authoritative.
    try {
      return toolResult(await handler(input, signal));
    } catch (error) {
      if (error instanceof ProviderKeyUnavailable)
        return {
          isError: true,
          ...toolResult({
            status: "provider_key_unavailable",
            message:
              "Check local credentials with rebut doctor and query the original ID before any further paid invocation.",
          }),
        };
      return {
        isError: true,
        ...toolResult({
          status: "request_failed",
          message:
            "Query review_status with the same request_id before any further paid invocation.",
        }),
      };
    }
  };
  const review = (input: ReviewInput, signal: AbortSignal) =>
    singleReview(runtime.review, input, signal);
  server.registerTool(
    "review",
    {
      description: `Explicit opt-in provider review. Local per-device ledger; budgets are not shared with another machine or Worker. Keep the original request_id and backend after uncertainty; never replay another backend's uncertain request here. ${preferred ? "Preferred profile: " + preferred : unavailable ? "Configured profile is unavailable." : "Select an enabled profile explicitly."}${client ? " For new bundles, use rebut collect --client " + client + " to apply this client default." : ""}`,
      inputSchema: ReviewInputSchema,
    },
    (input, extra) => review(input, extra.mcpReq.signal),
  );
  server.registerTool(
    "review_verify",
    { description: REVIEW_VERIFY_GUIDANCE, inputSchema: ReviewVerifyInputSchema },
    (input, extra) => singleReview(runtime.reviewVerify, input, extra.mcpReq.signal),
  );
  server.registerTool(
    "review_status",
    {
      description:
        "Read local metadata only; no paid execution and no review-body replay.",
      inputSchema: z
        .object({
          request_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/),
        })
        .strict(),
    },
    async ({ request_id }) => {
      try {
        return toolResult(await runtime.status(request_id));
      } catch {
        return {
          isError: true,
          ...toolResult({ status: "status_unavailable" }),
        };
      }
    },
  );
  const reviewMany = async (input: z.infer<typeof ReviewManySchema>, signal: AbortSignal) => {
    try {
      return toolResult(await runtime.reviewMany(input, signal));
    } catch (error) {
      return {
        isError: true,
        ...toolResult({
          status: error instanceof ProviderKeyUnavailable
            ? "provider_key_unavailable"
            : "request_failed",
          message: "Check review_status for every original request ID before any further paid invocation.",
        }),
      };
    }
  };
  registerReviewPair(server, review, runtime.config.limits.maxConcurrent, reviewMany);
  server.registerTool(
    "review_many",
    { description: REVIEW_MANY_GUIDANCE, inputSchema: ReviewManySchema },
    (input, extra) => reviewMany(input, extra.mcpReq.signal),
  );
  return server;
}
export async function serveLocalStdio(settings: Settings, client?: McpClient) {
  const runtime = await openLocalRuntime(settings);
  let server: McpServer;
  try {
    server = await localMcpServer(runtime, settings, client);
  } catch (error) {
    await runtime.close();
    throw error;
  }
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      try {
        await runtime.close();
        await server.close();
      } finally {
        finish();
      }
    })());
  const onSignal = () => {
    void close();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  server.server.onclose = onSignal;
  try {
    await server.connect(new StdioServerTransport());
    await finished;
  } finally {
    await close();
  }
}
