/**
 * US-004 — the spill writer never writes through a link.
 *
 * `writeSpill` creates `.nax/scratchpad/spill` and writes one file into it. A
 * link anywhere on that path used to be followed: a linked spill folder sent
 * the write outside the root, a linked scratchpad let the writer create a
 * `spill` folder in someone else's directory, and a link at the file's own name
 * made a tool result overwrite a file the session never named. The writer now
 * refuses each of them the way any failed spill is handled — one warning,
 * `undefined`, and the model still gets the truncated result with no path in
 * its marker.
 *
 * Every check here runs against a real folder with the default `_spillDeps`:
 * the link and FIFO refusals come from the filesystem itself (the folder check
 * and `O_NOFOLLOW` / `O_NONBLOCK`), so a stub would prove nothing about them.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyModelTruncationPolicy, writeSpill } from "#src/tools/spill";
import { cleanupTempDir, makeTempDir, withTimeout, withWarnSpy } from "#test/helpers/index";

/** Model-facing byte ceiling these tests shape against. */
const MAX_BYTES = 4_096;

const hasMkfifo = Bun.which("mkfifo") !== null;

/** The confined root the writer is given, and a real folder outside it. */
let root: string;
let outside: string;
/** Extra temp folders a test made, cleaned up after it. */
const extraDirs: string[] = [];

beforeEach(() => {
  root = makeTempDir("nax-spill-redirect-");
  outside = makeTempDir("nax-spill-outside-");
});

afterEach(() => {
  while (extraDirs.length > 0) {
    const dir = extraDirs.pop();
    if (dir !== undefined) cleanupTempDir(dir);
  }
  cleanupTempDir(root);
  cleanupTempDir(outside);
});

/** The spill folder a healthy root would hold. */
function spillDir(): string {
  return join(root, ".nax", "scratchpad", "spill");
}

/** Make `.nax/scratchpad/spill` a link to a folder outside the root. */
function linkSpillToOutside(): void {
  mkdirSync(join(root, ".nax", "scratchpad"), { recursive: true });
  symlinkSync(outside, spillDir());
}

/** Make `.nax/scratchpad` a link to a folder outside the root. */
function linkScratchpadToOutside(): void {
  mkdirSync(join(root, ".nax"), { recursive: true });
  symlinkSync(outside, join(root, ".nax", "scratchpad"));
}

describe("writeSpill refuses a linked spill folder", () => {
  test("AC-1: writeSpill returns undefined when .nax/scratchpad/spill links outside the root", async () => {
    linkSpillToOutside();
    const relative = await writeSpill({ root, toolName: "Read", callId: "c1", body: "spilled body" });
    expect(relative).toBeUndefined();
  });

  test("AC-2: the outside folder is still empty after writeSpill", async () => {
    linkSpillToOutside();
    await writeSpill({ root, toolName: "Read", callId: "c2", body: "spilled body" });
    expect(readdirSync(outside)).toEqual([]);
  });

  test("AC-3: writeSpill returns undefined and creates no spill folder when .nax/scratchpad links outside", async () => {
    linkScratchpadToOutside();
    const relative = await writeSpill({ root, toolName: "Read", callId: "c3", body: "spilled body" });
    expect(relative).toBeUndefined();
    expect(existsSync(join(outside, "spill"))).toBe(false);
    expect(readdirSync(outside)).toEqual([]);
  });
});

