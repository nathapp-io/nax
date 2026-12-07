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
const CLOSING_TAG = "</mcp-prompt>";
const CLOSE = `\n${CLOSING_TAG}`;
/** What the arguments follow the block by: the block already ends in the closing tag. */
const ARGS_LEAD = "\n\n";
const ARGS_DELIMITER = `${CLOSE}${ARGS_LEAD}`;
/**
 * What a counted arguments frame writes after the delimiter, ahead of the character count. The
 * ordinary suffix — the typed line as it stands — reads back correctly unless it ends the envelope
 * itself or holds the whole delimiter; both are possible (an argument may be `</mcp-prompt>`, and a
 * multiline one may hold the delimiter), so those are framed with their length in front, which is
 * what tells the parser where the body really ends.
 */
const COUNTED_ARGS = "mcp-prompt-args ";
/** A count, bounded so a line that looks like one cannot index past the message. */
const COUNTED_ARGS_LENGTH = /^\d{1,16}$/;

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
 * Whether an answer carries anything a person could send: at least one part whose own text is not
 * blank. Asked of the parts rather than of the rendered body, because that body marks an assistant
 * message with its label line — an answer whose every message is empty text still renders one.
 */
export function hasPromptContent(result: McpPromptResult, opts: RenderMcpPromptOptions): boolean {
  const state: AttachmentState = { images: [], chars: 0 };
  return result.messages.some((message) => renderPart(message.content, opts, state).trim() !== "");
}

/**
 * Frame a prompt's body and the typed arguments outside it. Server ids match
 * `MCP_SERVER_ID_RE` and a prompt name never holds whitespace, `"` or a control character,
 * so neither attribute needs escaping. The ordinary suffix is the typed line itself; one that
 * would be read back wrong takes the counted frame instead (see `COUNTED_ARGS`).
 */
export function buildMcpPromptMessage({ server, name, args, body }: McpPromptEnvelope): string {
  const block = `<mcp-prompt server="${server}" name="${name}">\n${body}${CLOSE}`;
  const trimmed = args.trim();
  return trimmed ? `${block}${ARGS_LEAD}${argsSuffix(trimmed)}` : block;
}

/**
 * Whether the typed line would be read back wrong as the plain suffix: one ending in the closing tag
 * makes the whole message look argument-less (the newline the delimiter ends with is the one right
 * before it), and one holding the whole delimiter moves the split the parser takes the LAST of.
 */
function argsMisreadAsTyped(args: string): boolean {
  return args.endsWith(CLOSING_TAG) || args.includes(ARGS_DELIMITER);
}

/** The arguments as the block's suffix: as typed, or counted when reading them back needs it. */
function argsSuffix(args: string): string {
  return argsMisreadAsTyped(args) ? `${COUNTED_ARGS}${args.length}\n${args}` : args;
}

/** The count and the index the arguments begin at, when a counted frame starts at `from`. */
function countedFrameAt(
  message: string,
  from: number,
): { readonly count: number; readonly argsStart: number } | undefined {
  if (!message.startsWith(COUNTED_ARGS, from)) return undefined;
  const digitsStart = from + COUNTED_ARGS.length;
  const digitsEnd = message.indexOf("\n", digitsStart);
  if (digitsEnd < 0) return undefined;
  const digits = message.slice(digitsStart, digitsEnd);
  if (!COUNTED_ARGS_LENGTH.test(digits)) return undefined;
  return { count: Number(digits), argsStart: digitsEnd + 1 };
}

/**
 * The arguments a counted frame holds, and where the body ends, when the message ends with one.
 * Every occurrence of the delimiter is a candidate, last first: a typed line may itself hold the
 * whole delimiter, so the frame's own count is what says which one is the boundary.
 */
function parseCountedArgs(message: string): { readonly args: string; readonly bodyEnd: number } | undefined {
  let before = message.length;
  while (before > 0) {
    const close = message.lastIndexOf(ARGS_DELIMITER, before);
    if (close < 0) return undefined;
    before = close - 1;
    const frame = countedFrameAt(message, close + ARGS_DELIMITER.length);
    if (frame === undefined) continue;
    const args = message.slice(frame.argsStart);
    // The frame is only this builder's when the count vouches for the text and that text is one the
    // plain suffix could not carry: anything else is the same bytes occurring inside the arguments.
    if (args.length !== frame.count || !argsMisreadAsTyped(args)) continue;
    return { args, bodyEnd: close };
  }
  return undefined;
}

/**
 * Inverse of buildMcpPromptMessage, with the delimiters parseSkillInvocation uses: the last
 * closing delimiter ends the body, so a body that itself contains one round-trips — and a typed
 * line that could be mistaken for one of those delimiters round-trips through its counted frame.
 */
export function parseMcpPromptMessage(message: string): McpPromptEnvelope | undefined {
  const headerEnd = message.indexOf("\n");
  if (headerEnd < 0) return undefined;
  const header = HEADER.exec(message.slice(0, headerEnd));
  if (header === null) return undefined;
  const counted = parseCountedArgs(message);
  if (counted !== undefined) {
    if (counted.bodyEnd < headerEnd + 1) return undefined;
    return {
      server: header[1],
      name: header[2],
      args: counted.args,
      body: message.slice(headerEnd + 1, counted.bodyEnd),
    };
  }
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
