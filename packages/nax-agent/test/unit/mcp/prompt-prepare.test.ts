/**
 * US-005 — `prepareMcpPrompt` on the public `@nathapp/nax-agent/mcp` entry: the whole prepare step
 * between a person typing `/server:prompt a.ts` and the one turn a host sends, as a host-neutral
 * function taking the prompt access it already holds.
 *
 * Every name is entered through the entry, never a `#src/` path, so the tests pin the surface an
 * embedder can actually import. The access is a stub with both operations recorded: what this story
 * adds is the order of the questions, the notices and the message bytes, not the pool's behaviour.
 */
import { describe, expect, mock, test } from "bun:test";
import type { ImageAttachment } from "@nathapp/nax-agent";
import type {
  McpPromptAccess,
  McpPromptAnswer,
  McpPromptContent,
  McpPromptInfo,
  McpPromptMessage,
  McpPromptPrepared,
  McpPromptPrepareInput,
  McpPromptResult,
} from "@nathapp/nax-agent/mcp";
import { buildMcpPromptMessage, MENTION_TOTAL_MAX_CHARS, prepareMcpPrompt } from "@nathapp/nax-agent/mcp";

/** A valid base64 PNG stand-in; the validator reads the encoding, not the magic bytes. */
const PNG = "AAAA";
/** The workdir every prompt call is made against. */
const CWD = "/w";
/** The model a refused image's note names. */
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

const RESULT: McpPromptResult = { messages: [{ role: "user", content: { type: "text", text: "R" } }] };
const ANSWER: McpPromptAnswer = { ok: true, result: RESULT };

type Entries = McpPromptAccess["entries"];
type Get = McpPromptAccess["get"];

/** One message part, as a `prompts/get` answer carries it. */
const part = (content: McpPromptContent): McpPromptMessage => ({ role: "user", content });
const resultOf = (...messages: McpPromptMessage[]): McpPromptResult => ({ messages });

/** The one-image answer the image ACs share. */
const IMAGE_RESULT = resultOf(part({ type: "image", mimeType: "image/png", data: PNG }));

/** A stub server whose two operations answer what the test says, with both calls recorded. */
function accessAnswering(answers: { readonly entries?: Entries; readonly get?: Get } = {}) {
  const entries = mock<Entries>(answers.entries ?? (async () => LISTED));
  const get = mock<Get>(answers.get ?? (async () => ANSWER));
  const prompts: McpPromptAccess = { ids: ["docs"], entries, get };
  return { prompts, entries, get };
}

/** The default `prompts/get` answer: the one-image result above. */
function imageAccess() {
  return accessAnswering({ get: async () => ({ ok: true, result: IMAGE_RESULT }) });
}

/** The validated default input: `/docs:review` typed with `a.ts` on a model called `m1`. */
function prepareInput(overrides: Partial<McpPromptPrepareInput> = {}): McpPromptPrepareInput {
  return {
    serverId: "docs",
    prompt: "review",
    rest: "a.ts",
    prompts: accessAnswering().prompts,
    cwd: CWD,
    model: MODEL,
    acceptsImages: async () => true,
    ...overrides,
  };
}

/** The notice a refusal carried; a prepared send where the test expected a notice is a failure. */
function noticeOf(result: McpPromptPrepared): string {
  if (!("notice" in result)) throw new Error("expected a notice, got a prepared prompt");
  return result.notice;
}

/** The prepared send; a notice where the test expected a send is a failure. */
function messageOf(result: McpPromptPrepared): {
  readonly message: string;
  readonly images: readonly ImageAttachment[];
} {
  if ("notice" in result) throw new Error(`expected a prepared prompt, got the notice: ${result.notice}`);
  return result;
}

