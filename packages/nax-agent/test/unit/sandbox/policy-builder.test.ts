import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { join, sep } from "node:path";
import { DEFAULT_SANDBOX_CONFIG, type SandboxConfig } from "#src/config/schemas-sandbox";
import { NaxError } from "#src/infra/index";
import { realOrRaw } from "#src/internal/realpath";
import { CLAUDE_SETTINGS_FILES } from "#src/sandbox/claude-settings";
import { SRT_MACOS_TMPDIR_DENIES } from "#src/sandbox/defaults";
import { buildSandboxPolicy, listNaxEntries, type SandboxPolicyInput } from "#src/sandbox/index";
import { EMPTY_OWNED_PATHS_POLICY } from "#src/tools/owned-paths";
import { cleanupTempDir, makeTempDir } from "#test/helpers/index";
import { naxOwnedPathsPolicy } from "#test/helpers/nax-owned-paths";

const GLOB = /[*?[\]{}]/;

let base: string;
let root: string;
let home: string;

beforeEach(() => {
  base = realOrRaw(makeTempDir("sbx-policy-"));
  root = join(base, "repo");
  home = join(base, "home");
  mkdirSync(join(root, ".nax", "features", "f1"), { recursive: true });
  mkdirSync(home, { recursive: true });
});
afterEach(() => cleanupTempDir(base));

function input(over: Partial<SandboxPolicyInput> = {}): SandboxPolicyInput {
  return {
    root,
    git: { kind: "main", gitDir: join(root, ".git") },
    gitGuardFiles: [],
    naxEntries: ["config.json", "features", "rules", "scratchpad", "cache"],
    ownedPaths: naxOwnedPathsPolicy,
    projectStateDir: ".nax",
    credentialFiles: [join(base, "gnax", "credentials"), join(base, "gnax", "credentials-bak-2")],
    home,
    tempRoots: [join(base, "tmp")],
    platform: "linux",
    config: DEFAULT_SANDBOX_CONFIG,
    ...over,
  };
}

