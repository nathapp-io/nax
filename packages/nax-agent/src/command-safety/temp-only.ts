/**
 * Conservative temp-only predicate (US-001).
 *
 * Returns true when every path-like token and redirect target in `command`
 * names a temp path, a `$TMPDIR` expansion that resolves to one, a path
 * under `cwd`, or `/dev/null` / `/dev/stdout` / `/dev/stderr` — AND at
 * least one of them is a temp path. Two unjudgeable shapes force `false`:
 * an attached short-option value containing `/` (e.g. `-C/etc`) and a URL
 * (any token containing `://`).
 *
 * A segment containing an exact network-client word is never temp-only.
 * The frame (working-directory proxy) advances only through a `cd <target>`
 * segment whose separator is `&&` and which was not piped into or reached by
 * `||`. That cd is trusted only as far as its own `&&` list goes: past it, a
 * later command also runs when the cd failed, so the frame is unknown. Other
 * `cd` forms, directory-stack commands, and indirect `cd` invocations make the
 * frame unknown too, so later relative arguments fail the predicate. A refused
 * lex or an undefined `cwd` also fails it.
 *
 * Two words that are not spelled like a path are judged as one: an expansion
 * (`$HOME` may name any folder), and, while the frame is unknown, a bare
 * argument (`Documents` after `cd` is a folder in the home directory). There, only
 * commands that touch nothing but their operands pass: `ls` reads the folder it is in.
 *
 * This is a no-ask filter; a `false` return is information only, never a
 * decision.
 */
import { posix } from "node:path";
import { type BashSegment, lexBashCommand } from "#src/permissions/index";

/** The literal temp roots a temp path must land in. */
const TEMP_ROOTS = ["/tmp", "/private/tmp"] as const;

/** Exact network-client words make a segment ineligible for temp-only treatment. */
const NETWORK_CLIENTS = new Set([
  "curl",
  "wget",
  "nc",
  "ncat",
  "netcat",
  "ssh",
  "scp",
  "sftp",
  "rsync",
  "ftp",
  "lftp",
  "telnet",
  "aria2c",
  "socat",
]);

/** Directory-stack commands and indirect cd invocations make the frame unknown. */
const DIRECTORY_COMMANDS = new Set(["cd", "pushd", "popd"]);

/** The two opaque variable names accepted as temp path expansions. */
const TMPDIR_BARE = "$TMPDIR";
const TMPDIR_BRACE = "$" + "{TMPDIR}";

/** The three /dev entries allowed as safe redirect targets. */
const DEV_ALLOWLIST = new Set(["/dev/null", "/dev/stdout", "/dev/stderr"]);

/** One candidate path-like token or redirect target, with its opaqueness. */
interface PathToken {
  readonly text: string;
  readonly opaque: boolean;
}

/** Outcome of classifying one path-like token or redirect target. */
type Verdict = "temp" | "allowed" | "refuse";

/** True when `token` looks like a path the predicate must judge:
 * contains a `/`, equals `.` or `..`, or starts with `~`. */
function isPathLike(token: string): boolean {
  return token.includes("/") || token === "." || token === ".." || token.startsWith("~");
}

/** Commands that print their arguments: a bare word there is text, not a file. */
const TEXT_COMMANDS = new Set(["echo", "printf"]);

/** An opaque word whose only `$` starts `$?` or `$#`. Both always print a digit, so the word can
 * never shrink to `..`. Any other `$` is judged, even one bash keeps or drops: the lexer has
 * removed the quotes, so `..$""` (which is `..`) reads `..$`, and `$"$HOME"` reads `$$HOME`. */
const NUMERIC_WORD = /^[^$`]*\$[?#][^$`]*$/;

/** True when `token` holds an expansion that could name a file. */
function mayExpandToPath(token: PathToken): boolean {
  return token.opaque && !NUMERIC_WORD.test(token.text);
}

