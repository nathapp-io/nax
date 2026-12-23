/**
 * Spill writer and the model-facing composition of the truncation policy
 * (US-003).
 *
 * The policy itself (`truncateForModel`) decides *what* the model may see; this
 * module decides what happens to the rest. On truncation only, the untruncated
 * body — up to `READ_CEILING` — is written under the scratchpad at
 * `spill/<toolName>-<callId>.txt`, and the marker naming that path and both byte
 * counts is appended to the content the model receives. `writeSpill` keeps
 * returning the scratchpad-relative spelling; `applyModelTruncationPolicy`
 * turns it into the path the marker names — root-relative
 * (`.nax/scratchpad/spill/...`) by default, so the session's own tools and
 * shell can open it verbatim, or absolute when the root is not the session's
 * shell root. The spilled body stays recoverable with `offset`/`limit`.
 *
 * The composition lives here, beside the writer, because the marker and the
 * spill are one decision: the path may only appear in the marker when the write
 * actually succeeded. Both transports reach it — the coding-tool runtime applies
 * it to every genuine tool result, and the native session applies it at the
 * `after_tool` chokepoint — so there is exactly one implementation of the
 * model-facing cap rather than one per tool.
 *
 * Filesystem calls are injectable (`_spillDeps`), following `_scratchpadWipeDeps`
 * in src/execution/lifecycle/scratchpad-wipe.ts, and writes go through
 * asynchronous Node filesystem APIs.
 */

import { constants } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { errorMessage } from "#src/infra/errors";
import { getSafeLogger } from "#src/infra/index";
import { NaxError } from "#src/infra/nax-error";
import { realOrRaw } from "#src/internal/realpath";
import { WEB_CONTENT_CLOSE_LINE } from "#src/web/content";
import { assertCanonicalScratchpad, SCRATCHPAD_DIR } from "./scratchpad.ts";
import {
  capModelLine,
  cutToByteCap,
  MODEL_MAX_BYTES,
  MODEL_MAX_LINE_CHARS,
  MODEL_MAX_LINES,
  READ_CEILING,
  splitModelLines,
  type TruncationDirection,
  truncateForModel,
  truncationDirectionFor,
} from "./truncate.ts";

/** Directory under the scratchpad that holds spilled tool output. */
export const SPILL_DIR = "spill";

/**
 * How the spill file is opened: create or truncate it, never follow a link at
 * the file name (`O_NOFOLLOW`), and never wait on a FIFO with no reader
 * (`O_NONBLOCK`). The last two are absent on Windows, where they are 0.
 */
const SPILL_WRITE_FLAGS: number =
  constants.O_WRONLY |
  constants.O_CREAT |
  constants.O_TRUNC |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

/** Injectable filesystem seam (see docs/architecture/conventions.md §2). */
export const _spillDeps = {
  mkdir: (path: string): Promise<string | undefined> => mkdir(path, { recursive: true }),
  writeFile: async (path: string, data: string): Promise<number> => {
    const handle = await open(path, SPILL_WRITE_FLAGS);
    try {
      await handle.writeFile(data, "utf8");
    } finally {
      await handle.close();
    }
    return Buffer.byteLength(data, "utf8");
  },
};

export interface SpillRequest {
  /** Absolute root holding `.nax/scratchpad/` — the same root the tools are confined to. */
  readonly root: string;
  readonly toolName: string;
  readonly callId: string;
  /** The untruncated body, exactly as the tool returned it. */
  readonly body: string;
}

/** A tool name or call id can only contribute path-safe characters. */
function fileSafe(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "_");
}

/** `spill/<toolName>-<callId>.txt`, relative to the scratchpad directory. */
export function spillRelativePath(toolName: string, callId: string): string {
  return `${SPILL_DIR}/${fileSafe(toolName)}-${fileSafe(callId)}.txt`;
}

/**
 * The spill file's body: the untruncated output, bounded by `READ_CEILING`.
 *
 * A body past the ceiling is itself cut, and the cut is recorded on the file's
 * own last line: a spill that silently ends mid-output is indistinguishable
 * from one that ends where the tool did, and the model is being told it holds
 * the whole thing. The note is paid for out of the ceiling, never added on top
 * of it — the file is the tool-layer bound, so it must not exceed it either.
 */
