/**
 * Per-segment evaluation of a model-authored Bash command (spec §4 US-005).
 *
 * Precedence, fixed and order-independent within a stage (spec R6 + US-005.3):
 *   1. the non-string / empty-command guards
 *   2. ANY segment matches deny   -> deny the whole call (breach false)
 *   3. payload checks per segment -> DENIED_FLAGS, containment, redirects, cd (breach as today)
 *   4. the lexer refused the command -> the escalatable lexical refusal
 *   5. EVERY segment must match an allow rule, else the escalatable grant miss
 *   6. ANY segment matches ask    -> ask
 * `escalatable: true` is produced at the two Category A sites above (4 and 5)
 * plus the one payload refusal the gate also cannot adjudicate: an
 * option-shaped `cd` (`cd -`, `cd -P dir`), whose target sits in a slot this
 * reader does not parse (step 3 -- see `checkPayload`). Every OTHER payload
 * denial is affirmatively out of bounds and non-escalatable, so an
 * out-of-bounds command never reaches the human on a later grant miss or
 * refusal. On a refused command the deny and payload checks run over the
 * lexer's `prefix` -- the part before the unreadable construct -- because that
 * is the part a deny rule or a containment breach can still name.
 * Ask is evaluated LAST so it can never grant: an ungranted command that
 * matches an ask rule is a plain denial, not an approval prompt (the same
 * rule the path and argv branches follow in policy.ts).
 *
 * Containment is INJECTED (`resolvePath`), not imported: `policy.ts` imports
 * this module, so importing `resolveWithin` back would be a cycle. The single
 * owner of the root boundary and the `.git/` refusal therefore remains `policy.ts`.
 */

import type { BashSegment, BashToken } from "#src/permissions/index";
import { lexBashCommand } from "#src/permissions/index";
import { type CanonicalResult, canonicalSegments } from "./bash-canonical.ts";
import { cdTargetsFor, createWorkingDirectoryTracker } from "./bash-cwd.ts";
import { deniedFlag } from "./exec-guard.ts";
import { hasManagerWord } from "./manager-words.ts";
import type { NaxDirIndex } from "./nax-dirs.ts";
import { isCoveringExclusion } from "./nax-revert.ts";
import { naxStateRefusalInText } from "./nax-state-guard.ts";
import type { CompiledEntry, CompiledPattern } from "./policy-match.ts";

export type BashCheck =
  | { readonly kind: "allow" }
  | { readonly kind: "ask"; readonly rule: string }
  | {
      readonly kind: "deny";
      readonly reason: string;
      readonly breach: boolean;
      /**
       * True when the gate could not ADJUDICATE the command — the lexer refused
       * it, no allow rule covered a segment, or a `cd` target is option-shaped
       * and sits in a slot this reader does not parse. False when the command
       * is affirmatively out of bounds (root escape, `.git/`, a denied flag, an
       * explicit deny rule, a `cd` target outside the root). Only the former
       * may be escalated to the ask tier by `escalate` mode; escalating the
       * latter would dissolve the `breach` signal into an approval prompt. See
       * ADR-030.
       */
      readonly escalatable: boolean;
    };

export interface BashCheckArgs {
  readonly tool: string;
  readonly command: unknown;
  /** The stage's compiled ALLOW entry for this tool. */
  readonly grant: CompiledEntry;
  readonly denyEntry?: CompiledEntry;
  readonly askEntry?: CompiledEntry;
  /** Absolute resolved path, or null when the candidate escapes the root or
   * enters `.git/`. Supplied by policy.ts (see the header). */
  /** Resolves a candidate from an effective shell working directory. */
  readonly resolvePath: (candidate: string, cwd: string) => string | null;
  /** The shell's initial working directory. */
  readonly initialPath: string;
  /** Per-policy cache of the `.nax` directories below the root (#2493). */
  readonly naxDirs?: NaxDirIndex;
}

function deny(reason: string, breach = false, escalatable = false): BashCheck {
  return { kind: "deny", reason, breach, escalatable };
}

/**
 * Prefix match, token-wise, with the two rules Exec's `matchesArgvPattern`
 * does not have:
 *
 * - a TRAILING `*` is OPTIONAL, because the spec requires `Bash(bun test *)`
 *   to admit bare `bun test` as well as `bun test src/x.test.ts`;
 * - an OPAQUE token (one that contained `$`-expansion) can match only a bare
 *   `*` pattern token during grant evaluation. Payload validation then refuses
 *   it, because its runtime value cannot be contained safely.
 */
