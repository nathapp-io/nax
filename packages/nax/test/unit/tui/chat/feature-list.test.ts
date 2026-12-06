/**
 * US-004: the repository's features as the feature picker lists them. One row per feature
 * directory holding a `spec.md`, newest spec first and ties by name; a feature whose spec time
 * cannot be read keeps its row, sorts last and carries no timestamp. A missing feature tree is
 * an empty list, any other failed scan is the caller's error.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertDefined, withTempDir } from "@test/helpers";
import { _featureListDeps, listFeatures, MAX_FEATURE_PICKER_ROWS } from "@/tui/chat/feature-list";

const ROOT = "/repo";
const HOUR_MS = 3_600_000;

const ORIGINAL_SPEC_DIRS = _featureListDeps.specDirs;
const ORIGINAL_LAST_MODIFIED = _featureListDeps.lastModified;
const ORIGINAL_EXISTS = _featureListDeps.exists;

afterEach(() => {
  _featureListDeps.specDirs = ORIGINAL_SPEC_DIRS;
  _featureListDeps.lastModified = ORIGINAL_LAST_MODIFIED;
  _featureListDeps.exists = ORIGINAL_EXISTS;
});

/** The feature a `<features>/<name>/<file>` path belongs to. */
function featureNameOf(path: string): string {
  return path.split("/").at(-2) ?? "";
}

interface StubOptions {
  /** The directory names `specDirs` reports. */
  readonly names: readonly string[];
  /** Modification time per feature name; a name left out has a spec time that cannot be read. */
  readonly modifiedMs?: Readonly<Record<string, number>>;
  /** The feature names whose `prd.json` exists. */
  readonly prds?: readonly string[];
}

/** The three reads `listFeatures` makes, keyed by feature name so a case names features, not paths. */
function stub({ names, modifiedMs = {}, prds = [] }: StubOptions): void {
  _featureListDeps.specDirs = async () => names;
  _featureListDeps.lastModified = async (path) => modifiedMs[featureNameOf(path)];
  _featureListDeps.exists = async (path) => prds.includes(featureNameOf(path));
}

/** An error the way Node's fs reports one: the `code` is what callers branch on. */
function fsError(code: string): Error {
  return Object.assign(new Error(`${code}: simulated`), { code });
}

describe("listFeatures ordering", () => {
  test("AC-3 AC-5 orders rows by their spec's modification time, newest first", async () => {
    const base = Date.parse("2026-05-01T12:00:00.000Z");
    stub({
      names: ["old", "new", "mid"],
      modifiedMs: { old: base - 2 * HOUR_MS, mid: base - HOUR_MS, new: base },
    });
    const rows = await listFeatures(ROOT);
    expect(rows.map((row) => row.name)).toEqual(["new", "mid", "old"]);
    expect(rows[0]).toEqual({
      name: "new",
      specModifiedAt: new Date(base).toISOString(),
      hasPrd: false,
    });
  });

  test("AC-9 orders two features sharing a modification time by name ascending", async () => {
    const at = Date.parse("2026-05-01T12:00:00.000Z");
    stub({ names: ["zulu", "alpha"], modifiedMs: { zulu: at, alpha: at } });
    expect((await listFeatures(ROOT)).map((row) => row.name)).toEqual(["alpha", "zulu"]);
  });

  test("AC-8 puts a feature whose spec time cannot be read after every timed row, with no timestamp", async () => {
    const at = Date.parse("2026-05-01T12:00:00.000Z");
    stub({ names: ["unreadable", "alpha", "zeta"], modifiedMs: { alpha: at - HOUR_MS, zeta: at } });
    const rows = await listFeatures(ROOT);
    expect(rows.map((row) => row.name)).toEqual(["zeta", "alpha", "unreadable"]);
    expect(rows[2]?.specModifiedAt).toBe("");
  });
});

