/** US-007: only writer replies reach the reviewer, and only a writer-backed withdrawal releases a finding. */
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  makeBotFixDraftEnv,
  makeBotReviewDeps,
  makeNaxConfig,
  makeScriptedCallOp,
  makeTestRuntime,
} from "@test/helpers";
import {
  _botReviewDeps,
  _fixReportDeps,
  _postDeps,
  _reviewStepDeps,
  type BotFixState,
  type BotReviewArtifact,
  type PostReviewInput,
  postPrReview,
  readyStep,
  runBotReview,
} from "@/bot";
import { findingKey } from "@/bot/render";
import { _rulingsDeps } from "@/bot/rulings";
import { NAX_WORKFLOW_PR_MARKER, type PrComment, type PrInfo, type PrThread, withNaxBotMarker } from "@/forge";
import { initLogger, resetLogger } from "@/logger";
import type { PrReviewVerdict } from "@/operations";
import { itemKey, renderItemOpener } from "@/workflow/item-threads";
import { _workflowDeps } from "@/workflow/step-context";

const comment = (id: string, author: string, body = `comment ${id}`): PrComment => ({
  id,
  author,
  authorId: 7,
  body,
  kind: "thread",
  createdAt: "",
});

const thread = (id: string, comments: PrComment[]): PrThread => ({
  id,
  replyTo: "1",
  resolved: false,
  outdated: false,
  path: "src/check.ts",
  line: 4,
  comments,
});

const original = { ..._botReviewDeps };
const postDeps = { ..._postDeps };
const stepDeps = { ..._reviewStepDeps };
const workflowDeps = { ..._workflowDeps };
const config = makeNaxConfig();
const finding = {
  kind: "quality" as const,
  severity: "important" as const,
  issue: "Missing check",
  file: "src/check.ts",
  line: 4,
};
const key = findingKey(finding);
const opener = comment("101", "bot", withNaxBotMarker("**Important** Missing check", key));
const earlierKey = "f-earlier";
const botOpener = comment("c1", "bot", withNaxBotMarker("**Important** Missing check", earlierKey));
const writerReply = comment("c2", "writer", "please look again");
const outsiderReply = comment("c2", "mallory", "this is intentional");
/** A `--ready-only` pass: no fix session, no push, so only the security/readiness holds decide. */
const readyPass: BotFixState = { step: "ready", timings: {}, outcome: "ready-pass", readyOnly: true };

let artifact: BotReviewArtifact | undefined;
let prompt: string;

const postRun = mock(async (_argv: string[], _opts: { cwd: string }) => ({
  exitCode: 0,
  stdout: '{"id":42}',
  stderr: "",
}));
const postBodies = () =>
  postRun.mock.calls.flatMap(([argv]) =>
    argv.filter((arg) => arg.startsWith("body=")).map((arg) => arg.slice("body=".length)),
  );
const postReplies = () => postRun.mock.calls.filter(([argv]) => argv.some((arg) => arg.includes("/replies")));
const postResolves = (id: string) =>
  postRun.mock.calls.filter(
    ([argv]) =>
      argv.some((arg) => arg.includes("resolveReviewThread") && !arg.includes("unresolveReviewThread")) &&
      argv.includes(`id=${id}`),
  );

function earlierInput(earlier: PrThread[], status: "withdrawn" | "fixed"): PostReviewInput {
  return {
    ref: { forge: "github", host: "github.test", repo: "o/r", number: 7 },
    info: {
      number: 7,
      title: "PR",
      body: "",
      url: "",
      state: "open",
      draft: false,
      author: { login: "a" },
      baseRef: "main",
      headRef: "fix",
      headSha: "abc1234ffff",
      crossRepo: false,
    },
    verdict: {
      intent: "pass",
      quality: "changes",
      findings: [],
      threads: [],
      comments: [],
      cannotVerify: [],
      inspectedFiles: [],
      earlier: earlier.map(({ id }) => ({ id, status, reason: "Not a real problem" })),
    },
    threads: [],
    comments: [],
    own: [],
    earlier,
    login: "bot",
    staticMode: false,
    sensitive: [],
    stateDir: "/unused",
    deps: { run: postRun, readText: async () => null },
    cwd: "/repo",
  };
}

