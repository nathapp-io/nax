import { cleanupTempDir, makeTempDir } from "#test/helpers/index";
/**
 * Tool-declared path confinement (`ToolScope.confineTo`).
 *
 * Containment is the load-bearing decision and lives in ONE seam
 * (`resolveWithin` in `src/tools/policy.ts`). `confineTo` shifts the root
 * passed to that seam from `<root>` to `<root>/<confineTo>` so the same code
 * path enforces both the policy root and the tool's narrower declared
 * subtree, while grant matching keeps the repo-root-relative spelling so
 * deny rules and `naxOwnedWriteRefusal` still see the canonical path.
 *
 * Each AC below pins one observable behaviour of that shift. The fixture is
 * the canonical scratchpad shape: `.nax/scratchpad/` inside a repository root,
 * one symlink that escapes the root, and an out-of-root sibling dir for
 * absolute-path tests.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolScope } from "#src/tools/index";
import { compileToolPolicy, resolveWithin } from "#src/tools/index";
import { EMPTY_OWNED_PATHS_POLICY } from "#src/tools/owned-paths";

const tempDirs: string[] = [];

function makeTestDir(prefix: string): string {
  const dir = makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs.splice(0)) cleanupTempDir(dir);
});

let root: string;
let outside: string;

beforeAll(() => {
  const base = makeTestDir("nax-policy-confine-to-");
  root = join(base, "repo");
  const scratchpad = join(root, ".nax", "scratchpad");
  outside = join(base, "elsewhere");
  mkdirSync(root, { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(scratchpad, { recursive: true });
  mkdirSync(outside, { recursive: true });

  // AC1 / AC6 / AC8: a non-secret note in the confined directory.
  writeFileSync(join(scratchpad, "notes.md"), "# notes\n");

  // AC2: a path the policy root contains but the confined directory does not.
  writeFileSync(join(root, "src", "index.ts"), "export {};\n");

  // AC7: a path the confined directory contains that the deny rule matches.
  writeFileSync(join(scratchpad, "secret.txt"), "shh\n");

  // AC4: a symlink INSIDE the confined directory that targets outside the root.
  symlinkSync(outside, join(scratchpad, "escape-link"));
});

function confinedScope(): ToolScope {
  return { pathFields: ["path"], confineTo: ".nax/scratchpad" };
}

// AC1: the allowed verdict for a path inside the confined directory resolves
// to the absolute path `<root>/<confineTo>/<value>`, and that is the single
// entry in `resolvedPaths` -- NOT a sibling listing or the root spelling.
describe("AC1: unconditional grant + confineTo resolves a confined path", () => {
  test("the allowed verdict has exactly <root>/.nax/scratchpad/notes.md as the single resolved path", () => {
    const policy = compileToolPolicy([{ tool: "ScratchpadWrite", patterns: ["*"] }], root);
    const verdict = policy.check("ScratchpadWrite", confinedScope(), { path: "notes.md" });
    expect(verdict.allowed).toBe(true);
    if (!verdict.allowed) throw new Error("unreachable");
    // The resolved path is the policy's OWN realpathed root joined with the
    // confined directory, not the test's raw mkdtemp path -- macOS symlinks
    // /tmp to /private/tmp and `resolveWithin` runs everything through
    // `realOrRaw`, so the test must compare like with like.
    expect(verdict.resolvedPaths).toEqual([join(policy.root, ".nax", "scratchpad", "notes.md")]);
    expect(verdict.resolvedPaths.length).toBe(1);
  });
});

// AC2: a relative `..` traversal that escapes the confined directory is a
// containment breach.
describe("AC2: confineTo refuses '..' traversal out of the confined directory", () => {
  test("the refused verdict has breach: true and a reason naming the requested path", () => {
    const policy = compileToolPolicy([{ tool: "ScratchpadWrite", patterns: ["*"] }], root);
    const verdict = policy.check("ScratchpadWrite", confinedScope(), { path: "../../src/index.ts" });
    expect(verdict.allowed).toBe(false);
    if (verdict.allowed) throw new Error("unreachable");
    expect(verdict.breach).toBe(true);
    // The reason must name the path the model just passed in, so an agent can
    // see what it asked for and adapt. The reason text is otherwise free-form;
    // we pin the requested path and the breach signal.
    expect(verdict.reason).toContain("../../src/index.ts");
  });

  // Discriminating companion: the AC2 literal path also escapes the policy
  // root (a `..` always does from `<root>`), so its outcome -- refused,
  // breach, requested path named -- would pass even without confineTo. The
  // reason text names the resolved root, and THAT differs: pre-feature it
  // is the policy root, post-feature it is the confined directory. Pinning
  // the confined root in the reason is what proves the confineTo shift is
  // actually doing the confining.
  test("the refusal reason names the confined directory, not the policy root", () => {
    const policy = compileToolPolicy([{ tool: "ScratchpadWrite", patterns: ["*"] }], root);
    const verdict = policy.check("ScratchpadWrite", confinedScope(), { path: "../../src/index.ts" });
    expect(verdict.allowed).toBe(false);
    if (verdict.allowed) throw new Error("unreachable");
    // The confined directory under the policy's realpathed root, so the test
    // works regardless of the /tmp -> /private/tmp symlink macOS introduces.
    const confinedRoot = join(policy.root, ".nax", "scratchpad");
    expect(verdict.reason).toContain(confinedRoot);
  });
});

// AC3: an absolute path outside the confined directory is a containment
// breach. The whole-machine escape is the same shape as the `..` traversal
// once `resolveWithin` reaches `isInside` with the confined root.
describe("AC3: confineTo refuses an absolute path outside the confined directory", () => {
  test("an absolute path under the policy root but outside the confined directory is a breach", () => {
    // Inside the repo root, but above the confined directory -- containment
    // is the SHIFTED root, not the policy root. This is the discriminating
    // case: the path resolves INSIDE the policy root (allowed pre-feature) but
    // OUTSIDE the confined directory (breach post-feature), so it pins the
    // confineTo shift rather than the policy-root containment that already
    // existed.
    const policy = compileToolPolicy([{ tool: "ScratchpadWrite", patterns: ["*"] }], root);
    const verdict = policy.check("ScratchpadWrite", confinedScope(), { path: join(root, "src", "index.ts") });
    expect(verdict.allowed).toBe(false);
    if (verdict.allowed) throw new Error("unreachable");
    expect(verdict.breach).toBe(true);
  });
});

// AC4: a symlink INSIDE the confined directory whose target sits outside the
// repository root is refused. `resolveWithin` symlink-resolves through
// `realOrRaw`, so this case is the same seam once the path is spelled from
// inside the confined directory.
describe("AC4: confineTo refuses a symlink inside the confined directory targeting outside the root", () => {
  test("the symlink escape from inside .nax/scratchpad/ is refused", () => {
    const policy = compileToolPolicy([{ tool: "ScratchpadWrite", patterns: ["*"] }], root);
    const verdict = policy.check("ScratchpadWrite", confinedScope(), { path: "escape-link/secret.txt" });
    expect(verdict.allowed).toBe(false);
  });
});

// AC5: a scope omitting `confineTo` resolves against the POLICY root. The
// `confineTo` field is opt-in; existing path-bearing tools must keep working
// with the original behaviour. This is the regression guard for the no-op
// case.
describe("AC5: a scope without confineTo resolves against the policy root", () => {
  test("a path inside the repo resolves to <root>/<value>", () => {
    const policy = compileToolPolicy([{ tool: "Write", patterns: ["*"] }], root);
    const verdict = policy.check("Write", { pathFields: ["path"] }, { path: "src/index.ts" });
    expect(verdict.allowed).toBe(true);
    if (!verdict.allowed) throw new Error("unreachable");
    expect(verdict.resolvedPaths).toEqual([join(policy.root, "src", "index.ts")]);
  });
});

// AC6: grant matching still uses the REPO-ROOT-RELATIVE spelling, not the
// confined root. The grant `[".nax/scratchpad/**"]` matches a confined
// `notes.md` because the path is `relative(resolvedRoot, ...)`, NOT
// `relative(<root>/<confineTo>, ...)`. This is what lets existing grant globs,
// deny rules and `naxOwnedWriteRefusal` keep working unchanged.
describe("AC6: a confined path is grant-matched against repo-root-relative globs", () => {
  test("grant ['.nax/scratchpad/**'] matches confined notes.md", () => {
    const policy = compileToolPolicy([{ tool: "ScratchpadWrite", patterns: [".nax/scratchpad/**"] }], root);
    const verdict = policy.check("ScratchpadWrite", confinedScope(), { path: "notes.md" });
    expect(verdict.allowed).toBe(true);
  });

  test("the grant spelling stays repo-root-relative (no leading 'scratchpad/' or duplication of confineTo)", () => {
    // If the relative-path shift leaked confineTo into grant matching, the
    // canonical grant `.nax/scratchpad/**` would NOT match and this would
    // resolve as an ungranted denial. We assert the path is allowed under
    // the canonical grant spelling -- which is what authors will write.
    const policy = compileToolPolicy([{ tool: "ScratchpadWrite", patterns: [".nax/scratchpad/**"] }], root);
    const verdict = policy.check("ScratchpadWrite", confinedScope(), { path: "notes.md" });
    expect(verdict.allowed).toBe(true);
  });
});

// AC7 / AC8: deny rules run against the same repo-root-relative path, so a
// deny rule for `.nax/scratchpad/secret*` refuses confined `secret.txt`
// (AC7) and a non-matching confined path is still allowed under a permissive
// grant (AC8). These pin that the confined-vs-policy-root shift does not
// ripple into deny/ask evaluation -- the load-bearing promise of the design.
describe("AC7: a deny rule for .nax/scratchpad/secret* refuses confined secret.txt", () => {
  test("confined secret.txt is refused under an unconditional grant with a deny rule", () => {
    const policy = compileToolPolicy([{ tool: "ScratchpadWrite", patterns: ["*"] }], root, {
      denyRules: [{ tool: "ScratchpadWrite", patterns: [".nax/scratchpad/secret*"] }],
    });
    const verdict = policy.check("ScratchpadWrite", confinedScope(), { path: "secret.txt" });
    expect(verdict.allowed).toBe(false);
  });

  test("the refusal is a deny (breach: false), not a containment breach", () => {
    // secret.txt IS inside the confined directory; the refusal is the deny
    // rule, not containment. A breach would mis-attribute the cause and would
    // log at warn for what is actually a configured rule.
    const policy = compileToolPolicy([{ tool: "ScratchpadWrite", patterns: ["*"] }], root, {
      denyRules: [{ tool: "ScratchpadWrite", patterns: [".nax/scratchpad/secret*"] }],
    });
    const verdict = policy.check("ScratchpadWrite", confinedScope(), { path: "secret.txt" });
    expect(verdict.allowed).toBe(false);
    if (verdict.allowed) throw new Error("unreachable");
    expect(verdict.breach).toBe(false);
  });
});

describe("AC8: the same deny rule allows a confined non-secret path", () => {
  test("confined notes.md is allowed when the deny rule only matches secret*", () => {
    const policy = compileToolPolicy([{ tool: "ScratchpadWrite", patterns: ["*"] }], root, {
      denyRules: [{ tool: "ScratchpadWrite", patterns: [".nax/scratchpad/secret*"] }],
    });
    const verdict = policy.check("ScratchpadWrite", confinedScope(), { path: "notes.md" });
    expect(verdict.allowed).toBe(true);
  });
});

/**
 * US-001: a path value spelled WITH the confineTo prefix is accepted, because
 * the prefix is removed before `resolveWithin` runs. `.nax/scratchpad/spill/x.txt`
 * and `spill/x.txt` must reach the same file: the first is the spelling the
 * truncation marker now uses (so a marker's path is openable verbatim), the
 * second is the spelling every existing caller already uses.
 *
 * The stripping is a PREFIX REMOVAL, not a second containment root: what is
 * left is still resolved inside the confined directory, so the `..` traversal
 * below stays a breach. Stripping without re-resolving would turn the prefix
 * into an escape hatch, which is the one way this change could widen
 * containment.
 */
