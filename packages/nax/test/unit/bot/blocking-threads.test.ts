/**
 * US-008: the bot's own unsettled blocking finding threads, read the way readiness reads them.
 *
 * A finding thread is not an item: nothing writes it to the PR's item index, so `nax workflow status`
 * counted no open item while three Important findings held the PR (#2981). These tests drive the
 * reader that adds them: identity is the opener's author, the marker only names the key, settlement is
 * the readiness reader's own answer, and the blocking set is the per-PR effective one.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
  _blockingThreadsDeps,
  type BlockingFindingThreadsInput,
  readBlockingFindingThreads,
} from "@/bot/blocking-threads";
import { renderChainRuling } from "@/bot/chain-rulings";
import { withNaxBotMarker } from "@/forge";
import type { PrComment, PrThread } from "@/forge/pr-types";
import { DEFAULT_BLOCKING_TRIGGERS, type FindingTrigger } from "@/workflow/blocking-findings";

const NOW = "2026-11-20T09:00:00Z";
const LOGIN = "nax";
const KEY = "f-abc";
const PATH = "packages/nax/src/action-file.ts";
const LINE = 42;

const original = { ..._blockingThreadsDeps };
const access = mock(async (..._args: Parameters<typeof _blockingThreadsDeps.hasWriteAccess>) => true);
const settled = mock(async (..._args: Parameters<typeof _blockingThreadsDeps.readSettledKeys>) => new Set<string>());
const logger = { warn: mock(() => {}) };

/** One forge comment; `kind: "thread"` is how a review thread's own comments arrive. */
const comment = (id: string, body: string, author = LOGIN): PrComment => ({
  id,
  kind: "thread",
  author,
  body,
  createdAt: NOW,
});

/** The body a bot finding carries: the generated header, the labelled issue, the marker. */
const findingBody = (text: string, key = KEY): string => withNaxBotMarker(text, key);

interface ThreadOptions {
  readonly body?: string;
  readonly author?: string;
  readonly key?: string;
  readonly resolved?: boolean;
  /** The resolver the forge reported (US-006); omitted when it reported none. */
  readonly resolvedBy?: string;
}

function findingThread(options: ThreadOptions = {}): PrThread {
  const key = options.key ?? KEY;
  return {
    id: "thread-1",
    replyTo: "1",
    path: PATH,
    line: LINE,
    resolved: options.resolved ?? false,
    ...(options.resolvedBy === undefined ? {} : { resolvedBy: options.resolvedBy }),
    outdated: false,
    comments: [
      comment("1", options.body ?? findingBody("**Important** (quality): lock leaks", key), options.author ?? LOGIN),
    ],
  };
}

function input(overrides: Partial<BlockingFindingThreadsInput> = {}): BlockingFindingThreadsInput {
  return {
    ref: { forge: "github", host: "github.com", repo: "o/r", number: 7 },
    threads: [findingThread()],
    comments: [],
    login: LOGIN,
    configured: DEFAULT_BLOCKING_TRIGGERS,
    deps: { run: async () => ({ exitCode: 0, stdout: "", stderr: "" }), readText: async () => null },
    cwd: "/checkout",
    ...overrides,
  };
}

/** The answer `hasWriteAccess` reads from the forge: this author may rule. */
const permission = (level: string) => ({ exitCode: 0, stdout: JSON.stringify({ permission: level }), stderr: "" });

/** A top-level PR comment, the only kind that can rule this PR's blocking scope. */
const scopeRuling = (body: string, author = "alice"): PrComment => ({
  id: "c1",
  kind: "comment",
  author,
  body,
  createdAt: NOW,
});

beforeEach(() => {
  for (const fn of [access, settled]) fn.mockClear();
  access.mockImplementation(async () => true);
  settled.mockImplementation(async () => new Set<string>());
  logger.warn.mockClear();
  Object.assign(_blockingThreadsDeps, {
    hasWriteAccess: access,
    readSettledKeys: settled,
    getLogger: () => logger,
  });
});
afterEach(() => Object.assign(_blockingThreadsDeps, original));

