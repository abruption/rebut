import { constants } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  unlink,
} from "node:fs/promises";
import { parse, stringify } from "smol-toml";
import { parseTOML, type AST } from "toml-eslint-parser";
import { LOCAL_BUDGET_ENV } from "../config.js";
import { CODEX_TOOL_TIMEOUT_SECONDS } from "../timeouts.js";
import { inspectLauncher } from "./setup-check.js";
import type { ProviderKeyEnv } from "./settings.js";
import {
  checkNpxPath,
  fullyQualifiedPath,
  isNpmLauncher,
  matchesNpxLauncher,
  NpxLauncherError,
  npxLauncherArgs,
  npxProjectStatus,
  prepareNpxWorkingDirectory,
} from "./npx-launcher.js";

export interface CodexSetupOptions {
  codexHome?: string;
  entrypoint: string;
  nodePath?: string;
  replace?: boolean;
  forwardTokenEnv?: boolean;
  forwardApiKeyEnv?: boolean;
  forwardLocalBudgetEnv?: boolean;
  apiKeyEnv?: ProviderKeyEnv;
  configDir?: string;
}

export class CodexSetupError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "CodexSetupError";
  }
}

type Table = Record<string, unknown>;
const STARTUP_TIMEOUT_SECONDS = 60;
const LEGACY_TOOLS = ["review", "review_status", "review_pair"] as const;
function table(value: unknown): value is Table {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    !(value instanceof Date)
  );
}
function equivalent(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a instanceof Date && b instanceof Date)
    return a.getTime() === b.getTime();
  if (Array.isArray(a) && Array.isArray(b))
    return (
      a.length === b.length && a.every((value, i) => equivalent(value, b[i]))
    );
  if (table(a) && table(b)) {
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every((key) => Object.hasOwn(b, key) && equivalent(a[key], b[key]))
    );
  }
  return false;
}
function desired(options: CodexSetupOptions): Table {
  const envVars: string[] = [];
  if (options.forwardApiKeyEnv)
    envVars.push(options.apiKeyEnv ?? "REBUT_OPENAI_API_KEY");
  else if (options.forwardTokenEnv) envVars.push("REBUT_TOKEN");
  if (options.forwardLocalBudgetEnv) envVars.push(LOCAL_BUDGET_ENV);
  return {
    command: options.nodePath ?? process.execPath,
    args: [resolve(options.entrypoint), "mcp", "--client", "codex"],
    startup_timeout_sec: STARTUP_TIMEOUT_SECONDS,
    tool_timeout_sec: CODEX_TOOL_TIMEOUT_SECONDS,
    enabled_tools: [...LEGACY_TOOLS, "review_many"],
    ...(envVars.length > 0 ? { env_vars: envVars } : {}),
    ...(options.configDir !== undefined
      ? { env: { REBUT_CONFIG_DIR: resolve(options.configDir) } }
      : {}),
  };
}

function npxWorkingDirectory(configPath: string) {
  return join(dirname(configPath), "rebut-npx");
}

function isManagedNpx(entry: unknown, cwd: string) {
  return table(entry) && entry.cwd === cwd &&
    matchesNpxLauncher(entry, npxLauncherArgs("codex", cwd));
}

function usesWorkingDirectory(entry: Table) {
  const env = table(entry.env) ? entry.env : {};
  const configDir = env.REBUT_CONFIG_DIR;
  const bwGet = env.REBUT_BW_GET;
  return (
    (typeof configDir === "string" &&
      configDir !== "" &&
      !fullyQualifiedPath(configDir)) ||
    (typeof bwGet === "string" &&
      /[\\/]|^[A-Za-z]:/.test(bwGet) &&
      !fullyQualifiedPath(bwGet)) ||
    (Array.isArray(entry.env_vars) &&
      (entry.env_vars.includes("REBUT_CONFIG_DIR") ||
        entry.env_vars.includes("REBUT_BW_GET")))
  );
}