describe("US-001 AC11: a path spelled with the confineTo prefix resolves into the confined directory", () => {
  test("confined '.nax/scratchpad/spill/x.txt' resolves to <root>/.nax/scratchpad/spill/x.txt", () => {
    const policy = compileToolPolicy([{ tool: "ScratchpadRead", patterns: ["*"] }], root);
    const verdict = policy.check("ScratchpadRead", confinedScope(), { path: ".nax/scratchpad/spill/x.txt" });
    expect(verdict.allowed).toBe(true);
    if (!verdict.allowed) throw new Error("unreachable");
    // The SAME resolved file the unprefixed spelling produces — one file, two
    // accepted spellings.
    expect(verdict.resolvedPaths).toEqual([join(policy.root, ".nax", "scratchpad", "spill", "x.txt")]);
  });

  test("confined 'spill/x.txt' still resolves to that same file (the unprefixed spelling)", () => {
    const policy = compileToolPolicy([{ tool: "ScratchpadRead", patterns: ["*"] }], root);
    const verdict = policy.check("ScratchpadRead", confinedScope(), { path: "spill/x.txt" });
    expect(verdict.allowed).toBe(true);
    if (!verdict.allowed) throw new Error("unreachable");
    expect(verdict.resolvedPaths).toEqual([join(policy.root, ".nax", "scratchpad", "spill", "x.txt")]);
  });
});