describe("buildSandboxPolicy", () => {
  test("F1: no denyWrite or denyRead entry contains a glob character", () => {
    const policy = buildSandboxPolicy(input());
    for (const p of [...policy.denyWrite, ...policy.denyRead, ...policy.writeRoots]) expect(p).not.toMatch(GLOB);
  });

  test("every emitted path is absolute", () => {
    const policy = buildSandboxPolicy(input());
    for (const p of [...policy.denyWrite, ...policy.denyRead, ...policy.writeRoots])
      expect(p.startsWith("/")).toBe(true);
  });

  test("protected nax paths are literal denies", () => {
    const policy = buildSandboxPolicy(input());
    expect(policy.denyWrite).toContain(join(root, ".nax", "config.json"));
    expect(policy.denyWrite).toContain(join(root, ".nax", "mono"));
    expect(policy.denyWrite).toContain(join(root, ".queue.txt"));
    expect(policy.denyWrite).toContain(join(root, ".queue.txt.processing"));
  });

  test("#2260: every top-level .nax entry except the scratchpad is denied whole", () => {
    const policy = buildSandboxPolicy(input());
    for (const name of ["config.json", "features", "rules", "cache"]) {
      expect(policy.denyWrite).toContain(join(root, ".nax", name));
    }
    expect(policy.denyWrite).not.toContain(join(root, ".nax", "scratchpad"));
  });

  test("#2260: one features deny replaces the per-feature prd.json denies", () => {
    const policy = buildSandboxPolicy(input());
    expect(policy.denyWrite.filter((p) => p.startsWith(join(root, ".nax", "features")))).toEqual([
      join(root, ".nax", "features"),
    ]);
  });

  test("#2260: every entry nax loads as input is denied even when absent (rules, hooks, plugins, prompt templates)", () => {
    const policy = buildSandboxPolicy(input({ naxEntries: [] }));
    for (const name of [
      "config.json",
      "mono",
      "rules",
      "context.md",
      "hooks.json",
      "plugins",
      "templates",
      "prompts",
    ]) {
      expect(policy.denyWrite).toContain(join(root, ".nax", name));
    }
  });

  test("#2260: an allowWrite opt-in lifts exactly that entry's deny", () => {
    const config: SandboxConfig = {
      ...DEFAULT_SANDBOX_CONFIG,
      filesystem: { allowWrite: [".nax/rules"], denyRead: [], allowSharedTmp: false },
    };
    const policy = buildSandboxPolicy(input({ config }));
    expect(policy.denyWrite).not.toContain(join(root, ".nax", "rules"));
    expect(policy.denyWrite).toContain(join(root, ".nax", "cache"));
  });

  test("#2260: features, config.json and mono stay denied even when listed in allowWrite", () => {
    const allowWrite = [".nax/features", ".nax/config.json", ".nax/mono"];
    const config: SandboxConfig = {
      ...DEFAULT_SANDBOX_CONFIG,
      filesystem: { allowWrite, denyRead: [], allowSharedTmp: false },
    };
    const policy = buildSandboxPolicy(input({ config }));
    for (const name of ["features", "config.json", "mono"])
      expect(policy.denyWrite).toContain(join(root, ".nax", name));
  });

  test("main checkout: hooks and config of the git dir are denied", () => {
    const policy = buildSandboxPolicy(input());
    expect(policy.denyWrite).toContain(join(root, ".git", "hooks"));
    expect(policy.denyWrite).toContain(join(root, ".git", "config"));
    // info/exclude is a read-side ignore rule a reviewer could plant to hide files from the guard (#2552).
    expect(policy.denyWrite).toContain(join(root, ".git", "info"));
    expect(policy.writeRoots).not.toContain(join(root, ".git"));
  });

  test("no git repo: no git denies at all", () => {
    const policy = buildSandboxPolicy(input({ git: { kind: "none" } }));
    // `.gitconfig` and `.gitmodules` are srt's root names (#3038), not git-dir denies: match whole segments.
    const gitDir = join(root, ".git");
    expect(policy.denyWrite.some((p) => p === gitDir || p.startsWith(`${gitDir}${sep}`))).toBe(false);
  });

  test("F2 + finding 4: a worktree gets its git write roots and every pointer denied", () => {
    const common = join(base, "main", ".git");
    const gitDir = join(common, "worktrees", "US-001");
    const policy = buildSandboxPolicy(input({ git: { kind: "worktree", gitDir, commonDir: common } }));
    expect(policy.writeRoots).toContain(gitDir);
    for (const p of [
      join(common, "hooks"),
      join(common, "config"),
      join(common, "info"),
      join(common, "config.worktree"),
      join(root, ".git"),
      join(gitDir, "gitdir"),
      join(gitDir, "commondir"),
      join(gitDir, "config.worktree"),
      join(gitDir, "info"),
    ]) {
      expect(policy.denyWrite).toContain(p);
    }
  });

  test("#2211: a worktree writes only its own admin dir and the shared objects/refs/logs/reftable/lfs, never the common dir", () => {
    const common = join(base, "main", ".git");
    const gitDir = join(common, "worktrees", "US-001");
    const policy = buildSandboxPolicy(input({ git: { kind: "worktree", gitDir, commonDir: common } }));
    const gitRoots = policy.writeRoots.filter((p) => p === common || p.startsWith(`${common}/`));
    expect(gitRoots.sort()).toEqual(
      [
        gitDir,
        join(common, "objects"),
        join(common, "refs"),
        join(common, "logs"),
        // A reftable repo (extensions.refStorage=reftable) keeps every shared ref here.
        join(common, "reftable"),
        join(common, "lfs"),
      ].sort(),
    );
    // So the top-level redirect files and submodule git dirs fall outside every write root.
    for (const outside of [join(common, "commondir"), join(common, "modules"), join(common, "worktrees", "US-002")]) {
      expect(policy.writeRoots.some((r) => outside === r || outside.startsWith(`${r}/`))).toBe(false);
    }
  });

  test("#2198: main checkout denies config.worktree, which an empty srt stub leaves valid", () => {
    const policy = buildSandboxPolicy(input());
    expect(policy.denyWrite).toContain(join(root, ".git", "config.worktree"));
  });

  test("#2198: main checkout never emits an absent commondir itself (srt would stub it empty and break git)", () => {
    const policy = buildSandboxPolicy(input());
    expect(policy.denyWrite).not.toContain(join(root, ".git", "commondir"));
  });

  test("#2198: every git guard file (commondir, sibling worktree pointers) becomes a literal deny", () => {
    const common = join(base, "main", ".git");
    const gitDir = join(common, "worktrees", "US-001");
    const guards = [
      join(common, "commondir"),
      join(common, "worktrees", "US-002", "gitdir"),
      join(common, "worktrees", "US-002", "commondir"),
      join(common, "worktrees", "US-002", "config.worktree"),
      join(base, "main", ".nax-wt", "US-002", ".git"),
    ];
    const policy = buildSandboxPolicy(
      input({ git: { kind: "worktree", gitDir, commonDir: common }, gitGuardFiles: guards }),
    );
    for (const p of guards) expect(policy.denyWrite).toContain(p);
    expect(new Set(policy.denyWrite).size).toBe(policy.denyWrite.length);
  });

  test("US-006 AC13: the trust store is denied even when its parent is writable", () => {
    const trustStoreFile = join(home, ".nax", "trust.json");
    const config: SandboxConfig = {
      ...DEFAULT_SANDBOX_CONFIG,
      filesystem: { allowWrite: ["~/.nax"], denyRead: [], allowSharedTmp: false },
    };
    const policy = buildSandboxPolicy(input({ config, trustStoreFile }));
    expect(policy.denyWrite).toContain(trustStoreFile);
  });

  test("US-006 AC14: no trust store input adds no undefined deny", () => {
    const policy = buildSandboxPolicy(input());
    expect(policy.denyWrite.some((path) => path === undefined)).toBe(false);
  });

  test("finding 5: the approvals file is always denied, even inside a write root", () => {
    const approvalsFile = join(home, ".cache", "nax", "approvals.json");
    const policy = buildSandboxPolicy(input({ approvalsFile }));
    expect(policy.writeRoots).toContain(join(home, ".cache"));
    expect(policy.denyWrite).toContain(approvalsFile);
  });

  test("write roots: root, temp roots, built-in caches; a SHARED macOS session adds /tmp/claude and ~/Library/Caches", () => {
    const linux = buildSandboxPolicy(input());
    expect(linux.writeRoots).toContain(root);
    expect(linux.writeRoots).toContain(join(base, "tmp"));
    expect(linux.writeRoots).toContain(join(home, ".bun", "install", "cache"));
    expect(linux.writeRoots).not.toContain(join(home, "Library", "Caches"));
    const mac = buildSandboxPolicy(input({ platform: "darwin" }));
    expect(mac.writeRoots).toContain(join(home, "Library", "Caches"));
    expect(mac.writeRoots).toContain(realOrRaw("/tmp/claude"));
  });

  test("#2301: the deny list offers both the /tmp and the /private/tmp spelling", () => {
    // Measured 2026-09-30 on macOS with the project's srt 0.0.77: with
    // `/tmp/claude` present, EITHER spelling alone denies the write — srt
    // normalises a path that already exists. We emit the pair anyway because the
    // two collapse into one entry only by way of `realOrRaw`, and that depends on
    // the host: where `/tmp` is a real directory rather than a symlink to
    // `/private/tmp`, each spelling stands on its own.
    expect(SRT_MACOS_TMPDIR_DENIES).toEqual(["/tmp/claude", "/private/tmp/claude"]);
  });

  test("#2301: a confined darwin session denies both spellings of srt's forced TMPDIR", () => {
    const policy = buildSandboxPolicy(input({ platform: "darwin", confined: true }));
    for (const spelling of ["/tmp/claude", "/private/tmp/claude"])
      expect(policy.denyWrite).toContain(realOrRaw(spelling));
  });

  test("#2301: a confined darwin session drops /tmp/claude from its write roots", () => {
    const policy = buildSandboxPolicy(input({ platform: "darwin", confined: true }));
    expect(policy.writeRoots).not.toContain(realOrRaw("/tmp/claude"));
    // The other macOS-only root is unrelated to TMPDIR and stays.
    expect(policy.writeRoots).toContain(join(home, "Library", "Caches"));
  });

  test("#2301: a shared-temp darwin session gets no /tmp/claude deny", () => {
    // `confined` absent = shared roots = the opt-out posture; the write root is
    // still granted (the write-roots inventory test above covers that). No deny:
    // `defaultTempRoots` allows `/tmp` outright, so `/tmp/claude` sits inside an
    // allowed root and denying it would contradict the session's own denial hint.
    const policy = buildSandboxPolicy(input({ platform: "darwin" }));
    expect(policy.denyWrite).not.toContain(realOrRaw("/tmp/claude"));
  });

  test("#2301: a confined linux session is untouched — bwrap needs its own check", () => {
    const policy = buildSandboxPolicy(input({ platform: "linux", confined: true }));
    expect(policy.denyWrite).not.toContain(realOrRaw("/tmp/claude"));
    expect(policy.denyWrite).not.toContain(realOrRaw("/private/tmp/claude"));
  });

  test("credential read denies: built-ins under home plus the listed nax credential files", () => {
    const policy = buildSandboxPolicy(input());
    expect(policy.denyRead).toContain(join(home, ".ssh"));
    expect(policy.denyRead).toContain(join(home, ".npmrc"));
    expect(policy.denyRead).toContain(join(base, "gnax", "credentials-bak-2"));
  });

  test("US-009 AC-1: glab credentials are denied under the input home", () => {
    const policy = buildSandboxPolicy(input());
    expect(policy.denyRead).toContain(join(home, ".config", "glab-cli"));
  });

  test("glab credentials are denied where macOS keeps them too", () => {
    const policy = buildSandboxPolicy(input());
    expect(policy.denyRead).toContain(join(home, "Library", "Application Support", "glab-cli"));
  });

  test("the SSH agent's socket is unreadable, wherever it lives", () => {
    const socket = join(base, "agent.sock");
    expect(buildSandboxPolicy(input({ sshAgentSocket: socket })).denyRead).toContain(socket);
  });

  test("an SSH agent socket that is relative or holds a glob character is left out, not fatal", () => {
    for (const sshAgentSocket of ["agent.sock", join(base, "agent*.sock")]) {
      expect(buildSandboxPolicy(input({ sshAgentSocket })).denyRead).toEqual(buildSandboxPolicy(input()).denyRead);
    }
  });

  test("US-009 AC-2: gh credentials remain denied under the input home", () => {
    const policy = buildSandboxPolicy(input());
    expect(policy.denyRead).toContain(join(home, ".config", "gh"));
  });

  test("US-007 AC-10: azure credentials are denied under the input home", () => {
    const policy = buildSandboxPolicy(input());
    expect(policy.denyRead).toContain(join(home, ".azure"));
  });

  test("US-007 AC-11: the gpg keyring is denied under the input home", () => {
    const policy = buildSandboxPolicy(input());
    expect(policy.denyRead).toContain(join(home, ".gnupg"));
  });

  test("US-007 AC-12: kubernetes credentials are denied under the input home", () => {
    const policy = buildSandboxPolicy(input());
    expect(policy.denyRead).toContain(join(home, ".kube"));
  });

  test("US-009 AC-3: a glob in a nonexistent home is rejected as a non-literal policy path", () => {
    const malformedHome = join(base, "missing-home-*");
    expect(() => buildSandboxPolicy(input({ home: malformedHome }))).toThrow(
      expect.objectContaining({ code: "SANDBOX_POLICY_NOT_LITERAL" }),
    );
  });

  test("config extras: ~ expands, relative allowWrite resolves against the root", () => {
    const config: SandboxConfig = {
      ...DEFAULT_SANDBOX_CONFIG,
      filesystem: {
        allowWrite: ["~/tool/custom", "../build-out", "in-root"],
        denyRead: ["~/secrets"],
        allowSharedTmp: false,
      },
    };
    const policy = buildSandboxPolicy(input({ config }));
    expect(policy.writeRoots).toContain(join(home, "tool", "custom"));
    expect(policy.writeRoots).toContain(join(base, "build-out"));
    expect(policy.writeRoots).not.toContain(join(root, "in-root"));
    expect(policy.denyRead).toContain(join(home, "secrets"));
  });

  test("macOS: what is unreadable outside the root is write-denied, unless it holds a write root", () => {
    const config: SandboxConfig = {
      ...DEFAULT_SANDBOX_CONFIG,
      filesystem: { allowWrite: [], denyRead: ["~/private", "~/go", "hidden"], allowSharedTmp: false },
    };
    const mac = buildSandboxPolicy(input({ config, platform: "darwin" }));
    expect(mac.denyWrite).toContain(join(home, "private"));
    expect(mac.denyWrite).toContain(join(base, "gnax", "credentials"));
    expect(mac.denyWrite).not.toContain(join(home, "go"));
    expect(mac.denyWrite).not.toContain(join(root, "hidden"));
    expect(buildSandboxPolicy(input({ config })).denyWrite).not.toContain(join(home, "private"));
  });

  test("a worktree session does not follow a link that the main checkout's session left in .git", () => {
    const commonDir = join(base, "main", ".git");
    const gitDir = join(commonDir, "worktrees", "w");
    const outside = join(base, "outside");
    for (const dir of [gitDir, join(commonDir, "objects"), outside]) mkdirSync(dir, { recursive: true });
    symlinkSync(outside, join(commonDir, "lfs"));
    const { writeRoots } = buildSandboxPolicy(input({ git: { kind: "worktree", gitDir, commonDir } }));
    expect(writeRoots).toContain(gitDir);
    expect(writeRoots).toContain(join(commonDir, "objects"));
    expect(writeRoots).not.toContain(outside);
    const moved = buildSandboxPolicy(input({ git: { kind: "worktree", gitDir: outside, commonDir } }));
    expect(moved.writeRoots).not.toContain(outside);
  });

  test("F1: config extras are pinned glob-free too", () => {
    const config: SandboxConfig = {
      ...DEFAULT_SANDBOX_CONFIG,
      filesystem: {
        allowWrite: ["~/tool/custom", "../build-out", "in-root"],
        denyRead: ["~/secrets"],
        allowSharedTmp: false,
      },
    };
    const policy = buildSandboxPolicy(input({ config }));
    for (const p of [...policy.denyWrite, ...policy.denyRead, ...policy.writeRoots]) expect(p).not.toMatch(GLOB);
  });

  test("F1: a glob that bypassed the schema throws instead of reaching the backend", () => {
    const withAllow: SandboxConfig = {
      ...DEFAULT_SANDBOX_CONFIG,
      filesystem: { allowWrite: ["out-*"], denyRead: [], allowSharedTmp: false },
    };
    const withDeny: SandboxConfig = {
      ...DEFAULT_SANDBOX_CONFIG,
      filesystem: { allowWrite: [], denyRead: ["~/secret*"], allowSharedTmp: false },
    };
    expect(() => buildSandboxPolicy(input({ config: withAllow }))).toThrow(/glob/);
    expect(() => buildSandboxPolicy(input({ config: withDeny }))).toThrow(/glob/);
  });

  test("finding 3: a nonexistent deny under a symlinked parent is emitted in its resolved spelling", () => {
    const real = join(base, "real");
    mkdirSync(join(real, ".nax"), { recursive: true });
    const link = join(base, "link");
    symlinkSync(real, link);
    const policy = buildSandboxPolicy(input({ root: link, naxEntries: [] }));
    expect(policy.denyWrite).toContain(join(real, ".nax", "rules"));
    expect(policy.writeRoots).toContain(real);
  });

  test("network: absent allowedDomains is open (no key); a list passes through", () => {
    expect(buildSandboxPolicy(input()).network).toEqual({});
    const config: SandboxConfig = { ...DEFAULT_SANDBOX_CONFIG, network: { allowedDomains: ["registry.npmjs.org"] } };
    expect(buildSandboxPolicy(input({ config })).network).toEqual({
      allowedDomains: ["registry.npmjs.org"],
      allowLocalBinding: true,
    });
  });

  test("no duplicates", () => {
    const policy = buildSandboxPolicy(input({ tempRoots: [join(base, "tmp"), join(base, "tmp")] }));
    expect(new Set(policy.writeRoots).size).toBe(policy.writeRoots.length);
  });
});