describe("writeSpill refuses a link or FIFO at the spill file's own name", () => {
  test("AC-4: a link at the file name returns undefined and the linked file keeps its content", async () => {
    mkdirSync(spillDir(), { recursive: true });
    const precious = join(outside, "precious.txt");
    writeFileSync(precious, "keep me");
    symlinkSync(precious, join(spillDir(), "Read-c4.txt"));

    const relative = await writeSpill({ root, toolName: "Read", callId: "c4", body: "overwritten body" });

    expect(relative).toBeUndefined();
    expect(readFileSync(precious, "utf8")).toBe("keep me");
  });

  test.skipIf(!hasMkfifo)("AC-5: a FIFO with no reader returns undefined instead of waiting", async () => {
    mkdirSync(spillDir(), { recursive: true });
    const fifo = join(spillDir(), "Read-c5.txt");
    const made = spawnSync("mkfifo", [fifo]);
    expect(made.status).toBe(0);

    const relative = await withTimeout(
      writeSpill({ root, toolName: "Read", callId: "c5", body: "spilled body" }),
      2_000,
      "writeSpill on a FIFO with no reader",
    );

    expect(relative).toBeUndefined();
  });
});

describe("writeSpill on a root that is not redirected", () => {
  test("AC-6: a refused spill folder logs exactly one warning under stage 'tools' naming the tool", async () => {
    linkSpillToOutside();
    await withWarnSpy(async (warnSpy) => {
      const relative = await writeSpill({ root, toolName: "Bash", callId: "c6", body: "spilled body" });
      expect(relative).toBeUndefined();

      const calls = warnSpy.mock.calls;
      expect(calls).toHaveLength(1);
      expect(calls[0]?.[0]).toBe("tools");
      expect(calls[0]?.[2]?.tool).toBe("Bash");
    });
  });

  test("AC-7: a root with no .nax folder creates the spill file and returns spill/<toolName>-<callId>.txt", async () => {
    expect(existsSync(join(root, ".nax"))).toBe(false);

    const relative = await writeSpill({ root, toolName: "Read", callId: "c7", body: "no links here" });

    expect(relative).toBe("spill/Read-c7.txt");
    expect(readFileSync(join(spillDir(), "Read-c7.txt"), "utf8")).toBe("no links here");
  });

  test("AC-8: writeSpill succeeds when the root is given through a link to the real root", async () => {
    const base = makeTempDir("nax-spill-linked-root-");
    extraDirs.push(base);
    const realRoot = join(base, "real");
    mkdirSync(realRoot);
    const linkRoot = join(base, "link");
    symlinkSync(realRoot, linkRoot);

    const relative = await writeSpill({ root: linkRoot, toolName: "Read", callId: "c8", body: "through the link" });

    expect(relative).toBe("spill/Read-c8.txt");
    expect(readFileSync(join(realRoot, ".nax", "scratchpad", "spill", "Read-c8.txt"), "utf8")).toBe("through the link");
  });

  test("AC-9: a second writeSpill with the same tool name and call id replaces the first body", async () => {
    expect(await writeSpill({ root, toolName: "Grep", callId: "c9", body: "first body" })).toBe("spill/Grep-c9.txt");
    expect(await writeSpill({ root, toolName: "Grep", callId: "c9", body: "second body" })).toBe("spill/Grep-c9.txt");
    expect(readFileSync(join(spillDir(), "Grep-c9.txt"), "utf8")).toBe("second body");
  });
});

describe("applyModelTruncationPolicy fails open on a redirected spill folder", () => {
  test("AC-10: the truncated body is still returned and its marker names no path", async () => {
    linkSpillToOutside();
    const body = `head-line\n${"x".repeat(MAX_BYTES + 100)}`;

    const content = await applyModelTruncationPolicy(body, {
      toolName: "Read",
      callId: "c10",
      root,
      maxBytes: MAX_BYTES,
    });

    expect(Buffer.byteLength(content, "utf8")).toBeLessThanOrEqual(MAX_BYTES);
    // The path-free marker shape, exactly: a marker that names no file.
    expect(content.split("\n").pop() ?? "").toMatch(/^\.\.\. \[truncated: showing \d+ of \d+ bytes\]$/);
    expect(content).not.toContain(".nax/scratchpad/spill/");
    expect(content).not.toContain("spill/Read-c10.txt");
    expect(readdirSync(outside)).toEqual([]);
  });
});
