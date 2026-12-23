/**
 * US-001 — the run temp root: `<parent>/<runId>` under a shared `/tmp/nax`.
 *
 * A flat `/tmp/nax-<runId>` root is hard to find and list, so runs now nest
 * under one `/tmp/nax` parent. That parent is shared, so it cannot be created
 * once and trusted: a `/tmp/nax` made by one OS user is not writable by
 * another. Instead the parent is re-resolved on every call from four host
 * facts the `_sessionTmpDeps` seam exposes — what `lstat` reports, the uid that
 * owns it, whether `access` succeeds, and the uid. Absence is the ordinary
 * shared-parent case (the launcher's recursive mkdir creates it), and so is a
 * real directory the current user owns and can write and search; anything else
 * — a symlink, a non-directory, a foreign owner, a failed `access`, or an
 * `lstat` error other than ENOENT — falls back to `/tmp/nax-<uid>`.
 *
 * US-007 gives the per-uid fallback parent the same three checks. It is only
 * used when it is absent or a real folder the current user owns and can write
 * and search; otherwise the parent is the private `/tmp/nax-<uid>-<token>`,
 * whose 16-hex token nobody can create in advance.
 *
 * Imported through the `@/sandbox` BARREL, not the leaf module: the story's
 * interface promises `runTmpRoot`, `sessionTmpDir` and `_sessionTmpDeps` are
 * reachable from the barrel, and a leaf import would not prove that.
 */
import { describe, expect, test } from "bun:test";
import { _sessionTmpDeps, runTmpRoot, sessionTmpDir } from "#src/sandbox/index";
import {
  type NaxParentKind,
  type SessionTmpDepsLike,
  type SessionTmpHostFacts,
  stubSessionTmpDeps,
  withDepsRestore,
} from "#test/helpers/index";

/** The shared parent every resolvable `/tmp/nax` case nests under. */
const PARENT = "/tmp/nax";

/** The private parent US-007 falls back to, with the process token. */
const PRIVATE_ROOT = /^\/tmp\/nax-501-[0-9a-f]{16}\/run-1$/;

/** An errno-shaped error, the shape `lstatSync` / `accessSync` actually raise. */
function errno(code: string, syscall: string, path: string): Error {
  return Object.assign(new Error(`${code}: ${syscall} '${path}'`), { code, syscall, path });
}

/** `/tmp/nax-<uid>` — the per-uid fallback parent. */
function perUidParent(uid: number): string {
  return `/tmp/nax-${uid}`;
}

/**
 * The shared stub answers the same `lstat` shape for EVERY path, so a case
 * that makes `/tmp/nax` a link or a file would refuse `/tmp/nax-<uid>` too and
 * land on the private parent. US-001's tests pin the per-uid fallback, so this
 * wraps the stub and reports that one folder ABSENT — the host they describe.
 * The shared stub itself is left alone: other packages stub it too.
 */
function stubSharedParentUnusable(facts: SessionTmpHostFacts = {}): void {
  stubSessionTmpDeps(_sessionTmpDeps, facts);
  const deps: SessionTmpDepsLike = _sessionTmpDeps;
  const fallback = perUidParent(facts.uid ?? 501);
  const inner = deps.lstat;
  deps.lstat = (path) => {
    if (path === fallback) throw errno("ENOENT", "lstat", path);
    return inner(path);
  };
}

/** One path's answer from a stubbed host. */
interface HostPath {
  /** What `lstat` reports for it, or the errno it fails with. Defaults to `"ENOENT"`. */
  readonly lstat?: NaxParentKind;
  /** The uid that owns it when `lstat` succeeds. Defaults to the current uid. */
  readonly owner?: number;
  /** `false` makes `access` throw EACCES for it. Defaults to `true`. */
  readonly writable?: boolean;
}

/**
 * Pin a host whose answers differ PER PATH, which the one-answer shared stub
 * cannot express: "the shared parent is unusable and the per-uid folder is a
 * real folder I own" is the whole point of the per-uid fallback. A path the
 * map does not name is absent and writable.
 */
