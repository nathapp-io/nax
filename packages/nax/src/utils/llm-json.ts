/**
 * LLM JSON Extraction Utilities
 *
 * Shared utilities for extracting and cleaning JSON from LLM responses,
 * and for building prompts that request JSON output.
 *
 * LLMs frequently wrap JSON in markdown fences, add preamble/postamble text,
 * or include trailing commas — these utilities handle all common patterns.
 */

/**
 * Extract JSON from a markdown code block.
 *
 * Non-anchored — handles preamble text before the fence (common LLM behavior).
 *
 * Handles:
 *   ```json ... ```
 *   ``` ... ```
 *
 * Returns the input unchanged if no code block is detected.
 */
export function extractJsonFromMarkdown(text: string): string {
  const match = text.match(/```(?:json)?\s*\n([\s\S]*?)\n?\s*```/);
  if (match) {
    return match[1] ?? text;
  }
  return text;
}

/**
 * Strip trailing commas before closing braces/brackets.
 * e.g. `{"a":1,}` → `{"a":1}`
 *
 * Common LLM quirk especially in truncated or partial responses.
 *
 * Only *structural* commas are removed. The scan tracks JSON string literals
 * (honouring backslash escapes) and leaves their contents byte-for-byte
 * intact: a trailing comma is syntax, but the same characters inside a string
 * value are data — an acceptance criterion quoting `{a: 1,}`, a review finding
 * quoting an array literal. A plain `/,\s*([}\]])/g` replace cannot tell the
 * two apart, and because its rewrite still parses, the corruption is silent.
 *
 * Degenerate input: an odd number of unescaped quotes (truncated LLM output
 * with a stray quote) flips `inString` to true at the unbalanced position
 * and leaves it true through the rest of the input. The mask marks every
 * subsequent character as "inside a string", so structural trailing commas
 * after the unbalanced quote are *not* stripped. This is intentional —
 * leaving them in makes the output fail JSON.parse, and the caller falls
 * back to the next parseLLMJson tier. Optimising this case is out of scope;
 * a stray quote in LLM output already indicates truncation worth retrying.
 */
export function stripTrailingCommas(text: string): string {
  const insideString = markStringLiteralSpans(text);

  // The `\s*` between the comma and the closer cannot contain a quote, so a
  // structural-looking match can only be spurious if the COMMA itself sits
  // inside a string — one mask lookup is enough to decide.
  return text.replace(/,\s*([}\]])/g, (match, closer: string, offset: number) =>
    insideString[offset] ? match : closer,
  );
}

/**
 * One linear pass marking every index that falls inside a JSON string literal
 * (quotes themselves excluded), honouring backslash escapes.
 */
function markStringLiteralSpans(text: string): Uint8Array {
  const mask = new Uint8Array(text.length);
  let inString = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);

    if (inString) {
      if (ch === 0x5c /* \ */) {
        // Skip the escaped character so an escaped quote or an escaped
        // backslash cannot be mistaken for the string terminator.
        mask[i] = 1;
        if (i + 1 < text.length) mask[i + 1] = 1;
        i++;
        continue;
      }
      if (ch === 0x22 /* " */) {
        inString = false;
        continue;
      }
      mask[i] = 1;
      continue;
    }

    if (ch === 0x22 /* " */) inString = true;
  }

  return mask;
}

/**
 * Extract the first top-level JSON object or array from free-form text.
 *
 * Useful when the LLM embeds valid JSON inside narration text without fences.
 * Finds the first `{` or `[` and the last matching `}` or `]`.
 *
 * Returns null if no JSON container is found.
 */
export function extractJsonObject(text: string): string | null {
  const objStart = text.indexOf("{");
  const arrStart = text.indexOf("[");

  // Determine which comes first
  let start: number;
  let closeChar: string;
  if (objStart === -1 && arrStart === -1) return null;
  if (objStart === -1) {
    start = arrStart;
    closeChar = "]";
  } else if (arrStart === -1) {
    start = objStart;
    closeChar = "}";
  } else if (objStart < arrStart) {
    start = objStart;
    closeChar = "}";
  } else {
    start = arrStart;
    closeChar = "]";
  }

  const end = text.lastIndexOf(closeChar);
  if (end <= start) return null;

  return text.slice(start, end + 1);
}

