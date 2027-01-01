import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gitSpawnEnv } from "@nathapp/nax-agent/internal";
import { cleanupTempDir, makeFeatureContext, makeScriptedCallOp, makeTempDir } from "@test/helpers";
import { workflowBranchFixOp, workflowRepairOp } from "@/operations";
import { buildWorkflowBranchFixPrompt } from "@/prompts";
import { runBranchFix } from "@/workflow/branch-fix";
import { _workflowDeps } from "@/workflow/step-context";
import type { ImplementerReply, WorkflowFinding } from "@/workflow/types";

const original = { ..._workflowDeps };
const dirs: string[] = [];
afterEach(async () => {
  Object.assign(_workflowDeps, original);
  await Promise.all(dirs.map(cleanupTempDir));
  dirs.length = 0;
});

const findings: WorkflowFinding[] = [{ id: "B1", kind: "quality", severity: "important", issue: "drift" }];
const done: ImplementerReply = { status: "DONE", commits: ["a1"], testSummary: "3 pass", interrupted: false };

function setup(reply: ImplementerReply | Error, dirty: string) {
  const runDir = makeTempDir("wf-bf-");
  dirs.push(runDir);
  const fc = makeFeatureContext({ runDir, reportPath: join(runDir, "feature-report.md") });
  const inputs: unknown[] = [];
  const commits: unknown[][] = [];
  _workflowDeps.callOp = makeScriptedCallOp((op, input) => {
    expect(op.name).toBe(workflowBranchFixOp.name);
    inputs.push(input);
    if (reply instanceof Error) throw reply;
    return reply;
  });
  _workflowDeps.git = async () => ({ stdout: dirty, exitCode: 0 });
  _workflowDeps.autoCommitIfDirty = async (...args: unknown[]) => {
    commits.push(args);
  };
  return { fc, inputs, commits };
}

