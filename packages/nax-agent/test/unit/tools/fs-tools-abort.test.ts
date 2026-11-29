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

/**
 * A live, non-aborted signal that counts every read of `aborted`.
 *
 * The parity ACs (AC-9..AC-12) say a present, live signal must change nothing --
 * but "changes nothing" is also what an implementation that never looks at the
 * signal does, so the write alone cannot tell a consulted signal from an
 * ignored one. The read count is that difference, and it is the only
 * observable one available: any OTHER difference in behaviour between a live
 * signal and an absent one is exactly what those ACs forbid. The own getter
 * shadows `AbortSignal.prototype.aborted` without changing its value, so the
 * tool still sees an ordinary live signal.
 */
function countingSignal(): { readonly signal: AbortSignal; readonly reads: () => number } {
  const controller = new AbortController();
  let reads = 0;
  Object.defineProperty(controller.signal, "aborted", {
    configurable: true,
    get() {
      reads += 1;
      return false;
    },
  });
  return { signal: controller.signal, reads: () => reads };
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
 * A temporary git repository with the three tracked files the Delete ACs use:
 * one deleted under a live signal, one with no signal at all, and one that a
 * live signal must leave in place once its turn is over.
 */
async function makeTrackedRepo(): Promise<string> {
  const root = makeTestDir("nax-fs-abort-git-");
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "live.ts"), "export const live = 1;\n");
  writeFileSync(join(root, "src", "absent.ts"), "export const absent = 2;\n");
  writeFileSync(join(root, "src", "cancelled.ts"), "export const cancelled = 3;\n");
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
    const cancelled = join(root, "src", "cancelled.ts");
    const counted = countingSignal();
    // The counter starts at zero, so a read below can only come from the tool.
    expect(counted.reads()).toBe(0);

    const liveRes = await writeTool.run({ path: "src/live.ts", content: "written" }, ctx(root, live, counted.signal));
    const absentRes = await writeTool.run({ path: "src/absent.ts", content: "written" }, ctx(root, absent));
    const cancelledRes = await writeTool.run(
      { path: "src/cancelled.ts", content: "written" },
      ctx(root, cancelled, abortedSignal()),
    );

    expect(liveRes.isError).toBeFalsy();
    expect(absentRes.isError).toBeFalsy();
    expect(readFileSync(live, "utf8")).toBe("written");
    expect(readFileSync(absent, "utf8")).toBe("written");
    // The live signal was CONSULTED, not ignored: an implementation that never
    // reads `aborted` records no read here.
    expect(counted.reads()).toBeGreaterThan(0);
    // Same input, turn already over: refused with no effect. This contrast is
    // why the test fails against code with no guard at all.
    expect(cancelledRes.isError).toBe(true);
    expect(existsSync(cancelled)).toBe(false);
  });

  test("AC-10: Edit still replaces, as it does with no signal", async () => {
    const live = join(root, "src", "live-edit.ts");
    const absent = join(root, "src", "absent-edit.ts");
    const cancelled = join(root, "src", "cancelled-edit.ts");
    for (const file of [live, absent, cancelled]) writeFileSync(file, "before\n");
    const counted = countingSignal();
    expect(counted.reads()).toBe(0);

    const liveRes = await editTool.run(
      { path: "src/live-edit.ts", old_string: "before", new_string: "after" },
      ctx(root, live, counted.signal),
    );
    const absentRes = await editTool.run(
      { path: "src/absent-edit.ts", old_string: "before", new_string: "after" },
      ctx(root, absent),
    );
    const cancelledRes = await editTool.run(
      { path: "src/cancelled-edit.ts", old_string: "before", new_string: "after" },
      ctx(root, cancelled, abortedSignal()),
    );

    expect(liveRes.isError).toBeFalsy();
    expect(absentRes.isError).toBeFalsy();
    expect(readFileSync(live, "utf8")).toBe("after\n");
    expect(readFileSync(absent, "utf8")).toBe("after\n");
    expect(counted.reads()).toBeGreaterThan(0);
    expect(cancelledRes.isError).toBe(true);
    expect(readFileSync(cancelled, "utf8")).toBe("before\n");
  });

  test("AC-11: Delete still removes a tracked file, as it does with no signal", async () => {
    const repo = await makeTrackedRepo();
    const live = join(repo, "src", "live.ts");
    const absent = join(repo, "src", "absent.ts");
    const cancelled = join(repo, "src", "cancelled.ts");
    const counted = countingSignal();
    expect(counted.reads()).toBe(0);

    const liveRes = await deleteTool.run({ path: "src/live.ts" }, ctx(repo, live, counted.signal));
    const absentRes = await deleteTool.run({ path: "src/absent.ts" }, ctx(repo, absent));
    const cancelledRes = await deleteTool.run({ path: "src/cancelled.ts" }, ctx(repo, cancelled, abortedSignal()));

    expect(liveRes.isError).toBeFalsy();
    expect(absentRes.isError).toBeFalsy();
    expect(existsSync(live)).toBe(false);
    expect(existsSync(absent)).toBe(false);
    expect(counted.reads()).toBeGreaterThan(0);
    expect(cancelledRes.isError).toBe(true);
    expect(existsSync(cancelled)).toBe(true);
  });

  test("AC-12: ScratchpadWrite still writes, as it does with no signal", async () => {
    const live = join(root, ".nax", "scratchpad", "live.md");
    const absent = join(root, ".nax", "scratchpad", "absent.md");
    const cancelled = join(root, ".nax", "scratchpad", "cancelled.md");
    const counted = countingSignal();
    expect(counted.reads()).toBe(0);

    const liveRes = await scratchpadWriteTool.run(
      { path: "live.md", content: "notes" },
      ctx(root, live, counted.signal),
    );
    const absentRes = await scratchpadWriteTool.run({ path: "absent.md", content: "notes" }, ctx(root, absent));
    const cancelledRes = await scratchpadWriteTool.run(
      { path: "cancelled.md", content: "notes" },
      ctx(root, cancelled, abortedSignal()),
    );

    expect(liveRes.isError).toBeFalsy();
    expect(absentRes.isError).toBeFalsy();
    expect(readFileSync(live, "utf8")).toBe("notes");
    expect(readFileSync(absent, "utf8")).toBe("notes");
    expect(counted.reads()).toBeGreaterThan(0);
    expect(cancelledRes.isError).toBe(true);
    expect(existsSync(cancelled)).toBe(false);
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
