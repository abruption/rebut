import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { loadToken } from "../src/client/secrets.js";
import { SettingsSchema } from "../src/client/settings.js";

const fixture = async (run: (directory: string) => Promise<void>) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-rebut-credential-"));
  await chmod(directory, 0o700);
  vi.stubEnv("REBUT_BW_GET", process.execPath);
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};
const settings = (script: string) =>
  SettingsSchema.parse({
    schemaVersion: 1,
    secretStore: "vaultwarden",
    vaultwardenItem: script,
  });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it("loads valid helper output and preserves its token format check", async () =>
  fixture(async (directory) => {
    const script = join(directory, "token.mjs");
    const synthetic = "synthetic-credential-never-used-for-auth";
    await writeFile(script, `console.log(${JSON.stringify(synthetic)});`);
    await expect(loadToken(settings(script))).resolves.toBe(synthetic);
    await writeFile(script, 'console.log("short");');
    await expect(loadToken(settings(script))).rejects.toThrow(/^TOKEN_INVALID$/);
  }));
it.each(["stdout", "stderr"] as const)(
  "enforces the byte limit on helper %s with a sanitized failure",
  async (stream) => fixture(async (directory) => {
    const script = join(directory, "large-output.mjs");
    await writeFile(script, `process.${stream}.write("가".repeat(3000));`);
    await expect(loadToken(settings(script))).rejects.toThrow(/^VAULTWARDEN_UNAVAILABLE$/);
  }),
);

it("settles a failed spawn and sanitizes nonzero exits", async () =>
  fixture(async (directory) => {
    const script = join(directory, "failure.mjs");
    await writeFile(script, 'console.error("synthetic private output"); process.exit(9);');
    await expect(loadToken(settings(script))).rejects.toThrow(/^VAULTWARDEN_UNAVAILABLE$/);
    vi.stubEnv("REBUT_BW_GET", join(directory, "missing-executable"));
    await expect(loadToken(settings(script))).rejects.toThrow(/^VAULTWARDEN_UNAVAILABLE$/);
  }));
it("terminates and reaps a credential helper at its existing deadline", async () =>
  fixture(async (directory) => {
    const script = join(directory, "slow-helper.mjs");
    const marker = join(directory, "pid");
    await writeFile(script, `
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, String(process.pid));
setTimeout(() => process.exit(73), 4000);
`);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const cancellation = new AbortController();
    const pending = loadToken(settings(script), "review", undefined, cancellation.signal);
    void pending.catch(() => {});
    try {
      let pid = 0;
      const readyBy = performance.now() + 2000;
      while (performance.now() < readyBy) {
        const recorded = await readFile(marker, "utf8").catch(() => "");
        pid = Number(recorded);
        if (pid > 0) break;
        await sleep(20);
      }
      expect(pid).toBeGreaterThan(0);
      expect(() => process.kill(pid, 0)).not.toThrow();
      vi.advanceTimersByTime(29_999);
      expect(() => process.kill(pid, 0)).not.toThrow();
      vi.advanceTimersByTime(1);
      await expect(pending).rejects.toThrow(/^VAULTWARDEN_UNAVAILABLE$/);
      expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
    } finally {
      cancellation.abort();
      await pending.catch(() => {});
    }
  }));
