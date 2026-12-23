/**
 * Which changed files a review session's tool calls actually showed the model (US-005).
 *
 * A reviewer's `inspectedFiles` list is self-reported. A `Read` of the whole file, or a `git diff`
 * whose result reached the model uncut, is the same evidence — observed instead of claimed — and it
 * is what stops "listed the files, read three of them, approved" from passing as a review.
 *
 * `toolReadPaths` is pure: no I/O, no config, no ordering surprises — it turns a list of
 * already-recorded calls into repo-relative paths. `readSessionToolCalls` is the loader that
 * supplies that list (US-006), reading the same directory and ledger session name the dispatch
 * writes, so a caller never re-spells either.
 *
 * Only `Read`, `Git` and `Bash` are read, and only when the whole result reached the model. A call
 * whose result was truncated above `TOOL_READ_CREDIT_MAX_BYTES` credits nothing, because the model
 * saw a prefix of it; a `Read` with `offset` or `limit` credits nothing for the same reason. ACP
 * agents that use their own tools leave no `ToolCallRecord` here at all, so they simply earn no
 * credit.
 */
import { isAbsolute, join, normalize } from "node:path";
import type { ToolCallRecord } from "@nathapp/nax-agent";
import { errorMessage } from "@nathapp/nax-agent/internal";
import { getSafeLogger, type Logger } from "@/logger";
import { normalizeReviewPath } from "@/operations";

/**
 * The largest result that still counts as a whole file shown to the model: nax-agent's
 * `MODEL_MAX_BYTES`, the ceiling its model-facing truncation policy applies. A larger result was
 * cut before delivery, so the call credits no file.
 */
export const TOOL_READ_CREDIT_MAX_BYTES = 40_000;

/** A whole-file `Read`. A ranged read showed a slice, not the file. */
function readPaths(input: Record<string, unknown>): string[] {
  if (input.offset !== undefined || input.limit !== undefined) return [];
  const path = input.path;
  return typeof path === "string" ? [path] : [];
}

/**
 * The paths a `git diff` showed. `nameOnly` (and `nameStatus`) list the files without their
 * content, so the model saw names only and no file is credited.
 */
function gitPaths(input: Record<string, unknown>): string[] {
  if (input.subcommand !== "diff" || input.nameOnly === true) return [];
  const paths = input.paths;
  if (!Array.isArray(paths)) return [];
  return paths.filter((path): path is string => typeof path === "string");
}

/** Characters that make a word a glob, a variable or a bracket expression — never a path. */
const NON_PATH_CHARS = ["$", "*", "?", "["] as const;

/**
 * `git diff` options that still print file content. A segment credits its pathspec only when every
 * option word before the standalone `--` is one of these — an option that prints counts, names or
 * nothing (`--numstat`, `--name-only`, `--output=f`) has to fall outside the list to lose its
 * credit, so an unknown flag fails closed.
 */
const CONTENT_DIFF_FLAGS = [
  "--cached",
  "--staged",
  "--patch",
  "-p",
  "-u",
  "--no-color",
  "--color",
  "--no-ext-diff",
  "--ignore-all-space",
  "-w",
  "--ignore-space-change",
  "-b",
  "--ignore-blank-lines",
  "--no-renames",
  "--find-renames",
  "-M",
  "--minimal",
  "--patience",
  "--histogram",
  "--word-diff",
  "--full-index",
  "--no-prefix",
  "-R",
  "--text",
  "-a",
  "--function-context",
  "-W",
  "--merge-base",
] as const;

/**
 * The same options spelled with a value attached: `--color=always`, `--unified=3`, `-U10`,
 * `--find-renames=50%`, `-M90`, `--diff-algorithm=histogram`, `--word-diff=plain`. Matched by shape
 * so a bare option (`--color`, `--word-diff`) is covered by the exact list and a value form is
 * covered here.
 */
const CONTENT_DIFF_FLAG_SHAPES = [
  /^--color=[a-z-]+$/,
  /^--unified=\d+$/,
  /^-U\d+$/,
  /^--find-renames=\d+%?$/,
  /^-M\d+%?$/,
  /^--diff-algorithm=[a-z-]+$/,
  /^--word-diff=[a-z-]+$/,
] as const;

