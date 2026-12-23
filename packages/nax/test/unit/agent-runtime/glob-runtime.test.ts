import { describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GLOB_CASES } from "@nathapp/nax-test-kit/cases/glob-cases";
import { cleanupTempDir, makeTempDir } from "@test/helpers";
import { bunAgentRuntime } from "@/agent-runtime/bun-runtime";

function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

describe("runtime glob behaviour", () => {
  for (const c of GLOB_CASES) test(c.name, () => c.run(bunAgentRuntime), 15_000);
});

describe("includeFileSymlinks", () => {
  test("yields file symlinks without following directory links and keeps the default files-only contract", async () => {
    const root = makeTempDir();
    try {
      mkdirSync(join(root, "dir"));
      writeFileSync(join(root, "dir", "a.ts"), "a");
      writeFileSync(join(root, "target.ts"), "t");
      symlinkSync("target.ts", join(root, "link.ts"));
      symlinkSync("dir", join(root, "linked-dir"));
      symlinkSync("absent", join(root, "broken"));
      const plain = [...bunAgentRuntime.globSync("**/*", { cwd: root, absolute: false })].sort(byCodeUnit);
      expect(plain).toEqual(["dir/a.ts", "target.ts"]);
      const withLinks = [
        ...bunAgentRuntime.globSync("**/*", { cwd: root, absolute: false, includeFileSymlinks: true }),
      ].sort(byCodeUnit);
      expect(withLinks).toEqual(["dir/a.ts", "link.ts", "target.ts"]);
      const asyncLinks: string[] = [];
      for await (const hit of bunAgentRuntime.glob("**/*", {
        cwd: root,
        absolute: false,
        includeFileSymlinks: true,
      })) {
        asyncLinks.push(hit);
      }
      expect(asyncLinks.sort(byCodeUnit)).toEqual(withLinks);
    } finally {
      cleanupTempDir(root);
    }
  });
});
