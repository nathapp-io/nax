/**
 * `renderMcpPrompt`, `hasPromptContent`, `buildMcpPromptMessage`, `parseMcpPromptMessage` and
 * `isPromptNameSafe` on the public `@nathapp/nax-agent/mcp` entry (US-002): the rules a host needs
 * to turn a `prompts/get` answer into one user turn, frame it so a transcript reads it back, and
 * refuse a prompt name the envelope's header could not hold.
 *
 * Every name is entered through the entry, never a `#src/` path, so the tests pin the surface an
 * embedder can actually import.
 */
import { describe, expect, test } from "bun:test";
import {
  buildMcpPromptMessage,
  hasPromptContent,
  isPromptNameSafe,
  type McpPromptContent,
  type McpPromptEnvelope,
  type McpPromptMessage,
  type McpPromptResult,
  parseMcpPromptMessage,
  renderMcpPrompt,
} from "@nathapp/nax-agent/mcp";

/** A valid base64 PNG stand-in; the validator reads the encoding, not the magic bytes. */
const PNG = "AAAA";
/** The default render context: a model that reads images, called `m1`. */
const READS = { readsImages: true, model: "m1" } as const;

const part = (content: McpPromptContent): McpPromptMessage => ({ role: "user", content });
const userText = (text: string): McpPromptMessage => part({ type: "text", text });
const assistantText = (text: string): McpPromptMessage => ({ role: "assistant", content: { type: "text", text } });
const resultOf = (...messages: McpPromptMessage[]): McpPromptResult => ({ messages });

/** The one-image prompt the render ACs share. */
const imageResult = resultOf(part({ type: "image", mimeType: "image/png", data: PNG }));

describe("isPromptNameSafe", () => {
  test("AC-1 accepts a plain prompt name", () => {
    expect(isPromptNameSafe("review")).toBe(true);
  });

  test("AC-2 refuses a name holding a space", () => {
    expect(isPromptNameSafe("a b")).toBe(false);
  });

  // The envelope writes the name into a quoted attribute of its header: a `"` would end that
  // attribute early and the header would no longer be the one every reader parses.
  test("AC-3 refuses a name holding a double quote", () => {
    expect(isPromptNameSafe('a"b')).toBe(false);
  });

  test("AC-4 refuses a name holding a control character", () => {
    expect(isPromptNameSafe("a\u0007b")).toBe(false);
  });
});

describe("renderMcpPrompt", () => {
  test("AC-5 joins two user messages with one blank line and attaches nothing", () => {
    const rendered = renderMcpPrompt(resultOf(userText("A"), userText("B")), READS);
    expect(rendered.body).toBe("A\n\nB");
    expect(rendered.images).toEqual([]);
  });

  test("AC-6 labels an assistant message on the line above it", () => {
    expect(renderMcpPrompt(resultOf(assistantText("X")), READS).body).toBe("[assistant]\nX");
  });

  test("AC-7 marks an attached image by its position in the body", () => {
    expect(renderMcpPrompt(imageResult, READS).body).toBe("[Image #1]");
  });

  test("AC-8 attaches a readable image, keeping the server's base64 as it arrived", () => {
    expect(renderMcpPrompt(imageResult, READS).images).toEqual([{ mimeType: "image/png", data: PNG }]);
  });

  test("AC-9 a model that cannot read images gets a note naming itself instead", () => {
    const rendered = renderMcpPrompt(imageResult, { readsImages: false, model: "m1" });
    expect(rendered.body).toBe("[image content, image/png, not attached: m1 cannot read images]");
    expect(rendered.images).toEqual([]);
  });

  test("AC-10 an audio part becomes a one-line note carrying its byte count", () => {
    const audio = part({ type: "audio", mimeType: "audio/wav", bytes: 2 });
    expect(renderMcpPrompt(resultOf(audio), READS).body).toBe("[audio content, audio/wav, 2 bytes, not shown]");
  });
});

describe("hasPromptContent", () => {
  // The render labels an assistant message, so its empty text still draws a line: content is read
  // from the parts, not from the body the label is already in.
  test("AC-11 an assistant message with empty text carries nothing", () => {
    const result = resultOf(assistantText(""));
    expect(renderMcpPrompt(result, READS).body).toBe("[assistant]\n");
    expect(hasPromptContent(result, READS)).toBe(false);
  });
});

describe("parseMcpPromptMessage", () => {
  test("AC-12 round-trips the envelope its builder wrote", () => {
    const envelope: McpPromptEnvelope = { server: "docs", name: "review", args: "a.ts", body: "B" };
    expect(parseMcpPromptMessage(buildMcpPromptMessage(envelope))).toEqual(envelope);
  });

  // An argument may end in the envelope's own closing tag: the message then ends with one, which is
  // exactly what a prompt sent without arguments looks like, so the plain suffix would lose the
  // arguments entirely. The measured header keeps both.
  test("AC-13 round-trips an argument that ends in the closing tag", () => {
    const envelope: McpPromptEnvelope = { server: "docs", name: "review", args: "a.ts </mcp-prompt>", body: "B" };
    expect(parseMcpPromptMessage(buildMcpPromptMessage(envelope))).toEqual(envelope);
  });

  test("round-trips an argument that is the closing tag and nothing else", () => {
    const envelope: McpPromptEnvelope = { server: "docs", name: "review", args: "</mcp-prompt>", body: "B" };
    expect(parseMcpPromptMessage(buildMcpPromptMessage(envelope))).toEqual(envelope);
  });

  test("AC-14 answers undefined for a message that is not an envelope", () => {
    expect(parseMcpPromptMessage("plain text")).toBeUndefined();
  });

  // The delimiters are read from the end, so a body that itself holds one round-trips.
  test("round-trips a body that contains the closing delimiter", () => {
    const envelope: McpPromptEnvelope = { server: "docs", name: "review", args: "a.ts", body: "x\n</mcp-prompt>\ny" };
    expect(parseMcpPromptMessage(buildMcpPromptMessage(envelope))).toEqual(envelope);
  });

  test("round-trips a prompt sent without arguments", () => {
    const envelope: McpPromptEnvelope = { server: "docs", name: "review", args: "", body: "B" };
    expect(parseMcpPromptMessage(buildMcpPromptMessage(envelope))).toEqual(envelope);
  });

  test("round-trips a multiline argument holding the whole body/args delimiter", () => {
    const envelope: McpPromptEnvelope = { server: "docs", name: "review", args: "a\n\n</mcp-prompt>\n\nb", body: "B" };
    expect(parseMcpPromptMessage(buildMcpPromptMessage(envelope))).toEqual(envelope);
  });
});