/**
 * Find the span of a balanced `{...}` or `[...]` container starting at
 * `openIndex`, tracking bracket nesting depth and string state (respecting
 * escaped quotes) so prose braces before or inside the real payload don't
 * mis-slice it. Returns the end index (inclusive) of the matching closer, or
 * -1 if the container never closes.
 */
function findBalancedSpanEnd(text: string, openIndex: number): number {
  const openChar = text[openIndex];
  const closeChar = openChar === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === openChar) {
      depth++;
    } else if (ch === closeChar) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Cap on candidate openers tried per call — each candidate's balanced-span
 *  scan is O(text.length), so an adversarial/malformed response with many
 *  bare `{`/`[` characters and no valid JSON must not become O(n^2) on the
 *  retry-storm path. */
const MAX_JSON_CANDIDATES = 50;

/** Container state after one linear scan of `text[from, to)`. */
interface ContainerScan {
  /** Closers for the containers still open, innermost last; null on a mismatched closer. */
  readonly closers: string[] | null;
  readonly inString: boolean;
  readonly escaped: boolean;
  /** Index of the last structural comma, or -1. */
  readonly lastComma: number;
  /** True when a container opened inside the range also closed inside it. */
  readonly closedOwnContainer: boolean;
}

/** `outerClosersOk`: a closer with nothing open closes a container opened before `from`. */
function scanContainers(text: string, from: number, to: number, outerClosersOk = false): ContainerScan {
  const closers: string[] = [];
  let inString = false;
  let escaped = false;
  let lastComma = -1;
  let closedOwnContainer = false;
  for (let i = from; i < to; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === "{" || ch === "[") {
      closers.push(ch === "{" ? "}" : "]");
    } else if (ch === "}" || ch === "]") {
      if (outerClosersOk && closers.length === 0) continue;
      if (closers.pop() !== ch) return { closers: null, inString, escaped, lastComma, closedOwnContainer };
      closedOwnContainer = true;
    } else if (ch === ",") {
      lastComma = i;
    }
  }
  return { closers, inString, escaped, lastComma, closedOwnContainer };
}

/** Parses as a non-empty object or array — an empty `{}` proves nothing about prose. */
function parsesAsNonEmptyContainer(candidate: string): boolean {
  try {
    const value: unknown = JSON.parse(stripTrailingCommas(candidate));
    return Array.isArray(value)
      ? value.length > 0
      : !!value && typeof value === "object" && Object.keys(value).length > 0;
  } catch {
    return false; // not repairable into JSON
  }
}

/**
 * True when the never-closed container opening at `openIndex` is a truncated
 * JSON payload: closing it makes it parse. A stray prose brace
 * (`Use { to open objects. Result: {"a":1}`) does not, which is what
 * separates the two.
 *
 * A length cap usually cuts mid-string or mid-key, so two repairs are tried:
 * close any open string and then every open container; failing that, cut back
 * to the last structural comma and close the containers open at that point.
 * The cut is only trusted when the discarded tail closes none of its own
 * containers: a real truncation leaves a dangling key or unfinished value
 * there, while prose quoting a JSON-like fragment is followed by the complete
 * payload. Each scan is linear, so a run of stray braces stays cheap.
 */
function isTruncatedJsonPayload(text: string, openIndex: number): boolean {
  const scan = scanContainers(text, openIndex, text.length);
  if (!scan.closers || scan.closers.length === 0) return false;
  const body = scan.escaped ? text.slice(openIndex, -1) : text.slice(openIndex);
  const closeAll = (closers: readonly string[]) => [...closers].reverse().join("");
  if (parsesAsNonEmptyContainer(`${body}${scan.inString ? '"' : ""}${closeAll(scan.closers)}`)) return true;
  if (scan.lastComma === -1) return false;
  if (scanContainers(text, scan.lastComma + 1, text.length, true).closedOwnContainer) return false;
  const atComma = scanContainers(text, openIndex, scan.lastComma).closers;
  return !!atComma && parsesAsNonEmptyContainer(text.slice(openIndex, scan.lastComma) + closeAll(atComma));
}