describe("readBlockingFindingThreads", () => {
  test("AC-1 returns the own unresolved blocking finding with its path, line and issue", async () => {
    const items = await readBlockingFindingThreads(input());
    expect(items).toEqual([
      { id: KEY, kind: "finding", severity: "important", file: PATH, line: LINE, issue: "bot review: lock leaks" },
    ]);
  });

  test("AC-2: leaves out a resolved own finding thread the settlement reader settles", async () => {
    // B4: resolution is the settlement reader's question, so a resolved thread is a candidate, not a
    // skip. Without an authorized ruling, resolution alone settles it — as `readSettledKeys` answers.
    settled.mockImplementation(async () => new Set([KEY]));
    expect(await readBlockingFindingThreads(input({ threads: [findingThread({ resolved: true })] }))).toEqual([]);
    expect(settled).toHaveBeenCalledTimes(1);
  });

  test("B4: a resolved thread the settlement reader keeps open stays listed", async () => {
    // A writer reconfirmed the finding after the thread was resolved, which is exactly the state
    // readiness holds on: dropping resolved threads here would let status disagree with readiness.
    settled.mockImplementation(async () => new Set<string>());
    const items = await readBlockingFindingThreads(input({ threads: [findingThread({ resolved: true })] }));
    expect(items).toEqual([
      { id: KEY, kind: "finding", severity: "important", file: PATH, line: LINE, issue: "bot review: lock leaks" },
    ]);
  });

  interface ResolvedCase {
    readonly name: string;
    readonly replies: readonly string[];
    readonly expected: readonly string[];
    /** The resolver the forge reported; a bare resolution settles only for the bot or a writer. */
    readonly resolvedBy?: string;
  }
  const resolvedThreadCases: ResolvedCase[] = [
    { name: "no authorized reply — resolution alone closes it", replies: [], expected: [], resolvedBy: LOGIN },
    { name: "a writer reconfirmed it after the resolve", replies: ["confirm"], expected: [KEY] },
  ];
  test.each(resolvedThreadCases)(
    "B4: the real settlement reader decides a resolved thread ($name)",
    async ({ replies, expected, resolvedBy }) => {
      // The production reader, not a stub: `readSettledKeys` reads the newest authorized ruling and keeps
      // a confirming one open whatever the thread's resolution says.
      Object.assign(_blockingThreadsDeps, { readSettledKeys: original.readSettledKeys });
      const thread = findingThread({ resolved: true, ...(resolvedBy === undefined ? {} : { resolvedBy }) });
      const withReplies = {
        ...thread,
        comments: [...thread.comments, ...replies.map((body) => comment("2", body, "alice"))],
      };
      const items = await readBlockingFindingThreads(
        input({ threads: [withReplies], deps: { run: async () => permission("write"), readText: async () => null } }),
      );
      expect(items.map((item) => item.id)).toEqual([...expected]);
    },
  );

  test("B1: a hold after the fix reply keeps a resolved thread open; a later writer waiver settles it", async () => {
    Object.assign(_blockingThreadsDeps, { readSettledKeys: original.readSettledKeys });
    const thread = findingThread({ resolved: true });
    const chain = (id: string, text: string, marker: string) => comment(id, withNaxBotMarker(text, marker));
    const base = [
      ...thread.comments,
      chain("2", renderChainRuling({ key: KEY, outcome: "fix", text: "do it" }), `cr-${KEY}`),
      chain("3", "fixed", `fix-${KEY}`),
      chain("4", renderChainRuling({ key: KEY, outcome: "held", text: "raised again" }), `cr-${KEY}`),
    ];
    const deps = { run: async () => permission("write"), readText: async () => null };
    const held = await readBlockingFindingThreads(input({ threads: [{ ...thread, comments: base }], deps }));
    expect(held.map((item) => item.id)).toEqual([KEY]);
    const waived = await readBlockingFindingThreads(
      input({ threads: [{ ...thread, comments: [...base, comment("5", "waive: fine", "alice")] }], deps }),
    );
    expect(waived).toEqual([]);
  });

  test("AC-3 leaves out a finding thread whose key readiness reports as settled", async () => {
    settled.mockImplementation(async () => new Set([KEY]));
    expect(await readBlockingFindingThreads(input())).toEqual([]);
    expect(settled).toHaveBeenCalledTimes(1);
  });

  test("AC-4 leaves out an own adversarial finding under the default set", async () => {
    const body = findingBody(
      "**Important** (quality): lock leaks\n\nTrigger: adversarial - a second writer raced the lock",
    );
    expect(await readBlockingFindingThreads(input({ threads: [findingThread({ body })] }))).toEqual([]);
  });

  test("AC-5 leaves out an own minor finding thread", async () => {
    const body = findingBody("**Minor** (quality): lock leaks");
    expect(await readBlockingFindingThreads(input({ threads: [findingThread({ body })] }))).toEqual([]);
  });

  // US-001: the origin is carried on the thread exactly as the trigger class is, and the shared predicate
  // decides both. A fix-gap finding sits on lines a bot fix added, so it never holds readiness.
  test("US-001 AC-20 leaves out an important normal finding that claims a fix-gap origin", async () => {
    const body = findingBody(
      "**Important** (quality): lock leaks\n\nTrigger: normal - two writers\nOrigin: fix-gap - added by push 1",
    );
    const items = await readBlockingFindingThreads(
      input({ threads: [findingThread({ body })], configured: ["normal", "own-concurrency"] }),
    );
    expect(items).toEqual([]);
  });

  test("US-001 AC-21 keeps an important normal finding that claims a fix-regression origin", async () => {
    const body = findingBody(
      "**Important** (quality): lock leaks\n\nTrigger: normal - two writers\nOrigin: fix-regression - added by push 1",
    );
    const items = await readBlockingFindingThreads(
      input({ threads: [findingThread({ body })], configured: ["normal", "own-concurrency"] }),
    );
    expect(items).toEqual([
      { id: KEY, kind: "finding", severity: "important", file: PATH, line: LINE, issue: "bot review: lock leaks" },
    ]);
  });

  test("AC-6 leaves out another author's thread and an own workflow item key", async () => {
    const foreign = findingThread({ author: "mallory" });
    const item = findingThread({ key: "w-US-001.1a2b3c4d" });
    expect(await readBlockingFindingThreads(input({ threads: [foreign, item] }))).toEqual([]);
  });

  test("AC-7 includes an adversarial finding when a writer ruled the PR's scope to include it", async () => {
    const body = findingBody(
      "**Important** (quality): lock leaks\n\nTrigger: adversarial - a second writer raced the lock",
    );
    const items = await readBlockingFindingThreads(
      input({
        threads: [findingThread({ body })],
        comments: [scopeRuling("blocking triggers: normal, adversarial")],
        configured: ["normal", "own-concurrency"] satisfies readonly FindingTrigger[],
      }),
    );
    expect(items).toEqual([
      { id: KEY, kind: "finding", severity: "important", file: PATH, line: LINE, issue: "bot review: lock leaks" },
    ]);
  });

  test("a scope ruling from a non-writer changes nothing", async () => {
    const body = findingBody(
      "**Important** (quality): lock leaks\n\nTrigger: adversarial - a second writer raced the lock",
    );
    access.mockImplementation(async () => false);
    expect(
      await readBlockingFindingThreads(
        input({
          threads: [findingThread({ body })],
          comments: [scopeRuling("blocking triggers: normal, adversarial")],
        }),
      ),
    ).toEqual([]);
  });

  test("reads the severity through the generated header and marker", async () => {
    const body = findingBody("**Critical** (quality): lock leaks\n\nTrigger: normal");
    const items = await readBlockingFindingThreads(input({ threads: [findingThread({ body })] }));
    expect(items.map((item) => item.severity)).toEqual(["critical"]);
  });

  test("a thread with no path or line still reports the finding", async () => {
    const thread = { ...findingThread(), path: undefined, line: undefined };
    const items = await readBlockingFindingThreads(input({ threads: [thread] }));
    expect(items).toEqual([{ id: KEY, kind: "finding", severity: "important", issue: "bot review: lock leaks" }]);
  });

  test("an own thread with no marker key is not a finding", async () => {
    const thread = { ...findingThread(), comments: [comment("1", "**Important** (quality): lock leaks")] };
    expect(await readBlockingFindingThreads(input({ threads: [thread] }))).toEqual([]);
  });

  test("reads no settlement and asks no permission when there is no own finding thread", async () => {
    expect(await readBlockingFindingThreads(input({ threads: [findingThread({ author: "mallory" })] }))).toEqual([]);
    expect(settled).not.toHaveBeenCalled();
    expect(access).not.toHaveBeenCalled();
  });
});
