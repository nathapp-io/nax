import { describe, expect, test } from "bun:test";
import { makeNaxConfig } from "@test/helpers";
import { FIELD_DESCRIPTIONS } from "@/cli/config-descriptions";
import {
  isValidDispatchWorkflow,
  isValidPrBase,
  NaxConfigSchema,
  resolveWorkflowConfig,
  WORKFLOW_DEFAULTS,
  WORKFLOW_ITEM_PUBLISH_DEFAULTS,
} from "@/config";
import { pinRootOnlyKeysRaw } from "@/config/root-only-keys";

describe("workflow.prBase", () => {
  test("AC-1: unset workflow.prBase remains undefined", () => {
    const parsed = NaxConfigSchema.safeParse({});
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.workflow.prBase).toBeUndefined();
  });

  test("AC-2: accepts dev", () => {
    const parsed = NaxConfigSchema.safeParse({ workflow: { prBase: "dev" } });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.workflow.prBase).toBe("dev");
  });

  test("AC-3: accepts release/2.0", () => {
    const parsed = NaxConfigSchema.safeParse({ workflow: { prBase: "release/2.0" } });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.workflow.prBase).toBe("release/2.0");
  });

  test.each([
    ["AC-4", "-x"],
    ["AC-5", "a..b"],
    ["AC-6", ""],
    ["AC-7", "dev branch"],
    ["AC-8", "HEAD"],
    ["AC-9", "dev/"],
    ["AC-10", "x.lock"],
    ["AC-11", "a//b"],
  ])("%s rejects invalid branch %j", (_ac, prBase) => expect(isValidPrBase(prBase)).toBe(false));

  test("AC-12: invalid config reports the workflow.prBase path", () => {
    const parsed = NaxConfigSchema.safeParse({ workflow: { prBase: "-x" } });
    expect(parsed.success).toBe(false);
    if (!parsed.success) expect(parsed.error.issues[0]?.path).toEqual(["workflow", "prBase"]);
  });

  test("AC-13: has a non-empty CLI description", () => {
    expect(FIELD_DESCRIPTIONS["workflow.prBase"]?.trim().length).toBeGreaterThan(0);
  });
});

