/** The spawn-deadline gate (#3255): proven by violating it. */
import { describe, expect, test } from "bun:test";
import { findUnboundedSpawns } from "#scripts/check-spawn-deadline";

const lines = (source: string) => findUnboundedSpawns(source).map((v) => v.line);

describe("findUnboundedSpawns", () => {
  test.each([
    ["Bun.spawn", 'const p = Bun.spawn(["df"]);'],
    ["an injected spawn", 'const p = _deps.spawn(["df"], opts);'],
    ["typedSpawn", "const p = typedSpawn(argv, opts);"],
    ["runtimeSpawn", "return runtimeSpawn(argv);"],
    ["a spawn in a ternary", "const p = ok ? Bun.spawn(a) : other;"],
    ["a marker with no reason", '// spawn-deadline:\nBun.spawn(["df"]);'],
    ["a marker inside a string", 'const s = "// spawn-deadline: x"; Bun.spawn(["df"]);'],
    ["a marker separated by code", "// spawn-deadline: timer below\nconst a = 1;\nBun.spawn(b);"],
  ])("flags %s", (_label, source) => {
    expect(lines(source)).toHaveLength(1);
  });

  test("reports the line of the call", () => {
    expect(lines("const a = 1;\n\nBun.spawn(b);")).toEqual([3]);
  });

  test.each([
    ["a marker on the same line", 'Bun.spawn(["df"]); // spawn-deadline: killed by the timer below'],
    ["a marker above", '// spawn-deadline: killed by the timer below\nBun.spawn(["df"]);'],
    ["a marker above another marker", "// spawn-deadline: chat job\n// nax-git-env-allow: not git\nBun.spawn(a);"],
    [
      "the spawn handed to runCapped",
      "await runCapped(argv, {\n  env,\n  timeoutMs: 1,\n  spawn: (cmd, opts) => _deps.spawn(cmd, opts),\n});",
    ],
    [
      "a cmd-object spawn handed to runCapped",
      "await runCapped(wrap(argv), {\n  spawn: (cmd, opts) => _deps.spawn({ cmd, ...opts }),\n});",
    ],
    ["spawnSync, which blocks and is out of scope", 'Bun.spawnSync(["git"]);'],
    ["a comment", "// Bun.spawn(a)\n/* spawn(b) */"],
    ["a string", 'const s = "Bun.spawn(a)";'],
    ["a function declaration", "export function typedSpawn(cmd: string[]): R {\n  return x;\n}"],
    ["an interface member", "interface D {\n  spawn(cmd: string[], opts: O): R;\n}"],
    ["a method declaration", "class A {\n  private spawn(r: R): C {\n    return x;\n  }\n}"],
    ["a similarly named function", "respawn(a); onSpawn(b);"],
  ])("accepts %s", (_label, source) => {
    expect(lines(source)).toEqual([]);
  });
});
