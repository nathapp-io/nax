/**
 * US-003: `buildCodingToolSupport` advertises the operation's declared tools
 * at construction, so the runtime it returns refuses a granted-but-undeclared
 * tool with the advertised ceiling.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { buildCodingToolSupport } from "#src/coding-tools/coding-tool-support";
import { cleanupTempDir, makeTempDir } from "#test/helpers/index";

let root: string;
beforeEach(() => {
  root = realpathSync(makeTempDir("coding-tool-support-advertised-ceiling-"));
});
afterEach(() => cleanupTempDir(root));

describe("buildCodingToolSupport — advertised ceiling (US-003)", () => {
  test("AC-10: a granted-but-undeclared Write is denied and a.txt is not created", async () => {
    const built = buildCodingToolSupport({
      root,
      declared: ["Read", "Glob", "Grep"],
      grants: [
        { tool: "Read", patterns: ["*"] },
        { tool: "Glob", patterns: ["*"] },
        { tool: "Grep", patterns: ["*"] },
        { tool: "Write", patterns: ["*"] },
      ],
    });
    if (built === undefined) throw new Error("expected the coding tool support to build");
    const outcome = await built.runtime.callTool("Write", { path: "a.txt", content: "x" });
    expect(outcome.kind).toBe("denied");
    if (outcome.kind === "denied") {
      expect(outcome.reason).toContain("is not available to this operation");
    }
    expect(existsSync(join(root, "a.txt"))).toBe(false);
  });
});
