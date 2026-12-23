import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  collect,
  UnsupportedProjectRootError,
} from "../src/client/collector.js";

vi.mock("node:fs/promises", { spy: true });

it.each([
  "C:\\",
  "\\\\server\\share\\",
  "\\\\server\\share",
  "\\\\?\\UNC\\server\\share\\",
  "\\\\?\\UNC\\server\\share",
])(
  "rejects a resolved Windows filesystem root before file access (%s)",
  async (root) => {
    const parseWindowsPath = path.win32.parse;
    const parse = vi.spyOn(path, "parse").mockImplementation(parseWindowsPath);
    vi.clearAllMocks();
    vi.mocked(realpath).mockResolvedValueOnce(root);
    try {
      await expect(collect("synthetic-alias", ["sample.ts"], "Check", "id"))
        .rejects.toThrow(UnsupportedProjectRootError);
      expect(lstat).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  },
);

it("keeps an extended UNC subdirectory eligible for source checks", async () => {
  const parseWindowsPath = path.win32.parse;
  const parse = vi.spyOn(path, "parse").mockImplementation(parseWindowsPath);
  vi.mocked(realpath).mockResolvedValueOnce("\\\\?\\UNC\\server\\share\\project");
  vi.mocked(lstat).mockRejectedValueOnce(new Error("Synthetic file missing"));
  try {
    await expect(collect("synthetic-alias", ["sample.ts"], "Check", "id"))
      .rejects.toThrow("Synthetic file missing");
  } finally {
    parse.mockRestore();
  }
});