function localEnvVars(value: unknown): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value)) return false;
  const budgetIndex = value.indexOf(LOCAL_BUDGET_ENV);
  const names = budgetIndex === -1
    ? value
    : value.filter((_, index) => index !== budgetIndex);
  return (
    names.length === 0 ||
    (names.length === 1 &&
      (names[0] === "REBUT_OPENAI_API_KEY" ||
        names[0] === "OPENAI_API_KEY" ||
        names[0] === "REBUT_ANTHROPIC_API_KEY" ||
        names[0] === "REBUT_GEMINI_API_KEY"))
  );
}

function matchesRemoval(existing: unknown, desired: Table, entrypoint: string) {
  if (!table(existing)) return false;
  const { env_vars: existingVars, ...registered } = existing;
  const { env_vars: desiredVars, ...expected } = desired;
  // Accept earlier local forwarding settings. Worker tokens, unknown names,
  // and the literal env table still need to match.
  if (
    !equivalent(existingVars, desiredVars) &&
    !(localEnvVars(existingVars) && localEnvVars(desiredVars))
  )
    return false;
  const registrations = [
    expected,
    { ...expected, args: [resolve(entrypoint), "mcp"] },
  ];
  return registrations.some(
    (shape) =>
      equivalent(registered, shape) ||
      equivalent(registered, { ...shape, enabled_tools: LEGACY_TOOLS }),
  );
}

function keyPath(entry: AST.TOMLKeyValue) {
  return entry.key.keys.map((key) =>
    key.type === "TOMLBare" ? key.name : key.value,
  );
}

function registrationText(replacement: Table, source: string, offset: number) {
  const end = source.indexOf("\n", offset);
  const lineBreak = end < 0 ? source.lastIndexOf("\n") : end;
  const newline = source[lineBreak - 1] === "\r" ? "\r\n" : "\n";
  // The editor leaves inter-table whitespace in place on later replacements.
  return stringify({ mcp_servers: { rebut: replacement } })
    .replaceAll("\n\n[", "\n[")
    .replaceAll("\n", newline);
}

function inlineRegistration(replacement: Table): string {
  // smol-toml emits objects as inline tables in mixed arrays. Extract just the
  // generated value so quoting, escaping and nested tables use the same codec.
  const wrapper = stringify({ values: [false, replacement] });
  const assignment = parseTOML(wrapper, { tomlVersion: "1.1" }).body[0].body[0];
  if (assignment.type !== "TOMLKeyValue" || assignment.value.type !== "TOMLArray")
    throw new Error("Unexpected TOML array");
  const value = assignment.value.elements[1];
  if (value.type !== "TOMLInlineTable") throw new Error("Unexpected TOML value");
  return wrapper.slice(...value.range);
}

function editInlineMap(
  source: string,
  map: AST.TOMLInlineTable,
  tokens: AST.TOMLProgram["tokens"],
  replacement: Table | undefined,
): string {
  const index = map.body.findIndex((field) => keyPath(field)[0] === "rebut");
  const field = map.body[index];
  if (!field) {
    if (!replacement) throw new Error("Missing inline entry");
    const start = map.range[0] + 1;
    const member = "rebut = " + inlineRegistration(replacement);
    return source.slice(0, start) + member + (map.body.length ? "," : "") +
      source.slice(start);
  }
  // A dotted registration can span multiple members of the same inline map.
  if (field.key.keys.length !== 1) throw new Error("Unsupported inline dotted keys");
  if (replacement) {
    const [start, end] = field.value.range;
    return source.slice(0, start) + inlineRegistration(replacement) + source.slice(end);
  }

  // Only remove a real separator. Comments and strings can also contain commas.
  const [start, end] = field.range;
  const following = tokens.find((token) => token.range[0] >= end);
  if (following?.value === ",")
    return source.slice(0, start) + source.slice(end, following.range[0]) +
      source.slice(following.range[1]);
  if (index > 0) {
    const previousEnd = map.body[index - 1].range[1];
    const comma = tokens.find((token) => token.range[0] >= previousEnd);
    if (comma?.value !== ",") throw new Error("Missing inline separator");
    return source.slice(0, comma.range[0]) + source.slice(comma.range[1], start) +
      source.slice(end);
  }
  return source.slice(0, start) + source.slice(end);
}

