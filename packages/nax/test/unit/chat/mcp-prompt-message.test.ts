import { describe, expect, test } from "bun:test";
import { MAX_IMAGES_PER_MESSAGE } from "@nathapp/nax-agent";
import type { McpPromptContent, McpPromptMessage, McpPromptResult } from "@nathapp/nax-agent/mcp";
import * as chat from "@/chat";

/** A valid base64 PNG stand-in; the validator reads the encoding, not the magic bytes. */
const PNG = "AAAA";
/** The default validation context: a model that reads images, called `m1`. */
const READS = { readsImages: true, model: "m1" } as const;

const part = (content: McpPromptContent): McpPromptMessage => ({ role: "user", content });
const userText = (text: string): McpPromptMessage => part({ type: "text", text });
const assistantText = (text: string): McpPromptMessage => ({ role: "assistant", content: { type: "text", text } });
const resultOf = (...messages: McpPromptMessage[]): McpPromptResult => ({ messages });
const imagePart = (mimeType: string, data: string = PNG): McpPromptMessage => part({ type: "image", mimeType, data });

/** Per-image payload the aggregate cap lets four of through and refuses the fifth of. */
const NEAR_QUARTER_TOTAL = "A".repeat(4_194_308);

describe("renderMcpPrompt", () => {
  test("AC-1 joins two user text messages with one blank line", () => {
    expect(chat.renderMcpPrompt(resultOf(userText("a"), userText("b")), READS)).toEqual({ body: "a\n\nb", images: [] });
  });

  test("AC-2 labels an assistant message under [assistant]", () => {
    expect(chat.renderMcpPrompt(resultOf(userText("q"), assistantText("r")), READS)).toEqual({
      body: "q\n\n[assistant]\nr",
      images: [],
    });
  });

  test("AC-3 attaches a renderable image and marks its position", () => {
    expect(chat.renderMcpPrompt(resultOf(imagePart("image/png")), READS)).toEqual({
      body: "[Image #1]",
      images: [{ mimeType: "image/png", data: PNG }],
    });
  });

  test("AC-4 numbers each attached image by its position", () => {
    const rendered = chat.renderMcpPrompt(resultOf(imagePart("image/png"), imagePart("image/png")), READS);
    expect(rendered.body).toBe("[Image #1]\n\n[Image #2]");
    expect(rendered.images).toHaveLength(2);
  });

  test("AC-5 a model that cannot read images gets the note instead", () => {
    expect(chat.renderMcpPrompt(resultOf(imagePart("image/png")), { readsImages: false, model: "m1" })).toEqual({
      body: "[image content, image/png, not attached: m1 cannot read images]",
      images: [],
    });
  });

  test("AC-6 an unsupported image MIME type attaches nothing", () => {
    expect(chat.renderMcpPrompt(resultOf(imagePart("image/bmp")), READS).images).toEqual([]);
  });

  test("AC-7 an unsupported image MIME type keeps its note", () => {
    expect(chat.renderMcpPrompt(resultOf(imagePart("image/bmp")), READS).body).toStartWith(
      "[image content, image/bmp, not attached: ",
    );
  });

  test("AC-8 attaches no more than MAX_IMAGES_PER_MESSAGE images", () => {
    const messages = Array.from({ length: MAX_IMAGES_PER_MESSAGE + 1 }, () => imagePart("image/png"));
    expect(chat.renderMcpPrompt(resultOf(...messages), READS).images).toHaveLength(MAX_IMAGES_PER_MESSAGE);
  });

  test("AC-9 the image past the count cap carries the count note", () => {
    const messages = Array.from({ length: MAX_IMAGES_PER_MESSAGE + 1 }, () => imagePart("image/png"));
    expect(
      chat
        .renderMcpPrompt(resultOf(...messages), READS)
        .body.split("\n\n")
        .at(-1),
    ).toBe("[image content, image/png, not attached: more than 10 images]");
  });

  test("AC-10 the image that would pass the per-message size cap carries the size note", () => {
    const messages = Array.from({ length: 5 }, () => imagePart("image/png", NEAR_QUARTER_TOTAL));
    expect(chat.renderMcpPrompt(resultOf(...messages), READS).body.split("\n\n")[4]).toEndWith(
      "not attached: images over the per-message size limit]",
    );
  });

  test("AC-11 an audio part becomes a one-line note", () => {
    const audio = part({ type: "audio", mimeType: "audio/wav", bytes: 12 });
    expect(chat.renderMcpPrompt(resultOf(audio), READS).body).toBe("[audio content, audio/wav, 12 bytes, not shown]");
  });

  test("AC-12 a resource with text contributes its text", () => {
    const resource = part({ type: "resource", uri: "mem://a", text: "t" });
    expect(chat.renderMcpPrompt(resultOf(resource), READS).body).toBe("t");
  });

  test("AC-13 a resource with a blob contributes its byte count", () => {
    const blob = part({ type: "resource", uri: "mem://a", blobBytes: 5 });
    expect(chat.renderMcpPrompt(resultOf(blob), READS).body).toBe("[binary content, 5 bytes, not shown]");
  });

  test("AC-14 a resource link contributes its name and uri", () => {
    const link = part({ type: "resource_link", uri: "mem://a", name: "a" });
    expect(chat.renderMcpPrompt(resultOf(link), READS).body).toBe("[resource link: a mem://a]");
  });

  test("AC-15 a prompt with no messages renders an empty body", () => {
    expect(chat.renderMcpPrompt(resultOf(), READS)).toEqual({ body: "", images: [] });
  });
});

describe("buildMcpPromptMessage", () => {
  test("AC-16 frames the body and keeps the typed arguments outside it", () => {
    expect(chat.buildMcpPromptMessage({ server: "docs", name: "review", args: "a.ts", body: "B" })).toBe(
      '<mcp-prompt server="docs" name="review">\nB\n</mcp-prompt>\n\na.ts',
    );
  });

  test("AC-17 empty arguments leave the message ending in the closing delimiter", () => {
    expect(chat.buildMcpPromptMessage({ server: "docs", name: "review", args: "", body: "B" })).toEndWith(
      "\n</mcp-prompt>",
    );
  });
});

describe("parseMcpPromptMessage", () => {
  test("AC-18 round-trips a body that contains the closing delimiter", () => {
    const envelope = { server: "docs", name: "review", args: "a.ts", body: "x\n</mcp-prompt>\ny" };
    expect(chat.parseMcpPromptMessage(chat.buildMcpPromptMessage(envelope))).toEqual(envelope);
  });

  test("AC-19 round-trips a prompt sent without arguments", () => {
    const envelope = { server: "docs", name: "review", args: "", body: "B" };
    expect(chat.parseMcpPromptMessage(chat.buildMcpPromptMessage(envelope))).toEqual(envelope);
  });

  test.each([
    ["AC-20", "hello"],
    ["AC-21", '<mcp-prompt server="docs" name="r">\nbody'],
    ["a first line that is not the envelope header", '<mcp-prompt server="docs">\nbody\n</mcp-prompt>'],
    ["a first line after a leading blank line", '\n<mcp-prompt server="docs" name="r">\nbody\n</mcp-prompt>'],
  ])("%s answers undefined for a message that is not an envelope", (_ac, message) => {
    expect(chat.parseMcpPromptMessage(message)).toBeUndefined();
  });
});
