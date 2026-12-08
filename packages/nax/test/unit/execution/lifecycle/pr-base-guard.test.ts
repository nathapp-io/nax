/**
 * US-005 — the run-setup guard for `workflow.prBase`.
 *
 * The guard's git runner is the module's own `_prBaseGuardDeps.git` seam, so
 * every case here states what git answers and asserts the guard's reaction:
 * a refusal, a warning, or silence. The refusal cases assert the error the
 * operator sees, because that message is what tells them to fetch the branch.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { makeNaxConfig, makePRD, makeStory, withDepsRestore, withWarnSpy } from "@test/helpers";
import type { ExecutionMode, NaxConfig, WorkflowPublishMode } from "@/config";
import { NaxError } from "@/errors";
import { _prBaseGuardDeps, runPrBaseGuard } from "@/execution/lifecycle/pr-base-guard";
import type { PRD } from "@/prd";

/** One stubbed git reply; omitted fields fall back to an empty, successful call. */
interface GitReply {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
}

const WORKDIR = "/tmp/nax-pr-base-guard";
const DEV_REF = "refs/remotes/origin/dev";
const ORIGIN_HEAD = "refs/remotes/origin/HEAD";

/** The three argv the guard may run; assertions below name them directly. */
const REV_PARSE_DEV = ["rev-parse", "--verify", "--quiet", DEV_REF];
const SYMBOLIC_HEAD = ["symbolic-ref", ORIGIN_HEAD];
const REV_LIST_DEV_HEAD = ["rev-list", "--count", `${DEV_REF}..HEAD`];

function guardConfig(options: { mode?: ExecutionMode; publish?: WorkflowPublishMode; prBase?: string }): NaxConfig {
  return makeNaxConfig({
    execution: { mode: options.mode ?? "workflow" },
    workflow: {
      publish: options.publish ?? "pr",
      ...(options.prBase === undefined ? {} : { prBase: options.prBase }),
    },
  });
}

/** Await a promise that must reject, and hand back the `NaxError` it rejected with. */
async function refusalOf(pending: Promise<void>): Promise<NaxError> {
  try {
    await pending;
  } catch (err) {
    if (!(err instanceof NaxError)) throw err;
    return err;
  }
  throw new Error("expected runPrBaseGuard to reject");
}

