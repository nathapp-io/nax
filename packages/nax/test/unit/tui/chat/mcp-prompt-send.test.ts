/**
 * US-007 — the screen's prepare step for `/server:prompt`. One invocation asks the server what it
 * offers (a fresh listing, never the menu's cached one), checks the name is one a person may run,
 * fills its positional arguments, sends exactly one `prompts/get`, and frames the answer as the
 * envelope a turn carries. Every refusal is a notice — the helper never sends, so a refusal costs
 * no `get` at all.
 */
import { describe, expect, mock, test } from "bun:test";
import type { ImageAttachment } from "@nathapp/nax-agent";
import type {
  McpPromptAnswer,
  McpPromptContent,
  McpPromptInfo,
  McpPromptMessage,
  McpPromptResult,
} from "@nathapp/nax-agent/mcp";
import { buildMcpPromptMessage, type ChatMcpPrompts, MENTION_TOTAL_MAX_CHARS } from "@/chat";
import { type McpPromptSendInput, type McpPromptSendResult, prepareMcpPromptSend } from "@/tui/chat/mcp-prompt-send";

/** A valid base64 PNG stand-in; the validator reads the encoding, not the magic bytes. */
const PNG = "AAAA";
/** The workdir every call is made against. */
const CWD = "/w";
/** The model the refusal note names back. */
const MODEL = "m1";

/** The default listing: a required `file` and an optional `focus`. */
const REVIEW: McpPromptInfo = {
  name: "review",
  arguments: [
    { name: "file", required: true },
    { name: "focus", required: false },
  ],
};
const LISTED: readonly McpPromptInfo[] = [REVIEW];

const RESULT: McpPromptResult = { messages: [{ role: "user", content: { type: "text", text: "Review it" } }] };
const ANSWER: McpPromptAnswer = { ok: true, result: RESULT };

type Entries = ChatMcpPrompts["entries"];
type Get = ChatMcpPrompts["get"];

/** A stub server whose two operations answer what the test says, with both calls recorded. */
function promptsAnswering(answers: { readonly entries?: Entries; readonly get?: Get } = {}) {
  const entries = mock<Entries>(answers.entries ?? (async () => LISTED));
  const get = mock<Get>(answers.get ?? (async () => ANSWER));
  const prompts: ChatMcpPrompts = { ids: ["docs"], entries, get };
  return { prompts, entries, get };
}

/** The validated default input: `/docs:review` typed with `a.ts` on a model called `m1`. */
function sendInput(overrides: Partial<McpPromptSendInput> = {}): McpPromptSendInput {
  return {
    serverId: "docs",
    prompt: "review",
    rest: " a.ts",
    prompts: promptsAnswering().prompts,
    cwd: CWD,
    model: MODEL,
    acceptsImages: async () => true,
    ...overrides,
  };
}

/** One message part, as a `prompts/get` answer carries it. */
const part = (content: McpPromptContent): McpPromptMessage => ({ role: "user", content });

/** The notice a refusal carried; a send where the test expected a notice is a failure. */
function noticeOf(result: McpPromptSendResult): string {
  if (!("notice" in result)) throw new Error("expected a notice, got a prepared send");
  return result.notice;
}

/** The prepared send; a notice where the test expected a send is a failure. */
function sendOf(result: McpPromptSendResult): {
  readonly message: string;
  readonly images: readonly ImageAttachment[];
} {
  if ("notice" in result) throw new Error(`expected a prepared send, got the notice: ${result.notice}`);
  return result;
}