/** An inclusive `[start, end]` index range of `text`. */
type Span = readonly [number, number];

/** Result of a balanced-candidate scan. */
interface CandidateScan<T> {
  /** Parsed value of the first valid candidate, or undefined when none parsed. */
  readonly value: T | undefined;
  /** Index of a truncated payload's opener that stopped the scan, or -1. */
  readonly truncatedAt: number;
  /** Balanced candidates that did not parse, in order (#3115). */
  readonly failedSpans: readonly Span[];
}

/** The end of the span in `spans` (ordered, non-overlapping) that contains `index`, or -1. */
function endOfSpanContaining(spans: readonly Span[], index: number): number {
  for (const [start, end] of spans) {
    if (index < start) return -1;
    if (index <= end) return end;
  }
  return -1;
}

/** The parsed candidate, or undefined when it is not valid JSON. */
function parseCandidate<T>(candidate: string): T | undefined {
  try {
    return JSON.parse(stripTrailingCommas(candidate)) as T;
  } catch {
    return undefined;
  }
}

/**
 * Scan `text` for `openChar`/matching-closer candidates in order, and return
 * the parsed value of the first candidate whose balanced span is valid JSON.
 * This handles prose braces preceding the real payload (e.g.
 * `the { payload } was: {"a": 1}`) — the first candidate is structurally
 * balanced but not valid JSON, so the scan moves on to the next `{`.
 *
 * The scan stops at an opener that never closes when it is a truncated JSON
 * payload. Every later opener lies inside it, so its balanced span is a nested
 * fragment, not a top-level result (#2264: a verdict one `}` short parsed as
 * its inner `tests` object). An unmatched prose brace is skipped as before.
 *
 * A balanced candidate that does not parse is skipped whole, the openers inside
 * it included: each of those is a fragment of it, not a reply (#3115: one
 * unescaped quote made a compaction plan parse as its first `retire` entry).
 * Prose braces keep working because the real payload starts after them. The
 * same holds for `skip`, the spans an earlier scan found invalid. Only openers
 * before `limit` are considered.
 */
function parseFirstBalancedJsonCandidate<T>(
  text: string,
  openChar: "{" | "[",
  limit = text.length,
  skip: readonly Span[] = [],
): CandidateScan<T> {
  const failedSpans: Span[] = [];
  let candidates = 0;
  for (let i = 0; i < limit; i++) {
    if (text[i] !== openChar) continue;
    const skippedTo = endOfSpanContaining(skip, i);
    if (skippedTo !== -1) {
      i = skippedTo;
      continue;
    }
    if (candidates++ >= MAX_JSON_CANDIDATES) break;
    const end = findBalancedSpanEnd(text, i);
    if (end === -1) {
      if (isTruncatedJsonPayload(text, i)) return { value: undefined, truncatedAt: i, failedSpans };
      continue;
    }
    const value = parseCandidate<T>(text.slice(i, end + 1));
    if (value !== undefined) return { value, truncatedAt: -1, failedSpans };
    failedSpans.push([i, end]);
    i = end;
  }
  return { value: undefined, truncatedAt: -1, failedSpans };
}

/** JSON's named escapes for the control characters that have one. */
const CONTROL_CHAR_ESCAPES: Record<string, string> = {
  "\b": "\\b",
  "\f": "\\f",
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
};

/**
 * Escape control characters (U+0000–U+001F) that appear literally INSIDE a JSON
 * string.
 *
 * JSON forbids them unescaped, so a model that emits a real newline inside a
 * prose field produces a payload every parser rejects with "Unterminated
 * string" — while the rest of it is structurally intact and recoverable
 * (#2124: one raw newline in `analysis` made a complete 17.6 KB PRD
 * unparseable).
 *
 * Only in-string characters are rewritten. Outside a string the same bytes are
 * insignificant whitespace, and rewriting them could only mask a genuinely
 * malformed payload. Valid JSON therefore comes back unchanged — which is what
 * makes this safe to run as a second attempt after a failed parse, and lets
 * callers use `repaired !== original` to tell whether anything was repaired.
 */
