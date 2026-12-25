/**
 * US-001 AC-13 — `commandEnv` against the real shell: the child process really
 * reads the value the tool was given.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createBashTool } from "#src/tools/index";
import { cleanupTempDir, makeTempDir } from "#test/helpers/index";

let root: string;

beforeEach(() => {
  root = makeTempDir("bash-command-env-live-");
});

afterEach(() => cleanupTempDir(root));

describe("Bash commandEnv against the real shell", () => {
  test("AC-13: the command reads the value from its environment", async () => {
    const result = await createBashTool({ commandEnv: { EXAMPLE_REGION: "eu-west-1" } }).run(
      { command: 'printf %s "$EXAMPLE_REGION"' },
      { root, resolvedPaths: [], maxBytes: 40_000, maxFileBytes: 2_000_000 },
    );
    expect(result.isError).toBe(false);
    expect(result.content).toBe("exit 0\neu-west-1\n");
  });
});
