/**
 * US-003: `@server:uri` tokens resolved through `where.resources`, in typed order and mixed
 * with file mentions, with dedup, the verbatim retry, the rejection guard and the total cap.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { McpServerCallResult } from "@nathapp/nax-agent/mcp";
import { withTempDir } from "@test/helpers";
import {
  _mentionExpandDeps,
  expandChatMentions,
  MENTION_FILE_MAX_CHARS,
  type MentionWhere,
  parseMentionMessage,
} from "@/chat";
import type { ChatMcpResources } from "@/chat/chat-mcp";

/** One call the stub's `read` received, in order. */
interface ReadCall {
  readonly serverId: string;
  readonly workdir: string;
  readonly uri: string;
  readonly maxBytes: number;
}

type Reply = (uri: string) => Promise<McpServerCallResult>;

/** The answer every AC gets unless it says otherwise: two lines, nothing truncated. */
const TWO_LINES: McpServerCallResult = { content: "line one\nline two\n", isError: false, bytesPreTruncation: 18 };
/** The prefix of a server's own error text, worded as the record's note carries it. */
const NOT_ATTACHED = "not attached: ";

/** A resource answer with the byte count a server would report for that content. */
function answer(content: string, overrides: Partial<McpServerCallResult> = {}): McpServerCallResult {
  return { content, isError: false, bytesPreTruncation: Buffer.byteLength(content, "utf8"), ...overrides };
}

/** A `read` that always answers the same way. */
function always(reply: McpServerCallResult): Reply {
  return async () => reply;
}

/**
 * A `ChatMcpResources` stub: `ids` is the set of attached servers, `reply` answers per uri, and
 * every call is recorded in typed order so a test can assert both the answer and the traffic.
 */
function stubResources(
  reply: Reply,
  ids: readonly string[] = ["docs"],
): {
  readonly resources: ChatMcpResources;
  readonly calls: ReadCall[];
} {
  const calls: ReadCall[] = [];
  const resources: ChatMcpResources = {
    ids,
    entries: async () => undefined,
    async read(serverId, workdir, uri, maxBytes) {
      calls.push({ serverId, workdir, uri, maxBytes });
      return reply(uri);
    },
  };
  return { resources, calls };
}

/** Where a mention is resolved: `root` is both the cwd and the repo boundary. */
function where(root: string, resources?: ChatMcpResources): MentionWhere {
  return { cwd: root, repoRoot: root, ...(resources === undefined ? {} : { resources }) };
}

describe("expandChatMentions — a resource mention resolves through the attached server", () => {
  test("AC-1 reads the server's resource once with the uri and the per-mention byte cap", async () => {
    await withTempDir(async (root) => {
      const { resources, calls } = stubResources(always(TWO_LINES));
      await expandChatMentions("see @docs:mem://a now", where(root, resources));
      expect(calls).toEqual([{ serverId: "docs", workdir: root, uri: "mem://a", maxBytes: MENTION_FILE_MAX_CHARS }]);
    });
  });

  test("AC-2 returns one attached record carrying the content and its line count", async () => {
    await withTempDir(async (root) => {
      const { resources } = stubResources(always(TWO_LINES));
      const result = await expandChatMentions("see @docs:mem://a now", where(root, resources));
      expect(result.records).toEqual([
        { path: "docs:mem://a", status: "attached", note: "2 lines", body: "line one\nline two\n" },
      ]);
    });
  });

  test("AC-3 the message parses back to the typed text and the same record", async () => {
    await withTempDir(async (root) => {
      const { resources } = stubResources(always(TWO_LINES));
      const result = await expandChatMentions("see @docs:mem://a now", where(root, resources));
      expect(parseMentionMessage(result.message)).toEqual({
        text: "see @docs:mem://a now",
        records: [{ path: "docs:mem://a", status: "attached", note: "2 lines", body: "line one\nline two\n" }],
      });
    });
  });

  test("AC-4 a body shorter than the server's byte count is cut, saying how much of how much", async () => {
    await withTempDir(async (root) => {
      const { resources } = stubResources(always({ content: "abc", isError: false, bytesPreTruncation: 5000 }));
      const result = await expandChatMentions("@docs:mem://a", where(root, resources));
      const record = result.records[0];
      expect(record?.status).toBe("cut");
      expect(record?.note).toBe("first 3 of 5000 bytes");
      expect(record?.body).toBe("abc");
    });
  });

  test("AC-5 an error answer is refused with the server's first line as the reason", async () => {
    await withTempDir(async (root) => {
      const failure = answer("MCP resource read mem://a failed: not found\nsecond line", { isError: true });
      const { resources } = stubResources(always(failure));
      const result = await expandChatMentions("@docs:mem://a", where(root, resources));
      expect(result.records).toEqual([
        {
          path: "docs:mem://a",
          status: "refused",
          note: "not attached: MCP resource read mem://a failed: not found",
          body: "",
        },
      ]);
    });
  });

  test("AC-6 the reason is cut to 200 characters", async () => {
    await withTempDir(async (root) => {
      const { resources } = stubResources(always(answer("x".repeat(500), { isError: true })));
      const result = await expandChatMentions("@docs:mem://a", where(root, resources));
      expect(result.records[0]?.note).toBe(`not attached: ${"x".repeat(200)}`);
      expect(result.records[0]?.note).toHaveLength(NOT_ATTACHED.length + 200);
    });
  });

  test("AC-7 a read that rejects is refused with its message, the expander never rejecting", async () => {
    await withTempDir(async (root) => {
      const { resources } = stubResources(async () => {
        throw new Error("boom");
      });
      const result = await expandChatMentions("@docs:mem://a", where(root, resources));
      expect(result.records).toEqual([
        { path: "docs:mem://a", status: "refused", note: "not attached: boom", body: "" },
      ]);
    });
  });

  test("AC-8 a rejected read does not stop the following resource mention", async () => {
    await withTempDir(async (root) => {
      const { resources, calls } = stubResources(async (uri) => {
        if (uri === "mem://a") throw new Error("boom");
        return TWO_LINES;
      });
      const result = await expandChatMentions("@docs:mem://a @docs:mem://b", where(root, resources));
      expect(result.records.map((record) => [record.path, record.status, record.note])).toEqual([
        ["docs:mem://a", "refused", "not attached: boom"],
        ["docs:mem://b", "attached", "2 lines"],
      ]);
      expect(calls.map((call) => call.uri)).toEqual(["mem://a", "mem://b"]);
    });
  });

  test("AC-18 an error answer with no text says no reason was given", async () => {
    await withTempDir(async (root) => {
      const { resources } = stubResources(always(answer("", { isError: true })));
      const result = await expandChatMentions("@docs:mem://a", where(root, resources));
      expect(result.records[0]?.note).toBe("not attached: no reason given");
    });
  });
});