describe("runPrBaseGuard", () => {
  withDepsRestore(_prBaseGuardDeps);

  /** Every argv the guard handed the git seam, in order. */
  let gitCalls: string[][];
  /** What the seam answers for one call; each test narrows it by argv. */
  let reply: (args: string[]) => GitReply;

  beforeEach(() => {
    gitCalls = [];
    reply = () => ({ stdout: "", exitCode: 0 });
    _prBaseGuardDeps.git = async (args: string[]) => {
      gitCalls.push(args);
      const { stdout = "", stderr = "", exitCode = 0 } = reply(args);
      return { stdout, stderr, exitCode };
    };
  });

  const prdWithoutRef = (): PRD => makePRD({ userStories: [makeStory({ id: "US-001" })] });

  test("AC-1: touches no git when execution.mode is pipeline", async () => {
    await runPrBaseGuard({
      config: guardConfig({ mode: "pipeline", prBase: "dev" }),
      prd: prdWithoutRef(),
      workdir: WORKDIR,
    });
    expect(gitCalls).toEqual([]);
  });

  test("AC-2: touches no git when publish is none and prBase is unset", async () => {
    await runPrBaseGuard({
      config: guardConfig({ publish: "none" }),
      prd: prdWithoutRef(),
      workdir: WORKDIR,
    });
    expect(gitCalls).toEqual([]);
  });

  test("AC-3: refuses when refs/remotes/origin/dev does not resolve", async () => {
    reply = (args) => (args[0] === "rev-parse" && args.includes(DEV_REF) ? { exitCode: 1 } : {});
    const err = await refusalOf(
      runPrBaseGuard({ config: guardConfig({ prBase: "dev" }), prd: prdWithoutRef(), workdir: WORKDIR }),
    );
    expect(err.code).toBe("PR_BASE_MISSING");
    expect(gitCalls[0]).toEqual(REV_PARSE_DEV);
  });

  test("AC-4: refuses a missing prBase ref under publish none", async () => {
    reply = (args) => (args[0] === "rev-parse" ? { exitCode: 1 } : {});
    const err = await refusalOf(
      runPrBaseGuard({
        config: guardConfig({ publish: "none", prBase: "dev" }),
        prd: prdWithoutRef(),
        workdir: WORKDIR,
      }),
    );
    expect(err.code).toBe("PR_BASE_MISSING");
    expect(gitCalls).toContainEqual(REV_PARSE_DEV);
  });

  test("AC-5: treats a rejecting rev-parse as an unresolved ref", async () => {
    _prBaseGuardDeps.git = async (args) => {
      gitCalls.push(args);
      throw new Error("git could not be spawned");
    };
    const err = await refusalOf(
      runPrBaseGuard({ config: guardConfig({ prBase: "dev" }), prd: prdWithoutRef(), workdir: WORKDIR }),
    );
    expect(err.code).toBe("PR_BASE_MISSING");
    expect(gitCalls).toContainEqual(REV_PARSE_DEV);
  });

  test("AC-6: every git call rejecting reads as unknown, with no warning", async () => {
    _prBaseGuardDeps.git = async (args) => {
      gitCalls.push(args);
      throw new Error("git could not be spawned");
    };
    await withWarnSpy(async (warnSpy) => {
      await runPrBaseGuard({ config: guardConfig({}), prd: prdWithoutRef(), workdir: WORKDIR });
      expect(warnSpy.mock.calls).toEqual([]);
    });
  });

  test("AC-7: the refusal is attributed to the run-setup stage", async () => {
    reply = (args) => (args[0] === "rev-parse" ? { exitCode: 1 } : {});
    const err = await refusalOf(
      runPrBaseGuard({ config: guardConfig({ prBase: "dev" }), prd: prdWithoutRef(), workdir: WORKDIR }),
    );
    expect(gitCalls).toContainEqual(REV_PARSE_DEV);
    expect(err.context?.stage).toBe("run-setup");
    expect(err.context?.prBase).toBe("dev");
  });

  test("AC-8: the refusal names the base, origin and the fetch that fixes it", async () => {
    reply = (args) => (args[0] === "rev-parse" ? { exitCode: 1 } : {});
    const err = await refusalOf(
      runPrBaseGuard({ config: guardConfig({ prBase: "dev" }), prd: prdWithoutRef(), workdir: WORKDIR }),
    );
    expect(err.message).toBe(
      'workflow.prBase "dev" not found at origin/dev — run git fetch origin dev or correct the branch name',
    );
  });

  test("AC-9: refuses a missing prBase ref under publish push", async () => {
    reply = (args) => (args[0] === "rev-parse" ? { exitCode: 1 } : {});
    const err = await refusalOf(
      runPrBaseGuard({
        config: guardConfig({ publish: "push", prBase: "dev" }),
        prd: prdWithoutRef(),
        workdir: WORKDIR,
      }),
    );
    expect(err.code).toBe("PR_BASE_MISSING");
    expect(gitCalls).toContainEqual(REV_PARSE_DEV);
  });

  test("AC-10: warns that the commits the PR would carry predate the run", async () => {
    reply = (args) => (args[0] === "rev-list" ? { stdout: "3\n" } : {});
    await withWarnSpy(async (warnSpy) => {
      await runPrBaseGuard({ config: guardConfig({ prBase: "dev" }), prd: prdWithoutRef(), workdir: WORKDIR });
      expect(gitCalls).toContainEqual(REV_LIST_DEV_HEAD);
      const warned = warnSpy.mock.calls.filter((call) => call[0] === "pr-base");
      expect(warned).toHaveLength(1);
      expect(warned[0]?.[1]).toBe(
        "3 commit(s) on this branch are not on origin/dev and predate this run; the PR will include them",
      );
      expect(warned[0]?.[2]).toEqual({ storyId: "_setup" });
    });
  });

  test("AC-11: says nothing when no commit predates the run", async () => {
    reply = (args) => (args[0] === "rev-list" ? { stdout: "0\n" } : {});
    await withWarnSpy(async (warnSpy) => {
      await runPrBaseGuard({ config: guardConfig({ prBase: "dev" }), prd: prdWithoutRef(), workdir: WORKDIR });
      expect(gitCalls).toContainEqual(REV_LIST_DEV_HEAD);
      expect(warnSpy.mock.calls).toEqual([]);
    });
  });

  test("AC-12: probes from the first story that recorded a start ref", async () => {
    reply = (args) => (args[0] === "rev-list" ? { stdout: "0\n" } : {});
    const prd = makePRD({
      userStories: [makeStory({ id: "US-001" }), makeStory({ id: "US-002", storyGitRef: "abc" })],
    });
    await runPrBaseGuard({ config: guardConfig({ prBase: "dev" }), prd, workdir: WORKDIR });
    expect(gitCalls).toContainEqual(["rev-list", "--count", `${DEV_REF}..abc`]);
  });

  test("AC-13: falls back to the remote's default branch when prBase is unset", async () => {
    reply = (args) => {
      if (args[0] === "symbolic-ref") return { stdout: "refs/remotes/origin/main\n" };
      if (args[0] === "rev-list") return { stdout: "0\n" };
      return {};
    };
    await runPrBaseGuard({ config: guardConfig({}), prd: prdWithoutRef(), workdir: WORKDIR });
    expect(gitCalls).toContainEqual(SYMBOLIC_HEAD);
    expect(gitCalls).toContainEqual(["rev-list", "--count", "refs/remotes/origin/main..HEAD"]);
  });

  test("AC-14: an unresolvable default branch is unknown, never a refusal", async () => {
    reply = (args) => (args[0] === "symbolic-ref" ? { exitCode: 1 } : {});
    await withWarnSpy(async (warnSpy) => {
      await runPrBaseGuard({ config: guardConfig({}), prd: prdWithoutRef(), workdir: WORKDIR });
      expect(gitCalls.some((args) => args[0] === "rev-list")).toBe(false);
      expect(warnSpy.mock.calls).toEqual([]);
    });
  });

  test("AC-15: a failing rev-list is unknown, never a warning", async () => {
    reply = (args) => (args[0] === "rev-list" ? { exitCode: 1 } : {});
    await withWarnSpy(async (warnSpy) => {
      await runPrBaseGuard({ config: guardConfig({ prBase: "dev" }), prd: prdWithoutRef(), workdir: WORKDIR });
      expect(gitCalls).toContainEqual(REV_LIST_DEV_HEAD);
      expect(warnSpy.mock.calls).toEqual([]);
    });
  });

  test("AC-16: publish push resolves the ref but never counts commits", async () => {
    await runPrBaseGuard({
      config: guardConfig({ publish: "push", prBase: "dev" }),
      prd: prdWithoutRef(),
      workdir: WORKDIR,
    });
    expect(gitCalls).toContainEqual(REV_PARSE_DEV);
    expect(gitCalls.some((args) => args[0] === "rev-list")).toBe(false);
  });
});
