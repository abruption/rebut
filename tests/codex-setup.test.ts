import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { parse, stringify } from "smol-toml";
import { npxLauncherArgs } from "../src/client/npx-launcher.js";
import {
  checkCodexSetup,
  migrateCodexToNpx,
  removeCodex,
  setupCodex,
} from "../src/client/codex.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

const roots: string[] = [];
async function fixture(source?: string) {
  const base = process.cwd().startsWith("/Volumes/Kingston NV/")
    ? "/Volumes/Kingston NV/tmp"
    : process.cwd().startsWith("/Volumes/Samsung T5/")
      ? "/Volumes/Samsung T5/tmp"
      : tmpdir();
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, "codex-rebut-setup-"));
  await chmod(root, 0o700);
  roots.push(root);
  const codexHome = join(root, "home with spaces");
  const configPath = join(codexHome, "config.toml");
  if (source !== undefined) {
    await mkdir(codexHome, { mode: 0o700 });
    await writeFile(configPath, source, { mode: 0o600 });
  }
  return {
    options: {
      codexHome,
      entrypoint: join(root, "package with spaces", "bin", "rebut.mjs"),
      nodePath: "/usr/local/bin/node",
    },
    configPath,
  };
}
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("Codex npx migration", () => {
  const legacy = {
    command: resolve("removed-node", "bin", "node"),
    args: [
      resolve("removed-node", "node_modules", "rebut-mcp", "bin", "rebut.mjs"),
      "mcp",
    ],
  };

  it.each(["replace", "remove", "migrate"])(
    "preserves adjacent managed blocks and trailing notes on %s",
    async (operation) => {
      const aptly =
        "# aptly managed MCP start v1\r\n" +
        "  [mcp_servers.aptly]\r\ncommand = 'aptly'\r\n" +
        "# aptly managed MCP end v1\r\n";
      const notes = "\r\n  # [mcp_servers.disabled]\r\n# command = 'off'\r\n";
      const registration = stringify({ mcp_servers: { rebut: legacy } })
        .replaceAll("\n", "\r\n");
      for (const aptlyFirst of [true, false]) {
        const before = aptlyFirst ? aptly : "";
        const after = notes + (aptlyFirst ? "# end" : aptly);
        const { configPath, options } = await fixture(before + registration + after);
        if (operation === "remove") {
          await removeCodex({ ...options, replace: true });
        } else if (operation === "migrate") {
          await migrateCodexToNpx(options);
        } else {
          await setupCodex({ ...options, replace: true });
        }
        const text = await readFile(configPath, "utf8");
        expect(text.startsWith(before)).toBe(true);
        expect(text.endsWith(after)).toBe(true);
        const servers = parse(text).mcp_servers as Record<string, unknown>;
        expect(servers.aptly).toEqual({ command: "aptly" });
        if (operation !== "remove") {
          expect(servers.rebut).toMatchObject({
            command: operation === "migrate" ? "npx" : options.nodePath,
          });
          await removeCodex(options);
        }
        expect(await readFile(configPath, "utf8")).toBe(before + after);
      }
    },
  );

  it("migrates dotted fields and nested tables with an intervening server", async () => {
    const prefix = '# keep\n[mcp_servers]\n';
    const fields = stringify({ ...legacy }).replace(/^(command|args) =/gm, 'rebut.$1 =');
    const other = '\n# other\n[mcp_servers.other]\ncommand = "other"\n';
    const { configPath, options } = await fixture(
      prefix + fields + other + '[mcp_servers."rebut".env]\nMODE = "local" # owned',
    );
    await migrateCodexToNpx(options);
    const output = await readFile(configPath, "utf8");
    expect(output.startsWith(prefix + other)).toBe(true);
    expect(parse(output)).toMatchObject({
      mcp_servers: { rebut: { command: "npx", env: { MODE: "local" } } },
    });
    await removeCodex(options);
    expect(await readFile(configPath, "utf8")).toBe(prefix + other);
  });

  it("switches an old registration even after its npm prefix disappears", async () => {
    const rebut = {
      ...legacy,
      startup_timeout_sec: 95,
      tool_timeout_sec: 1860,
      env_vars: ["REBUT_TOKEN"],
      env: { REBUT_CONFIG_DIR: resolve("rebut-settings") },
      tools: { review: { approval_mode: "prompt" } },
    };
    const other = { command: "another-server" };
    const { configPath, options } = await fixture(
      stringify({ mcp_servers: { rebut, other } }),
    );
    const cwd = join(options.codexHome, "rebut-npx");
    expect(await migrateCodexToNpx(options)).toEqual({
      configPath,
      changed: true,
    });
    const updated = await readFile(configPath, "utf8");
    expect(parse(updated)).toEqual({
      mcp_servers: {
        rebut: {
          ...rebut,
          command: "npx",
          args: npxLauncherArgs("codex", cwd),
          cwd,
        },
        other,
      },
    });
    expect(await readdir(cwd)).toEqual(["package.json"]);
    expect(JSON.parse(await readFile(join(cwd, "package.json"), "utf8"))).toEqual({
      private: true,
    });
    expect(await checkCodexSetup(options)).toEqual({
      configPath,
      status: "npx_launcher",
      launcher: { cwd: "present" },
    });
    expect(await migrateCodexToNpx(options)).toEqual({
      configPath,
      changed: false,
    });
    expect(await readFile(configPath, "utf8")).toBe(updated);
    expect(await removeCodex(options)).toEqual({ configPath, changed: true });
    expect(parse(await readFile(configPath, "utf8"))).toEqual({
      mcp_servers: { other },
    });
  });

  it("uses the normal startup timeout and reports a missing launch directory", async () => {
    const rebut = { ...legacy, args: [...legacy.args, "--client", "codex"] };
    const { configPath, options } = await fixture(
      stringify({ mcp_servers: { rebut } }),
    );
    const cwd = join(options.codexHome, "rebut-npx");
    await migrateCodexToNpx(options);
    expect(parse(await readFile(configPath, "utf8"))).toMatchObject({
      mcp_servers: { rebut: { startup_timeout_sec: 60 } },
    });
    await rm(join(cwd, "package.json"));
    expect(await checkCodexSetup(options)).toMatchObject({
      status: "npx_launcher",
      launcher: { cwd: "missing" },
    });
    expect(await readdir(cwd)).toEqual([]);
    expect((await migrateCodexToNpx(options)).changed).toBe(false);
    expect(await readdir(cwd)).toEqual(["package.json"]);
  });

  it.each([
    ["UNSUPPORTED_NPX_MIGRATION", { command: "custom", args: ["mcp"] }],
    ["UNSUPPORTED_NPX_MIGRATION", { ...legacy, url: "https://example.invalid/mcp" }],
    ["UNSAFE_NPX_MIGRATION", { ...legacy, cwd: resolve("another-directory") }],
    ["UNSAFE_NPX_MIGRATION", { ...legacy, env: { REBUT_CONFIG_DIR: "relative-settings" } }],
    ["UNSAFE_NPX_MIGRATION", { ...legacy, env_vars: ["REBUT_CONFIG_DIR"] }],
    ["UNSAFE_NPX_MIGRATION", { ...legacy, env: { REBUT_BW_GET: "../bw-get" } }],
  ])("preserves registrations that cannot migrate (%s)", async (code, rebut) => {
    const source = stringify({ mcp_servers: { rebut } });
    const { configPath, options } = await fixture(source);
    await expect(migrateCodexToNpx(options)).rejects.toMatchObject({
      code,
    });
    expect(await readFile(configPath, "utf8")).toBe(source);
  });

  it("preserves the existing launcher when the npm directory is occupied", async () => {
    const source = stringify({ mcp_servers: { rebut: legacy } });
    const { configPath, options } = await fixture(source);
    const cwd = join(options.codexHome, "rebut-npx");
    await mkdir(cwd, { mode: 0o700 });
    await writeFile(join(cwd, ".npmrc"), "offline=true\n");
    await expect(migrateCodexToNpx(options)).rejects.toMatchObject({
      code: "UNSAFE_NPX_CWD",
    });
    expect(await readFile(configPath, "utf8")).toBe(source);
  });
});