/** One option word: an allow-listed flag, bare or with its value attached. */
function isContentDiffFlag(word: string): boolean {
  return CONTENT_DIFF_FLAGS.some((flag) => flag === word) || CONTENT_DIFF_FLAG_SHAPES.some((re) => re.test(word));
}

/** Whitespace: the boundary between two words outside a quote. */
const WORD_BREAK = /\s/;

/** The words of one shell segment as the scanner builds them, and its quote state. */
interface WordScan {
  /** Only argument words, never redirect operators or targets. */
  readonly out: string[];
  stdoutRedirected: boolean;
  /** The word in progress, quotes already stripped. */
  word: string;
  /** Whether the word in progress has begun — an empty quoted word still counts. */
  started: boolean;
  /** Whether any unit of the word in progress came from inside quotes. */
  quoted: boolean;
  /** The quote the scanner stands inside, or `""` between them. */
  quote: "" | '"' | "'";
  /**
   * Whether a redirect operator was just read and its target has not been taken yet: the next
   * word is that target, so its digits are a file name and not the following operator's file
   * descriptor (`2>2>/dev/null` is stderr to `2`, then stdout to `/dev/null`). It stays set over
   * whitespace, because the shell allows a blank between a duplication operator and its target
   * (`2>& 1`, `<& 0`).
   */
  targetPending: boolean;
}

function newScan(): WordScan {
  return { out: [], stdoutRedirected: false, word: "", started: false, quoted: false, quote: "", targetPending: false };
}

/** Push the word in progress, if any, and start a new one. An emitted word is never left pending. */
function flushWord(scan: WordScan): void {
  if (scan.started) {
    if (!scan.targetPending) scan.out.push(scan.word);
    scan.targetPending = false;
  }
  scan.word = "";
  scan.started = false;
  scan.quoted = false;
}

/** Consume the entire output redirect operator: the pipe in `>|` is not a pipeline boundary. */
function redirectRun(segment: string, index: number): string {
  let end = index + 1;
  // The shell removes unquoted continuations before recognizing the operator. Count their
  // source characters too, so the segment scanner resumes after the clobber pipe.
  while (segment.startsWith("\\\n", end)) end += 2;
  if (segment.charAt(end) === "|") return segment.slice(index, end + 1);
  while (segment.charAt(end) === ">") end += 1;
  return segment.slice(index, end);
}

/** Consume the entire input redirect operator: `<<`, `<<<` and `<>` are one operator each. */
function inputRun(segment: string, index: number): string {
  let end = index + 1;
  while (segment.startsWith("\\\n", end)) end += 2;
  while (segment.charAt(end) === "<") end += 1;
  if (segment.charAt(end) === ">") end += 1;
  return segment.slice(index, end);
}

/** Whether a file descriptor number is stdout, written with any number of leading zeros. */
function isStdoutFd(fd: string): boolean {
  return /^0*1$/.test(fd);
}

/**
 * The descriptor a redirect operator acts on: a whole unquoted digits word, never while an
 * earlier operator's target is still owed (`2>2>` is stderr to the file `2`).
 */
function descriptorOf(scan: WordScan): string {
  return scan.targetPending || scan.quoted || !/^\d+$/.test(scan.word) ? "" : scan.word;
}

/**
 * Record a redirect operator and the descriptor it acts on, classified here because unquoting a
 * word can make it look like an operator. The operator's target word has not been read yet.
 */
function pushRedirect(scan: WordScan, fd: string, redirectsStdout: boolean): void {
  if (fd === "") flushWord(scan);
  scan.stdoutRedirected ||= redirectsStdout;
  scan.targetPending = true;
  scan.word = "";
  scan.started = false;
  scan.quoted = false;
}

/** One character inside a quote: the closing quote ends it; anything else is literal text. */
function quotedStep(ch: string, scan: WordScan): number {
  if (ch === scan.quote) scan.quote = "";
  else scan.word += ch;
  return 1;
}

/** The characters a backslash escapes inside double quotes; before anything else it stays literal. */
const DOUBLE_QUOTE_ESCAPES = ['"', "\\", "$", "`"] as const;

/**
 * Take the backslash standing at `index` and the character it escapes, or `undefined` when there
 * is no backslash there. Outside single quotes a backslash makes the next character literal — so
 * `src/b\".ts` is one word with a `"` in it and no string opened, and the redirect after it is
 * still an operator. Inside double quotes it escapes only `"`, `\`, `$` and a backtick; before
 * any other character it is itself the literal text. A trailing backslash is one character of the
 * word, and nothing is opened.
 */
