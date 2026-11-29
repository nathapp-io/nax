/**
 * US-002 — the four filesystem tools refuse at the mutation boundary.
 *
 * `ToolRunContext.signal` already carries the per-call signal, but Write
 * (`mkdir` + `writeFile`), Edit (`_editDeps.writeFile`), Delete (`unlink`) and
 * ScratchpadWrite (`mkdir` + `writeFile`) never read it: a turn that ended
 * between the policy's approval and the effect still mutated the disk. Each
 * tool now checks the signal immediately before its effect and answers
 * `{ content: "<Tool> cancelled: the turn ended before the change was made",
 * isError: true }`.
 *
 * Every case runs against a real temporary directory, because the thing being
 * pinned is the absence (or presence) of a filesystem effect, not the shape of
 * a mock. Delete needs a temporary git repository with the file tracked, which
 * is the only state in which it would otherwise delete.
 *
 * The precedence cases at the end pin WHERE the guard sits: after each tool's
 * own validation and asynchronous preflight, at the effect boundary. A guard
 * hoisted to the top of `run` would answer "cancelled" for a call that never
 * became a mutation — and would hide a malformed call and a stale match from
 * the model.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolRunContext } from "@nathapp/nax-agent";
import { DEFAULT_TOOL_MAX_FILE_BYTES, deleteTool, editTool, scratchpadWriteTool, writeTool } from "@nathapp/nax-agent";
import { gitWithTimeout } from "@nathapp/nax-agent/internal";
import { cleanupTempDir, makeTempDir } from "#test/helpers/index";

const tempDirs: string[] = [];

function makeTestDir(prefix: string): string {
  const dir = makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) cleanupTempDir(dir);
});

/** The per-call signal of a turn that has already ended. */
function abortedSignal(): AbortSignal {
  const controller = new AbortController();
  controller.abort();
  return controller.signal;
}

/** A per-call signal that is present and live -- the signal-absent behaviour, plus a signal. */
function liveSignal(): AbortSignal {
  return new AbortController().signal;
}

function ctx(root: string, target: string, signal?: AbortSignal): ToolRunContext {
  return {
    root,
    resolvedPaths: [target],
    maxBytes: 10_000,
    maxFileBytes: DEFAULT_TOOL_MAX_FILE_BYTES,
    ...(signal !== undefined ? { signal } : {}),
  };
}

/**
 * A temporary git repository with two tracked files, so both halves of the
 * Delete ACs (aborted and live signal) run on a file Delete would otherwise
 * remove.
 */
async function makeTrackedRepo(): Promise<string> {
  const root = makeTestDir("nax-fs-abort-git-");
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "live.ts"), "export const live = 1;\n");
  writeFileSync(join(root, "src", "absent.ts"), "export const absent = 2;\n");
  await gitWithTimeout(["init", "-q", "."], root, 30_000);
  await gitWithTimeout(["config", "user.email", "t@example.com"], root, 30_000);
  await gitWithTimeout(["config", "user.name", "t"], root, 30_000);
  await gitWithTimeout(["add", "-A"], root, 30_000);
  await gitWithTimeout(["commit", "-q", "-m", "init"], root, 30_000);
  return root;
}

let root: string;

beforeEach(() => {
  root = makeTestDir("nax-fs-abort-");
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), "const before = 1;\n");
});

describe("US-002 Write: an aborted signal stops the write", () => {
  test("AC-1: returns the exact cancellation result", async () => {
    const target = join(root, "src", "new.ts");

    const res = await writeTool.run({ path: "src/new.ts", content: "x\n" }, ctx(root, target, abortedSignal()));

    expect(res).toEqual({
      content: "Write cancelled: the turn ended before the change was made",
      isError: true,
    });
  });

  test("AC-2: creates neither the target nor its missing parent directory", async () => {
    const target = join(root, "src", "deep", "nested", "w.ts");
    const missingParent = join(root, "src", "deep");
    expect(existsSync(missingParent)).toBe(false);

    const res = await writeTool.run(
      { path: "src/deep/nested/w.ts", content: "x\n" },
      ctx(root, target, abortedSignal()),
    );

    expect(res.isError).toBe(true);
    expect(existsSync(target)).toBe(false);
    expect(existsSync(missingParent)).toBe(false);
  });
});

