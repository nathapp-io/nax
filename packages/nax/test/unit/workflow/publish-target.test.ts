/**
 * US-003 — publishing opens the PR against `workflow.prBase` and refuses a target it cannot use.
 *
 * Two halves, both reached through `publish`, which is the entry point that owns the PR calls and the
 * target checks:
 * - `prMode` threads `prBase` into the `pr` object, so both `openDraftFinishPr` (the draft) and
 *   `openOrPromotePr` (via `finishPr`) carry it as `base`. The key is absent when `prBase` is unset.
 * - the moved `publishTarget` refuses when the run branch *is* the PR base, and when
 *   `refs/remotes/origin/<prBase>` does not resolve. Both end the publish `local-only` before anything
 *   is pushed, in `pr` and `push` mode alike.
 *
 * `wireFinalize`'s default `_workflowDeps.git` answers `{ stdout: "", exitCode: 0 }`, so the base ref
 * resolves unless a test overrides the `rev-parse` reply; its `openDraftFinishPr` / `openOrPromotePr`
 * stubs log only the body, so the `base` ACs re-assign those two fields to capture the args object.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { assertDefined, makeFeatureContext, makeFinalizeAdvisor, wireFinalize } from "@test/helpers";
import type { WorkflowConfig } from "@/config";
import type { OpenOrPromoteArgs } from "@/finish/pr/open";
import type { FeatureContext } from "@/workflow/feature-context";
import { _featureDeps } from "@/workflow/feature-deps";
import { newFeatureRecord } from "@/workflow/feature-record";
import { type PublishInput, publish } from "@/workflow/finalize";
import { _workflowDeps } from "@/workflow/step-context";
import type { StorySummary } from "@/workflow/types";

const originalFeature = { ..._featureDeps };
const originalWorkflow = { ..._workflowDeps };
afterEach(() => {
  Object.assign(_featureDeps, originalFeature);
  Object.assign(_workflowDeps, originalWorkflow);
});

const PR_URL = "https://gh/pr/7";
const BRANCH_IS_BASE = 'branch "dev" is the PR base (workflow.prBase)';
const BASE_NOT_FOUND = 'PR base "dev" not found at origin/dev';

const done: StorySummary = { id: "US-001", title: "A", state: "complete", rounds: 1, unreviewed: false, flagged: 0 };
const greenRecord = {
  ...newFeatureRecord({ now: "t", seed: "s", minors: [] }),
  reviewRan: true,
  finalGates: { ran: ["build", "test"], failing: [] },
};

function input(over: Partial<PublishInput> = {}): PublishInput {
  return {
    record: greenRecord,
    stories: [done],
    flagged: 0,
    advisor: makeFinalizeAdvisor(true),
    preflight: null,
    ...over,
  };
}

/** `fc` with the given `workflow` overrides (absent `prBase` stays absent). */
function withWorkflow(fc: FeatureContext, over: Partial<WorkflowConfig>): FeatureContext {
  return { ...fc, workflow: { ...fc.workflow, ...over } };
}

/** A `github` context on `branch` with `workflow.prBase` set to `dev`. */
function prBaseContext(branch: string, publishMode: "pr" | "push" = "pr"): FeatureContext {
  return withWorkflow(makeFeatureContext({ branch }), { prBase: "dev", publish: publishMode });
}

/** What the two captured PR-args objects are read as: the base key, present or not. */
interface CapturedPrArgs {
  readonly base?: string;
}

/**
 * Re-wire the two PR calls so each one records the args object it was handed. The args object itself
 * is kept (not a copy) because AC-10 is about the key being *absent*, which a spread would preserve
 * but a normalising mapper would not.
 */
function capturePrCalls(): { draft: () => CapturedPrArgs; promote: () => CapturedPrArgs } {
  let draftArgs: CapturedPrArgs | undefined;
  let promoteArgs: CapturedPrArgs | undefined;
  _featureDeps.openDraftFinishPr = async (args) => {
    draftArgs = args;
    return { url: PR_URL };
  };
  type Kept = { status: "draft" | "already-ready"; url?: string };
  type Ready = { status: "opened" | "promoted" | "already-ready"; url?: string };
  async function capturePromote(args: OpenOrPromoteArgs & { keepDraft: true }): Promise<Kept>;
  async function capturePromote(args: OpenOrPromoteArgs & { keepDraft?: false }): Promise<Ready>;
  async function capturePromote(args: OpenOrPromoteArgs): Promise<Kept | Ready>;
  async function capturePromote(args: OpenOrPromoteArgs): Promise<Kept | Ready> {
    promoteArgs = args;
    return args.keepDraft ? { status: "draft", url: PR_URL } : { status: "promoted", url: PR_URL };
  }
  _featureDeps.openOrPromotePr = capturePromote;
  return {
    draft: () => {
      const captured = draftArgs;
      assertDefined(captured, "openDraftFinishPr was never called");
      return captured;
    },
    promote: () => {
      const captured = promoteArgs;
      assertDefined(captured, "openOrPromotePr was never called");
      return captured;
    },
  };
}