function escapedStep(segment: string, index: number, scan: WordScan): number | undefined {
  if (segment.charAt(index) !== "\\") return undefined;
  const next = segment.charAt(index + 1);
  // Outside single quotes a line continuation starts no word and quotes no digits.
  if (next === "\n") return 2;
  const escapes = next !== "" && (scan.quote !== '"' || DOUBLE_QUOTE_ESCAPES.some((char) => char === next));
  scan.word += escapes ? next : "\\";
  scan.started = true;
  scan.quoted = true;
  return escapes ? 2 : 1;
}

/**
 * Characters that end a descriptor-duplication target (`2>&1`, `>&-`): anything the shell
 * reads as a word break or an operator. A target is one word, so `2>&1&&next` is the dup
 * `&1` followed by the list operator `&&`.
 */
const DUP_TARGET_END = /[\s;&|<>()]/;

/**
 * Consume a descriptor-duplication `&` at `amp` — the `&` of `2>&1`, `0<&0`, `>&-` — together
 * with the target word glued to it. The shell also accepts the target after whitespace
 * (`2>& 1`), so the count covers only the `&` there and `targetPending` stays set: the word that
 * follows is dropped as that target instead of credited as a pathspec.
 */
function dupRun(segment: string, amp: number, scan: WordScan): number {
  let end = amp + 1;
  while (end < segment.length && !DUP_TARGET_END.test(segment.charAt(end))) end += 1;
  scan.targetPending = end === amp + 1;
  return end - amp;
}

/**
 * Consume the redirect operator at `index` — output `>` or input `<` — with its file descriptor
 * and any duplication glued to it (`2>&1`, `0<&0`). An output redirect on fd 1, and an input
 * redirect claiming fd 1, take the command's output away from the model; a bare `<` reads a
 * file into stdin and leaves stdout in place, so `git diff -- a.ts < in.txt` still showed it.
 */
function redirectStep(segment: string, index: number, scan: WordScan): number {
  const input = segment.charAt(index) === "<";
  const fd = descriptorOf(scan);
  pushRedirect(scan, fd, input ? isStdoutFd(fd) : fd === "" || isStdoutFd(fd));
  if (segment.charAt(index + 1) === "&") return 1 + dupRun(segment, index + 1, scan);
  return (input ? inputRun(segment, index) : redirectRun(segment, index)).length;
}

/**
 * Consume one unit of `segment` at `index`, returning how many characters it
 * took. A unit is a character, a backslash escape, or a whole unquoted redirect
 * operator — so even `src/a.ts>/dev/null` redirects stdout. The
 * digits in front of a redirect are its file descriptor only when they are the
 * whole unquoted word (`2>`) and nothing has claimed them as a target already,
 * so `foo2>x` is the word `foo2` and the operator `>`, and `2>2>` is stderr to
 * the file `2` followed by a stdout redirect. A duplication target (`2>&1`) is taken
 * with its operator, so the `&` in it never reads as a list separator and the
 * target never surfaces as a word.
 */
function scanStep(segment: string, index: number, scan: WordScan): number {
  const ch = segment.charAt(index);
  if (scan.quote === "'") return quotedStep(ch, scan);
  const escaped = escapedStep(segment, index, scan);
  if (escaped !== undefined) return escaped;
  if (scan.quote === '"') return quotedStep(ch, scan);
  if (ch === '"' || ch === "'") {
    scan.quote = ch;
    scan.started = true;
    scan.quoted = true;
    return 1;
  }
  if (ch === "&" && segment.charAt(index + 1) === ">") {
    const run = redirectRun(segment, index + 1);
    pushRedirect(scan, "", true);
    return 1 + run.length;
  }
  if (ch === ">" || ch === "<") return redirectStep(segment, index, scan);
  if (WORD_BREAK.test(ch)) {
    flushWord(scan);
    return 1;
  }
  scan.word += ch;
  scan.started = true;
  return 1;
}

/** Only unquoted, unescaped separators end a segment. Scan the rest of a pipeline too, so a
 * quoted separator in a downstream command cannot start a spurious diff. */