describe("prepareMcpPrompt — the default text-only prompt", () => {
  test("AC-1 resolves the envelope of the answer and the typed arguments", async () => {
    const result = await prepareMcpPrompt(prepareInput());
    expect(messageOf(result).message).toBe(
      buildMcpPromptMessage({ server: "docs", name: "review", args: "a.ts", body: "R" }),
    );
  });

  test("AC-2 a text-only answer attaches no image", async () => {
    const result = await prepareMcpPrompt(prepareInput());
    expect(messageOf(result).images).toEqual([]);
  });

  // The capability is a probe of the model, and a text-only prompt never depends on it: asking
  // would cost a session lookup for an answer nothing reads.
  test("AC-3 a text-only answer never asks whether the model reads images", async () => {
    const acceptsImages = mock(async () => true);
    await prepareMcpPrompt(prepareInput({ acceptsImages }));
    expect(acceptsImages.mock.calls).toEqual([]);
  });

  test("AC-4 asks for the prompt once, with the server, the cwd, the name and the filled arguments", async () => {
    const stub = accessAnswering();
    await prepareMcpPrompt(prepareInput({ prompts: stub.prompts }));
    expect(stub.get.mock.calls).toEqual([["docs", CWD, "review", { file: "a.ts" }]]);
  });

  test("lists the server fresh on every invocation instead of remembering the last answer", async () => {
    const stub = accessAnswering();
    await prepareMcpPrompt(prepareInput({ prompts: stub.prompts }));
    await prepareMcpPrompt(prepareInput({ prompts: stub.prompts }));
    expect(stub.entries.mock.calls).toEqual([
      ["docs", CWD],
      ["docs", CWD],
    ]);
  });

  test("a prompt declaring no argument sends no argument text", async () => {
    const stub = accessAnswering({ entries: async () => [{ name: "review", arguments: [] }] });
    const result = await prepareMcpPrompt(prepareInput({ prompts: stub.prompts, rest: "   " }));
    expect(stub.get.mock.calls).toEqual([["docs", CWD, "review", {}]]);
    expect(messageOf(result).message).toBe(
      buildMcpPromptMessage({ server: "docs", name: "review", args: "", body: "R" }),
    );
  });
});

describe("prepareMcpPrompt — an argument line the prompt cannot take", () => {
  test("AC-5 a missing required argument answers with the usage line", async () => {
    const result = await prepareMcpPrompt(prepareInput({ rest: "" }));
    expect(result).toEqual({ notice: "usage: /docs:review <file> [focus]" });
  });

  test("AC-6 a missing required argument costs the server no request", async () => {
    const stub = accessAnswering();
    await prepareMcpPrompt(prepareInput({ prompts: stub.prompts, rest: "" }));
    expect(stub.get.mock.calls).toEqual([]);
  });
});

describe("prepareMcpPrompt — a name the server does not offer", () => {
  test("AC-7 an unlisted name is refused by the server's own name", async () => {
    const result = await prepareMcpPrompt(prepareInput({ prompt: "nope" }));
    expect(result).toEqual({ notice: 'prompt /docs:nope not sent: no prompt "nope" on MCP server "docs"' });
  });

  test("AC-8 a server listing no prompts is refused before any request", async () => {
    const stub = accessAnswering({ entries: async () => undefined });
    const result = await prepareMcpPrompt(prepareInput({ prompts: stub.prompts }));
    expect(result).toEqual({ notice: 'prompt /docs:review not sent: MCP server "docs" listed no prompts' });
    expect(stub.get.mock.calls).toEqual([]);
  });

  test("a listed but unsafe name is never run and never reaches the envelope", async () => {
    const named = 'a"b';
    const stub = accessAnswering({ entries: async () => [{ name: named, arguments: [] }] });
    const result = await prepareMcpPrompt(prepareInput({ prompts: stub.prompts, prompt: named, rest: "" }));
    expect(noticeOf(result)).toBe(`prompt /docs:${named} not sent: no prompt "${named}" on MCP server "docs"`);
    expect(stub.get.mock.calls).toEqual([]);
  });
});

