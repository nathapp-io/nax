/**
 * An MCP prompt as nax chat sends one: the server's messages flattened into a single user
 * turn inside an `<mcp-prompt>` envelope, with the images the model may actually read
 * attached beside it. The envelope's inverse is here too, so a resumed transcript reads the
 * same body a live turn sent.
 */
import {
  type ImageAttachment,
  MAX_IMAGES_PER_MESSAGE,
  MAX_REQUEST_IMAGE_BASE64_CHARS,
  validateImageAttachments,
} from "@nathapp/nax-agent";
import type { McpPromptContent, McpPromptMessage, McpPromptResult } from "@nathapp/nax-agent/mcp";

export interface RenderMcpPromptOptions {
  /** The brain's image capability: false turns every image into a note. */
  readonly readsImages: boolean;
  /** Names the brain in that note. */
  readonly model: string;
}

export interface RenderedMcpPrompt {
  /** One user-message body: the messages in order, one blank line apart. */
  readonly body: string;
  /** The images that passed every limit, in the order their `[Image #n]` marks them. */
  readonly images: readonly ImageAttachment[];
}

export interface McpPromptEnvelope {
  readonly server: string;
  readonly name: string;
  /** The typed rest, trimmed; "" when none was typed. */
  readonly args: string;
  readonly body: string;
}

/**
 * What a prompt name may not hold: the envelope writes the name into an attribute of its header,
 * so whitespace, a `"` or a control character would break the header every reader parses. Such a
 * name is neither offered by the menu (US-009) nor run (US-007), and this is the one rule both read.
 */
const UNSAFE_PROMPT_NAME = /[\s"\p{Cc}]/u;

const ASSISTANT_LABEL = "[assistant]";
const MESSAGE_SEPARATOR = "\n\n";
const HEADER = /^<mcp-prompt server="([^"]+)" name="([^"]+)">$/;
const CLOSE = "\n</mcp-prompt>";
const ARGS_DELIMITER = `${CLOSE}\n\n`;

/** Whether a prompt name may be offered and run at all: no whitespace, no `"`, no control character. */
export function isPromptNameSafe(name: string): boolean {
  return !UNSAFE_PROMPT_NAME.test(name);
}

/** Base64 characters already attached this render; the aggregate cap is theirs plus the candidate's. */
interface AttachmentState {
  readonly images: ImageAttachment[];
  chars: number;
}

/** Why an image cannot be attached, in the order the limits apply; undefined means attach it. */
function imageRefusal(
  image: ImageAttachment,
  opts: RenderMcpPromptOptions,
  state: AttachmentState,
): string | undefined {
  if (!opts.readsImages) return `${opts.model} cannot read images`;
  const reason = validateImageAttachments([image]);
  if (reason !== undefined) return reason;
  if (state.images.length >= MAX_IMAGES_PER_MESSAGE) return `more than ${MAX_IMAGES_PER_MESSAGE} images`;
  if (state.chars + image.data.length > MAX_REQUEST_IMAGE_BASE64_CHARS) {
    return "images over the per-message size limit";
  }
  return undefined;
}

/** The text one image contributes: its position once attached, its reason once refused. */
function renderImage(
  content: Extract<McpPromptContent, { type: "image" }>,
  opts: RenderMcpPromptOptions,
  state: AttachmentState,
): string {
  const image: ImageAttachment = { mimeType: content.mimeType, data: content.data };
  const reason = imageRefusal(image, opts, state);
  if (reason !== undefined) return `[image content, ${content.mimeType}, not attached: ${reason}]`;
  state.images.push(image);
  state.chars += image.data.length;
  return `[Image #${state.images.length}]`;
}

/** The text one part contributes. A resource's text is passed through untouched. */
function renderPart(content: McpPromptContent, opts: RenderMcpPromptOptions, state: AttachmentState): string {
  switch (content.type) {
    case "text":
      return content.text;
    case "image":
      return renderImage(content, opts, state);
    case "audio":
      return `[audio content, ${content.mimeType}, ${content.bytes} bytes, not shown]`;
    case "resource_link":
      return `[resource link: ${content.name} ${content.uri}]`;
    case "resource":
      return "text" in content ? content.text : `[binary content, ${content.blobBytes} bytes, not shown]`;
  }
}

/** A user message is its text; an assistant one keeps its label line above it. */
function renderMessage(message: McpPromptMessage, opts: RenderMcpPromptOptions, state: AttachmentState): string {
  const text = renderPart(message.content, opts, state);
  return message.role === "assistant" ? `${ASSISTANT_LABEL}\n${text}` : text;
}

/** Flatten every message of a `prompts/get` answer into one body, and collect its images. */
export function renderMcpPrompt(result: McpPromptResult, opts: RenderMcpPromptOptions): RenderedMcpPrompt {
  const state: AttachmentState = { images: [], chars: 0 };
  const body = result.messages.map((message) => renderMessage(message, opts, state)).join(MESSAGE_SEPARATOR);
  return { body, images: state.images };
}

/**
 * Frame a prompt's body and the typed arguments outside it. Server ids match
 * `MCP_SERVER_ID_RE` and a prompt name never holds whitespace, `"` or a control character,
 * so neither attribute needs escaping.
 */
export function buildMcpPromptMessage({ server, name, args, body }: McpPromptEnvelope): string {
  const block = `<mcp-prompt server="${server}" name="${name}">\n${body}${CLOSE}`;
  const trimmed = args.trim();
  return trimmed ? `${block}\n\n${trimmed}` : block;
}

/**
 * Inverse of buildMcpPromptMessage, with the delimiters parseSkillInvocation uses: the last
 * closing delimiter ends the body, so a body that itself contains one round-trips.
 */
export function parseMcpPromptMessage(message: string): McpPromptEnvelope | undefined {
  const headerEnd = message.indexOf("\n");
  if (headerEnd < 0) return undefined;
  const header = HEADER.exec(message.slice(0, headerEnd));
  if (header === null) return undefined;
  const withoutArgs = message.endsWith(CLOSE);
  const delimiter = withoutArgs ? CLOSE : ARGS_DELIMITER;
  const close = message.lastIndexOf(delimiter);
  if (close < headerEnd + 1) return undefined;
  return {
    server: header[1],
    name: header[2],
    args: withoutArgs ? "" : message.slice(close + delimiter.length).trim(),
    body: message.slice(headerEnd + 1, close),
  };
}