/** A glob: even `echo *` reads the directory it runs in. */
const GLOB = /[*?[]/;

/** True when `segment` only prints its arguments. Into a pipe they may become file names. */
function printsText(segment: BashSegment): boolean {
  return TEXT_COMMANDS.has(segment.tokens[0]?.text ?? "") && segment.separator !== "|";
}

/** True when `token` must be judged: a path-like word, an expansion, or an
 * argument (never the command word or an option) in an unknown directory.
 * The target of a `cd` only moves the frame, so `frameAfter` settles it. */
function mustJudge(token: PathToken, index: number, segment: BashSegment, frame: string | undefined): boolean {
  if (isPathLike(token.text)) return true;
  if (index > 0 && segment.tokens[0]?.text === "cd") return false;
  if (mayExpandToPath(token)) return true;
  if (index === 0 || frame !== undefined) return false;
  if (printsText(segment)) return GLOB.test(token.text);
  return !isOptionFlag(token.text);
}

/** Commands that touch only the files they are given. */
const OPERAND_COMMANDS = new Set(["cat", "head", "tail", "cp", "mv", "rm", "mkdir", "touch"]);

/** True when `segment` may work on the directory it runs in without naming it, as `ls`
 * and `grep -r -f /tmp/patterns` do. Any command not known to need operands counts. */
function usesDirectoryImplicitly(segment: BashSegment, judgedArgument: boolean): boolean {
  const command = segment.tokens[0]?.text;
  if (command === undefined || command === "cd" || printsText(segment)) return false;
  return !judgedArgument || !OPERAND_COMMANDS.has(command);
}

/** True when `token` is a shell option flag the predicate must skip past to
 * find a real target: starts with `-` but is not itself path-like and has no
 * `--flag=value` to extract. `cd -P /tmp` has `-P` as the option and `/tmp`
 * as the target. */
function isOptionFlag(token: string): boolean {
  if (token === "-") return false;
  if (!token.startsWith("-")) return false;
  if (isPathLike(token)) return false;
  if (flagValue(token) !== undefined) return false;
  return true;
}

/** The judged value of a `--flag=value` token, or undefined when `token` is
 * not of that form. Anything else is judged as-is. */
function flagValue(token: string): string | undefined {
  if (!token.startsWith("--")) return undefined;
  const eq = token.indexOf("=");
  return eq === -1 ? undefined : token.slice(eq + 1);
}

/** True when `path` is or lies under one of the literal temp roots. */
function isTempPath(path: string): boolean {
  return TEMP_ROOTS.some((root) => path === root || path.startsWith(`${root}/`));
}

/** True when `path` equals `cwd` or lies under it. */
function isUnderCwd(path: string, cwd: string): boolean {
  return path === cwd || path.startsWith(`${cwd}/`);
}

/** True when `text` contains a `..` path segment anywhere — used to refuse
 * `$TMPDIR/../x` shapes that would climb out of the temp root at runtime. */
function hasParentSegment(text: string): boolean {
  return text.split("/").includes("..");
}

/** True when `token` is exactly `$TMPDIR` / `${TMPDIR}` or one of them
 * followed by `/` and a remainder with no `..` segment. False when it is a
 * different opaque word, undefined when the token is not opaque. */
function isTmpDirExpansion(token: PathToken): boolean | undefined {
  if (!token.opaque) return undefined;
  if (token.text === TMPDIR_BARE || token.text === TMPDIR_BRACE) return true;
  if (token.text.startsWith(`${TMPDIR_BARE}/`)) {
    return !hasParentSegment(token.text.slice(TMPDIR_BARE.length + 1));
  }
  if (token.text.startsWith(`${TMPDIR_BRACE}/`)) {
    return !hasParentSegment(token.text.slice(TMPDIR_BRACE.length + 1));
  }
  return false;
}

/** True when `token` is an attached short option value the predicate cannot
 * split (`-C/etc`), or a `--flag=value` form. The value, when present, is
 * classified recursively. */
function shortOptionVerdict(token: PathToken, frame: string | undefined, cwd: string): Verdict | undefined {
  if (!token.text.startsWith("-") || !token.text.includes("/")) return undefined;
  if (token.text.startsWith("--")) {
    const value = flagValue(token.text);
    if (value !== undefined) return classify({ text: value, opaque: token.opaque }, frame, cwd);
  }
  return "refuse";
}

/** True when `token` is an unjudgeable shape (URL, `~` path, opaque word
 * other than `$TMPDIR`). Callers must check `isTmpDirExpansion` first. */
function unjudgeable(token: PathToken): boolean {
  if (token.text.includes("://")) return true;
  if (token.text.startsWith("~")) return true;
  return token.opaque;
}

/** Classifies a literal (non-opaque, non-short-option, non-flag) absolute or
 * relative path against the temp-root, /dev allowlist, cwd, and frame. */
function classifyLiteral(token: PathToken, frame: string | undefined, cwd: string): Verdict {
  if (token.text.startsWith("/")) {
    const normalized = posix.normalize(token.text);
    if (isTempPath(normalized)) return "temp";
    if (DEV_ALLOWLIST.has(normalized)) return "allowed";
    return isUnderCwd(normalized, cwd) ? "allowed" : "refuse";
  }
  if (frame === undefined) return "refuse";
  const resolved = posix.normalize(posix.join(frame, token.text));
  if (isTempPath(resolved)) return "temp";
  return isUnderCwd(resolved, cwd) ? "allowed" : "refuse";
}

/** Classifies one path-like `token` (or redirect target) against the rules.
 * Returns `temp` when the path is a temp path (the credit), `allowed` when
 * it is some other safe value (cwd, /dev, `$TMPDIR` expansion), and `refuse`
 * when it cannot be judged or falls outside the safe set. */
function classify(token: PathToken, frame: string | undefined, cwd: string): Verdict {
  const short = shortOptionVerdict(token, frame, cwd);
  if (short !== undefined) return short;
  const tmpdir = isTmpDirExpansion(token);
  if (tmpdir !== undefined) return tmpdir ? "temp" : "refuse";
  if (unjudgeable(token)) return "refuse";
  return classifyLiteral(token, frame, cwd);
}

/** The frame a segment leaves behind. Directory changes are trusted only
 * for `cd <target> &&` when the prior segment did not pipe into the cd, and
 * was not an `||` that may have skipped it. All other cd forms and any
 * directory-stack command make the frame unknown. */
function frameAfter(
  segment: BashSegment,
  previous: BashSegment | undefined,
  frame: string | undefined,
  cwd: string,
): string | undefined {
  const [command, ...rest] = segment.tokens;
  const hasLaterDirectoryCommand = rest.some((token) => DIRECTORY_COMMANDS.has(token.text));
  if (hasLaterDirectoryCommand) return undefined;
  if (command?.text === "pushd" || command?.text === "popd") return undefined;
  if (command?.text !== "cd") return frame;
  if (segment.separator !== "&&" || previous?.separator === "|" || previous?.separator === "||") return undefined;
  const target = rest.find((token) => !isOptionFlag(token.text));
  if (target === undefined || target.text === "-") return undefined;
  if (classify({ text: target.text, opaque: target.opaque }, frame, cwd) === "refuse") return undefined;
  if (target.text.startsWith("/")) return posix.normalize(target.text);
  return frame === undefined ? undefined : posix.normalize(posix.join(frame, target.text));
}

/** True when the command after `segment` runs only if `segment` was reached:
 * `&&`, or the next stage of the same pipeline. */
function continuesList(segment: BashSegment): boolean {
  return segment.separator === "&&" || segment.separator === "|";
}

/** Classifies every path-like token and redirect target in one segment.
 * Returns `true` when any verdict was `temp` (so far). Returns `false` when
 * any verdict was `refuse`; the caller then returns false from the whole
 * predicate. A `--flag=value` token is judged by its VALUE — the flag name
 * hides any `/`, `.`, `..`, or `~` the value contains, so the whole token
 * would not look path-like on its own. */
function classifySegment(
  segment: BashSegment,
  frame: string | undefined,
  cwd: string,
): { readonly hasTempPath: boolean; readonly refused: boolean } {
  let hasTempPath = false;
  for (const redirect of segment.redirects) {
    const verdict = classify({ text: redirect.target, opaque: redirect.opaque }, frame, cwd);
    if (verdict === "refuse") return { hasTempPath, refused: true };
    if (verdict === "temp") hasTempPath = true;
  }
  let judgedArgument = false;
  for (const [index, token] of segment.tokens.entries()) {
    const judged = { text: flagValue(token.text) ?? token.text, opaque: token.opaque };
    if (!mustJudge(judged, index, segment, frame)) continue;
    judgedArgument ||= index > 0;
    const verdict = classify(judged, frame, cwd);
    if (verdict === "refuse") return { hasTempPath, refused: true };
    if (verdict === "temp") hasTempPath = true;
  }
  if (frame === undefined && usesDirectoryImplicitly(segment, judgedArgument)) return { hasTempPath, refused: true };
  return { hasTempPath, refused: false };
}

/** True when the command touches only temp paths, `$TMPDIR`, paths under
 * `cwd`, and the three allowlisted /dev entries — and at least one of those
 * paths is a literal temp root. A refused lex, an undefined `cwd`, or any
 * unjudgeable token (URL, attached short option, opaque non-`$TMPDIR`, or a
 * relative argument after an unresolvable cd) returns false. */
export function isTempOnly(command: string, cwd: string | undefined): boolean {
  if (cwd === undefined || cwd === "") return false;
  const lexed = lexBashCommand(command);
  if (lexed.kind === "refused") return false;

  const normalizedCwd = posix.normalize(cwd);
  if (normalizedCwd === "" || normalizedCwd === ".") return false;
  let frame: string | undefined = normalizedCwd;
  let listStart: string | undefined = frame;
  let hasTempPath = false;

  let previous: BashSegment | undefined;
  for (const segment of lexed.segments) {
    if (segment.tokens.some((token) => NETWORK_CLIENTS.has(token.text))) return false;
    const outcome = classifySegment(segment, frame, normalizedCwd);
    if (outcome.refused) return false;
    if (outcome.hasTempPath) hasTempPath = true;
    frame = frameAfter(segment, previous, frame, normalizedCwd);
    if (!continuesList(segment)) {
      // The next command runs whether or not this list's cd worked.
      if (frame !== listStart) frame = undefined;
      listStart = frame;
    }
    previous = segment;
  }

  return hasTempPath;
}
