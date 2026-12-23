/**
 * US-005 (spec ci-final-head): `nax workflow promote` judges the current head against the final CI
 * run the record's `ciFinal` names, and keeps the per-push wait for every record without one.
 */
import { describe, expect, mock, test } from "bun:test";
import { join } from "node:path";
import {
  checkOf,
  emittedError,
  emittedJson,
  makePromoteFixture,
  PROMOTE_FEATURE,
  PROMOTE_HEAD,
  PROMOTE_URL,
  type PromoteFixture,
  prWrites,
  withTempDir,
} from "@test/helpers";
import { workflowPromoteCommand } from "@/cli";
import type { FinalCiRead, FinalCiTarget } from "@/workflow/ci-final";

const FINAL_REF = { forge: "github", host: "github.com", repo: "o/r", number: 7 } as const;
/** The head another push left on the PR: the local HEAD is still `PROMOTE_HEAD`. */
const ADVANCED_HEAD = "1111222233334444555566667777888899990000";

/** One `gh pr view` answer: a draft PR whose head is `headRefOid`. */
function viewWithHead(headRefOid: string): { readonly stdout: string } {
  return { stdout: JSON.stringify({ isDraft: true, body: "", url: PROMOTE_URL, headRefOid }) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Write `ciFinal` onto the newest run's feature record, as a final-mode publish would. */
async function recordCiFinal(runDir: string, ciFinal: Record<string, unknown>): Promise<void> {
  const path = join(runDir, "result.json");
  const parsed: unknown = JSON.parse(await Bun.file(path).text());
  if (!isRecord(parsed) || !isRecord(parsed.featureWorkflow))
    throw new Error("the fixture's result carries no feature record");
  await Bun.write(path, JSON.stringify({ ...parsed, featureWorkflow: { ...parsed.featureWorkflow, ciFinal } }));
}

/** Run `workflowPromoteCommand` against the fixture with `readFinalCiOnce` stubbed. */
async function promoteWith(
  fx: PromoteFixture,
  dir: string,
  read?: FinalCiRead,
): Promise<{ readonly code: number; readonly report: Record<string, unknown> }> {
  const readFinalCi = mock(
    async (_target: FinalCiTarget): Promise<FinalCiRead> =>
      read ?? {
        result: { outcome: "green", detail: "final CI run passed: https://x/run/1" },
        run: { id: "1", url: "https://x/run/1" },
      },
  );
  Object.assign(fx.forgeDeps, { readFinalCiOnce: readFinalCi });
  const code = await workflowPromoteCommand(
    { dir, feature: PROMOTE_FEATURE, yes: false, json: true },
    fx.deps,
    fx.forgeDeps,
  );
  return { code, report: emittedJson(fx.out) };
}

describe("workflowPromoteCommand with a recorded final CI run (US-005)", () => {
  test("AC-10 a ciFinal record reads the final run on the current head and never waits for per-push checks", async () => {
    await withTempDir(async (dir) => {
      const fx = await makePromoteFixture(dir);
      await recordCiFinal(fx.runDir, { workflow: "ci.yml" });
      const readFinalCi = mock(
        async (_target: FinalCiTarget): Promise<FinalCiRead> => ({
          result: { outcome: "green", detail: "final CI run passed: https://x/run/1" },
          run: { id: "1", url: "https://x/run/1" },
        }),
      );
      Object.assign(fx.forgeDeps, { readFinalCiOnce: readFinalCi });

      const code = await workflowPromoteCommand(
        { dir, feature: PROMOTE_FEATURE, yes: false, json: true },
        fx.deps,
        fx.forgeDeps,
      );

      expect(readFinalCi).toHaveBeenCalledTimes(1);
      expect(readFinalCi).toHaveBeenCalledWith({
        ref: FINAL_REF,
        head: PROMOTE_HEAD,
        workflow: "ci.yml",
        cwd: dir,
      });
      expect(fx.checkCalls).toEqual([]);
      expect(fx.checkOptions).toEqual([]);
      expect(checkOf(emittedJson(fx.out), "ci-green")).toEqual({ passed: true, detail: "" });
      expect(code).toBe(0);
    });
  });

  test("AC-11 a deferred final read fails ci-green with a ci deferred detail, a green read passes it", async () => {
    await withTempDir(async (dir) => {
      const fx = await makePromoteFixture(dir);
      await recordCiFinal(fx.runDir, { workflow: "ci.yml" });
      const { code, report } = await promoteWith(fx, dir, {
        result: { outcome: "deferred", detail: "no final CI run on e5f6a7b8c9d0" },
      });
      const check = checkOf(report, "ci-green");
      expect(check.passed).toBe(false);
      expect(check.detail).toBe(
        "ci deferred: CI deferred: the final CI run starts once nothing else keeps the PR a draft",
      );
      expect(code).toBe(2);
    });
    await withTempDir(async (dir) => {
      const fx = await makePromoteFixture(dir);
      await recordCiFinal(fx.runDir, { workflow: "ci.yml" });
      const { code, report } = await promoteWith(fx, dir);
      expect(checkOf(report, "ci-green")).toEqual({ passed: true, detail: "" });
      expect(code).toBe(0);
    });
  });

  test("AC-12 a record without ciFinal waits for per-push checks and never reads a final run", async () => {
    await withTempDir(async (dir) => {
      const fx = await makePromoteFixture(dir);
      expect(typeof fx.forgeDeps.readFinalCiOnce).toBe("function");
      const readFinalCi = mock(
        async (_target: FinalCiTarget): Promise<FinalCiRead> => ({
          result: { outcome: "green", detail: "final CI run passed: https://x/run/1" },
          run: { id: "1", url: "https://x/run/1" },
        }),
      );
      Object.assign(fx.forgeDeps, { readFinalCiOnce: readFinalCi });

      const code = await workflowPromoteCommand(
        { dir, feature: PROMOTE_FEATURE, yes: false, json: true },
        fx.deps,
        fx.forgeDeps,
      );

      expect(fx.checkCalls).toHaveLength(1);
      expect(fx.checkCalls[0]).toMatchObject({ expectedSha: PROMOTE_HEAD });
      expect(readFinalCi).not.toHaveBeenCalled();
      expect(checkOf(emittedJson(fx.out), "ci-green")).toEqual({ passed: true, detail: "" });
      expect(code).toBe(0);
    });
  });
});

describe("nax workflow promote: every ready write rechecks the live PR head (US-003)", () => {
  test("AC-1/6: without final CI, reads the head after the last comment write and readies an unchanged head", async () => {
    await withTempDir(async (dir) => {
      const fx = await makePromoteFixture(dir);
      await fx.run(["--yes", "--json"]);
      const readyIndex = fx.forgeCalls.findIndex((call) => call[0] === "gh" && call[1] === "pr" && call[2] === "ready");
      const headIndexes = fx.forgeCalls.flatMap((call, index) =>
        call[0] === "gh" && call[1] === "pr" && call[2] === "view" ? [index] : [],
      );
      expect(headIndexes.at(-1)).toBeLessThan(readyIndex);
      expect(headIndexes.at(-1)).toBeGreaterThan(
        fx.forgeCalls.findIndex((call) => call[0] === "gh" && call[1] === "pr" && call[2] === "comment"),
      );
      expect(readyIndex).toBeGreaterThanOrEqual(0);
      expect(fx.codes).toEqual([0]);
    });
  });

  test("AC-2/3/5: without final CI, a moved head stops at ready and leaves the sidecar pending", async () => {
    await withTempDir(async (dir) => {
      const fx = await makePromoteFixture(dir, {
        prViews: [viewWithHead(PROMOTE_HEAD), viewWithHead(PROMOTE_HEAD), viewWithHead(ADVANCED_HEAD)],
      });
      await fx.run(["--yes", "--json"]);
      expect(emittedError(fx.out).startsWith("promote stopped at ready: the PR head is")).toBe(true);
      expect(fx.codes).toEqual([1]);
      const readyCalled = prWrites(fx.forgeCalls).some(
        (call) => call[0] === "gh" && call[1] === "pr" && call[2] === "ready",
      );
      expect(readyCalled).toBe(false);
      expect((await fx.sidecar())?.outcome).toBe("pending");
    });
  });

  test("AC-4: without final CI, an unreadable head stops before ready", async () => {
    await withTempDir(async (dir) => {
      const fx = await makePromoteFixture(dir, {
        prViews: [viewWithHead(PROMOTE_HEAD), viewWithHead(PROMOTE_HEAD), { exitCode: 1 }],
      });
      await fx.run(["--yes", "--json"]);
      expect(emittedError(fx.out)).toContain("promote stopped at ready: the PR head could not be read");
      expect(fx.codes).toEqual([1]);
      const readyCalled = prWrites(fx.forgeCalls).some(
        (call) => call[0] === "gh" && call[1] === "pr" && call[2] === "ready",
      );
      expect(readyCalled).toBe(false);
    });
  });
});

describe("nax workflow promote: the live PR head binds a final-run promotion (B1)", () => {
  /** A recorded final mode with a green read on `head`, and whatever the forge answers for the PR. */
  async function finalMode(
    dir: string,
    prViews: readonly { readonly stdout: string }[],
  ): Promise<{ readonly fx: PromoteFixture; readonly readFinalCi: ReturnType<typeof mock> }> {
    const fx = await makePromoteFixture(dir, { prViews });
    await recordCiFinal(fx.runDir, { workflow: "ci.yml" });
    const readFinalCi = mock(
      async (_target: FinalCiTarget): Promise<FinalCiRead> => ({
        result: { outcome: "green", detail: "final CI run passed: https://x/run/1" },
        run: { id: "1", url: "https://x/run/1" },
      }),
    );
    Object.assign(fx.forgeDeps, { readFinalCiOnce: readFinalCi });
    return { fx, readFinalCi };
  }

  // A stale checkout: local HEAD still holds the sha a green final run tested, while the PR has
  // moved on. The run proves nothing about the head the merge would release, so it is refused, and
  // the final-CI read is never made for a head the PR does not hold.
  test("B1: a green run on the local HEAD does not pass ci-green for a PR whose head advanced", async () => {
    await withTempDir(async (dir) => {
      const { fx, readFinalCi } = await finalMode(dir, [viewWithHead(PROMOTE_HEAD), viewWithHead(ADVANCED_HEAD)]);
      await fx.run(["--json"]);
      const check = checkOf(emittedJson(fx.out), "ci-green");
      expect(check.passed).toBe(false);
      expect(check.detail).toContain("ci unavailable:");
      expect(check.detail).toContain(ADVANCED_HEAD.slice(0, 7));
      expect(check.detail).toContain(PROMOTE_HEAD.slice(0, 7));
      expect(readFinalCi).not.toHaveBeenCalled();
      expect(fx.codes).toEqual([2]);
    });
  });

  test("B1: an unreadable PR head refuses the promotion rather than trusting local HEAD", async () => {
    await withTempDir(async (dir) => {
      const fx = await makePromoteFixture(dir, { prViews: [viewWithHead(PROMOTE_HEAD), { exitCode: 1 }] });
      await recordCiFinal(fx.runDir, { workflow: "ci.yml" });
      const readFinalCi = mock(
        async (_target: FinalCiTarget): Promise<FinalCiRead> => ({
          result: { outcome: "green", detail: "final CI run passed: https://x/run/1" },
          run: { id: "1", url: "https://x/run/1" },
        }),
      );
      Object.assign(fx.forgeDeps, { readFinalCiOnce: readFinalCi });
      await fx.run(["--json"]);
      const check = checkOf(emittedJson(fx.out), "ci-green");
      expect(check.passed).toBe(false);
      expect(check.detail).toContain("could not be read");
      expect(readFinalCi).not.toHaveBeenCalled();
      expect(fx.codes).toEqual([2]);
    });
  });

  // The ready write is the last moment a push can change what "ready" means: the head the checks
  // passed for is re-read there, and a moved one stops the promotion before `gh pr ready`.
  test("B1: the PR head is re-read immediately before the ready write and a move stops the promotion", async () => {
    await withTempDir(async (dir) => {
      const views = [
        viewWithHead(PROMOTE_HEAD),
        viewWithHead(PROMOTE_HEAD),
        viewWithHead(PROMOTE_HEAD),
        viewWithHead(ADVANCED_HEAD),
      ];
      const { fx } = await finalMode(dir, views);
      await fx.run(["--yes", "--json"]);
      expect(prWrites(fx.forgeCalls).some((call) => call.slice(0, 3).join(" ") === "gh pr ready")).toBe(false);
      expect(emittedError(fx.out)).toContain("promote stopped at ready");
      expect(emittedError(fx.out)).toContain(ADVANCED_HEAD.slice(0, 7));
      expect(fx.codes).toEqual([1]);
    });
  });

  test("B1: a PR head that still holds the tested sha is readied as before", async () => {
    await withTempDir(async (dir) => {
      const { fx } = await finalMode(dir, [viewWithHead(PROMOTE_HEAD)]);
      await fx.run(["--yes", "--json"]);
      expect(prWrites(fx.forgeCalls).some((call) => call.slice(0, 3).join(" ") === "gh pr ready")).toBe(true);
      expect(fx.codes).toEqual([0]);
    });
  });
});
