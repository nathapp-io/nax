/**
 * US-009 — the `/` menu's prompt rows: one listing per attached server, asked when the chat
 * opens, one server at a time, and kept for the mount's lifetime.
 *
 * The listings are promises the case settles itself, so the ordering the index promises —
 * the next server only after the previous listing settled — is asserted rather than waited
 * out, and no case sleeps.
 */
import { describe, expect, mock, test } from "bun:test";
import type { McpPromptInfo } from "@nathapp/nax-agent/mcp";
import type { ChatMcpPrompts } from "@/chat";
import { createMcpPromptIndex } from "@/tui/chat/mcp-prompt-index";

/** The workdir every listing is made against. */
const WORKDIR = "/w";
/** What a server that listed nothing answers. */
const NOTHING: readonly McpPromptInfo[] | undefined = undefined;
/** The one prompt the default listing answers. */
const REVIEW: McpPromptInfo = { name: "review", arguments: [] };
/** Enough microtask turns for the index's own loop to reach its next listing. */
const FLUSH_TICKS = 8;

type Entries = ChatMcpPrompts["entries"];
type Get = ChatMcpPrompts["get"];
type Answer = readonly McpPromptInfo[] | undefined;
type Listing = (serverId: string, workdir: string) => Promise<Answer>;

/** A settled-or-not answer the case decides the timing of. */
function deferred<T>() {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  return { promise, resolve, reject };
}

/** Let every microtask the index's sequential loop has queued run; nothing here is timer-driven. */
async function flush(): Promise<void> {
  for (let tick = 0; tick < FLUSH_TICKS; tick += 1) await Promise.resolve();
}

/** A `ChatMcpPrompts` stub: `ids` are the attached servers, and every listing call is recorded. */
function stubPrompts(ids: readonly string[], listing: Listing) {
  const entries = mock<Entries>(listing);
  const get = mock<Get>(async () => ({ ok: false, reason: "not asked" }));
  const prompts: ChatMcpPrompts = { ids, entries, get };
  return { prompts, entries, get };
}

/** An index over one server whose listing the case controls, with the screen's callback recorded. */
function oneServer(listing: Listing) {
  const stub = stubPrompts(["docs"], listing);
  const onChange = mock(() => {});
  const index = createMcpPromptIndex(stub.prompts, WORKDIR, onChange);
  return { ...stub, onChange, index };
}

describe("createMcpPromptIndex", () => {
  test("AC-1 lists the one attached server at creation", () => {
    const answer = deferred<Answer>();
    const { entries } = oneServer(() => answer.promise);

    expect(entries.mock.calls).toEqual([["docs", WORKDIR]]);
  });

  test("AC-2 lists the second server only after the first listing settles", async () => {
    const docs = deferred<Answer>();
    const tickets = deferred<Answer>();
    const stub = stubPrompts(["docs", "tickets"], (serverId) => (serverId === "docs" ? docs.promise : tickets.promise));

    createMcpPromptIndex(stub.prompts, WORKDIR, () => {});
    expect(stub.entries.mock.calls).toEqual([["docs", WORKDIR]]);

    docs.resolve([]);
    await flush();

    expect(stub.entries.mock.calls).toEqual([
      ["docs", WORKDIR],
      ["tickets", WORKDIR],
    ]);
  });

  test("AC-3 rows() is empty before the listing settles", () => {
    const answer = deferred<Answer>();
    const { index } = oneServer(() => answer.promise);

    expect(index.rows()).toEqual([]);
  });

  test("AC-4 keeps the prompt a settled listing answered, named by its server", async () => {
    const answer = deferred<Answer>();
    const { index } = oneServer(() => answer.promise);

    answer.resolve([{ name: "review", arguments: [] }]);
    await flush();

    expect(index.rows()).toEqual([{ serverId: "docs", prompt: { name: "review", arguments: [] } }]);
  });

  test("AC-5 tells the screen once, when a listing answered a list", async () => {
    const answer = deferred<Answer>();
    const { onChange, index } = oneServer(() => answer.promise);

    answer.resolve([REVIEW]);
    await flush();

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(index.rows()).toHaveLength(1);
  });

  test("a list that answered no prompts is still an answer the screen hears about", async () => {
    const answer = deferred<Answer>();
    const { onChange, index } = oneServer(() => answer.promise);

    answer.resolve([]);
    await flush();

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(index.rows()).toEqual([]);
  });

  test("AC-6 stays silent when the listing answers undefined", async () => {
    const answer = deferred<Answer>();
    const { onChange } = oneServer(() => answer.promise);

    answer.resolve(NOTHING);
    await flush();

    expect(onChange).not.toHaveBeenCalled();
  });

  test("AC-7 keeps no rows when the listing rejects", async () => {
    const answer = deferred<Answer>();
    const { index } = oneServer(() => answer.promise);

    answer.reject(new Error("connect failed"));
    await flush();

    expect(index.rows()).toEqual([]);
  });

  test("AC-8 rows() is empty when the chat attached no servers", () => {
    const index = createMcpPromptIndex(undefined, WORKDIR, () => {});

    expect(index.rows()).toEqual([]);
    expect(() => index.dispose()).not.toThrow();
  });

  test("AC-9 a disposed index keeps no rows, tells nobody, and lists no further server", async () => {
    const docs = deferred<Answer>();
    const stub = stubPrompts(["docs", "tickets"], () => docs.promise);
    const onChange = mock(() => {});
    const index = createMcpPromptIndex(stub.prompts, WORKDIR, onChange);

    index.dispose();
    docs.resolve([REVIEW]);
    await flush();

    expect(onChange).not.toHaveBeenCalled();
    expect(index.rows()).toEqual([]);
    expect(stub.entries.mock.calls).toEqual([["docs", WORKDIR]]);
  });

  /**
   * A server may list more prompts than one call can take arguments: spreading them into `push`
   * raises a RangeError (Bun's ceiling is around 650 000 arguments), which rejected the whole
   * sequential listing and cost every later server its rows. One shared prompt keeps the fixture
   * cheap — the index is what allocates per row.
   */
  test("keeps a listing too large to spread, and still asks the next server", async () => {
    const LARGE = 700_000;
    const shared: McpPromptInfo = { name: "review", arguments: [] };
    const many: readonly McpPromptInfo[] = new Array<McpPromptInfo>(LARGE).fill(shared);
    const stub = stubPrompts(["docs", "tickets"], async (serverId) =>
      serverId === "docs" ? many : [{ name: "open", arguments: [] }],
    );
    const index = createMcpPromptIndex(stub.prompts, WORKDIR, () => {});

    await flush();

    expect(index.rows()).toHaveLength(LARGE + 1);
    expect(index.rows()[LARGE - 1]).toEqual({ serverId: "docs", prompt: shared });
    expect(index.rows()[LARGE]).toEqual({ serverId: "tickets", prompt: { name: "open", arguments: [] } });
    expect(stub.entries.mock.calls).toEqual([
      ["docs", WORKDIR],
      ["tickets", WORKDIR],
    ]);
  });

  test("keeps the server order and each server's own prompt order", async () => {
    const stub = stubPrompts(["docs", "tickets"], async (serverId) =>
      serverId === "docs"
        ? [
            { name: "review", arguments: [] },
            { name: "summarise", arguments: [] },
          ]
        : [{ name: "open", arguments: [] }],
    );

    const index = createMcpPromptIndex(stub.prompts, WORKDIR, () => {});
    await flush();

    expect(index.rows().map((row) => `${row.serverId}:${row.prompt.name}`)).toEqual([
      "docs:review",
      "docs:summarise",
      "tickets:open",
    ]);
  });
});
