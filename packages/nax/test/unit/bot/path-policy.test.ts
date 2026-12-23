import { describe, expect, test } from "bun:test";
import * as bot from "@/bot";

describe("BASE_PINNED_PATHS", () => {
  test("US-001 AC-1: exports the complete root-path policy", () => {
    expect(bot.BASE_PINNED_PATHS).toEqual([
      ".nax/rules",
      ".claude",
      ".cursor",
      ".mcp.json",
      ".github/copilot-instructions.md",
      ".opencode",
      "opencode.json",
      ".gemini",
      ".codex",
      ".pi",
      ".aider.conf.yml",
      ".windsurfrules",
    ]);
  });
});

describe("BASE_PINNED_NAMES", () => {
  test("US-001 AC-2: exports the complete basename policy", () => {
    expect(bot.BASE_PINNED_NAMES).toEqual([
      "AGENTS.md",
      "CLAUDE.md",
      "GEMINI.md",
      "codex.md",
      ".cursorrules",
      "AGENTS.override.md",
      "CLAUDE.local.md",
    ]);
  });
});

describe("isPinnedPath", () => {
  test.each([
    [3, ".claude/settings.json", true],
    [4, "packages/x/CLAUDE.md", true],
    [5, "opencode.json", true],
    [6, "packages/x/opencode.json", false],
    [7, ".aider.conf.yml", true],
    [8, "packages/x/CLAUDE.local.md", true],
    [9, ".claudex/a.md", false],
    [10, "docs/claude.md", true],
  ] as const)("US-001 AC-%s: %s is pinned = %s", (_ac, file, expected) => {
    expect(bot.isPinnedPath(file)).toBe(expected);
  });

  test.each([
    [1, "claude.md", true],
    [2, ".Claude/settings.json", true],
    [6, "src/claude.ts", false],
    [7, ".claudette/settings.json", false],
  ] as const)("AC-%s: %s is pinned = %s, ignoring case", (_ac, file, expected) => {
    expect(bot.isPinnedPath(file)).toBe(expected);
  });
});

describe("sensitivePaths", () => {
  test("US-002 AC-7: flags agent config and root husky hooks", () => {
    expect(bot.sensitivePaths([".claude/hooks/x.sh", "src/a.ts", ".husky/pre-push"])).toEqual([
      ".claude/hooks/x.sh",
      ".husky/pre-push",
    ]);
  });
  test("AC-1: flags sensitive files in input order", () => {
    const files = [
      ".nax/config.json",
      "src/a.ts",
      ".github/workflows/ci.yml",
      "apps/web/package.json",
      ".gitlab-ci.yml",
      "x/.npmrc",
      "bunfig.toml",
    ];
    expect(bot.sensitivePaths(files)).toEqual([
      ".nax/config.json",
      ".github/workflows/ci.yml",
      "apps/web/package.json",
      ".gitlab-ci.yml",
      "x/.npmrc",
      "bunfig.toml",
    ]);
  });
  test("AC-2: ignores manifest lookalikes", () => {
    expect(bot.sensitivePaths(["src/package.json.bak"])).toEqual([]);
  });
  test("matches root directories and exact names at any depth, preserving duplicates", () => {
    const files = Object.freeze([
      ".gitlab/a",
      "app/bunfig.toml",
      "package.json",
      ".npmrc",
      "app/.github/a",
      ".naxish/a",
      "app/.gitlab-ci.yml",
      "app/bunfig.toml",
    ]);
    expect(bot.sensitivePaths(files)).toEqual([
      ".gitlab/a",
      "app/bunfig.toml",
      "package.json",
      ".npmrc",
      "app/bunfig.toml",
    ]);
    expect(bot.sensitivePaths([])).toEqual([]);
  });
  test("AC-5: flags a manifest name whatever its case, in the input's spelling", () => {
    expect(bot.sensitivePaths(["app/Package.json"])).toEqual(["app/Package.json"]);
  });
});

describe("fixProtectedPaths", () => {
  test.each([
    [1, [".claude/settings.json", "src/a.ts"], [".claude/settings.json"]],
    [2, ["packages/x/CLAUDE.md"], ["packages/x/CLAUDE.md"]],
    [3, [".mcp.json"], [".mcp.json"]],
    [4, [".husky/pre-commit"], [".husky/pre-commit"]],
    [5, ["AGENTS.override.md", "opencode.json"], ["AGENTS.override.md", "opencode.json"]],
    [6, ["src/claude.ts", "app/.huskyrc"], []],
  ] as const)("US-002 AC-%s: protects only agent config and root hooks", (_ac, files, expected) => {
    expect(bot.fixProtectedPaths(files)).toEqual([...expected]);
  });
  test("preserves spelling and duplicates without protecting other hook managers", () => {
    const files = [".husky/x", "docs/CLAUDE.md", ".husky/x", "claude.md"];
    expect(
      bot.fixProtectedPaths([
        ".husky/x",
        "docs/CLAUDE.md",
        "app/.husky/x",
        ".husky/x",
        "claude.md",
        ".githooks/x",
        "lefthook.yml",
        ".pre-commit-config.yaml",
      ]),
    ).toEqual(files);
    expect(bot.sensitivePaths(files)).toEqual(files);
  });
  test("AC-3: protects a control directory whatever its case, in the input's spelling", () => {
    expect(bot.fixProtectedPaths([".GitHub/workflows/a.yml", "src/a.ts"])).toEqual([".GitHub/workflows/a.yml"]);
  });
  test("AC-4: protects uppercase environment and key names unchanged and in input order", () => {
    const files = ["app/.ENV.local", "certs/Server.PEM", "home/ID_RSA"];
    expect(bot.fixProtectedPaths(files)).toEqual(files);
  });
  test("AC-3: protects control directories in input order", () => {
    expect(bot.fixProtectedPaths([".nax/rules/a.md", ".gitlab/ci.yml", "src/a.ts"])).toEqual([
      ".nax/rules/a.md",
      ".gitlab/ci.yml",
    ]);
  });
  test("AC-4: protects environment files and private key names at any depth", () => {
    const files = ["app/.env", "app/.env.local", "certs/server.pem", "k/tls.key", "home/id_rsa.pub", "src/env.ts"];
    expect(bot.fixProtectedPaths(files)).toEqual(files.slice(0, -1));
  });
  test("AC-5: permits manifest edits", () => {
    expect(bot.fixProtectedPaths(["package.json"])).toEqual([]);
  });
  test.each([
    ".github/workflows/a",
    ".gitlab-ci.yml",
    ".npmrc",
    "app/.npmrc",
    ".env",
    ".env.prod",
    "server.pem",
    "tls.key",
    "id_rsa",
    "id_rsa_backup",
  ])("protects %s", (file) => {
    expect(bot.fixProtectedPaths([file])).toEqual([file]);
  });
  test("ignores similar but unprotected paths", () => {
    expect(
      bot.fixProtectedPaths([
        ".envrc",
        "x.pem.bak",
        "x.key.txt",
        "my_id_rsa",
        "app/package.json",
        "bunfig.toml",
        ".githubish/a",
      ]),
    ).toEqual([]);
    expect(bot.fixProtectedPaths([])).toEqual([]);
  });
});
