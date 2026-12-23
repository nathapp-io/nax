import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_TOOL_MAX_BYTES, DEFAULT_TOOL_MAX_FILE_BYTES } from "@nathapp/nax-agent/internal";
import { EMPTY_OWNED_PATHS_POLICY } from "#src/tools/owned-paths";
import { resolveWithin } from "#src/tools/policy";
import type { ToolRunContext } from "#src/tools/registry";
import { SCRATCHPAD_DIR, scratchpadListTool, scratchpadReadTool } from "#src/tools/scratchpad";
import { cleanupTempDir, makeTempDir } from "#test/helpers/index";

let root: string;
let scratchpad: string;

beforeEach(() => {
  root = makeTempDir("nax-scratchpad-boundary-");
  scratchpad = join(root, SCRATCHPAD_DIR);
  mkdirSync(scratchpad, { recursive: true });
});

afterEach(() => cleanupTempDir(root));

function context(target: string): ToolRunContext {
  return { root, resolvedPaths: [target], maxBytes: DEFAULT_TOOL_MAX_BYTES, maxFileBytes: DEFAULT_TOOL_MAX_FILE_BYTES };
}

function makeFifo(target: string): void {
  const result = spawnSync("mkfifo", [target]);
  if (result.status !== 0) throw new Error(`mkfifo failed: ${result.stderr.toString()}`);
}

describe("resolveWithin treats only a '..' path segment as traversal", () => {
  test("AC-1: refuses .git under a folder named '..cfg'", () => {
    const metadata = join(root, "..cfg", ".git", "config");
    mkdirSync(join(root, "..cfg", ".git"), { recursive: true });
    writeFileSync(metadata, "config");
    expect(resolveWithin(root, "..cfg/.git/config", EMPTY_OWNED_PATHS_POLICY)).toBeNull();
  });

  test("AC-2: accepts a regular file under a folder named '..cfg'", () => {
    const file = join(root, "..cfg", "notes.md");
    mkdirSync(join(root, "..cfg"), { recursive: true });
    writeFileSync(file, "notes");
    expect(resolveWithin(root, "..cfg/notes.md", EMPTY_OWNED_PATHS_POLICY)).toBe(realpathSync(file));
  });

  test("AC-3: refuses a real parent traversal", () => {
    expect(resolveWithin(root, "../outside.txt", EMPTY_OWNED_PATHS_POLICY)).toBeNull();
  });
});

describe("ScratchpadList confines resolved entries to the scratchpad", () => {
  test("AC-4: excludes out.txt linked outside the root", async () => {
    writeFileSync(join(root, "outside.txt"), "outside");
    symlinkSync(join(root, "outside.txt"), join(scratchpad, "out.txt"));
    expect((await scratchpadListTool.run({}, context(scratchpad))).content).toBe("(no entries)");
  });

  test("AC-5: excludes src.txt linked outside the scratchpad but inside root", async () => {
    writeFileSync(join(root, "source.txt"), "source");
    symlinkSync(join(root, "source.txt"), join(scratchpad, "src.txt"));
    expect((await scratchpadListTool.run({}, context(scratchpad))).content).toBe("(no entries)");
  });

  test("AC-6: root notes.md link does not hide regular scratchpad notes.md", async () => {
    writeFileSync(join(root, "outside.txt"), "outside");
    symlinkSync(join(root, "outside.txt"), join(root, "notes.md"));
    writeFileSync(join(scratchpad, "notes.md"), "local");
    expect((await scratchpadListTool.run({}, context(scratchpad))).content).toBe("notes.md");
  });

  test("AC-7: includes again.md linked to a file in this scratchpad", async () => {
    writeFileSync(join(scratchpad, "notes.md"), "local");
    symlinkSync(join(scratchpad, "notes.md"), join(scratchpad, "again.md"));
    expect((await scratchpadListTool.run({}, context(scratchpad))).content).toBe("again.md\nnotes.md");
  });
});

describe("ScratchpadRead rejects non-regular files without blocking", () => {
  test("AC-9: FIFO returns a named tool error", async () => {
    makeFifo(join(scratchpad, "waiting.fifo"));
    const result = await scratchpadReadTool.run({ path: "waiting.fifo" }, context(join(scratchpad, "waiting.fifo")));
    expect(result.isError).toBe(true);
    expect(result.content).toContain("waiting.fifo");
  });
});