function appendRegistration(source: string, replacement: Table) {
  const block = registrationText(replacement, source, source.length);
  const separator = source && !source.endsWith("\n")
    ? (block.includes("\r\n") ? "\r\n" : "\n")
    : "";
  return source + separator + block;
}

function editRegistration(source: string, replacement: Table | undefined) {
  const syntax = parseTOML(source, { tomlVersion: "1.1" });
  const targets: (AST.TOMLKeyValue | AST.TOMLTable)[] = [];
  for (const entry of syntax.body[0].body) {
    if (entry.type === "TOMLKeyValue") {
      const [parent, server] = keyPath(entry);
      if (parent !== "mcp_servers") continue;
      if (server === "rebut") targets.push(entry);
      if (server === undefined && entry.value.type === "TOMLInlineTable")
        return editInlineMap(source, entry.value, syntax.tokens, replacement);
    } else {
      const [parent, server] = entry.resolvedKey;
      if (parent !== "mcp_servers") continue;
      if (server === "rebut") targets.push(entry);
      if (server === undefined) {
        for (const field of entry.body)
          if (keyPath(field)[0] === "rebut") targets.push(field);
      }
    }
  }

  let edited = "";
  let cursor = 0;
  let inserted = false;
  for (const entry of targets) {
    if (entry.type === "TOMLKeyValue" && entry.value.type === "TOMLInlineTable" &&
        keyPath(entry).length === (entry.parent.type === "TOMLTable" ? 1 : 2) &&
        replacement) {
      const [start, end] = entry.value.range;
      return source.slice(0, start) + inlineRegistration(replacement) + source.slice(end);
    }
    // Consume the last statement's own line ending, leaving the following
    // comments, blank lines and the next table's indentation untouched.
    const start = source.lastIndexOf("\n", entry.range[0] - 1) + 1;
    const end = source.indexOf("\n", entry.range[1]);
    edited += source.slice(cursor, start);
    if (entry.type === "TOMLTable" && replacement && !inserted) {
      const block = registrationText(replacement, source, start);
      edited += end < 0 ? block.replace(/\r?\n$/, "") : block;
      inserted = true;
    }
    cursor = end === -1 ? source.length : end + 1;
  }
  edited += source.slice(cursor);
  return replacement && !inserted ? appendRegistration(edited, replacement) : edited;
}

function render(
  original: string,
  document: Table,
  replacement: Table | undefined,
  adding: boolean,
): string {
  // Keep offsets relative to the text the syntax parser sees.
  const bom = original.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = original.slice(bom.length);
  if (adding && replacement) {
    // Ordinary setup needs no source locations. An inline map cannot be extended.
    const candidate = appendRegistration(source, replacement);
    try {
      if (equivalent(parse(candidate), document)) return bom + candidate;
    } catch {
      // Locate the existing map below.
    }
  }
  try {
    const edited = editRegistration(source, replacement);
    const parsed = parse(edited);
    // Removing the last child also removes an implicit parent table.
    if (
      !replacement &&
      !Object.hasOwn(parsed, "mcp_servers") &&
      table(document.mcp_servers) &&
      Object.keys(document.mcp_servers).length === 0
    ) {
      parsed.mcp_servers = {};
    }
    if (equivalent(parsed, document)) return bom + edited;
  } catch {
    // Parser diagnostics can contain private configuration values.
  }
  throw new CodexSetupError(
    "UNSUPPORTED_CONFIG_LAYOUT",
    "Cannot safely edit the Codex configuration. Check the TOML layout. For an inline mcp_servers map, use a single rebut = { ... } member or convert the whole map to tables.",
  );
}

