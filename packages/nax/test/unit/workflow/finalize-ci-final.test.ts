/**
 * US-004 (ci-final-head): a publish in `workflow.ci.mode: "final"` runs CI once, on the head that
 * is about to be marked ready, records that run's identity, and forwards its pipeline id to the CI
 * repair reads.
 *
 * The publish triggers are `publish` (final-mode branch, AC-1..AC-11, AC-16, AC-19), the CI repair
 * reads that follow it (AC-12, AC-13, AC-14, AC-17) and the publish step's record patch and graph
 * node (AC-15, AC-18).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  assertDefined,
  makeAdviceDecision,
  makeFeatureContext,
  makeFeatureMachineHarness,
  withTempDir,
  withWarnSpy,
} from "@test/helpers";
import type { Advisor } from "@/advisor";
import type { OpenOrPromoteArgs } from "@/finish/pr/open";
import type { FailedCheck, ForgeDeps, ForgeRunResult, PrRef } from "@/forge";
import { ciReason } from "@/workflow/approval";
import type { FeatureLimits } from "@/workflow/branch-fix-rounds";
import { _ciFailuresDeps, readCiFailuresFor } from "@/workflow/ci-failures";
import type { FinalCiOutcome, FinalCiRun } from "@/workflow/ci-final";
import { _ciWaitDeps, type CiWaitResult } from "@/workflow/ci-wait";
import type { FeatureContext } from "@/workflow/feature-context";
import { _featureDeps } from "@/workflow/feature-deps";
import { FEATURE_GRAPH } from "@/workflow/feature-graph";
import { newFeatureRecord } from "@/workflow/feature-record";
import { publishStep } from "@/workflow/feature-steps";
import { type PublishInput, type PublishOutcome, publish } from "@/workflow/finalize";
import { finalModeCi } from "@/workflow/finalize-ci-final";
import { _workflowDeps } from "@/workflow/step-context";
import type { CiFinalRecord, WorkflowFeatureRecord } from "@/workflow/types";

const saved = {
  feature: { ..._featureDeps },
  workflow: { ..._workflowDeps },
  ci: { ..._ciWaitDeps },
  failures: { ..._ciFailuresDeps },
};
afterEach(() => {
  Object.assign(_featureDeps, saved.feature);
  Object.assign(_workflowDeps, saved.workflow);
  Object.assign(_ciWaitDeps, saved.ci);
  Object.assign(_ciFailuresDeps, saved.failures);
});

const PR_URL = "https://github.com/o/r/pull/7";
const HEAD = "0123456789abcdef0123456789abcdef01234567";
/** The head another push leaves on the PR: the final run tested `HEAD`, not this. */
const OTHER_HEAD = "fedcba9876543210fedcba9876543210fedcba98";
/** The PR head read that fails: the forge CLI refuses it, so no head is known. */
const UNREADABLE_HEAD = "!unreadable";
const RUN_URL = "https://github.com/o/r/actions/runs/77";
const RUN: FinalCiRun = { id: "77", url: RUN_URL };
const FINAL_RUN: CiFinalRecord = { workflow: "ci.yml", run: { id: "9", url: RUN_URL } };
/** The real draft opener, kept before a `wire()` replaces it: B3's test runs the opener itself. */
const REAL_OPEN_DRAFT = _featureDeps.openDraftFinishPr;

const GREEN_RUN: FinalCiOutcome = {
  result: { outcome: "green", detail: `final CI run passed: ${RUN_URL}` },
  run: RUN,
  started: true,
};

const FAILED_RUN: FinalCiOutcome = {
  result: { outcome: "failed", detail: `final CI run failed (failure): ${RUN_URL}` },
  run: RUN,
  started: true,
};

const UNUSED_FORGE: ForgeDeps = {
  run: async () => {
    throw new Error("the forge must not be called");
  },
  readText: async () => null,
};

