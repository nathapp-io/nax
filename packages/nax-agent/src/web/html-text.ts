/**
 * Web content: static HTML reduced to the text a model can read, its title and its links.
 *
 * This is a hand-written converter, not a parser. nax-agent publishes to npm with a short
 * dependency list, and a page fetch is not worth another one, so the rules are the ones the
 * web tool family actually needs: the contents of `script`, `style`, `noscript`, `template`,
 * `svg` and the page's chrome never reach the text; block elements break the line, headings
 * become `#` lines, list items become `- ` lines and a `pre` block keeps its spacing inside a
 * fence. Everything else is text, and its entities are decoded once.
 *
 * The one piece of state the conversion carries is the link stack: an `<a href>` opens it and
 * its `</a>` closes it, so the absolute URL lands beside the link's own text and is collected,
 * in first-seen order, for the caller to record. Resolving goes through `normalizeWebUrl`, the
 * subsystem's single spelling of a URL, so a link here and a URL in the seen-URL set cannot
 * disagree about the same destination.
 *
 * Text shaping is a second pass over the rendered string, deliberately: a decoder that ran
 * before the tags were read would turn `&lt;script&gt;` back into a tag, and one that ran
 * before the collapse would leave `&nbsp;` runs uncollapsed. `pre` content is lifted out
 * before that pass and put back after it, which is what keeps its spacing intact.
 *
 * Every walk reads a tag through the tokenizer's tag-end table, and finds a `title` or a `pre`
 * closing tag by walking the tags once rather than by a pattern that restarts inside them. A
 * page the caller controls is the reason: `"<a '"` repeated is 200 KB of unterminated tags,
 * every one of which the page's tail would otherwise be scanned for, once per `<`, and the
 * whole conversion is synchronous -- neither the fetch deadline nor an abort signal can cut
 * that short.
 */

import { normalizeWebUrl } from "./content.ts";
import { findTag, scanTags, type Tag, type TagScan } from "./html-tags.ts";

/** What one page reduces to: a title when it has one, the readable text, and its links. */
export interface HtmlText {
  readonly title?: string;
  readonly text: string;
  readonly links: readonly string[];
}

/**
 * Non-raw-text elements whose contents are not page text: fallbacks and an embedded
 * vector rendering that is an image in everything but name.
 */
const HIDDEN_TAGS: readonly string[] = ["noscript", "template", "svg"];

/**
 * The hidden elements whose contents are raw text. No tag opens or closes inside one until its
 * own closing tag, so `var a = "<script>"` in a script is text rather than a nested element.
 */
const RAW_TEXT_TAGS: ReadonlySet<string> = new Set(["script", "style"]);

/**
 * The page's chrome and metadata. Dropped after the title has been read out of it, which is
 * the one thing in a `head` a reader wants.
 */
const CHROME_TAGS: readonly string[] = ["head", "title", "nav", "footer"];

/** An HTML comment, including one left unterminated at the end of the page. */
const COMMENT = /<!--[\s\S]*?(?:-->|$)/g;

/**
 * The marker a lifted-out `pre` block leaves behind. It is a private-use character, which no
 * page has a reason to carry, and every occurrence is stripped from the page before anything
 * else runs -- so a page cannot forge a placeholder and have its text replaced.
 */
const MARK = "\uE000";

/** Every marker the page arrived with, removed so a placeholder cannot be forged. */
const MARK_IN_PAGE = /\uE000/g;

/** The newline a `pre` block's own source indentation starts with, which browsers drop too. */
const PRE_LEADING_NEWLINE = /^\r?\n/;

/** Where a lifted-out `pre` block sits, until it is put back. */
const PRE_PLACEHOLDER = /\uE000(\d+)\uE000/g;

/** The fence a `pre` block is rendered inside. */
const FENCE = "```";

/** Elements that open a line of their own, other than headings and list items. */
const BLOCK_TAGS: ReadonlySet<string> = new Set(["p", "div", "section", "article", "br", "tr"]);

/** A heading, capturing its level. */
const HEADING_TAG = /^h([1-6])$/;

/**
 * What an attribute name may start with, what it may continue with, and what ends a bare value.
 * Character classes, not a pattern over the whole attribute run: a pattern that can restart its
 * name at every position in `"a".repeat(200000)` re-reads the run a million times over.
 */