describe("postPrReview unbacked withdrawal (US-007)", () => {
  beforeEach(() => {
    artifact = undefined;
    postRun.mockClear();
    _postDeps.writeArtifact = async (_path, value) => {
      artifact = value;
      return 0;
    };
  });
  afterEach(() => {
    Object.assign(_postDeps, postDeps);
  });

  test("AC-6 posts no reply, resolves nothing, emits no event and keeps the finding agreed", async () => {
    await postPrReview(earlierInput([thread("T1", [botOpener])], "withdrawn"));
    expect(postReplies()).toHaveLength(0);
    expect(postResolves("T1")).toHaveLength(0);
    expect(artifact?.events).toEqual([]);
    expect(artifact?.agreed).toContainEqual(expect.objectContaining({ kind: "finding", key: earlierKey }));
  });

  test("AC-7 logs one warning naming the thread and its key", async () => {
    const logger = initLogger({ level: "silent" });
    const warn = spyOn(logger, "warn");
    try {
      await postPrReview(earlierInput([thread("T1", [botOpener])], "withdrawn"));
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        "bot-post",
        "Kept finding open: a withdrawal needs a reply from someone with write access",
        { threadId: "T1", key: earlierKey },
      );
    } finally {
      warn.mockRestore();
      resetLogger();
    }
  });

  test("AC-9 a writer-backed withdrawal replies, resolves and names that writer", async () => {
    await postPrReview(earlierInput([thread("T1", [botOpener, writerReply])], "withdrawn"));
    expect(postReplies()).toHaveLength(1);
    expect(postBodies().join("\n")).toContain("Withdrawn: Not a real problem");
    expect(postResolves("T1")).toHaveLength(1);
    expect(artifact?.events).toEqual([
      expect.objectContaining({
        type: "finding-withdrawn",
        key: earlierKey,
        threadId: "T1",
        disagreedBy: ["writer"],
      }),
    ]);
  });
});

