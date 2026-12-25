import { z } from "zod";
import { ProfilePreflightSchema, ProfileSchema, StoredProfileSchema } from "../config.js";
import {
  defaultReviewProfile,
  GEMINI_PROFILE_HEADER,
  PROFILE_PIN_HEADER,
  ProfilePinSchema,
  profileProvider,
  ProviderSchema,
  type Provider,
  type Profile,
  type ProfilePin,
} from "../contracts.js";
import { makeProfilePin } from "../profile-pin.js";
import {
  PROFILE_ID,
  PROFILE_PAGE_BYTES,
  PROFILE_PAGE_LIMIT,
  PROFILE_PAGE_PATH,
} from "../profile-pagination.js";
import { validateEndpoint, type RemoteOptions } from "./connection.js";

export interface ProfileRecord {
  id: string;
  revision: number;
  enabled: boolean;
  profile?: Profile;
  profile_pin?: ProfilePin;
}

const Id = z.string().regex(PROFILE_ID);
const RecordSchema = z
  .strictObject({
    id: Id,
    revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    enabled: z.boolean(),
    profile: StoredProfileSchema.optional(),
  })
  .refine((record) => !record.enabled || record.profile !== undefined);
const PinnedRecordSchema = RecordSchema.safeExtend({
  profile_pin: ProfilePinSchema.optional(),
}).refine((record) =>
  !record.profile_pin ||
  (record.enabled && record.profile_pin.revision === record.revision),
);
const FAILURE = "Profile request failed; no automatic retry was made.";
const INVALID_LIST = "Invalid profile service response.";
const LIST_CHANGED =
  "Profiles changed while reading the list. Run the command again.";
export const MISSING_PINS =
  "Profile pin support is required. Update the Worker, enable REBUT_PROFILE_PIN_ADMISSION, and run the command again.";
const SAFE_ERRORS = new Set([
  FAILURE,
  "Budget request failed; no automatic retry was made.",
  "Budget schedule already set or the calendar boundary changed; run rebut budget.",
  "Budget administration authentication failed.",
  "Budget service unavailable; check the Worker and ledger migration.",
  "Profile revision conflict; read current profiles before making another change.",
  "Profile authentication or authorization failed.",
  "Profile service unavailable; check migration and service status.",
  INVALID_LIST,
  LIST_CHANGED,
  MISSING_PINS,
  "Requested profile is unavailable or disabled.",
  "Model and reasoning must match exactly one enabled profile; select an explicit profile.",
  "Default astra-medium profile is unavailable; select a profile.",
  "Default claude-medium profile is unavailable; select a profile.",
  "Select an explicit Gemini profile.",
  "Expected a whole number.",
  "Expected a bounded whole number.",
  "Price requires decimal USD with at most six fractional digits.",
  "Price exceeds the supported range.",
  "Expected profiles list, set ID, or remove ID.",
  "Invalid profile command flags.",
  "Missing required profile flag.",
  "Invalid profile configuration.",
  "Invalid profile service response; inspect current profiles before making another change.",
]);

/** Returns only fixed local diagnostics, never arbitrary upstream error text. */
export function safeProfileError(error: unknown): string | undefined {
  return error instanceof Error && SAFE_ERRORS.has(error.message)
    ? error.message
    : undefined;
}
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_PROFILE_PAGES = 256;
const ROUTE_NOT_FOUND = Symbol();

type RequestOptions = {
  method?: string;
  body?: object;
  allowMissingRoute?: boolean;
  requestPins?: boolean;
};
type Send = (path: string, settings?: RequestOptions) => Promise<unknown>;