const ATTR_NAME_START = /[a-zA-Z_:]/;

/** What an attribute name may continue with. */
const ATTR_NAME_CHAR = /[-a-zA-Z0-9_:.]/;

/** What ends a bare attribute value. */
const ATTR_BARE_END = /[\s"'=<>`]/;

/** Any whitespace character, as the attribute grammar reads it. */
const SPACE = /\s/;

/** A character reference: decimal, hexadecimal, or a named entity. */
const ENTITY = /&(#[0-9]+|#[xX][0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g;

/**
 * The named entities this converter decodes. Only the ones a static page is written with are
 * here: an unknown name is left as written rather than guessed at, because turning `&lang;`
 * into a guess would be worse than leaving it legible. `nbsp` decodes to a space, not to
 * U+00A0, so that a run of them collapses like any other space.
 */
const NAMED_ENTITIES: ReadonlyMap<string, string> = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
]);

/** The largest code point a character reference may name. */
const MAX_CODE_POINT = 0x10ffff;

/** The line item marker. */
const LIST_ITEM_MARKER = "- ";

/** The newline every block element emits on both sides of its contents. */
const BREAK = "\n";

/** Every open `<a>`, in document order; `null` for one whose href named no destination. */
interface OpenLink {
  readonly url: string;
  readonly at: number;
}

/** Everything one conversion accumulates while the page is walked. */
interface RenderState {
  readonly out: string[];
  readonly links: string[];
  readonly seen: Set<string>;
  readonly openLinks: (OpenLink | null)[];
  readonly baseUrl: string;
}

/**
 * Convert an HTML page to the text a model reads, the title it declares and every http(s)
 * link on it, resolved against `baseUrl` and collected in first-seen order.
 */
export function htmlToText(html: string, baseUrl: string): HtmlText {
  const visible = dropElements(dropRawText(html.replace(MARK_IN_PAGE, "").replace(COMMENT, "")), HIDDEN_TAGS);
  const title = readTitle(visible);
  const { body, blocks } = liftPres(dropElements(visible, CHROME_TAGS));
  const state: RenderState = { out: [], links: [], seen: new Set(), openLinks: [], baseUrl };
  renderInto(body, state);
  const text = putPresBack(shapeText(decodeEntities(state.out.join(""))), blocks);
  return title === undefined ? { text, links: state.links } : { title, text, links: state.links };
}

/**
 * Remove the named elements, contents included. A paired element goes whole, however deeply it
 * nests copies of itself; an element the page never closes takes the rest of the page with it,
 * because what follows it is its own contents rather than page text.
 */
function dropElements(html: string, tags: readonly string[]): string {
  return tags.reduce((text, tag) => dropElement(text, tag), html);
}

/** Remove one element's paired form, then any tag of that exact name left over. */
function dropElement(html: string, tag: string): string {
  return dropLoneTags(dropPaired(html, tag), tag);
}

/**
 * Remove script and style elements in one document-order walk. No tag is recognised inside
 * either until its own closing tag, so tag-shaped code or CSS cannot hide a later opening or
 * create a fake element. Each raw-text body is skipped before ordinary tokenization resumes.
 *
 * Both ends are found by the quote-aware tokenizer, which is what keeps an attribute that holds
 * a `>` and a tag-shaped value (`<script data-note="> </script>">`) from being read as the end
 * of the tag or the start of the element's closing tag.
 *
 * An opening tag with no closing tag takes the rest of the page with it: the page stopped inside
 * the element -- a byte cap lands there as readily as a malformed document does -- so what
 * follows is that element's own code or style, not page text, and none of it is a link.
 */
function dropRawText(html: string): string {
  const scan = scanTags(html);
  const out: string[] = [];
  let cursor = 0;
  let keepFrom = 0;
  while (cursor < html.length) {
    const open = scan.next(cursor);
    if (open === null) break;
    cursor = open.tag.end;
    if (!RAW_TEXT_TAGS.has(open.tag.name)) continue;
    out.push(html.slice(keepFrom, open.start));
    const close = open.tag.closing ? open.tag.end : rawTextEnd(scan, open.tag.end, open.tag.name);
    // Never closed: everything from the opening tag on is the element's own contents.
    if (close === null) return out.join("");
    keepFrom = close;
    cursor = close;
  }
  out.push(html.slice(keepFrom));
  return out.join("");
}

