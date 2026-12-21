import { describe, expect, test } from "bun:test";
import type { NormalizeInput, NormalizeResult } from "@nathapp/nax-agent/internal";
import { normalizeExec } from "@nathapp/nax-agent/internal";

const base: Omit<NormalizeInput, "argv" | "target"> = {
  repoRoot: "/repo",
  packageWorkdir: "/repo/packages/foo",
  packageRelPath: "packages/foo",
  packageName: "@acme/foo",
  allowScripts: false,
};

function errorOf(result: NormalizeResult): string {
  if (!("error" in result)) {
    throw new Error(`expected an error result, got ${JSON.stringify(result)}`);
  }
  return result.error;
}

// US-006 (review M5): the positional containment check extracts each token's
// path candidate — flag-attached values and specifier schemes included — and
// checks that candidate against the permitted root, while the error still
// names the original argv token.
describe("normalizeExec — positional path candidates are containment-checked", () => {
  test('npm install ".." at the repo root is denied, naming ".."', () => {
    const result = normalizeExec({ ...base, argv: ["npm", "install", ".."], target: "repoRoot" });
    expect(result).toHaveProperty("error");
    expect(errorOf(result)).toContain('".."');
  });

  test("npm install file:../../x is denied, naming the whole token", () => {
    const result = normalizeExec({ ...base, argv: ["npm", "install", "file:../../x"], target: "package" });
    expect(result).toHaveProperty("error");
    expect(errorOf(result)).toContain('"file:../../x"');
  });

  test("yarn add link:../../../x is denied", () => {
    const result = normalizeExec({ ...base, argv: ["yarn", "add", "link:../../../x"], target: "package" });
    expect(result).toHaveProperty("error");
  });

  test("pip install --requirement=/etc/x is denied", () => {
    const result = normalizeExec({ ...base, argv: ["pip", "install", "--requirement=/etc/x"], target: "package" });
    expect(result).toHaveProperty("error");
  });

  test("pip install -r../../../x.txt is denied", () => {
    const result = normalizeExec({ ...base, argv: ["pip", "install", "-r../../../x.txt"], target: "package" });
    expect(result).toHaveProperty("error");
  });

  test("pip install --editable=../../../x is denied", () => {
    const result = normalizeExec({ ...base, argv: ["pip", "install", "--editable=../../../x"], target: "package" });
    expect(result).toHaveProperty("error");
  });

  test("npm install file:~/x is denied, naming the whole token", () => {
    const result = normalizeExec({ ...base, argv: ["npm", "install", "file:~/x"], target: "package" });
    expect(result).toHaveProperty("error");
    expect(errorOf(result)).toContain('"file:~/x"');
  });

  test("pip install --requirement=file:///outside/x is denied, naming the whole token", () => {
    const result = normalizeExec({
      ...base,
      argv: ["pip", "install", "--requirement=file:///outside/x"],
      target: "package",
    });
    expect(result).toHaveProperty("error");
    expect(errorOf(result)).toContain('"--requirement=file:///outside/x"');
  });

  test("pip install -rfile:///outside/x is denied, naming the whole token", () => {
    const result = normalizeExec({ ...base, argv: ["pip", "install", "-rfile:///outside/x"], target: "package" });
    expect(result).toHaveProperty("error");
    expect(errorOf(result)).toContain('"-rfile:///outside/x"');
  });
});

describe("normalizeExec — in-root candidates still normalize", () => {
  test("npm install file:./vendor/x under the package target still normalizes", () => {
    expect(normalizeExec({ ...base, argv: ["npm", "install", "file:./vendor/x"], target: "package" })).toEqual({
      argv: ["npm", "-w", "packages/foo", "install", "file:./vendor/x", "--ignore-scripts"],
      cwd: "/repo",
    });
  });

  test("pip install -r./requirements.txt under the package target still normalizes", () => {
    expect(normalizeExec({ ...base, argv: ["pip", "install", "-r./requirements.txt"], target: "package" })).toEqual({
      argv: ["pip", "install", "-r./requirements.txt"],
      cwd: "/repo/packages/foo",
    });
  });

  test("pnpm add workspace:* still normalizes", () => {
    expect(normalizeExec({ ...base, argv: ["pnpm", "add", "workspace:*"], target: "package" })).toEqual({
      argv: ["pnpm", "--filter", "./packages/foo", "add", "workspace:*", "--ignore-scripts"],
      cwd: "/repo",
    });
  });

  test("npm install --save-prefix=~ left-pad still normalizes (bare ~ is not a home path)", () => {
    expect(
      normalizeExec({
        ...base,
        argv: ["npm", "install", "--save-prefix=~", "left-pad"],
        target: "package",
      }),
    ).toEqual({
      argv: ["npm", "-w", "packages/foo", "install", "--save-prefix=~", "left-pad", "--ignore-scripts"],
      cwd: "/repo",
    });
  });
});
