/**
 * US-004: the composite mention index — the file list the picker already had, plus one row per
 * resource an attached MCP server lists.
 *
 * The listings are started when the index is created and never awaited by `get()`: the picker
 * asks once, when it opens, so a listing that settled by then is drawn and one that has not is
 * drawn the next time it opens. Every pending answer here is a promise the case settles itself,
 * which is what proves the start-on-create, the serial server progression and the one-in-flight
 * retry without a sleep anywhere.
 */
import { describe, expect, mock, test } from "bun:test";
import type { McpResourceList } from "@nathapp/nax-agent/mcp";
import { createMentionResourceIndex, type MentionFileIndex, type MentionFileList, type MentionFileRow } from "@/chat";
import type { ChatMcpResources } from "@/chat/chat-mcp";

/** One server's listing, as `ChatMcpResources.entries` answers it. */
type Entries = McpResourceList["resources"];

/** The file list every AC builds its index over, unless the AC says otherwise. */
const FILE_ROWS: readonly MentionFileRow[] = [{ path: "a.txt", folder: false }];
const FILE_LIST: MentionFileList = { git: true, rows: FILE_ROWS };
/** One listed resource: a uri and the name the server calls it by. */
const RESOURCE_A: Entries = [{ uri: "mem://a", name: "a" }];
/** A resource row's path: the server id, then the uri, exactly as the mention grammar reads them. */
const DOCS_ROW: MentionFileRow = { path: "docs:mem://a", folder: false };
/** How many microtask hops the listing pump may need before a settled answer reaches get(). */
const FLUSH_TICKS = 12;

/** A promise the case settles itself, so a request can be held in flight. */
interface Pending<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function pending<T>(): Pending<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  return { promise, resolve: (value) => resolve(value), reject: (error) => reject(error) };
}

/** Let every promise the index chained run: each hop is a microtask, never a timer. */
async function settled(): Promise<void> {
  for (let tick = 0; tick < FLUSH_TICKS; tick += 1) await Promise.resolve();
}

/** The picker's file index as a script, counting its own calls. */
function stubFiles(answer: () => Promise<MentionFileList> = () => Promise.resolve(FILE_LIST)): {
  readonly index: MentionFileIndex;
  readonly get: ReturnType<typeof mock>;
} {
  const get = mock(answer);
  return { index: { get }, get };
}

/** A `ChatMcpResources` stub: `answer` decides each listing, and every call is recorded in order. */
function stubResources(
  ids: readonly string[],
  answer: (serverId: string, call: number) => Promise<Entries | undefined> = async () => undefined,
): {
  readonly resources: ChatMcpResources;
  readonly entries: ReturnType<typeof mock>;
} {
  const calls: [string, string][] = [];
  const entries = mock(async (serverId: string, workdir: string) => {
    calls.push([serverId, workdir]);
    return answer(serverId, calls.filter(([id]) => id === serverId).length);
  });
  const resources: ChatMcpResources = {
    ids,
    entries,
    read: async () => ({ content: "", isError: true, bytesPreTruncation: 0 }),
  };
  return { resources, entries };
}

describe("createMentionResourceIndex — the listings start with the index", () => {
  test("AC-1 creating the index lists the attached server before anything calls get()", () => {
    const files = stubFiles();
    const listing = pending<Entries | undefined>();
    const { resources, entries } = stubResources(["docs"], () => listing.promise);

    createMentionResourceIndex(files.index, resources, "/w");

    expect(entries).toHaveBeenCalledTimes(1);
    expect(entries).toHaveBeenCalledWith("docs", "/w");
    expect(files.get).not.toHaveBeenCalled();
  });

  test("AC-2 with two servers the second one is not listed until the first listing settles", () => {
    const docs = pending<Entries | undefined>();
    const { resources, entries } = stubResources(["docs", "tickets"], (id) =>
      id === "docs" ? docs.promise : Promise.resolve([]),
    );

    createMentionResourceIndex(stubFiles().index, resources, "/w");

    expect(entries.mock.calls).toEqual([["docs", "/w"]]);
  });

  test("AC-3 the second server is listed once, after the first listing settled", async () => {
    const docs = pending<Entries | undefined>();
    const { resources, entries } = stubResources(["docs", "tickets"], (id) =>
      id === "docs" ? docs.promise : Promise.resolve([]),
    );

    createMentionResourceIndex(stubFiles().index, resources, "/w");
    docs.resolve(RESOURCE_A);
    await settled();

    expect(entries.mock.calls).toEqual([
      ["docs", "/w"],
      ["tickets", "/w"],
    ]);
  });
});

