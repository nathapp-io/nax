/**
 * US-006 — `expandMcpMentions` on the public `@nathapp/nax-agent/mcp` entry: the token loop over
 * US-003's grammar, the resource branch through US-004's access handle, the optional `other` hook
 * for whatever a host resolves itself, and the ONE budget both branches charge against.
 *
 * Everything enters through the public entry, with the resource handle and the hook as spies: what
 * this story adds is the expander (dedup, the verbatim retry, the rejection guard, the shared total
 * cap and the refusal wording), not the grammar or the gates, which their own suites pin. The
 * expander never rejects — a rejection on either branch becomes a `refused` record and the
 * remaining tokens are still expanded.
 */
import { describe, expect, test } from "bun:test";
import {
  expandMcpMentions,
  formatMentionMessage,
  type McpResourceAccess,
  type McpServerCallResult,
  type MentionRecord,
  type MentionTokenHook,
} from "@nathapp/nax-agent/mcp";

const WORKDIR = "/w";
const DOCS = "docs";
/** The uri every AC mentions unless it says otherwise. */
const URI = "mem://a";
/** What the default read answers: "hello", nothing truncated, five bytes before the slice. */
const HELLO: McpServerCallResult = { content: "hello", isError: false, bytesPreTruncation: 5 };
/** The per-mention byte cap a read is asked for: a character is at least one byte. */
const MAX_BYTES = 100_000;
/** The prefix every refusal note opens with, whichever branch produced it. */
const NOT_ATTACHED = "not attached: ";
const PATH_ONLY_MESSAGE_TOO_LARGE = "path only: message too large";

type Reply = (uri: string) => Promise<McpServerCallResult>;

/** One call the stub's `read` received, in typed order. */
interface ReadCall {
  readonly serverId: string;
  readonly workdir: string;
  readonly uri: string;
  readonly maxBytes: number;
}

/** A resource answer with the byte count a server would report for that content. */
function answer(content: string, overrides: Partial<McpServerCallResult> = {}): McpServerCallResult {
  return { content, isError: false, bytesPreTruncation: Buffer.byteLength(content, "utf8"), ...overrides };
}

/** A `read` that always answers the same way. */
function always(reply: McpServerCallResult): Reply {
  return async () => reply;
}

/**
 * A `McpResourceAccess` stub: `ids` is the set of attached servers, `reply` answers per uri, and
 * every read is recorded in typed order so a test can assert the traffic as well as the answer.
 */
function stubResources(
  reply: Reply,
  ids: readonly string[] = [DOCS],
): { readonly resources: McpResourceAccess; readonly calls: ReadCall[] } {
  const calls: ReadCall[] = [];
  const resources: McpResourceAccess = {
    ids,
    entries: async () => undefined,
    async read(serverId, workdir, uri, maxBytes) {
      calls.push({ serverId, workdir, uri, maxBytes });
      return reply(uri);
    },
  };
  return { resources, calls };
}

/** An attached record for `path`, its body charged by whoever holds the budget. */
function attached(path: string, body: string): MentionRecord {
  return { path, status: "attached", note: "1 lines", body };
}

describe("expandMcpMentions — a resource mention resolves through the attached server", () => {
  test("AC-1 resolves one attached record whose path is the server-qualified uri", async () => {
    const { resources } = stubResources(always(HELLO));

    const result = await expandMcpMentions(`see @${DOCS}:${URI}`, { workdir: WORKDIR, resources });

    expect(result.records).toEqual([{ path: `${DOCS}:${URI}`, status: "attached", note: "1 lines", body: "hello" }]);
  });

  test("AC-2 resolves the message the typed text and its own records format to", async () => {
    const { resources } = stubResources(always(HELLO));
    const text = `see @${DOCS}:${URI}`;

    const result = await expandMcpMentions(text, { workdir: WORKDIR, resources });

    // Non-vacuous: with no records, formatMentionMessage returns the text unchanged.
    expect(result.records).toHaveLength(1);
    expect(result.message).toBe(formatMentionMessage(text, result.records));
  });

  test("AC-3 reads the server with the workdir, the stripped uri and the per-mention byte cap", async () => {
    const { resources, calls } = stubResources(always(HELLO));

    await expandMcpMentions(`see @${DOCS}:${URI}`, { workdir: WORKDIR, resources });

    expect(calls).toEqual([{ serverId: DOCS, workdir: WORKDIR, uri: URI, maxBytes: MAX_BYTES }]);
  });

  test("AC-4 a repeated resource token is read once", async () => {
    const { resources, calls } = stubResources(always(HELLO));

    const result = await expandMcpMentions(`@${DOCS}:${URI} @${DOCS}:${URI}`, { workdir: WORKDIR, resources });

    expect(calls).toHaveLength(1);
    expect(result.records).toHaveLength(1);
  });

  test("AC-5 a failed stripped read is retried verbatim, whose record carries the typed uri", async () => {
    const { resources, calls } = stubResources(async (uri) =>
      uri === "mem://a)." ? answer("x") : answer("no such resource", { isError: true }),
    );

    const result = await expandMcpMentions(`@${DOCS}:mem://a).`, { workdir: WORKDIR, resources });

    // The stripped uri is tried first; only the verbatim retry answers, and its record names it.
    expect(calls.map((call) => call.uri)).toEqual(["mem://a", "mem://a)."]);
    expect(result.records.map((record) => [record.path, record.status])).toEqual([[`${DOCS}:mem://a).`, "attached"]]);
  });

  test("an error answer for the typed uri is refused once, with no verbatim retry", async () => {
    const { resources, calls } = stubResources(always(answer("boom", { isError: true })));

    const result = await expandMcpMentions(`@${DOCS}:${URI}`, { workdir: WORKDIR, resources });

    // Nothing was stripped, so there is nothing to retry — a rejection is not retried either.
    expect(calls).toHaveLength(1);
    expect(result.records).toEqual([
      { path: `${DOCS}:${URI}`, status: "refused", note: `${NOT_ATTACHED}boom`, body: "" },
    ]);
  });

  test("both reads failing keeps the first refusal and the stripped path", async () => {
    const { resources, calls } = stubResources(async (uri) =>
      answer(uri === "mem://x" ? "first failure" : "second failure", { isError: true }),
    );

    const result = await expandMcpMentions(`@${DOCS}:mem://x)`, { workdir: WORKDIR, resources });

    expect(calls.map((call) => call.uri)).toEqual(["mem://x", "mem://x)"]);
    expect(result.records).toEqual([
      { path: `${DOCS}:mem://x`, status: "refused", note: `${NOT_ATTACHED}first failure`, body: "" },
    ]);
  });
});