/**
 * US-005 — the deny for the Linux placeholder ledger directory.
 *
 * Pinned, not derived: `pinnedDenyWrite()` spells out the list the existing
 * fixture produced WITHOUT `placeholderLedgerDir` (plus the #3038 root names), in order, so an
 * absent input that quietly adds an entry (or a deny that moves) fails here
 * instead of passing as an unrecognised extra.
 */
function pinnedDenyWrite(): string[] {
  const nax = join(root, ".nax");
  return [
    join(nax, "config.json"),
    join(nax, "features"),
    join(nax, "rules"),
    join(nax, "cache"),
    join(nax, "config.local.json"),
    join(nax, "mono"),
    join(nax, "context.md"),
    join(nax, "hooks.json"),
    join(nax, "plugins"),
    join(nax, "templates"),
    join(nax, "prompts"),
    join(root, ".queue.txt"),
    join(root, ".queue.txt.processing"),
    join(root, ".git", "hooks"),
    join(root, ".git", "config"),
    join(root, ".git", "info"),
    join(root, ".git", "config.worktree"),
    join(root, ".claude", "settings.json"),
    join(root, ".claude", "settings.local.json"),
    // #3038: srt's mandatory names, spelled out against the root.
    ...[
      ".gitconfig",
      ".gitmodules",
      ".bashrc",
      ".bash_profile",
      ".zshrc",
      ".zprofile",
      ".profile",
      ".ripgreprc",
      ".mcp.json",
      ".vscode",
      ".idea",
      ".claude/commands",
      ".claude/agents",
    ].map((name) => join(root, name)),
  ];
}

