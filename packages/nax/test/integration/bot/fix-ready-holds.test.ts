/** US-001: readiness is held for an unreviewed pushed head and for open critical/important findings. */
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { makeBotFixDraftEnv, makeBotFixEnv, makeNaxConfig } from "@test/helpers";
import {
  _fixReportDeps,
  type AgreedItem,
  type BotFixEnv,
  type BotFixState,
  type BotReviewArtifact,
  readyStep,
} from "@/bot";
import { _blockingThreadsDeps } from "@/bot/blocking-threads";
import { carriedRecordBody, carriedRecordKey, carryWidenKey } from "@/bot/carried-record";
import { withCarriedFixFindings } from "@/bot/fix-carried";
import { pushRecordBody } from "@/bot/push-ledger";
import { findingKey } from "@/bot/render";
import { _rulingsDeps } from "@/bot/rulings";
import { NAX_WORKFLOW_PR_MARKER, ownComments, type PrComment, type PrThread, withNaxBotMarker } from "@/forge";
import type { FindingTrigger } from "@/workflow/blocking-findings";
import { markReadyArgv } from "@/workflow/promote";

const HEAD = "abc1234def";
const greenCi = { outcome: "green", detail: "all checks passed" } as const;
/** This execution pushed `HEAD`: the fix graph's post-push readiness pass. */
const pushed: BotFixState = { step: "reply", timings: {}, outcome: "pushed", pushedSha: HEAD };
/** A ready-only pass (`nax bot fix --ready-only`): no fix session, no push. */
const readyPass: BotFixState = { step: "ready", timings: {}, outcome: "ready-pass", readyOnly: true };

function finding(key: string, severity: "critical" | "important" | "minor"): AgreedItem {
  return { kind: "finding", key, issue: `issue ${key}`, severity };
}
const threadItem: AgreedItem = {
  kind: "thread",
  key: "t-1",
  issue: "rename",
  reason: "clearer",
  threadId: "n1",
  replyTo: "r1",
};
const commentItem: AgreedItem = { kind: "comment", key: "c-1", issue: "please rename", reason: "reasonable" };
/** What the PR read reports as settled; each test sets the keys it needs. */
const settled = { current: new Set<string>() };
/** The reconciliation spy, so one case can re-run the real read (B1). */
let settledSpy: ReturnType<typeof spyOn<typeof _fixReportDeps, "readSettledKeys">>;

/** A draft PR at `HEAD` whose readiness review agreed on `agreed`. */
function draftEnv(agreed: readonly AgreedItem[] = []): BotFixEnv {
  const base = makeBotFixDraftEnv({ url: "https://github.com/o/r/pull/42" });
  return {
    ...base,
    info: { ...base.info, headSha: HEAD },
    review: { ...base.review, headSha: HEAD, agreed },
  };
}

beforeEach(() => {
  spyOn(_fixReportDeps, "waitForPrHead").mockResolvedValue(true);
  spyOn(_fixReportDeps, "waitForChecks").mockResolvedValue(greenCi);
  spyOn(_fixReportDeps, "readPrInfo").mockResolvedValue({ ...makeBotFixDraftEnv().info, headSha: HEAD });
  // The open-finding hold reconciles with the PR (B1), so its reads are stubbed for every case.
  settled.current = new Set();
  spyOn(_fixReportDeps, "readCurrentUser").mockResolvedValue({ login: "bot" });
  spyOn(_fixReportDeps, "listReviewThreads").mockResolvedValue([]);
  spyOn(_fixReportDeps, "listPrComments").mockResolvedValue([]);
  settledSpy = spyOn(_fixReportDeps, "readSettledKeys").mockImplementation(async () => settled.current);
});
afterEach(() => mock.restore());