describe("listFeatures rows", () => {
  test("AC-4 sets hasPrd from whether the feature's prd.json exists", async () => {
    const at = Date.parse("2026-05-01T12:00:00.000Z");
    stub({ names: ["with-prd", "spec-only"], modifiedMs: { "with-prd": at, "spec-only": at }, prds: ["with-prd"] });
    const rows = await listFeatures(ROOT);
    expect(rows.map((row) => [row.name, row.hasPrd])).toEqual([
      ["spec-only", false],
      ["with-prd", true],
    ]);
  });

  test("AC-6 skips a directory name that featureDir rejects", async () => {
    const at = Date.parse("2026-05-01T12:00:00.000Z");
    stub({ names: [".stray", "real"], modifiedMs: { ".stray": at, real: at } });
    expect((await listFeatures(ROOT)).map((row) => row.name)).toEqual(["real"]);
  });
});

describe("listFeatures scans", () => {
  test("AC-7 returns no rows when the scan reports no directories", async () => {
    stub({ names: [] });
    expect(await listFeatures(ROOT)).toEqual([]);
  });

  test("AC-7 returns no rows when the scan rejects with ENOENT", async () => {
    _featureListDeps.specDirs = async () => {
      throw fsError("ENOENT");
    };
    expect(await listFeatures(ROOT)).toEqual([]);
  });

  test("AC-10 rejects when the scan rejects with EACCES", async () => {
    _featureListDeps.specDirs = async () => {
      throw fsError("EACCES");
    };
    await expect(listFeatures(ROOT)).rejects.toThrow("EACCES");
  });

  test("the default scan's ENOENT for a missing feature tree resolves no rows", async () => {
    const missing = join(tmpdir(), `nax-us004-missing-${crypto.randomUUID()}`);
    expect(await listFeatures(missing)).toEqual([]);
  });
});

describe("the default reads", () => {
  const AT = Date.parse("2026-05-01T12:00:00.000Z");

  /**
   * A repo with a real feature tree: `fresh` holds a spec and a prd, `aged` holds only a spec
   * and is older, and `draft` holds neither a spec nor a prd. The spec times are set explicitly
   * so the ordering is the fixture's, not the filesystem's write order.
   */
  async function writeFeatureTree(root: string): Promise<void> {
    const features = join(root, ".nax", "features");
    await Bun.write(join(features, "aged", "spec.md"), "# aged\n");
    await Bun.write(join(features, "fresh", "spec.md"), "# fresh\n");
    await Bun.write(join(features, "fresh", "prd.json"), "{}\n");
    await Bun.write(join(features, "draft", "notes.md"), "# no spec here\n");
    await utimes(join(features, "aged", "spec.md"), new Date(AT), new Date(AT));
    await utimes(join(features, "fresh", "spec.md"), new Date(AT + 3 * HOUR_MS), new Date(AT + 3 * HOUR_MS));
  }

  test("the default scan finds each spec.md, newest first, and reads its time and prd", async () => {
    await withTempDir(async (root) => {
      await writeFeatureTree(root);
      const rows = await listFeatures(root);
      expect(rows.map((row) => row.name)).toEqual(["fresh", "aged"]);
      expect(rows.map((row) => row.hasPrd)).toEqual([true, false]);
      const times = rows.map((row) => Date.parse(row.specModifiedAt));
      expect(times.every((time) => Number.isFinite(time))).toBe(true);
      const freshMs = times[0];
      const agedMs = times[1];
      assertDefined(freshMs, "fresh's spec time");
      assertDefined(agedMs, "aged's spec time");
      expect(freshMs).toBeGreaterThan(agedMs);
    });
  });

  test("the default lastModified resolves undefined for a spec that cannot be read", async () => {
    await withTempDir(async (root) => {
      expect(await _featureListDeps.lastModified(join(root, "gone", "spec.md"))).toBeUndefined();
    });
  });

  test("the default exists is true for a prd that is there and false for one that is not", async () => {
    await withTempDir(async (root) => {
      await Bun.write(join(root, "prd.json"), "{}\n");
      expect(await _featureListDeps.exists(join(root, "prd.json"))).toBe(true);
      expect(await _featureListDeps.exists(join(root, "gone", "prd.json"))).toBe(false);
    });
  });
});

describe("MAX_FEATURE_PICKER_ROWS", () => {
  test("AC-17 caps the picker's rows at 30", () => {
    expect(MAX_FEATURE_PICKER_ROWS).toBe(30);
  });
});
