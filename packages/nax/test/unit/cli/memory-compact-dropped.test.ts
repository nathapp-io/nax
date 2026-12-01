/**
 * US-005 — `nax memory compact` reports truncation and dropped merges. `compactProjectMemory`
 * is stubbed with each outcome; channels, exit codes and exact lines are asserted.
 */
import { describe, expect, test } from "bun:test";
import { assertDefined, makeFakeMemoryHost, makeNaxConfig } from "@test/helpers";
import { type MemoryCompactCliDeps, memoryCompactCommand } from "@/cli";
import type { MemoryCompactDroppedMerge, MemoryCompactOutcome, MemoryCompactPreview } from "@/memory";

const HOST = makeFakeMemoryHost("handed to the stubbed compaction");

function previewWith(dropped: readonly MemoryCompactDroppedMerge[]): MemoryCompactPreview {
  return { plan: { retire: [], merge: [] }, dropped, fillBefore: 0.9, notesBefore: 10, notesAfter: 8 };
}

function applied(dropped: readonly MemoryCompactDroppedMerge[], fillAfter = 0.5): MemoryCompactOutcome {
  return {
    kind: "applied",
    preview: previewWith(dropped),
    result: { id: "ID-1", retired: ["a"], merged: [{ from: ["b", "c"], into: "bc" }], notesBefore: 10, notesAfter: 8 },
    fillAfter,
  };
}

const BOOM: MemoryCompactDroppedMerge = { from: ["b", "c"], into: "bc", reason: "failed: boom" };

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

describe("nax memory compact — truncation and dropped merges", () => {
  test("AC-1: truncated writes the output-limit error to stderr and exits 1", async () => {
    const r = await run({ kind: "truncated" });
    expect(r.err).toEqual(["Error: the compaction model's reply stopped at its output limit; nothing was changed"]);
    expect(r.out).toEqual([]);
    expect(r.code).toBe(1);
  });

  test("AC-2: merges-failed writes the header and one line per dropped merge to stderr", async () => {
    const r = await run({ kind: "merges-failed", dropped: [BOOM] });
    expect(r.err).toEqual([
      "Error: no merge of the compaction plan could be written; nothing was changed",
      "  - bc: failed: boom",
    ]);
    expect(r.code).toBe(1);
  });

  test("AC-3: --json prints one merges-failed document with dropped and exits 1", async () => {
    const r = await run({ kind: "merges-failed", dropped: [BOOM] }, { json: true });
    expect(r.out).toHaveLength(1);
    const line = r.out[0];
    assertDefined(line, "document");
    expect(JSON.parse(line)).toEqual({ outcome: "merges-failed", dropped: [BOOM] });
    expect(r.code).toBe(1);
  });

  test("AC-4: --dry-run prints the skipped merge line after the merge lines", async () => {
    const preview: MemoryCompactPreview = {
      ...previewWith([BOOM]),
      plan: {
        retire: [],
        merge: [{ from: ["x", "y"], into: { slug: "xy", type: "project", description: "d", body: "b" } }],
      },
    };
    const r = await run({ kind: "dry-run", preview }, { dryRun: true });
    const merge = r.out.indexOf("  merge x, y -> xy");
    expect(merge).toBeGreaterThan(0);
    expect(r.out[merge + 1]).toBe("  skipped merge b, c -> bc - failed: boom");
  });

  test("AC-5: applied prints the Skipped line immediately after the compacted line", async () => {
    const r = await run(applied([BOOM]));
    const compacted = r.out.findIndex((line) => line.startsWith("Compacted memory:"));
    expect(compacted).toBe(0);
    expect(r.out[1]).toBe("Skipped 1 merge(s): bc (failed: boom)");
    expect(r.code).toBe(0);
  });

  test("B1: a dropped merge with fill above threshold does not claim the rest is ineligible", async () => {
    const dropped = [{ from: ["a", "b"], into: "m", reason: "bad" }];
    const r = await run(applied(dropped, 0.8));
    expect(r.out.some((l) => l.startsWith("Skipped 1 merge(s)"))).toBe(true);
    expect(r.out.some((l) => l.includes("Still at 80%") && l.includes("retry"))).toBe(true);
    expect(r.out.some((l) => l.includes("not compaction candidates"))).toBe(false);
  });

  test("AC-6: a reason's line break collapses to one space", async () => {
    const r = await run({
      kind: "merges-failed",
      dropped: [{ from: ["b", "c"], into: "bc", reason: "failed: a\nb" }],
    });
    expect(r.err).toContain("  - bc: failed: a b");
  });

  test("AC-7: applied with nothing dropped prints no Skipped line", async () => {
    const r = await run(applied([]));
    expect(r.out.filter((line) => line.startsWith("Skipped"))).toEqual([]);
  });
});
