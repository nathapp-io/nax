import { describe, expect, test } from "bun:test";
import { hasManagerWord } from "#src/tools/manager-words";
import { MANAGER_TABLE } from "#src/tools/package-managers-table";

describe("hasManagerWord", () => {
  test("AC-13: finds a manager word behind a wrapper word", () => {
    expect(hasManagerWord(["env", "npm", "i"])).toBe(true);
  });

  test("AC-14: finds a manager word from a Windows launcher path", () => {
    expect(hasManagerWord(["/usr/local/bin/NPM.cmd", "i"])).toBe(true);
  });

  test("AC-15: an ordinary command is not a manager word", () => {
    expect(hasManagerWord(["grep", "-i", "foo"])).toBe(false);
  });

  test("AC-16: strips a trailing version suffix before the lookup", () => {
    expect(hasManagerWord(["pip3.12", "install"])).toBe(true);
  });

  test("AC-18: every MANAGER_TABLE key is a manager word", () => {
    const keys = Object.keys(MANAGER_TABLE);
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.filter((key) => !hasManagerWord([key]))).toEqual([]);
  });

  test.each([
    ["yarnpkg", "add"],
    ["pipx", "install"],
    ["uvx", "x"],
  ] as const)("AC-19: launcher alias %s is a manager word", (word, verb) => {
    expect(hasManagerWord([word, verb])).toBe(true);
  });
});