describe("US-001 AC13: a prefixed path that climbs out of the confined directory is still denied", () => {
  test("confined '.nax/scratchpad/../config.json' is denied as a containment breach", () => {
    // The stripped value is `../config.json`, which resolves to
    // `<root>/.nax/config.json` — inside the policy root, OUTSIDE the confined
    // directory. Containment is unchanged by the prefix handling, so this is a
    // breach rather than an ordinary allowance.
    const policy = compileToolPolicy([{ tool: "ScratchpadRead", patterns: ["*"] }], root);
    const verdict = policy.check("ScratchpadRead", confinedScope(), { path: ".nax/scratchpad/../config.json" });
    expect(verdict.allowed).toBe(false);
    if (verdict.allowed) throw new Error("unreachable");
    expect(verdict.breach).toBe(true);
  });

  test("the denial also covers a prefixed climb that lands on an ordinary file outside the scratchpad (the discriminating case)", () => {
    // `.nax/scratchpad/../notes.md` strips to `../notes.md`, which resolves to
    // `<root>/.nax/notes.md` — inside the policy root, OUTSIDE the confined
    // directory. Without the re-resolution this is the shape that would turn
    // the prefix into an escape hatch: keeping the prefix instead (the
    // pre-change behaviour) resolves it to `<root>/.nax/scratchpad/.nax/notes.md`,
    // which IS confined and was therefore allowed.
    const policy = compileToolPolicy([{ tool: "ScratchpadRead", patterns: ["*"] }], root);
    const verdict = policy.check("ScratchpadRead", confinedScope(), { path: ".nax/scratchpad/../notes.md" });
    expect(verdict.allowed).toBe(false);
    if (verdict.allowed) throw new Error("unreachable");
    expect(verdict.breach).toBe(true);
  });

  test("the refusal is not reachable for a genuinely confined sibling path (the AC13 control)", () => {
    // The control that keeps the denial above discriminating: a path that is
    // prefixed AND stays inside the confined directory is allowed, so the
    // denial is caused by the `..` rather than by the prefix.
    const policy = compileToolPolicy([{ tool: "ScratchpadRead", patterns: ["*"] }], root);
    const verdict = policy.check("ScratchpadRead", confinedScope(), { path: ".nax/scratchpad/notes.md" });
    expect(verdict.allowed).toBe(true);
  });
});

