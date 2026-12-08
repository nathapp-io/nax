/**
 * An MCP prompt as a host sends one: the server's messages flattened into a single user turn
 * inside an `<mcp-prompt>` envelope, with the images the model may actually read attached beside
 * it. The envelope's inverse is here too, so a resumed transcript reads the same body a live turn
 * sent.
 *
 * A host typing `/server:prompt` needs the same flattening, refusals, envelope bytes and safe-name
 * rule as the caller that runs it, so they live here rather than in each front end.
 */
import type { ImageAttachment } from "#src/cost/standard-types";
import type { McpPromptContent, McpPromptMessage, McpPromptResult } from "#src/mcp/types";
import {
  MAX_IMAGES_PER_MESSAGE,
  MAX_REQUEST_IMAGE_BASE64_CHARS,
  validateImageAttachments,
} from "#src/session/image-input";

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
 * name is neither offered by the menu nor run, and this is the one rule both read.
 */
const UNSAFE_PROMPT_NAME = /[\s"\p{Cc}]/u;

const ASSISTANT_LABEL = "[assistant]";
const MESSAGE_SEPARATOR = "\n\n";
const CLOSING_TAG = "</mcp-prompt>";
const CLOSE = `\n${CLOSING_TAG}`;
/** What the arguments follow the block by: the block already ends in the closing tag. */
const ARGS_LEAD = "\n\n";
const ARGS_DELIMITER = `${CLOSE}${ARGS_LEAD}`;
/**
 * The header, in its two forms. The ordinary one leaves the typed line as the block's suffix, which
 * the parser splits on the LAST delimiter; the measured one states the body's length, so the split
 * is one the parser knows rather than one it has to find.
 *
 * Only a measured header is read by length. Searching the payload cannot be made safe: an argument
 * may hold any bytes, a delimiter among them, and may complete a delimiter across the newlines it
 * follows — so the one shape that leaves nothing to guess is a boundary declared up front. Both
 * attribute values are free of `"` (server ids match `MCP_SERVER_ID_RE`, prompt names are checked by
 * `isPromptNameSafe`), and the length is bounded so a line that looks like one cannot index past the
 * message.
 */
const HEADER = /^<mcp-prompt server="([^"]+)" name="([^"]+)"(?: body-length="(\d{1,16})")?>$/;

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

/** The envelope's first line. `bodyLength` is stated only by the measured form. */
function envelopeHeader(server: string, name: string, bodyLength?: number): string {
  const measured = bodyLength === undefined ? "" : ` body-length="${bodyLength}"`;
  return `<mcp-prompt server="${server}" name="${name}"${measured}>`;
}

/**
 * Frame a prompt's body and the typed arguments outside it. Server ids match
 * `MCP_SERVER_ID_RE` and a prompt name never holds whitespace, `"` or a control character,
 * so neither attribute needs escaping. The ordinary suffix is the typed line itself; one the
 * parser would read back wrong takes the measured header instead (see `HEADER`).
 */
export function buildMcpPromptMessage({ server, name, args, body }: McpPromptEnvelope): string {
  const trimmed = args.trim();
  const measured = trimmed !== "" && plainSuffixMisread(trimmed);
  const open = envelopeHeader(server, name, measured ? body.length : undefined);
  const block = `${open}\n${body}${CLOSE}`;
  return trimmed ? `${block}${ARGS_LEAD}${trimmed}` : block;
}

/**
 * Whether the typed line would be read back wrong as the plain suffix. The parser takes the LAST
 * delimiter, so a line ending in the closing tag makes the whole message look argument-less (the
 * newline the delimiter ends with is the one right before it), and one holding the whole delimiter —
 * as it stands, or completed by the newlines it follows — moves the split into the payload.
 */
function plainSuffixMisread(args: string): boolean {
  return args.endsWith(CLOSING_TAG) || `${ARGS_LEAD}${args}`.includes(ARGS_DELIMITER);
}

/** The body and arguments an ordinary header leaves to the delimiter search. */
function parsePlainEnvelope(
  message: string,
  headerEnd: number,
): { readonly args: string; readonly body: string } | undefined {
  const withoutArgs = message.endsWith(CLOSE);
  const delimiter = withoutArgs ? CLOSE : ARGS_DELIMITER;
  const close = message.lastIndexOf(delimiter);
  if (close < headerEnd + 1) return undefined;
  return {
    args: withoutArgs ? "" : message.slice(close + delimiter.length).trim(),
    body: message.slice(headerEnd + 1, close),
  };
}

/**
 * The body a measured header's length names, and the arguments the closing tag leaves after it.
 * Nothing here is found by search: the declared length says where the body ends, and the block's own
 * closing tag must sit exactly there.
 */
function parseMeasuredEnvelope(
  message: string,
  headerEnd: number,
  bodyLength: number,
): { readonly args: string; readonly body: string } | undefined {
  const bodyStart = headerEnd + 1;
  const bodyEnd = bodyStart + bodyLength;
  if (!message.startsWith(CLOSE, bodyEnd)) return undefined;
  const after = message.slice(bodyEnd + CLOSE.length);
  if (after !== "" && !after.startsWith(ARGS_LEAD)) return undefined;
  return { args: after.slice(ARGS_LEAD.length).trim(), body: message.slice(bodyStart, bodyEnd) };
}

/**
 * Inverse of buildMcpPromptMessage, with the delimiters a skill invocation uses: the last
 * closing delimiter ends the body, so a body that itself contains one round-trips. A typed line
 * that could be mistaken for one of those delimiters round-trips through the measured header its
 * builder wrote; an ordinary header is read exactly as it always was, so a transcript whose body
 * merely reads like a frame keeps its whole body.
 */
export function parseMcpPromptMessage(message: string): McpPromptEnvelope | undefined {
  const headerEnd = message.indexOf("\n");
  if (headerEnd < 0) return undefined;
  const header = HEADER.exec(message.slice(0, headerEnd));
  if (header === null) return undefined;
  const envelope =
    header[3] === undefined
      ? parsePlainEnvelope(message, headerEnd)
      : parseMeasuredEnvelope(message, headerEnd, Number(header[3]));
  if (envelope === undefined) return undefined;
  return { server: header[1], name: header[2], args: envelope.args, body: envelope.body };
}