interface WireOpts {
  /** `workflow.ci.mode`; absent is final mode, the branch under test. */
  readonly mode?: "per-push" | "final";
  readonly publish?: "pr" | "push";
  readonly approved?: boolean;
  readonly record?: Partial<WorkflowFeatureRecord>;
  readonly finalOutcome?: FinalCiOutcome;
  readonly waitOutcome?: CiWaitResult;
  readonly timeouts?: { readonly ciWaitMs: number; readonly ciPollMs: number };
  readonly commentThrows?: boolean;
  /** The sha `git rev-parse HEAD` answers. Default `HEAD`. */
  readonly head?: string;
  /** What the live PR head read answers: a sha, or `UNREADABLE_HEAD` for a forge refusal. */
  readonly prHead?: string;
  /**
   * Successive answers to the live PR head read, for a push between two reads (B2): the last one
   * repeats. Takes precedence over `prHead`.
   */
  readonly prHeads?: readonly string[];
  /** True when the branch already has an open PR, so the draft opener names no URL (B3). */
  readonly existingDraft?: boolean;
  /** True when no PR exists and the draft creation fails, so the opener names no URL (B8). */
  readonly draftCreationFails?: boolean;
  /** What the branch's PR lookup reports as its `state`, when a case varies it (B8). */
  readonly branchState?: string;
  /** True to run the real promote read-and-write path instead of the stub (B2, B8). */
  readonly realPromote?: boolean;
  /** The project directory the publish runs against. Default `"/project"`. */
  readonly projectDir?: string;
  /** True when the ledger commit throws, leaving the rulings it wrote off the branch (B5). */
  readonly ledgerFails?: boolean;
}

/**
 * What `gh pr view` answers: the live PR head for a head read (`readPrHeadSha`), the branch PR's
 * draft state for the real promotion's view, and the PR's URL for the branch read that resolves an
 * already-open draft. A refused head read is exit 1, so the head is unknown rather than invented.
 */
function prView(cmd: string[], nextHead: () => string, branchState: string | undefined): ForgeRunResult {
  const fields = cmd.at(-1) ?? "";
  if (fields === "headRefOid") {
    const prHead = nextHead();
    if (prHead === UNREADABLE_HEAD) {
      return { exitCode: 1, stdout: "", stderr: "gh: HTTP 403: Resource not accessible by integration" };
    }
    return { exitCode: 0, stdout: JSON.stringify({ headRefOid: prHead }), stderr: "" };
  }
  if (fields === "isDraft,url,state") {
    return { exitCode: 0, stdout: JSON.stringify({ isDraft: true, url: PR_URL, state: "OPEN" }), stderr: "" };
  }
  const state = branchState === undefined ? {} : { state: branchState };
  return { exitCode: 0, stdout: JSON.stringify({ url: PR_URL, ...state }), stderr: "" };
}