interface ShellSegment {
  readonly scan: WordScan;
  readonly separator: string;
  readonly allowed: boolean;
}

/**
 * The separator an unquoted `&` starts, or `undefined` when it is part of a redirect: `&>` is
 * the redirect operator itself, and the `&` of a descriptor duplication (`2>&1`, `0<&0`) is
 * taken by `redirectStep` before this sees it. A redirect that still owes its target keeps an
 * `&` out of the list too, so `cmd 2>&1 >out` is one command whose stdout goes to `out`, and
 * `cd pkg 2>&1 && git diff` still moves the shell.
 */
function ampersandSeparator(command: string, index: number, scan: WordScan): string | undefined {
  if (command.charAt(index + 1) === ">") return undefined;
  if (scan.targetPending && !scan.started) return undefined;
  return command.startsWith("&&", index) ? "&&" : "&";
}

/** Recognise shell separators while leaving redirects and escaped/quoted characters to scanStep. */
function separatorAt(command: string, index: number, scan: WordScan): string | undefined {
  const ch = command.charAt(index);
  if (scan.quote !== "") return undefined;
  if (ch === "#" && !scan.started) return "#";
  if (ch === "&") return ampersandSeparator(command, index, scan);
  if (ch === "|" || ch === ";" || ch === "\n") return command.startsWith("||", index) ? "||" : ch;
  return undefined;
}

/** Shell segment scanning keeps comments, asynchronous lists and conditional lists distinct. */
function* segments(command: string): Generator<ShellSegment> {
  let scan = newScan();
  let piped = false;
  let allowed = true;
  let index = 0;
  while (index < command.length) {
    const separator = separatorAt(command, index, scan);
    if (separator === "#") {
      while (index < command.length && command.charAt(index) !== "\n") index++;
      continue;
    }
    if (separator === undefined) {
      index += scanStep(command, index, scan);
      continue;
    }
    flushWord(scan);
    if (!piped) yield { scan, separator, allowed };
    if (separator === "||") allowed = false;
    else if (separator === ";" || separator === "&&" || separator === "\n") allowed = true;
    piped = separator === "|" || separator === "||";
    scan = newScan();
    index += separator.length;
  }
  if (scan.quote === "") flushWord(scan);
  if (!piped) yield { scan, separator: "", allowed };
}

/**
 * A path word placed under the directory the shell is in, unless it is already absolute.
 * `join` normalises the pair, so a directory that still carries a trailing separator
 * (`cd pkg/`) yields `pkg/a.ts` rather than `pkg//a.ts`; the filesystem root stays `/`.
 */
function joinDir(dir: string, path: string): string {
  const bare = path.startsWith("./") ? path.slice(2) : path;
  return dir === "" || isAbsolute(bare) ? bare : join(dir, bare);
}

/** `git diff` or `rtk git diff` — the two spellings whose output is a diff body. */
function isDiffCommand(parts: readonly string[]): boolean {
  if (parts[0] === "git") return parts[1] === "diff";
  return parts[0] === "rtk" && parts[1] === "git" && parts[2] === "diff";
}

/**
 * Every option word before the standalone `--` still prints file content. Words there that do not
 * start with `-` are revisions, and a revision cannot rescue an unknown flag.
 */
function hasOnlyContentFlags(before: readonly string[]): boolean {
  return before.filter((word) => word.startsWith("-")).every(isContentDiffFlag);
}

/** A word that can name a file: not an option, not a glob, a variable or a bracket expression. */
function isPathWord(word: string): boolean {
  return !word.startsWith("-") && !NON_PATH_CHARS.some((char) => word.includes(char));
}

/**
 * The paths one `git diff` segment showed, joined to the current directory. No credit without
 * a standalone `--` or when an option before it falls outside `CONTENT_DIFF_FLAGS`.
 */
function diffPaths(kept: readonly string[], dir: string | undefined): string[] {
  const dash = kept.indexOf("--");
  if (dash === -1 || !hasOnlyContentFlags(kept.slice(0, dash))) return [];
  return kept
    .slice(dash + 1)
    .filter(isPathWord)
    .flatMap((path) => {
      if (dir === undefined && !isAbsolute(path)) return [];
      return [joinDir(dir ?? "", path)];
    });
}