function matchesTokens(patternTokens: readonly CompiledPattern[], tokens: readonly BashToken[]): boolean {
  const required =
    patternTokens.length > 0 && patternTokens[patternTokens.length - 1]?.source === "*"
      ? patternTokens.slice(0, -1)
      : patternTokens;
  if (tokens.length < required.length) return false;
  return required.every((pattern, index) => {
    const token = tokens[index] as BashToken;
    if (token.opaque && pattern.source !== "*") return false;
    return pattern.re.test(token.text);
  });
}

function matchesSegment(entry: CompiledEntry, segment: BashSegment): boolean {
  if (entry.unconditional) return true;
  return entry.argvPatterns.some((tokens) => matchesTokens(tokens, segment.tokens));
}

/** `Tool` for an unconditional entry, else `Tool(<the pattern that matched>)`. */
function ruleExpr(tool: string, entry: CompiledEntry, segment?: BashSegment): string {
  if (entry.unconditional) return tool;
  const sources = entry.raw.filter((pattern) => pattern !== "*");
  const index =
    segment === undefined ? -1 : entry.argvPatterns.findIndex((tokens) => matchesTokens(tokens, segment.tokens));
  const matched = index === -1 ? undefined : sources[index];
  return `${tool}(${matched ?? entry.raw.join(", ")})`;
}

function render(segment: BashSegment): string {
  return segment.tokens.map((token) => token.text).join(" ");
}

/**
 * The filesystem path a word can actually address, once a prefix is stripped.
 *
 * A word carrying a separator is not necessarily the path: `--output=/etc/passwd`
 * and `-o/etc/passwd` both hide one behind a flag, and `resolveWithin` reads the
 * whole word as a RELATIVE path (`<root>/--output=/etc/passwd`), so the escape
 * lives in the embedded value while the raw word looks contained. Extract it:
 *
 *   --output=/etc/passwd -> /etc/passwd   (value after an `=` that precedes a separator)
 *   -o/etc/passwd        -> /etc/passwd   (from the first separator on a `-`-led word)
 *   ../etc/passwd        -> ../etc/passwd (no prefix: the word itself)
 *   link                 -> link          (no prefix: a bare word can be a symlink out)
 *
 * The last line is why this runs on EVERY non-opaque word rather than only the
 * separator-bearing ones: a bare `link` can be a symlink to a target outside the
 * root, and a word that does not exist safely joins under the root because
 * `realOrRaw` walks up to the nearest existing ancestor and never throws.
 */
function containmentTarget(text: string): string {
  // The value after `=` is the target whether or not it contains a separator:
  // `--output-dir=..` escapes just as `--output-dir=../x` does, and reading the
  // whole word instead resolves `<root>/--output-dir=..` -- a literal segment
  // that is trivially inside the root while the command receives `..`.
  const equals = text.indexOf("=");
  const slash = text.indexOf("/");
  if (equals !== -1 && (slash === -1 || equals < slash)) return text.slice(equals + 1);
  if (slash === -1) return text;
  if (text.startsWith("-")) return text.slice(slash);
  return text;
}

function hasUnmodelledExpansion(text: string): boolean {
  return ["*", "?", "[", "]", "{", "}"].some((character) => text.includes(character));
}

function resolveAll(args: BashCheckArgs, candidate: string, cwd: readonly string[]): readonly string[] | undefined {
  const resolved = cwd.map((directory) => args.resolvePath(candidate, directory));
  return resolved.every((path): path is string => path !== null) ? resolved : undefined;
}