async function withRequest<T>(
  options: RemoteOptions,
  isBudget: boolean,
  run: (send: Send) => Promise<T>,
): Promise<T> {
  const failure = isBudget
    ? "Budget request failed; no automatic retry was made."
    : FAILURE;
  const conflict = isBudget
    ? "Budget schedule already set or the calendar boundary changed; run rebut budget."
    : "Profile revision conflict; read current profiles before making another change.";
  const unauthorized = isBudget
    ? "Budget administration authentication failed."
    : "Profile authentication or authorization failed.";
  const unavailable = isBudget
    ? "Budget service unavailable; check the Worker and ledger migration."
    : "Profile service unavailable; check migration and service status.";
  const endpoint = validateEndpoint(options.endpoint);
  const controller = new AbortController();
  const deadline = performance.now() + REQUEST_TIMEOUT_MS;
  const checkDeadline = () => {
    if (controller.signal.aborted || performance.now() >= deadline)
      throw new Error(failure);
  };
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          controller.abort();
          reject(new Error(failure));
        }, REQUEST_TIMEOUT_MS);
      }),
      (async () => {
        const token = await options.loadToken(controller.signal);
        const result = await run(
          async (
            path,
            { method = "GET", body, allowMissingRoute, requestPins } = {},
          ) => {
            checkDeadline();
            const response = await fetch(new URL(path, endpoint.origin), {
              method,
              headers: {
                Authorization: `Bearer ${token}`,
                ...(!isBudget ? { [GEMINI_PROFILE_HEADER]: "1" } : {}),
                ...(requestPins ? { [PROFILE_PIN_HEADER]: "1" } : {}),
                ...(body ? { "Content-Type": "application/json" } : {}),
              },
              body: body ? JSON.stringify(body) : undefined,
              redirect: "error",
              signal: controller.signal,
            });
            checkDeadline();
            if (!response.ok) {
              void response.body?.cancel().catch(() => {});
              if (response.status === 404 && allowMissingRoute)
                return ROUTE_NOT_FOUND;
              if (response.status === 409) throw new Error(conflict);
              if (response.status === 401 || response.status === 403)
                throw new Error(unauthorized);
              if (response.status === 503) throw new Error(unavailable);
              throw new Error(failure);
            }
            const declared = response.headers.get("content-length");
            if (
              declared !== null &&
              (!/^\d+$/.test(declared) || Number(declared) > PROFILE_PAGE_BYTES)
            )
              throw new Error(failure);
            if (!response.body) throw new Error(failure);
            reader = response.body.getReader();
            const chunks: Uint8Array[] = [];
            let size = 0;
            for (;;) {
              const chunk = await reader.read();
              checkDeadline();
              if (chunk.done) break;
              size += chunk.value.byteLength;
              if (size > PROFILE_PAGE_BYTES) throw new Error(failure);
              chunks.push(chunk.value);
            }
            const encoding = response.headers.get("content-encoding");
            if (
              declared !== null &&
              (!encoding || encoding === "identity") &&
              size !== Number(declared)
            )
              throw new Error(failure);
            const bytes = new Uint8Array(size);
            let offset = 0;
            for (const chunk of chunks) {
              bytes.set(chunk, offset);
              offset += chunk.length;
            }
            return JSON.parse(
              new TextDecoder("utf-8", { fatal: true }).decode(bytes),
            );
          },
        );
        checkDeadline();
        return result;
      })(),
    ]);
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (
      [
        failure,
        conflict,
        unauthorized,
        unavailable,
        INVALID_LIST,
        LIST_CHANGED,
      ].includes(message)
    )
      throw new Error(message);
    throw new Error(failure);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
    controller.abort();
    void reader?.cancel().catch(() => {});
  }
}

function request(
  options: RemoteOptions,
  path: string,
  method = "GET",
  body?: object,
  isBudget = false,
) {
  return withRequest(options, isBudget, (send) => send(path, { method, body }));
}

export function workerBudget(options: RemoteOptions, day?: number) {
  return day === undefined
    ? request(options, "/admin/budget", "GET", undefined, true)
    : request(
        options,
        `/admin/budget/start-day/${day}`,
        "PUT",
        undefined,
        true,
      );
}