const CHECK_FILE_LIMIT = 8 * 1024 * 1024;

function decodeConfig(bytes: Buffer): string {
  try {
    // Retain a leading BOM and reject input that would otherwise lose bytes.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new CodexSetupError("INVALID_CONFIG", "Codex config must be valid UTF-8.");
  }
}

async function readConfig(
  path: string,
  check = false,
): Promise<string | undefined> {
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink())
      throw new CodexSetupError(
        "UNSAFE_CONFIG",
        "Codex config must be a regular file.",
      );
    if (!check) return decodeConfig(await readFile(path));
    const file = await open(
      path,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
    try {
      const current = await file.stat();
      if (
        !current.isFile() ||
        current.ino !== stat.ino ||
        current.dev !== stat.dev
      )
        throw new CodexSetupError(
          "UNSAFE_CONFIG",
          "Codex config changed during inspection.",
        );
      if (current.size <= CHECK_FILE_LIMIT) {
        const buffers: Buffer[] = [];
        let total = 0;
        while (total <= CHECK_FILE_LIMIT) {
          const buffer = Buffer.alloc(
            Math.min(65536, CHECK_FILE_LIMIT + 1 - total),
          );
          const { bytesRead } = await file.read(buffer);
          if (!bytesRead) return decodeConfig(Buffer.concat(buffers, total));
          buffers.push(buffer.subarray(0, bytesRead));
          total += bytesRead;
        }
      }
      throw new CodexSetupError(
        "CONFIG_TOO_LARGE",
        "Codex config exceeds 8 MiB.",
      );
    } finally {
      await file.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function configurationPath(options: Pick<CodexSetupOptions, "codexHome">) {
  return join(
    resolve(
      options.codexHome ?? process.env.CODEX_HOME ?? join(homedir(), ".codex"),
    ),
    "config.toml",
  );
}

function parseConfig(source: string | undefined): Table {
  let document: Table;
  try {
    document = parse(source ?? "") as Table;
  } catch {
    throw new CodexSetupError(
      "INVALID_CONFIG",
      "Codex config contains invalid TOML; no changes were made.",
    );
  }
  if (document.mcp_servers !== undefined && !table(document.mcp_servers))
    throw new CodexSetupError(
      "INVALID_CONFIG",
      "Codex mcp_servers must be a table; no changes were made.",
    );
  return document;
}

export async function checkCodexSetup(
  options: Pick<CodexSetupOptions, "codexHome" | "entrypoint">,
) {
  const configPath = configurationPath(options);
  try {
    const document = parseConfig(await readConfig(configPath, true));
    const entry = (document.mcp_servers as Table | undefined)?.rebut;
    const cwd = npxWorkingDirectory(configPath);
    if (
      table(entry) &&
      entry.enabled !== false &&
      isManagedNpx(entry, cwd)
    )
      return {
        configPath,
        status: "npx_launcher",
        launcher: { cwd: await npxProjectStatus(cwd) },
      };
    return {
      configPath,
      ...(await inspectLauncher(entry, {
        client: "codex",
        entrypoint: options.entrypoint,
      })),
    };
  } catch (error) {
    if (error instanceof CodexSetupError) throw error;
    throw new CodexSetupError(
      "CONFIG_IO",
      "Unable to read Codex config. Check the file and permissions.",
    );
  }
}

async function update(
  options: CodexSetupOptions,
  operation: "setup" | "remove" | "migrate-npx",
): Promise<{ configPath: string; changed: boolean }> {
  const configPath = configurationPath(options);
  let temporary: string | undefined;
  try {
    const original = await readConfig(configPath);
    const document = parseConfig(original);
    const servers = (document.mcp_servers ?? {}) as Table;
    const existing = servers.rebut;
    const remove = operation === "remove";
    const migrate = operation === "migrate-npx";
    let replacement = desired(options);
    if (migrate) {
      const cwd = npxWorkingDirectory(configPath);
      if (isManagedNpx(existing, cwd)) {
        await prepareNpxWorkingDirectory(cwd);
        return { configPath, changed: false };
      }
      if (!isNpmLauncher(existing, "codex"))
        throw new CodexSetupError(
          "UNSUPPORTED_NPX_MIGRATION",
          "Migration requires an existing Codex Rebut npm registration.",
        );
      if (existing.cwd !== undefined && existing.cwd !== cwd)
        throw new CodexSetupError(
          "UNSAFE_NPX_MIGRATION",
          "Keep the direct launcher or remove its custom cwd before migrating.",
        );
      if (existing.cwd === undefined && usesWorkingDirectory(existing))
        throw new CodexSetupError(
          "UNSAFE_NPX_MIGRATION",
          "Before migrating, put absolute REBUT_CONFIG_DIR and REBUT_BW_GET paths in the Rebut env table and remove those path names from env_vars.",
        );
      await checkNpxPath(existing);
      replacement = {
        startup_timeout_sec: STARTUP_TIMEOUT_SECONDS,
        ...existing,
        command: "npx",
        args: npxLauncherArgs("codex", cwd),
        cwd,
      };
    }
    if (
      (!remove && equivalent(existing, replacement)) ||
      (remove && existing === undefined)
    ) {
      return { configPath, changed: false };
    }
    if (
      !migrate &&
      existing !== undefined &&
      !equivalent(existing, replacement) &&
      !(
        remove &&
        (isManagedNpx(existing, npxWorkingDirectory(configPath)) ||
          matchesRemoval(existing, replacement, options.entrypoint))
      ) &&
      !options.replace
    ) {
      throw new CodexSetupError(
        "SERVER_CONFLICT",
        "Codex already has a different rebut server. Use --replace to replace it.",
      );
    }
    if (remove) delete servers.rebut;
    else servers.rebut = replacement;
    document.mcp_servers = servers;
    const output = render(
      original ?? "",
      document,
      remove ? undefined : replacement,
      existing === undefined,
    );
    if (migrate) await prepareNpxWorkingDirectory(npxWorkingDirectory(configPath));
    await mkdir(dirname(configPath), { recursive: true, mode: 0o700 });
    await chmod(dirname(configPath), 0o700);
    // Exclusive staging serializes Rebut writers through the final comparison
    // and rename. Only clean up the staging file if we created it.
    const staging = join(dirname(configPath), ".rebut-config.tmp");
    const staged = await open(staging, "wx", 0o600).catch((error) => {
      if (error.code === "EEXIST")
        throw new CodexSetupError(
          "CONFIG_BUSY",
          "Codex configuration update in progress. Retry after it finishes. If interrupted, check .rebut-config.tmp before retrying.",
        );
      throw error;
    });
    temporary = staging;
    try {
      await staged.writeFile(output);
    } finally {
      await staged.close();
    }
    if ((await readConfig(configPath)) !== original) {
      throw new CodexSetupError(
        "CONFIG_CHANGED",
        "Codex config changed during setup; retry the command.",
      );
    }
    await rename(temporary, configPath);
    temporary = undefined;
    return { configPath, changed: true };
  } catch (error) {
    if (error instanceof CodexSetupError || error instanceof NpxLauncherError)
      throw error;
    throw new CodexSetupError(
      "CONFIG_IO",
      "Unable to update Codex config. Check the config directory and file permissions.",
    );
  } finally {
    if (temporary) await unlink(temporary).catch(() => {});
  }
}

export function setupCodex(
  options: CodexSetupOptions,
): Promise<{ configPath: string; changed: boolean }> {
  return update(options, "setup");
}

export function removeCodex(
  options: CodexSetupOptions,
): Promise<{ configPath: string; changed: boolean }> {
  return update(options, "remove");
}

export function migrateCodexToNpx(
  options: Pick<CodexSetupOptions, "codexHome" | "entrypoint">,
) {
  return update(options, "migrate-npx");
}