function spillBody(body: string): string {
  const total = Buffer.byteLength(body, "utf8");
  if (total <= READ_CEILING) return body;
  // Two passes because the note quotes how much was kept, which depends on the
  // note's own length. The first pass sizes the note with the largest number it
  // could report (the ceiling), so the second can only make it shorter.
  const noteOf = (kept: number): string => `\n... [spill incomplete: showing ${kept} of ${total} bytes]`;
  const firstNote = noteOf(READ_CEILING);
  const kept = cutToByteCap(body, READ_CEILING - Buffer.byteLength(firstNote, "utf8"));
  return `${kept}${noteOf(Buffer.byteLength(kept, "utf8"))}`;
}

/**
 * The canonical real path of the spill folder under `root`.
 *
 * Both sides of the check are spelled from the root's own resolved path, so a
 * root handed in through a link (or a temp directory whose `/var` is a link to
 * `/private/var`) compares equal to itself.
 */
function canonicalSpillDir(root: string): string {
  return join(realOrRaw(root), SCRATCHPAD_DIR, SPILL_DIR);
}

/**
 * After the mkdir: the spill folder must be the one under the root's own
 * scratchpad, not somewhere a link redirected the creation to.
 *
 * `assertCanonicalScratchpad` has already refused a link at (or above) the
 * scratchpad; this closes the same door on the `spill` component, which only
 * exists once the mkdir has run.
 */
function assertSpillFolder(root: string): void {
  const spillDir = join(root, SCRATCHPAD_DIR, SPILL_DIR);
  if (realOrRaw(spillDir) !== canonicalSpillDir(root)) {
    throw new NaxError("Spill writer refused a redirected spill folder", "SCRATCHPAD_REDIRECTED", {
      stage: "spill-write",
      spillDir,
    });
  }
}

/**
 * Write the untruncated body under the scratchpad and return its path relative
 * to the scratchpad, or `undefined` when the write failed.
 *
 * Failure is fail-open by contract: the caller still delivers the truncated
 * result. What it must not do is name a file that is not there, which is why
 * this returns the path rather than a boolean.
 *
 * Nothing is created before the scratchpad is proved to be the canonical one,
 * and nothing is written before the spill folder is proved to be the root's
 * own — a link on either path would otherwise put the body outside the root the
 * tools are confined to (US-004). The write itself opens the file with
 * `O_NOFOLLOW` and `O_NONBLOCK` (see `SPILL_WRITE_FLAGS`), so a link or a FIFO
 * at the file name fails rather than being followed or waited on. Every one of
 * those refusals takes the same fail-open branch as any other failed spill: one
 * warning, `undefined`, and no path in the marker.
 */
export async function writeSpill(req: SpillRequest): Promise<string | undefined> {
  const relative = spillRelativePath(req.toolName, req.callId);
  const target = join(req.root, SCRATCHPAD_DIR, relative);
  try {
    assertCanonicalScratchpad(req.root);
    await _spillDeps.mkdir(dirname(target));
    assertSpillFolder(req.root);
    await _spillDeps.writeFile(target, spillBody(req.body));
    return relative;
  } catch (err) {
    getSafeLogger()?.warn("tools", "[spill] could not write the spilled tool result", {
      tool: req.toolName,
      path: target,
      error: errorMessage(err),
    });
    return undefined;
  }
}

export interface ModelTruncationOptions {
  readonly toolName: string;
  /** Identifies the spill file; the model's own tool-call id when it has one. */
  readonly callId: string;
  /** Absolute root to spill under. Omitted means no spill, and no path in the marker. */
  readonly root?: string;
  /** Model-facing byte ceiling. Defaults to `MODEL_MAX_BYTES`. */
  readonly maxBytes?: number;
  /**
   * How the marker spells the spill path. `"root-relative"` (the default)
   * names it from the directory the session's tools and shell start in
   * (`.nax/scratchpad/spill/...`), so the model can open it verbatim;
   * `"absolute"` names the written file's absolute path, for a caller whose
   * root is not that directory (the native transcript fallback).
   */
  readonly spillPathStyle?: "root-relative" | "absolute";
}

/** Render a marker. The delivered count is interpolated at call time, so the
 * caller can first size the marker against the widest number it could report
 * (the original byte count) and never overshoot the byte ceiling.
 */