/**
 * The ACs above pin `pathFields: ["path"]`, but `pathsBranch` has four
 * path-bearing loops (pathFields, listPathFields, arrayPathFields,
 * refPathFields) plus a `pathListElements` call that takes the confined root
 * as its anchor. Each loop is a separate chance to forget the shift; a
 * regression that drops `effectiveRoot` from any one of them would be a
 * containment hole no AC above would catch. The tests below exercise each
 * branch with the same shape of input -- a path that exists inside the
 * confined directory AND an absolute path inside the policy root but OUTSIDE
 * the confined directory, which is refused iff the branch is correctly
 * anchored to `effectiveRoot` (pre-feature and the regression both resolve
 * against `resolvedRoot`, which sits above the confined directory and so
 * accepts that absolute path).
 */
describe("confinement applies to the listPathFields branch", () => {
  test("a single-token listPathField value resolves against the confined directory", () => {
    const scope: ToolScope = { pathFields: [], listPathFields: ["files"], confineTo: ".nax/scratchpad" };
    const policy = compileToolPolicy([{ tool: "Bulk", patterns: ["*"] }], root);
    const verdict = policy.check("Bulk", scope, { files: "notes.md" });
    expect(verdict.allowed).toBe(true);
    if (!verdict.allowed) throw new Error("unreachable");
    // The resolved path sits under the confined directory, not the policy
    // root -- a regression that anchors this branch to resolvedRoot would
    // resolve to <root>/notes.md (inside policy root, outside confined dir).
    expect(verdict.resolvedPaths).toEqual([join(policy.root, ".nax", "scratchpad", "notes.md")]);
  });

  test("an absolute listPathField value inside the policy root but outside the confined directory is a breach", () => {
    const scope: ToolScope = { pathFields: [], listPathFields: ["files"], confineTo: ".nax/scratchpad" };
    const policy = compileToolPolicy([{ tool: "Bulk", patterns: ["*"] }], root);
    const verdict = policy.check("Bulk", scope, { files: join(root, "src", "index.ts") });
    expect(verdict.allowed).toBe(false);
    if (verdict.allowed) throw new Error("unreachable");
    expect(verdict.breach).toBe(true);
  });
});

