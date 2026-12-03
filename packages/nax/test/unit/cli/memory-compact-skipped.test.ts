/**
 * US-004 — `nax memory compact` reports skipped lines and an unreadable reply.
 */
import { describe, expect, test } from "bun:test";
import { assertDefined, makeFakeMemoryHost, makeNaxConfig } from "@test/helpers";
import { type MemoryCompactCliDeps, memoryCompactCommand } from "@/cli";
import type { MemoryCompactDroppedMerge, MemoryCompactOutcome, MemoryCompactPreview } from "@/memory";

const HOST = makeFakeMemoryHost("handed to the stubbed compaction");
const ERROR_LINE = "Error: the compaction model's reply held no RETIRE, MERGE or NONE line; nothing was changed";

type Skipped = NonNullable<MemoryCompactPreview["skipped"]>;
const ZZ: Skipped[number] = { line: 3, text: "RETIRE zz | x", reason: '"zz" is not a candidate note' };
const ZZ2: Skipped[number] = { line: 4, text: "MERGE a", reason: "no arrow" };
const BOOM: MemoryCompactDroppedMerge = { from: ["b", "c"], into: "bc", reason: "failed: boom" };

function previewWith(extra: Partial<MemoryCompactPreview>): MemoryCompactPreview {
  return { plan: { retire: [], merge: [] }, dropped: [], fillBefore: 0.9, notesBefore: 10, notesAfter: 8, ...extra };
}

function applied(preview: MemoryCompactPreview): MemoryCompactOutcome {
  return {
    kind: "applied",
    preview,
    result: { id: "ID-1", retired: ["a"], merged: [{ from: ["b", "c"], into: "bc" }], notesBefore: 10, notesAfter: 8 },
    fillAfter: 0.5,
  };
}

async function run(outcome: MemoryCompactOutcome, opts: { json?: boolean; dryRun?: boolean } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const deps: MemoryCompactCliDeps = {
    log: (m) => out.push(m),
    logErr: (m) => err.push(m),
    exit: () => {},
    findProjectDir: () => null,
    loadConfig: async () => makeNaxConfig({ name: "my-repo", memory: { indexBytes: 1000 } }),
    createMemoryHost: async () => HOST,
    readFile: async () => "",
    isTTY: () => true,
    confirm: async () => true,
    compactProjectMemory: async () => outcome,
  };
  const code = await memoryCompactCommand({ dir: "/repo/my-repo", yes: true, ...opts }, deps);
  return { out, err, code };
}

describe("nax memory compact — unreadable reply", () => {
  test("AC-1/AC-2: reply excerpt follows the error line and exit is 1", async () => {
    const r = await run({ kind: "unparseable", reply: "  I  cannot\nhelp" });
    expect(r.err).toEqual([ERROR_LINE, "  reply began: I cannot help"]);
    expect(r.code).toBe(1);
  });

  test("AC-3/AC-4: no reply writes only the error line and exits 1", async () => {
    const r = await run({ kind: "unparseable" });
    expect(r.err).toEqual([ERROR_LINE]);
    expect(r.code).toBe(1);
  });

  test("AC-5: a 300-character reply is cut to 200 plus ellipsis", async () => {
    const r = await run({ kind: "unparseable", reply: "x".repeat(300) });
    expect(r.err[1]).toBe(`  reply began: ${"x".repeat(200)}...`);
  });

  test.each([
    { label: "at the limit", reply: `${"x".repeat(199)}\u001b`, excerpt: `${"x".repeat(199)}\\x1b` },
    {
      label: "beyond the limit",
      reply: `${"x".repeat(199)}\u001bdiscarded`,
      excerpt: `${"x".repeat(199)}\\x1b...`,
    },
    {
      label: "before the limit",
      reply: `${"x".repeat(198)}\u001bydiscarded`,
      excerpt: `${"x".repeat(198)}\\x1by...`,
    },
  ])("an escaped control $label counts as one normalized reply character", async ({ reply, excerpt }) => {
    const r = await run({ kind: "unparseable", reply: `  \n${reply}\n  ` });
    expect(r.err).toEqual([ERROR_LINE, `  reply began: ${excerpt}`]);
    expect(r.code).toBe(1);
  });

  test("AC-6/AC-7: --json carries the reply and exits 1", async () => {
    const r = await run({ kind: "unparseable", reply: "I cannot help" }, { json: true });
    expect(r.out).toHaveLength(1);
    const doc = r.out[0];
    assertDefined(doc, "document");
    expect(JSON.parse(doc)).toEqual({ outcome: "unparseable", reply: "I cannot help" });
    expect(r.code).toBe(1);
  });
});

describe("nax memory compact — skipped lines", () => {
  test("AC-8: --dry-run --json carries preview.skipped", async () => {
    const r = await run({ kind: "dry-run", preview: previewWith({ skipped: [ZZ] }) }, { json: true, dryRun: true });
    expect(r.out).toHaveLength(1);
    const doc = r.out[0];
    assertDefined(doc, "document");
    expect(JSON.parse(doc).preview.skipped).toEqual([ZZ]);
  });

  test("AC-9: the plan prints the skipped line immediately before Notes:", async () => {
    const r = await run({ kind: "dry-run", preview: previewWith({ skipped: [ZZ] }) }, { dryRun: true });
    const notes = r.out.findIndex((l) => l.startsWith("Notes:"));
    expect(notes).toBeGreaterThan(0);
    expect(r.out[notes - 1]).toBe('  skipped line 3: RETIRE zz | x - "zz" is not a candidate note');
  });

  test("skipped text and reason have terminal control characters escaped", async () => {
    const bad = { line: 5, text: "RETIRE \u001b[2J x", reason: "bad \u0007 bell" };
    const r = await run({ kind: "dry-run", preview: previewWith({ skipped: [bad] }) }, { dryRun: true });
    const all = r.out.join("\n");
    expect(all).not.toContain("\u001b");
    expect(all).not.toContain("\u0007");
    expect(all).toContain("\\x1b[2J");
  });

  test("an unreadable-reply excerpt has control characters escaped", async () => {
    const r = await run({ kind: "unparseable", reply: "hi \u001b[31m" });
    expect(r.err[1]).toBe("  reply began: hi \\x1b[31m");
  });

  test("AC-10: applied prints the unreadable count right after the compacted line", async () => {
    const r = await run(applied(previewWith({ skipped: [ZZ, ZZ2] })));
    expect(r.out[0]?.startsWith("Compacted memory:")).toBe(true);
    expect(r.out[1]).toBe("Skipped 2 unreadable line(s)");
  });

  test("AC-11: the unreadable line follows the merge line", async () => {
    const r = await run(applied(previewWith({ dropped: [BOOM], skipped: [ZZ] })));
    expect(r.out[1]).toBe("Skipped 1 merge(s): bc (failed: boom)");
    expect(r.out[2]).toBe("Skipped 1 unreadable line(s)");
  });

  test("AC-12: a preview with no skipped key prints no unreadable line", async () => {
    const r = await run(applied(previewWith({})));
    expect(r.out.some((l) => l.includes("unreadable line"))).toBe(false);
  });
});
