/**
 * The web half of the ask card: the grants a web-exposure ask offers beside Yes and No, and the
 * reads it lists directly above them (US-006).
 *
 * Both live here rather than in the card's own files: `AskCard.tsx` and `ChatApp.tsx` are
 * grandfathered over the source cap and may not grow, and every decision this feature adds to
 * the card is a decision about web content — what a row of it says, and what a grant is applied
 * through.
 *
 * A read's title and URL are web content, so each is sanitised before it becomes a row: a page
 * that carried `\u001b[?1049l` cannot leave the alternate screen through the card. Each half is
 * also flattened to a single row, because the card reserves one row per read — a line break in a
 * title must not buy a second physical row the layout never measured. The cropping happens at
 * the drawing width instead of here, because the pure model is built before a width exists —
 * `cropReadRow` is applied by the layout, which is the one place a width is known.
 */

import type { SessionMeta } from "@nathapp/nax-agent";
import type { WebGuardRow, WebRead } from "@nathapp/nax-agent/internal";
import type { AskChoice, ChatApproval, ChatAskController, ChatPendingAsk } from "@/chat";
import type { AskCardApproval, AskCardChoice, AskCardModel, AskOption } from "./ask-card";
import { type LayoutContext, singleRow, styled } from "./layout-lines";
import { displayWidth, type StyledLine } from "./styled-line";

/** How many read rows a card lists before it names the rest: three reads, plus `+N earlier`. */
export const WEB_READ_ROWS = 3;

/** The escape grant's words: allow commands outside the OS sandbox for the rest of the session. */
export const ASK_WEB_ESCAPE = "Yes, and allow commands outside the sandbox this session";
/** The trust grant's words: vouch for what this session has already read. */
export const ASK_WEB_UNTIL_READ = "Yes, and trust web content until the next web read";

/** What separates a read's title from its URL on the row that lists it. */
const READ_SEPARATOR = " - ";
/** What a cut title or URL carries, so the person sees it is not the whole of it. */
const CUT = "…";
/** The columns `CUT` itself takes from the width a cut text is allowed. */
const CUT_WIDTH = displayWidth(CUT);

/**
 * The rows a sandbox-escape grant answers: the three that leave the sandbox. `git-push` and
 * `unseen-url` are deliberately absent — neither is the sandbox's business, so an escape
 * grant must not silence them.
 */
const ESCAPE_ROWS: ReadonlySet<WebGuardRow> = new Set<WebGuardRow>(["full-network", "unsandboxed", "sandbox-off"]);

/** The one row the until-read grant does not answer: a read cannot vouch for an unseen URL. */
const UNSEEN_URL: WebGuardRow = "unseen-url";

/** The two choices that carry a grant, and so the only two that submit a read count. */
const GRANT_CHOICES: ReadonlySet<AskChoice> = new Set<AskChoice>(["allow_web_escape", "allow_web_until_read"]);

/** The reads a person has not vouched for: those the session recorded after its newest grant. */
export function unvouchedReads(
  reads: readonly WebRead[] | undefined,
  trustedThrough: number | null | undefined,
): readonly WebRead[] {
  const vouched = trustedThrough ?? 0;
  return (reads ?? []).filter((read) => read.seq > vouched);
}

/**
 * One read as a card row: its title, then its URL, both web content and both sanitised.
 *
 * Each half is flattened to one row (`singleRow`, which sanitises and then turns a line break
 * into a space). The card reserves exactly one row per read, so a title carrying its own line
 * break must not buy a second physical row — one it could use to spell an option line the
 * person was never offered. A URL never holds a line break either, so a stored one is flattened
 * the same way rather than left to Ink's wrapping.
 */
function readRow(read: WebRead): string {
  return `${singleRow(read.title)}${READ_SEPARATOR}${singleRow(read.url)}`;
}

/**
 * The rows a web-exposure card lists for `reads`: the newest `WEB_READ_ROWS` of them, newest
 * last, and one `+N earlier` row above them naming the reads that did not fit.
 */