/** A publish with every seam stubbed: the forge, git, the advisor and both CI paths. */
function wire(opts: WireOpts = {}) {
  const finalCalls: Parameters<typeof _featureDeps.runFinalCi>[0][] = [];
  const waitCalls: Parameters<typeof _featureDeps.waitForChecks>[2][] = [];
  const comments: { ref: PrRef; body: string }[] = [];
  const promote: { keepDraft?: boolean }[] = [];
  const forgeCalls: string[][] = [];
  const asked: string[] = [];
  const head = opts.head ?? HEAD;
  const heads = opts.prHeads ?? [opts.prHead ?? head];
  let headIndex = 0;
  const nextHead = (): string => {
    const value = heads[Math.min(headIndex, heads.length - 1)] ?? head;
    headIndex += 1;
    return value;
  };
  _workflowDeps.git = async (args) =>
    args[0] === "rev-parse" && args[1] === "HEAD"
      ? { exitCode: 0, stdout: head, stderr: "" }
      : { exitCode: 0, stdout: "", stderr: "" };
  _workflowDeps.readTrustedDecisions = async () => [];
  _workflowDeps.resolveFeatureSpec = async () => ({ specSource: null });
  _featureDeps.detectForge = async () => "github";
  _featureDeps.commitLedger = async () => {
    if (opts.ledgerFails === true) throw new Error("git: Unable to create index.lock");
    return false;
  };
  _featureDeps.commitAndPush = async () => ({ committed: false, pushed: true });
  // B3: an existing draft PR is what the real opener reports with `null` — its PR is resolved by branch.
  // B8: a draft creation that failed is the same `null`, with no PR on the branch at all.
  const realOpener = opts.existingDraft === true || opts.draftCreationFails === true;
  _featureDeps.openDraftFinishPr = realOpener ? REAL_OPEN_DRAFT : async () => ({ url: PR_URL });
  type Kept = { status: "draft"; url: string };
  type Ready = { status: "promoted"; url: string };
  async function promotePr(args: OpenOrPromoteArgs & { keepDraft: true }, deps: ForgeDeps): Promise<Kept>;
  async function promotePr(args: OpenOrPromoteArgs & { keepDraft?: false }, deps: ForgeDeps): Promise<Ready>;
  async function promotePr(args: OpenOrPromoteArgs, deps: ForgeDeps): Promise<Kept | Ready>;
  async function promotePr(args: OpenOrPromoteArgs, _deps?: ForgeDeps): Promise<Kept | Ready> {
    promote.push({ keepDraft: args.keepDraft });
    return args.keepDraft === true ? { status: "draft", url: PR_URL } : { status: "promoted", url: PR_URL };
  }
  if (opts.realPromote !== true) _featureDeps.openOrPromotePr = promotePr;
  _featureDeps.forge = {
    explicitKind: async () => "github",
    run: async (cmd) => {
      forgeCalls.push(cmd);
      if (cmd[0] === "git" && cmd[1] === "remote" && cmd[2] === "get-url") {
        return { exitCode: 0, stdout: "git@github.com:o/r.git\n", stderr: "" };
      }
      if (cmd[0] === "gh" && cmd[1] === "pr" && cmd[2] === "view")
        return prView(cmd, nextHead, opts.branchState ?? "OPEN");
      if (cmd[0] === "gh" && cmd[1] === "pr" && cmd[2] === "list") {
        return { exitCode: 0, stdout: JSON.stringify(opts.existingDraft === true ? [{ number: 7 }] : []), stderr: "" };
      }
      // The real promotion's two writes: the ready flip and the body edit it performs after it.
      if (cmd[0] === "gh" && cmd[1] === "pr" && (cmd[2] === "ready" || cmd[2] === "edit")) {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected forge call" };
    },
    readText: async () => null,
  };
  _featureDeps.waitForChecks = async (_forge, _ref, options) => {
    waitCalls.push(options);
    return opts.waitOutcome ?? { outcome: "green", detail: "all checks passed" };
  };
  _featureDeps.runFinalCi = async (target) => {
    finalCalls.push(target);
    return opts.finalOutcome ?? GREEN_RUN;
  };
  _featureDeps.postPrComment = async (ref, body) => {
    if (opts.commentThrows) throw new Error("gh: HTTP 403");
    comments.push({ ref, body });
    return { id: "1" };
  };
  const base = makeFeatureContext({ projectDir: opts.projectDir ?? "/project", branch: "feat/x" });
  const fc: FeatureContext = {
    ...base,
    workflow: {
      ...base.workflow,
      ci: { mode: opts.mode ?? "final", dispatchWorkflow: "ci.yml" },
      ...(opts.publish ? { publish: opts.publish } : {}),
      ...(opts.timeouts ? { timeouts: { ...base.workflow.timeouts, ...opts.timeouts } } : {}),
    },
  };
  const advisor: Advisor = {
    advise: async () => {
      asked.push("finish-approval");
      const approved = opts.approved !== false;
      return {
        decision: makeAdviceDecision(
          approved
            ? { action: { type: "approve" }, rationale: "clean" }
            : { id: "D-1", action: { type: "hold", reason: "not yet" }, rationale: "risky" },
        ),
      };
    },
    recordReuse: async () => null,
    adviseBatch: async () => ({ kind: "residual", items: [], diagnoses: {} }),
  };
  const input: PublishInput = {
    record: {
      ...newFeatureRecord({ now: "t", seed: "s", minors: [] }),
      reviewRan: true,
      finalGates: { ran: ["test"], failing: [] },
      ...opts.record,
    },
    stories: [{ id: "US-001", title: "A", state: "complete", rounds: 1, unreviewed: false, flagged: 0 }],
    flagged: 0,
    preflight: null,
    advisor,
  };
  return { fc, input, finalCalls, waitCalls, comments, promote, forgeCalls, asked };
}

describe("publish in final CI mode (US-004)", () => {
  test("AC-1: per-push mode waits for the pushed checks and never runs a final CI", async () => {
    const w = wire({ mode: "per-push" });
    const out = await publish(w.fc, w.input);
    expect(w.waitCalls).toHaveLength(1);
    expect(w.finalCalls).toEqual([]);
    expect(out.outcome).toBe("ready");
  });

  test("AC-2: final mode runs CI once for the pushed HEAD, branch and workflow and never waits per push", async () => {
    const w = wire();
    await publish(w.fc, w.input);
    expect(w.finalCalls).toHaveLength(1);
    expect(w.waitCalls).toEqual([]);
    expect(w.finalCalls[0]).toMatchObject({
      head: HEAD,
      branch: "feat/x",
      workflow: "ci.yml",
      cwd: "/project",
      ref: { forge: "github", host: "github.com", repo: "o/r", number: 7 },
    });
  });

  // The per-push wait is stubbed red and the final run green, so `ready` can only come from the
  // final run's own verdict — the per-push wait is never consulted in final mode.
  test("AC-3: a green final run returns outcome ready", async () => {
    const w = wire({ waitOutcome: { outcome: "failed", detail: "per-push CI failed" } });
    const out = await publish(w.fc, w.input);
    expect(out.outcome).toBe("ready");
  });

  test("AC-4: a failed final run returns outcome draft with ci failed", async () => {
    const w = wire({ finalOutcome: FAILED_RUN });
    const out = await publish(w.fc, w.input);
    expect(out.outcome).toBe("draft");
    expect(out.ci).toBe("failed");
  });

  test("AC-5: a red final-gates record defers CI with its reason and reads no CI", async () => {
    const w = wire({ record: { finalGates: { ran: ["test"], failing: ["test"] } } });
    const out = await publish(w.fc, w.input);
    expect(out.outcome).toBe("draft");
    expect(out.ci).toBe("deferred");
    const reason = ciReason("deferred");
    assertDefined(reason, "the deferred CI reason");
    expect(out.reasons).toContain(reason);
    expect(w.finalCalls).toEqual([]);
    expect(w.waitCalls).toEqual([]);
  });

  test("AC-6: an advisor that does not approve defers CI and reads no CI", async () => {
    const w = wire({ approved: false });
    const out = await publish(w.fc, w.input);
    expect(out.outcome).toBe("draft");
    expect(out.ci).toBe("deferred");
    expect(w.finalCalls).toEqual([]);
    expect(w.waitCalls).toEqual([]);
  });

  test("AC-7: final mode records the run identity, and only the workflow when CI was deferred", async () => {
    const ran = wire();
    expect((await publish(ran.fc, ran.input)).ciFinal).toEqual({ workflow: "ci.yml", run: RUN });
    const deferred = wire({ approved: false });
    expect((await publish(deferred.fc, deferred.input)).ciFinal).toEqual({ workflow: "ci.yml" });
  });

  test("AC-8: per-push mode attaches no ciFinal", async () => {
    const w = wire({ mode: "per-push" });
    const out = await publish(w.fc, w.input);
    expect("ciFinal" in out).toBe(false);
  });

  test("AC-9: a started green final run posts one PR comment naming head, verdict and run", async () => {
    const w = wire();
    await publish(w.fc, w.input);
    expect(w.comments).toHaveLength(1);
    expect(w.comments[0]?.body).toBe(`nax final CI run on ${HEAD.slice(0, 12)}: green - ${RUN_URL}`);
    expect(w.comments[0]?.ref).toEqual({ forge: "github", host: "github.com", repo: "o/r", number: 7 });
  });

  // A head whose final run already failed is reused (`started: false`), so nothing new started and
  // no comment is posted — and the reused verdict, not the per-push wait, decides the outcome.
  test("AC-10: a final run that was not started posts no comment", async () => {
    const w = wire({
      finalOutcome: { ...FAILED_RUN, started: false },
      waitOutcome: { outcome: "green", detail: "all checks passed" },
    });
    const out = await publish(w.fc, w.input);
    expect(w.comments).toEqual([]);
    expect(out.outcome).toBe("draft");
    expect(out.ci).toBe("failed");
  });

  test("AC-11: a failed comment only warns — the green final run still promotes the PR", async () => {
    const w = wire({ commentThrows: true });
    await withWarnSpy(async (warn) => {
      const out = await publish(w.fc, w.input);
      expect(out.outcome).toBe("ready");
      expect(warn.mock.calls).toHaveLength(1);
      expect(warn.mock.calls[0]?.[1]).toContain("final CI run");
    });
  });

  test("AC-16: publish push mode keeps the per-push wait in final mode", async () => {
    const w = wire({ publish: "push" });
    const out = await publish(w.fc, w.input);
    expect(w.waitCalls).toHaveLength(1);
    expect(w.finalCalls).toEqual([]);
    expect(out.outcome).toBe("pushed");
  });

  test("AC-19: the final run gets the configured CI wait timeout and poll cadence", async () => {
    const w = wire({ timeouts: { ciWaitMs: 1234, ciPollMs: 56 } });
    await publish(w.fc, w.input);
    expect(w.finalCalls[0]).toMatchObject({ timeoutMs: 1234, pollMs: 56 });
  });

  // B2: the run was started on the pushed HEAD, but the PR is promoted by branch. Another push
  // during the final CI wait moves the PR off that HEAD, so a green run is refused for it.
  test("B2: a PR head that moved during the final CI wait keeps the PR a draft", async () => {
    const w = wire({ prHead: OTHER_HEAD });
    const out = await publish(w.fc, w.input);
    expect(out.outcome).toBe("draft");
    expect(out.ci).toBe("unavailable");
    expect(out.ciDetail).toContain(OTHER_HEAD.slice(0, 12));
    expect(out.ciDetail).toContain(HEAD.slice(0, 12));
    expect(w.promote).toEqual([{ keepDraft: true }]);
  });

  test("B2: a PR head that cannot be read after a green final run keeps the PR a draft", async () => {
    const w = wire({ prHead: UNREADABLE_HEAD });
    const out = await publish(w.fc, w.input);
    expect(out.outcome).toBe("draft");
    expect(out.ci).toBe("unavailable");
    expect(out.ciDetail).toContain("could not be read");
    expect(w.promote).toEqual([{ keepDraft: true }]);
  });

  // B2 does not touch a head the PR still holds: the same read answers HEAD and the run promotes.
  test("B2: a PR head that still holds the tested HEAD promotes as before", async () => {
    const w = wire();
    const out = await publish(w.fc, w.input);
    expect(out.outcome).toBe("ready");
    expect(w.promote).toEqual([{ keepDraft: false }]);
  });

  // B3: the normal second publish — a CI repair pushed a new head onto a PR that is already open.
  // `openDraftFinishPr` opens nothing for a branch that has a PR and names no URL; the PR is then
  // resolved by branch, so the repaired head gets its own final run instead of "no URL".
  test("B3: a repair push's second publish gets its final run on the PR that is already open", async () => {
    const failed = wire({ existingDraft: true, finalOutcome: FAILED_RUN });
    const first = await publish(failed.fc, failed.input);
    expect(first.outcome).toBe("draft");
    expect(first.ci).toBe("failed");
    expect(failed.finalCalls).toHaveLength(1);
    expect(failed.finalCalls[0]?.head).toBe(HEAD);

    const repaired = wire({ existingDraft: true, head: OTHER_HEAD });
    const second = await publish(repaired.fc, repaired.input);
    expect(repaired.finalCalls).toHaveLength(1);
    expect(repaired.finalCalls[0]?.head).toBe(OTHER_HEAD);
    expect(repaired.finalCalls[0]?.ref).toEqual(failed.finalCalls[0]?.ref);
    expect(second.outcome).toBe("ready");
    expect(second.ciFinal).toEqual({ workflow: "ci.yml", run: RUN });
  });

  // B2: the post-CI head check passed, then a push moved the PR before the promotion's own head read.
  // `openOrPromotePr` promotes by branch, so the tested sha rides into it and the ready write is
  // refused for the moved head: the PR stays a draft and no `gh pr ready` runs.
  test("B2: a push after the post-CI head check never marks the PR ready", async () => {
    const w = wire({ realPromote: true, prHeads: [HEAD, OTHER_HEAD] });
    const out = await publish(w.fc, w.input);
    expect(out.outcome).toBe("draft");
    expect(out.ci).toBe("green");
    const reasons = out.reasons.join(" ");
    expect(reasons).toContain(OTHER_HEAD.slice(0, 12));
    expect(reasons).toContain(HEAD.slice(0, 12));
    expect(w.forgeCalls.some((cmd) => cmd[2] === "ready")).toBe(false);
    expect(w.forgeCalls.some((cmd) => cmd[2] === "edit")).toBe(false);
  });

  // B2 carries the tested sha into the same promotion: while the PR still holds that head, the real
  // `openOrPromotePr` promotes exactly as it did before.
  test("B2: a promotion whose live head is still the tested HEAD marks the PR ready", async () => {
    const w = wire({ realPromote: true, prHeads: [HEAD, HEAD] });
    const out = await publish(w.fc, w.input);
    expect(out.outcome).toBe("ready");
    expect(w.forgeCalls.some((cmd) => cmd[2] === "ready")).toBe(true);
  });

  // B8: the draft opener failed and named no URL, and the branch lookup answers a PR the forge has
  // already closed (or merged). There is no open draft to run final CI for, and nothing to comment on.
  test.each(["CLOSED", "MERGED"])(
    "B8: a %s branch lookup after a failed draft creation starts no final CI and posts no comment",
    async (state) => {
      const w = wire({ draftCreationFails: true, branchState: state });
      const out = await publish(w.fc, w.input);
      expect(out.outcome).toBe("draft");
      expect(out.ci).toBe("unavailable");
      expect(out.ciDetail).toContain("no URL");
      expect(w.finalCalls).toEqual([]);
      expect(w.comments).toEqual([]);
    },
  );

  // B5: the advisor approved, but the ledger commit failed and the branch is missing rulings, so the
  // PR is already a draft on its own reasons. CI is not the last blocker: it is deferred, not started.
  test("B5: a failed ledger commit with missing rulings defers CI and starts no final run", async () => {
    await withTempDir(async (dir) => {
      await Bun.write(join(dir, ".nax", "features", "f", "decisions.jsonl"), '{"decisionId":"D-1"}\n');
      const w = wire({ ledgerFails: true, projectDir: dir });
      const out = await publish(w.fc, w.input);
      expect(out.outcome).toBe("draft");
      expect(out.ci).toBe("deferred");
      const reason = ciReason("deferred");
      assertDefined(reason, "the deferred CI reason");
      expect(out.reasons).toContain(reason);
      expect(w.finalCalls).toEqual([]);
      expect(w.waitCalls).toEqual([]);
    });
  });
});

describe("final CI branch lookup requires an explicitly open PR/MR", () => {
  test.each(["github", "gitlab"] as const)("%s: accepts its explicit open state and PR/MR URL", async (forge) => {
    const w = wire({ finalOutcome: FAILED_RUN });
    const url = forge === "github" ? PR_URL : "https://gitlab.example.com/o/r/-/merge_requests/7";
    _featureDeps.forge.explicitKind = async () => forge;
    _featureDeps.forge.run = async (cmd) => ({
      exitCode: 0,
      stderr: "",
      stdout:
        cmd[2] === "view"
          ? JSON.stringify(forge === "github" ? { url, state: "OPEN" } : { web_url: url, state: "opened" })
          : forge === "github"
            ? "git@github.com:o/r.git"
            : "git@gitlab.example.com:o/r.git",
    });
    const out = await finalModeCi({
      fc: w.fc,
      forge,
      blocked: false,
      approval: { approved: true, rationale: "clean" },
    });
    expect(out.ci.outcome).toBe("failed");
    expect(w.finalCalls).toHaveLength(1);
    expect(w.finalCalls[0]?.ref).toMatchObject({ forge, repo: "o/r", number: 7 });
    expect(w.comments).toHaveLength(1);
  });

  test.each(["github", "gitlab"] as const)(
    "%s: rejects unverified responses without dispatch or comments",
    async (forge) => {
      const url = forge === "github" ? PR_URL : "https://gitlab.example.com/o/r/-/merge_requests/7";
      const urlField = forge === "github" ? "url" : "web_url";
      const open = forge === "github" ? "OPEN" : "opened";
      const invalid = [
        JSON.stringify({ [urlField]: url }),
        JSON.stringify({ [urlField]: url, state: "unknown" }),
        JSON.stringify({ [urlField]: url, state: forge === "github" ? "opened" : "OPEN" }),
        `malformed JSON ${url}`,
        JSON.stringify({ [urlField]: url, state: open }).slice(0, -1),
        JSON.stringify({ [urlField]: 7, state: open }),
        JSON.stringify({ [urlField]: "not a URL /pull/7", state: open }),
        JSON.stringify({ [urlField]: "https://example.com/not-a-pr", state: open }),
        JSON.stringify({ [urlField]: "file:///pull/7", state: open }),
        "null",
      ];
      for (const stdout of invalid) {
        const w = wire();
        const run = _featureDeps.forge.run;
        _featureDeps.forge.run = async (cmd, opts) =>
          cmd[2] === "view" && cmd[3] === w.fc.branch ? { exitCode: 0, stdout, stderr: "" } : run(cmd, opts);
        const out = await finalModeCi({
          fc: w.fc,
          forge,
          blocked: false,
          approval: { approved: true, rationale: "clean" },
        });
        expect(out.ci.outcome).toBe("unavailable");
        expect(w.finalCalls).toEqual([]);
        expect(w.comments).toEqual([]);
      }
    },
  );
});

const E2E: FailedCheck = { name: "e2e", excerpt: "boom" };
const LIMITS: FeatureLimits = { maxBranchFixRounds: 2, finalGateRepairRounds: 1, ciRepairRounds: 1 };
const FAILED_FINAL: PublishOutcome = {
  outcome: "draft",
  ci: "failed",
  url: PR_URL,
  reasons: ["CI failed"],
  ciFinal: FINAL_RUN,
};
const FAILED_PER_PUSH: PublishOutcome = {
  outcome: "draft",
  ci: "failed",
  url: PR_URL,
  reasons: ["CI failed"],
};

/** One `publishStep` with the CI reader wired, its head fixed and the outcomes the scenario names. */
function publishHarness(opts: {
  readonly published: PublishOutcome;
  readonly limits?: FeatureLimits;
  readonly record?: WorkflowFeatureRecord;
}) {
  const h = makeFeatureMachineHarness(
    { published: opts.published, ciFailures: [E2E] },
    {
      ...(opts.limits ? { limits: opts.limits } : {}),
      ...(opts.record ? { record: opts.record } : {}),
    },
  );
  const env = { ...h.env, steps: { ...h.env.steps, head: async () => "abc123" } };
  return { ...h, env };
}

describe("the CI repair reads of a publish (US-004 pipeline id)", () => {
  test("AC-12: ciRepairPlan reads the failed checks of the final run's pipeline", async () => {
    const h = publishHarness({ published: FAILED_FINAL, limits: LIMITS });
    await publishStep(h.env, h.env.record);
    expect(h.ciFailureInputs).toEqual([{ url: PR_URL, head: "abc123", pipelineId: "9" }]);
  });

  // The same reader, called for a final-mode publish and a per-push one: the pipeline id reaches
  // only the read of the final run, and the per-push input has no `pipelineId` key at all.
  test("AC-13: ciRepairPlan with no ciFinal sends an input with no pipelineId key", async () => {
    const withFinal = publishHarness({ published: FAILED_FINAL, limits: LIMITS });
    await publishStep(withFinal.env, withFinal.env.record);
    expect(withFinal.ciFailureInputs).toEqual([{ url: PR_URL, head: "abc123", pipelineId: "9" }]);
    const perPush = publishHarness({ published: FAILED_PER_PUSH, limits: LIMITS });
    await publishStep(perPush.env, perPush.env.record);
    const input = perPush.ciFailureInputs[0];
    assertDefined(input, "the CI read input");
    expect(input).toEqual({ url: PR_URL, head: "abc123" });
    expect("pipelineId" in input).toBe(false);
  });

  test("AC-17: ciRemainingAfterRepair reads the final run's pipeline once the allowance is spent", async () => {
    const spent: WorkflowFeatureRecord = {
      ...newFeatureRecord({ now: "t", seed: "seed0", minors: [] }),
      ciRepairRounds: 1,
      ciRepairTargets: [{ name: "e2e" }],
    };
    const h = publishHarness({ published: FAILED_FINAL, limits: LIMITS, record: spent });
    await publishStep(h.env, h.env.record);
    expect(h.ciFailureInputs).toEqual([{ url: PR_URL, head: "abc123", pipelineId: "9" }]);
  });

  test("a read with no pipelineId still passes no options to readFailedChecks", async () => {
    const options: unknown[] = [];
    _ciFailuresDeps.resolvePrRef = async () => ({ forge: "github", host: "github.com", repo: "o/r", number: 7 });
    _ciFailuresDeps.forge = UNUSED_FORGE;
    _ciFailuresDeps.readFailedChecks = async (_ref, _head, _deps, _cwd, opts) => {
      options.push(opts);
      return [];
    };
    await readCiFailuresFor(makeFeatureContext(), { url: PR_URL, head: "abc123" });
    expect(options).toEqual([undefined]);
  });
});

describe("readCiFailuresFor forwards the pipeline id (US-004)", () => {
  test("AC-14: a pipelineId reaches readFailedChecks as its options argument", async () => {
    const calls: { head: string; cwd: string; options: unknown }[] = [];
    _ciFailuresDeps.resolvePrRef = async () => ({ forge: "github", host: "github.com", repo: "o/r", number: 7 });
    _ciFailuresDeps.forge = UNUSED_FORGE;
    _ciFailuresDeps.readFailedChecks = async (_ref, head, _deps, cwd, options) => {
      calls.push({ head, cwd, options });
      return [];
    };
    await readCiFailuresFor(makeFeatureContext({ projectDir: "/project" }), {
      url: PR_URL,
      head: "abc123",
      pipelineId: "9",
    });
    expect(calls).toEqual([{ head: "abc123", cwd: "/project", options: { pipelineId: "9" } }]);
  });
});

describe("the publish step records the final CI identity (US-004)", () => {
  test("AC-15: the publish patch carries the outcome's ciFinal and the node declares it", async () => {
    const h = publishHarness({ published: FAILED_FINAL });
    const out = await publishStep(h.env, h.env.record);
    expect(out.patch.ciFinal).toEqual(FINAL_RUN);
    expect(FEATURE_GRAPH.nodes.publish?.produces).toContain("ciFinal");
  });

  test("AC-18: a per-push publish clears the ciFinal an earlier final-mode publish recorded", async () => {
    const record: WorkflowFeatureRecord = {
      ...newFeatureRecord({ now: "t", seed: "seed0", minors: [] }),
      ciFinal: { workflow: "ci.yml" },
    };
    const h = publishHarness({
      published: { outcome: "ready", ci: "green", url: PR_URL, reasons: [] },
      record,
    });
    const out = await publishStep(h.env, h.env.record);
    expect("ciFinal" in out.patch).toBe(true);
    expect(out.patch.ciFinal).toBeUndefined();
  });
});