describe("confinement applies to the arrayPathFields branch", () => {
  test("an arrayPathField element resolves against the confined directory", () => {
    const scope: ToolScope = { pathFields: [], arrayPathFields: ["paths"], confineTo: ".nax/scratchpad" };
    const policy = compileToolPolicy([{ tool: "Bulk", patterns: ["*"] }], root);
    const verdict = policy.check("Bulk", scope, { paths: ["notes.md"] });
    expect(verdict.allowed).toBe(true);
    if (!verdict.allowed) throw new Error("unreachable");
    expect(verdict.resolvedPaths).toEqual([join(policy.root, ".nax", "scratchpad", "notes.md")]);
  });

  test("an absolute arrayPathField element inside the policy root but outside the confined directory is a breach", () => {
    const scope: ToolScope = { pathFields: [], arrayPathFields: ["paths"], confineTo: ".nax/scratchpad" };
    const policy = compileToolPolicy([{ tool: "Bulk", patterns: ["*"] }], root);
    const verdict = policy.check("Bulk", scope, { paths: [join(root, "src", "index.ts")] });
    expect(verdict.allowed).toBe(false);
    if (verdict.allowed) throw new Error("unreachable");
    expect(verdict.breach).toBe(true);
  });
});

describe("confinement applies to the refPathFields branch", () => {
  test("the path half of a rev:path ref resolves against the confined directory", () => {
    const scope: ToolScope = { pathFields: [], refPathFields: ["refs"], confineTo: ".nax/scratchpad" };
    const policy = compileToolPolicy([{ tool: "Bulk", patterns: ["*"] }], root);
    const verdict = policy.check("Bulk", scope, { refs: ["HEAD:notes.md"] });
    expect(verdict.allowed).toBe(true);
    if (!verdict.allowed) throw new Error("unreachable");
    expect(verdict.resolvedPaths).toEqual([join(policy.root, ".nax", "scratchpad", "notes.md")]);
  });

  test("an absolute refPathField path inside the policy root but outside the confined directory is a breach", () => {
    const scope: ToolScope = { pathFields: [], refPathFields: ["refs"], confineTo: ".nax/scratchpad" };
    const policy = compileToolPolicy([{ tool: "Bulk", patterns: ["*"] }], root);
    const verdict = policy.check("Bulk", scope, { refs: [`HEAD:${join(root, "src", "index.ts")}`] });
    expect(verdict.allowed).toBe(false);
    if (verdict.allowed) throw new Error("unreachable");
    expect(verdict.breach).toBe(true);
  });
});

/**
 * Single-frame redesign PR2, Task 13. Pre-move, the containment root was the
 * story's package dir while a workspace install wrote the repo-ROOT manifest
 * outside it, so `resolveWithin` carried an `execTouchedPaths` carve-out to
 * admit exactly those recorded paths. The root move made the containment root
 * the repo root, so the root manifest is in-root by construction and the
 * carve-out is retired. These pin the post-retirement shape.
 */
