import { AsyncLocalStorage } from "node:async_hooks";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { CLIENT_TOOL_TIMEOUT_MS } from "../timeouts.js";
import { createNodeHttpTransport } from "./http.js";
import type { McpClient } from "./settings.js";

export interface RemoteOptions {
  endpoint: string;
  preferredProfile?: { id: string; model: string; reasoning?: string };
  reviewUnavailable?: boolean;
  clientProfileUnavailable?: boolean;
  client?: McpClient;
  loadToken: (signal?: AbortSignal) => Promise<string>;
}

export const HANDSHAKE_OPTIONS = {
  timeout: 15_000,
  maxTotalTimeout: 15_000,
  resetTimeoutOnProgress: false,
} as const;
export const TOOL_CALL_OPTIONS = {
  timeout: CLIENT_TOOL_TIMEOUT_MS,
  maxTotalTimeout: CLIENT_TOOL_TIMEOUT_MS,
  resetTimeoutOnProgress: false,
} as const;
export const REMOTE_FAILURE_MESSAGE =
  "Remote MCP request failed. Keep the same request_id and query review_status before any further paid invocation.";

export function validateEndpoint(endpoint: string): URL {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error("Invalid MCP endpoint");
  }
  const loopback =
    url.hostname === "localhost" ||
    url.hostname === "[::1]" ||
    /^127(?:\.\d{1,3}){3}$/.test(url.hostname);
  if (
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
    url.username ||
    url.password ||
    /[?#]/.test(endpoint)
  ) {
    throw new Error(
      "MCP endpoint requires HTTPS (HTTP loopback is allowed), without credentials, query, or fragment",
    );
  }
  return url;
}

export async function connectRemote(
  options: RemoteOptions,
  negotiation: "auto" | "legacy" = "legacy",
): Promise<Client> {
  const url = validateEndpoint(options.endpoint);
  // Node fetch otherwise imposes its own 300-second headers/body deadlines,
  // independently of the MCP request timer. Do not alter the global dispatcher.
  const http = createNodeHttpTransport();
  const closed = new AbortController();
  const requestAuth = new AsyncLocalStorage<{
    signal: AbortSignal;
    requestId?: number | string;
  } | undefined>();
  const awaitingDispatch = new Set<number | string>();
  const transport = new StreamableHTTPClientTransport(url, {
    authProvider: {
      async token() {
        const requestSignal = requestAuth.getStore()?.signal;
        const signal = requestSignal
          ? AbortSignal.any([closed.signal, requestSignal])
          : closed.signal;
        signal.throwIfAborted();
        const token = await options.loadToken(signal);
        signal.throwIfAborted();
        return token;
      },
    },
    requestInit: { redirect: "error" },
    fetch: async (input, init) => {
      const target = new URL(
        input instanceof Request ? input.url : String(input),
      );
      if (
        target.origin !== url.origin ||
        target.username ||
        target.password ||
        target.search ||
        target.hash
      ) {
        throw new Error(REMOTE_FAILURE_MESSAGE);
      }
      const auth = requestAuth.getStore();
      auth?.signal.throwIfAborted();
      if (auth?.requestId !== undefined) awaitingDispatch.delete(auth.requestId);
      return http.fetch(input, { ...init, redirect: "error" });
    },
    onInsufficientScope: "throw",
    maxStepUpRetries: 0,
    reconnectionOptions: {
      maxRetries: 0,
      maxReconnectionDelay: 1_000,
      initialReconnectionDelay: 1_000,
      reconnectionDelayGrowFactor: 1,
    },
  });
  // The SDK token callback has no request argument. Retain the caller's
  // auth deadline, including for legacy requests without per-POST signals.
  const send = transport.send.bind(transport);
  transport.send = (message, options) => {
    if (!Array.isArray(message) && "method" in message) {
      if ("id" in message) {
        const { id } = message;
        const auth = requestAuth.getStore();
        if (!auth) return send(message, options);
        awaitingDispatch.add(id);
        return requestAuth.run({ signal: auth.signal, requestId: id }, () =>
          send(message, options).finally(() => {
            awaitingDispatch.delete(id);
          }),
        );
      }
      if (message.method === "notifications/cancelled") {
        const requestId = message.params?.requestId;
        if (
          (typeof requestId === "string" || typeof requestId === "number") &&
          awaitingDispatch.has(requestId)
        ) {
          // The Worker never received this request. Avoid starting another
          // credential helper to authenticate an unnecessary cancellation.
          return Promise.resolve();
        }
      }
    }
    return requestAuth.run(undefined, () => send(message, options));
  };
  const client = new Client(
    { name: "rebut-mcp", version: "0.8.2" },
    { versionNegotiation: { mode: negotiation } },
  );
  const close = client.close.bind(client);
  let closing: Promise<void> | undefined;
  client.close = () =>
    (closing ??= (async () => {
      closed.abort();
      try {
        await close();
      } finally {
        await http.close();
      }
    })());
  // Enforce the same finite budgets for CLI consumers and the stdio bridge.
  const callTool = client.callTool.bind(client);
  const authDeadline = (timeout: number, signal?: AbortSignal) => {
    const deadline = AbortSignal.timeout(timeout);
    return signal ? AbortSignal.any([deadline, signal]) : deadline;
  };
  client.callTool = (params, requestOptions) =>
    requestAuth.run(
      { signal: authDeadline(TOOL_CALL_OPTIONS.timeout, requestOptions?.signal) },
      () => callTool(params, { ...requestOptions, ...TOOL_CALL_OPTIONS }),
    );
  const listTools = client.listTools.bind(client);
  client.listTools = (params, requestOptions) =>
    requestAuth.run(
      { signal: authDeadline(HANDSHAKE_OPTIONS.timeout, requestOptions?.signal) },
      () => listTools(params, { ...requestOptions, ...HANDSHAKE_OPTIONS }),
    );
  try {
    await requestAuth.run(
      { signal: authDeadline(HANDSHAKE_OPTIONS.timeout) },
      () => client.connect(transport, HANDSHAKE_OPTIONS),
    );
    return client;
  } catch {
    await client.close().catch(() => {});
    throw new Error(REMOTE_FAILURE_MESSAGE);
  }
}
