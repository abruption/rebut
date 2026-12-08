import { mkdir, writeFile, symlink, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { it, expect, vi } from "vitest";
import { collect, redact } from "../scripts/collect.js";
import { runReview } from "../src/review.js";
import { ProtectedSourceError } from "../src/client/collector.js";
it("collects only explicit text sources and rejects symlinks, secrets and binaries", async () => {
  const cwd = process.cwd();
  const tempBase = cwd.startsWith("/Volumes/Kingston NV/")
    ? "/Volumes/Kingston NV/tmp"
    : cwd.startsWith("/Volumes/Samsung T5/")
      ? "/Volumes/Samsung T5/tmp"
      : tmpdir();
  const root = tempBase + "/codex-rebut-test-" + randomUUID();
  await mkdir(root, { mode: 0o700 });
  try {
    await writeFile(
      root + "/a.ts",
      'const key = "sk-abcdefghijklmnopqrstuvwxyz";\n',
    );
    await writeFile(root + "/.env", "SECRET=value");
    await writeFile(root + "/binary", Buffer.from([0, 1]));
    await symlink(root + "/a.ts", root + "/link");
    execFileSync("mkfifo", [root + "/pipe"]);
    const result = await collect(root, ["a.ts"], "Check behavior", "id");
    expect(result.files[0]!.content).toContain("[REDACTED]");
    expect(result.input_sha256).toMatch(/^[a-f0-9]{64}$/);
    for (const file of [".env", "link", "../outside", "binary", "pipe"])
      await expect(collect(root, [file], "Check", "id")).rejects.toThrow();
    expect(redact('password="abcdefgh12345"')).toContain("[REDACTED]");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it("preflights protected components before any source access or provider transport", async () => {
  const root = tmpdir() + "/codex-rebut-test-" + randomUUID();
  await mkdir(root, { mode: 0o700 });
  const protectedPaths = [
    ".npmrc",
    "nested/.YARNRC.YML",
    ".pypirc",
    "pip.conf",
    "pip.ini",
    ".netrc",
    "_netrc",
    ".gitconfig",
    ".git-credentials",
    ".gitcookies",
    "kubeconfig",
    ".vault-token",
    ".terraformrc",
    "terraform.rc",
    ".docker/config.json",
    ".kube/config",
    ".azure/token",
    ".gcloud/credentials",
    ".gnupg/key",
    ".terraform.d/credentials.tfrc.json",
    ".env.example",
  ];
  const synthetic = "SYNTHETIC_PRIVATE_CONTENT_DO_NOT_SEND";
  const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response("{}"));
  const profile = {
    model: "test-model",
    reasoning: "low" as const,
    maxOutputTokens: 1000,
    inputMicrousdPerMillion: 1,
    outputMicrousdPerMillion: 1,
    priceVersion: "test",
  };
  try {
    await writeFile(root + "/sample.ts", synthetic);
    for (const file of protectedPaths) {
      // A missing root and missing first file prove rejection precedes filesystem access.
      await expect(
        collect(root + "/missing", ["missing.ts", file], "Check", "id"),
      ).rejects.toThrow(
        "Collection blocked: the root or a selected path matches the protected source policy.",
      );
      const source = join(root, file);
      await mkdir(dirname(source), { recursive: true });
      await writeFile(source, synthetic);
      let bundle;
      try {
        bundle = await collect(root, ["sample.ts", file], "Check", "id");
        await runReview(bundle, profile, "synthetic-key", transport);
      } catch (error) {
        expect(error).toBeInstanceOf(ProtectedSourceError);
        expect(String(error)).not.toContain(file);
        expect(String(error)).not.toContain(synthetic);
      }
      expect(bundle).toBeUndefined();
      expect(transport).not.toHaveBeenCalled();
    }
    for (const file of [
      ".gitignore",
      ".gitattributes",
      ".gitmodules",
      "Dockerfile",
      ".dockerignore",
      "docker-compose.yml",
      "config.json",
      "npm-registry-example.txt",
    ]) {
      await writeFile(root + "/" + file, "placeholder only\n");
      const bundle = await collect(root, [file], "Check", "id");
      expect(bundle.files[0]?.path).toBe(file);
      expect(transport).not.toHaveBeenCalled();
    }
    const bundle = await collect(
      root,
      ["npm-registry-example.txt"],
      "Check",
      "id",
    );
    await runReview(bundle, profile, "synthetic-key", transport);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(transport.mock.calls)).not.toContain(synthetic);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it.skipIf(process.platform !== "win32")(
  "rejects Windows aliases before accessing protected sources",
  async () => {
    for (const file of [".npmrc.", ".npmrc ", ".npmrc:synthetic"]) {
      await expect(collect(".", [file], "Check", "id")).rejects.toThrow(
        "the root or a selected path matches the protected source policy",
      );
    }
  },
);
it("rejects a protected collection root or a symlink to it", async () => {
  const root = tmpdir() + "/codex-rebut-test-" + randomUUID();
  const protectedRoot = root + "/.Docker";
  const nestedRoot = protectedRoot + "/contexts";
  try {
    await mkdir(root, { mode: 0o700 });
    await mkdir(nestedRoot, { recursive: true });
    await writeFile(nestedRoot + "/config.json", "SYNTHETIC_CONTENT");
    const alias = root + "/alias";
    await symlink(nestedRoot, alias, "junction");
    const protectedRoots = [
      protectedRoot,
      nestedRoot,
      alias,
      join(root, ".git"),
      join(root, ".config"),
      join(root, ".config", "gh"),
      join(root, ".config", "git"),
      join(root, ".config", "gcloud", "nested"),
      join(root, ".config", "pip"),
    ];
    for (const selectedRoot of protectedRoots.slice(3)) {
      await mkdir(selectedRoot, { recursive: true });
      await writeFile(join(selectedRoot, "config.json"), "SYNTHETIC_CONTENT");
    }
    const configAlias = join(root, "config-alias");
    await symlink(join(root, ".config", "gh"), configAlias, "junction");
    for (const selectedRoot of [...protectedRoots, configAlias]) {
      await expect(
        collect(selectedRoot, ["config.json"], "Check", "id"),
      ).rejects.toThrow(ProtectedSourceError);
    }
    await writeFile(join(root, ".config", "gh", "hosts.yml"), "SYNTHETIC_CONTENT");
    await expect(collect(
      join(root, ".config"), ["gh/hosts.yml"], "Check", "id",
    )).rejects.toThrow(ProtectedSourceError);
    const ordinary = join(root, ".config", "sample-repo");
    await mkdir(ordinary, { recursive: true });
    await writeFile(join(ordinary, "config.json"), "ordinary configuration");
    expect((await collect(ordinary, ["config.json"], "Check", "id")).files)
      .toHaveLength(1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it("redacts quoted keys, bearer headers and multiline private values", () => {
  for (const input of [
    '{"password":"abcdefgh12345"}',
    'authorization = "Bearer abcdefgh12345"',
    "Authorization: Bearer abcdefgh12345",
    "'api_key': 'abcdefgh12345'",
    'secret="abcdefgh\n12345"',
  ]) {
    const result = redact(input);
    expect(result).not.toContain("abcdefgh");
    expect(result).not.toContain("12345");
    expect(result.split("\n")).toHaveLength(input.split("\n").length);
  }
});
