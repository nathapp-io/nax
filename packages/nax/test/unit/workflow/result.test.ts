import { afterEach, describe, expect, test } from "bun:test";
import { lstat, mkdir, symlink, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { cleanupTempDir, makeTempDir, withDepsRestore } from "@test/helpers";
import { newFeatureRecord } from "@/workflow/feature-record";
import {
  loadPriorStoryRecord,
  newStoryRecord,
  readResult,
  runDirsNewestFirst,
  upsertFeatureRecord,
  upsertStoryRecord,
  writePreflightTokens,
} from "@/workflow/result";
import { _resultRecoveryDeps } from "@/workflow/result-recovery";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.map(cleanupTempDir));
  dirs.length = 0;
});
const header = (runId: string) => ({ runId, feature: "feat-a" });

/**
 * A run directory inside its OWN feature directory — the layout production uses
 * (`<featureDir>/<runId>`), which is what the handoff lock and the recovery scan
 * key on: `withResultLock` locks `dirname(runDir)` and `restorePendingResults`
 * readdirs it and lstats every entry, on EVERY write.
 *
 * A bare temp directory as the run dir therefore put the lock at
 * `<os.tmpdir()>/.handoff.lock` — one lock shared by every parallel test worker
 * — and made each write scan the whole OS temp directory (measured: 5 upserts
 * 340 ms beside a 2,000-entry parent against 3.5 ms nested). Under the parallel
 * unit run that serialisation blew the 5 s per-test budget and killed the test
 * (F2).
 */
async function makeRunDir(runName = "run-1"): Promise<string> {
  const feature = makeTempDir("wf-feature-");
  dirs.push(feature);
  const run = join(feature, runName);
  await mkdir(run, { recursive: true });
  return run;
}

describe("workflow result.json", () => {
  withDepsRestore(_resultRecoveryDeps, ["readdir"]);

  test("upsert creates, then replaces one story without touching others", async () => {
    const run = await makeRunDir();
    const a = newStoryRecord("US-001", 5, "2026-10-12T00:00:00.000Z");
    const b = newStoryRecord("US-002", 5, "2026-10-12T00:00:00.000Z");
    await upsertStoryRecord(run, header("run-1"), a);
    await upsertStoryRecord(run, header("run-1"), b);
    await upsertStoryRecord(run, header("run-1"), { ...a, round: 2, phase: "fix" });
    const file = await readResult(run);
    expect(file?.schemaVersion).toBe(1);
    expect(file?.stories["US-001"]?.round).toBe(2);
    expect(file?.stories["US-002"]?.phase).toBe("implement");
  });

  test("readResult returns null for a missing or corrupt file", async () => {
    const run = await makeRunDir();
    expect(await readResult(run)).toBeNull();
    await Bun.write(join(run, "result.json"), "{not json");
    expect(await readResult(run)).toBeNull();
  });

  test("a write never publishes through a link left at the old staging name (B3)", async () => {
    const runDir = await makeRunDir();
    const outside = join(runDir, "outside.json");
    await Bun.write(outside, "untouched\n");
    // The predictable staging name the writer used: a link there must neither receive the payload nor
    // become result.json.
    await symlink(outside, join(runDir, "result.json.tmp"));

    await upsertStoryRecord(runDir, header("run-1"), newStoryRecord("US-001", 5, "t"));

    expect(await Bun.file(outside).text()).toBe("untouched\n");
    expect((await lstat(join(runDir, "result.json"))).isFile()).toBe(true);
    expect((await readResult(runDir))?.stories["US-001"]?.storyId).toBe("US-001");
  });

  test("loadPriorStoryRecord: newest other run, unfinished records only", async () => {
    const feature = makeTempDir("wf-feature-");
    dirs.push(feature);
    const older = join(feature, "run-old");
    const newer = join(feature, "run-new");
    const current = join(feature, "run-now");
    await Promise.all([older, newer, current].map((d) => mkdir(d, { recursive: true })));
    const base = newStoryRecord("US-003", 5, "2026-10-12T00:00:00.000Z");
    await upsertStoryRecord(older, header("run-old"), { ...base, round: 1, phase: "fix" });
    await upsertStoryRecord(newer, header("run-new"), { ...base, round: 3, phase: "rereview" });
    await upsertStoryRecord(current, header("run-now"), base);
    await utimes(join(older, "result.json"), new Date(1000), new Date(1000));
    await utimes(join(newer, "result.json"), new Date(2000), new Date(2000));

    expect((await loadPriorStoryRecord(feature, "run-now", "US-003"))?.round).toBe(3);

    await upsertStoryRecord(newer, header("run-new"), { ...base, round: 3, state: "complete", phase: "closed" });
    // The newest prior run finished the story: nothing to resume, even though an older run did not.
    expect(await loadPriorStoryRecord(feature, "run-now", "US-003")).toBeNull();
    expect(await loadPriorStoryRecord(feature, "run-now", "US-999")).toBeNull();
  });

  /**
   * F2: `withResultLock` locks `dirname(runDir)` and `restorePendingResults` scans
   * it on EVERY write. Handed the shared OS temp directory, every parallel worker
   * serialises on one `<os.tmpdir()>/.handoff.lock` while scanning the whole temp
   * directory — measured at 340 ms for 5 upserts against 3.5 ms with the run dir
   * nested under its own feature dir — which blew the 5 s per-test budget.
   */
  test("F2: the handoff lock and its recovery scan stay inside the run's own feature dir", async () => {
    const run = await makeRunDir();
    const scanned: string[] = [];
    const readdir = _resultRecoveryDeps.readdir;
    _resultRecoveryDeps.readdir = async (path) => {
      scanned.push(path);
      return readdir(path);
    };
    try {
      await upsertStoryRecord(run, header("run-1"), newStoryRecord("US-001", 5, "t"));
    } finally {
      _resultRecoveryDeps.readdir = readdir;
    }

    expect(scanned.length).toBeGreaterThan(0);
    // Everything the write scans is the run's own feature dir or a directory
    // inside it — never the shared temp directory the run dir used to sit in.
    const featureDir = dirname(run);
    const insideOwnFeature = (path: string): boolean => path === featureDir || path.startsWith(`${featureDir}${sep}`);
    expect(scanned.filter((path) => !insideOwnFeature(path))).toEqual([]);
    expect(scanned).toContain(featureDir);
    expect(featureDir).not.toBe(tmpdir());
  });
});