describe("US-005 — the placeholder ledger directory is denied", () => {
  test("AC-4: with the optional input absent the fixture's denyWrite is exactly the pre-change list", () => {
    expect(buildSandboxPolicy(input()).denyWrite).toEqual(pinnedDenyWrite());
  });

  test("AC-4 boundary: an explicit undefined placeholderLedgerDir adds no deny either", () => {
    expect(buildSandboxPolicy(input({ placeholderLedgerDir: undefined })).denyWrite).toEqual(pinnedDenyWrite());
  });

  test("a present placeholderLedgerDir is denied immediately after the trust store", () => {
    const trustStoreFile = join(home, ".nax", "trust.json");
    const ledgerDir = join(home, ".nax", "sandbox", "placeholders");
    const policy = buildSandboxPolicy(input({ trustStoreFile, placeholderLedgerDir: ledgerDir }));
    const at = policy.denyWrite.indexOf(realOrRaw(trustStoreFile));
    expect(at).toBeGreaterThan(-1);
    expect(policy.denyWrite[at + 1]).toBe(realOrRaw(ledgerDir));
  });

  test("the ledger deny uses literal()'s realOrRaw spelling, like every other deny", () => {
    // A symlinked ancestor: the deny must name the location a write lands in,
    // because srt realpaths the paths that exist and the ledger directory does.
    const real = join(base, "real-nax");
    mkdirSync(real, { recursive: true });
    const link = join(base, "link-nax");
    symlinkSync(real, link);
    const policy = buildSandboxPolicy(input({ placeholderLedgerDir: join(link, "sandbox", "placeholders") }));
    expect(policy.denyWrite).toContain(join(real, "sandbox", "placeholders"));
    expect(policy.denyWrite.some((p) => p.startsWith(link))).toBe(false);
  });

  test("a glob character in the ledger directory is refused, exactly like any other policy path", () => {
    expect(() => buildSandboxPolicy(input({ placeholderLedgerDir: join(base, "led*gers") }))).toThrow(
      expect.objectContaining({ code: "SANDBOX_POLICY_NOT_LITERAL" }),
    );
  });
});

