import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gitSpawnEnv } from "@nathapp/nax-agent/internal";
import {
  cleanupTempDir,
  makeMockCallContext,
  makeScriptedCallOp,
  makeSpawn,
  makeStepContext,
  makeTempDir,
} from "@test/helpers";
import { _newPackageSetupDeps, markNewPackageDirs, maybeRunNewPackageSetup } from "@/execution";
import { autoCommitIfDirty } from "@/utils/git";
import { autoCommitTurnEdits, runImplementerTurn } from "@/workflow/implement";
import { storyChangedFiles, storyWorkEvidence } from "@/workflow/no-work";
import { _workflowDeps, type StepContext } from "@/workflow/step-context";
import { ownUncommitted, runEndLeaveOut } from "@/workflow/stray-files";
import type { ImplementerReply } from "@/workflow/types";

// nax#3298, with real git: what matters is which files each commit holds.

const original = { ..._workflowDeps };
const originalSetup = { ..._newPackageSetupDeps };
const dirs: string[] = [];
afterEach(() => {
  Object.assign(_workflowDeps, original);
  Object.assign(_newPackageSetupDeps, originalSetup);
  for (const dir of dirs.splice(0)) cleanupTempDir(dir);
});

const done: ImplementerReply = { status: "DONE", commits: [], testSummary: "ok", interrupted: false };
const implement = { kind: "implement" } as const;