describe("createMentionResourceIndex — get() never waits for a listing", () => {
  test("AC-4 while the listing is in flight get() resolves the file rows alone", async () => {
    const listing = pending<Entries | undefined>();
    const { resources, entries } = stubResources(["docs"], () => listing.promise);
    const index = createMentionResourceIndex(stubFiles().index, resources, "/w");

    expect(await index.get()).toEqual({ git: true, rows: FILE_ROWS });
    // The in-flight listing is still the only request: get() did not ask a second time.
    expect(entries).toHaveBeenCalledTimes(1);
  });

  test("AC-5 a settled listing's rows follow the file rows", async () => {
    const listing = pending<Entries | undefined>();
    const { resources } = stubResources(["docs"], () => listing.promise);
    const index = createMentionResourceIndex(stubFiles().index, resources, "/w");

    listing.resolve(RESOURCE_A);
    await settled();

    expect(await index.get()).toEqual({ git: true, rows: [...FILE_ROWS, DOCS_ROW] });
  });

  test("AC-6 a listed server is never asked again", async () => {
    const listing = pending<Entries | undefined>();
    const { resources, entries } = stubResources(["docs"], () => listing.promise);
    const index = createMentionResourceIndex(stubFiles().index, resources, "/w");

    listing.resolve(RESOURCE_A);
    await settled();
    await index.get();
    await index.get();
    await index.get();
    await index.get();

    expect(entries).toHaveBeenCalledTimes(1);
  });
});

describe("createMentionResourceIndex — a listing that produced nothing is asked again", () => {
  test("AC-7 an absent listing adds no resource row", async () => {
    const listing = pending<Entries | undefined>();
    const { resources } = stubResources(["docs"], () => listing.promise);
    const index = createMentionResourceIndex(stubFiles().index, resources, "/w");

    listing.resolve(undefined);
    await settled();

    expect(await index.get()).toEqual({ git: true, rows: FILE_ROWS });
  });

  test("AC-8 an absent listing is asked for again on the next get()", async () => {
    const first = pending<Entries | undefined>();
    const second = pending<Entries | undefined>();
    const { resources, entries } = stubResources(["docs"], (_id, call) =>
      call === 1 ? first.promise : second.promise,
    );
    const index = createMentionResourceIndex(stubFiles().index, resources, "/w");

    first.resolve(undefined);
    await settled();
    await index.get();

    expect(entries).toHaveBeenCalledTimes(2);
  });

  test("AC-9 a listing that rejects leaves get() resolving the file rows", async () => {
    const listing = pending<Entries | undefined>();
    const { resources } = stubResources(["docs"], () => listing.promise);
    const index = createMentionResourceIndex(stubFiles().index, resources, "/w");

    listing.reject(new Error("connect failed"));
    await settled();

    expect(await index.get()).toEqual({ git: true, rows: FILE_ROWS });
  });

  test("AC-10 that rejection is asked for again on the next get()", async () => {
    const first = pending<Entries | undefined>();
    const second = pending<Entries | undefined>();
    const { resources, entries } = stubResources(["docs"], (_id, call) =>
      call === 1 ? first.promise : second.promise,
    );
    const index = createMentionResourceIndex(stubFiles().index, resources, "/w");

    first.reject(new Error("connect failed"));
    await settled();
    await index.get();

    expect(entries).toHaveBeenCalledTimes(2);
  });

  test("AC-11 two get() calls before the retry settles make exactly one further listing call", async () => {
    const first = pending<Entries | undefined>();
    const retry = pending<Entries | undefined>();
    const { resources, entries } = stubResources(["docs"], (_id, call) => (call === 1 ? first.promise : retry.promise));
    const index = createMentionResourceIndex(stubFiles().index, resources, "/w");

    first.resolve(undefined);
    await settled();
    await Promise.all([index.get(), index.get()]);

    expect(entries).toHaveBeenCalledTimes(2);
  });
});

describe("createMentionResourceIndex — the rows it offers", () => {
  test("AC-12 every row of the first server precedes the second server's, each in its own order", async () => {
    const { resources } = stubResources(["docs", "tickets"], async (serverId) =>
      serverId === "docs"
        ? [
            { uri: "mem://a", name: "a" },
            { uri: "mem://b", name: "b" },
          ]
        : [
            { uri: "t://9", name: "nine" },
            { uri: "t://1", name: "one" },
          ],
    );
    const index = createMentionResourceIndex(stubFiles().index, resources, "/w");
    await settled();

    expect(await index.get()).toEqual({
      git: true,
      rows: [
        { path: "a.txt", folder: false },
        { path: "docs:mem://a", folder: false },
        { path: "docs:mem://b", folder: false },
        { path: "tickets:t://9", folder: false },
        { path: "tickets:t://1", folder: false },
      ],
    });
  });

  test("AC-13 with no resources the composite resolves exactly the file index's list", async () => {
    const files = stubFiles();
    const composite = createMentionResourceIndex(files.index, undefined, "/w");

    expect(await composite.get()).toBe(FILE_LIST);
  });

  test("AC-14 a file list git could not produce carries no resource row", async () => {
    const { resources } = stubResources(["docs"], async () => RESOURCE_A);
    const files = stubFiles(() => Promise.resolve({ git: false, rows: [] }));
    const composite = createMentionResourceIndex(files.index, resources, "/w");
    await settled();

    expect(await composite.get()).toEqual({ git: false, rows: [] });
  });

  test("AC-15 a file index that rejects rejects the composite with the same error", async () => {
    const failure = new Error("git exploded");
    const files = stubFiles(() => Promise.reject(failure));
    const composite = createMentionResourceIndex(files.index, stubResources(["docs"]).resources, "/w");

    await expect(composite.get()).rejects.toBe(failure);
  });
});
