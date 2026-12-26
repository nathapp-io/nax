import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { BotReviewArtifact } from "@/bot";
import * as bot from "@/bot";
import { getLogger } from "@/logger";
import { buildUntrustedRequestIssue } from "@/prompts";

const original = bot._fixInputDeps ? { ...bot._fixInputDeps } : undefined;
/** The reference the loader matches against every artifact it selects (B4). */
const REF = { forge: "github", host: "github.test", repo: "o/r", number: 42 } as const;
afterEach(() => {
  if (original) Object.assign(bot._fixInputDeps, original);
});
const thread = {
  kind: "thread",
  key: "t-1",
  issue: "Rename x",
  reason: "clearer",
  threadId: "T1",
  replyTo: "C1",
} as const;

describe("toFixFindings", () => {
  test("AC-6 maps finding identity, severity and location", () => {
    expect(
      bot.toFixFindings([
        { kind: "finding", key: "f-1", severity: "minor", issue: "Leak", file: "a.ts", suggestion: "Close it" },
      ]),
    ).toEqual([{ id: "f-1", kind: "quality", severity: "minor", issue: "Leak", file: "a.ts", suggestion: "Close it" }]);
  });
  test.each(["thread", "comment"] as const)("AC-7 fences %s requests", (kind) => {
    expect(bot.toFixFindings([{ ...thread, kind }])[0]?.issue).toBe(buildUntrustedRequestIssue("Rename x", "clearer"));
  });
  test("AC-8 defaults thread severity to important", () => {
    expect(bot.toFixFindings([thread])[0]?.severity).toBe("important");
  });
  test("AC-9 keeps thread file and line", () => {
    expect(bot.toFixFindings([{ ...thread, file: "a.ts", line: 7 }])[0]).toMatchObject({ file: "a.ts", line: 7 });
  });
});