// Same grammar as GIT_OPTIONS in bash-canonical.ts: what may sit between `git` and its subcommand.
const GIT_FLAG_OPTIONS = new Set([
  "--no-pager",
  "-p",
  "--paginate",
  "--bare",
  "--literal-pathspecs",
  "--no-replace-objects",
  "-P",
  "--no-lazy-fetch",
  "--no-optional-locks",
  "--no-advice",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
]);
const GIT_VALUE_OPTIONS = new Set(["-C", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--attr-source"]);
const GIT_ESCAPE_OPTIONS = ["-c", "--config-env", "--exec-path"];

function escapeOptionName(word: string): string | undefined {
  return GIT_ESCAPE_OPTIONS.find((option) => word === option || word.startsWith(`${option}=`));
}

/**
 * How many words the git global option at `j` spans, or 0 when `words[j]` is the subcommand.
 * An option this file does not list is skipped with its possible value: `--key=value` is one
 * word, else a following non-option word may be its value. Skipping keeps a later `-c`
 * visible, so an option the list lacks cannot hide it.
 */
function globalOptionSpan(words: readonly string[], j: number): number {
  const next = words[j] as string;
  if (GIT_FLAG_OPTIONS.has(next)) return 1;
  if (GIT_VALUE_OPTIONS.has(next)) return 2;
  if (!next.startsWith("-")) return 0;
  const value = words[j + 1];
  return next.includes("=") || value === undefined || value.startsWith("-") ? 1 : 2;
}

/**
 * The git global option (`-c`, `--config-env`, `--exec-path`) that runs before a git
 * subcommand, found at ANY token position so a wrapper in front cannot hide it. A
 * non-command `git` word is refused too (fails closed).
 */
function gitConfigOption(words: readonly string[]): string | undefined {
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i] as string;
    if (word !== "git" && !word.endsWith("/git")) continue;
    for (let j = i + 1; j < words.length; ) {
      const escapeOption = escapeOptionName(words[j] as string);
      if (escapeOption !== undefined) return escapeOption;
      const span = globalOptionSpan(words, j);
      if (span === 0) break;
      j += span;
    }
  }
  return undefined;
}

function refuseWords(words: readonly string[]): BashCheck | undefined {
  // Same list and normalizer as Exec: a prefix grant gates the verb, never the
  // payload, so `bun add x --registry https://evil` satisfies `bun add *`.
  // US-007: the short installer flags (`-i`, `-g`) belong to the package
  // managers that read them — `grep -i` and `sed -i` are ordinary reads — so
  // they are screened only when a manager word is in the command.
  const flag = deniedFlag(words, { shortFlags: hasManagerWord(words) });
  if (flag !== undefined) return deny(`flag ${flag} is not permitted in a Bash command`);
  const gitOption = gitConfigOption(words);
  if (gitOption !== undefined) return deny(`git global option ${gitOption} is not permitted in a Bash command`);
  return undefined;
}

function redirectRefusal(args: BashCheckArgs, segment: BashSegment, cwd: readonly string[]): BashCheck | undefined {
  for (const redirect of segment.redirects) {
    if (redirect.opaque) {
      return deny(`redirect target "${redirect.target}" depends on expansion this gate cannot resolve`);
    }
    // Redirect targets are NOT in `segment.tokens`, and `resolveWithin` does not
    // expand `~`: it would read `~/evil.txt` as the literal `<root>/~/evil.txt`
    // and wave it through, while `/bin/sh` writes to `$HOME/evil.txt`. Mirrors
    // the `~` guard on the token loop above.
    if (redirect.target.startsWith("~")) {
      return deny(
        `redirect target "${redirect.target}" starts with "~", which depends on expansion this gate cannot resolve`,
      );
    }
    if (hasUnmodelledExpansion(redirect.target)) {
      return deny(`redirect target "${redirect.target}" depends on shell expansion this gate cannot resolve`);
    }
    if (resolveAll(args, redirect.target, cwd) === undefined) {
      return deny(`redirect target "${redirect.target}" resolves outside the permitted root`, true);
    }
  }
  return undefined;
}