describe("feature record in result.json (P4-R1)", () => {
  test("upsertFeatureRecord keeps the story records; upsertStoryRecord keeps the feature record", async () => {
    const run = await makeRunDir();
    await upsertStoryRecord(run, header("run-1"), newStoryRecord("US-001", 5, "t"));
    const feature = newFeatureRecord({ now: "t", seed: "s0", minors: [] });
    await upsertFeatureRecord(run, header("run-1"), feature);
    expect((await readResult(run))?.stories["US-001"]).toBeDefined();
    await upsertStoryRecord(run, header("run-1"), { ...newStoryRecord("US-001", 5, "t"), round: 2 });
    const file = await readResult(run);
    expect(file?.featureWorkflow?.seed).toBe("s0");
    expect(file?.stories["US-001"]?.round).toBe(2);
  });

  test("runDirsNewestFirst orders run dirs by result.json mtime and skips dirs without one", async () => {
    const feature = makeTempDir("wf-feature-");
    dirs.push(feature);
    for (const [name, secs] of [
      ["run-a", 100],
      ["run-b", 300],
      ["run-c", 200],
    ] as const) {
      await upsertStoryRecord(join(feature, name), header(name), newStoryRecord("US-001", 5, "t"));
      await utimes(join(feature, name, "result.json"), secs, secs);
    }
    await mkdir(join(feature, "not-a-run"), { recursive: true });
    expect(await runDirsNewestFirst(feature)).toEqual(["run-b", "run-c", "run-a"].map((n) => join(feature, n)));
  });
});