describe("prepareMcpPrompt — an answer that cannot be sent", () => {
  test("AC-9 a failed get is refused with the first line of its reason", async () => {
    const stub = accessAnswering({ get: async () => ({ ok: false, reason: "boom\nmore" }) });
    const result = await prepareMcpPrompt(prepareInput({ prompts: stub.prompts }));
    expect(result).toEqual({ notice: "prompt /docs:review not sent: boom" });
  });

  test("AC-10 a body past the total cap is refused by the cap rather than truncated", async () => {
    const long = part({ type: "text", text: "x".repeat(MENTION_TOTAL_MAX_CHARS + 1) });
    const stub = accessAnswering({ get: async () => ({ ok: true, result: resultOf(long) }) });
    const result = await prepareMcpPrompt(prepareInput({ prompts: stub.prompts }));
    expect(result).toEqual({
      notice: `prompt /docs:review not sent: the prompt is longer than ${MENTION_TOTAL_MAX_CHARS} characters`,
    });
  });

  test("AC-11 an answer whose only message is empty text carries nothing", async () => {
    const empty: McpPromptMessage = { role: "user", content: { type: "text", text: "" } };
    const stub = accessAnswering({ get: async () => ({ ok: true, result: resultOf(empty) }) });
    const result = await prepareMcpPrompt(prepareInput({ prompts: stub.prompts }));
    expect(result).toEqual({ notice: "prompt /docs:review not sent: the prompt returned no content" });
  });

  // The render labels an assistant message, so an empty assistant part still draws a line: content
  // is read from the parts, not from the body the label is already in.
  test("an assistant message with empty text is refused as empty content", async () => {
    const empty: McpPromptMessage = { role: "assistant", content: { type: "text", text: "" } };
    const stub = accessAnswering({ get: async () => ({ ok: true, result: resultOf(empty) }) });
    const result = await prepareMcpPrompt(prepareInput({ prompts: stub.prompts }));
    expect(noticeOf(result)).toBe("prompt /docs:review not sent: the prompt returned no content");
  });
});

describe("prepareMcpPrompt — images", () => {
  test("AC-13 a model that cannot be asked about images gets a note naming itself", async () => {
    const result = await prepareMcpPrompt(
      prepareInput({
        prompts: imageAccess().prompts,
        acceptsImages: async () => {
          throw new Error("no session");
        },
      }),
    );
    const body = "[image content, image/png, not attached: m1 cannot read images]";
    expect(messageOf(result).message).toBe(
      buildMcpPromptMessage({ server: "docs", name: "review", args: "a.ts", body }),
    );
    expect(messageOf(result).message).toContain(body);
  });

  test("AC-14 a refused image is not attached", async () => {
    const result = await prepareMcpPrompt(
      prepareInput({
        prompts: imageAccess().prompts,
        acceptsImages: async () => {
          throw new Error("no session");
        },
      }),
    );
    expect(messageOf(result).images).toEqual([]);
  });

  test("an image the model reads still travels with the prompt", async () => {
    const result = await prepareMcpPrompt(prepareInput({ prompts: imageAccess().prompts }));
    expect(messageOf(result).images).toEqual([{ mimeType: "image/png", data: PNG }]);
  });
});

describe("prepareMcpPrompt — a host that breaks the never-rejects contract", () => {
  test("AC-12 a rejecting listing is refused with its reason", async () => {
    const stub = accessAnswering({
      entries: async () => {
        throw new Error("gone");
      },
    });
    const result = await prepareMcpPrompt(prepareInput({ prompts: stub.prompts }));
    expect(result).toEqual({ notice: "prompt /docs:review not sent: gone" });
  });

  test("AC-15 a rejecting get is refused with the first line of its message", async () => {
    const stub = accessAnswering({
      get: async () => {
        throw new Error("gone\nmore");
      },
    });
    const result = await prepareMcpPrompt(prepareInput({ prompts: stub.prompts }));
    expect(result).toEqual({ notice: "prompt /docs:review not sent: gone" });
  });

  test("AC-16 a rejecting listing is refused with the first line of its message", async () => {
    const stub = accessAnswering({
      entries: async () => {
        throw new Error("gone\nmore");
      },
    });
    const result = await prepareMcpPrompt(prepareInput({ prompts: stub.prompts }));
    expect(result).toEqual({ notice: "prompt /docs:review not sent: gone" });
  });
});