/** `_workflowDeps.git` whose `refs/remotes/origin/<prBase>` probe exits non-zero; everything else is clean. */
function missingOriginRef(prBase: string, seen?: string[][]): void {
  const ref = `refs/remotes/origin/${prBase}`;
  _workflowDeps.git = async (args) => {
    seen?.push(args);
    return { stdout: "", exitCode: args.includes(ref) ? 1 : 0 };
  };
}

describe("publish threads workflow.prBase into both PR calls (US-003)", () => {
  test("AC-8 the draft PR is opened against prBase", async () => {
    wireFinalize({ ci: "green" });
    const prCalls = capturePrCalls();
    const out = await publish(prBaseContext("feat/x"), input());
    expect(out.outcome).toBe("ready");
    expect(prCalls.draft().base).toBe("dev");
  });

  test("AC-9 the promoted PR is created against prBase", async () => {
    wireFinalize({ ci: "green" });
    const prCalls = capturePrCalls();
    const out = await publish(prBaseContext("feat/x"), input());
    expect(out.outcome).toBe("ready");
    expect(prCalls.promote().base).toBe("dev");
  });

  test("AC-10 no prBase leaves the base key absent, not undefined", async () => {
    wireFinalize({ ci: "green" });
    const prCalls = capturePrCalls();
    const out = await publish(withWorkflow(makeFeatureContext(), { publish: "pr" }), input());
    // Both calls really ran (a ready publish drafts and then promotes), so their absence of `base` is
    // the key being absent, not the capture never happening. `base: undefined` would fail here.
    expect(out.outcome).toBe("ready");
    expect(Object.hasOwn(prCalls.draft(), "base")).toBe(false);
    expect(Object.hasOwn(prCalls.promote(), "base")).toBe(false);
  });
});

describe("publish refuses an unusable PR base (US-003)", () => {
  test("AC-11 a run branch that is the PR base ends local-only", async () => {
    wireFinalize();
    const out = await publish(prBaseContext("dev"), input());
    expect(out).toMatchObject({ outcome: "local-only", ci: "skipped" });
    expect(out.reasons).toContain(BRANCH_IS_BASE);
  });

  test("AC-12 that refusal never pushes and never asks the forge", async () => {
    const calls = wireFinalize();
    let detected = 0;
    _featureDeps.detectForge = async () => {
      detected += 1;
      return "github";
    };
    await publish(prBaseContext("dev"), input());
    expect(calls.map((c) => c.name)).not.toContain("push");
    expect(detected).toBe(0);
  });

  test("AC-13 an origin ref that does not resolve ends local-only", async () => {
    wireFinalize();
    const probes: string[][] = [];
    missingOriginRef("dev", probes);
    const out = await publish(prBaseContext("feat/x"), input());
    expect(out).toMatchObject({ outcome: "local-only", ci: "skipped" });
    expect(out.reasons).toContain(BASE_NOT_FOUND);
    expect(probes).toContainEqual(["rev-parse", "--verify", "--quiet", "refs/remotes/origin/dev"]);
  });

  test("AC-14 the missing-base refusal never pushes", async () => {
    const calls = wireFinalize();
    missingOriginRef("dev");
    await publish(prBaseContext("feat/x"), input());
    expect(calls.map((c) => c.name)).not.toContain("push");
    expect(calls.map((c) => c.name)).toEqual(["ledger"]);
  });

  test("AC-15 push mode refuses a run branch that is the PR base", async () => {
    const calls = wireFinalize();
    const out = await publish(prBaseContext("dev", "push"), input());
    expect(out).toMatchObject({ outcome: "local-only", ci: "skipped" });
    expect(out.reasons).toContain(BRANCH_IS_BASE);
    expect(calls.map((c) => c.name)).toEqual(["ledger"]);
  });

  test("AC-16 push mode refuses a missing origin ref", async () => {
    const calls = wireFinalize();
    missingOriginRef("dev");
    const out = await publish(prBaseContext("feat/x", "push"), input());
    expect(out).toMatchObject({ outcome: "local-only", ci: "skipped" });
    expect(out.reasons).toContain(BASE_NOT_FOUND);
    expect(calls.map((c) => c.name)).toEqual(["ledger"]);
  });

  // Brief scope, no AC of its own: git did not answer at all (a missing binary, a killed subprocess),
  // which is not proof the ref exists — so it takes the same "not found" arm as a non-zero exit.
  test("a rejected ref probe reads as not found", async () => {
    const calls = wireFinalize();
    _workflowDeps.git = async (args) => {
      if (args.includes("refs/remotes/origin/dev")) throw new Error("git binary not found");
      return { stdout: "", exitCode: 0 };
    };
    const out = await publish(prBaseContext("feat/x"), input());
    expect(out).toMatchObject({ outcome: "local-only", ci: "skipped" });
    expect(out.reasons).toContain(BASE_NOT_FOUND);
    expect(calls.map((c) => c.name)).toEqual(["ledger"]);
  });
});
