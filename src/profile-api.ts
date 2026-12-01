import { z } from "zod";
import { ProfileSchema, type Config } from "./config.js";
import { ProfileRegistry, type ProfileRecord } from "./profiles.js";
import { GEMINI_PROFILE_HEADER } from "./contracts.js";
import { geminiProfilePolicy } from "./gemini.js";
import { sha256 } from "./service.js";
import {
  PROFILE_ID,
  PROFILE_PAGE_BYTES,
  PROFILE_PAGE_LIMIT,
  PROFILE_PAGE_PATH,
} from "./profile-pagination.js";

const Id = z.string().regex(PROFILE_ID);
const noStore = { "Cache-Control": "no-store" };
// Increment when profile interpretation or visibility changes outside the policy data hashed below.
const profileReadPolicyVersion = 1;

function visible(entry: ProfileRecord, supportsGemini: boolean): boolean {
  return supportsGemini || entry.profile?.provider !== "gemini";
}

function serializePage(
  candidates: ProfileRecord[],
  hasMore: boolean,
  generation: string,
  supportsGemini: boolean,
): string {
  const encoder = new TextEncoder();
  const profiles: ProfileRecord[] = [];
  // Reserve room for even the longest cursor, which can include hidden rows.
  let bytes = encoder.encode(
    JSON.stringify({
      profiles,
      generation,
      next_cursor: "x".repeat(64),
    }),
  ).byteLength;
  let last: string | null = null;
  for (const entry of candidates) {
    if (visible(entry, supportsGemini)) {
      const recordBytes = encoder.encode(JSON.stringify(entry)).byteLength;
      const added = recordBytes + (profiles.length > 0 ? 1 : 0);
      if (bytes + added > PROFILE_PAGE_BYTES) {
        if (profiles.length === 0) throw Error();
        hasMore = true;
        break;
      }
      profiles.push(entry);
      bytes += added;
    }
    last = entry.id;
  }
  return JSON.stringify({
    profiles,
    generation,
    next_cursor: hasMore ? last : null,
  });
}

export async function profileApi(
  request: Request,
  config: Config,
  db: D1Database,
  isAdmin: boolean,
  canRead: boolean,
): Promise<Response> {
  const url = new URL(request.url),
    registry = new ProfileRegistry(db, config.profiles);
  const supportsGemini = request.headers.get(GEMINI_PROFILE_HEADER) === "1";
  const reply = (body: object, status = 200) =>
    Response.json(body, { status, headers: noStore });
  if (url.pathname === "/profiles" || url.pathname === PROFILE_PAGE_PATH) {
    if (!canRead && !isAdmin) return reply({ status: "unauthorized" }, 401);
    if (request.method !== "GET")
      return reply({ status: "method_not_allowed" }, 405);
    try {
      if (url.pathname === PROFILE_PAGE_PATH) {
        const params = url.searchParams;
        const cursor = params.get("after");
        const rawLimit = params.get("limit");
        const limit = rawLimit === null ? PROFILE_PAGE_LIMIT : Number(rawLimit);
        if (
          params.getAll("after").length > 1 ||
          params.getAll("limit").length > 1 ||
          (cursor !== null && !PROFILE_ID.test(cursor)) ||
          (rawLimit !== null &&
            (!/^[1-9][0-9]{0,2}$/.test(rawLimit) || limit > PROFILE_PAGE_LIMIT))
        )
          return reply({ status: "invalid_profile_page" }, 400);

        const { epoch, generation, candidates, hasMore } =
          await registry.listPage(cursor ?? "", limit);
        const seedEntries = Object.keys(config.profiles)
          .sort()
          .map((id) => [id, config.profiles[id]]);
        const version = await sha256(
          JSON.stringify([
            epoch,
            generation,
            seedEntries,
            supportsGemini,
            profileReadPolicyVersion,
            geminiProfilePolicy,
          ]),
        );
        return new Response(
          serializePage(candidates, hasMore, version, supportsGemini),
          {
            headers: { ...noStore, "Content-Type": "application/json" },
          },
        );
      }
      const profiles = await registry.list();
      return reply({
        profiles: profiles.filter((entry) => visible(entry, supportsGemini)),
      });
    } catch {
      return reply({ status: "profile_storage_unavailable" }, 503);
    }
  }
  if (!isAdmin) return reply({ status: "unauthorized" }, 401);
  if (request.method !== "PUT" && request.method !== "DELETE")
    return reply({ status: "method_not_allowed" }, 405);
  if (!request.headers.get("content-type")?.startsWith("application/json"))
    return reply({ status: "invalid_content_type" }, 415);
  let id: string;
  try {
    id = Id.parse(
      decodeURIComponent(url.pathname.slice("/admin/profiles/".length)),
    );
  } catch {
    return reply({ status: "invalid_profile_id" }, 400);
  }
  const reader = request.body?.getReader();
  if (!reader) return reply({ status: "invalid_request" }, 400);
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > 16000) {
      await reader.cancel();
      return reply({ status: "request_too_large" }, 413);
    }
    chunks.push(value);
  }
  const all = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(all));
  } catch {
    return reply({ status: "invalid_request" }, 400);
  }
  const revision = z
    .number()
    .int()
    .nonnegative()
    .max(Number.MAX_SAFE_INTEGER - 1);
  try {
    const result =
      request.method === "PUT"
        ? await (async () => {
            const input = z
              .object({ expected_revision: revision, profile: ProfileSchema })
              .strict()
              .parse(body);
            return registry.set(id, input.profile, input.expected_revision, supportsGemini);
          })()
        : await (async () => {
            const input = z
              .object({ expected_revision: revision })
              .strict()
              .parse(body);
            return registry.remove(id, input.expected_revision, supportsGemini);
          })();
    return reply(result, result.status === "conflict" ? 409 : 200);
  } catch (error) {
    return reply(
      {
        status:
          error instanceof z.ZodError
            ? "invalid_profile"
            : "profile_storage_unavailable",
      },
      error instanceof z.ZodError ? 400 : 503,
    );
  }
}