function git(dir: string, ...args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd: dir, env: gitSpawnEnv() });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} exited ${proc.exitCode}`);
  return proc.stdout.toString().trim();
}

function write(dir: string, rel: string, content: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), content);
}

/** A repo with one commit, and a story context whose call context carries the run's runtime. */
function setup(): { dir: string; sc: StepContext } {
  const dir = makeTempDir("wf-stray-");
  dirs.push(dir);
  git(dir, "init", "-q");
  git(dir, "config", "user.email", "t@t");
  git(dir, "config", "user.name", "t");
  write(dir, "a.txt", "one\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "seed");
  const sc = makeStepContext({
    callCtx: makeMockCallContext(),
    projectDir: dir,
    workdir: dir,
    base: git(dir, "rev-parse", "HEAD"),
    reportPath: join(dir, ".nax", "report.md"),
  });
  return { dir, sc };
}

function turn(sc: StepContext, work: () => void, reply: Partial<ImplementerReply> | Error = {}) {
  _workflowDeps.callOp = makeScriptedCallOp(() => {
    work();
    if (reply instanceof Error) throw reply;
    return { ...done, ...reply };
  });
  return runImplementerTurn(sc, implement);
}

const committed = (dir: string) => git(dir, "show", "--name-only", "--format=", "HEAD").split("\n").toSorted();

/** The run-end commit as `runner-completion` makes it. */
async function runEnd(dir: string, sc: StepContext): Promise<void> {
  const leaveOut = await runEndLeaveOut(sc.callCtx.runtime, dir);
  await autoCommitIfDirty(dir, "run.complete", "run-summary", "f", false, undefined, leaveOut);
}

describe("stray files and the implementer's auto-commit", () => {
  test("files from before the first turn, such as a baseline test run's, stay out", async () => {
    const { dir, sc } = setup();
    write(dir, "tmp/baseline.log", "x");
    const out = await turn(sc, () => write(dir, "src/new.ts", "x"));
    expect(out.autoCommitted).toBe(true);
    expect(committed(dir)).toEqual(["src/new.ts"]);
  });

  test("files a gate left between two turns stay out, across stories", async () => {
    const { dir, sc } = setup();
    await turn(sc, () => write(dir, "src/one.ts", "x"));
    write(dir, "tmp/repo.git/HEAD", "x");
    await turn(makeStepContext({ ...sc, story: { ...sc.story, id: "US-002" } }), () => write(dir, "src/two.ts", "x"));
    expect(committed(dir)).toEqual(["src/two.ts"]);
    expect(existsSync(join(dir, "tmp/repo.git/HEAD"))).toBe(true);
  });

  test.each([
    ["interrupted", { interrupted: true }],
    ["failed", { failure: "quota" }],
    ["thrown", new Error("503")],
  ] as const)("new files of a turn that %s are still committed by the next one", async (_name, reply) => {
    const { dir, sc } = setup();
    await turn(sc, () => write(dir, "src/half.ts", "x"), reply);
    write(dir, "tmp/gate.log", "x");
    await turn(sc, () => write(dir, "src/rest.ts", "x"));
    expect(committed(dir)).toEqual(["src/half.ts", "src/rest.ts"]);
  });

  test("the interrupt fallback commits the interrupted turn's files and not the strays", async () => {
    const { dir, sc } = setup();
    write(dir, "tmp/baseline.log", "x");
    await turn(sc, () => write(dir, "src/half.ts", "x"), { interrupted: true });
    expect(await autoCommitTurnEdits(sc)).toBe(true);
    expect(committed(dir)).toEqual(["src/half.ts"]);
  });

  test("a stray the turn edits or stages is its work from then on", async () => {
    const { dir, sc } = setup();
    write(dir, "edited.txt", "x");
    write(dir, "staged.txt", "x");
    await turn(
      sc,
      () => {
        write(dir, "edited.txt", "x and more");
        git(dir, "add", "staged.txt");
      },
      { interrupted: true },
    );
    await turn(sc, () => undefined);
    expect(committed(dir)).toEqual(["edited.txt", "staged.txt"]);
  });

  test("a stray that a gate writes again between turns stays a stray", async () => {
    const { dir, sc } = setup();
    write(dir, "coverage/index.html", "1");
    await turn(sc, () => write(dir, "src/one.ts", "x"));
    write(dir, "coverage/index.html", "second run");
    await turn(sc, () => write(dir, "src/two.ts", "x"));
    expect(committed(dir)).toEqual(["src/two.ts"]);
  });

  test("a lockfile that nax's setup of a new package writes between turns is committed", async () => {
    const { dir, sc } = setup();
    const { runtime } = sc.callCtx;
    await turn(sc, () => write(dir, "packages/new/package.json", "{}"));
    write(dir, "tmp/gate.log", "x");
    markNewPackageDirs(runtime, [join(dir, "packages/new")]);
    _newPackageSetupDeps.spawn = makeSpawn(() => {
      write(dir, "packages/new/new.lock", "x");
      return "";
    }).spawn;
    await maybeRunNewPackageSetup({
      runtime,
      storyId: "US-001",
      packageDir: join(dir, "packages/new"),
      setupCommand: "pm install",
    });
    await turn(sc, () => write(dir, "src/two.ts", "x"));
    expect(committed(dir)).toEqual(["packages/new/new.lock", "src/two.ts"]);
  });

  test("an edit to a stray is not lost when the tree cannot be read at the end of the turn", async () => {
    const { dir, sc } = setup();
    write(dir, "edited.txt", "x");
    const real = _workflowDeps.git;
    await turn(sc, () => {
      write(dir, "edited.txt", "x and more");
      _workflowDeps.git = async () => ({ stdout: "", stderr: "index locked", exitCode: 128 });
    });
    _workflowDeps.git = real;
    await turn(sc, () => undefined);
    expect(committed(dir)).toEqual(["edited.txt"]);
  });

  test("only strays left: no commit, and none is claimed", async () => {
    const { dir, sc } = setup();
    write(dir, "tmp/baseline.log", "x");
    expect((await turn(sc, () => undefined)).autoCommitted).toBe(false);
    expect(git(dir, "rev-parse", "HEAD")).toBe(sc.base);
  });

  test("a tree that cannot be read around a turn never costs the turn its files", async () => {
    const { dir, sc } = setup();
    const real = _workflowDeps.git;
    await turn(sc, () => {
      write(dir, "src/half.ts", "x");
      _workflowDeps.git = async () => ({ stdout: "", stderr: "index locked", exitCode: 128 });
    });
    _workflowDeps.git = real;
    await turn(sc, () => write(dir, "src/rest.ts", "x"));
    expect(committed(dir)).toEqual(["src/half.ts", "src/rest.ts"]);
  });
});

describe("stray files and the run-end commit", () => {
  test("leaves out strays from before, between and after the turns, and takes unfinished work", async () => {
    const { dir, sc } = setup();
    write(dir, "tmp/baseline.log", "x");
    await turn(sc, () => write(dir, "src/half.ts", "x"), { interrupted: true });
    write(dir, "tmp/last-gate.log", "x");
    await runEnd(dir, sc);
    expect(committed(dir)).toEqual(["src/half.ts"]);
    expect(git(dir, "status", "--porcelain")).toBe("?? tmp/");
  });

  test("nothing to leave out on a run without strays", async () => {
    const { dir, sc } = setup();
    await turn(sc, () => write(dir, "src/half.ts", "x"), { interrupted: true });
    expect(await runEndLeaveOut(sc.callCtx.runtime, dir)).toEqual([]);
  });
});

describe("stray files are not the implementer's uncommitted work", () => {
  test("they are missing from the dirty list, the changed files and the work evidence", async () => {
    const { dir, sc } = setup();
    write(dir, "tmp/baseline.log", "x");
    await turn(sc, () => undefined);
    expect(await ownUncommitted(sc)).toEqual([]);
    expect(await storyChangedFiles(sc)).toEqual([]);
    expect(await storyWorkEvidence(sc)).toBe(false);
    write(dir, "a.txt", "edited\n");
    expect(await ownUncommitted(sc)).toEqual(["a.txt"]);
    expect(await storyWorkEvidence(sc)).toBe(true);
    rmSync(join(dir, "tmp"), { recursive: true });
    expect(await ownUncommitted(sc)).toEqual(["a.txt"]);
  });
});