export async function listProfiles(
  options: RemoteOptions,
  requestPins = false,
): Promise<ProfileRecord[]> {
  const recordSchema = requestPins ? PinnedRecordSchema : RecordSchema;
  const ListSchema = z
    .strictObject({ profiles: z.array(recordSchema) })
    .refine(({ profiles }) =>
      new Set(profiles.map((record) => record.id)).size === profiles.length,
    );
  const PageSchema = z.strictObject({
    profiles: z
      .array(recordSchema.refine(
        (record) => record.profile !== undefined || record.revision > 0,
      ))
      .max(PROFILE_PAGE_LIMIT),
    generation: z.string().regex(/^[a-f0-9]{64}$/),
    next_cursor: Id.nullable(),
  });
  return withRequest(options, false, async (send) => {
    const profiles: ProfileRecord[] = [];
    let generation: string | undefined;
    let cursor = "";
    for (let pageIndex = 0; pageIndex < MAX_PROFILE_PAGES; pageIndex++) {
      const params = new URLSearchParams({ limit: String(PROFILE_PAGE_LIMIT) });
      if (cursor) params.set("after", cursor);
      const payload = await send(`${PROFILE_PAGE_PATH}?${params}`, {
        allowMissingRoute: pageIndex === 0,
        requestPins,
      });
      if (payload === ROUTE_NOT_FOUND) {
        const legacy = ListSchema.safeParse(
          await send("/profiles", { requestPins }),
        );
        if (!legacy.success) throw new Error(INVALID_LIST);
        return legacy.data.profiles;
      }
      const page = PageSchema.safeParse(payload);
      if (!page.success) throw new Error(INVALID_LIST);
      const { profiles: entries, next_cursor: next } = page.data;
      if (generation !== undefined && page.data.generation !== generation)
        throw new Error(LIST_CHANGED);
      generation = page.data.generation;

      let last = cursor;
      for (const entry of entries) {
        if (entry.id <= last) throw new Error(INVALID_LIST);
        last = entry.id;
      }
      if (next !== null && (next <= cursor || next < last))
        throw new Error(INVALID_LIST);
      profiles.push(...entries);
      if (next === null) return profiles;
      cursor = next;
    }
    throw new Error(FAILURE);
  });
}

export function pinProfileRecords(records: ProfileRecord[]): Promise<ProfileRecord[]> {
  return Promise.all(records.map(async (entry) =>
    entry.enabled && entry.profile
      ? {
          ...entry,
          profile_pin: await makeProfilePin(entry.id, entry.revision, entry.profile),
        }
      : entry,
  ));
}

export function resolveProfile(
  records: ProfileRecord[],
  prefs: {
    profile?: string;
    model?: string;
    reasoning?: string;
    provider?: Provider;
  },
): string {
  const allEnabled = records.filter(
    (record) => record.enabled && record.profile,
  );
  const enabled =
    prefs.profile !== undefined
      ? allEnabled
      : allEnabled.filter(
          (record) =>
            profileProvider(record.profile!) === (prefs.provider ?? "openai"),
        );
  if (prefs.profile !== undefined) {
    if (!enabled.some((record) => record.id === prefs.profile))
      throw new Error("Requested profile is unavailable or disabled.");
    return prefs.profile;
  }
  if (prefs.model !== undefined || prefs.reasoning !== undefined) {
    const matches = enabled.filter(
      (record) =>
        record.profile?.model === prefs.model &&
        record.profile?.reasoning === (prefs.reasoning ?? "medium"),
    );
    if (matches.length !== 1)
      throw new Error(
        "Model and reasoning must match exactly one enabled profile; select an explicit profile.",
      );
    return matches[0]!.id;
  }
  const fallback = defaultReviewProfile(prefs.provider);
  if (!fallback) throw new Error("Select an explicit Gemini profile.");
  if (!enabled.some((record) => record.id === fallback))
    throw new Error(
      `Default ${fallback} profile is unavailable; select a profile.`,
    );
  return fallback;
}

function integer(value: string, allowZero = false): number {
  if (!/^\d+$/.test(value)) throw new Error("Expected a whole number.");
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < (allowZero ? 0 : 1))
    throw new Error("Expected a bounded whole number.");
  return parsed;
}

export function price(value: string, allowZero = false): number {
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(value);
  if (!match || match[1]!.length > 13)
    throw new Error(
      "Price requires decimal USD with at most six fractional digits.",
    );
  const micro =
    BigInt(match[1]!) * 1_000_000n + BigInt((match[2] ?? "").padEnd(6, "0"));
  if ((!allowZero && micro === 0n) || micro > 1_000_000_000_000n)
    throw new Error("Price exceeds the supported range.");
  return Number(micro);
}

export type ProfileCommandDependencies =
  | { registry: import("../profiles.js").ProfileRegistry }
  | {
      endpoint: string;
      loadReviewToken: (signal?: AbortSignal) => Promise<string>;
      loadAdminToken: (signal?: AbortSignal) => Promise<string>;
    };