describe("expandMcpMentions — tokens no branch resolves stay plain text", () => {
  test("AC-6 without an other hook a file-shaped token carries no record", async () => {
    const { resources } = stubResources(always(HELLO));

    const result = await expandMcpMentions("@notes.md", { workdir: WORKDIR, resources });

    expect(result).toEqual({ message: "@notes.md", records: [] });
  });

  test("AC-7 with neither resources nor other nothing is a resource mention", async () => {
    const text = `@${DOCS}:${URI}`;

    const result = await expandMcpMentions(text, { workdir: WORKDIR });

    expect(result).toEqual({ message: text, records: [] });
  });
});

describe("expandMcpMentions — the other hook resolves a non-resource token", () => {
  test("AC-8 a resource record and a hook record keep the typed order", async () => {
    const { resources } = stubResources(always(HELLO));
    const other: MentionTokenHook = async (token) =>
      token.path === "notes.md" ? attached("notes.md", "note") : undefined;

    const result = await expandMcpMentions(`@${DOCS}:${URI} @notes.md`, { workdir: WORKDIR, resources, other });

    expect(result.records.map((record) => record.path)).toEqual([`${DOCS}:${URI}`, "notes.md"]);
  });

  test("AC-9 a hook record charged past the shared total becomes path-only", async () => {
    const { resources } = stubResources(always(answer("x".repeat(300_000))));
    const other: MentionTokenHook = async (token, budget) => budget.capTotal(attached(token.path, "y".repeat(200_000)));

    const result = await expandMcpMentions(`@${DOCS}:${URI} @big.md`, { workdir: WORKDIR, resources, other });

    // The resource branch charged 300000 characters first, so the hook's 200000 no longer fits.
    expect(result.records[0]?.status).toBe("attached");
    expect(result.records[1]?.status).toBe("path-only");
    expect(result.records[1]?.path).toBe("big.md");
    expect(result.records[1]?.body).toBe("");
  });

  test("AC-10 the shared total cap's record says the message was too large", async () => {
    const { resources } = stubResources(always(answer("x".repeat(300_000))));
    const other: MentionTokenHook = async (token, budget) => budget.capTotal(attached(token.path, "y".repeat(200_000)));

    const result = await expandMcpMentions(`@${DOCS}:${URI} @big.md`, { workdir: WORKDIR, resources, other });

    expect(result.records[1]?.note).toBe(PATH_ONLY_MESSAGE_TOO_LARGE);
  });

  test("AC-11 a rejecting hook becomes a refusal for the token's path", async () => {
    const other: MentionTokenHook = async () => {
      throw new Error("nope");
    };

    const result = await expandMcpMentions("@x.md", { workdir: WORKDIR, other });

    expect(result.records).toEqual([{ path: "x.md", status: "refused", note: `${NOT_ATTACHED}nope`, body: "" }]);
  });

  test("AC-12 an image the hook adds through the budget travels in typed order", async () => {
    const image = { mimeType: "image/png", data: "AAAA" };
    const other: MentionTokenHook = async (_token, budget) => {
      budget.addImage(image);
      return undefined;
    };

    const result = await expandMcpMentions("@x.png", { workdir: WORKDIR, other });

    expect(result.images).toEqual([image]);
  });
});

describe("expandMcpMentions — the result and the refusals", () => {
  test("AC-13 a message that attached no image carries no images key", async () => {
    const { resources } = stubResources(always(HELLO));

    const result = await expandMcpMentions(`see @${DOCS}:${URI}`, { workdir: WORKDIR, resources });

    expect("images" in result).toBe(false);
  });

  test("AC-14 a rejecting resource read becomes a refusal, the expander never rejecting", async () => {
    const { resources } = stubResources(async () => {
      throw new Error("down");
    });

    const result = await expandMcpMentions(`@${DOCS}:${URI}`, { workdir: WORKDIR, resources });

    expect(result.records).toEqual([
      { path: `${DOCS}:${URI}`, status: "refused", note: `${NOT_ATTACHED}down`, body: "" },
    ]);
  });

  test("AC-15 a rejecting hook does not stop the token after it", async () => {
    const other: MentionTokenHook = async (token) => {
      if (token.path === "x.md") throw new Error("nope");
      return attached(token.path, "y");
    };

    const result = await expandMcpMentions("@x.md @y.md", { workdir: WORKDIR, other });

    expect(result.records).toEqual([
      { path: "x.md", status: "refused", note: `${NOT_ATTACHED}nope`, body: "" },
      { path: "y.md", status: "attached", note: "1 lines", body: "y" },
    ]);
  });
});