describe("runBranchFix", () => {
  test("pinned AC-1/2 scope contains only the session, not report creation or leftover commit", async () => {
    const { fc } = setup(done, " M src/a.ts\n");
    const events: string[] = [];
    _workflowDeps.callOp = makeScriptedCallOp(() => {
      events.push("session");
      return done;
    });
    _workflowDeps.autoCommitIfDirty = async () => {
      events.push("commit");
    };
    const sessionScope = async <T>(run: () => Promise<T>): Promise<T> => {
      expect(await Bun.file(fc.reportPath).exists()).toBe(true);
      events.push("start");
      const result = await run();
      events.push("end");
      return result;
    };
    await runBranchFix({ ...fc, sessionScope }, { findings });
    expect(events).toEqual(["start", "session", "end", "commit"]);
  });
  test("pinned AC-3 no scope still calls the op exactly once", async () => {
    const { fc, inputs } = setup(done, "");
    await runBranchFix(fc, { findings });
    expect(inputs).toHaveLength(1);
  });
  test.each([{ toolProviders: undefined }, { toolProviders: [] }])(
    "preserves call context identity without providers: %j",
    async ({ toolProviders }) => {
      const { fc } = setup(done, "");
      let received: unknown;
      _workflowDeps.callOp = makeScriptedCallOp((_op, _input, ctx) => {
        received = ctx;
        return done;
      });
      await runBranchFix(fc, { findings, toolProviders });
      expect(received).toBe(fc.callCtx);
    },
  );

  test("forwards call-scoped providers and preserves every other context field", async () => {
    const { fc } = setup(done, "");
    const toolProviders: import("@nathapp/nax-agent").ToolProvider[] = [
      { id: "nax-forge", kind: "static", stages: ["*"], tools: async () => [] },
    ];
    let received: unknown;
    _workflowDeps.callOp = makeScriptedCallOp((_op, _input, ctx) => {
      received = ctx;
      return done;
    });
    await runBranchFix(fc, { findings, toolProviders });
    expect(received).toEqual({ ...fc.callCtx, toolProviders });
    expect(received).not.toBe(fc.callCtx);
    expect(fc.callCtx).not.toHaveProperty("toolProviders");
  });
  // AC-4: the seam forwards exactly six arguments — `dryRun` is the fifth and the
  // injected `runGit` the sixth, so a caller left on the old positions would hand
  // the auto-commit a set where a boolean belongs.
  test.each([false, true])("forwards sixth runner argument; injected=%s", async (injected) => {
    const { fc, commits } = setup(done, " M source.txt\n");
    const runGit = injected ? async () => ({ stdout: "", stderr: "", exitCode: 0 }) : undefined;
    await runBranchFix({ ...fc, runGit }, { findings });
    expect(commits[0]).toHaveLength(6);
    expect(commits).toEqual([[fc.projectDir, "workflow", "wf-branch-fix", "_run", fc.dryRun, runGit]]);
  });
  test.each(["PR-specific prompt", ""])("AC-1/3 forwards override %j and commits leftovers", async (prompt) => {
    const { fc, inputs, commits } = setup(done, " M src/a.ts\n");
    const out = await runBranchFix(fc, { findings, prompt });
    expect(inputs[0]).toMatchObject({ prompt, reportPath: fc.reportPath, timeoutMs: fc.workflow.timeouts.fixMs });
    expect(out.autoCommitted).toBe(true);
    expect(commits).toHaveLength(1);
  });

  test("AC-2 preserves the workflow builder without an override", async () => {
    const { fc, inputs } = setup(done, "");
    await runBranchFix(fc, { findings, specPath: "spec.md" });
    expect(inputs[0]).toMatchObject({
      prompt: buildWorkflowBranchFixPrompt({
        findings,
        specPath: "spec.md",
        reportPath: fc.reportPath,
        ...(fc.prdPath !== undefined ? { prdPath: fc.prdPath } : {}),
      }),
    });
  });
  test("creates feature-report.md, runs the fix op under fixMs, auto-commits leftover edits", async () => {
    const { fc, inputs, commits } = setup(done, " M src/a.ts\n");
    const out = await runBranchFix(fc, { specPath: "spec.md", findings });
    expect(out).toEqual({ reply: done, autoCommitted: true, dirty: false });
    expect(await Bun.file(fc.reportPath).text()).toContain("# Feature report — f");
    expect(inputs[0]).toMatchObject({ timeoutMs: fc.workflow.timeouts.fixMs, reportPath: fc.reportPath });
    expect(String((inputs[0] as { prompt: string }).prompt)).toContain("[B1]");
    expect(commits[0]?.slice(0, 4)).toEqual([fc.projectDir, "workflow", "wf-branch-fix", "_run"]);
  });

  test("a clean tree is not committed", async () => {
    const { fc, commits } = setup(done, "");
    expect((await runBranchFix(fc, { findings })).autoCommitted).toBe(false);
    expect(commits).toHaveLength(0);
  });

  test("an interrupted turn still commits its edits: no later round will pick them up", async () => {
    const { fc } = setup({ ...done, interrupted: true }, " M src/a.ts\n");
    expect((await runBranchFix(fc, { findings })).autoCommitted).toBe(true);
  });

  test("a session failure is returned, not thrown; reply.failure likewise", async () => {
    expect((await runBranchFix(setup(new Error("503"), "").fc, { findings })).failure).toBe("503");
    const failed = { ...done, failure: 'Agent "native" failed: quota' };
    expect((await runBranchFix(setup(failed, "").fc, { findings })).failure).toContain("quota");
  });

  test("an existing report is not overwritten", async () => {
    const { fc } = setup(done, "");
    await Bun.write(fc.reportPath, "# Feature report — f\n\n## Branch fix\nearlier\n");
    await runBranchFix(fc, { findings });
    expect(await Bun.file(fc.reportPath).text()).toContain("earlier");
  });

  test("abort rethrows", async () => {
    const ac = new AbortController();
    ac.abort();
    const { fc } = setup(new Error("stopped"), "");
    await expect(runBranchFix({ ...fc, runSignal: ac.signal }, { findings })).rejects.toThrow("stopped");
  });

  test("a thrown session failure with a dirty tree still commits its leftover edits", async () => {
    const { fc, commits } = setup(new Error("503"), " M src/a.ts\n");
    const out = await runBranchFix(fc, { findings });
    expect(out.failure).toBe("503");
    expect(out.autoCommitted).toBe(true);
    expect(commits).toHaveLength(1);
  });

  test("reply.failure with a dirty tree still commits its leftover edits", async () => {
    const failed = { ...done, failure: 'Agent "native" failed: quota' };
    const { fc, commits } = setup(failed, " M src/a.ts\n");
    const out = await runBranchFix(fc, { findings });
    expect(out.failure).toContain("quota");
    expect(out.autoCommitted).toBe(true);
    expect(commits).toHaveLength(1);
  });

  test("a commit that throws resolves with autoCommitted false and dirty true, not a rejection", async () => {
    const { fc } = setup(done, " M src/a.ts\n");
    _workflowDeps.autoCommitIfDirty = async () => {
      throw new Error("commit boom");
    };
    const out = await runBranchFix(fc, { findings });
    expect(out).toEqual({ reply: done, autoCommitted: false, dirty: true });
  });

  test("a listUncommitted (git status) throw resolves with autoCommitted false, not a rejection", async () => {
    const { fc, commits } = setup(done, "");
    _workflowDeps.git = async () => {
      throw new Error("git boom");
    };
    const out = await runBranchFix(fc, { findings });
    expect(out).toEqual({ reply: done, autoCommitted: false, dirty: false });
    expect(commits).toHaveLength(0);
  });

  /**
   * US-001 — `kind: "repair"` is the same pass under a different identity: the
   * repair op for the dispatch (so the meter books `wf-repair`) and the repair
   * role for the leftover commit (so the commit history says which session left
   * the edits). Omitting `kind` keeps every existing caller on the branch fix.
   */
  describe("kind (US-001)", () => {
    function captureDispatchedOp(reply: ImplementerReply | Error) {
      const ops: unknown[] = [];
      _workflowDeps.callOp = makeScriptedCallOp((op) => {
        ops.push(op);
        if (reply instanceof Error) throw reply;
        return reply;
      });
      return ops;
    }

    test("AC-13: kind 'repair' dispatches workflowRepairOp", async () => {
      const { fc } = setup(done, "");
      const ops = captureDispatchedOp(done);
      await runBranchFix(fc, { findings, kind: "repair" });
      expect(ops).toHaveLength(1);
      expect(ops[0]).toBe(workflowRepairOp);
    });

    test("AC-14: no kind dispatches workflowBranchFixOp", async () => {
      const { fc } = setup(done, "");
      const ops = captureDispatchedOp(done);
      await runBranchFix(fc, { findings });
      expect(ops).toHaveLength(1);
      expect(ops[0]).toBe(workflowBranchFixOp);
    });

    test("AC-15: a repair commits the uncommitted file under the wf-repair role", async () => {
      const { fc, commits } = setup(done, " M src/a.ts\n");
      const out = await runBranchFix(fc, { findings, kind: "repair" });
      expect(out.autoCommitted).toBe(true);
      expect(commits).toHaveLength(1);
      expect(commits[0]?.[2]).toBe("wf-repair");
    });

    test("AC-16: a branch fix still commits under wf-branch-fix", async () => {
      const { fc, commits } = setup(done, " M src/a.ts\n");
      await runBranchFix(fc, { findings });
      expect(commits).toHaveLength(1);
      expect(commits[0]?.[2]).toBe("wf-branch-fix");
    });

    test("AC-17: a thrown session failure on a repair resolves with failure, not a rejection", async () => {
      const { fc } = setup(done, "");
      captureDispatchedOp(new Error("boom"));
      expect(fc.runSignal?.aborted ?? false).toBe(false);
      expect((await runBranchFix(fc, { findings, kind: "repair" })).failure).toBe("boom");
    });

    test("AC-17 boundary: an aborted repair still rethrows", async () => {
      const ac = new AbortController();
      ac.abort();
      const { fc } = setup(done, "");
      captureDispatchedOp(new Error("stopped"));
      await expect(runBranchFix({ ...fc, runSignal: ac.signal }, { findings, kind: "repair" })).rejects.toThrow(
        "stopped",
      );
    });

    test("kind 'fix' is the branch fix: same op, same commit role", async () => {
      const { fc, commits } = setup(done, " M src/a.ts\n");
      const ops = captureDispatchedOp(done);
      await runBranchFix(fc, { findings, kind: "fix" });
      expect(ops[0]).toBe(workflowBranchFixOp);
      expect(commits[0]?.[2]).toBe("wf-branch-fix");
    });
  });

  // #3295: real git, because what matters is which files the commit holds.
  describe("untracked files from before the session", () => {
    function git(dir: string, ...args: string[]): string {
      const proc = Bun.spawnSync(["git", ...args], { cwd: dir, env: gitSpawnEnv() });
      if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} exited ${proc.exitCode}`);
      return proc.stdout.toString().trim();
    }
    function write(dir: string, rel: string, content: string): void {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), content);
    }
    /** A repo with litter an earlier test run left: a loose file and a whole nested repository. */
    function litteredRepo(): string {
      const dir = makeTempDir("wf-bf-git-");
      dirs.push(dir);
      git(dir, "init", "-q");
      git(dir, "config", "user.email", "t@t");
      git(dir, "config", "user.name", "t");
      write(dir, "a.txt", "one\n");
      git(dir, "add", ".");
      git(dir, "commit", "-qm", "seed");
      write(dir, "test/.tmp [1]/origin.git/HEAD", "ref: refs/heads/main\n");
      mkdirSync(join(dir, "test/.tmp2/clone"), { recursive: true });
      const clone = join(dir, "test/.tmp2/clone");
      git(clone, "init", "-q");
      git(clone, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "nested");
      return dir;
    }
    function run(dir: string, session: () => void, input: { leaveEarlierUntracked?: boolean } = {}) {
      const runDir = makeTempDir("wf-bf-");
      dirs.push(runDir);
      const fc = makeFeatureContext({ projectDir: dir, runDir, reportPath: join(runDir, "feature-report.md") });
      _workflowDeps.callOp = makeScriptedCallOp(() => {
        session();
        return done;
      });
      return runBranchFix(fc, { findings, kind: "repair", leaveEarlierUntracked: true, ...input });
    }
    const committed = (dir: string) => git(dir, "show", "--name-only", "--format=", "HEAD").split("\n").toSorted();

    test("the auto-commit holds the session's edits and new files, not the litter", async () => {
      const dir = litteredRepo();
      const out = await run(dir, () => {
        write(dir, "a.txt", "fixed\n");
        write(dir, "new.test.ts", "x\n");
      });
      expect(out.autoCommitted).toBe(true);
      expect(committed(dir)).toEqual(["a.txt", "new.test.ts"]);
      expect(existsSync(join(dir, "test/.tmp [1]/origin.git/HEAD"))).toBe(true);
      expect(git(dir, "status", "--porcelain")).toContain("?? test/");
    });

    test("20,000 litter files do not keep the session's edits out of the commit", async () => {
      const dir = litteredRepo();
      const litter = join(dir, "coverage-left-by-a-stopped-test-run/with-a-long-name");
      mkdirSync(litter, { recursive: true });
      for (let i = 0; i < 20_000; i++) writeFileSync(join(litter, `${i}.json`), "");
      const out = await run(dir, () => write(dir, "a.txt", "fixed\n"));
      expect(out.autoCommitted).toBe(true);
      expect(committed(dir)).toEqual(["a.txt"]);
    }, 30_000);

    test("too many loose files to name: the edits are still committed, with the litter", async () => {
      const dir = litteredRepo();
      for (let i = 0; i < 1001; i++) write(dir, `loose-${i}.tmp`, "");
      await run(dir, () => write(dir, "a.txt", "fixed\n"));
      expect(committed(dir)).toContain("a.txt");
      expect(committed(dir)).toContain("loose-0.tmp");
    });

    test("only litter left: nothing is committed or claimed", async () => {
      const dir = litteredRepo();
      const head = git(dir, "rev-parse", "HEAD");
      const out = await run(dir, () => undefined);
      expect(out).toMatchObject({ autoCommitted: false, dirty: false });
      expect(git(dir, "rev-parse", "HEAD")).toBe(head);
    });

    test("an earlier file the session edited or staged is committed", async () => {
      const dir = litteredRepo();
      write(dir, "edited.txt", "x\n");
      write(dir, "staged.txt", "x\n");
      await run(dir, () => {
        write(dir, "edited.txt", "x and more\n");
        git(dir, "add", "staged.txt");
      });
      expect(committed(dir)).toEqual(["edited.txt", "staged.txt"]);
    });

    test("a tree that cannot be read before the session is committed whole, as before", async () => {
      const dir = litteredRepo();
      const real = _workflowDeps.git;
      let reads = 0;
      _workflowDeps.git = async (...args) => {
        reads += 1;
        return reads === 1 ? { stdout: "", stderr: "index locked", exitCode: 128 } : real(...args);
      };
      const out = await run(dir, () => write(dir, "a.txt", "fixed\n"));
      expect(out.autoCommitted).toBe(true);
      expect(committed(dir)).toContain("test/.tmp [1]/origin.git/HEAD");
    });

    test("without the option everything is committed: the bot pushes only from a clean tree", async () => {
      const dir = litteredRepo();
      await run(dir, () => write(dir, "a.txt", "fixed\n"), { leaveEarlierUntracked: false });
      expect(committed(dir)).toContain("test/.tmp [1]/origin.git/HEAD");
    });
  });
});