export function escapeRawControlChars(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;

  for (const ch of text) {
    if (inString && escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (inString && ch === "\\") {
      out += ch;
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      out += ch;
      continue;
    }
    if (inString && ch < "\u0020") {
      out += CONTROL_CHAR_ESCAPES[ch] ?? `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
      continue;
    }
    out += ch;
  }

  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// High-level SSOT parsers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Run the extraction tiers once over already-trimmed text.
 * Returns undefined when every tier fails — JSON.parse can never produce
 * undefined, so the sentinel is unambiguous (the same idiom
 * `parseFirstBalancedJsonCandidate` already uses).
 */
function parseJsonTiers<T>(trimmed: string): T | undefined {
  // Tier 1: direct parse
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    /* not raw JSON */
  }

  // Tier 1.5: explicit ```json fence (must come before generic fence search)
  const jsonFenceContent = trimmed.match(/```json\s*\n([\s\S]*?)\n?\s*```/)?.[1];
  if (jsonFenceContent) {
    try {
      return JSON.parse(stripTrailingCommas(jsonFenceContent)) as T;
    } catch {
      /* json-tagged fence content not valid JSON */
    }
  }

  // Tier 2: generic markdown fence
  const fromFence = extractJsonFromMarkdown(trimmed);
  if (fromFence !== trimmed) {
    try {
      return JSON.parse(stripTrailingCommas(fromFence)) as T;
    } catch {
      /* fence content not valid JSON */
    }
  }

  // Tier 3a: bare JSON object — brace-balanced scan for { … }, trying each
  // `{` candidate in order (handles prose braces before the real payload).
  const objScan = parseFirstBalancedJsonCandidate<T>(trimmed, "{");
  if (objScan.value !== undefined) return objScan.value;

  // Tier 3b: bare JSON array — fallback to a bracket-balanced [ … ] scan.
  // An array after a truncated `{` payload is nested inside it, so out of reach;
  // so is one inside an object tier 3a found invalid (#3115), which leaves that
  // object to the tier 4 repair.
  const arrayLimit = objScan.truncatedAt === -1 ? trimmed.length : objScan.truncatedAt;
  return parseFirstBalancedJsonCandidate<T>(trimmed, "[", arrayLimit, objScan.failedSpans).value;
}

/**
 * Parse JSON from raw LLM output using multi-tier extraction.
 *
 * Tier 1:   Direct JSON.parse (clean responses)
 * Tier 1.5: Explicit ```json fence — prioritised over generic fences to avoid
 *           matching an earlier plain ``` fence (e.g. bun test output blocks)
 * Tier 2:   Generic markdown fence — non-anchored, handles preamble text
 * Tier 3a:  Bare JSON object extraction — first { … last }
 * Tier 3b:  Bare JSON array extraction — first [ … last ] (fallback)
 * Tier 4:   Repair raw in-string control characters, then re-run tiers 1–3b
 *           (#2124 — a literal newline inside a string value)
 *
 * Tier 3 tries objects before arrays because almost all LLM responses are
 * objects; this avoids the bug where "[7.00ms]" in assistant narration is
 * mistaken for the start of a JSON array.
 *
 * @throws {SyntaxError} when all tiers fail to produce valid JSON
 */
export function parseLLMJson<T = unknown>(text: string): T {
  const trimmed = text.trim();

  const parsed = parseJsonTiers<T>(trimmed);
  if (parsed !== undefined) return parsed;

  // Tier 4: repair raw in-string control characters and re-run every tier.
  // Only reached once all tiers have already failed, so a well-formed response
  // never pays for it (#2124).
  const repaired = escapeRawControlChars(trimmed);
  if (repaired !== trimmed) {
    const fromRepair = parseJsonTiers<T>(repaired);
    if (fromRepair !== undefined) return fromRepair;
  }

  throw new SyntaxError("[llm-json] Failed to parse LLM response as JSON");
}

/**
 * Same as parseLLMJson but returns null instead of throwing when all tiers fail.
 */
export function tryParseLLMJson<T = unknown>(text: string): T | null {
  try {
    return parseLLMJson<T>(text);
  } catch {
    return null;
  }
}