describe("expandChatMentions — which tokens are resource mentions", () => {
  test("AC-9 a server id the chat did not attach sends no read", async () => {
    await withTempDir(async (root) => {
      const { resources, calls } = stubResources(always(TWO_LINES));
      await expandChatMentions("@other:mem://a", where(root, resources));
      expect(calls).toEqual([]);
      // The control: the same stub does answer an attached server's token, so "no call" above is
      // the id failing to match, not the resource branch being absent.
      await expandChatMentions("@docs:mem://a", where(root, resources));
      expect(calls.map((call) => call.serverId)).toEqual(["docs"]);
    });
  });

  test("AC-10 a server id the chat did not attach resolves no record", async () => {
    await withTempDir(async (root) => {
      const { resources } = stubResources(always(TWO_LINES));
      const result = await expandChatMentions("@other:mem://a", where(root, resources));
      expect(result.records).toEqual([]);
      // The control: an attached server's token does resolve one.
      const control = await expandChatMentions("@docs:mem://a", where(root, resources));
      expect(control.records.map((record) => record.path)).toEqual(["docs:mem://a"]);
    });
  });

  test("AC-11 without resources the token stays plain text", async () => {
    await withTempDir(async (root) => {
      const text = "@docs:mem://a";
      const result = await expandChatMentions(text, where(root));
      expect(result.records).toEqual([]);
      expect(result.message).toBe(text);
      // The control: the same token with `resources` present does resolve, so the absence is the
      // optional field's, not the grammar's.
      const { resources, calls } = stubResources(always(TWO_LINES));
      await expandChatMentions(text, where(root, resources));
      expect(calls).toHaveLength(1);
    });
  });

  test("AC-12 a repeated token adds one record from one read", async () => {
    await withTempDir(async (root) => {
      const { resources, calls } = stubResources(always(TWO_LINES));
      const result = await expandChatMentions("@docs:mem://a and @docs:mem://a", where(root, resources));
      expect(calls).toHaveLength(1);
      expect(result.records).toHaveLength(1);
    });
  });

  test("AC-20 a token whose uri is empty is not a resource mention", async () => {
    await withTempDir(async (root) => {
      const { resources, calls } = stubResources(always(TWO_LINES));
      const result = await expandChatMentions("@docs:", where(root, resources));
      expect(calls).toEqual([]);
      expect(result.records).toEqual([]);
      // The control: the id matches, so the empty uri is what keeps the token out of the branch.
      await expandChatMentions("@docs:mem://a", where(root, resources));
      expect(calls).toHaveLength(1);
    });
  });

  test("AC-21 a uri that is empty after stripping is resolved as a file mention", async () => {
    await withTempDir(async (root) => {
      const { resources, calls } = stubResources(always(TWO_LINES));
      const result = await expandChatMentions("@docs:.", where(root, resources));
      expect(calls).toEqual([]);
      expect(result.records).toEqual([]);
      // The control: the same server id does read a token whose uri survives stripping.
      await expandChatMentions("@docs:mem://a", where(root, resources));
      expect(calls).toHaveLength(1);
    });
  });
});