describe("checkPushAccess", () => {
  test("AC-10 probes the exact remote ref in the worktree", async () => {
    const calls: unknown[] = [];
    bot._fixInputDeps.runGit = async (argv, cwd, timeoutMs) => {
      calls.push([argv, cwd, timeoutMs]);
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    await bot.checkPushAccess("/w", "feat/x");
    expect(calls).toEqual([[["push", "--dry-run", "--no-verify", "origin", "HEAD:refs/heads/feat/x"], "/w", 120_000]]);
  });
  test("AC-11 returns success for exit zero", async () => {
    bot._fixInputDeps.runGit = async () => ({ exitCode: 0, stdout: "", stderr: "" });
    expect(await bot.checkPushAccess("/w", "feat/x")).toEqual({ ok: true });
  });
  test("AC-12 returns only the first stderr line on rejection", async () => {
    bot._fixInputDeps.runGit = async () => ({ exitCode: 1, stdout: "", stderr: "remote: Permission denied\nmore" });
    expect(await bot.checkPushAccess("/w", "feat/x")).toEqual({ ok: false, reason: "remote: Permission denied" });
  });
});

test("push access timeout is diagnostic, not an empty refusal", async () => {
  bot._fixInputDeps.runGit = async () => ({ exitCode: 1, stdout: "", stderr: "", timedOut: true });
  expect(await bot.checkPushAccess("/w", "feat/x")).toEqual({ ok: false, reason: "push access probe timed out" });
});
test("a vanished artifact mtime does not hide another review", async () => {
  bot._fixInputDeps.glob = async () => ["vanished", "present"];
  bot._fixInputDeps.readText = async () => JSON.stringify({ version: 1, headSha: "h", pr: REF });
  bot._fixInputDeps.mtimeMs = async (path) => {
    if (path === "vanished") throw new Error("ENOENT");
    return 1;
  };
  expect(await bot.loadLatestReview("/o", REF, "h")).toMatchObject({ headSha: "h" });
});

test.each([
  {},
  { source: "detected", preRun: [] },
  { source: "detected", gates: [{ name: "test", command: 42 }], preRun: [] },
  { source: "detected", gates: [], preRun: [{ command: "npm ci" }] },
  { source: "invented", gates: [], preRun: [] },
  { source: "config", gates: [{ name: "test", command: "x", stripEnvVars: "EXAMPLE_TOKEN" }], preRun: [] },
])("rejects malformed saved checks %j", async (checks) => {
  bot._fixInputDeps.glob = async () => ["review"];
  bot._fixInputDeps.readText = async () => JSON.stringify({ version: 2, headSha: "h", pr: REF, checks });
  bot._fixInputDeps.mtimeMs = async () => 1;
  expect(await bot.loadLatestReview("/o", REF, "h")).toBeNull();
});

/** US-002: the persisted install choice is validated as strictly as the rest of the checks. */
describe("loadLatestReview saved install", () => {
  const saved = {
    source: "detected",
    gates: [{ name: "test", command: "bun run test" }],
    preRun: [{ command: "bun install --frozen-lockfile", timeoutSeconds: 600 }],
  };
  function head(checks: unknown): void {
    bot._fixInputDeps.glob = async () => ["review"];
    bot._fixInputDeps.readText = async () => JSON.stringify({ version: 2, headSha: "h", pr: REF, checks });
    bot._fixInputDeps.mtimeMs = async () => 1;
  }
  test("AC-17 ignores an artifact whose install names an unknown reason", async () => {
    head({ ...saved, install: { lockfile: "bun.lock", reason: "other", fallbacks: [] } });
    expect(await bot.loadLatestReview("/o", REF, "h")).toBeNull();
  });
  test("AC-18 reads an artifact whose install is a valid lockfile choice", async () => {
    const install = { lockfile: "bun.lock", reason: "lockfile-order", fallbacks: [] };
    head({ ...saved, install });
    expect(await bot.loadLatestReview("/o", REF, "h")).toMatchObject({ headSha: "h", checks: { ...saved, install } });
  });
});

describe("loadLatestReview code-only selection (US-001)", () => {
  const code: BotReviewArtifact = {
    version: 3,
    headSha: "h",
    scope: "full",
    quality: "changes",
    trusted: true,
    pr: { forge: "github", host: "github.test", repo: "o/r", number: 42 },
    intent: "pass",
    agreed: [{ kind: "finding", key: "f-1", issue: "Leak", severity: "important" }],
  };
  const conversation: BotReviewArtifact = { ...code, scope: "conversation-only", quality: "not-reviewed", agreed: [] };
  /** Two artifacts of one head: the newer conversation-only review over the older code review. */
  function oneHead(): void {
    bot._fixInputDeps.glob = async () => ["newer", "older"];
    bot._fixInputDeps.readText = async (path) => JSON.stringify(path === "newer" ? conversation : code);
    bot._fixInputDeps.mtimeMs = async (path) => (path === "newer" ? 2 : 1);
  }
  test("AC-10 reads past a conversation-only artifact of the same head", async () => {
    oneHead();
    expect(await bot.loadLatestReview("/o", REF, "h", { codeOnly: true })).toEqual(code);
  });
  test("a GitLab slug still requires an exact case match", async () => {
    const gitlab = { ...REF, forge: "gitlab" as const, host: "gitlab.test" };
    bot._fixInputDeps.glob = async () => ["older"];
    bot._fixInputDeps.readText = async () => JSON.stringify({ ...code, pr: { ...gitlab, repo: "O/R" } });
    bot._fixInputDeps.mtimeMs = async () => 1;
    expect(await bot.loadLatestReview("/o", gitlab, "h")).toBeNull();
    expect(await bot.loadLatestReview("/o", { ...gitlab, repo: "O/R" }, "h")).toMatchObject({ headSha: "h" });
  });
  test("AC-11 without the option the newest artifact wins", async () => {
    oneHead();
    expect(await bot.loadLatestReview("/o", REF, "h")).toEqual(conversation);
  });
  test("AC-7 US-004: a rebased artifact is a code review, so codeOnly keeps it", async () => {
    const rebased: BotReviewArtifact = { ...code, scope: "rebased", rebasedFrom: "b".repeat(40), agreed: [] };
    bot._fixInputDeps.glob = async () => ["rebased"];
    bot._fixInputDeps.readText = async () => JSON.stringify(rebased);
    bot._fixInputDeps.mtimeMs = async () => 1;
    expect(await bot.loadLatestReview("/o", REF, "h", { codeOnly: true })).toEqual(rebased);
  });
});

describe("loadLatestReview writer-checked artifact versions", () => {
  const finding = { kind: "finding", key: "f-1", issue: "Leak", severity: "minor" };
  const agreed = [finding, thread, { kind: "comment", key: "c-1", issue: "Request", reason: "Valid" }];
  async function read(value: unknown): Promise<unknown> {
    bot._fixInputDeps.glob = async () => ["review-path"];
    bot._fixInputDeps.readText = async () => JSON.stringify(value);
    bot._fixInputDeps.mtimeMs = async () => 1;
    return bot.loadLatestReview("/output", REF, "h");
  }
  test.each([1, 2])("AC-10/11/18/19 version %s drops unchecked human items with exact warning", async (version) => {
    const warn = spyOn(getLogger(), "warn");
    try {
      expect(await read({ version, headSha: "h", pr: REF, agreed })).toEqual({
        version,
        headSha: "h",
        pr: REF,
        agreed: [finding],
      });
      expect(warn).toHaveBeenCalledWith(
        "bot-fix",
        "Dropped unchecked thread and comment items from an older review; re-run nax bot review",
        { path: "review-path", dropped: 2 },
      );
    } finally {
      warn.mockRestore();
    }
  });
  test("AC-12 a version 1 artifact with no agreed list still loads", async () => {
    const value = { version: 1, headSha: "h", pr: REF };
    expect(await read(value)).toEqual(value);
  });
  test.each([null, "not-an-array"])("B3 skips an artifact whose agreed list is not a list: %j", async (bad) => {
    expect(await read({ version: 1, headSha: "h", pr: REF, agreed: bad })).toBeNull();
  });
  test("AC-13 version 3 preserves human items", async () => {
    const value = { version: 3, headSha: "h", pr: REF, agreed };
    expect(await read(value)).toEqual(value);
  });
  test("AC-14 version 4 is ignored", async () => {
    expect(await read({ version: 4, headSha: "h", pr: REF, agreed })).toBeNull();
  });
});

describe("toFixFindings advised", () => {
  const two = [
    { kind: "finding", key: "f-1", severity: "minor", issue: "Leak", suggestion: "Close it" },
    { kind: "finding", key: "f-2", severity: "minor", issue: "Leak2", suggestion: "Close it too" },
  ] as const;
  test("AC-6 drops the suggestion of an advised finding", () => {
    const first = bot.toFixFindings(two, new Map([["f-1", "restore the guard"]]))[0];
    expect(first).toBeDefined();
    expect(first && "suggestion" in first).toBe(false);
  });
  test("AC-7 keeps the suggestion of an unadvised finding", () => {
    expect(bot.toFixFindings(two, new Map([["f-1", "x"]]))[1]?.suggestion).toBe("Close it too");
  });
  test("AC-8 keeps every suggestion without a map", () => {
    expect(bot.toFixFindings(two).map((f) => f.suggestion)).toEqual(["Close it", "Close it too"]);
  });
});