describe("buildSandboxPolicy reads owned paths from the port (S3-2)", () => {
  test("nax's policy and a project-state dir give today's denies", () => {
    const policy = buildSandboxPolicy({ ...input(), naxEntries: [] });
    expect(policy.denyWrite).toContain(join(root, ".nax", "config.json"));
    expect(policy.denyWrite).toContain(join(root, ".queue.txt"));
    expect(policy.denyWrite).not.toContain(join(root, ".nax", "scratchpad"));
  });

  test("the empty policy denies no owned entries and no root files", () => {
    const policy = buildSandboxPolicy({ ...input(), ownedPaths: EMPTY_OWNED_PATHS_POLICY, naxEntries: ["features"] });
    expect(policy.denyWrite).toContain(join(root, ".nax", "features"));
    expect(policy.denyWrite).not.toContain(join(root, ".nax", "config.json"));
    expect(policy.denyWrite).not.toContain(join(root, ".queue.txt"));
  });

  test("no project-state dir: no project-state denies at all", () => {
    const policy = buildSandboxPolicy({
      ...input(),
      ownedPaths: naxOwnedPathsPolicy,
      projectStateDir: undefined,
      naxEntries: ["features"],
    });
    expect(policy.denyWrite.some((p) => p.includes(`${join(root, ".nax")}`))).toBe(false);
    expect(policy.denyWrite).toContain(join(root, ".queue.txt"));
  });
});