function checkPayload(
  args: BashCheckArgs,
  segment: BashSegment,
  cwd: readonly string[],
): { readonly refusal?: BashCheck; readonly cdTargets?: readonly string[] } {
  const words = segment.tokens.map((token) => token.text);

  const wordRefusal = refuseWords(words);
  if (wordRefusal !== undefined) return { refusal: wordRefusal };

  for (const token of segment.tokens) {
    // The exact covering pathspec (a quoted glob) is git pathspec magic, not shell expansion (#2493).
    if (token.opaque || (hasUnmodelledExpansion(token.text) && !isCoveringExclusion(token.text))) {
      return { refusal: deny(`token "${token.text}" depends on shell expansion this gate cannot resolve`) };
    }
    const target = containmentTarget(token.text);
    if (target.startsWith("~")) {
      return {
        refusal: deny(
          `token "${token.text}" addresses "${target}", which starts with "~" and depends on expansion this gate cannot resolve`,
        ),
      };
    }
    if (resolveAll(args, target, cwd) === undefined) {
      return {
        refusal: deny(
          `token "${token.text}" addresses "${target}", which resolves outside the permitted root, or into .git/`,
          true,
        ),
      };
    }
  }

  let cdTargets: readonly string[] | undefined;
  let deferredCategoryA: BashCheck | undefined;
  // `cd` moves every LATER segment's frame of reference, so its target is
  // containment-checked even when it carries no separator (`cd ..`). The
  // resolution and the WHY-unmodellable reasoning are shared with the raw
  // screen via `cdTargetsFor` (bash-cwd.ts). Gated denies every unmodelled
  // case, because containment is the whole point of this mode.
  const cdResult = cdTargetsFor(segment, cwd, args.resolvePath);
  switch (cdResult.kind) {
    case "no-target":
      return { refusal: deny("`cd` with no target is refused") };
    case "option-shaped":
    case "unmodelled":
      // `cd -`, `cd -P dir`, `pushd +N`, `popd`, `command -p ...`: the target
      // or its effect sits in a slot this reader does not parse, so the gate
      // CANNOT ADJUDICATE where the shell lands. That is Category A, like the
      // lexer's own refusal -- not the affirmative out-of-bounds of a `cd`
      // target that resolves outside the root, which stays a non-escalatable
      // breach below. Marking it escalatable keeps a refusal the gate cannot
      // model from preempting the (equally unadjudicable) grant miss when the
      // reorder runs payload checks first. Its redirects are still checked
      // before it is returned, so an out-of-root redirect on the same segment
      // remains an affirmative breach rather than escalating to an ask.
      deferredCategoryA = deny(
        `cd target "${cdResult.text}" is option-shaped, and this gate does not model it`,
        false,
        true,
      );
      break;
    case "opaque":
    case "unresolved":
      return { refusal: deny(`cd target "${cdResult.text}" is not inside the permitted root`, true) };
    case "resolved":
      cdTargets = cdResult.targets;
      break;
    case "not-cd":
      break;
  }

  const redirectDenial = redirectRefusal(args, segment, cwd);
  if (redirectDenial !== undefined) return { refusal: redirectDenial };
  if (deferredCategoryA !== undefined) return { refusal: deferredCategoryA };

  return { cdTargets };
}

/** The shape guards: a non-string or blank command is refused before anything is lexed. */
function invalidCommandDenial(command: unknown): BashCheck | undefined {
  if (typeof command !== "string") return deny(`"command" must be a string`);
  return command.trim() === "" ? deny(`"command" must not be empty`) : undefined;
}

/**
 * nax's run state (#2490): revert, index-hiding and stash in any segment,
 * nested shell or unreadable construct. Never escalatable, and checked BEFORE
 * any escalatable refusal so a user approval can never run it.
 */
function stateDenial(args: BashCheckArgs): BashCheck | undefined {
  const refusal = naxStateRefusalInText(String(args.command), {
    frames: [args.initialPath],
    root: args.initialPath,
    ...(args.naxDirs !== undefined ? { naxDirs: args.naxDirs } : {}),
  });
  return refusal === undefined ? undefined : deny(refusal);
}

function lexicalDenial(lexed: ReturnType<typeof lexBashCommand>): BashCheck | undefined {
  if (lexed.kind !== "refused") return undefined;
  return deny(
    `command contains ${lexed.construct}, which cannot be analysed and is therefore refused -- ` +
      "rewrite it without that construct, or use a structured tool",
    false,
    true,
  );
}

function matchingDenial(args: BashCheckArgs, segments: readonly BashSegment[]): BashCheck | undefined {
  const entry = args.denyEntry;
  if (entry === undefined) return undefined;
  for (const segment of segments) {
    if (segment.tokens[0]?.text === "eval") return deny("Bash canonical analysis refused: eval cannot be analysed");
    if (matchesSegment(entry, segment)) {
      return deny(
        `${args.tool} segment "${render(segment)}" is denied for this stage by rule ${ruleExpr(args.tool, entry, segment)}`,
      );
    }
  }
  return undefined;
}

