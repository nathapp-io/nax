/**
 * US-007 — the screen's prepare step for `/server:prompt`: everything between a person typing
 * `/docs:review a.ts` and the one turn the screen sends, and nothing after it.
 *
 * Each step answers a question the next one depends on, and every refusal is a notice rather than
 * a throw: the listing is asked fresh (the menu's may be minutes old), the name must be one a
 * person may run at all, the typed line must fill the prompt's own declaration, and only then does
 * the server see a request. The body is rendered under the same cap a message's mentions are, so a
 * prompt that answers with more than a turn can carry is refused by name instead of truncated.
 *
 * The screen keeps the send itself (the session turn, the note, the dispatch): this module returns
 * a message and its images, or the sentence that says why there is none.
 */
import type { ImageAttachment } from "@nathapp/nax-agent";
import { errorMessage } from "@nathapp/nax-agent/internal";
import type { McpPromptResult } from "@nathapp/nax-agent/mcp";
import { buildMcpPromptMessage, type ChatMcpPrompts, MENTION_TOTAL_MAX_CHARS, renderMcpPrompt } from "@/chat";
import { parsePromptArgs, promptUsage } from "./mcp-prompt-args";

/** What the screen hands the prepare step: the command's parts, the servers and where the person is. */
export interface McpPromptSendInput {
  /** The server the command names, before the first `:`. */
  readonly serverId: string;
  /** The prompt the command names, after the first `:`. */
  readonly prompt: string;
  /** The typed argument line, exactly as it came off the prompt. */
  readonly rest: string;
  /** The attached servers' prompts, for the fresh listing and the one `prompts/get`. */
  readonly prompts: ChatMcpPrompts;
  /** The session's workdir, which every prompt call is made against. */
  readonly cwd: string;
  /** The brain's model, which a refused image's note names back. */
  readonly model: string;
  /** Whether the brain reads images; a rejection counts as `false`. */
  readonly acceptsImages: () => Promise<boolean>;
}

/** The message and images to send, or the notice to show in its place. */
export type McpPromptSendResult =
  | { readonly message: string; readonly images: readonly ImageAttachment[] }
  | { readonly notice: string };

/** What a refusal opens with, between the command and the reason it names. */
const NOT_SENT = "not sent: ";
/** How much of a server's reason a refusal keeps: one line of it, bounded. */
const REASON_MAX_CHARS = 200;
/**
 * A prompt name a person may run. The envelope writes the name into an attribute of its header, and
 * the menu only ever offers names without these, so a name holding one is never the server's offer:
 * whitespace, a `"`, or a control character refuses it.
 */
const UNSAFE_NAME = /[\s"\p{Cc}]/u;

/** The slash line a preparation is for, spelled as the notices name it. */
function line(serverId: string, prompt: string): string {
  return `/${serverId}:${prompt}`;
}

/** Why nothing was sent, addressed to the command the person typed. */
function refusal(serverId: string, prompt: string, reason: string): McpPromptSendResult {
  return { notice: `prompt ${line(serverId, prompt)} ${NOT_SENT}${reason}` };
}

/** The one line of a server's reason a person is shown, bounded. */
function oneLine(reason: string): string {
  return reason.split("\n")[0].slice(0, REASON_MAX_CHARS);
}

/** Whether the answer carries a part only the brain's own capability can accept. */
function hasImagePart(result: McpPromptResult): boolean {
  return result.messages.some((message) => message.content.type === "image");
}

/** Whether the brain reads images, a rejection read as `false`: a probe that failed said no. */
async function readsImages(acceptsImages: () => Promise<boolean>): Promise<boolean> {
  try {
    return await acceptsImages();
  } catch {
    // An unanswerable capability is treated as "cannot read images": the prompt is still sent, and
    // each image becomes a note rather than a part the model may fail on.
    return false;
  }
}

/**
 * The body and images of a `prompts/get` answer, or the notice that says why there is nothing to
 * send. The capability is asked only when a part depends on it, so a text-only prompt never probes.
 */
async function compose(input: McpPromptSendInput, result: McpPromptResult): Promise<McpPromptSendResult> {
  const reads = hasImagePart(result) ? await readsImages(input.acceptsImages) : false;
  const rendered = renderMcpPrompt(result, { readsImages: reads, model: input.model });
  // No messages, or nothing but empty text: the server produced nothing a person could send.
  if (rendered.body.trim() === "") {
    return refusal(input.serverId, input.prompt, "the prompt returned no content");
  }
  if (rendered.body.length > MENTION_TOTAL_MAX_CHARS) {
    return refusal(input.serverId, input.prompt, `the prompt is longer than ${MENTION_TOTAL_MAX_CHARS} characters`);
  }
  const args = input.rest.trim();
  return {
    message: buildMcpPromptMessage({ server: input.serverId, name: input.prompt, args, body: rendered.body }),
    images: rendered.images,
  };
}

/**
 * The preparation itself, in the order the answers depend on one another: may this server offer
 * prompts here, is the name one a person may run, does the typed line fill the prompt's own
 * declaration, and only then the one request that costs the server work.
 */
async function attempt(input: McpPromptSendInput): Promise<McpPromptSendResult> {
  // Asked fresh on every invocation: a prompt the server no longer lists must not still run.
  const listed = await input.prompts.entries(input.serverId, input.cwd);
  if (listed === undefined) {
    return refusal(input.serverId, input.prompt, `MCP server "${input.serverId}" listed no prompts`);
  }
  const entry = listed.find((candidate) => candidate.name === input.prompt);
  // An unsafe name is refused as though it were not listed at all: it is never offered, so no
  // answer for it is the server's, and it must never reach the envelope's attributes.
  if (entry === undefined || UNSAFE_NAME.test(input.prompt)) {
    return refusal(input.serverId, input.prompt, `no prompt "${input.prompt}" on MCP server "${input.serverId}"`);
  }
  const parsed = parsePromptArgs(input.rest, entry.arguments);
  // A line the declaration cannot take is answered with how to type it, and sends nothing.
  if (!parsed.ok) return { notice: promptUsage(input.serverId, input.prompt, entry.arguments) };
  const answer = await input.prompts.get(input.serverId, input.cwd, input.prompt, parsed.args);
  if (!answer.ok) return refusal(input.serverId, input.prompt, oneLine(answer.reason));
  return compose(input, answer.result);
}

/**
 * One `/server:prompt` line, prepared for the screen: the message and images to send, or the notice
 * that says why nothing is sent. Never rejects — a host that broke the never-rejects contract still
 * costs the person a notice rather than an error row.
 */
export async function prepareMcpPromptSend(input: McpPromptSendInput): Promise<McpPromptSendResult> {
  try {
    return await attempt(input);
  } catch (error) {
    return refusal(input.serverId, input.prompt, oneLine(errorMessage(error)));
  }
}