/**
 * The paths a shell command's `git diff` segments showed. Segments are split on `;`, `&&` and
 * newlines and cut at their first `|`, so a pipe to `head` narrows the printed output without
 * changing which file the diff itself rendered. A `cd` segment carries into the later segments.
 */
function cdDirectory(parts: readonly string[], current: string | undefined, separator: string): string | undefined {
  if (parts[0] !== "cd" || separator === "&" || separator === "|") return current;
  const target = parts[1];
  if (target === undefined || target === "-" || target.startsWith("~") || target.includes("$")) return undefined;
  if (isAbsolute(target)) return normalize(target);
  return current === undefined ? undefined : normalize(join(current || ".", target));
}

function bashPaths(input: Record<string, unknown>): string[] {
  const command = input.command;
  if (typeof command !== "string") return [];
  const out: string[] = [];
  let dir: string | undefined = "";
  for (const { scan, separator, allowed } of segments(command)) {
    const { out: parts, stdoutRedirected } = scan;
    if (!allowed) continue;
    const nextDir = cdDirectory(parts, dir, separator);
    if (parts[0] === "cd") {
      dir = nextDir;
      continue;
    }
    if (!stdoutRedirected && isDiffCommand(parts)) out.push(...diffPaths(parts, dir));
  }
  return out;
}

/**
 * The paths a tool call credits, before normalisation.
 *
 * Three gates, because none of them is sufficient alone:
 * - `truncated === false` — nothing cut this result: neither the tool's own shaping (a whole-file
 *   `Read` caps itself at the model-facing ceilings and states the cut, so this is the only field
 *   that can tell a cut Read from a whole one) nor the model-facing policy, which also cuts by line
 *   length and line count, so a body reduced from 2 000 short lines to 1 000 stays well under the
 *   byte ceiling. It is the only POSITIVE evidence of completeness. An absent value means unknown —
 *   a row written before the field existed, or one an ACP session produced, where nax never shaped
 *   the result at all — and unknown credits nothing, because the whole point of this module is to
 *   trust evidence rather than a plausible-looking size.
 * - `truncated === true` is therefore refused by the same test, explicitly.
 * - `resultBytes > TOOL_READ_CREDIT_MAX_BYTES` is the belt for a transport that
 *   shapes results itself and states completeness anyway.
 */
function creditedPaths(call: ToolCallRecord): string[] {
  if (call.outcome !== "ok" || call.truncated !== false) return [];
  if (call.resultBytes > TOOL_READ_CREDIT_MAX_BYTES) return [];
  if (call.tool === "Read") return readPaths(call.input);
  if (call.tool === "Git") return gitPaths(call.input);
  if (call.tool === "Bash") return bashPaths(call.input);
  return [];
}

/**
 * The repo-relative paths these calls showed in full, deduplicated, in first-appearance order.
 * Entries that cannot name a file in this repository are dropped, exactly as `unreadFiles` drops
 * them from a reviewer's own list.
 */
export function toolReadPaths(calls: readonly ToolCallRecord[], repoRoot: string): string[] {
  const credited = new Set<string>();
  for (const call of calls) {
    for (const raw of creditedPaths(call)) {
      const path = normalizeReviewPath(raw, repoRoot);
      if (path !== undefined) credited.add(path);
    }
  }
  return [...credited];
}

/**
 * Injectable file and logger seams — the `_deps` pattern. `glob` takes the directory explicitly
 * so no scan can fall back to `process.cwd()`.
 */
export const _reviewToolReadsDeps: {
  glob: (pattern: string, cwd: string) => Promise<string[]>;
  readText: (path: string) => Promise<string>;
  logger: () => Logger | null;
} = {
  glob: async (pattern, cwd) => Array.fromAsync(new Bun.Glob(pattern).scan({ cwd, absolute: false, onlyFiles: true })),
  readText: (path) => Bun.file(path).text(),
  logger: getSafeLogger,
};

/** A matching audit file, with the millisecond stamp its name carries. */
interface SessionFile {
  readonly name: string;
  readonly stamp: number;
}

/** The scope one load covers: this run's ledger session, from `sinceMs` on. */
export interface SessionToolCallQuery {
  readonly auditDir: string;
  readonly runId: string;
  readonly ledgerSessionName: string;
  readonly sinceMs: number;
}

