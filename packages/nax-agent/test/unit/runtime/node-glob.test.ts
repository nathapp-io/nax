import { describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GLOB_CASES } from "@nathapp/nax-test-kit/cases/glob-cases";
import { nodeRuntime } from "#src/runtime/index";
import { cleanupTempDir, makeTempDir } from "#test/helpers/index";

function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

describe("runtime glob behaviour", () => {
  for (const c of GLOB_CASES) test(c.name, () => c.run(nodeRuntime), 15_000);

  test("includeFileSymlinks yields file symlinks without following directory links", async () => {
    const root = makeTempDir();
    try {
      mkdirSync(join(root, "dir"));
      writeFileSync(join(root, "dir", "a.ts"), "a");
      writeFileSync(join(root, "target.ts"), "t");
      symlinkSync("target.ts", join(root, "link.ts"));
      symlinkSync("dir", join(root, "linked-dir"));
      symlinkSync("absent", join(root, "broken"));
      expect([...nodeRuntime.globSync("**/*", { cwd: root, absolute: false })]).toContain("target.ts");
      expect([...nodeRuntime.globSync("**/*", { cwd: root, absolute: false })]).not.toContain("link.ts");
      const sync = [...nodeRuntime.globSync("**/*", { cwd: root, absolute: false, includeFileSymlinks: true })].sort(
        byCodeUnit,
      );
      expect(sync).toEqual(["dir/a.ts", "link.ts", "target.ts"]);
      const asyncHits: string[] = [];
      for await (const hit of nodeRuntime.glob("**/*", {
        cwd: root,
        absolute: false,
        includeFileSymlinks: true,
      })) {
        asyncHits.push(hit);
      }
      expect(asyncHits.sort(byCodeUnit)).toEqual(sync);
    } finally {
      cleanupTempDir(root);
    }
  });
});