describe("US-004: redirected confine directories are refused", () => {
  function makeScratchpadRoot(target?: "root" | "nax", realDirectory = false): string {
    const base = makeTestDir("nax-policy-redirected-confine-");
    const testRoot = join(base, "repo");
    const naxDir = join(testRoot, ".nax");
    mkdirSync(naxDir, { recursive: true });
    const scratchpad = join(naxDir, "scratchpad");
    if (realDirectory) mkdirSync(scratchpad);
    if (target !== undefined) symlinkSync(target === "root" ? testRoot : naxDir, scratchpad);
    return testRoot;
  }

  test("AC-1: ScratchpadWrite rejects a symlink to .nax", () => {
    const testRoot = makeScratchpadRoot("nax");
    const policy = compileToolPolicy([{ tool: "ScratchpadWrite", patterns: ["*"] }], testRoot);
    const verdict = policy.check("ScratchpadWrite", confinedScope(), { path: "features/x/prd.json" });
    expect(verdict.allowed).toBe(false);
    if (verdict.allowed) throw new Error("unreachable");
    expect(verdict.breach).toBe(true);
    expect(verdict.reason).toContain("redirected confine directory");
  });

  test("AC-2: ScratchpadWrite rejects a symlink to the policy root", () => {
    const testRoot = makeScratchpadRoot("root");
    const policy = compileToolPolicy([{ tool: "ScratchpadWrite", patterns: ["*"] }], testRoot);
    const verdict = policy.check("ScratchpadWrite", confinedScope(), { path: "notes.md" });
    expect(verdict.allowed).toBe(false);
    if (verdict.allowed) throw new Error("unreachable");
    expect(verdict.breach).toBe(true);
  });

  test("AC-3: ScratchpadRead rejects a redirected confine directory", () => {
    const testRoot = makeScratchpadRoot("nax");
    const policy = compileToolPolicy([{ tool: "ScratchpadRead", patterns: ["*"] }], testRoot);
    const verdict = policy.check("ScratchpadRead", confinedScope(), { path: "features/x/prd.json" });
    expect(verdict.allowed).toBe(false);
    if (verdict.allowed) throw new Error("unreachable");
    expect(verdict.breach).toBe(true);
  });

  test("AC-4: ScratchpadWrite allows a real confine directory", () => {
    const testRoot = makeScratchpadRoot(undefined, true);
    const policy = compileToolPolicy([{ tool: "ScratchpadWrite", patterns: ["*"] }], testRoot);
    expect(policy.check("ScratchpadWrite", confinedScope(), { path: "notes.md" }).allowed).toBe(true);
  });

  test("AC-5: ScratchpadWrite allows a not-yet-created confine directory", () => {
    const testRoot = makeScratchpadRoot();
    const policy = compileToolPolicy([{ tool: "ScratchpadWrite", patterns: ["*"] }], testRoot);
    expect(policy.check("ScratchpadWrite", confinedScope(), { path: "notes.md" }).allowed).toBe(true);
  });

  test("AC-6: an outside confineTo keeps the existing outside-root refusal", () => {
    const testRoot = makeScratchpadRoot();
    const policy = compileToolPolicy([{ tool: "ScratchpadWrite", patterns: ["*"] }], testRoot);
    const verdict = policy.check(
      "ScratchpadWrite",
      { pathFields: ["path"], confineTo: "../outside" },
      { path: "notes.md" },
    );
    expect(verdict.allowed).toBe(false);
    if (verdict.allowed) throw new Error("unreachable");
    expect(verdict.reason).toContain("resolves outside the policy root");
    expect(verdict.reason).not.toContain("redirected confine directory");
  });
});

describe("compileToolPolicy — root move retires the execTouchedPaths carve-out (PR2/Task 13)", () => {
  let rootMoveRoot: string;
  let rootMoveOutside: string;

  beforeAll(() => {
    const base = makeTestDir("nax-policy-root-move-");
    rootMoveRoot = join(base, "repo");
    rootMoveOutside = join(base, "elsewhere");
    mkdirSync(rootMoveRoot, { recursive: true });
    mkdirSync(rootMoveOutside, { recursive: true });
  });

  test("resolveWithin is the 3-arg containment seam", () => {
    // S3-2: the third parameter is the injected OwnedPathsPolicy (required, no
    // default). Function.length is the runtime-visible arity of the declared
    // parameter list, so this is a genuine red pre-change (2) and green
    // post-change (3).
    expect(resolveWithin.length).toBe(3);
  });

  test("a genuinely out-of-root candidate is refused by ordinary containment", () => {
    // Removing the carve-out must not widen containment: a candidate in a
    // sibling directory is still rejected by isInside.
    expect(resolveWithin(rootMoveRoot, join(rootMoveOutside, "package.json"), EMPTY_OWNED_PATHS_POLICY)).toBeNull();
  });

  test("a repo-root manifest is admitted by isInside alone, with no carve-out option", () => {
    // Post-move the containment root IS the repo root, so a GitCommit staging
    // the root manifest needs no execTouchedPaths allowance.
    const policy = compileToolPolicy([{ tool: "GitCommit", patterns: ["*"] }], rootMoveRoot);
    const verdict = policy.check(
      "GitCommit",
      { pathFields: [], arrayPathFields: ["paths"] },
      { message: "chore: refresh root manifest", paths: [join(rootMoveRoot, "package.json")] },
    );
    expect(verdict.allowed).toBe(true);
  });
});
