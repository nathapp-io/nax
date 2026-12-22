/**
 * US-006: a bare thread resolution settles an own finding only when the bot itself or a writer
 * resolved it. GitHub lets a contributor resolve a review conversation without write access, so the
 * resolver's identity — not the resolved flag alone — is what lifts the hold.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { makeLogger } from "@test/helpers";
import { _rulingsDeps, readSettledKeys, type SettlementReadInput } from "@/bot/rulings";
import { withNaxBotMarker } from "@/forge";
import type { PrComment, PrThread } from "@/forge/pr-types";
import { renderItemIndex, renderItemOpener } from "@/workflow/item-threads";

const KEY = "f-1a2b3c4d";
const ITEM_KEY = "w-B3.12345678";
/** The bot's forge login, REST's spelling of it; a resolver login is compared to it exactly. */
const LOGIN = "nax-bot[bot]";

const original = { ..._rulingsDeps };
const access = mock(async (..._args: Parameters<typeof _rulingsDeps.hasWriteAccess>) => true);
const logger = makeLogger();

const comment = (id: string, body: string, author = LOGIN): PrComment => ({
  id,
  kind: "thread",
  author,
  authorId: 7,
  body,
  createdAt: "2026-01-01T00:00:00Z",
});

interface ResolverOptions {
  /** What the forge reports as the resolver's login; omitted when it reports none (`resolvedBy: null`). */
  readonly resolvedBy?: string;
  /** GitLab only: the resolver's user id, which the member lookup needs. */
  readonly resolvedById?: number;
}

/** The bot's own resolved f- finding thread, with no ruling and the forge's resolver recorded. */
function findingThread({ resolvedBy, resolvedById }: ResolverOptions = {}): PrThread {
  return {
    id: "finding-thread",
    replyTo: "1",
    resolved: true,
    outdated: false,
    ...(resolvedBy === undefined ? {} : { resolvedBy }),
    ...(resolvedById === undefined ? {} : { resolvedById }),
    comments: [comment("1", withNaxBotMarker("leaks the token", KEY))],
  };
}

/** An indexed own item thread with one reply from a writer. */
function itemThread(): PrThread {
  return {
    id: "item-thread",
    replyTo: "1",
    resolved: false,
    outdated: false,
    comments: [
      comment("1", withNaxBotMarker(renderItemOpener({ id: "B3", kind: "finding", issue: "x" }), ITEM_KEY)),
      comment("2", "confirm", "alice"),
    ],
  };
}

const indexComment = (): PrComment =>
  comment("index", withNaxBotMarker(renderItemIndex({ keys: [ITEM_KEY] }), "w-index"));

function input(threads: readonly PrThread[], comments: readonly PrComment[] = []): SettlementReadInput {
  return {
    ref: { forge: "github", host: "github.com", repo: "org/repo", number: 1 },
    login: LOGIN,
    threads,
    comments,
    deps: { run: async () => ({ exitCode: 0, stdout: "", stderr: "" }), readText: async () => null },
    cwd: "/checkout",
  };
}

beforeEach(() => {
  access.mockClear();
  access.mockImplementation(async () => true);
  logger.reset();
  Object.assign(_rulingsDeps, { hasWriteAccess: access, getLogger: () => logger });
});
afterEach(() => Object.assign(_rulingsDeps, original));

describe("readSettledKeys resolver authorization", () => {
  test("US-006 AC-5 the bot's own resolution settles its finding with no permission lookup", async () => {
    const settled = await readSettledKeys(input([findingThread({ resolvedBy: LOGIN })]));
    expect(settled).toEqual(new Set([KEY]));
    expect(access).not.toHaveBeenCalled();
  });

  // The bot's own resolution is trusted without a writer lookup: a bot login need not be a collaborator
  // the forge can answer a permission query for.
  test("the bot's own resolution settles even when the writer check would refuse it", async () => {
    access.mockImplementation(async () => false);
    expect(await readSettledKeys(input([findingThread({ resolvedBy: LOGIN })]))).toEqual(new Set([KEY]));
    expect(access).not.toHaveBeenCalled();
  });

  // GitHub reports the bot as `nax-bot[bot]` in REST and as `nax-bot` to GraphQL, so normalising the
  // suffix would match an account of the same name that merely looks like the bot.
  test("US-006 AC-6 a resolver login that only resembles the bot is a different account", async () => {
    access.mockImplementation(async (...args) => args[1].login !== "nax-bot");
    const settled = await readSettledKeys(input([findingThread({ resolvedBy: "nax-bot" })]));
    expect(settled).toEqual(new Set());
    expect(access.mock.calls[0]?.[1]).toEqual({ login: "nax-bot", id: undefined });
  });

  test("US-006 AC-7 a writer's resolution settles the finding", async () => {
    const settled = await readSettledKeys(input([findingThread({ resolvedBy: "alice" })]));
    expect(settled).toEqual(new Set([KEY]));
    expect(access).toHaveBeenCalledTimes(1);
    expect(access.mock.calls[0]?.[1]).toEqual({ login: "alice", id: undefined });
  });

  test("checks distinct resolvers concurrently but returns keys in thread order", async () => {
    const started: string[] = [];
    const finished: string[] = [];
    access.mockImplementation(async (_ref, { login }) => {
      started.push(login);
      if (login === "alice") await Promise.resolve();
      finished.push(login);
      return true;
    });
    const second = {
      ...findingThread({ resolvedBy: "bob" }),
      id: "second",
      comments: [comment("2", withNaxBotMarker("another finding", "f-second"))],
    };
    const settled = await readSettledKeys(input([findingThread({ resolvedBy: "alice" }), second]));
    expect(started).toEqual(["alice", "bob"]);
    expect(finished).toEqual(["bob", "alice"]);
    expect([...settled]).toEqual([KEY, "f-second"]);
  });

  test("US-006 AC-8 a non-writer's resolution settles nothing", async () => {
    access.mockImplementation(async () => false);
    expect(await readSettledKeys(input([findingThread({ resolvedBy: "mallory" })]))).toEqual(new Set());
  });

  test("US-006 AC-9 a thread with no recorded resolver settles nothing and asks no permission", async () => {
    expect(await readSettledKeys(input([findingThread()]))).toEqual(new Set());
    expect(access).not.toHaveBeenCalled();
  });

  test("US-006 AC-10 a writer check that rejects settles nothing and warns", async () => {
    access.mockImplementation(async () => {
      throw new Error("permission unavailable");
    });
    expect(await readSettledKeys(input([findingThread({ resolvedBy: "alice" })]))).toEqual(new Set());
    expect(logger.warn).toHaveBeenCalledWith(
      "bot-rulings",
      "[bot-rulings] Could not check ruling permission",
      expect.objectContaining({ login: "alice", error: "permission unavailable" }),
    );
  });

  test("the GitLab resolver's user id reaches the writer check", async () => {
    await readSettledKeys(input([findingThread({ resolvedBy: "alice", resolvedById: 7 })]));
    expect(access.mock.calls[0]?.[1]).toEqual({ login: "alice", id: 7 });
  });

  test("a reply author and a resolver of the same login share one permission lookup", async () => {
    const settled = await readSettledKeys(
      input([itemThread(), findingThread({ resolvedBy: "alice" })], [indexComment()]),
    );
    expect(settled).toEqual(new Set([KEY]));
    expect(access).toHaveBeenCalledTimes(1);
  });
});