/**
 * Where a `tag` element's own closing tag ends, at or after `from`; `null` when the page has no
 * such tag left, in which case the element runs to the end of the page.
 *
 * Only an end tag of exactly that name counts: a browser ends raw text at `</script` followed by
 * whitespace, a slash or the tag's `>`, so `</scriptx>` stays part of the contents.
 */
function rawTextEnd(scan: TagScan, from: number, tag: string): number | null {
  const closing = new RegExp(`</${tag}`, "gi");
  closing.lastIndex = from;
  for (let found = closing.exec(scan.html); found !== null; found = closing.exec(scan.html)) {
    const after = scan.html.charAt(found.index + found[0].length);
    if (after !== "" && !/[\s/>]/.test(after)) continue;
    const end = scan.read(found.index);
    if (end === null) return null;
    if (end.closing && end.name === tag) return end.end;
  }
  return null;
}

/**
 * Remove every tag of exactly that name, opening or closing, wherever it is left over: the tag
 * of an element whose contents were already dropped, and a closing tag that opens nothing. A
 * name that only starts with the tag's (`<script-demo>`) is a different element and is kept.
 */
function dropLoneTags(html: string, tag: string): string {
  const scan = scanTags(html);
  const out: string[] = [];
  let cursor = 0;
  let keepFrom = 0;
  while (cursor < html.length) {
    const found = scan.next(cursor);
    if (found === null) break;
    cursor = found.tag.end;
    if (found.tag.name !== tag) continue;
    out.push(html.slice(keepFrom, found.start));
    keepFrom = found.tag.end;
  }
  out.push(html.slice(keepFrom));
  return out.join("");
}

/**
 * Remove every complete `tag` element, contents and nested copies included. Depth is counted
 * rather than matched with a non-greedy pattern: truncating at the first closing tag would
 * leave a nested element's own contents behind, and `<template><template>t</template>leak` is
 * exactly the shape a copied framework fragment has.
 *
 * An element still open when the page ends is removed to the end of the page, not just its tags:
 * the page stopped inside it, so the tail is its contents.
 *
 * The tags are the tokenizer's, the same walk `dropRawText` and `dropLoneTags` use, so a `>` or a
 * tag-shaped value inside a quoted attribute is never mistaken for a tag boundary.
 */
function dropPaired(html: string, tag: string): string {
  const scan = scanTags(html);
  const out: string[] = [];
  let cursor = 0;
  let keepFrom = 0;
  let openedAt = 0;
  let depth = 0;
  while (cursor < html.length) {
    const found = scan.next(cursor);
    if (found === null) break;
    cursor = found.tag.end;
    if (found.tag.name !== tag) continue;
    if (!found.tag.closing) {
      if (depth === 0) openedAt = found.start;
      depth++;
      continue;
    }
    if (depth === 0) continue;
    depth--;
    if (depth > 0) continue;
    out.push(html.slice(keepFrom, openedAt));
    keepFrom = found.tag.end;
  }
  // An element still open when the page ends holds the rest of it: its contents are not text,
  // so the tail from its opening tag goes with it rather than becoming readable page content.
  out.push(html.slice(keepFrom, depth === 0 ? html.length : openedAt));
  return out.join("");
}

/** The document's title, decoded and on one line; `undefined` when it has none worth reading. */
function readTitle(html: string): string | undefined {
  const scan = scanTags(html);
  const open = findTag(scan, 0, "title", false);
  if (open === null) return undefined;
  const close = findTag(scan, open.tag.end, "title", true);
  if (close === null) return undefined;
  const title = collapseInline(decodeEntities(html.slice(open.tag.end, close.start)));
  return title === "" ? undefined : title;
}