function stubHost(byPath: Record<string, HostPath>, uid = 501): void {
  const deps: SessionTmpDepsLike = _sessionTmpDeps;
  deps.uid = () => uid;
  deps.lstat = (path) => {
    const facts = byPath[path] ?? {};
    const kind = facts.lstat ?? "ENOENT";
    if (kind === "ENOENT" || kind === "EACCES" || kind === "ELOOP") throw errno(kind, "lstat", path);
    return {
      isDirectory: () => kind === "directory",
      isSymbolicLink: () => kind === "symlink",
      uid: facts.owner ?? uid,
    };
  };
  deps.access = (path) => {
    if (byPath[path]?.writable === false) throw errno("EACCES", "access", path);
  };
}

describe("US-001 — run temp root resolution (src/sandbox/session-tmp)", () => {
  withDepsRestore(_sessionTmpDeps);

  test("US-001 AC1: returns /tmp/nax/run-1 when /tmp/nax is absent", () => {
    stubSessionTmpDeps(_sessionTmpDeps, { parent: "ENOENT" });

    expect(runTmpRoot("run-1")).toBe("/tmp/nax/run-1");
  });

  test("US-001 AC1 boundary: the parent is re-resolved on every call, never cached", () => {
    stubSharedParentUnusable({ parent: "ENOENT" });
    expect(runTmpRoot("run-1")).toBe("/tmp/nax/run-1");

    // The host changes between calls — /tmp/nax appeared as a symlink another
    // user owns — so the same run id has to land on the fallback parent now.
    stubSharedParentUnusable({ parent: "symlink", uid: 501 });
    expect(runTmpRoot("run-1")).toBe("/tmp/nax-501/run-1");
  });

  test("US-001 AC2: returns /tmp/nax/run-1 when /tmp/nax is a writable directory", () => {
    stubSessionTmpDeps(_sessionTmpDeps, { parent: "directory", access: "ok" });

    expect(runTmpRoot("run-1")).toBe("/tmp/nax/run-1");
  });

  test("US-001 AC2 boundary: a run id already inside [A-Za-z0-9_-] is used verbatim", () => {
    stubSessionTmpDeps(_sessionTmpDeps, { parent: "directory", access: "ok" });

    expect(runTmpRoot("Run_1-x")).toBe("/tmp/nax/Run_1-x");
  });

  test("US-001 AC3: falls back to /tmp/nax-501/run-1 when access throws EACCES", () => {
    stubSharedParentUnusable({ parent: "directory", access: "EACCES", uid: 501 });

    expect(runTmpRoot("run-1")).toBe("/tmp/nax-501/run-1");
  });

  test("US-001 AC3 boundary: the fallback parent spells the uid verbatim, zero included", () => {
    stubSharedParentUnusable({ parent: "directory", access: "EACCES", uid: 0 });

    expect(runTmpRoot("run-1")).toBe("/tmp/nax-0/run-1");
  });

  test("US-001 AC4: falls back when /tmp/nax is a symbolic link", () => {
    stubSharedParentUnusable({ parent: "symlink", access: "ok", uid: 501 });

    expect(runTmpRoot("run-1")).toBe("/tmp/nax-501/run-1");
  });

  test("US-001 AC4 boundary: a symlink falls back even when access would succeed", () => {
    // Writing through someone else's symlink is the case the fallback exists
    // for, so the link check cannot wait on the access result.
    stubSharedParentUnusable({ parent: "symlink", access: "EACCES", uid: 501 });

    expect(runTmpRoot("run-1")).toBe("/tmp/nax-501/run-1");
  });

  test("US-001 AC5: falls back when /tmp/nax is a regular file", () => {
    stubSharedParentUnusable({ parent: "file", uid: 501 });

    expect(runTmpRoot("run-1")).toBe("/tmp/nax-501/run-1");
  });

  test("US-001 AC5 boundary: a regular file is not a parent even when access succeeds", () => {
    // Writability is not what disqualifies it — not being a directory is.
    stubSharedParentUnusable({ parent: "file", access: "ok", uid: 501 });

    expect(runTmpRoot("run-1")).toBe("/tmp/nax-501/run-1");
  });

  test("US-001 AC6: falls back when lstat fails with EACCES", () => {
    stubSharedParentUnusable({ parent: "EACCES", uid: 501 });

    expect(runTmpRoot("run-1")).toBe("/tmp/nax-501/run-1");
  });

  test("US-001 AC6 boundary: any lstat failure other than ENOENT falls back too", () => {
    // ENOENT is the one failure that means "create /tmp/nax"; every other errno
    // means the path is there in some shape nax cannot vouch for.
    stubSharedParentUnusable({ parent: "ELOOP", uid: 501 });

    expect(runTmpRoot("run-1")).toBe("/tmp/nax-501/run-1");
  });

  test("US-001 AC7: sessionTmpDir sanitizes both parts under the resolved parent", () => {
    stubSessionTmpDeps(_sessionTmpDeps, { parent: "ENOENT" });

    expect(sessionTmpDir("run-1", "US 001/impl")).toBe("/tmp/nax/run-1/US_001_impl");
  });

  test("US-001 AC7 boundary: every separator in a nested session name is neutralised", () => {
    stubSessionTmpDeps(_sessionTmpDeps, { parent: "ENOENT" });

    expect(sessionTmpDir("run-1", "a/b")).toBe("/tmp/nax/run-1/a_b");
    expect(sessionTmpDir("run-1", "a/b/c")).toBe("/tmp/nax/run-1/a_b_c");
  });

  test("US-001 AC7 boundary: a traversal-shaped session name stays one flat segment", () => {
    stubSessionTmpDeps(_sessionTmpDeps, { parent: "ENOENT" });

    const segment = sessionTmpDir("run-1", "../../etc").slice(`${runTmpRoot("run-1")}/`.length);

    // No separator survives sanitisation, so the session part can never name
    // anything outside the run root.
    expect(segment).not.toContain("/");
    expect(segment).not.toBe("..");
  });

  test("US-001 AC7: the fallback layout sanitizes exactly the same way", () => {
    stubSharedParentUnusable({ parent: "symlink", uid: 501 });

    expect(sessionTmpDir("run-1", "US 001/impl")).toBe("/tmp/nax-501/run-1/US_001_impl");
  });

  test("US-001 AC8: a traversal-shaped run id stays one flat segment under the parent", () => {
    stubSessionTmpDeps(_sessionTmpDeps, { parent: "ENOENT" });

    const root = runTmpRoot("../x");

    expect(root).toBe("/tmp/nax/.._x");
    // No separator survives sanitisation, so nothing follows the parent but the
    // sanitised run id itself.
    expect(root.slice(`${PARENT}/`.length)).not.toContain("/");
  });

  test("US-001 AC8 boundary: a deeper traversal run id cannot escape the parent either", () => {
    stubSessionTmpDeps(_sessionTmpDeps, { parent: "ENOENT" });

    expect(runTmpRoot("../../etc")).toBe("/tmp/nax/.._.._etc");
  });

  test("US-001 AC7/AC8: the session directory is a child of that run's own root", () => {
    stubSessionTmpDeps(_sessionTmpDeps, { parent: "ENOENT" });

    expect(sessionTmpDir("run-1", "US-001-implementer").startsWith(`${runTmpRoot("run-1")}/`)).toBe(true);
    // ...and a sibling run's root is never a prefix of it.
    expect(sessionTmpDir("run-2", "x").startsWith(`${runTmpRoot("run-1")}/`)).toBe(false);
  });

  test("falls back when /tmp/nax is owned by another user, even if it is writable", () => {
    // A world-writable /tmp/nax another user created would let that user plant
    // symlinks or read what sandboxed commands write via $TMPDIR.
    stubSharedParentUnusable({ parent: "directory", access: "ok", uid: 501, owner: 502 });

    expect(runTmpRoot("run-1")).toBe("/tmp/nax-501/run-1");
  });

  test("keeps the shared parent when the current user owns it", () => {
    stubSessionTmpDeps(_sessionTmpDeps, { parent: "directory", access: "ok", uid: 501, owner: 501 });

    expect(runTmpRoot("run-1")).toBe("/tmp/nax/run-1");
  });
});

