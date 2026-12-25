import { constants } from "node:fs";
import { lstat, realpath, open } from "node:fs/promises";
import path from "node:path";
import {
  ReviewInputSchema,
  inputHash,
  safePath,
  type ReviewInput,
  type Provider,
  type ReviewResultFormat,
  type ProfilePin,
} from "../contracts.js";
const forbidden =
  /^(?:\.git|node_modules|\.env(?:\..*)?|\.dev\.vars.*|\.config|.*\.(pem|key|p12|pfx|sqlite|db)|(?:credentials|secrets|id_rsa|id_ed25519)(?:\..*)?)$/i;
const credentialFiles = new Set([
  ".npmrc", ".yarnrc", ".yarnrc.yml", ".yarnrc.yaml", ".pypirc", "pip.conf",
  "pip.ini", ".netrc", "_netrc", ".gitconfig", ".git-credentials", ".gitcookies",
  "kubeconfig", ".vault-token", ".terraformrc", "terraform.rc",
]);
const credentialDirectories = new Set([
  ".aws", ".ssh", ".docker", ".kube", ".azure", ".gcloud", ".gnupg", ".terraform.d",
]);
const credentialConfigDirectories = new Set(["gcloud", "gh", "git", "pip"]);
export class ProtectedSourceError extends Error {
  constructor() {
    super("Collection blocked: the root or a selected path matches the protected source policy.");
  }
}
export class UnsupportedProjectRootError extends Error {
  constructor() {
    super(
      "A filesystem root cannot be used as a project root. Choose a project subdirectory.",
    );
  }
}
function preflight(files: string[]) {
  for (const relative of files) {
    if (!safePath(relative)) throw new Error("Disallowed source path");
    const parts = relative.toLowerCase().split("/");
    if (
      parts.some((part) => {
        // Win32 file paths may contain trailing dots/spaces or name a stream.
        const name = process.platform === "win32"
          ? part.split(":", 1)[0]!.replace(/[. ]+$/, "")
          : part;
        return forbidden.test(name) || credentialFiles.has(name) ||
          credentialDirectories.has(name);
      })
    )
      throw new ProtectedSourceError();
  }
}
export function redact(text: string): string {
  return text
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
      (m) => m.replace(/[^\r\n]/g, "*"),
    )
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[A-Z0-9]{16})\b/g,
      "[REDACTED]",
    )
    .replace(
      /(["']?(?:api[_-]?key|secret|password|access[_-]?token|authorization)["']?\s*[=:]\s*)(Bearer[ \t]+[A-Za-z0-9._~+/-]+=*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"'`,;}\]]{8,})/gi,
      (_match, prefix: string, value: string) =>
        prefix + value.replace(/[^\r\n]+/g, '"[REDACTED]"'),
    );
}
async function readSafe(root: string, relative: string) {
  const parts = relative.split("/");
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    if ((await lstat(current)).isSymbolicLink())
      throw new Error("Symlink sources are not allowed");
  }
  const expected = await lstat(current);
  if (!expected.isFile() || expected.size > 100000)
    throw new Error("Unsupported source type or size");
  const resolved = await realpath(current);
  if (!resolved.startsWith(root + path.sep))
    throw new Error("Source escapes root");
  const handle = await open(
    current,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    if (stat.dev !== expected.dev || stat.ino !== expected.ino)
      throw new Error("Source changed while opening");
    if (!stat.isFile() || stat.size > 100000)
      throw new Error("Unsupported source type or size");
    const buffer = Buffer.alloc(100001);
    let used = 0;
    while (used < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        used,
        buffer.length - used,
        null,
      );
      if (!bytesRead) break;
      used += bytesRead;
    }
    if (used > 100000 || buffer.subarray(0, used).includes(0))
      throw new Error("Oversize or binary source");
    return redact(
      new TextDecoder("utf-8", { fatal: true }).decode(
        buffer.subarray(0, used),
      ),
    );
  } finally {
    await handle.close();
  }
}
export async function collect(
  root: string,
  files: string[],
  requirements: string,
  request_id: string,
  profile = "astra-medium",
  provider: Provider = "openai",
  resultFormat?: ReviewResultFormat,
  geminiBackground = false,
  profilePin?: ProfilePin,
): Promise<ReviewInput> {
  if (files.length === 0 || files.length > 40 || requirements.length > 16000)
    throw new Error("Collection exceeds input limits");
  if (new Set(files).size !== files.length)
    throw new Error("Duplicate source paths");
  preflight(files);
  const canonicalRoot = await realpath(root);
  // The Win32 parser treats the extended UNC prefix as a share name.
  const rootForParsing = canonicalRoot.replace(/^\\\\\?\\UNC\\/i, "\\\\");
  if (rootForParsing === path.parse(rootForParsing).root)
    throw new UnsupportedProjectRootError();
  // Reject .config itself while allowing an ordinary project below it.
  const rootParts = canonicalRoot.toLowerCase().split(path.sep);
  if (
    rootParts.at(-1) === ".config" ||
    rootParts.some((part, index) =>
      part === ".git" || credentialDirectories.has(part) ||
      (rootParts[index - 1] === ".config" && credentialConfigDirectories.has(part))
    )
  )
    throw new ProtectedSourceError();
  const material = {
    schema_version: (profilePin ? 3 : 2) as 2 | 3,
    provider,
    ...(profilePin ? { profile, profile_pin: profilePin } : {}),
    ...(geminiBackground ? { gemini_background: true as const } : {}),
    task_kind: "code" as const,
    requirements: redact(requirements),
    files: await Promise.all(
      files.map(async (file) => ({
        path: file,
        start_line: 1,
        content: await readSafe(canonicalRoot, file),
      })),
    ),
    diff: "",
    ...(resultFormat ? { result_format: resultFormat } : {}),
  };
  const parsed = ReviewInputSchema.safeParse({
    ...material,
    request_id,
    profile,
    input_sha256: await inputHash(material),
  });
  if (parsed.success) return parsed.data;
  if (parsed.error.issues.some((issue) => issue.path[0] === "result_format"))
    throw new Error("INVALID_REVIEW_RESULT_FORMAT");
  throw parsed.error;
}