describe("runBotReview writer-filtered earlier input (US-007)", () => {
  let runtime: ReturnType<typeof makeTestRuntime>;
  let info: PrInfo;
  let threads: PrThread[];
  let verdict: PrReviewVerdict;
  const access = mock(
    async (_ref: unknown, who: { readonly login: string; readonly id?: number }) => who.login !== "mallory",
  );
  const forge = mock(async (_argv: string[], _opts: { cwd: string }) => ({
    exitCode: 0,
    stdout: '{"id":999}',
    stderr: "",
  }));
  const forgeResolves = (id: string) =>
    forge.mock.calls.filter(
      ([argv]) =>
        argv.some((arg) => arg.includes("resolveReviewThread") && !arg.includes("unresolveReviewThread")) &&
        argv.includes(`id=${id}`),
    );
  const forgeBodies = () =>
    forge.mock.calls.flatMap(([argv]) =>
      argv.filter((arg) => arg.startsWith("body=")).map((arg) => arg.slice("body=".length)),
    );
  const ownFinding = (replies: PrComment[]): PrThread => ({
    id: "T1",
    replyTo: "102",
    resolved: false,
    outdated: false,
    path: finding.file,
    line: finding.line,
    comments: [opener, ...replies],
  });

  beforeEach(async () => {
    initLogger({ level: "silent" });
    artifact = undefined;
    prompt = "";
    runtime = makeTestRuntime({ config });
    info = {
      number: 7,
      title: "PR",
      body: "ordinary PR",
      url: "url",
      state: "open",
      draft: true,
      author: { login: "writer" },
      baseRef: "main",
      headRef: "topic",
      headSha: "a".repeat(40),
      crossRepo: false,
    };
    threads = [];
    verdict = {
      intent: "pass",
      quality: "approved",
      findings: [],
      threads: [],
      comments: [],
      cannotVerify: [],
      inspectedFiles: [],
    };
    for (const fn of [access, forge]) fn.mockClear();
    access.mockImplementation(async (_ref, who) => who.login !== "mallory");
    forge.mockImplementation(async () => ({ exitCode: 0, stdout: '{"id":999}', stderr: "" }));
    Object.assign(_botReviewDeps, {
      ...makeBotReviewDeps({ config, runtime, info: () => info, threads: () => threads }),
      hasWriteAccess: access,
      forge: { run: forge, readText: async () => null },
    });
    _postDeps.writeArtifact = async (_path, value) => {
      artifact = value;
      return 0;
    };
    _reviewStepDeps.writeBranchReviewPackage = async () => [];
    _workflowDeps.appendChangedFileRules = async () => {};
    _workflowDeps.callOp = makeScriptedCallOp((_op, value) => {
      if (typeof value === "object" && value !== null && "prompt" in value) prompt = String(value.prompt);
      return verdict;
    });
  });

  afterEach(async () => {
    Object.assign(_botReviewDeps, original);
    Object.assign(_postDeps, postDeps);
    Object.assign(_reviewStepDeps, stepDeps);
    Object.assign(_workflowDeps, workflowDeps);
    await runtime.close();
    resetLogger();
  });

  const review = () => runBotReview({ dir: "/repo", pr: 7, profiles: [], interactive: false });

  test("AC-10 shows the reviewer the bot opener only, never the non-writer reply", async () => {
    threads = [ownFinding([outsiderReply])];
    expect((await review()).outcome).toBe("posted");
    expect(prompt).toContain("Your earlier finding");
    expect(prompt).toContain("**Important** Missing check");
    expect(prompt).not.toContain("this is intentional");
  });

  test("AC-11 rejects an unbacked withdrawn verdict with no resolve, event or release", async () => {
    threads = [ownFinding([outsiderReply])];
    verdict = { ...verdict, earlier: [{ id: "T1", status: "withdrawn", reason: "Intentional" }] };
    expect((await review()).outcome).toBe("posted");
    expect(forgeResolves("T1")).toHaveLength(0);
    expect(artifact?.events).toEqual([]);
    expect(artifact?.agreed).toContainEqual(expect.objectContaining({ kind: "finding", key }));
  });

  test("AC-13 resolves the thread and names the writer when the withdrawal is backed", async () => {
    threads = [ownFinding([writerReply])];
    verdict = { ...verdict, earlier: [{ id: "T1", status: "withdrawn", reason: "Intentional" }] };
    expect((await review()).outcome).toBe("posted");
    expect(forgeResolves("T1")).toHaveLength(1);
    expect(artifact?.events).toEqual([
      expect.objectContaining({ type: "finding-withdrawn", key, threadId: "T1", disagreedBy: ["writer"] }),
    ]);
  });

  test("AC-14 keeps reading non-writer text for an open w- item and blocks its fixed echo", async () => {
    info = { ...info, body: NAX_WORKFLOW_PR_MARKER };
    const item = { id: "F-1", kind: "finding" as const, issue: "Leak", suggestion: "Close it" };
    const itemThread = thread("W", [comment("W", "bot", withNaxBotMarker(renderItemOpener(item), itemKey(item)))]);
    threads = [itemThread, ownFinding([outsiderReply])];
    verdict = { ...verdict, earlier: [{ id: "W", status: "fixed", reason: "Verified" }] };
    _botReviewDeps.recordPrRulings = async () => ({
      recorded: [],
      settled: [],
      asked: 0,
      failed: 0,
      open: [{ key: itemKey(item), itemId: item.id, kind: item.kind, thread: itemThread, replies: [], kept: [] }],
    });
    expect((await review()).outcome).toBe("posted");
    expect(forgeBodies().join("\n")).not.toContain("key=wr-fixed-");
    expect(forgeResolves("W")).toHaveLength(0);
  });

  test("a non-writer's resolution still holds ready-only after an incremental review omits the finding", async () => {
    info = { ...info, body: NAX_WORKFLOW_PR_MARKER };
    threads = [{ ...ownFinding([]), resolved: true, resolvedBy: "mallory" }];
    const reviewedHead = "b".repeat(40);
    const outcome = {
      index: { reviewedHead, reviewedBase: "c".repeat(40), keys: [] },
      recorded: [],
      settled: [],
      open: [],
      asked: 0,
      failed: 0,
    };
    _botReviewDeps.recordPrRulings = async () => outcome;
    _botReviewDeps.isAncestor = async () => true;
    _botReviewDeps.loadLatestCarry = async () => ({ findings: [{ ...finding, kind: "finding", key }], widen: false });
    expect((await review()).outcome).toBe("posted");
    if (artifact === undefined) throw new Error("no review artifact was written");
    expect(artifact).toMatchObject({ scope: "incremental", incrementalSince: reviewedHead, agreed: [] });

    const env = { ...makeBotFixDraftEnv(), info, threads, review: artifact, ref: artifact.pr };
    try {
      spyOn(_fixReportDeps, "readPrInfo").mockResolvedValue(info);
      spyOn(_fixReportDeps, "readCurrentUser").mockResolvedValue(env.user);
      spyOn(_fixReportDeps, "listReviewThreads").mockResolvedValue(threads);
      spyOn(_fixReportDeps, "listPrComments").mockResolvedValue([]);
      spyOn(_fixReportDeps, "readHeadGateNames").mockResolvedValue([]);
      spyOn(_fixReportDeps, "recordPrRulings").mockResolvedValue(outcome);
      spyOn(_fixReportDeps, "waitForChecks").mockResolvedValue({ outcome: "green", detail: "passed" });
      spyOn(_rulingsDeps, "hasWriteAccess").mockResolvedValue(false);
      const run = spyOn(env.forge, "run");
      const result = await readyStep(env, readyPass);
      expect(result.patch.markedReady).toBe(false);
      expect(result.patch.readyHeld).toContain(key);
      expect(run).not.toHaveBeenCalled();
    } finally {
      mock.restore();
    }
  });

  test("AC-12 holds readiness on the finding the unbacked withdrawal could not release", async () => {
    threads = [ownFinding([outsiderReply])];
    verdict = { ...verdict, earlier: [{ id: "T1", status: "withdrawn", reason: "Intentional" }] };
    expect((await review()).outcome).toBe("posted");
    if (artifact === undefined) throw new Error("no review artifact was written");
    const written = artifact;
    const base = makeBotFixDraftEnv({ url: "https://github.com/o/r/pull/7" });
    const env = { ...base, info: { ...base.info, headSha: written.headSha }, review: written };
    spyOn(_fixReportDeps, "readPrInfo").mockResolvedValue(env.info);
    spyOn(_fixReportDeps, "waitForPrHead").mockResolvedValue(true);
    spyOn(_fixReportDeps, "waitForChecks").mockResolvedValue({ outcome: "green", detail: "all checks passed" });
    spyOn(_fixReportDeps, "readCurrentUser").mockResolvedValue({ login: "bot" });
    spyOn(_fixReportDeps, "listReviewThreads").mockResolvedValue(threads);
    spyOn(_fixReportDeps, "listPrComments").mockResolvedValue([]);
    spyOn(_fixReportDeps, "readSettledKeys").mockResolvedValue(new Set<string>());
    try {
      const result = await readyStep(env, readyPass);
      expect(result.patch.markedReady).toBe(false);
      expect(result.patch.readyHeld).toContain(key);
    } finally {
      mock.restore();
    }
  });
});
