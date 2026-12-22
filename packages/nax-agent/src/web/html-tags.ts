/**
 * The tag tokenizer: where a tag starts, where it ends, and the tag's own name and attributes.
 *
 * Both ends are found by a quote-aware scan, which is what keeps an attribute that holds a `>`
 * (`title="a>b"`) or a tag-shaped value (`<script data-note="> </script>">`) from being read as
 * the end of the tag or the start of another one.
 *
 * The scan is bounded on purpose. A page a caller controls can hold tens of thousands of `<`
 * that no `>` ever closes, and the walk reading them is synchronous -- neither a fetch deadline
 * nor an abort signal can cut it short. So the closing `>` of a tag is looked up in a table of
 * every position and open-quote state: the answer at a position depends only on the suffix, so
 * filling the table once per string (right to left) makes every read constant time and a whole
 * walk linear. A capped scan length would not do instead: a legitimate tag with a 100 KB
 * `src="data:..."` attribute is still a tag.
 */

/** A tag the tokenizer read: its name, its raw attribute text, and where it ends in the page. */
export interface Tag {
  readonly name: string;
  readonly attrs: string;
  readonly closing: boolean;
  readonly end: number;
}

/** Where a tag sits: the tag itself, and the index of its own `<`. */
export interface TagHit {
  readonly tag: Tag;
  readonly start: number;
}

/**
 * The tags of one string, read through a tag-end table shared by the whole walk. The table
 * belongs to the string, not the conversion: each walk walks its own string.
 */
export interface TagScan {
  readonly html: string;
  /** The tag whose `<` stands at `start`, or `null` when the page ends before its `>`. */
  read(start: number): Tag | null;
  /** The first tag at or after `from`, with the index it starts at, or `null` for none. */
  next(from: number): TagHit | null;
}

/** A tag name, allowing the closing slash to lead. */
const TAG_NAME = /^\s*\/?\s*([a-zA-Z][a-zA-Z0-9:-]*)/;

/** What may follow a `<` for a tag to start there; anything else makes the `<` text. */
const TAG_START = /[a-zA-Z/!?]/;

/** The three characters the tag-end table reacts to, as char codes: `>`, `"` and `'`. */
const CODE_GREATER = 0x3e;
const CODE_DOUBLE = 0x22;
const CODE_SINGLE = 0x27;

/**
 * The tag reader for one string. `next` is the tokenizer's own scan, so a `<` inside a quoted
 * attribute is text and not the start of another tag; `read` answers from the tag-end table,
 * which is built on the first read so a page with no tag in it never pays for one.
 */
export function scanTags(html: string): TagScan {
  const stride = html.length + 1;
  let ends: Int32Array | null = null;
  const read = (start: number): Tag | null => {
    ends ??= fillTagEnds(html, stride);
    const close = ends[start + 1];
    return close < 0 ? null : buildTag(html.slice(start + 1, close), close + 1);
  };
  const next = (from: number): TagHit | null => {
    for (let cursor = from; cursor < html.length; ) {
      const start = html.indexOf("<", cursor);
      if (start === -1) return null;
      const tag = TAG_START.test(html.charAt(start + 1)) ? read(start) : null;
      if (tag !== null) return { tag, start };
      cursor = start + 1;
    }
    return null;
  };
  return { html, read, next };
}

/**
 * The first opening or closing tag of that exact name at or after `from`. Each tag the page
 * holds is read once for the whole search, so finding a closing tag never restarts inside the
 * markup it already passed.
 */
export function findTag(scan: TagScan, from: number, name: string, closing: boolean): TagHit | null {
  for (let hit = scan.next(from); hit !== null; hit = scan.next(hit.tag.end)) {
    if (hit.tag.name === name && hit.tag.closing === closing) return hit;
  }
  return null;
}

/**
 * The closing `>` of a tag for every position and open-quote state, filled right to left: the
 * answer at a position follows from the one at the next position, except at the three characters
 * that change it. A state's last column is the "no `>` left" sentinel.
 */
function fillTagEnds(html: string, stride: number): Int32Array {
  const ends = new Int32Array(3 * stride).fill(-1);
  for (let at = html.length - 1; at >= 0; at--) {
    const char = html.charCodeAt(at);
    const plain = ends[at + 1];
    const inSingle = ends[stride + at + 1];
    const inDouble = ends[2 * stride + at + 1];
    ends[stride + at] = char === CODE_SINGLE ? plain : inSingle;
    ends[2 * stride + at] = char === CODE_DOUBLE ? plain : inDouble;
    ends[at] = char === CODE_GREATER ? at : char === CODE_DOUBLE ? inDouble : char === CODE_SINGLE ? inSingle : plain;
  }
  return ends;
}

/** Split a tag's body into the name it opens or closes and the attributes behind it. */
function buildTag(body: string, end: number): Tag {
  const match = TAG_NAME.exec(body);
  const name = match === null ? "" : match[1];
  return { name: name.toLowerCase(), attrs: body, closing: body.trimStart().startsWith("/"), end };
}