type MarkerRenderer = (deliveredBytes: number) => string;

/**
 * The marker shapes, widest first. A narrower shape is used when the wider one
 * cannot fit the byte budget — a 40 000-byte ceiling fits a marker naming the
 * spill path, a 32-byte one fits barely more than the word "truncated". The
 * spill path is simply absent from a shape that has no room for it, which is
 * also the shape failure takes: a marker never names a file that is not there.
 */
function markerShapes(originalBytes: number, spillPath: string | undefined): MarkerRenderer[] {
  const shapes: MarkerRenderer[] = [];
  if (spillPath !== undefined) {
    shapes.push(
      (d) =>
        `... [truncated: full output at ${spillPath} (open with Read or ScratchpadRead); showing ${d} of ${originalBytes} bytes]`,
    );
  }
  shapes.push((d) => `... [truncated: showing ${d} of ${originalBytes} bytes]`);
  shapes.push(() => "... [truncated]");
  return shapes;
}

/** Lines `head` may keep once the marker occupies one of them. */
function trimToLineBudget(head: string, maxLines: number): string {
  const lines = splitModelLines(head);
  if (lines.length <= maxLines) return head;
  return lines.slice(0, maxLines).join("\n");
}

/** A marker line, plus the newline that puts it on one. */
function renderedMarkerBytes(render: MarkerRenderer, deliveredBytes: number): number {
  return Buffer.byteLength(render(deliveredBytes), "utf8") + 1;
}

/**
 * How a fenced web result's first line opens: the element, then its attributes.
 * `fenceWebContent` writes `<web-content source="…" fetched="…" untrusted="true">`.
 */
const WEB_CONTENT_OPEN_PREFIX = "<web-content ";

/** How many lines may follow a web result's closing fence and still count as its trailer. */
const WEB_TRAILER_FOLLOWING_LINES = 1;

/**
 * The closing lines a fenced web result must keep after the marker, in order, or
 * `undefined` when this body is not a web result with one.
 *
 * The trailer is the closing fence plus whatever follows it — the fetch tool's own
 * `[truncated at <n> bytes]` line, at most one — and nothing else: a web result is
 * fenced last by construction, so more than one line after the fence means this is
 * not the shape to preserve. Read from the ORIGINAL body, never from the shaped
 * content: the head direction drops the end of the body, which is exactly where the
 * trailer sits, so the content no longer holds it by the time the marker is composed.
 */
function webTrailer(body: string): readonly string[] | undefined {
  // The cheap discriminator first: every body that is not a fenced web result returns
  // here, without the full split a 2 MB command output would cost.
  if (!body.startsWith(WEB_CONTENT_OPEN_PREFIX)) return undefined;
  const lines = splitModelLines(body);
  // The LAST closing fence: `fenceWebContent` escapes any in page text, so there is
  // normally one, and taking the last keeps the reading total if one ever survives.
  const closeAt = lines.lastIndexOf(WEB_CONTENT_CLOSE_LINE);
  if (closeAt === -1) return undefined;
  if (lines.length - closeAt - 1 > WEB_TRAILER_FOLLOWING_LINES) return undefined;
  return lines.slice(closeAt);
}

/**
 * How many of `head`'s trailing lines the trailer is about to supply again.
 *
 * The head is a prefix of the body, so whatever part of the trailer survives the cut is a PREFIX
 * of it: the whole closing fence followed by the fetch tool's notice when only the per-line cap
 * fired, the fence alone when the line cap dropped the notice, or even a fence line the byte cap
 * cut in half. Left in place, any of those closes the same block twice — once where the head
 * stopped, once where the trailer begins — with the marker outside the fence and the notice
 * repeated after it.
 */
function keptBeforeTrailer(lines: readonly string[], trailer: readonly string[]): number {
  const last = lines[lines.length - 1] ?? "";
  for (let kept = Math.min(trailer.length, lines.length); kept >= 1; kept -= 1) {
    const start = lines.length - kept;
    const before = trailer.slice(0, kept - 1).every((line, index) => line === lines[start + index]);
    // The last one may be cut short by the byte cap; `fenceWebContent` escapes every other
    // `</web-content` in page text, so nothing but the trailer can reach this comparison.
    const endsWith = last !== "" && (last === trailer[kept - 1] || (trailer[kept - 1] ?? "").startsWith(last));
    if (before && endsWith) return start;
  }
  return lines.length;
}