export function webReadRowTexts(reads: readonly WebRead[]): readonly string[] {
  const kept = reads.slice(-WEB_READ_ROWS);
  const earlier = reads.length - kept.length;
  const rows = kept.map(readRow);
  return earlier > 0 ? [`+${earlier} earlier`, ...rows] : rows;
}

/** The text's first code points that fit `limit` columns. Iterating a string takes code points, so a surrogate pair is never split. */
function takeStart(text: string, limit: number): string {
  let kept = "";
  let used = 0;
  for (const point of text) {
    const width = displayWidth(point);
    if (used + width > limit) break;
    kept += point;
    used += width;
  }
  return kept;
}

/** The text's last code points that fit `limit` columns, in their original order. */
function takeEnd(text: string, limit: number): string {
  let kept = "";
  let used = 0;
  for (const point of Array.from(text).reverse()) {
    const width = displayWidth(point);
    if (used + width > limit) break;
    kept = point + kept;
    used += width;
  }
  return kept;
}

/** `text` cut at its end to at most `limit` columns, by code point, marking the cut with `…`. */
export function cutEnd(text: string, limit: number): string {
  if (displayWidth(text) <= limit) return text;
  const room = limit - CUT_WIDTH;
  return room < 0 ? "" : `${takeStart(text, room)}${CUT}`;
}

/** `text` cut in the middle to at most `limit` columns, keeping its start and its end. */
function cutMiddle(text: string, limit: number): string {
  if (displayWidth(text) <= limit) return text;
  const room = limit - CUT_WIDTH;
  if (room < 0) return "";
  const head = Math.ceil(room / 2);
  return `${takeStart(text, head)}${CUT}${takeEnd(text, room - head)}`;
}