describe("expandChatMentions — trailing punctuation and the verbatim retry", () => {
  test("AC-13 an unquoted uri loses the sentence's full stop before the read", async () => {
    await withTempDir(async (root) => {
      const { resources, calls } = stubResources(always(TWO_LINES));
      await expandChatMentions("read @docs:mem://a.", where(root, resources));
      expect(calls.map((call) => call.uri)).toEqual(["mem://a"]);
    });
  });

  test("AC-14 the record's path carries the stripped uri", async () => {
    await withTempDir(async (root) => {
      const { resources } = stubResources(always(TWO_LINES));
      const result = await expandChatMentions("read @docs:mem://a.", where(root, resources));
      expect(result.records.map((record) => record.path)).toEqual(["docs:mem://a"]);
    });
  });

  test("AC-15 a failed stripped read is retried once with the uri as typed", async () => {
    await withTempDir(async (root) => {
      const { resources, calls } = stubResources(async (uri) =>
        uri === "wiki://Foo_(bar" ? answer("no such resource", { isError: true }) : answer("page"),
      );
      await expandChatMentions("@docs:wiki://Foo_(bar)", where(root, resources));
      expect(calls.map((call) => call.uri)).toEqual(["wiki://Foo_(bar", "wiki://Foo_(bar)"]);
    });
  });

  test("AC-16 the record comes from the successful verbatim read, path and all", async () => {
    await withTempDir(async (root) => {
      const { resources } = stubResources(async (uri) =>
        uri === "wiki://Foo_(bar" ? answer("no such resource", { isError: true }) : answer("page"),
      );
      const result = await expandChatMentions("@docs:wiki://Foo_(bar)", where(root, resources));
      expect(result.records).toEqual([
        { path: "docs:wiki://Foo_(bar)", status: "attached", note: "1 lines", body: "page" },
      ]);
    });
  });

  test("AC-17 a verbatim read that also fails leaves the stripped answer's refusal", async () => {
    await withTempDir(async (root) => {
      const { resources, calls } = stubResources(async (uri) =>
        answer(uri === "mem://x" ? "first failure" : "second failure", { isError: true }),
      );
      const result = await expandChatMentions("@docs:mem://x)", where(root, resources));
      expect(calls.map((call) => call.uri)).toEqual(["mem://x", "mem://x)"]);
      expect(result.records).toEqual([
        { path: "docs:mem://x", status: "refused", note: "not attached: first failure", body: "" },
      ]);
    });
  });

  test("AC-19 a quoted uri is used verbatim, punctuation and all", async () => {
    await withTempDir(async (root) => {
      const { resources, calls } = stubResources(always(TWO_LINES));
      await expandChatMentions('@"docs:mem://a b."', where(root, resources));
      expect(calls.map((call) => call.uri)).toEqual(["mem://a b."]);
    });
  });
});

describe("expandChatMentions — file and resource mentions in one message", () => {
  test("AC-22 a file mention and a resource mention keep their typed order", async () => {
    await withTempDir(async (root) => {
      const init = await _mentionExpandDeps.git(["-c", "init.templateDir=", "init", "-q"], root);
      expect(init.exitCode).toBe(0);
      await Bun.write(join(root, "a.txt"), "x\ny\n");
      await _mentionExpandDeps.git(["add", "a.txt"], root);
      const { resources } = stubResources(always(TWO_LINES));
      const result = await expandChatMentions("@a.txt @docs:mem://a", where(root, resources));
      expect(result.records).toEqual([
        { path: "a.txt", status: "attached", note: "2 lines", body: "x\ny\n" },
        { path: "docs:mem://a", status: "attached", note: "2 lines", body: "line one\nline two\n" },
      ]);
    });
  });

  test("AC-23 the message total cap applies to resource bodies too", async () => {
    await withTempDir(async (root) => {
      const body = "x".repeat(300_000);
      const { resources } = stubResources(always({ content: body, isError: false, bytesPreTruncation: 300_000 }));
      const result = await expandChatMentions("@docs:mem://a @docs:mem://b", where(root, resources));
      expect(result.records.map((record) => [record.status, record.note])).toEqual([
        ["attached", "1 lines"],
        ["path-only", "path only: message too large"],
      ]);
      expect(result.records[1]?.body).toBe("");
    });
  });
});
