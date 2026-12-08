import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import { loadToken, storeToken } from "../src/client/secrets.js";
import { writeSettings } from "../src/client/settings.js";
import { runCli } from "../src/cli.js";
const data = vi.hoisted(() => ({
  values: new Map<string, string>(),
  accounts: [] as string[],
}));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: vi.fn((executable: string, args: string[]) => {
    if (executable !== "/usr/bin/osascript")
      throw Error("Unexpected executable");
    expect(args.slice(0, 3)).toEqual(["-l", "JavaScript", "-e"]);
    expect(args).toHaveLength(4);
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      stderr: new PassThrough(),
      kill: () => true,
    });
    const chunks: Buffer[] = [];
    stdin.on("data", (chunk: Buffer) => chunks.push(chunk));
    stdin.once("end", () => {
      const request = JSON.parse(Buffer.concat(chunks).toString());
      data.accounts.push(request.account);
      if (request.action === "store")
        data.values.set(request.account, request.value);
      stdout.end(JSON.stringify({
        status: 0,
        value: data.values.get(request.account),
      }));
      child.stderr.end();
      child.emit("close", 0);
    });
    return child;
  }),
}));
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  data.values.clear();
  data.accounts = [];
  await Promise.all(
    roots.splice(0).map((p) => rm(p, { recursive: true, force: true })),
  );
});
it.skipIf(process.platform !== "darwin")(
  "uses separate Keychain accounts and the existing api-key stdin flow without a real Keychain call",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "codex-provider-keychain-"));
    await chmod(dir, 0o700);
    roots.push(dir);
    vi.stubEnv("REBUT_CONFIG_DIR", dir);
    const settings = {
      schemaVersion: 1 as const,
      provider: "anthropic" as const,
      mode: "local" as const,
      secretStore: "keychain" as const,
      vaultwardenItem: "unused",
      vaultwardenAdminItem: "unused",
    };
    await writeSettings(settings);
    const key = "synthetic-anthropic-key-not-real-123456789";
    vi.spyOn(process, "stdin", "get").mockReturnValue(
      Readable.from([key + "\n"]) as typeof process.stdin,
    );
    const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await runCli(["set", "api-key", "--stdin"]);
    expect(data.values.get("anthropic-api-key")).toBe(key);
    expect(data.values.has("openai-api-key")).toBe(false);
    expect(output.mock.calls.flat().join("")).not.toContain(key);
    const other = "synthetic-openai-key-not-real-123456789";
    await storeToken(other, settings, "provider", "openai");
    expect(await loadToken(settings, "provider", "openai")).toBe(other);
    expect(await loadToken(settings, "provider", "anthropic")).toBe(key);
    expect(data.accounts).not.toContain("codex-mcp-admin");
  },
);
