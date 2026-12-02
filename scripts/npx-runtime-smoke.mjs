import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { tsImport } from "tsx/esm/api";

const { npxLauncherArgs } = await tsImport(
  "../src/client/npx-launcher.ts",
  import.meta.url,
);

const coldStartMs = 120_000;
const mcpRequestMs = 20_000;
const closeMs = 10_000;
const bootstrapMarker = "[rebut-npx-smoke] bootstrap";
const runFile = promisify(execFile);

export class NpxProbeCleanupError extends Error {}

async function waitForExit(closed) {
  let timer;
  try {
    await Promise.race([
      closed,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("npx probe child did not close")), closeMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function verifyNpxRuntime({ archive, directory, npm, env }) {
  const workspace = join(directory, "npx workspace");
  const prefix = join(directory, "npx prefix");
  const projectBin = join(workspace, "node_modules", ".bin");
  const config = join(directory, "npx Rebut settings");
  await mkdir(projectBin, { recursive: true, mode: 0o700 });
  await mkdir(prefix, { mode: 0o700 });
  await mkdir(config, { mode: 0o700 });
  await writeFile(join(prefix, "package.json"), '{"private":true}\n');
  const windows = process.platform === "win32";
  await writeFile(
    join(projectBin, windows ? "node.cmd" : "node"),
    windows ? "@exit /b 97\r\n" : "#!/bin/sh\nexit 97\n",
    { mode: 0o700 },
  );

  const args = npxLauncherArgs("claude", prefix);
  const packageArg = args.indexOf("--package=rebut-mcp@latest");
  assert(packageArg >= 0, "The migration must use npm's Rebut release tag.");
  args[packageArg] = "--package=" + archive;
  // Observe the launched Node process before MCP initialization. Keep the
  // generated npx command and its cold, offline archive install intact.
  const preload = join(directory, "npx probe bootstrap.mjs");
  await writeFile(
    preload,
    `if (process.argv[1] === "mcp" || process.argv[2] === "mcp") process.stderr.write(${JSON.stringify(bootstrapMarker + "\n")});\n`,
    { mode: 0o600 },
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(dirname(npm), "npx-cli.js"), ...args],
    cwd: workspace,
    env: {
      ...env,
      REBUT_CONFIG_DIR: config,
      NPM_CONFIG_OFFLINE: "true",
      NODE_OPTIONS: "--import=" + pathToFileURL(preload).href,
    },
    stderr: "pipe",
  });
  const closed = Promise.withResolvers();
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  let childClosed = false;
  transport.onclose = () => {
    childClosed = true;
    closed.resolve();
    console.log(`npx probe child closed at ${elapsed()} ms`);
  };
  const sdkClose = transport.close.bind(transport);
  let shutdown;
  let cleanupError;
  async function stopProbe() {
    const pid = transport.pid;
    if (childClosed || pid === null) return;
    let killError;
    if (windows) {
      const systemRoot = process.env.SystemRoot;
      assert(systemRoot && isAbsolute(systemRoot), "Windows npx probe requires SystemRoot.");
      try {
        await runFile(
          join(systemRoot, "System32", "taskkill.exe"),
          ["/PID", String(pid), "/T", "/F"],
          { timeout: closeMs, windowsHide: true },
        );
      } catch (error) {
        // Wait for the close event before judging a taskkill error.
        killError = error;
      }
    } else {
      await sdkClose();
    }
    try {
      await waitForExit(closed.promise);
    } catch (error) {
      throw killError ?? error;
    }
  }
  // A failed SDK handshake starts close() without awaiting it. Both callers
  // must share the same shutdown and wait before deleting the cache.
  transport.close = () => (shutdown ??= stopProbe().catch((error) => {
    cleanupError = error;
  }));

  const client = new Client({ name: "rebut-npx-runtime-probe", version: "1" });
  const controller = new AbortController();
  let phase;
  let timer;
  let stderr = "";
  function armDeadline(next, milliseconds) {
    phase = next;
    clearTimeout(timer);
    timer = setTimeout(() => {
      const error = new Error(`npx probe ${phase} exceeded ${milliseconds} ms`);
      controller.abort(error);
    }, milliseconds);
  }
  transport.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk.toString()).slice(-16_384);
    if (phase === "cold start" && stderr.includes(bootstrapMarker)) {
      console.log(`npx probe bootstrap at ${elapsed()} ms`);
      armDeadline("MCP initialize", mcpRequestMs);
    }
  });

  let failure;
  try {
    armDeadline("cold start", coldStartMs);
    console.log("npx probe starting the packed archive with a cold exec cache");
    const startupMs = coldStartMs + mcpRequestMs;
    await client.connect(transport, {
      signal: controller.signal, timeout: startupMs, maxTotalTimeout: startupMs,
    });
    controller.signal.throwIfAborted();
    clearTimeout(timer);
    if (phase === "cold start") {
      console.log("npx probe did not observe the bootstrap marker before initialization");
    }
    console.log(`npx probe initialized at ${elapsed()} ms`);
    phase = "MCP tools/list";
    const { tools } = await client.listTools({}, {
      timeout: mcpRequestMs, maxTotalTimeout: mcpRequestMs,
    });
    assert.deepEqual(
      tools.map((tool) => tool.name).sort(),
      ["review", "review_many", "review_pair", "review_status", "review_verify"],
    );
    console.log(`npx probe listed tools at ${elapsed()} ms`);
  } catch (error) {
    failure = error;
    const npmCode = stderr.match(/^npm (?:error|ERR!) code ([A-Z0-9_]+)\s*$/m)?.[1];
    const details = npmCode ? ` (npm ${npmCode})` : "";
    console.error(`npx probe failed during ${phase} at ${elapsed()} ms${details}`);
  } finally {
    phase = "cleanup";
    clearTimeout(timer);
    await transport.close();
    if (cleanupError) {
      throw new NpxProbeCleanupError("npx probe did not confirm child exit. Retain the fixture.", {
        cause: new AggregateError(failure ? [failure, cleanupError] : [cleanupError]),
      });
    }
  }
  if (failure) throw failure;
}