// US-006: Claude Code loads its allow rules, hooks and MCP servers from these
// two files at the session root, so a write into either one weakens every later
// session in that workdir. Both are denied as write targets -- through the same
// `realOrRaw` resolution as every other entry, so the deny holds whether or not
// the file (or `.claude/` itself) exists yet. `.claude` is deliberately NOT
// denied: a project keeps skills, commands and agents there.
describe("US-006 — the session-root Claude settings files are denied", () => {
  const settingsPath = (name: string): string => realOrRaw(join(root, ".claude", name));

  test("AC-1: .claude/settings.json is a deny entry", () => {
    const policy = buildSandboxPolicy(input());
    expect(policy.denyWrite).toContain(settingsPath("settings.json"));
  });

  // Branch review B1: the names come from the one canonical list, which the
  // NATIVE tool policy refuses to the same paths. Pinning the sandbox to that
  // constant is what keeps the two guards from drifting apart.
  test("B1: every canonical CLAUDE_SETTINGS_FILES entry is denied, from the shared constant", () => {
    const policy = buildSandboxPolicy(input());
    for (const rel of CLAUDE_SETTINGS_FILES) expect(policy.denyWrite).toContain(realOrRaw(join(root, rel)));
  });

  test("AC-2: .claude/settings.local.json is a deny entry", () => {
    const policy = buildSandboxPolicy(input());
    expect(policy.denyWrite).toContain(settingsPath("settings.local.json"));
  });

  test("AC-3: both are denied while .claude/ does not exist yet", () => {
    expect(existsSync(join(root, ".claude"))).toBe(false);
    const policy = buildSandboxPolicy(input());
    expect(policy.denyWrite).toContain(settingsPath("settings.json"));
    expect(policy.denyWrite).toContain(settingsPath("settings.local.json"));
  });

  test("AC-3 boundary: an absent .claude/ under a symlinked root keeps the resolved spelling", () => {
    const real = join(base, "real-claude");
    mkdirSync(real, { recursive: true });
    const link = join(base, "link-claude");
    symlinkSync(real, link);
    const policy = buildSandboxPolicy(input({ root: link }));
    expect(policy.denyWrite).toContain(join(real, ".claude", "settings.json"));
    expect(policy.denyWrite).toContain(join(real, ".claude", "settings.local.json"));
  });

  test("AC-3 boundary: both stay denied once .claude/ and the files exist", async () => {
    mkdirSync(join(root, ".claude"), { recursive: true });
    for (const name of ["settings.json", "settings.local.json"]) await Bun.write(join(root, ".claude", name), "{}");
    const policy = buildSandboxPolicy(input());
    for (const name of ["settings.json", "settings.local.json"]) expect(policy.denyWrite).toContain(settingsPath(name));
  });

  test("AC-4: the denies are platform-independent (linux and darwin)", () => {
    for (const platform of ["linux", "darwin"] as const) {
      const policy = buildSandboxPolicy(input({ platform }));
      for (const name of ["settings.json", "settings.local.json"])
        expect(policy.denyWrite).toContain(settingsPath(name));
    }
  });

  test("AC-5: .claude itself is never a deny entry", () => {
    const policy = buildSandboxPolicy(input());
    const dir = join(root, ".claude");
    expect(policy.denyWrite).not.toContain(realOrRaw(dir));
    expect(policy.denyWrite.some((p) => p === dir || p === `${dir}/`)).toBe(false);
  });
});