describe("readyStep pushed-head hold", () => {
  test("AC-1 holds a pushed head for a bot review of that head", async () => {
    const env = draftEnv();
    const result = await readyStep(env, pushed);
    expect(result.patch.markedReady).toBe(false);
    expect(result.patch.readyHeld).toStartWith("pushed abc1234; a bot review of the pushed head decides readiness");
  });

  test("AC-2 never writes the mark-ready argv for an unreviewed pushed head", async () => {
    const env = draftEnv();
    const run = spyOn(env.forge, "run");
    await readyStep(env, pushed);
    expect(run).not.toHaveBeenCalledWith(markReadyArgv(env.ref.forge, env.info.url), expect.anything());
    expect(run).not.toHaveBeenCalled();
  });

  test("the hold names both recovery commands for this PR", async () => {
    const result = await readyStep(draftEnv(), pushed);
    expect(result.patch.readyHeld).toContain("nax bot review 42, then nax bot fix 42 --ready-only");
  });

  test("a ready-only pass is not held by the pushed-head check", async () => {
    const env = draftEnv();
    const run = spyOn(env.forge, "run");
    const result = await readyStep(env, { ...pushed, readyOnly: true });
    expect(result.patch.markedReady).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe("readyStep carried state after CI", () => {
  test("an unreadable fresh carry holds the plain PR instead of trusting the snapshot", async () => {
    const env = draftEnv();
    spyOn(_fixReportDeps, "waitForChecks").mockImplementation(async () => {
      spyOn(_fixReportDeps, "listPrComments").mockRejectedValue(new Error("offline"));
      return greenCi;
    });
    const run = spyOn(env.forge, "run");
    expect((await readyStep(env, readyPass)).patch).toEqual({
      markedReady: false,
      readyHeld: "carried findings could not be re-read after CI",
    });
    expect(run).not.toHaveBeenCalled();
  });
  test.each([
    [false, "signal", 40],
    [true, "signal", 40],
    [false, "blocker", 40],
    [true, "blocker", 40],
    [true, "empty", 64],
    [true, "blocker", 64],
    [true, "signal", 64],
  ] as const)("reads the same-head carry after CI (workflow: %s, %s, %i hex)", async (workflow, kind, width) => {
    const headSha = "a".repeat(width);
    const base = draftEnv();
    const env = {
      ...base,
      info: { ...base.info, headSha, body: workflow ? NAX_WORKFLOW_PR_MARKER : "" },
      review: { ...base.review, headSha },
    };
    spyOn(_fixReportDeps, "readPrInfo").mockResolvedValue(env.info);
    spyOn(_fixReportDeps, "recordPrRulings").mockResolvedValue({
      recorded: [],
      settled: [],
      open: [],
      asked: 0,
      failed: 0,
      index: { keys: [] },
    });
    spyOn(_fixReportDeps, "readHeadGateNames").mockResolvedValue([]);
    const run = spyOn(env.forge, "run");
    spyOn(_fixReportDeps, "waitForChecks").mockImplementation(async () => {
      const record = carriedRecordBody({
        headSha,
        findings: kind === "empty" ? [] : [{ key: "f-new", severity: "important", issue: "Race" }],
      });
      const body =
        kind === "signal"
          ? withNaxBotMarker("Incomplete", carryWidenKey(headSha))
          : withNaxBotMarker(record.body, carriedRecordKey(headSha));
      spyOn(_fixReportDeps, "listPrComments").mockResolvedValue([
        { id: "new", kind: "comment", author: "bot", body, createdAt: "later" },
      ]);
      return greenCi;
    });
    const result = await readyStep(env, readyPass);
    if (kind === "empty") {
      expect(result.patch).toEqual({ markedReady: true });
      expect(run).toHaveBeenCalledWith(markReadyArgv(env.ref.forge, env.info.url), { cwd: env.repoRoot });
      return;
    }
    expect(result.patch.markedReady).toBe(false);
    expect(result.patch.readyHeld).toContain(kind === "signal" ? "carried finding coverage is incomplete" : "f-new");
    expect(run).not.toHaveBeenCalledWith(markReadyArgv(env.ref.forge, env.info.url), expect.anything());
  });
});

describe("readyStep open-finding hold", () => {
  test("AC-3 an important finding of the readiness review holds readiness", async () => {
    const result = await readyStep(draftEnv([finding("f-1", "important")]), readyPass);
    expect(result.patch.markedReady).toBe(false);
    expect(result.patch.readyHeld).toContain("1 open critical/important finding(s)");
    expect(result.patch.readyHeld).toContain("f-1");
  });

  test("AC-4 a critical finding holds readiness", async () => {
    const result = await readyStep(draftEnv([finding("f-2", "critical")]), readyPass);
    expect(result.patch.markedReady).toBe(false);
    expect(result.patch.readyHeld).toContain("f-2");
  });

  test("AC-5 minor findings, threads and comments never hold the mark-ready write", async () => {
    const env = draftEnv([finding("f-3", "minor"), threadItem]);
    const run = spyOn(env.forge, "run").mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
    const result = await readyStep(env, readyPass);
    expect(result.patch).toEqual({ markedReady: true });
    expect(run).toHaveBeenCalledWith(markReadyArgv(env.ref.forge, env.info.url), { cwd: env.repoRoot });
  });

  test("AC-6 names at most five keys and counts the rest", async () => {
    const agreed = Array.from({ length: 7 }, (_, index) => finding(`f-${index}`, "important"));
    const result = await readyStep(draftEnv(agreed), readyPass);
    expect(result.patch.readyHeld).toContain("7 open critical/important finding(s)");
    expect(result.patch.readyHeld).toEndWith("f-0, f-1, f-2, f-3, f-4, +2 more");
  });

  test("AC-7 the hold wins over a PR that is not a draft", async () => {
    const base = makeBotFixEnv([finding("f-1", "important")]);
    const env: BotFixEnv = {
      ...base,
      info: { ...base.info, headSha: HEAD, draft: false },
      review: { ...base.review, headSha: HEAD, agreed: [finding("f-1", "important")] },
    };
    const run = spyOn(env.forge, "run");
    expect(await readyStep(env, readyPass)).toEqual({
      patch: {
        markedReady: false,
        readyHeld: "1 open critical/important finding(s) in the bot review of abc1234: f-1",
      },
      exit: "report",
    });
    expect(run).not.toHaveBeenCalled();
  });

  test("AC-20 only minor findings, threads or comments leave the readiness checks in charge", async () => {
    for (const agreed of [
      [finding("f-4", "minor")],
      [threadItem],
      [commentItem],
      [finding("f-5", "minor"), commentItem],
    ]) {
      const env = draftEnv(agreed);
      spyOn(env.forge, "run").mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
      const result = await readyStep(env, readyPass);
      expect(result.patch.readyHeld).toBeUndefined();
      expect(result.patch.markedReady).toBe(true);
    }
  });
});

// B1: the artifact is immutable, so a settlement or withdrawal recorded after it was written must lift
// the hold — otherwise `--ready-only` (the documented recovery) still needs a whole new code review.
describe("readyStep open-finding hold reconciled with the PR now", () => {
  const codeReview: BotReviewArtifact = {
    version: 3,
    scope: "full",
    pr: { forge: "github", host: "github.com", repo: "o/r", number: 42 },
    headSha: HEAD,
    trusted: true,
    intent: "pass",
    quality: "changes",
    agreed: [finding("f-9", "important")],
  };
  /** The newer review of the same head: conversation-only, so it read no code and raised nothing itself. */
  const conversationOnly: BotReviewArtifact = {
    ...codeReview,
    scope: "conversation-only",
    quality: "not-reviewed",
    agreed: [],
  };

  function reconciledEnv(review: BotReviewArtifact): BotFixEnv {
    return { ...draftEnv(), review, codeReview };
  }

  test("a ruling recorded since the code review lifts its hold and readies the PR", async () => {
    settled.current = new Set(["f-9"]);
    const env = reconciledEnv(conversationOnly);
    const run = spyOn(env.forge, "run").mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
    expect(await readyStep(env, readyPass)).toEqual({ patch: { markedReady: true }, exit: "report" });
    expect(run).toHaveBeenCalledWith(markReadyArgv(env.ref.forge, env.info.url), { cwd: env.repoRoot });
  });

  /** A resolved own f-9 finding thread with the forge's resolver recorded and no ruling on it. */
  function resolvedFindingThread(resolvedBy: string): PrThread {
    return {
      id: "n1",
      replyTo: "c1",
      resolved: true,
      resolvedBy,
      outdated: false,
      comments: [
        {
          id: "c1",
          body: withNaxBotMarker("leaks the token", "f-9"),
          author: "bot",
          authorId: 7,
          kind: "thread",
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
    };
  }

  const comment = (id: string, body: string, author: string, authorId: number, minute: number) => ({
    id,
    body,
    author,
    authorId,
    kind: "thread" as const,
    createdAt: `2026-01-01T00:0${minute}:00Z`,
  });

  function incrementalEnv(thread: PrThread, blockingTriggers?: readonly FindingTrigger[]): BotFixEnv {
    spyOn(_fixReportDeps, "listReviewThreads").mockResolvedValue([thread]);
    return {
      ...draftEnv(),
      threads: [thread],
      review: { ...codeReview, scope: "incremental", agreed: [], blockingTriggers },
    };
  }

  test.each([
    ["bot", "fix", true],
    ["alice", "fix", true],
    ["mallory", "fix", false],
    ["bot", "reconfirmation", false],
    ["bot", "advisor hold", false],
  ] as const)("a confirmed finding resolved by %s with a final %s", async (resolver, last, ready) => {
    settledSpy.mockRestore();
    spyOn(_rulingsDeps, "hasWriteAccess").mockImplementation(async (_, who) => who.login === "alice");
    const thread = resolvedFindingThread(resolver);
    const comments = [
      ...thread.comments,
      comment("c2", "confirm", "alice", 8, 1),
      comment("c3", withNaxBotMarker("pushed fix", "fix-f-9"), "bot", 7, 2),
    ];
    if (last === "reconfirmation") comments.push(comment("c4", "confirm", "alice", 8, 3));
    if (last === "advisor hold")
      comments.push(comment("c4", withNaxBotMarker("Advisor ruling — held: needs review", "cr-9"), "bot", 7, 3));
    const env = incrementalEnv({ ...thread, comments });
    const run = spyOn(env.forge, "run");
    const { patch } = await readyStep(env, readyPass);
    expect(patch.markedReady).toBe(ready);
    if (!ready) expect(patch.readyHeld).toContain("f-9");
    expect(run).toHaveBeenCalledTimes(ready ? 1 : 0);
  });

  const issue = { file: "src/a.ts", issue: "leaks the token", severity: "important" as const };
  const key = findingKey(issue);
  const headSha = "a".repeat(40);
  function fixedThread(): PrThread {
    return {
      ...resolvedFindingThread("bot"),
      path: issue.file,
      line: 7,
      comments: [
        comment("c1", withNaxBotMarker(issue.issue, key), "bot", 7, 0),
        comment("c2", "confirm", "alice", 8, 1),
        comment("c3", withNaxBotMarker("Fixed in aaaaaaa: leaks the token", `fix-${key}`), "bot", 7, 2),
      ],
    };
  }

  function occurrenceEnv(comments: PrComment[], agreed: AgreedItem[] = []): BotFixEnv {
    settledSpy.mockRestore();
    spyOn(_rulingsDeps, "hasWriteAccess").mockResolvedValue(true);
    const base = incrementalEnv(fixedThread());
    const env = {
      ...base,
      own: ownComments(comments, "bot"),
      info: { ...base.info, headSha },
      review: { ...base.review, headSha, agreed },
    };
    spyOn(_fixReportDeps, "readPrInfo").mockResolvedValue(env.info);
    spyOn(_fixReportDeps, "listPrComments").mockResolvedValue(comments);
    return env;
  }

  // null = absent source, empty string = legacy entry with no provenance. Neither source can
  // erase the other's occurrence, even when the key is identical and the new finding has no line.
  test.each([
    ["new", null, "old", false],
    [null, "new", "old", false],
    ["new", "new", "old", false],
    ["old", "new", "old", false],
    ["new", "old", "old", false],
    ["", null, "old", false],
    [null, "", "old", false],
    ["old", "old", "", false],
    ["old", "old", null, false],
    ["old", "old", "old", true],
    [null, "old", "old", true],
  ] as const)("fix provenance: artifact %s, carry %s, push %s => ready %s", async (artifact, carry, push, ready) => {
    const entry = (id: string) => ({ ...issue, key, ...(id ? { raisedBy: id } : {}) });
    const agreed = artifact === null ? [] : [{ kind: "finding" as const, ...entry(artifact) }];
    const bodies: string[] = [];
    if (carry !== null) {
      const record = carriedRecordBody({ headSha, findings: [entry(carry)] });
      bodies.push(withNaxBotMarker(record.body, carriedRecordKey(headSha)));
    }
    if (push !== null)
      bodies.push(
        pushRecordBody({ base: "b".repeat(40), sha: headSha, at: "", items: [{ ...entry(push), generation: 0 }] }),
      );
    const comments = bodies.map((body, i) => ({ ...comment(`p${i}`, body, "bot", 7, 3), kind: "comment" as const }));
    const env = occurrenceEnv(comments, agreed);
    const run = spyOn(env.forge, "run");
    const { patch } = await readyStep(env, readyPass);
    expect(patch.markedReady).toBe(ready);
    if (!ready) expect(patch.readyHeld).toContain(key);
    const markReady = markReadyArgv(env.ref.forge, env.info.url);
    if (ready) expect(run).toHaveBeenCalledWith(markReady, { cwd: env.repoRoot });
    else expect(run).not.toHaveBeenCalledWith(markReady, expect.anything());
    if (artifact === null)
      expect((await withCarriedFixFindings(env)).review.agreed.map((item) => item.key)).toEqual(ready ? [] : [key]);
  });

  test.each(["foreign", "different key", "different push", "conflicting carry"])(
    "a fix cannot release carry with inconclusive evidence: %s",
    async (reason) => {
      const finding = { ...issue, key, raisedBy: "old" };
      const findings = reason === "conflicting carry" ? [finding, { ...finding, raisedBy: "new" }] : [finding];
      const record = withNaxBotMarker(carriedRecordBody({ headSha, findings }).body, carriedRecordKey(headSha));
      const body = pushRecordBody({
        base: "b".repeat(40),
        sha: reason === "different push" ? "c".repeat(40) : headSha,
        at: "",
        items: [{ ...finding, key: reason === "different key" ? "f-other" : key, generation: 0 }],
      });
      const comments = [
        { ...comment("p1", record, "bot", 7, 3), kind: "comment" as const },
        { ...comment("p2", body, reason === "foreign" ? "mallory" : "bot", 9, 4), kind: "comment" as const },
      ];
      const env = occurrenceEnv(comments);
      const run = spyOn(env.forge, "run");
      expect((await readyStep(env, readyPass)).patch.readyHeld).toContain(key);
      expect(run).not.toHaveBeenCalledWith(markReadyArgv(env.ref.forge, env.info.url), expect.anything());
      expect((await withCarriedFixFindings(env)).review.agreed.map((item) => item.key)).toEqual([key]);
    },
  );

  test.each(["confirmation", "hold"])("a fixed thread cannot settle another thread's %s", async (kind) => {
    settledSpy.mockRestore();
    spyOn(_rulingsDeps, "hasWriteAccess").mockResolvedValue(true);
    const fixed = fixedThread();
    const last =
      kind === "confirmation"
        ? comment("c5", "confirm", "alice", 8, 4)
        : comment("c5", withNaxBotMarker("Advisor ruling — held: needs review", "cr-9"), "bot", 7, 4);
    const other = {
      ...fixed,
      id: "n2",
      comments: [comment("c4", withNaxBotMarker(issue.issue, key), "bot", 7, 3), last],
    };
    const env = incrementalEnv(other);
    spyOn(_fixReportDeps, "listReviewThreads").mockResolvedValue([other, fixed]);
    const run = spyOn(env.forge, "run");
    const { patch } = await readyStep(env, readyPass);
    expect(patch.markedReady).toBe(false);
    expect(patch.readyHeld).toContain(key);
    expect(run).not.toHaveBeenCalled();
  });

  test.each(["writer", "denied", "offline", "deleted"])("live manual scope: %s", async (permission) => {
    settledSpy.mockRestore();
    const body = withNaxBotMarker("**Important** (quality): leak\n\nTrigger: manual - action", "f-9");
    const env = incrementalEnv(
      { ...resolvedFindingThread("mallory"), resolved: false, comments: [comment("c1", body, "bot", 7, 0)] },
      ["normal", "manual"],
    );
    const scope = { ...comment("p1", "blocking triggers: normal, manual", "alice", 8, 1), kind: "comment" as const };
    spyOn(_fixReportDeps, "listPrComments").mockResolvedValue(permission === "deleted" ? [] : [scope]);
    spyOn(_blockingThreadsDeps, "hasWriteAccess").mockImplementation(async () => {
      if (permission === "offline") throw new Error("offline");
      return permission === "writer";
    });
    const run = spyOn(env.forge, "run");
    const ready = permission === "denied" || permission === "deleted";
    expect((await readyStep(env, readyPass)).patch.markedReady).toBe(ready);
    expect(run).toHaveBeenCalledTimes(ready ? 1 : 0);
  });

  test("removing the writer's narrowing scope restores configured blockers omitted from the review", async () => {
    settledSpy.mockRestore();
    spyOn(_rulingsDeps, "hasWriteAccess").mockResolvedValue(false);
    const env = incrementalEnv(resolvedFindingThread("mallory"), ["own-concurrency"]);
    const run = spyOn(env.forge, "run");
    const { patch } = await readyStep(env, readyPass);
    expect(patch.markedReady).toBe(false);
    expect(patch.readyHeld).toContain("f-9");
    expect(run).not.toHaveBeenCalled();
  });

  test("unreadable live settlement holds readiness even without agreed or carried keys", async () => {
    const env = incrementalEnv(resolvedFindingThread("bot"));
    settledSpy.mockRejectedValue(new Error("offline"));
    const run = spyOn(env.forge, "run");
    const { patch } = await readyStep(env, readyPass);
    expect(patch).toEqual({ markedReady: false, readyHeld: "finding threads could not be read" });
    expect(run).not.toHaveBeenCalled();
  });

  test.each(["plain", "workflow"])("a new blocking thread during CI holds an empty %s review", async (kind) => {
    settledSpy.mockRestore();
    const base = draftEnv();
    const env = { ...base, info: { ...base.info, body: kind === "workflow" ? NAX_WORKFLOW_PR_MARKER : "" } };
    spyOn(_fixReportDeps, "recordPrRulings").mockResolvedValue({
      recorded: [],
      settled: [],
      open: [],
      asked: 0,
      failed: 0,
      index: { keys: [] },
    });
    spyOn(_fixReportDeps, "waitForChecks").mockImplementation(async () => {
      spyOn(_fixReportDeps, "listReviewThreads").mockResolvedValue([resolvedFindingThread("mallory")]);
      return greenCi;
    });
    spyOn(_rulingsDeps, "hasWriteAccess").mockResolvedValue(false);
    const run = spyOn(env.forge, "run");
    const result = await readyStep(env, readyPass);
    expect(result.patch.markedReady).toBe(false);
    expect(result.patch.readyHeld).toContain("f-9");
    expect(run).not.toHaveBeenCalled();
  });

  const withdrawnReview: BotReviewArtifact = {
    ...conversationOnly,
    events: [
      {
        type: "finding-withdrawn",
        key: "f-9",
        threadId: "n1",
        finding: "leaks",
        reason: "wrong",
        disagreedBy: ["alice"],
      },
    ],
  };

  test("a newer review's finding-withdrawn event lifts the hold when no one reconfirmed it", async () => {
    const env = reconciledEnv(withdrawnReview);
    const run = spyOn(env.forge, "run").mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
    expect(await readyStep(env, readyPass)).toEqual({ patch: { markedReady: true }, exit: "report" });
    expect(run).toHaveBeenCalledTimes(1);
  });

  // B5: the withdrawal used to drop the key before any ruling was read, so a writer's later `confirm`
  // never reached the hold.
  test("B5: a withdrawal followed by an authorized reconfirmation still holds readiness", async () => {
    settledSpy.mockRestore();
    spyOn(_fixReportDeps, "listReviewThreads").mockResolvedValue([
      {
        id: "n1",
        replyTo: "c1",
        resolved: false,
        outdated: false,
        comments: [
          comment("c1", withNaxBotMarker("leaks the token", "f-9"), "bot", 7, 0),
          comment("c2", "confirm", "alice", 8, 1),
        ],
      },
    ]);
    spyOn(_rulingsDeps, "hasWriteAccess").mockResolvedValue(true);
    const env = reconciledEnv(withdrawnReview);
    const run = spyOn(env.forge, "run");
    expect(await readyStep(env, readyPass)).toEqual({
      patch: {
        markedReady: false,
        readyHeld: "1 open critical/important finding(s) in the bot review of abc1234: f-9",
      },
      exit: "report",
    });
    expect(run).not.toHaveBeenCalled();
  });

  test("an unreadable PR state holds a withdrawn finding too (fail closed)", async () => {
    const env = reconciledEnv(withdrawnReview);
    spyOn(_fixReportDeps, "listReviewThreads").mockRejectedValue(new Error("offline"));
    const run = spyOn(env.forge, "run");
    const result = await readyStep(env, readyPass);
    expect(result.patch).toEqual({
      markedReady: false,
      readyHeld: "1 open critical/important finding(s) in the bot review of abc1234: f-9",
    });
    expect(run).not.toHaveBeenCalled();
  });

  test("only the settled keys are released; the rest still hold", async () => {
    settled.current = new Set(["f-9"]);
    const env: BotFixEnv = {
      ...reconciledEnv(conversationOnly),
      codeReview: { ...codeReview, agreed: [finding("f-9", "important"), finding("f-8", "critical")] },
    };
    expect(await readyStep(env, readyPass)).toEqual({
      patch: {
        markedReady: false,
        readyHeld: "1 open critical/important finding(s) in the bot review of abc1234: f-8",
      },
      exit: "report",
    });
  });

  test("an unreadable PR state keeps every key open (fail closed)", async () => {
    const env = reconciledEnv(conversationOnly);
    spyOn(_fixReportDeps, "readSettledKeys").mockRejectedValue(new Error("offline"));
    const run = spyOn(env.forge, "run");
    const result = await readyStep(env, readyPass);
    expect(result.patch).toEqual({
      markedReady: false,
      readyHeld: "1 open critical/important finding(s) in the bot review of abc1234: f-9",
    });
    expect(run).not.toHaveBeenCalled();
  });

  // B1: `recordFindingRulings` applies an authorized waiver whether or not the thread was resolved, so the
  // readiness read must too — otherwise one failed presentation-only resolve holds the PR forever.
  test("B1: an echoed waiver on an unresolved finding thread lifts the hold", async () => {
    settledSpy.mockRestore();
    spyOn(_fixReportDeps, "listReviewThreads").mockResolvedValue([
      {
        id: "n1",
        replyTo: "c1",
        resolved: false,
        outdated: false,
        comments: [
          {
            id: "c1",
            body: withNaxBotMarker("leaks the token", "f-9"),
            author: "bot",
            authorId: 7,
            kind: "thread",
            createdAt: "2026-01-01T00:00:00Z",
          },
          {
            id: "c2",
            body: "waive: by design",
            author: "alice",
            authorId: 8,
            kind: "thread",
            createdAt: "2026-01-01T00:01:00Z",
          },
        ],
      },
    ]);
    spyOn(_rulingsDeps, "hasWriteAccess").mockResolvedValue(true);
    const env = reconciledEnv(conversationOnly);
    const run = spyOn(env.forge, "run").mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
    expect(await readyStep(env, readyPass)).toEqual({ patch: { markedReady: true }, exit: "report" });
    expect(run).toHaveBeenCalledWith(markReadyArgv(env.ref.forge, env.info.url), { cwd: env.repoRoot });
  });

  // US-006: GitHub lets a contributor resolve a review conversation without write access, so the
  // resolved flag alone lifts nothing — the resolver has to be the bot or a writer.
  test("US-006 AC-11 a non-writer's resolution still holds the blocking finding", async () => {
    settledSpy.mockRestore();
    spyOn(_fixReportDeps, "listReviewThreads").mockResolvedValue([resolvedFindingThread("mallory")]);
    spyOn(_rulingsDeps, "hasWriteAccess").mockResolvedValue(false);
    const env = reconciledEnv(conversationOnly);
    const run = spyOn(env.forge, "run");
    expect(await readyStep(env, readyPass)).toEqual({
      patch: {
        markedReady: false,
        readyHeld: "1 open critical/important finding(s) in the bot review of abc1234: f-9",
      },
      exit: "report",
    });
    expect(run).not.toHaveBeenCalled();
  });

  // The same fixture with the bot's own login as resolver: the resolver, not the resolved flag, is what
  // decides, so the hold above is the resolver check's answer rather than the fixture's.
  test("US-006 the bot's own resolution of the finding readies the PR", async () => {
    settledSpy.mockRestore();
    spyOn(_fixReportDeps, "listReviewThreads").mockResolvedValue([resolvedFindingThread("bot")]);
    spyOn(_rulingsDeps, "hasWriteAccess").mockResolvedValue(false);
    const env = reconciledEnv(conversationOnly);
    const run = spyOn(env.forge, "run").mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
    expect(await readyStep(env, readyPass)).toEqual({ patch: { markedReady: true }, exit: "report" });
    expect(run).toHaveBeenCalledWith(markReadyArgv(env.ref.forge, env.info.url), { cwd: env.repoRoot });
  });

  // B5: a resolved thread used to settle unconditionally. A writer who reconfirms the finding reopened
  // outstanding work, so the hold must stand.
  test("B5: a reconfirmed finding on a resolved thread still holds readiness", async () => {
    settledSpy.mockRestore();
    spyOn(_fixReportDeps, "listReviewThreads").mockResolvedValue([
      {
        id: "n1",
        replyTo: "c1",
        resolved: true,
        outdated: false,
        comments: [
          {
            id: "c1",
            body: withNaxBotMarker("leaks the token", "f-9"),
            author: "bot",
            authorId: 7,
            kind: "thread",
            createdAt: "2026-01-01T00:00:00Z",
          },
          {
            id: "c2",
            body: "confirm",
            author: "alice",
            authorId: 8,
            kind: "thread",
            createdAt: "2026-01-01T00:01:00Z",
          },
        ],
      },
    ]);
    spyOn(_rulingsDeps, "hasWriteAccess").mockResolvedValue(true);
    const env = reconciledEnv(conversationOnly);
    const run = spyOn(env.forge, "run");
    expect(await readyStep(env, readyPass)).toEqual({
      patch: {
        markedReady: false,
        readyHeld: "1 open critical/important finding(s) in the bot review of abc1234: f-9",
      },
      exit: "report",
    });
    expect(run).not.toHaveBeenCalled();
  });
});
// US-003: the artifact's blocking set, not severity alone, decides which agreed findings hold readiness.
describe("readyStep blocking triggers (US-003)", () => {
  /** A draft PR at `HEAD` whose readiness review agreed on `agreed`, with the artifact's own set. */
  function blockingEnv(
    agreed: readonly AgreedItem[],
    blocking?: readonly FindingTrigger[],
    config?: ReturnType<typeof makeNaxConfig>,
  ): BotFixEnv {
    const base = draftEnv(agreed);
    return {
      ...base,
      ...(config === undefined ? {} : { config }),
      review: { ...base.review, ...(blocking === undefined ? {} : { blockingTriggers: blocking }) },
    };
  }

  function triggered(key: string, severity: "critical" | "important", trigger: FindingTrigger): AgreedItem {
    return { kind: "finding", key, issue: `issue ${key}`, severity, trigger };
  }

  const hold = (key: string) => ({
    patch: {
      markedReady: false,
      readyHeld: `1 open critical/important finding(s) in the bot review of abc1234: ${key}`,
    },
    exit: "report" as const,
  });

  test("AC-16 a finding outside the artifact's set does not hold readiness", async () => {
    const env = blockingEnv([triggered("f-a", "important", "adversarial")], ["normal", "own-concurrency"]);
    spyOn(env.forge, "run").mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
    const result = await readyStep(env, readyPass);
    expect(result.patch.readyHeld).toBeUndefined();
    expect(result.patch.markedReady).toBe(true);
  });

  test("AC-17 an artifact with no set uses the configured default and does not hold a manual finding", async () => {
    const env = blockingEnv([triggered("f-a", "important", "manual")]);
    spyOn(env.forge, "run").mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
    const result = await readyStep(env, readyPass);
    expect(result.patch.readyHeld).toBeUndefined();
    expect(result.patch.markedReady).toBe(true);
  });

  test("AC-17 the fallback reads the config, so a manual-blocking config holds that finding", async () => {
    const env = blockingEnv(
      [triggered("f-a", "important", "manual")],
      undefined,
      makeNaxConfig({ bot: { blockingTriggers: ["manual"] } }),
    );
    const run = spyOn(env.forge, "run");
    expect(await readyStep(env, readyPass)).toEqual(hold("f-a"));
    expect(run).not.toHaveBeenCalled();
  });

  test("AC-18 holds a finding the artifact's set blocks on", async () => {
    const env = blockingEnv([triggered("f-a", "important", "manual")], ["normal", "manual"]);
    const run = spyOn(env.forge, "run");
    expect(await readyStep(env, readyPass)).toEqual(hold("f-a"));
    expect(run).not.toHaveBeenCalled();
  });

  test("AC-19 an artifact with no set still holds a finding that states no trigger", async () => {
    const env = blockingEnv([finding("f-a", "important")]);
    const run = spyOn(env.forge, "run");
    expect(await readyStep(env, readyPass)).toEqual(hold("f-a"));
    expect(run).not.toHaveBeenCalled();
  });
});