describe("prepareMcpPromptSend", () => {
  test("AC-1 asks for the prompt once, with the server, the cwd, the name and the filled arguments", async () => {
    const stub = promptsAnswering();
    await prepareMcpPromptSend(sendInput({ prompts: stub.prompts, rest: " a.ts" }));
    expect(stub.get.mock.calls).toEqual([["docs", CWD, "review", { file: "a.ts" }]]);
  });

  test("AC-2 returns the envelope of the answer and the typed arguments", async () => {
    const result = await prepareMcpPromptSend(sendInput({ rest: " a.ts" }));
    expect(sendOf(result).message).toBe(
      buildMcpPromptMessage({ server: "docs", name: "review", args: "a.ts", body: "Review it" }),
    );
  });

  test("AC-3 a missing required argument shows the usage line and sends nothing", async () => {
    const stub = promptsAnswering();
    const result = await prepareMcpPromptSend(sendInput({ prompts: stub.prompts, rest: "" }));
    expect(noticeOf(result)).toBe("usage: /docs:review <file> [focus]");
    expect(stub.get.mock.calls).toEqual([]);
  });

  test("AC-4 a server that lists no prompts is refused with the server's name", async () => {
    const result = await prepareMcpPromptSend(
      sendInput({ prompts: promptsAnswering({ entries: async () => undefined }).prompts }),
    );
    expect(noticeOf(result)).toBe('prompt /docs:review not sent: MCP server "docs" listed no prompts');
  });

  test("AC-5 a name the server does not list is refused and costs no get", async () => {
    const stub = promptsAnswering();
    const result = await prepareMcpPromptSend(sendInput({ prompts: stub.prompts, prompt: "nope" }));
    expect(noticeOf(result)).toBe('prompt /docs:nope not sent: no prompt "nope" on MCP server "docs"');
    expect(stub.get.mock.calls).toEqual([]);
  });

  test("AC-6 a listed name holding a quote is never run", async () => {
    const stub = promptsAnswering({ entries: async () => [{ name: 'a"b', arguments: [] }] });
    const result = await prepareMcpPromptSend(sendInput({ prompts: stub.prompts, prompt: 'a"b', rest: "" }));
    expect(noticeOf(result)).toBe('prompt /docs:a"b not sent: no prompt "a"b" on MCP server "docs"');
    expect(stub.get.mock.calls).toEqual([]);
  });

  test("AC-7 a listed name holding a control character is refused", async () => {
    const named = "a\u0007b";
    const result = await prepareMcpPromptSend(
      sendInput({
        prompts: promptsAnswering({ entries: async () => [{ name: named, arguments: [] }] }).prompts,
        prompt: named,
        rest: "",
      }),
    );
    expect(noticeOf(result)).toStartWith("prompt /docs:");
  });

  test("AC-8 a failed get is refused with the first line of its reason", async () => {
    const stub = promptsAnswering({ get: async () => ({ ok: false, reason: "boom\nmore" }) });
    const result = await prepareMcpPromptSend(sendInput({ prompts: stub.prompts }));
    expect(noticeOf(result)).toBe("prompt /docs:review not sent: boom");
  });

  test("AC-9 an answer with no messages is refused as empty content", async () => {
    const stub = promptsAnswering({ get: async () => ({ ok: true, result: { messages: [] } }) });
    const result = await prepareMcpPromptSend(sendInput({ prompts: stub.prompts }));
    expect(noticeOf(result)).toBe("prompt /docs:review not sent: the prompt returned no content");
  });

  // The assistant label the render adds is not content: an answer whose only message is empty text
  // still draws a line, and sending it would carry no words at all.
  test("AC-9 an assistant message with empty text is refused as empty content", async () => {
    const empty: McpPromptMessage = { role: "assistant", content: { type: "text", text: "" } };
    const stub = promptsAnswering({ get: async () => ({ ok: true, result: { messages: [empty] } }) });
    const result = await prepareMcpPromptSend(sendInput({ prompts: stub.prompts }));
    expect(noticeOf(result)).toBe("prompt /docs:review not sent: the prompt returned no content");
  });

  test("AC-9 an empty first message does not hide the text that follows it", async () => {
    const empty: McpPromptMessage = { role: "assistant", content: { type: "text", text: "" } };
    const stub = promptsAnswering({
      get: async () => ({ ok: true, result: { messages: [empty, part({ type: "text", text: "Review it" })] } }),
    });
    const result = await prepareMcpPromptSend(sendInput({ prompts: stub.prompts }));
    expect(sendOf(result).message).toContain("Review it");
  });

  test("AC-10 a body past the total mention cap is refused with the cap", async () => {
    const long = part({ type: "text", text: "x".repeat(MENTION_TOTAL_MAX_CHARS + 1) });
    const stub = promptsAnswering({ get: async () => ({ ok: true, result: { messages: [long] } }) });
    const result = await prepareMcpPromptSend(sendInput({ prompts: stub.prompts }));
    expect(noticeOf(result)).toStartWith("prompt /docs:review not sent: the prompt is longer than");
    expect(noticeOf(result)).toBe(
      `prompt /docs:review not sent: the prompt is longer than ${MENTION_TOTAL_MAX_CHARS} characters`,
    );
  });

  test("AC-11 a text-only answer never asks whether the model reads images", async () => {
    const acceptsImages = mock(async () => true);
    const result = await prepareMcpPromptSend(sendInput({ acceptsImages }));
    expect(sendOf(result).images).toEqual([]);
    expect(acceptsImages.mock.calls).toEqual([]);
  });

  test("AC-12 an image part the model can read travels with the send", async () => {
    const image = part({ type: "image", mimeType: "image/png", data: PNG });
    const stub = promptsAnswering({ get: async () => ({ ok: true, result: { messages: [image] } }) });
    const result = await prepareMcpPromptSend(sendInput({ prompts: stub.prompts, acceptsImages: async () => true }));
    expect(sendOf(result).images).toEqual([{ mimeType: "image/png", data: PNG }]);
  });

  test("AC-13 a model that cannot be asked about images gets a note and still the prompt", async () => {
    const image = part({ type: "image", mimeType: "image/png", data: PNG });
    const stub = promptsAnswering({ get: async () => ({ ok: true, result: { messages: [image] } }) });
    const result = await prepareMcpPromptSend(
      sendInput({
        prompts: stub.prompts,
        acceptsImages: async () => {
          throw new Error("no session");
        },
      }),
    );
    expect(sendOf(result).images).toEqual([]);
    expect(sendOf(result).message).toContain("not attached: m1 cannot read images");
  });

  test("AC-14 a host that breaks the never-rejects contract is refused with its message", async () => {
    const stub = promptsAnswering({
      entries: async () => {
        throw new Error("x");
      },
    });
    const result = await prepareMcpPromptSend(sendInput({ prompts: stub.prompts }));
    expect(noticeOf(result)).toBe("prompt /docs:review not sent: x");
  });

  test("AC-15 an unsafe name costs the server no request at all", async () => {
    const named = "a\u0007b";
    const stub = promptsAnswering({ entries: async () => [{ name: named, arguments: [] }] });
    await prepareMcpPromptSend(sendInput({ prompts: stub.prompts, prompt: named, rest: "" }));
    expect(stub.get.mock.calls).toEqual([]);
  });

  test("AC-16 the gate failing at get is shown as the server's own refusal", async () => {
    const stub = promptsAnswering({
      get: async () => ({ ok: false, reason: 'MCP server "docs" offers no prompts to this chat' }),
    });
    const result = await prepareMcpPromptSend(sendInput({ prompts: stub.prompts }));
    expect(noticeOf(result)).toBe('prompt /docs:review not sent: MCP server "docs" offers no prompts to this chat');
  });

  test("asks the server again on every invocation instead of reusing the menu's listing", async () => {
    const stub = promptsAnswering();
    await prepareMcpPromptSend(sendInput({ prompts: stub.prompts }));
    await prepareMcpPromptSend(sendInput({ prompts: stub.prompts }));
    expect(stub.entries.mock.calls).toEqual([
      ["docs", CWD],
      ["docs", CWD],
    ]);
  });

  test("a prompt declaring no argument sends no argument text", async () => {
    const stub = promptsAnswering({ entries: async () => [{ name: "review", arguments: [] }] });
    const result = await prepareMcpPromptSend(sendInput({ prompts: stub.prompts, rest: "  " }));
    expect(stub.get.mock.calls).toEqual([["docs", CWD, "review", {}]]);
    expect(sendOf(result).message).toBe(
      buildMcpPromptMessage({ server: "docs", name: "review", args: "", body: "Review it" }),
    );
  });
});
