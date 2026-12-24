/**
 * The files a shell command's `git diff` calls showed, read from the command text alone.
 *
 * It follows quoting, redirects, separators and plain `cd` well enough to say which file a diff
 * printed and in which directory. Anything it cannot follow earns no credit: a missed credit
 * costs a re-read, a wrong one passes an unread file as reviewed.
 */
import { isAbsolute, join, normalize } from "node:path";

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
  /** Positions in `out` of words that held a quote or an escape, so are text and never syntax. */
  readonly quotedWords: Set<number>;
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
  /** Whether a heredoc operator was read: its body starts on the next line. */
  heredoc: boolean;
}

function newScan(): WordScan {
  return {
    out: [],
    quotedWords: new Set(),
    stdoutRedirected: false,
    word: "",
    started: false,
    quoted: false,
    quote: "",
    targetPending: false,
    heredoc: false,
  };
}

/** Push the word in progress, if any, and start a new one. An emitted word is never left pending. */
function flushWord(scan: WordScan): void {
  if (scan.started) {
    if (!scan.targetPending) {
      if (scan.quoted) scan.quotedWords.add(scan.out.length);
      scan.out.push(scan.word);
    }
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
 * Consume the redirect operator at `index` — output `>` or input `<` — with its file descriptor
 * and the `&` of a duplication (`2>&1`, `0<&0`). The duplication's target is left pending like any
 * other, so the word scanner reads it by the shell's quoting rules (`>&"x; y"` is one file name)
 * and drops it instead of crediting it, glued to the `&` or after a blank. An output redirect on
 * fd 1, and an input redirect claiming fd 1, take the command's output away from the model; a bare
 * `<` reads a file into stdin and leaves stdout in place, so `git diff -- a.ts < in.txt` still
 * showed it.
 */
function redirectStep(segment: string, index: number, scan: WordScan): number {
  const input = segment.charAt(index) === "<";
  const fd = descriptorOf(scan);
  pushRedirect(scan, fd, input ? isStdoutFd(fd) : fd === "" || isStdoutFd(fd));
  if (segment.charAt(index + 1) === "&") return 2;
  const run = input ? inputRun(segment, index) : redirectRun(segment, index);
  if (run.replaceAll("\\\n", "") === "<<") scan.heredoc = true;
  return run.length;
}

/**
 * Consume one unit of `segment` at `index`, returning how many characters it
 * took. A unit is a character, a backslash escape, or a whole unquoted redirect
 * operator — so even `src/a.ts>/dev/null` redirects stdout. The
 * digits in front of a redirect are its file descriptor only when they are the
 * whole unquoted word (`2>`) and nothing has claimed them as a target already,
 * so `foo2>x` is the word `foo2` and the operator `>`, and `2>2>` is stderr to
 * the file `2` followed by a stdout redirect. The `&` of a duplication (`2>&1`) is taken
 * with its operator, so it never reads as a list separator.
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
  /** A later stage of a pipeline, or the command after `||`: its own words are never judged. */
  readonly piped: boolean;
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

/** Separators that need another command, so the line after one belongs to the same list. */
const CONTINUING_SEPARATORS: ReadonlySet<string> = new Set(["&&", "||", "|"]);

/** The index of the newline that ends the comment at `index`, or the end of the command. */
function commentEnd(command: string, index: number): number {
  const end = command.indexOf("\n", index);
  return end === -1 ? command.length : end;
}

/** Whether the command after `separator` may be judged: not after `||`, and a pipe or `&` keeps the answer. */
function allowedAfter(separator: string, allowed: boolean): boolean {
  if (separator === "||") return false;
  return separator === ";" || separator === "&&" || separator === "\n" ? true : allowed;
}

/**
 * Shell segment scanning keeps comments, asynchronous lists and conditional lists distinct.
 * It stops at the first heredoc body: those lines are text, and where they end depends on a
 * delimiter this scanner does not read, so nothing after them is judged.
 */
function* segments(command: string): Generator<ShellSegment> {
  let scan = newScan();
  let piped = false;
  let allowed = true;
  let heredoc = false;
  let continued = false;
  let index = 0;
  while (index < command.length) {
    const separator = separatorAt(command, index, scan);
    if (separator === "#") {
      index = commentEnd(command, index);
      continue;
    }
    if (separator === undefined) {
      index += scanStep(command, index, scan);
      continue;
    }
    flushWord(scan);
    // A line may end after `&&`, `||` or `|`: the list goes on, so this newline separates nothing.
    if (separator === "\n" && continued && scan.out.length === 0) {
      if (heredoc || scan.heredoc) return;
      index += 1;
      continue;
    }
    continued = CONTINUING_SEPARATORS.has(separator);
    yield { scan, separator, allowed, piped };
    heredoc ||= scan.heredoc;
    if (heredoc && separator === "\n") return;
    allowed = allowedAfter(separator, allowed);
    piped = separator === "|" || separator === "||";
    scan = newScan();
    index += separator.length;
  }
  if (scan.quote === "") flushWord(scan);
  yield { scan, separator: "", allowed, piped };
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
 * A `cd`, `pushd` or `popd` anywhere in a word that a shell could run: bare, behind `(`, or in
 * the text of an `eval`. Part of a path or a longer name (`src/cd.ts`, `cd-player`) is not one.
 */
const DIRECTORY_COMMAND = /(?:^|[\s;&|(){}!`])(?:cd|pushd|popd)(?=$|[\s;&|)}])/;

/** Words that open a compound command, whose later segments may or may not run. */
const COMPOUND_WORDS = ["if", "while", "until", "for", "case", "select", "function"] as const;

/** Whether a segment opens a group, a subshell or a compound command it does not close. */
function opensGroup(parts: readonly string[]): boolean {
  if (COMPOUND_WORDS.some((word) => word === parts[0])) return true;
  const text = parts.join(" ");
  return text.split(/[({]/).length > text.split(/[)}]/).length;
}

/** Where a plain `cd <target>` leads, or `undefined` when its target cannot be known. */
function cdTarget(target: string | undefined, current: string | undefined): string | undefined {
  if (target === undefined || target === "-" || target.startsWith("~") || target.includes("$")) return undefined;
  if (isAbsolute(target)) return normalize(target);
  return current === undefined ? undefined : normalize(join(current || ".", target));
}

/** The directory a command's segments run in; `undefined` means it cannot be known. */
interface DirectoryTrack {
  dir: string | undefined;
  /** The directory the current list started in. A list `&` puts in the background leaves it as it was. */
  listStart: string | undefined;
  /** A command other than `cd` ran earlier in this list, so a `cd` after it may have been skipped. */
  conditional: boolean;
  /** Such a `cd` ran: its directory holds inside this list only. */
  uncertain: boolean;
  /** A group or compound command was opened, so no later `cd` is followed. */
  grouped: boolean;
}

/**
 * Move `track` past one segment. Only a plain `cd <target>` is followed; `pushd`, `{ cd pkg`,
 * `builtin cd`, a `cd` after `||` and the like may or may not move the shell, so later relative
 * paths earn no credit.
 */
function trackSegment(track: DirectoryTrack, segment: ShellSegment): void {
  const { scan, separator, allowed, piped } = segment;
  const parts = scan.out;
  track.grouped ||= opensGroup(parts);
  // A later stage of a pipeline runs in its own shell and moves nothing.
  if (!allowed || !piped) {
    const plainCd = parts[0] === "cd" && allowed && !track.grouped;
    if (plainCd && separator !== "|") {
      track.dir = cdTarget(parts[1], track.dir);
      track.uncertain ||= track.conditional;
    } else if (!plainCd && !isDiffCommand(parts) && parts.some((word) => DIRECTORY_COMMAND.test(word))) {
      track.dir = undefined;
    }
    if (!plainCd) track.conditional = true;
  }
  if (separator === "&") track.dir = track.listStart;
  else if (separator !== ";" && separator !== "\n") return;
  else if (track.uncertain) track.dir = undefined;
  track.listStart = track.dir;
  track.conditional = false;
  track.uncertain = false;
}

/** Commands that do not fail in practice, so the `&&` after one still runs. */
const RELIABLE_COMMANDS = ["cd", "echo", "printf", "true"] as const;

/** Words that may stand in front of a compound command. */
const GROUP_WORDS = ["{", "(", "!"] as const;

/** The credit of the diffs seen so far, by whether each one surely ran. */
interface CreditTrack {
  readonly paths: string[];
  /** Diffs behind a command that can fail, in a list whose exit status can still tell. */
  pending: string[];
  /** A command that can fail ran earlier in this `&&` list. */
  conditional: boolean;
  /** The list ended: one more command would hide its exit status. */
  ended: boolean;
  /** A compound command or a function was opened, so nothing later surely runs. */
  compound: boolean;
}

/** Whether a segment opens a body that runs only sometimes: `if`, a loop, `case` or a function. */
function opensUncertainBody(scan: WordScan): boolean {
  // Unquoted words only: `grep "main()"` searches for a function, it does not define one.
  const syntax = scan.out.filter((_word, index) => !scan.quotedWords.has(index));
  const words = syntax.filter((word) => !GROUP_WORDS.some((group) => group === word));
  return COMPOUND_WORDS.some((word) => word === words[0]) || /^[^()]+\(\)/.test(words.slice(0, 2).join(""));
}

/**
 * Credit one segment's diff. A diff that surely ran counts at once. One behind `&&` counts only
 * while its list is the command's last: had it been skipped, the whole command would have failed,
 * and a failed call earns nothing. A later command, `||` or `&` hides that failure.
 */
function creditSegment(credit: CreditTrack, segment: ShellSegment, shown: readonly string[]): void {
  const { scan, separator } = segment;
  const parts = scan.out;
  if (parts.length > 0) {
    if (credit.ended) credit.pending = [];
    credit.ended = false;
    credit.compound ||= opensUncertainBody(scan) || (credit.conditional && opensGroup(parts));
    if (!credit.compound) (credit.conditional ? credit.pending : credit.paths).push(...shown);
    credit.conditional ||= !isDiffCommand(parts) && !RELIABLE_COMMANDS.some((word) => word === parts[0]);
  }
  if (separator === "||" || separator === "&") credit.pending = [];
  if (separator === ";" || separator === "\n" || separator === "&") {
    credit.conditional = false;
    credit.ended = true;
  }
}

/**
 * The paths a shell command's `git diff` segments showed. Segments are split on `;`, `&&` and
 * newlines and cut at their first `|`, so a pipe to `head` narrows the printed output without
 * changing which file the diff itself rendered. A `cd` segment carries into the later segments.
 */
export function shellDiffPaths(command: unknown): string[] {
  if (typeof command !== "string") return [];
  const credit: CreditTrack = { paths: [], pending: [], conditional: false, ended: false, compound: false };
  const track: DirectoryTrack = { dir: "", listStart: "", conditional: false, uncertain: false, grouped: false };
  for (const segment of segments(command)) {
    const { scan, allowed, piped } = segment;
    const showed = allowed && !piped && !scan.stdoutRedirected && isDiffCommand(scan.out);
    creditSegment(credit, segment, showed ? diffPaths(scan.out, track.dir) : []);
    trackSegment(track, segment);
  }
  return [...credit.paths, ...credit.pending];
}
