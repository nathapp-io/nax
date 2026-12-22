import { describe, expect, mock, test } from "bun:test";
import { earlierForReview, writerEarlier } from "@/bot/earlier-writers";
import { type PrComment, type PrThread, withNaxBotMarker } from "@/forge";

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
  replyTo: `reply-${id}`,
  resolved: false,
  outdated: false,
  path: `${id}.ts`,
  line: 3,
  comments,
});

/** Only `alice` has write access; every other login is a non-writer. */
const aliceOnly = () => mock(async ({ login }: { readonly login: string }) => login === "alice");

describe("writerEarlier", () => {
  test("AC-1 keeps the bot opener and the writer reply only, in their original order", async () => {
    const value = thread("T1", [
      comment("c0", "bot", withNaxBotMarker("**Important** leak", "f-leak")),
      comment("c1", "alice", "keep looking"),
      comment("c2", "mallory", "this is intentional"),
    ]);
    const [result] = await writerEarlier([value], "bot", aliceOnly());
    expect(result?.comments.map(({ id }) => id)).toEqual(["c0", "c1"]);
    expect(result).toMatchObject({
      id: "T1",
      replyTo: "reply-T1",
      resolved: false,
      outdated: false,
      path: "T1.ts",
      line: 3,
    });
  });

  test("AC-2 drops a reply whose writer check rejects", async () => {
    const value = thread("T1", [comment("c0", "bot"), comment("c2", "mallory", "this is intentional")]);
    const isWriter = mock(async ({ login }: { readonly login: string }) => login !== "mallory");
    const [result] = await writerEarlier([value], "bot", isWriter);
    expect(result?.id).toBe("T1");
    expect(result?.comments.map(({ id }) => id)).toEqual(["c0"]);
    expect(isWriter.mock.calls.map(([who]) => who.login)).toEqual(["mallory"]);
  });

  test("AC-3 keeps every comment of the bot without asking the writer check about it", async () => {
    const botOnly = thread("T2", [
      comment("b0", "bot", withNaxBotMarker("**Important** leak", "f-bot")),
      comment("b1", "bot", withNaxBotMarker("Fixed: 1234abc", "e-T2")),
    ]);
    const mixed = thread("T1", [
      comment("c0", "bot", withNaxBotMarker("**Important** leak", "f-leak")),
      comment("c1", "bot", withNaxBotMarker("Fixed: 1234abc", "e-T1")),
      comment("c2", "alice", "still leaks"),
    ]);
    const isWriter = aliceOnly();
    const result = await writerEarlier([mixed, botOnly], "bot", isWriter);
    expect(result).toEqual([mixed, botOnly]);
    expect(isWriter.mock.calls.map(([who]) => who.login)).toEqual(["alice"]);
  });
});

describe("earlierForReview", () => {
  const settledEarlier = thread("T1", [
    comment("s0", "bot", withNaxBotMarker("**Important** settled", "f-settled")),
    comment("s1", "alice"),
  ]);
  const activeEarlier = thread("T2", [
    comment("a0", "bot", withNaxBotMarker("**Important** leak", "f-leak")),
    comment("a1", "alice", "keep looking"),
    comment("a2", "mallory", "this is intentional"),
  ]);
  const closedOwn = thread("T3", [
    comment("c0", "bot", withNaxBotMarker("**Important** fixed already", "f-closed")),
    comment("c1", "mallory"),
  ]);
  const activeOwn = thread("T4", [
    comment("o0", "bot", withNaxBotMarker("**Important** other", "f-other")),
    comment("o1", "mallory", "still there"),
  ]);

  function review(): Parameters<typeof earlierForReview>[0] {
    return {
      earlier: [settledEarlier, activeEarlier],
      ownFindingThreads: [activeEarlier, closedOwn, activeOwn],
      settledIds: new Set(["T1"]),
      confirmed: [{ threadId: "T2" }, { threadId: "T3", fixClosed: true }, { threadId: "T4" }],
      login: "bot",
      isWriter: aliceOnly(),
    };
  }

  test("AC-4 selects earlier minus settled plus active confirmed own findings, each once, writer-filtered", async () => {
    const { threads } = await earlierForReview(review());
    expect(threads.map(({ id }) => id)).toEqual(["T2", "T4"]);
    expect(threads[0]?.comments.map(({ id }) => id)).toEqual(["a0", "a1"]);
    expect(threads[1]?.comments.map(({ id }) => id)).toEqual(["o0"]);
  });

  test("AC-5 returns every comment of those same threads before filtering", async () => {
    const { unfilteredComments } = await earlierForReview(review());
    expect(unfilteredComments.map(({ id }) => id)).toEqual(["a0", "a1", "a2", "o0", "o1"]);
  });
});