/** What a URL's host reads as: the scheme and the authority, with nothing after them. */
const URL_ORIGIN = /^[a-zA-Z][a-zA-Z\d+.-]*:\/\/[^/?#]+/;

/**
 * A URL cut to at most `limit` columns with its host and its last path segment kept — the two
 * halves a person recognises a link by, one at each end. A URL that fits is drawn whole; one
 * whose host and page name do not both fit is cut in the middle instead, which keeps the same
 * "it continues here" reading without pretending the host is complete.
 */
export function cutUrl(url: string, limit: number): string {
  if (displayWidth(url) <= limit) return url;
  const origin = URL_ORIGIN.exec(url)?.[0] ?? "";
  const rest = url.slice(origin.length);
  const leafAt = rest.lastIndexOf("/") + 1;
  const leaf = rest.slice(leafAt);
  if (origin === "" || leafAt === 0 || leaf === "") return cutMiddle(url, limit);
  const glued = `${origin}/${CUT}/${leaf}`;
  return displayWidth(glued) <= limit ? glued : cutMiddle(url, limit);
}

/**
 * One read row cropped to the columns a card of `width` draws in: the title at most half of
 * them, the URL the rest. The title's half-width limit holds whatever the rest of the row does
 * — a page title is a page's own words and must not take the row over, however short its URL —
 * and the columns it gives up are the URL's to use.
 */
export function cropReadRow(row: string, width: number): string {
  const separatorAt = row.lastIndexOf(READ_SEPARATOR);
  // The `+N earlier` row names no read, so it has no title/URL split to respect.
  if (separatorAt < 0) return cutEnd(row, width);
  const title = cutEnd(row.slice(0, separatorAt), Math.floor(width / 2));
  const room = width - displayWidth(title) - displayWidth(READ_SEPARATOR);
  // No room left for a URL: the row is the title it was bounded to, never the original row cut
  // again — that would hand the title back the columns its half-width limit took away.
  if (room <= 0) return title;
  return `${title}${READ_SEPARATOR}${cutUrl(row.slice(separatorAt + READ_SEPARATOR.length), room)}`;
}

/**
 * The rows a card draws above its options: one row per read it lists, cropped so each is one
 * row of the card, and toned down — the reads are the evidence behind the grants, not the ask.
 */
export function webReadRowLines(model: AskCardApproval | AskCardChoice, context: LayoutContext): readonly StyledLine[] {
  if (model.kind !== "approval") return [];
  return model.webReadRows.map((row) => [styled(cropReadRow(row, context.width), { color: "muted" })]);
}

/**
 * The options a web-exposure ask offers: `base` — `Yes` and `No`, the two an ask that cannot be
 * remembered gets — with the grants its row admits inserted before the denial, renumbered so
 * the card numbers them as it draws them.
 *
 * A grant needs its row AND its own precondition: the escape grant answers the three rows that
 * leave the sandbox, and the until-read grant answers every row but an unseen URL — approving
 * that fetch records a read itself, so the trust would end the moment it began — and only while
 * the card lists a read the person can actually vouch for. A row-less ask keeps Yes and No.
 */
export function webAskOptions(
  base: readonly AskOption[],
  row: WebGuardRow | undefined,
  reads: number,
): readonly AskOption[] {
  if (row === undefined) return base;
  const grants: readonly AskOption[] = [
    ...(ESCAPE_ROWS.has(row) ? [{ index: 0, label: ASK_WEB_ESCAPE, choice: "allow_web_escape" as const }] : []),
    ...(row !== UNSEEN_URL && reads > 0
      ? [{ index: 0, label: ASK_WEB_UNTIL_READ, choice: "allow_web_until_read" as const }]
      : []),
  ];
  const denial = base.at(-1);
  if (grants.length === 0 || denial === undefined) return base;
  return [...base.slice(0, -1), ...grants, denial].map((option, at) => ({ ...option, index: at + 1 }));
}

/** The web fields of an approval card: the rows it lists, and the count a grant is applied through. */
export interface WebCardFields {
  /** The reads the card lists, oldest last; empty for an ask that is not about web exposure. */
  readonly webReadRows: readonly string[];
  /** The read count the card drew; absent on an ask that offers no grant. */
  readonly webReadCount?: number;
}

/**
 * What a web-exposure ask puts on its card beyond its own words. Only a web-exposure ask lists
 * reads: every other approval is about a tool call, and a row of another session's web reads
 * under it would name a cause it does not have.
 */
export function webCardFields(
  ask: ChatApproval,
  options: { readonly webReads?: readonly WebRead[]; readonly webReadCount?: number },
): WebCardFields {
  if (ask.webExposure !== true) return { webReadRows: [] };
  const reads = options.webReads ?? [];
  return { webReadRows: webReadRowTexts(reads), webReadCount: options.webReadCount ?? 0 };
}

/**
 * The session's live exposure as the card's own inputs: the reads the person has not vouched
 * for, and how many read events the session has counted. A session with no web — or one whose
 * metadata predates the trust fields — reads as nothing, which offers no until-read grant.
 */
export function webCardOptions(web: SessionMeta["web"] | undefined): {
  readonly webReads: readonly WebRead[];
  readonly webReadCount: number;
} {
  return { webReads: unvouchedReads(web?.reads, web?.trustedThrough), webReadCount: web?.readCount ?? 0 };
}

/**
 * The read count a choice is applied through: the count the card drew, and only for a grant.
 * `allow_once` and `deny` carry none — a number on them would read as a grant the person never
 * gave — and a choice card has no count of its own to carry.
 */
export function webGrantReadCount(model: AskCardModel, choice: AskChoice): number | undefined {
  if (!GRANT_CHOICES.has(choice)) return undefined;
  return model.kind === "approval" ? model.webReadCount : undefined;
}

/** The four things one choice needs: who answers it, which ask it is, the drawn card, and the choice. */
export interface ResolveAskInput {
  readonly controller: ChatAskController;
  readonly ask: ChatPendingAsk;
  readonly model: AskCardModel;
  readonly choice: AskChoice;
}

/**
 * Answer the card's ask with `choice`. A grant is applied through the read count the card drew
 * — never a newer count read at keypress — so the trust the person gave covers exactly the
 * reads they were shown (US-005). Every other choice, and every non-grant, is answered with
 * the two arguments it always took.
 */
export function resolveAsk(input: ResolveAskInput): void {
  const { controller, ask, choice } = input;
  const through = webGrantReadCount(input.model, choice);
  if (through === undefined) controller.resolve(ask.requestId, choice);
  else controller.resolve(ask.requestId, choice, through);
}