export async function profileCommand(
  args: string[],
  deps: ProfileCommandDependencies,
): Promise<object> {
  const [command, id, ...rest] = args;
  if (command === "list" && (
    args.length === 1 || (id === "--with-pin" && rest.length === 0)
  )) {
    const requestPins = id === "--with-pin";
    let profiles: ProfileRecord[] =
      "registry" in deps
        ? await deps.registry.list()
        : await listProfiles({
            endpoint: deps.endpoint,
            loadToken: deps.loadReviewToken,
          }, requestPins);
    if (requestPins && "registry" in deps)
      profiles = await pinProfileRecords(profiles);
    if (requestPins && profiles.some((entry) => entry.enabled && !entry.profile_pin))
      throw new Error(MISSING_PINS);
    return { profiles };
  }
  if ((command !== "set" && command !== "remove") || !Id.safeParse(id).success)
    throw new Error("Expected profiles list, set ID, or remove ID.");
  const allowed = new Set(
    command === "remove"
      ? ["--if-revision"]
      : [
          "--provider",
          "--model",
          "--reasoning",
          "--max-output-tokens",
          "--input-usd-per-million",
          "--output-usd-per-million",
          "--price-version",
          "--if-revision",
        ],
  );
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i]!;
    const value = rest[i + 1];
    if (
      !allowed.has(key) ||
      flags.has(key) ||
      value === undefined ||
      value.startsWith("--")
    )
      throw new Error("Invalid profile command flags.");
    flags.set(key, value);
  }
  const required = (key: string): string => {
    const value = flags.get(key);
    if (value === undefined) throw new Error("Missing required profile flag.");
    return value;
  };
  const explicit = flags.get("--if-revision");
  let revision = explicit === undefined ? undefined : integer(explicit, true);
  const revisionConflict =
    "Profile revision conflict; read current profiles before making another change.";
  const currentRecord = async () => {
    const records = "registry" in deps
      ? await deps.registry.list()
      : await listProfiles({
          endpoint: deps.endpoint,
          loadToken: deps.loadAdminToken,
        });
    return records.find((record) => record.id === id);
  };
  let profile: Profile | undefined;
  if (command === "set") {
    const explicit = ProviderSchema.optional().safeParse(flags.get("--provider"));
    if (!explicit.success)
      throw new Error("Invalid profile configuration.");
    const explicitProvider = explicit.data;
    const schema = explicitProvider !== undefined
      ? ProfileSchema
      : ProfilePreflightSchema;
    const base = schema.safeParse({
      ...(explicitProvider !== undefined && explicitProvider !== "openai"
        ? { provider: explicitProvider }
        : {}),
      model: required("--model"),
      reasoning: required("--reasoning"),
      maxOutputTokens: integer(required("--max-output-tokens")),
      inputMicrousdPerMillion: price(required("--input-usd-per-million")),
      outputMicrousdPerMillion: price(required("--output-usd-per-million")),
      priceVersion: required("--price-version"),
    });
    if (!base.success) throw new Error("Invalid profile configuration.");
    profile = base.data;
    if (explicitProvider === undefined) {
      const previous = await currentRecord();
      const currentRevision = previous?.revision ?? 0;
      if (revision !== undefined && revision !== currentRevision)
        throw new Error(revisionConflict);
      revision = currentRevision;
      // A policy-disabled Gemini record keeps its provider so it can be repaired.
      const provider =
        previous?.profile &&
        (previous.enabled || previous.profile.provider === "gemini")
          ? profileProvider(previous.profile)
          : "openai";
      const parsed = ProfileSchema.safeParse({
        ...profile,
        ...(provider !== "openai" ? { provider } : {}),
      });
      if (!parsed.success) throw new Error("Invalid profile configuration.");
      profile = parsed.data;
    }
  }
  revision ??= (await currentRecord())?.revision ?? 0;
  if ("registry" in deps) {
    const result = await (command === "set"
      ? deps.registry.set(id!, profile!, revision)
      : deps.registry.remove(id!, revision));
    if (result.status === "conflict")
      throw new Error(revisionConflict);
    return result;
  }
  const options = { endpoint: deps.endpoint, loadToken: deps.loadAdminToken };
  const payload = await request(
    options,
    `/admin/profiles/${encodeURIComponent(id!)}`,
    command === "set" ? "PUT" : "DELETE",
    { expected_revision: revision, ...(profile ? { profile } : {}) },
  );
  const parsed = z
    .strictObject({
      status: z.literal("updated"),
      record: RecordSchema.refine((record) => record.revision > 0),
    })
    .safeParse(payload);
  if (!parsed.success || parsed.data.record.id !== id)
    throw new Error(
      "Invalid profile service response; inspect current profiles before making another change.",
    );
  return parsed.data;
}