/** Text on one line: every whitespace run becomes a single space, then both ends are trimmed. */
function collapseInline(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Lift every `pre` block out of the page, leaving a placeholder where it stood. The block is
 * rendered now, while its spacing is still its own; the placeholder survives text shaping,
 * which is the whole point of lifting it out first.
 *
 * A block ends at the first `</pre>` after its own opening tag, and a `pre` the page never
 * closes is not a block: its contents stay in the text, as the page's other unterminated markup
 * does.
 */
function liftPres(html: string): { readonly body: string; readonly blocks: readonly string[] } {
  const scan = scanTags(html);
  const blocks: string[] = [];
  const out: string[] = [];
  let cursor = 0;
  let keepFrom = 0;
  while (cursor < html.length) {
    const open = findTag(scan, cursor, "pre", false);
    if (open === null) break;
    const close = findTag(scan, open.tag.end, "pre", true);
    if (close === null) break;
    out.push(html.slice(keepFrom, open.start), `${BREAK}${preToken(blocks.length)}${BREAK}`);
    blocks.push(fencePre(html.slice(open.tag.end, close.start)));
    keepFrom = close.tag.end;
    cursor = keepFrom;
  }
  out.push(html.slice(keepFrom));
  return { body: out.join(""), blocks };
}

/** The placeholder standing in for the `index`-th lifted-out `pre` block. */
function preToken(index: number): string {
  return `${MARK}${index}${MARK}`;
}

/** One `pre` block as a fenced code block, its spacing and entities kept as written. */
function fencePre(content: string): string {
  const text = decodeEntities(content.replace(PRE_LEADING_NEWLINE, "")).trimEnd();
  return `${FENCE}${BREAK}${text}${BREAK}${FENCE}`;
}

/** Put the lifted-out `pre` blocks back where their placeholders stand. */
function putPresBack(text: string, blocks: readonly string[]): string {
  return text.replace(PRE_PLACEHOLDER, (_match: string, index: string) => blocks.at(Number(index)) ?? "");
}

/**
 * Shape the rendered text: line endings unified, horizontal whitespace collapsed, no space
 * left hugging a newline, and a run of blank lines reduced to one.
 */
function shapeText(text: string): string {
  return text
    .replace(/\r\n?/g, BREAK)
    .replace(/[^\S\n]+/g, " ")
    .replace(/ ?\n ?/g, BREAK)
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Decode the character references this converter knows, in a single pass, so a decoded
 * reference is never decoded again: `&amp;lt;` is the text `&lt;`, not a `<`.
 */
function decodeEntities(text: string): string {
  return text.replace(ENTITY, (match: string, body: string) => decodeEntity(body) ?? match);
}

/** One character reference's decoded text, or `null` when it names nothing this decodes. */
function decodeEntity(body: string): string | null {
  if (!body.startsWith("#")) return NAMED_ENTITIES.get(body) ?? null;
  const isHex = body.charAt(1) === "x" || body.charAt(1) === "X";
  const code = Number.parseInt(isHex ? body.slice(2) : body.slice(1), isHex ? 16 : 10);
  // 0 is refused rather than decoded: an invisible character the page cannot show is not
  // text, and the marker that stands in for a `pre` block must stay unforgeable.
  return Number.isInteger(code) && code > 0 && code <= MAX_CODE_POINT ? String.fromCodePoint(code) : null;
}

/** Walk the page, emitting text and line breaks, and collecting the links it names. */
function renderInto(html: string, state: RenderState): void {
  const scan = scanTags(html);
  let cursor = 0;
  let hit = scan.next(cursor);
  while (hit !== null) {
    if (hit.start > cursor) state.out.push(html.slice(cursor, hit.start));
    applyTag(hit.tag, state);
    cursor = hit.tag.end;
    hit = scan.next(cursor);
  }
  if (cursor < html.length) state.out.push(html.slice(cursor));
}

/** Emit what one tag means for the text: a break, a heading, a list marker, or nothing. */
function applyTag(tag: Tag, state: RenderState): void {
  if (tag.name === "li") {
    state.out.push(tag.closing ? BREAK : LIST_ITEM_MARKER);
    return;
  }
  const heading = HEADING_TAG.exec(tag.name);
  if (heading !== null) {
    state.out.push(tag.closing ? BREAK : `${BREAK}${"#".repeat(Number(heading[1]))} `);
    return;
  }
  if (BLOCK_TAGS.has(tag.name)) {
    state.out.push(BREAK);
    return;
  }
  if (tag.name === "a") {
    applyAnchor(tag, state);
    return;
  }
}

/**
 * Open a link, or close it by writing its absolute URL beside the text it wrapped. Every
 * `<a>` is pushed, including one that records nothing, so each closing tag pairs with its own
 * opening tag rather than with an enclosing link.
 */
function applyAnchor(tag: Tag, state: RenderState): void {
  if (tag.closing) {
    closeAnchor(state);
    return;
  }
  const href = attributeValue(tag.attrs, "href");
  const url = href === null ? null : absoluteLink(href, state.baseUrl);
  if (url !== null && !state.seen.has(url)) {
    state.seen.add(url);
    state.links.push(url);
  }
  state.openLinks.push(url === null ? null : { url, at: state.out.length });
}

/**
 * Close the innermost open link. A link with no text of its own renders as its URL alone,
 * which is what an image-only or icon-only link leaves behind.
 */
function closeAnchor(state: RenderState): void {
  const open = state.openLinks.pop();
  if (open === undefined || open === null) return;
  const text = state.out.slice(open.at).join("").trim();
  state.out.push(text === "" ? open.url : ` (${open.url})`);
}

/** One attribute as the page wrote it: its name, its value, and where that value ends. */
interface Attribute {
  readonly name: string;
  readonly value: string;
  readonly end: number;
}

/**
 * One attribute's value as the page wrote it; `null` when the attribute is absent. An empty
 * value counts as absent: it names no destination, so there is nothing to record. The first
 * attribute of that name wins, and the scan resumes where each attribute it read ended, so the
 * attribute text is walked once however long a run the page puts in it.
 */
function attributeValue(attrs: string, name: string): string | null {
  let from = 0;
  while (from < attrs.length) {
    const eq = attrs.indexOf("=", from);
    if (eq === -1) return null;
    const attribute = attributeAt(attrs, eq, from);
    if (attribute === null) {
      from = eq + 1;
      continue;
    }
    if (attribute.name.toLowerCase() === name) return attribute.value === "" ? null : attribute.value;
    from = attribute.end;
  }
  return null;
}

/** The attribute whose `=` stands at `eq`; `null` when no name leads to it or no value follows. */
function attributeAt(attrs: string, eq: number, from: number): Attribute | null {
  const name = attributeName(attrs, eq, from);
  if (name === null) return null;
  const valueAt = skipSpace(attrs, eq + 1);
  const quote = attrs.charAt(valueAt);
  if (quote === '"' || quote === "'") {
    const close = attrs.indexOf(quote, valueAt + 1);
    return close === -1 ? null : { name, value: attrs.slice(valueAt + 1, close), end: close + 1 };
  }
  let end = valueAt;
  while (end < attrs.length && !ATTR_BARE_END.test(attrs.charAt(end))) end++;
  return end === valueAt ? null : { name, value: attrs.slice(valueAt, end), end };
}

/**
 * The name of the attribute ending at the `=` in `eq`, or `null` when no name can reach it. The
 * run of name characters is read once from the `=`: the name is the run's first character that
 * may start one, which is the match a leftmost-first search would have found. Nothing before
 * `from` counts, because the attribute before it consumed those characters as its own value.
 */
function attributeName(attrs: string, eq: number, from: number): string | null {
  let end = eq - 1;
  while (end >= from && SPACE.test(attrs.charAt(end))) end--;
  if (end < from || !ATTR_NAME_CHAR.test(attrs.charAt(end))) return null;
  let start = end;
  while (start > from && ATTR_NAME_CHAR.test(attrs.charAt(start - 1))) start--;
  while (start <= end && !ATTR_NAME_START.test(attrs.charAt(start))) start++;
  return start > end ? null : attrs.slice(start, end + 1);
}

/** The first index at or after `from` that is not whitespace. */
function skipSpace(text: string, from: number): number {
  let at = from;
  while (at < text.length && SPACE.test(text.charAt(at))) at++;
  return at;
}

/**
 * An href as the absolute URL this subsystem records, or `null` when it names no destination
 * worth recording: an in-page anchor (which resolves to the page itself, fragment stripped),
 * a non-http(s) scheme such as `mailto:`, or an href that will not resolve against the base.
 */
function absoluteLink(href: string, baseUrl: string): string | null {
  const target = decodeEntities(href).trim();
  if (target === "" || target.startsWith("#")) return null;
  try {
    return normalizeWebUrl(new URL(target, baseUrl).href);
  } catch {
    // An unparseable base, or an href that cannot be resolved against it, costs the link
    // its recorded URL only: the text it wrapped still renders.
    return null;
  }
}
