/**
 * Readiness judges a shared finding key under the PR's live blocking scope: two threads with one key
 * can only be declared settled while every open sibling blocks under the same set the blocker reader
 * filters by. These regressions pin that a scope ruling — removed or widened — decides both.
 */
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { makeBotFixDraftEnv } from "@test/helpers";
import { _fixReportDeps, type BotFixEnv, type BotFixState, type BotReviewArtifact, readyStep } from "@/bot";
import { _blockingThreadsDeps } from "@/bot/blocking-threads";
import { findingKey } from "@/bot/render";
import { _rulingsDeps } from "@/bot/rulings";
import { type PrComment, type PrThread, withNaxBotMarker } from "@/forge";
import type { FindingTrigger } from "@/workflow/blocking-findings";
import { markReadyArgv } from "@/workflow/promote";

const HEAD = "abc1234def";
const greenCi = { outcome: "green", detail: "all checks passed" } as const;
const readyPass: BotFixState = { step: "ready", timings: {}, outcome: "ready-pass", readyOnly: true };
const LOGIN = "bot";
const issue = { file: "src/a.ts", issue: "leaks the token", severity: "important" as const };
const key = findingKey(issue);

const codeReview: BotReviewArtifact = {
  version: 3,
  scope: "full",
  pr: { forge: "github", host: "github.com", repo: "o/r", number: 42 },
  headSha: HEAD,
  trusted: true,
  intent: "pass",
  quality: "changes",
  agreed: [{ kind: "finding", key, ...issue }],
};

function env(blockingTriggers?: readonly FindingTrigger[], agreed: BotReviewArtifact["agreed"] = []): BotFixEnv {
  const base = makeBotFixDraftEnv({ url: "https://github.com/o/r/pull/42" });
  return {
    ...base,
    info: { ...base.info, headSha: HEAD },
    review: {
      ...codeReview,
      scope: "incremental",
      agreed,
      ...(blockingTriggers === undefined ? {} : { blockingTriggers }),
    },
  };
}

/** One own finding thread for the shared key, resolved by `resolver`; `manual` marks its trigger class. */
function findingThread(id: string, resolver: string, manual = false): PrThread {
  const text = manual
    ? "**Important** (quality): leaks the token\n\nTrigger: manual - a person asked"
    : "**Important** (quality): leaks the token";
  return {
    id,
    replyTo: `c-${id}`,
    path: issue.file,
    line: 7,
    resolved: true,
    resolvedBy: resolver,
    outdated: false,
    comments: [
      {
        id: `c-${id}`,
        body: withNaxBotMarker(text, key),
        author: LOGIN,
        authorId: 7,
        kind: "thread",
        createdAt: "2026-01-01T00:00:00Z",
      },
    ],
  };
}

const scopeRuling = (body: string, author = "alice"): PrComment => ({
  id: "scope",
  kind: "comment",
  body,
  author,
  createdAt: "2026-01-01T00:00:00Z",
});

beforeEach(() => {
  spyOn(_fixReportDeps, "waitForPrHead").mockResolvedValue(true);
  spyOn(_fixReportDeps, "waitForChecks").mockResolvedValue(greenCi);
  spyOn(_fixReportDeps, "readPrInfo").mockResolvedValue({ ...makeBotFixDraftEnv().info, headSha: HEAD });
  spyOn(_fixReportDeps, "readCurrentUser").mockResolvedValue({ login: LOGIN });
  spyOn(_fixReportDeps, "listReviewThreads").mockResolvedValue([]);
  spyOn(_fixReportDeps, "listPrComments").mockResolvedValue([]);
});
afterEach(() => mock.restore());

describe("readyStep findings under the live blocking scope", () => {
  test("a removed narrowing scope holds a same-key sibling the live policy blocks", async () => {
    // The review recorded an `own-concurrency` set; no live ruling narrows the default policy, so the
    // open normal sibling blocks and the settled sibling's key must not release it.
    spyOn(_rulingsDeps, "hasWriteAccess").mockImplementation(async (_ref, who) => who.login === LOGIN);
    spyOn(_fixReportDeps, "listReviewThreads").mockResolvedValue([
      findingThread("n1", LOGIN),
      findingThread("n2", "mallory"),
    ]);
    const base = env(["own-concurrency"]);
    const run = spyOn(base.forge, "run");
    const { patch } = await readyStep(base, readyPass);
    expect(patch.markedReady).toBe(false);
    expect(patch.readyHeld).toContain(key);
    expect(run).not.toHaveBeenCalledWith(markReadyArgv(base.ref.forge, base.info.url), expect.anything());
  });

  test("a narrowed live scope still holds an artifact candidate the recorded policy blocks", async () => {
    // The artifact raised a normal finding under the recorded policy; a writer narrowed the live scope
    // to `own-concurrency`. The open non-writer sibling must keep vetoing the artifact's key.
    spyOn(_blockingThreadsDeps, "hasWriteAccess").mockResolvedValue(true);
    spyOn(_rulingsDeps, "hasWriteAccess").mockImplementation(async (_ref, who) => who.login === LOGIN);
    spyOn(_fixReportDeps, "listPrComments").mockResolvedValue([scopeRuling("blocking triggers: own-concurrency")]);
    spyOn(_fixReportDeps, "listReviewThreads").mockResolvedValue([
      findingThread("n1", LOGIN),
      findingThread("n2", "mallory"),
    ]);
    const base = env(undefined, codeReview.agreed);
    const run = spyOn(base.forge, "run");
    const { patch } = await readyStep(base, readyPass);
    expect(patch.markedReady).toBe(false);
    expect(patch.readyHeld).toContain(key);
    expect(run).not.toHaveBeenCalledWith(markReadyArgv(base.ref.forge, base.info.url), expect.anything());
  });

  test("a live key no candidate raised is judged by the live scope, not the recorded review policy", async () => {
    // The review that recorded `manual` blocking raised nothing of its own, and no live scope ruling
    // keeps it: the live policy excludes manual, so the settled normal sibling's key stands.
    spyOn(_rulingsDeps, "hasWriteAccess").mockImplementation(async (_ref, who) => who.login === LOGIN);
    spyOn(_fixReportDeps, "listReviewThreads").mockResolvedValue([
      findingThread("n1", LOGIN),
      findingThread("n2", "mallory", true),
    ]);
    const base = env(["normal", "manual"]);
    const run = spyOn(base.forge, "run").mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
    const { patch } = await readyStep(base, readyPass);
    expect(patch.markedReady).toBe(true);
    expect(run).toHaveBeenCalledWith(markReadyArgv(base.ref.forge, base.info.url), { cwd: base.repoRoot });
  });

  test("a widened writer scope holds an open manual sibling of a settled normal finding", async () => {
    spyOn(_blockingThreadsDeps, "hasWriteAccess").mockResolvedValue(true);
    spyOn(_rulingsDeps, "hasWriteAccess").mockImplementation(async (_ref, who) => who.login === LOGIN);
    spyOn(_fixReportDeps, "listPrComments").mockResolvedValue([scopeRuling("blocking triggers: normal, manual")]);
    spyOn(_fixReportDeps, "listReviewThreads").mockResolvedValue([
      findingThread("n1", LOGIN, true),
      findingThread("n2", "mallory", true),
    ]);
    const base = env();
    const run = spyOn(base.forge, "run");
    const { patch } = await readyStep(base, readyPass);
    expect(patch.markedReady).toBe(false);
    expect(patch.readyHeld).toContain(key);
    expect(run).not.toHaveBeenCalledWith(markReadyArgv(base.ref.forge, base.info.url), expect.anything());
  });
});