describe("US-002 Edit: an aborted signal stops the replacement", () => {
  test("AC-3: returns the exact cancellation result", async () => {
    const target = join(root, "src", "a.ts");

    const res = await editTool.run(
      { path: "src/a.ts", old_string: "before", new_string: "after" },
      ctx(root, target, abortedSignal()),
    );

    expect(res).toEqual({
      content: "Edit cancelled: the turn ended before the change was made",
      isError: true,
    });
  });

  test("AC-4: leaves the file's bytes unchanged", async () => {
    const target = join(root, "src", "a.ts");
    const before = readFileSync(target, "utf8");

    await editTool.run(
      { path: "src/a.ts", old_string: "before", new_string: "after" },
      ctx(root, target, abortedSignal()),
    );

    expect(readFileSync(target, "utf8")).toBe(before);
  });
});

describe("US-002 Delete: an aborted signal stops the removal", () => {
  test("AC-5: returns the exact cancellation result", async () => {
    const repo = await makeTrackedRepo();
    const target = join(repo, "src", "live.ts");

    const res = await deleteTool.run({ path: "src/live.ts" }, ctx(repo, target, abortedSignal()));

    expect(res).toEqual({
      content: "Delete cancelled: the turn ended before the change was made",
      isError: true,
    });
  });

  test("AC-6: the tracked file still exists", async () => {
    const repo = await makeTrackedRepo();
    const target = join(repo, "src", "live.ts");

    await deleteTool.run({ path: "src/live.ts" }, ctx(repo, target, abortedSignal()));

    expect(existsSync(target)).toBe(true);
  });
});

describe("US-002 ScratchpadWrite: an aborted signal stops the write", () => {
  test("AC-7: returns the exact cancellation result", async () => {
    const target = join(root, ".nax", "scratchpad", "notes.md");

    const res = await scratchpadWriteTool.run(
      { path: "notes.md", content: "notes" },
      ctx(root, target, abortedSignal()),
    );

    expect(res).toEqual({
      content: "ScratchpadWrite cancelled: the turn ended before the change was made",
      isError: true,
    });
  });

  test("AC-8: creates neither the target nor its missing parent directory", async () => {
    const target = join(root, ".nax", "scratchpad", "notes.md");
    const missingParent = join(root, ".nax");
    expect(existsSync(missingParent)).toBe(false);

    const res = await scratchpadWriteTool.run(
      { path: "notes.md", content: "notes" },
      ctx(root, target, abortedSignal()),
    );

    expect(res.isError).toBe(true);
    expect(existsSync(target)).toBe(false);
    expect(existsSync(missingParent)).toBe(false);
  });
});