describe("portable Codex setup", () => {
  it("creates only the enabled Rebut server with absolute stdio arguments and private permissions", async () => {
    const { options, configPath } = await fixture();
    expect(await setupCodex(options)).toEqual({ configPath, changed: true });
    const document = parse(await readFile(configPath, "utf8"));
    expect(document).toEqual({
      mcp_servers: {
        rebut: {
          command: options.nodePath,
          args: [options.entrypoint, "mcp", "--client", "codex"],
          startup_timeout_sec: 60,
          tool_timeout_sec: 1860,
          enabled_tools: ["review", "review_status", "review_pair", "review_many"],
        },
      },
    });
    expect((await stat(configPath)).mode & 0o777).toBe(0o600);
    expect((await stat(options.codexHome)).mode & 0o777).toBe(0o700);
  });

  it("forwards only the token variable name without writing any credential values", async () => {
    vi.stubEnv("REBUT_TOKEN", "test-secret-token-value");
    vi.stubEnv("BW_PASSWORD", "test-secret-password-value");
    vi.stubEnv("BW_SESSION", "test-secret-session-value");
    const { options, configPath } = await fixture();
    const settings = { ...options, forwardTokenEnv: true };
    await setupCodex(settings);
    const raw = await readFile(configPath, "utf8");
    const server = (parse(raw).mcp_servers as Record<string, unknown>).rebut;
    expect(server).toEqual({
      command: options.nodePath,
      args: [options.entrypoint, "mcp", "--client", "codex"],
      startup_timeout_sec: 60,
      tool_timeout_sec: 1860,
      enabled_tools: ["review", "review_status", "review_pair", "review_many"],
      env_vars: ["REBUT_TOKEN"],
    });
    for (const secret of [
      "test-secret-token-value",
      "test-secret-password-value",
      "test-secret-session-value",
      "BW_PASSWORD",
      "BW_SESSION",
    ]) {
      expect(raw).not.toContain(secret);
    }
    expect((await setupCodex(settings)).changed).toBe(false);
  });

  it("persists only the explicit nonsecret configuration directory as an absolute path", async () => {
    const { options, configPath } = await fixture();
    const configDir = "relative settings directory";
    const settings = { ...options, configDir };
    await setupCodex(settings);
    const server = (
      parse(await readFile(configPath, "utf8")).mcp_servers as Record<
        string,
        unknown
      >
    ).rebut;
    expect(server).toHaveProperty("env", {
      REBUT_CONFIG_DIR: resolve(configDir),
    });
    expect(server).not.toHaveProperty("env_vars");
    expect((await setupCodex(settings)).changed).toBe(false);
    expect((await removeCodex(settings)).changed).toBe(true);
  });

  it("preserves unrelated comments, sections, and secrets byte for byte and is idempotent", async () => {
    const source =
      '# custom settings\nmodel = "gpt-6-astra"\n\n[mcp_servers.other]\ncommand = "other" # keep\n[mcp_servers.other.env]\nTOKEN = "private-value"\n\n[profiles.work]\nmodel = "gpt-6-luna"\n';
    const { options, configPath } = await fixture(source);
    await setupCodex(options);
    const first = await readFile(configPath, "utf8");
    expect(first.startsWith(source)).toBe(true);
    expect(await setupCodex(options)).toEqual({ configPath, changed: false });
    expect(await readFile(configPath, "utf8")).toBe(first);
    expect(Object.keys(parse(first).mcp_servers as object)).toEqual([
      "other",
      "rebut",
    ]);
  });

  it("refuses conflicts without disclosing or overwriting config and replaces nested env when explicit", async () => {
    const before =
      '# keep root\n[ mcp_servers."rebut" ]\ncommand = "custom"\n[mcp_servers.rebut.env]\nAPI_TOKEN = "private-value"\n\n[mcp_servers.other]\ncommand = "other" # keep other\n';
    const { options, configPath } = await fixture(before);
    await expect(setupCodex(options)).rejects.toMatchObject({
      code: "SERVER_CONFLICT",
    });
    expect(await readFile(configPath, "utf8")).toBe(before);
    await setupCodex({ ...options, replace: true });
    const after = await readFile(configPath, "utf8");
    expect(after).toContain("# keep root\n");
    expect(after).toContain(
      '[mcp_servers.other]\ncommand = "other" # keep other\n',
    );
    expect(after).not.toContain("private-value");
    expect(
      (parse(after).mcp_servers as Record<string, unknown>).rebut,
    ).not.toHaveProperty("env");
  });

  it("rejects malformed TOML and invalid server maps without overwriting", async () => {
    for (const before of [
      'secret = "private-value"\n[broken',
      'mcp_servers = "private-value"\n',
    ]) {
      const { options, configPath } = await fixture(before);
      await expect(setupCodex(options)).rejects.toMatchObject({
        code: "INVALID_CONFIG",
      });
      expect(await readFile(configPath, "utf8")).toBe(before);
    }
  });

  it("preserves header-looking text inside multiline strings and supports inline server definitions", async () => {
    const source =
      'notes = """\n[mcp_servers.rebut]\ncommand = "pretend"\n"""\n\n[mcp_servers.other]\ncommand = "real"\n';
    const { options, configPath } = await fixture(source);
    await setupCodex(options);
    expect((await readFile(configPath, "utf8")).startsWith(source)).toBe(true);
    const inline = await fixture(
      'mcp_servers = { rebut = { command = "old" }, other = { command = "keep", env = { SECRET = "private-value" } } }\n',
    );
    await setupCodex({ ...inline.options, replace: true });
    const document = parse(await readFile(inline.configPath, "utf8"));
    expect((document.mcp_servers as Record<string, unknown>).other).toEqual({
      command: "keep",
      env: { SECRET: "private-value" },
    });
  });

  it("edits only real Rebut sections across multiline values and quoted keys", async () => {
    const prefix = '\uFEFF# preferences\nnotes = """\n[mcp_servers.rebut]\n"""\n';
    const between = "\n# between tables\n";
    const suffix = '\n# other\n[mcp_servers."rebut.env"]\ncommand = "keep"\n# final';
    const { configPath, options } = await fixture(
      prefix +
      '  [mcp_servers."rebut"] # custom\nargs = [\n  ["inner"]\n]\n' +
      'note = """\n# text inside a string""" # owned\n' +
      between + "[mcp_servers.rebut.env]\nA = 'synthetic'\n" + suffix,
    );
    await setupCodex({ ...options, replace: true, configDir: "sample" });
    const first = await readFile(configPath, "utf8");
    await setupCodex({ ...options, replace: true });
    await setupCodex({ ...options, replace: true, configDir: "sample" });
    expect(await readFile(configPath, "utf8")).toBe(first);
    await removeCodex({ ...options, configDir: "sample" });
    expect(await readFile(configPath, "utf8")).toBe(prefix + between + suffix);
  });

  it("keeps the local line ending with a child table before its parent", async () => {
    const prefix = "# preferences\n";
    const other = '# other\r\n[mcp_servers.other]\r\ncommand = "other"\r\n';
    const { configPath, options } = await fixture(
      prefix + "[mcp_servers.rebut.env]\r\nK = 'old'\r\n" +
      other + '[mcp_servers.rebut]\r\ncommand = "old" # owned',
    );
    await setupCodex({ ...options, replace: true });
    const after = await readFile(configPath, "utf8");
    expect(after.startsWith(prefix + "[mcp_servers.rebut]\r\n")).toBe(true);
    expect(after.endsWith(other)).toBe(true);
    await removeCodex(options);
    expect(await readFile(configPath, "utf8")).toBe(prefix + other);
  });

  it("detects a concurrent edit and leaves the external edit intact without temporary files", async () => {
    const before = 'model = "before"\n';
    const external = 'model = "external edit"\n';
    const { options, configPath } = await fixture(before);
    vi.mocked(readFile)
      .mockResolvedValueOnce(before)
      .mockImplementationOnce(async () => {
        await writeFile(configPath, external);
        return external;
      });
    await expect(setupCodex(options)).rejects.toMatchObject({
      code: "CONFIG_CHANGED",
    });
    expect(await readFile(configPath, "utf8")).toBe(external);
    expect(await readdir(options.codexHome)).toEqual(["config.toml"]);
  });

  it.each([false, true])(
    "removes a previously registered provider even after preferences change (legacy: %s)",
    async (legacy) => {
      const { options, configPath } = await fixture();
      await setupCodex({
        ...options,
        forwardApiKeyEnv: true,
        apiKeyEnv: "REBUT_ANTHROPIC_API_KEY",
      });
      if (legacy) {
        const document = parse(await readFile(configPath, "utf8")) as any;
        document.mcp_servers.rebut.args = [options.entrypoint, "mcp"];
        document.mcp_servers.rebut.enabled_tools = ["review", "review_status", "review_pair"];
        await writeFile(configPath, stringify(document));
      }
      const openai = {
        ...options,
        forwardApiKeyEnv: true,
        apiKeyEnv: "REBUT_OPENAI_API_KEY" as const,
      };
      await expect(setupCodex(openai)).rejects.toMatchObject({
        code: "SERVER_CONFLICT",
      });
      await expect(
        removeCodex({ ...options, forwardTokenEnv: true }),
      ).rejects.toMatchObject({ code: "SERVER_CONFLICT" });
      expect(await removeCodex(openai)).toEqual({ configPath, changed: true });
    },
  );

  it.each([
    ["env_vars", ["REBUT_TOKEN"]],
    ["env_vars", ["REBUT_ANTHROPIC_API_KEY", "CUSTOM_VAR"]],
    ["command", "/different/node"],
    ["enabled_tools", ["review", "review_status"]],
    ["env", { CUSTOM_VAR: "synthetic" }],
  ])("refuses removal when a registration changes %s", async (field, value) => {
    const { options, configPath } = await fixture();
    await setupCodex({
      ...options,
      forwardApiKeyEnv: true,
      apiKeyEnv: "REBUT_ANTHROPIC_API_KEY",
    });
    const document = parse(await readFile(configPath, "utf8")) as any;
    document.mcp_servers.rebut[field as string] = value;
    const custom = stringify(document);
    await writeFile(configPath, custom);
    await expect(removeCodex(options)).rejects.toMatchObject({
      code: "SERVER_CONFLICT",
    });
    expect(await readFile(configPath, "utf8")).toBe(custom);
  });

  it("removes the owned server while preserving all other values", async () => {
    const source = '# preserve\n[mcp_servers.other]\ncommand = "other"\n';
    const { options, configPath } = await fixture(source);
    await setupCodex(options);
    expect((await removeCodex(options)).changed).toBe(true);
    expect(await readFile(configPath, "utf8")).toContain(source);
    expect(
      (
        parse(await readFile(configPath, "utf8")).mcp_servers as Record<
          string,
          unknown
        >
      ).rebut,
    ).toBeUndefined();
    expect((await removeCodex(options)).changed).toBe(false);
  });
});