describe("workflow config", () => {
  test("defaults: workflow mode, every workflow default filled (Zod 4 prefault)", () => {
    const parsed = NaxConfigSchema.parse({});
    expect(parsed.execution.mode).toBe("workflow");
    expect(parsed.workflow).toEqual({
      models: {},
      maxFixRounds: 5,
      maxBranchFixRounds: 2,
      finalGateRepairRounds: 1,
      ciRepairRounds: 1,
      preflight: true,
      publish: "pr",
      ci: { mode: "per-push" },
      review: { coverageRetries: 3, parallelWithSuite: false },
      itemPublish: { writeGapMs: 1000, retryBackoffMs: 60000, maxRetries: 2, maxWaitMs: 300000 },
      interruptRetry: { maxAttempts: 1, budgetMultiplier: 0.5 },
      timeouts: {
        implementMs: 3_600_000,
        fixMs: 3_600_000,
        reviewMs: 1_800_000,
        ciWaitMs: 1_200_000,
        ciPollMs: 30_000,
        reportMs: 600_000,
      },
    });
  });

  test("AC-1: workflow.publish defaults to pr", () => {
    expect(NaxConfigSchema.parse({}).workflow.publish).toBe("pr");
  });

  test("AC-2: workflow.publish accepts push and none", () => {
    const push = NaxConfigSchema.safeParse({ workflow: { publish: "push" } });
    if (!push.success) throw new Error(`push should parse: ${push.error.message}`);
    expect(push.data.workflow.publish).toBe("push");
    const none = NaxConfigSchema.safeParse({ workflow: { publish: "none" } });
    if (!none.success) throw new Error(`none should parse: ${none.error.message}`);
    expect(none.data.workflow.publish).toBe("none");
  });

  test("AC-3: workflow.publish rejects an unknown mode", () => {
    const parsed = NaxConfigSchema.safeParse({ workflow: { publish: "draft" } });
    expect(parsed.success).toBe(false);
  });

  test("a partial block keeps the other defaults", () => {
    const parsed = NaxConfigSchema.parse({ workflow: { timeouts: { reviewMs: 60_000 } } });
    expect(parsed.workflow?.timeouts.reviewMs).toBe(60_000);
    expect(parsed.workflow?.timeouts.fixMs).toBe(3_600_000);
    expect(parsed.workflow?.maxFixRounds).toBe(5);
  });

  test("role models accept a ConfiguredModel", () => {
    const parsed = NaxConfigSchema.parse({
      workflow: {
        models: { storyReview: { agent: "native", model: "opencode-go/x[high]" }, branchReview: "powerful" },
      },
    });
    expect(parsed.workflow?.models.storyReview).toEqual({ agent: "native", model: "opencode-go/x[high]" });
    expect(parsed.workflow?.models.branchReview).toBe("powerful");
  });

  test("maxFixRounds must be an integer >= 1", () => {
    expect(() => NaxConfigSchema.parse({ workflow: { maxFixRounds: 0 } })).toThrow();
    expect(() => NaxConfigSchema.parse({ workflow: { maxFixRounds: 2.5 } })).toThrow();
  });

  // nax#2547 / nax#2548: the feature-level round caps are config, not module constants.
  test("maxBranchFixRounds and finalGateRepairRounds accept 0 and reject negatives or fractions", () => {
    const off = NaxConfigSchema.parse({ workflow: { maxBranchFixRounds: 0, finalGateRepairRounds: 0 } });
    expect(off.workflow.maxBranchFixRounds).toBe(0);
    expect(off.workflow.finalGateRepairRounds).toBe(0);
    expect(NaxConfigSchema.parse({ workflow: { maxBranchFixRounds: 4 } }).workflow.maxBranchFixRounds).toBe(4);
    expect(() => NaxConfigSchema.parse({ workflow: { maxBranchFixRounds: -1 } })).toThrow();
    expect(() => NaxConfigSchema.parse({ workflow: { maxBranchFixRounds: 1.5 } })).toThrow();
    expect(() => NaxConfigSchema.parse({ workflow: { finalGateRepairRounds: -1 } })).toThrow();
  });

  test("execution.mode rejects unknown values", () => {
    expect(() => NaxConfigSchema.parse({ execution: { mode: "turbo" } })).toThrow();
  });

  // US-006: the CI repair allowance of a published PR whose CI failed.
  test("AC-1: workflow.ciRepairRounds defaults to 1", () => {
    expect(NaxConfigSchema.parse({}).workflow.ciRepairRounds).toBe(1);
  });

  test("AC-2: workflow.ciRepairRounds rejects a negative round count", () => {
    expect(NaxConfigSchema.safeParse({ workflow: { ciRepairRounds: -1 } }).success).toBe(false);
  });

  test("AC-3: workflow.ciRepairRounds has a non-empty description", () => {
    const description = FIELD_DESCRIPTIONS["workflow.ciRepairRounds"];
    expect(description).toBeString();
    expect(description.trim().length).toBeGreaterThan(0);
  });

  test("resolveWorkflowConfig tolerates absent blocks", () => {
    expect(resolveWorkflowConfig(undefined)).toEqual(WORKFLOW_DEFAULTS);
  });

  test("workflow and execution.mode are root-only: a package value is ignored with a warning", () => {
    const root = makeNaxConfig({ execution: { mode: "workflow" }, workflow: { maxFixRounds: 3 } });
    const warnings: string[] = [];
    const out = pinRootOnlyKeysRaw(
      { execution: { mode: "pipeline" }, workflow: { maxFixRounds: 9 } },
      root,
      "apps/api",
      (m) => warnings.push(m),
    );
    expect(out).toMatchObject({ execution: { mode: "workflow" }, workflow: { maxFixRounds: 3 } });
    expect(warnings.some((w) => w.includes("execution.mode is root-only"))).toBe(true);
    expect(warnings.some((w) => w.includes("workflow is root-only"))).toBe(true);
  });
});

// US-001 (item-publish-pacing): the post-publish item-thread pacer's four pacing knobs.
describe("workflow.itemPublish", () => {
  const DEFAULTS = { writeGapMs: 1000, retryBackoffMs: 60000, maxRetries: 2, maxWaitMs: 300000 };

  test("AC-1: an absent block parses to the defaults, and WORKFLOW_ITEM_PUBLISH_DEFAULTS is the same object", () => {
    expect(NaxConfigSchema.parse({}).workflow.itemPublish).toEqual(DEFAULTS);
    expect(WORKFLOW_ITEM_PUBLISH_DEFAULTS).toEqual(DEFAULTS);
  });

  test("AC-2: a partial itemPublish keeps the other three keys at their defaults", () => {
    const parsed = NaxConfigSchema.parse({ workflow: { itemPublish: { maxRetries: 5 } } });
    expect(parsed.workflow.itemPublish).toEqual({ ...DEFAULTS, maxRetries: 5 });
  });

  test("AC-3: itemPublish.writeGapMs: -1 fails schema validation", () => {
    expect(NaxConfigSchema.safeParse({ workflow: { itemPublish: { writeGapMs: -1 } } }).success).toBe(false);
  });

  test.each(["writeGapMs", "retryBackoffMs", "maxRetries", "maxWaitMs"])(
    "%s rejects a negative and a fractional value",
    (key) => {
      expect(NaxConfigSchema.safeParse({ workflow: { itemPublish: { [key]: -1 } } }).success).toBe(false);
      expect(NaxConfigSchema.safeParse({ workflow: { itemPublish: { [key]: 1.5 } } }).success).toBe(false);
    },
  );

  test("every itemPublish key has a non-empty CLI description", () => {
    for (const key of [
      "workflow.itemPublish",
      "workflow.itemPublish.writeGapMs",
      "workflow.itemPublish.retryBackoffMs",
      "workflow.itemPublish.maxRetries",
      "workflow.itemPublish.maxWaitMs",
    ]) {
      expect(FIELD_DESCRIPTIONS[key]).toBeString();
      expect(FIELD_DESCRIPTIONS[key].trim().length).toBeGreaterThan(0);
    }
  });
});