describe("US-002: a present, live signal changes nothing", () => {
  test("AC-9: Write still writes, as it does with no signal", async () => {
    const live = join(root, "src", "live.ts");
    const absent = join(root, "src", "absent.ts");

    const liveRes = await writeTool.run({ path: "src/live.ts", content: "written" }, ctx(root, live, liveSignal()));
    const absentRes = await writeTool.run({ path: "src/absent.ts", content: "written" }, ctx(root, absent));

    expect(liveRes.isError).toBeFalsy();
    expect(absentRes.isError).toBeFalsy();
    expect(readFileSync(live, "utf8")).toBe("written");
    expect(readFileSync(absent, "utf8")).toBe("written");
  });

  test("AC-10: Edit still replaces, as it does with no signal", async () => {
    const live = join(root, "src", "live-edit.ts");
    const absent = join(root, "src", "absent-edit.ts");
    writeFileSync(live, "before\n");
    writeFileSync(absent, "before\n");

    const liveRes = await editTool.run(
      { path: "src/live-edit.ts", old_string: "before", new_string: "after" },
      ctx(root, live, liveSignal()),
    );
    const absentRes = await editTool.run(
      { path: "src/absent-edit.ts", old_string: "before", new_string: "after" },
      ctx(root, absent),
    );

    expect(liveRes.isError).toBeFalsy();
    expect(absentRes.isError).toBeFalsy();
    expect(readFileSync(live, "utf8")).toBe("after\n");
    expect(readFileSync(absent, "utf8")).toBe("after\n");
  });

  test("AC-11: Delete still removes a tracked file, as it does with no signal", async () => {
    const repo = await makeTrackedRepo();
    const live = join(repo, "src", "live.ts");
    const absent = join(repo, "src", "absent.ts");

    const liveRes = await deleteTool.run({ path: "src/live.ts" }, ctx(repo, live, liveSignal()));
    const absentRes = await deleteTool.run({ path: "src/absent.ts" }, ctx(repo, absent));

    expect(liveRes.isError).toBeFalsy();
    expect(absentRes.isError).toBeFalsy();
    expect(existsSync(live)).toBe(false);
    expect(existsSync(absent)).toBe(false);
  });

  test("AC-12: ScratchpadWrite still writes, as it does with no signal", async () => {
    const live = join(root, ".nax", "scratchpad", "live.md");
    const absent = join(root, ".nax", "scratchpad", "absent.md");

    const liveRes = await scratchpadWriteTool.run({ path: "live.md", content: "notes" }, ctx(root, live, liveSignal()));
    const absentRes = await scratchpadWriteTool.run({ path: "absent.md", content: "notes" }, ctx(root, absent));

    expect(liveRes.isError).toBeFalsy();
    expect(absentRes.isError).toBeFalsy();
    expect(readFileSync(live, "utf8")).toBe("notes");
    expect(readFileSync(absent, "utf8")).toBe("notes");
  });
});

/**
 * Where the guard sits: at the effect boundary, after validation and after the
 * asynchronous preflight each tool already performs. An aborted signal never
 * turns a malformed call, a stale match or a missing file into "cancelled" --
 * those are facts about the call, not about the turn, and the model has to see
 * them to fix its next call.
 */
describe("US-002: cancellation does not pre-empt validation or preflight", () => {
  test("Write still refuses a non-string content", async () => {
    const target = join(root, "src", "new.ts");

    const res = await writeTool.run({ path: "src/new.ts", content: 42 }, ctx(root, target, abortedSignal()));

    expect(res).toEqual({ content: "content must be a string", isError: true });
  });

  test("Edit still reports an old_string that is not there", async () => {
    const target = join(root, "src", "a.ts");

    const res = await editTool.run(
      { path: "src/a.ts", old_string: "not-in-the-file", new_string: "after" },
      ctx(root, target, abortedSignal()),
    );

    expect(res).toEqual({
      content: `old_string not found in ${target}; the file may have changed`,
      isError: true,
    });
  });

  // The two ceilings are preflight as well: ScratchpadWrite's own limit (and
  // Write's, above) refuses on the content, not on the turn, and a refusal that
  // reported "cancelled" would leave the model believing the size was fine.
  test("ScratchpadWrite still refuses a content over the file ceiling", async () => {
    const target = join(root, ".nax", "scratchpad", "huge.md");

    const res = await scratchpadWriteTool.run(
      { path: "huge.md", content: "x".repeat(17) },
      { ...ctx(root, target, abortedSignal()), maxFileBytes: 16 },
    );

    expect(res).toEqual({ content: "content is 17 bytes, which exceeds the 16-byte file ceiling", isError: true });
    expect(existsSync(target)).toBe(false);
  });

  test("Delete still reports a path that does not exist", async () => {
    const target = join(root, "src", "gone.ts");

    const res = await deleteTool.run({ path: "src/gone.ts" }, ctx(root, target, abortedSignal()));

    expect(res).toEqual({ content: '"src/gone.ts" does not exist', isError: true });
  });
});