/**
 * `head` without the closing lines the trailer is about to supply again.
 *
 * A head that still ends with its own fence — or with the fence and the fetch tool's notice —
 * would otherwise carry two of them once the trailer is composed after the marker.
 */
function withoutTrailer(head: string, trailer: readonly string[] | undefined): string {
  if (trailer === undefined) return head;
  const lines = splitModelLines(head);
  const kept = keptBeforeTrailer(lines, trailer);
  return kept === lines.length ? head : lines.slice(0, kept).join("\n");
}

/** What one head-direction composition is made of. */
interface HeadComposition {
  /** The policy's shaped content: the head the marker follows. */
  readonly content: string;
  /** The closing lines this body keeps after the marker, when it is a fenced web result. */
  readonly trailer: readonly string[] | undefined;
  readonly originalBytes: number;
  readonly byteCap: number;
  readonly spillPath: string | undefined;
}

/**
 * Compose the head-direction result: the policy's content, then the marker on its own
 * last line, then the body's web trailer when it has one.
 *
 * The marker and the trailer are both inside the byte and line budgets, never appended
 * past them: the trailer's lines and bytes are reserved from the same cap before the head
 * is cut, so a result at the ceiling is still at the ceiling once its fence is back.
 */
function composeHead(p: HeadComposition): string {
  const { trailer } = p;
  // One newline opens the trailer; its own lines follow it.
  const trailerBytes = trailer === undefined ? 0 : Buffer.byteLength(trailer.join("\n"), "utf8") + 1;
  const reservedLines = 1 + (trailer?.length ?? 0);
  for (const render of markerShapes(p.originalBytes, p.spillPath)) {
    const bodyBudget = p.byteCap - renderedMarkerBytes(render, p.originalBytes) - trailerBytes;
    if (bodyBudget < 0) continue;
    const head = trimToLineBudget(
      withoutTrailer(cutToByteCap(p.content, bodyBudget), trailer),
      MODEL_MAX_LINES - reservedLines,
    );
    const marked = `${head}\n${render(Buffer.byteLength(head, "utf8"))}`;
    return trailer === undefined ? marked : `${marked}\n${trailer.join("\n")}`;
  }
  return cutToByteCap(p.content, p.byteCap);
}

/**
 * Compose the tail-with-first-line result: the body's first line, the marker,
 * then the tail.
 *
 * The marker sits between them rather than after the tail because the tail is
 * the whole point of the direction — a marker appended last would push the
 * final stderr lines out of view, which is the failure the direction exists to
 * prevent. Command output is kept line-wise, and a line too large for the
 * remaining budget is skipped rather than cut: one 160 KB stdout blob must not
 * spend the entire budget on itself and evict the short lines that follow it.
 */
function composeTail(
  body: string,
  content: string,
  originalBytes: number,
  byteCap: number,
  spillPath: string | undefined,
): string {
  const lines = splitModelLines(body);
  const fullFirstLine = content.split("\n")[0] ?? "";
  for (const render of markerShapes(originalBytes, spillPath)) {
    // One byte for the newline after the first line, then the marker.
    const forFirstLine = byteCap - Buffer.byteLength(render(originalBytes), "utf8") - 1;
    if (forFirstLine < 0) continue;
    const firstLine =
      Buffer.byteLength(fullFirstLine, "utf8") > forFirstLine
        ? cutToByteCap(fullFirstLine, forFirstLine)
        : fullFirstLine;
    // One more byte for the newline that opens the tail.
    const tailBudget = forFirstLine - Buffer.byteLength(firstLine, "utf8") - 1;
    const tail = tailBudget < 0 ? "" : selectTail(lines, tailBudget);
    const firstLineBytes = Buffer.byteLength(firstLine, "utf8");
    const tailBytes = Buffer.byteLength(tail, "utf8");
    // The delivered count is the body text the model can read back: the retained
    // first line, the body's own newline that still separates it from the tail,
    // and the tail. The newline that puts the marker on a line of its own is not
    // a body byte — here it is the one that opens the tail, and with no tail
    // retained there is no body byte after the first line at all. `composeHead`
    // reports its head with no marker-line byte either; counting one only here
    // made the same marker mean a different width per tool, and reported one
    // byte more than the model can actually read.
    const delivered = tail === "" ? firstLineBytes : firstLineBytes + 1 + tailBytes;
    const marker = render(delivered);
    return tail === "" ? `${firstLine}\n${marker}` : `${firstLine}\n${marker}\n${tail}`;
  }
  return cutToByteCap(content, byteCap);
}