/**
 * A view per token suffix starting at index 1, so a deny or ask rule sees the
 * command behind any wrapper `canonicalSegments` does not model (`setsid`,
 * `ionice`, `arch`, ...). Rule views only: a view can never grant anything.
 */
function suffixViews(segment: BashSegment): readonly BashSegment[] {
  return segment.tokens.slice(1).map((_, offset) => ({ ...segment, tokens: segment.tokens.slice(offset + 1) }));
}

function ruleSegments(
  segments: readonly BashSegment[],
  refuseUnreadable: boolean,
  withSuffixes: boolean,
): CanonicalResult {
  const views: BashSegment[] = [];
  const add = (segment: BashSegment): void => {
    views.push(segment);
    if (withSuffixes) views.push(...suffixViews(segment));
  };
  for (const segment of segments) {
    add(segment);
    const canonical = canonicalSegments(segment);
    if (canonical.kind === "refused") {
      if (refuseUnreadable) return canonical;
    } else {
      for (const view of canonical.segments) add(view);
    }
  }
  return { kind: "ok", segments: views };
}

/**
 * Runs the per-segment payload checks in order, carrying reachable cwd frames.
 * A Category A refusal (an unmodelled directory change) is deferred while
 * later segments are still checked: an affirmative payload violation anywhere
 * in the command -- an out-of-root read, a denied flag -- is a definitive
 * denial and must win over escalation (ADR-030). Only the first Category A
 * refusal is kept so the reason stays the earliest one.
 */
function payloadRefusal(args: BashCheckArgs, segments: readonly BashSegment[]): BashCheck | undefined {
  const tracker = createWorkingDirectoryTracker(args.initialPath);
  let deferredCategoryA: BashCheck | undefined;
  for (const segment of segments) {
    const result = checkPayload(args, segment, tracker.frames);
    if (result.refusal !== undefined) {
      if (result.refusal.kind !== "deny" || !result.refusal.escalatable) return result.refusal;
      deferredCategoryA ??= result.refusal;
    }
    tracker.advance(segment, result.cdTargets);
    // Incomplete frame sets cannot establish containment. Do not escalate a
    // resource-limit refusal into execution with a silently narrowed set.
    if (tracker.budgetExceeded) return deny("command exceeds the working-directory modelling budget");
  }
  return deferredCategoryA;
}

export function checkBashCommand(args: BashCheckArgs): BashCheck {
  const { command, tool } = args;
  const invalid = invalidCommandDenial(command);
  if (invalid !== undefined) return invalid;
  const state = stateDenial(args);
  if (state !== undefined) return state;

  const lexed = lexBashCommand(command as string);
  // On a refusal the gate still runs its deny and payload checks -- over the
  // lexable prefix, the part before the unreadable construct. The prefix is
  // empty when the refusal preceded any completed word, leaving the checks a
  // no-op and the escalatable lexical refusal intact (Category A).
  const segments = lexed.kind === "ok" ? lexed.segments : lexed.prefix;

  // Only deny/ask see these additional views. Payloads, cwd and grants below
  // continue to evaluate the original tokens (canonicalization cannot grant).
  const views = ruleSegments(
    segments,
    args.denyEntry !== undefined,
    args.denyEntry !== undefined || args.askEntry !== undefined,
  );
  if (views.kind === "refused") return deny(views.reason);
  const matchingSegments = views.segments;
  const denied = matchingDenial(args, matchingSegments);
  if (denied !== undefined) return denied;

  const payload = payloadRefusal(args, segments);
  if (payload !== undefined) return payload;

  const lexical = lexicalDenial(lexed);
  if (lexical !== undefined) return lexical;

  for (const segment of segments) {
    if (args.grant.unconditional || matchesSegment(args.grant, segment)) continue;
    const granted = args.grant.raw.filter((pattern) => pattern !== "*").join(", ");
    const alternatives = granted === "" ? "no command forms are granted for this stage" : `granted forms: ${granted}`;
    return deny(`${tool} is not granted "${render(segment)}" -- ${alternatives}`, false, true);
  }

  for (const segment of matchingSegments) {
    if (args.askEntry !== undefined && matchesSegment(args.askEntry, segment)) {
      return { kind: "ask", rule: ruleExpr(tool, args.askEntry, segment) };
    }
  }

  return { kind: "allow" };
}