/**
 * The stamp in `<runId>-<digits>-<ledgerSessionName>.json`, or `undefined` when the name belongs
 * to another run or another session. Both ends are matched EXACTLY and only the digits between
 * them are parsed: the ledger session name is a human label that itself contains hyphens
 * (`<feature>-wf-branch-review`), so splitting the name on `-` would cross-match.
 */
function fileStamp(name: string, runId: string, ledgerSessionName: string): number | undefined {
  const prefix = `${runId}-`;
  const suffix = `-${ledgerSessionName}.json`;
  if (!name.startsWith(prefix) || !name.endsWith(suffix)) return undefined;
  const digits = name.slice(prefix.length, name.length - suffix.length);
  return /^\d+$/.test(digits) ? Number(digits) : undefined;
}

/**
 * The errno code a failure carries, when it carries one: a filesystem error's `ENOENT` is what
 * tells an absent directory apart from an unreadable one.
 */
function errnoCode(err: unknown): string | undefined {
  return typeof err === "object" && err !== null && "code" in err && typeof err.code === "string"
    ? err.code
    : undefined;
}

/** This session's files in `auditDir`, lowest stamp first; a directory that is not there is empty. */
async function sessionFiles(input: SessionToolCallQuery): Promise<SessionFile[]> {
  let names: string[];
  try {
    names = await _reviewToolReadsDeps.glob("*.json", input.auditDir);
  } catch (err) {
    // A run that has written no ledger yet is the expected case: nothing was recorded, and an
    // empty answer is correct. Any OTHER scan failure (permissions, I/O) means the tree may hold
    // calls that could not be read, and silence would make that indistinguishable from "this
    // session read nothing" — so it is warned about, by name.
    if (errnoCode(err) !== "ENOENT") {
      _reviewToolReadsDeps.logger()?.warn("workflow", "Tool-audit directory could not be read — no calls loaded", {
        auditDir: input.auditDir,
        error: errorMessage(err),
      });
    }
    return [];
  }
  return names
    .map((name) => ({ name, stamp: fileStamp(name, input.runId, input.ledgerSessionName) }))
    .filter((file): file is SessionFile => file.stamp !== undefined && file.stamp >= input.sinceMs)
    .sort((a, b) => a.stamp - b.stamp || a.name.localeCompare(b.name));
}

/** The `calls` array of a parsed audit body, or `undefined` when the body holds none. */
function callsOf(body: unknown): ToolCallRecord[] | undefined {
  if (typeof body !== "object" || body === null || !("calls" in body)) return undefined;
  return Array.isArray(body.calls) ? body.calls : undefined;
}

/**
 * One audit file's `calls`. A file that does not parse, or holds no `calls` array, is skipped with
 * a warn: one damaged ledger must never hide the sessions that did write theirs.
 */
async function callsInFile(input: { auditDir: string; name: string }): Promise<ToolCallRecord[] | undefined> {
  let body: unknown;
  try {
    body = JSON.parse(await _reviewToolReadsDeps.readText(join(input.auditDir, input.name)));
  } catch (err) {
    _reviewToolReadsDeps.logger()?.warn("workflow", "Tool-audit file skipped — it could not be read or parsed", {
      file: input.name,
      error: errorMessage(err),
    });
    return undefined;
  }
  const calls = callsOf(body);
  if (calls === undefined) {
    _reviewToolReadsDeps.logger()?.warn("workflow", "Tool-audit file skipped — it holds no calls array", {
      file: input.name,
    });
  }
  return calls;
}

/**
 * Every tool call this run's review session recorded from `sinceMs` on, files in stamp order and
 * each file's calls in the order they were made.
 *
 * `auditDir` and `ledgerSessionName` are the caller's own (`toolAuditDir` and
 * `buildLedgerSessionName`) rather than re-derived here: they are the same two values the dispatch
 * wrote under, and a second derivation is how a reader ends up scanning a directory the writer
 * never used. Best-effort throughout — a missing directory or an unreadable file yields the calls
 * that could be read, never a throw.
 */
export async function readSessionToolCalls(input: SessionToolCallQuery): Promise<ToolCallRecord[]> {
  const files = await sessionFiles(input);
  const bodies = await Promise.all(files.map((file) => callsInFile({ auditDir: input.auditDir, name: file.name })));
  return bodies.flatMap((calls) => calls ?? []);
}