/**
 * US-008 (M7): a `.nax/` entry that is a symlink to a glob-named path used to pass
 * the discovery filter (its NAME is literal), then `literal()` threw
 * `SANDBOX_POLICY_NOT_LITERAL` on the resolved target and every sandboxed command
 * failed until the link was removed by hand. Discovery now drops it.
 */
describe("US-008 (M7) — a .nax symlink to a glob-named path", () => {
  /** `.nax/zz` -> `<base>/outside/a*b` (the target is missing, `outside` exists). */
  function poisonedNax(): { outside: string; globTarget: string } {
    const outside = join(base, "outside");
    mkdirSync(outside, { recursive: true });
    const globTarget = join(outside, "a*b");
    symlinkSync(globTarget, join(root, ".nax", "zz"));
    return { outside, globTarget };
  }

  test("AC-5: buildSandboxPolicy takes the entries listNaxEntries discovered and does not throw", async () => {
    poisonedNax();
    const naxEntries = await listNaxEntries(root, ".nax");
    expect(naxEntries).toContain("features");
    expect(naxEntries).not.toContain("zz");
    const policy = buildSandboxPolicy(input({ naxEntries }));
    expect(policy.denyWrite).toContain(join(root, ".nax", "features"));
    expect(policy.writeRoots).toContain(root);
  });

  test("AC-6: a write root containing '*' still throws SANDBOX_POLICY_NOT_LITERAL (fail-closed backstop)", () => {
    const globRoot = join(base, "repo*");
    expect(() => buildSandboxPolicy(input({ root: globRoot }))).toThrow(NaxError);
    expect(() => buildSandboxPolicy(input({ root: globRoot }))).toThrow(
      expect.objectContaining({ code: "SANDBOX_POLICY_NOT_LITERAL" }),
    );
  });

  test("AC-8: the poisoned entry and its glob target are no deny; the fixed owned entries stay", async () => {
    const { globTarget } = poisonedNax();
    // The fixture's port never names `zz` in its fixed denies -- filtering is discovery's job.
    expect(naxOwnedPathsPolicy.deniedEntries).not.toContain("zz");
    const naxEntries = await listNaxEntries(root, ".nax");
    const policy = buildSandboxPolicy(input({ naxEntries, ownedPaths: naxOwnedPathsPolicy, projectStateDir: ".nax" }));
    expect(policy.denyWrite).not.toContain(join(root, ".nax", "zz"));
    expect(policy.denyWrite).not.toContain(globTarget);
    // The fixed host-owned entries are a separate input and are still denied.
    expect(policy.denyWrite).toContain(join(root, ".nax", "config.json"));
    expect(policy.denyWrite).toContain(join(root, ".nax", "features"));
  });
});
