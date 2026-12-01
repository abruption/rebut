import type { UnknownReason } from "./contracts.js";

export class ResponseReadError extends Error {
  constructor(public readonly reason: UnknownReason) {
    super("Bounded provider response rejected");
  }
}

export async function readProviderText(
  response: Response,
  signal: AbortSignal,
  consume: (text: string) => void,
  onFirstBody?: () => void,
): Promise<void> {
  const maxBytes = 1_000_000;
  const length = response.headers.get("content-length");
  if (length && Number(length) > maxBytes) {
    void response.body?.cancel().catch(() => {});
    throw new ResponseReadError("response_too_large");
  }
  if (!response.body) throw new ResponseReadError("response_body_missing");
  const reader = response.body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const decode = (bytes?: Uint8Array) => {
    try {
      return decoder.decode(bytes, { stream: bytes !== undefined });
    } catch {
      throw new ResponseReadError("response_invalid_encoding");
    }
  };
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (signal.aborted) throw new ResponseReadError("provider_response_read_error");
      if (done) break;
      if (total === 0 && value.byteLength > 0) onFirstBody?.();
      total += value.byteLength;
      if (total > maxBytes) throw new ResponseReadError("response_too_large");
      const text = decode(value);
      if (text) consume(text);
    }
    const tail = decode();
    if (tail) consume(tail);
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}
