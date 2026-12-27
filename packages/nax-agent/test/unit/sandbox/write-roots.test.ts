import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { realOrRaw } from "#src/internal/realpath";
import { settleWriteRoots } from "#src/sandbox/write-roots";
import { cleanupTempDir, makeTempDir } from "#test/helpers/index";

let base: string;
let root: string;
const at = (...parts: string[]): string => join(base, ...parts);

beforeEach(() => {
  base = realOrRaw(makeTempDir("write-roots-"));
  root = at("repo");
  for (const dir of [root, at("cache"), at("outside")]) mkdirSync(dir);
});
afterEach(() => cleanupTempDir(base));

const NOTHING = { homeLinks: [], builtin: [], shared: [], configured: [], masked: [] };

/** Every entry as `allowWrite` gives it; `base` stands in for the home folder. */
const settle = (configured: readonly string[], masked: readonly string[] = []) =>
  settleWriteRoots({ ...NOTHING, root, home: base, configured, masked });

describe("settleWriteRoots", () => {
  test("plain folders are granted, the session root first, without duplicates", () => {
    expect(settle([at("cache"), at("cache"), at("absent"), root])).toEqual({
      roots: [root, at("cache"), at("absent")],
      linked: [],
    });
  });

  test("a folder inside another root is not named again", () => {
    expect(settle([join(root, "build"), at("cache"), at("cache", "a")])).toEqual({
      roots: [root, at("cache")],
      linked: [],
    });
  });

  test("a link in the session root is not followed", () => {
    symlinkSync(at("outside"), join(root, "build"));
    expect(settle([join(root, "build")])).toEqual({ roots: [root], linked: [join(root, "build")] });
    expect(settle([join(root, "build", "deep")]).roots).toEqual([root]);
  });

  test("a link in another root is not followed, whatever the order", () => {
    symlinkSync(at("outside"), at("cache", "a"));
    for (const others of [
      [at("cache"), at("cache", "a")],
      [at("cache", "a"), at("cache")],
    ]) {
      expect(settle(others)).toEqual({ roots: [root, at("cache")], linked: [at("cache", "a")] });
    }
  });

  test("a chain of links with one of them in a root is not followed", () => {
    symlinkSync(at("outside"), at("cache", "a"));
    symlinkSync(at("cache", "a"), at("first"));
    expect(settle([at("first"), at("cache")])).toEqual({ roots: [root, at("cache")], linked: [at("first")] });
  });

  test("a link to a folder that does not exist yet is not followed either", () => {
    symlinkSync(at("outside", "later"), join(root, "build"));
    expect(settle([join(root, "build")]).roots).toEqual([root]);
  });

  test("a link inside the folder it leads to is not followed: that folder would open the link", () => {
    symlinkSync(at("cache"), at("cache", "self"));
    expect(settle([at("cache", "self")])).toEqual({ roots: [root], linked: [at("cache", "self")] });
  });

  test("a link in a root that leads back into one is no loss", () => {
    mkdirSync(join(root, "real"));
    symlinkSync(join(root, "real"), join(root, "build"));
    expect(settle([join(root, "build")])).toEqual({ roots: [root], linked: [] });
  });

  test("a link directly in the home folder is followed", () => {
    symlinkSync(at("outside"), at("link"));
    expect(settle([at("link")])).toEqual({ roots: [root, at("outside")], linked: [] });
  });

  test("a link in a folder that another session may have written is not followed", () => {
    mkdirSync(at("other-repo"));
    symlinkSync(at("outside"), at("other-repo", "build"));
    expect(settle([at("other-repo", "build")])).toEqual({ roots: [root], linked: [at("other-repo", "build")] });
  });

  test("nax's own list follows a link the session cannot write, and none that it can", () => {
    mkdirSync(at(".bun"));
    symlinkSync(at("outside"), at(".bun", "cache"));
    const builtin = [at(".bun", "cache")];
    const settled = (configured: string[]) =>
      settleWriteRoots({ ...NOTHING, root, home: base, builtin, configured }).roots;
    expect(settled([])).toEqual([root, at("outside")]);
    expect(settled([at(".bun")])).toEqual([root, at(".bun")]);
  });

  test("a link in a folder shared with other sessions is refused in nax's own list too", () => {
    mkdirSync(at("git"));
    symlinkSync(at("outside"), at("git", "lfs"));
    const input = { ...NOTHING, root, home: base, builtin: [at("git", "lfs"), at("git", "refs")] };
    expect(settleWriteRoots(input).roots).toContain(at("outside"));
    expect(settleWriteRoots({ ...input, shared: [at("git")] })).toEqual({
      roots: [root, at("git", "refs")],
      linked: [at("git", "lfs")],
    });
  });

  test("an entry may be spelled through the link that leads to the home folder", () => {
    mkdirSync(at("volume"));
    mkdirSync(at("users"));
    symlinkSync(at("volume"), at("users", "me"));
    const input = { ...NOTHING, root, home: at("volume"), configured: [at("users", "me", "out")] };
    expect(settleWriteRoots(input).roots).toEqual([root]);
    expect(settleWriteRoots({ ...input, homeLinks: [at("users", "me")] }).roots).toEqual([root, at("volume", "out")]);
  });

  test("a folder and a link swapped all the time never give the link's target", async () => {
    const build = join(root, "build");
    const swap = `while :; do mkdir '${build}'; rmdir '${build}'; ln -s '${at("outside")}' '${build}'; rm '${build}'; done`;
    const proc = Bun.spawn(["/bin/sh", "-c", swap], { stdout: "ignore", stderr: "ignore" });
    const seen = new Set<string>();
    try {
      const end = Date.now() + 1500;
      let linked = 0;
      while (Date.now() < end) {
        const result = settle([build]);
        linked += result.linked.length;
        for (const path of result.roots) seen.add(path);
        await Bun.sleep(0);
      }
      // The link was really met, or this proves nothing.
      expect(linked).toBeGreaterThan(0);
    } finally {
      proc.kill("SIGKILL");
      await proc.exited;
    }
    expect([...seen]).toEqual([root]);
  });

  test("a folder inside a masked one keeps its own entry", () => {
    expect(settle([join(root, "secrets", "out")], [join(root, "secrets")]).roots).toEqual([
      root,
      join(root, "secrets", "out"),
    ]);
  });
});