/**
 * The trailing lines that fit `budget` bytes, taken from the end of the body.
 *
 * A line whose own length exceeds what is left is skipped, not truncated: the
 * alternative spends the whole budget inside that one line and returns a slice
 * of it in place of the lines that carry the signal (an echoed command, the
 * error text). Each line kept is still shaped by the per-line cap.
 */
function selectTail(lines: readonly string[], budget: number): string {
  const kept: string[] = [];
  let remaining = budget;
  // The first line is retained separately, so the walk starts below it, and the
  // first line plus the marker occupy one line each of the line budget.
  for (let i = lines.length - 1; i >= 1 && kept.length < MODEL_MAX_LINES - 2; i -= 1) {
    const line = lines[i] ?? "";
    const cost = Buffer.byteLength(line, "utf8") + (kept.length === 0 ? 0 : 1);
    if (cost > remaining) continue;
    kept.unshift(capModelLine(line, MODEL_MAX_LINE_CHARS));
    remaining -= cost;
  }
  return kept.join("\n");
}

/**
 * Apply the model-facing truncation policy to one tool result.
 *
 * Returns the body unchanged when it is within every cap — no spill, no marker.
 * Otherwise the shared policy shapes the content, the untruncated body is
 * spilled when a root is known, and the marker naming both byte counts and the
 * spill path is composed inside the same ceilings the body obeys.
 *
 * The byte ceiling is the caller's `maxBytes`, defaulting to `MODEL_MAX_BYTES`;
 * the line ceilings always come from the shared policy's constants.
 */
export async function applyModelTruncationPolicy(body: string, opts: ModelTruncationOptions): Promise<string> {
  const direction: TruncationDirection = truncationDirectionFor(opts.toolName);
  const originalBytes = Buffer.byteLength(body, "utf8");
  const byteCap = Math.max(0, opts.maxBytes ?? MODEL_MAX_BYTES);

  // The one call to the shared policy: it applies the per-line cap, the
  // line-count cap and its own byte cap, and tells us whether anything was cut.
  const shaped = truncateForModel(body, { direction });
  if (!shaped.truncated && originalBytes <= byteCap) return body;

  const spillPath = await spillMarkerPath(opts, body);

  return direction === "head"
    ? composeHead({
        content: shaped.content,
        // From the ORIGINAL body: the head direction has already dropped the trailer
        // from `shaped.content`, which is why it cannot be read back off it.
        trailer: webTrailer(body),
        originalBytes,
        byteCap,
        spillPath,
      })
    : composeTail(body, shaped.content, originalBytes, byteCap, spillPath);
}

/**
 * Write the body and return the path as the marker should spell it, or
 * `undefined` when there is no root or the write failed. The spill writer
 * keeps returning the scratchpad-relative `spill/<Tool>-<callId>.txt`; this is
 * the one place that turns it into the model-facing spelling, so the two
 * composers receive a finished path and stay unaware of the style.
 *
 * The path appears whenever the wide marker shape fits the byte budget, for a
 * body of any size: AC1/AC2/AC7/AC8 name the spill path for every truncated
 * result, and the marker's job is to point at the file nax wrote for this call.
 * A body past `READ_CEILING` is written capped (see `spillBody`) — that is the
 * spill writer's own long-standing bound, pinned by `spill-recovery.test.ts`
 * AC9 — and the cap is recorded on the file's last line rather than hidden.
 */
async function spillMarkerPath(opts: ModelTruncationOptions, body: string): Promise<string | undefined> {
  if (opts.root === undefined) return undefined;
  const relative = await writeSpill({ root: opts.root, toolName: opts.toolName, callId: opts.callId, body });
  if (relative === undefined) return undefined;
  return opts.spillPathStyle === "absolute"
    ? join(opts.root, SCRATCHPAD_DIR, relative)
    : `${SCRATCHPAD_DIR}/${relative}`;
}