// US-001 (ci-final-head): the opt-in final-head CI mode, and the GitHub workflow a final run
// dispatches. `per-push` is the default, so nothing changes unless a repository opts in.
describe("workflow.ci", () => {
  test("AC-1: an absent block parses to per-push and no dispatch workflow", () => {
    expect(NaxConfigSchema.parse({}).workflow.ci).toEqual({ mode: "per-push" });
  });

  test("AC-2: a final-mode block keeps its dispatch workflow", () => {
    const parsed = NaxConfigSchema.parse({ workflow: { ci: { mode: "final", dispatchWorkflow: "ci.yml" } } });
    expect(parsed.workflow.ci).toEqual({ mode: "final", dispatchWorkflow: "ci.yml" });
  });

  test("AC-3: an unknown ci mode fails validation", () => {
    expect(NaxConfigSchema.safeParse({ workflow: { ci: { mode: "nightly" } } }).success).toBe(false);
  });

  test("AC-6: an unsafe dispatch workflow fails validation", () => {
    expect(NaxConfigSchema.safeParse({ workflow: { ci: { dispatchWorkflow: "-x" } } }).success).toBe(false);
  });

  test.each(["ci.yml", ".github/workflows/ci.yml", "123456"])("AC-4: isValidDispatchWorkflow accepts %j", (value) =>
    expect(isValidDispatchWorkflow(value)).toBe(true),
  );

  test.each(["", "-ci.yml", "ci.yml; rm -rf"])("AC-5: isValidDispatchWorkflow rejects %j", (value) =>
    expect(isValidDispatchWorkflow(value)).toBe(false),
  );

  test("AC-7: both ci keys have a non-empty CLI description", () => {
    for (const key of ["workflow.ci.mode", "workflow.ci.dispatchWorkflow"]) {
      expect(FIELD_DESCRIPTIONS[key]).toBeString();
      expect(FIELD_DESCRIPTIONS[key].trim().length).toBeGreaterThan(0);
    }
  });
});

// US-003: the interrupt-continue budgets and the report turn's timeout.
describe("workflow.interruptRetry and workflow.timeouts.reportMs", () => {
  test("AC-1: interruptRetry defaults to one attempt at half the limit that was hit", () => {
    expect(NaxConfigSchema.parse({}).workflow.interruptRetry).toEqual({ maxAttempts: 1, budgetMultiplier: 0.5 });
  });

  test("AC-2: timeouts.reportMs defaults to ten minutes", () => {
    expect(NaxConfigSchema.parse({}).workflow.timeouts.reportMs).toBe(600_000);
  });

  test("AC-3: interruptRetry.maxAttempts: 0 is accepted (it turns the continue off)", () => {
    const parsed = NaxConfigSchema.safeParse({ workflow: { interruptRetry: { maxAttempts: 0 } } });
    if (!parsed.success) throw new Error(`maxAttempts: 0 should parse: ${parsed.error.message}`);
    expect(parsed.data.workflow.interruptRetry.maxAttempts).toBe(0);
  });

  test("AC-4: interruptRetry.maxAttempts rejects a negative count", () => {
    expect(NaxConfigSchema.safeParse({ workflow: { interruptRetry: { maxAttempts: -1 } } }).success).toBe(false);
  });

  test("AC-5: interruptRetry.maxAttempts rejects a fraction", () => {
    expect(NaxConfigSchema.safeParse({ workflow: { interruptRetry: { maxAttempts: 1.5 } } }).success).toBe(false);
  });

  test("AC-6: interruptRetry.budgetMultiplier rejects 0", () => {
    expect(NaxConfigSchema.safeParse({ workflow: { interruptRetry: { budgetMultiplier: 0 } } }).success).toBe(false);
  });

  test("AC-7: interruptRetry.budgetMultiplier rejects more than 1", () => {
    expect(NaxConfigSchema.safeParse({ workflow: { interruptRetry: { budgetMultiplier: 1.5 } } }).success).toBe(false);
  });

  test("AC-8: timeouts.reportMs rejects 0", () => {
    expect(NaxConfigSchema.safeParse({ workflow: { timeouts: { reportMs: 0 } } }).success).toBe(false);
  });

  test("a partial interruptRetry keeps the other default", () => {
    const parsed = NaxConfigSchema.parse({ workflow: { interruptRetry: { maxAttempts: 3 } } });
    expect(parsed.workflow.interruptRetry).toEqual({ maxAttempts: 3, budgetMultiplier: 0.5 });
  });

  test("every new key has a non-empty CLI description", () => {
    for (const key of [
      "workflow.interruptRetry",
      "workflow.interruptRetry.maxAttempts",
      "workflow.interruptRetry.budgetMultiplier",
      "workflow.timeouts.reportMs",
    ]) {
      expect(FIELD_DESCRIPTIONS[key]).toBeString();
      expect(FIELD_DESCRIPTIONS[key].trim().length).toBeGreaterThan(0);
    }
  });
});
