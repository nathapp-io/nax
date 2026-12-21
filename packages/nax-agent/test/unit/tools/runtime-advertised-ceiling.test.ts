/**
 * US-003: an operation's advertised tool set is a CEILING at call time, not
 * only a prompt-shaping filter. Once `advertised()` has run, a call naming a
 * tool outside the set is refused before approval or execution.
 *
 * `runtime.test.ts` holds the runtime's own suite and is at its size ceiling,
 * so the US-003 cases live here.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolGrant } from "#src/tools/index";
import { compileToolPolicy, createCodingToolRuntime } from "#src/tools/index";
import { enforceAdvertisedCeiling } from "#src/tools/runtime-calltool";
import type { PolicyVerdict } from "#src/tools/types";
import { cleanupTempDir, makeTempDir } from "#test/helpers/index";

let root: string;
beforeEach(() => {
  root = realpathSync(makeTempDir("runtime-advertised-ceiling-"));
});
afterEach(() => cleanupTempDir(root));

function runtimeWith(grants: readonly ToolGrant[], askRules?: readonly ToolGrant[]) {
  return createCodingToolRuntime({
    policy: compileToolPolicy(grants, root, askRules === undefined ? undefined : { askRules }),
  });
}

describe("callTool — advertised ceiling (US-003)", () => {
  test("AC-1: an undeclared Write is denied and a.txt is not created", async () => {
    const runtime = runtimeWith([
      { tool: "Read", patterns: ["*"] },
      { tool: "Glob", patterns: ["*"] },
      { tool: "Grep", patterns: ["*"] },
      { tool: "Write", patterns: ["*"] },
    ]);
    runtime.advertised(["Read", "Glob", "Grep"]);
    const outcome = await runtime.callTool("Write", { path: "a.txt", content: "x" });
    expect(outcome.kind).toBe("denied");
    if (outcome.kind === "denied") {
      expect(outcome.reason).toContain("is not available to this operation");
    }
    expect(existsSync(join(root, "a.txt"))).toBe(false);
  });

  test("AC-2: an undeclared Delete is denied and keep.txt survives", async () => {
    writeFileSync(join(root, "keep.txt"), "keep");
    const runtime = runtimeWith([
      { tool: "Read", patterns: ["*"] },
      { tool: "Delete", patterns: ["*"] },
    ]);
    runtime.advertised(["Read"]);
    const outcome = await runtime.callTool("Delete", { path: "keep.txt" });
    expect(outcome.kind).toBe("denied");
    expect(existsSync(join(root, "keep.txt"))).toBe(true);
  });

  test("AC-3: before advertised() runs there is no ceiling", async () => {
    const runtime = runtimeWith([{ tool: "Write", patterns: ["*"] }]);
    const outcome = await runtime.callTool("Write", { path: "a.txt", content: "x" });
    expect(outcome.kind).toBe("ok");
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("x");
  });

  test("AC-4: a tool inside the advertised set still runs", async () => {
    const runtime = runtimeWith([{ tool: "Write", patterns: ["*"] }]);
    runtime.advertised(["Read", "Write"]);
    const outcome = await runtime.callTool("Write", { path: "a.txt", content: "x" });
    expect(outcome.kind).toBe("ok");
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("x");
  });

  test("AC-5: a policy denial keeps its own reason instead of the ceiling's", async () => {
    const runtime = runtimeWith([{ tool: "Read", patterns: ["*"] }]);
    runtime.advertised(["Read", "Write"]);
    const outcome = await runtime.callTool("Write", { path: "a.txt", content: "x" });
    expect(outcome.kind).toBe("denied");
    if (outcome.kind === "denied") {
      expect(outcome.reason).not.toContain("is not available to this operation");
    }
  });

  test("AC-6: an ask rule outside the advertised set denies without consulting the resolver", async () => {
    const asked: string[] = [];
    const runtime = createCodingToolRuntime({
      policy: compileToolPolicy([{ tool: "Write", patterns: ["*"] }], root, {
        askRules: [{ tool: "Write", patterns: ["*"] }],
      }),
      askResolver: {
        resolve: async (request) => {
          asked.push(request.tool);
          return { decision: "allow", decidedBy: "human", latencyMs: 1 };
        },
      },
    });
    runtime.advertised(["Read"]);
    const outcome = await runtime.callTool("Write", { path: "a.txt", content: "x" });
    expect(outcome.kind).toBe("denied");
    expect(asked).toEqual([]);
    expect(existsSync(join(root, "a.txt"))).toBe(false);
  });

  test("AC-9: an undeclared GitCommit is denied", async () => {
    const runtime = runtimeWith([{ tool: "GitCommit", patterns: ["*"] }]);
    runtime.advertised(["Read", "Glob", "Grep"]);
    const outcome = await runtime.callTool("GitCommit", { message: "m" });
    expect(outcome.kind).toBe("denied");
  });
});

describe("enforceAdvertisedCeiling", () => {
  const allowed = (): PolicyVerdict => ({ allowed: true, resolvedPaths: [] });

  test("AC-7: an allowed verdict outside the set becomes a non-breach denial", () => {
    const verdict = enforceAdvertisedCeiling(allowed(), "Write", new Set(["Read"]));
    expect(verdict.allowed).toBe(false);
    if (!verdict.allowed) {
      expect(verdict.breach).toBe(false);
      expect(verdict.reason).toBe('tool "Write" is not available to this operation');
    }
  });

  test("AC-8: undefined advertised set returns the same verdict object", () => {
    const verdict = allowed();
    expect(enforceAdvertisedCeiling(verdict, "Write", undefined)).toBe(verdict);
  });

  test("an allowed verdict inside the set is returned unchanged", () => {
    const verdict = allowed();
    expect(enforceAdvertisedCeiling(verdict, "Write", new Set(["Read", "Write"]))).toBe(verdict);
  });

  test("a final policy denial outside the set is returned unchanged", () => {
    const denial: PolicyVerdict = { allowed: false, reason: "policy said no", breach: false };
    expect(enforceAdvertisedCeiling(denial, "Write", new Set(["Read"]))).toBe(denial);
  });

  test("an ask verdict outside the set becomes a final denial", () => {
    const ask: PolicyVerdict = {
      allowed: false,
      outcome: "ask",
      reason: "ask rule matched",
      breach: false,
    };
    const verdict = enforceAdvertisedCeiling(ask, "Write", new Set(["Read"]));
    expect(verdict.allowed).toBe(false);
    if (!verdict.allowed) {
      expect(verdict.outcome).toBeUndefined();
      expect(verdict.reason).toContain("is not available to this operation");
    }
  });
});