describe("verdict in result.json (#2496)", () => {
  test("upsertFeatureRecord writes a top-level verdict once the outcome is set; story upserts keep it (#2496)", async () => {
    const runDir = await makeRunDir();
    const record = {
      ...newFeatureRecord({ now: "t", seed: "s", minors: [] }),
      outcome: "draft" as const,
      passed: true,
      reasons: ["r"],
    };
    await upsertFeatureRecord(runDir, { runId: "r1", feature: "f" }, record);
    await upsertStoryRecord(runDir, { runId: "r1", feature: "f" }, newStoryRecord("US-001", 3, "t"));
    const file = await readResult(runDir);
    expect(file?.verdict).toEqual({
      workflowPassed: true,
      outcome: "draft",
      reasons: ["r"],
      openItems: [{ id: "_run:reason1", kind: "reason", issue: "r" }],
    });
  });

  /** US-002: a record with no storyStates of its own still tells the verdict which stories are open. */
  test("AC-18: the verdict takes storyStates from the run's story records when the record has none", async () => {
    const runDir = await makeRunDir();
    await upsertStoryRecord(
      runDir,
      { runId: "r1", feature: "f" },
      {
        ...newStoryRecord("US-002", 3, "t"),
        state: "complete-gate-open",
        reason: "red: lint",
        phase: "closed",
      },
    );
    await upsertFeatureRecord(
      runDir,
      { runId: "r1", feature: "f" },
      {
        ...newFeatureRecord({ now: "t", seed: "s", minors: [] }),
        outcome: "draft" as const,
      },
    );
    const openItems = (await readResult(runDir))?.verdict?.openItems ?? [];
    expect(openItems).toContainEqual({
      id: "US-002",
      kind: "story",
      issue: "US-002 ended complete-gate-open: red: lint",
    });
  });

  test("AC-19: a held approval reaches the verdict the upsert writes", async () => {
    const runDir = await makeRunDir();
    await upsertFeatureRecord(
      runDir,
      { runId: "r1", feature: "f" },
      {
        ...newFeatureRecord({ now: "t", seed: "s", minors: [] }),
        outcome: "draft" as const,
        approval: { approved: false, rationale: "advisor held: x", decisionId: "D-1" },
      },
    );
    const openItems = (await readResult(runDir))?.verdict?.openItems ?? [];
    expect(openItems).toContainEqual({ id: "D-1", kind: "advisor", issue: "advisor held: x" });
  });
});

/** US-004: the pre-flight's role totals are written by the pre-flight and must survive every later write. */
describe("pre-flight tokens in result.json (US-004)", () => {
  const PREFLIGHT = { advisor: { inputTokens: 10, outputTokens: 5, costUsd: 0.3, calls: 1 } };

  test("writePreflightTokens creates the file, then a second write keeps the story records", async () => {
    const runDir = await makeRunDir();
    await writePreflightTokens(runDir, { runId: "r1", feature: "f" }, PREFLIGHT);
    await upsertStoryRecord(runDir, { runId: "r1", feature: "f" }, newStoryRecord("US-001", 3, "t"));
    const file = await readResult(runDir);
    expect(file?.preflightTokensByRole).toEqual(PREFLIGHT);
    expect(file?.stories["US-001"]?.storyId).toBe("US-001");
    expect(file?.schemaVersion).toBe(1);
  });

  test("writePreflightTokens keeps the feature record and the verdict an earlier write left", async () => {
    const runDir = await makeRunDir();
    await upsertStoryRecord(runDir, { runId: "r1", feature: "f" }, newStoryRecord("US-001", 3, "t"));
    await upsertFeatureRecord(
      runDir,
      { runId: "r1", feature: "f" },
      {
        ...newFeatureRecord({ now: "t", seed: "s", minors: [] }),
        outcome: "draft" as const,
        passed: true,
        reasons: ["r"],
      },
    );
    await writePreflightTokens(runDir, { runId: "r1", feature: "f" }, PREFLIGHT);
    const file = await readResult(runDir);
    expect(file?.preflightTokensByRole).toEqual(PREFLIGHT);
    expect(file?.featureWorkflow?.seed).toBe("s");
    expect(file?.verdict?.outcome).toBe("draft");
  });

  test("AC-4: upsertStoryRecord keeps preflightTokensByRole unchanged", async () => {
    const runDir = await makeRunDir();
    await writePreflightTokens(runDir, { runId: "r1", feature: "f" }, PREFLIGHT);
    await upsertStoryRecord(runDir, { runId: "r1", feature: "f" }, newStoryRecord("US-001", 3, "t"));
    expect((await readResult(runDir))?.preflightTokensByRole).toEqual(PREFLIGHT);
  });

  test("AC-5: upsertFeatureRecord keeps preflightTokensByRole unchanged", async () => {
    const runDir = await makeRunDir();
    await writePreflightTokens(runDir, { runId: "r1", feature: "f" }, PREFLIGHT);
    await upsertFeatureRecord(
      runDir,
      { runId: "r1", feature: "f" },
      newFeatureRecord({ now: "t", seed: "s", minors: [] }),
    );
    expect((await readResult(runDir))?.preflightTokensByRole).toEqual(PREFLIGHT);
  });
});
