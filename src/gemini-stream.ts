import { geminiErrorCode, geminiUsage } from "./gemini.js";
import { readProviderText, ResponseReadError } from "./provider-response.js";

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function invalidStream(): never {
  throw new ResponseReadError("response_invalid_shape");
}

function stableString(previous: string | undefined, value: unknown) {
  if (value === undefined) return previous;
  if (typeof value !== "string" || !value || (previous !== undefined && previous !== value))
    invalidStream();
  return value;
}

export class GeminiStreamError extends ResponseReadError {
  readonly upstreamErrorCode: string | undefined;

  constructor(value?: unknown) {
    super("provider_stream_error");
    const error = record(value) && "error" in value ? value.error : value;
    this.upstreamErrorCode = record(error) ? geminiErrorCode(error.status) : undefined;
  }
}

/** Assemble one candidate and final usage for the existing Gemini response validator. */
export async function readGeminiStream(
  response: Response,
  signal: AbortSignal,
  onFirstBody?: () => void,
  onFirstEvent?: () => void,
) {
  let responseId: string | undefined;
  let modelVersion: string | undefined;
  let finishReason: string | undefined;
  let promptFeedback: Record<string, unknown> | undefined;
  let finalUsage: unknown;
  let observedCandidate = false;
  let observedRole: "model" | undefined;
  const parts: unknown[] = [];
  let firstEvent = true;

  function accept(chunk: unknown) {
    if (!record(chunk)) invalidStream();
    if ("error" in chunk) throw new GeminiStreamError(chunk);
    responseId = stableString(responseId, chunk.responseId);
    modelVersion = stableString(modelVersion, chunk.modelVersion);
    const candidates = chunk.candidates === undefined ? [] : chunk.candidates;
    if (!Array.isArray(candidates) || candidates.length > 1) invalidStream();
    const feedback = chunk.promptFeedback;
    if (feedback !== undefined && !record(feedback)) invalidStream();
    const block = feedback?.blockReason;
    if (block !== undefined && typeof block !== "string") invalidStream();
    const blocked = typeof block === "string" && block !== "BLOCK_REASON_UNSPECIFIED";

    if (blocked) {
      if (candidates.length || observedCandidate || promptFeedback) invalidStream();
      promptFeedback = feedback;
    }
    if (candidates.length === 1) {
      const candidate: unknown = candidates[0];
      if (
        finishReason || promptFeedback || !record(candidate) ||
        (candidate.index !== undefined && candidate.index !== 0)
      ) invalidStream();
      observedCandidate = true;
      if (candidate.content !== undefined) {
        const content = candidate.content;
        if (
          !record(content) || (content.role !== undefined && content.role !== "model") ||
          (content.parts !== undefined && !Array.isArray(content.parts))
        ) invalidStream();
        if (content.role === "model") observedRole = content.role;
        if (content.parts) for (const part of content.parts) parts.push(part);
      }
      const reason = candidate.finishReason;
      if (reason !== undefined && (typeof reason !== "string" || !reason)) invalidStream();
      if (typeof reason === "string" && reason !== "FINISH_REASON_UNSPECIFIED")
        finishReason = reason;
    }
    // Usage on earlier frames may be cumulative but is not the final accounting.
    const usage = chunk.usageMetadata;
    if ((finishReason || promptFeedback) && usage !== undefined) {
      if (finalUsage === undefined) {
        finalUsage = usage;
      } else {
        const previous = geminiUsage(finalUsage);
        const next = geminiUsage(usage);
        if (!previous || !next || JSON.stringify(previous) !== JSON.stringify(next))
          throw new ResponseReadError("usage_invalid");
        // Keep explicit reasoning usage when matching snapshots differ only by defaults.
        if (record(usage) && typeof usage.thoughtsTokenCount === "number") finalUsage = usage;
      }
    }
    if (firstEvent && (
      candidates.length || blocked || usage !== undefined ||
      chunk.responseId !== undefined || chunk.modelVersion !== undefined
    )) {
      firstEvent = false;
      onFirstEvent?.();
    }
  }

  let afterCarriageReturn = false;
  let eventType = "";
  const lineParts: string[] = [];
  const dataLines: string[] = [];
  function readLine(line: string) {
    if (line === "") {
      if (dataLines.length) {
        if (eventType !== "" && eventType !== "message" && eventType !== "error") invalidStream();
        let parsed: unknown;
        try {
          parsed = JSON.parse(dataLines.join("\n"));
        } catch {
          if (eventType === "error") throw new GeminiStreamError();
          throw new ResponseReadError("response_invalid_json");
        }
        if (eventType === "error") throw new GeminiStreamError(parsed);
        accept(parsed);
        dataLines.length = 0;
      }
      if (eventType === "error") throw new GeminiStreamError();
      eventType = "";
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (field === "data") dataLines.push(value);
    if (field === "event") eventType = value;
  }

  await readProviderText(response, signal, (text) => {
    if (afterCarriageReturn && text.startsWith("\n")) text = text.slice(1);
    afterCarriageReturn = text.endsWith("\r");
    let offset = 0;
    for (const newline of text.matchAll(/\r\n|[\r\n]/g)) {
      lineParts.push(text.slice(offset, newline.index));
      readLine(lineParts.join(""));
      lineParts.length = 0;
      offset = newline.index + newline[0].length;
    }
    if (offset < text.length) lineParts.push(text.slice(offset));
  }, onFirstBody);

  // A clean end and a complete terminal frame are required even after valid text.
  const trailingLine = lineParts.join("");
  if ((trailingLine && !trailingLine.startsWith(":")) || dataLines.length || eventType ||
      (!finishReason && !promptFeedback))
    invalidStream();
  return {
    responseId,
    modelVersion,
    usageMetadata: finalUsage,
    ...(promptFeedback
      ? { promptFeedback }
      : { candidates: [{ finishReason, content: { role: observedRole, parts } }] }),
  };
}