describe("US-007 — the per-uid and private temp parents (src/sandbox/session-tmp)", () => {
  withDepsRestore(_sessionTmpDeps);

  test("US-007 AC1: uses /tmp/nax-501 when the shared parent is unusable and the per-uid folder is absent", () => {
    stubHost({ "/tmp/nax": { lstat: "symlink" } });

    expect(runTmpRoot("run-1")).toBe("/tmp/nax-501/run-1");
  });

  test("US-007 AC2: uses /tmp/nax-501 when it is a real folder the current user owns and can write and search", () => {
    // The pre-flight D-1 ruling: the same three checks `/tmp/nax` gets —
    // a real directory, owned by this uid, `access(W_OK | X_OK)` succeeding.
    stubHost({
      "/tmp/nax": { lstat: "symlink" },
      "/tmp/nax-501": { lstat: "directory", owner: 501, writable: true },
    });

    expect(runTmpRoot("run-1")).toBe("/tmp/nax-501/run-1");
  });

  test("US-007 AC3: refuses a per-uid folder owned by another user", () => {
    stubHost({
      "/tmp/nax": { lstat: "symlink" },
      "/tmp/nax-501": { lstat: "directory", owner: 502, writable: true },
    });

    expect(runTmpRoot("run-1")).toMatch(PRIVATE_ROOT);
  });

  test("US-007 AC4: refuses a per-uid path that is a symbolic link", () => {
    stubHost({
      "/tmp/nax": { lstat: "symlink" },
      "/tmp/nax-501": { lstat: "symlink", owner: 501, writable: true },
    });

    expect(runTmpRoot("run-1")).toMatch(PRIVATE_ROOT);
  });

  test("US-007 AC5: refuses a per-uid path that is a regular file", () => {
    stubHost({
      "/tmp/nax": { lstat: "symlink" },
      "/tmp/nax-501": { lstat: "file", owner: 501, writable: true },
    });

    expect(runTmpRoot("run-1")).toMatch(PRIVATE_ROOT);
  });

  test("US-007 AC6: refuses a per-uid folder whose lstat fails with EACCES", () => {
    stubHost({ "/tmp/nax": { lstat: "symlink" }, "/tmp/nax-501": { lstat: "EACCES" } });

    expect(runTmpRoot("run-1")).toMatch(PRIVATE_ROOT);
  });

  test("US-007 AC7: two calls that both need the private parent return the same path", () => {
    stubHost({ "/tmp/nax": { lstat: "symlink" }, "/tmp/nax-501": { lstat: "file" } });

    const first = runTmpRoot("run-1");
    const second = runTmpRoot("run-1");

    expect(first).toMatch(PRIVATE_ROOT);
    expect(second).toBe(first);
  });

  test("US-007 AC13: refuses a per-uid folder it owns but cannot write and search", () => {
    stubHost({
      "/tmp/nax": { lstat: "symlink" },
      "/tmp/nax-501": { lstat: "directory", owner: 501, writable: false },
    });

    expect(runTmpRoot("run-1")).toMatch(PRIVATE_ROOT);
  });

  test("US-007 boundary: the per-uid parent is spelled from the current uid, zero included", () => {
    stubHost({ "/tmp/nax": { lstat: "symlink" } }, 0);

    expect(runTmpRoot("run-1")).toBe("/tmp/nax-0/run-1");
  });

  test("US-007 boundary: the private parent keeps its own uid segment and the sanitized run id", () => {
    stubHost({ "/tmp/nax": { lstat: "file" }, "/tmp/nax-501": { lstat: "file" } });

    expect(runTmpRoot("../x")).toMatch(/^\/tmp\/nax-501-[0-9a-f]{16}\/\.\._x$/);
  });
});
