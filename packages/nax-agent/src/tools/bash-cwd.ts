/**
 * Per-segment shell working-directory tracking, shared by the two Bash
 * payload screens (`policy-bash.ts`'s `checkBashCommand` and
 * `policy-bash-raw.ts`'s `screenRawBashCommand`).
 *
 * A `cd` in one segment moves the frame of reference for every LATER segment
 * in the same command (`cd child && cat ../secret` reads `<root>/secret`, not
 * `<root>/child/secret`), so both screens must track it identically to avoid
 * being fooled by it. This module is the ONE definition of "what does a `cd`
 * segment resolve to, and how do separators fold that into the running set
 * of candidate working directories" -- mirroring the `OwnedPathsPolicy` port's
 * `writeRefusal` (`tools/owned-paths.ts`), which is the same
 * one-definition-two-callers shape for a different seam.
 *
 * What this module does NOT decide: what happens when a `cd` cannot be
 * modelled (an option-shaped target, an opaque one, one that fails to
 * resolve). The two callers have OPPOSITE answers to that question --
 * `checkBashCommand` denies (containment is the whole point of gated mode),
 * `screenRawBashCommand` must fail open (raw enforces no containment by
 * definition; see the caller's own docblock for why). `cdTargetsFor` reports
 * WHY a `cd` could not be modelled and leaves the verdict to the caller.
 */
import type { BashSegment, BashToken } from "#src/permissions/index";

/**
 * The outcome of inspecting one segment for a `cd`:
 *
 * - `not-cd`: the segment does not name `cd` (or `pushd`); nothing to track.
 * - `resolved`: a directory change whose target resolved against EVERY frame.
 * - `no-target`: `cd` with no argument at all.
 * - `option-shaped`: the target starts with `-` (`cd -`, `cd -P dir`) and
 *   puts the path in a slot this reader does not parse.
 * - `opaque`: the target contains `$`-expansion; its runtime value is
 *   unknown here.
 * - `unresolved`: the target failed to resolve from at least one current
 *   frame (root escape, `.git/`, or whatever `resolvePath` itself refuses).
 * - `unmodelled`: a directory change this reader cannot model -- directory-
 *   stack arithmetic (`pushd +N`, `popd`) or a `command` option that changes
 *   its shape (`command -p`, `command --`).
 */
export type CdTargetResult =
  | { readonly kind: "not-cd" }
  | { readonly kind: "resolved"; readonly targets: readonly string[] }
  | { readonly kind: "no-target" }
  | { readonly kind: "option-shaped"; readonly text: string }
  | { readonly kind: "opaque"; readonly text: string }
  | { readonly kind: "unresolved"; readonly text: string }
  | { readonly kind: "unmodelled"; readonly text: string };

/** Shell keywords that can precede the command word in a segment. */
const SHELL_KEYWORDS: ReadonlySet<string> = new Set(["if", "then", "else", "elif", "do", "while", "until", "{"]);

type CommandHead =
  | { readonly kind: "head"; readonly index: number; readonly token: BashToken }
  | { readonly kind: "none" }
  | { readonly kind: "unmodelled"; readonly text: string };

/**
 * Index of the token that actually names the command, skipping leading shell
 * keywords (`if`, `then`, ...) and the pass-through wrappers `builtin` and
 * `command`.
 *
 * A reserved word is syntax only when it is UNQUOTED: `'then'` is an
 * executable name, so skipping it would move the frame for a command that
 * never changes directory. `builtin` and `command` are ordinary builtins (sh
 * removes quotes before command lookup), so they stay wrappers when quoted.
 *
 * `command -v` / `command -V` only report on a command and never run it, so
 * the segment is not a directory change at all. Any other option after
 * `command` (`-p`, `--`) puts the command in a shape this reader does not
 * model, so it reports `unmodelled` rather than guessing.
 */
function commandHead(tokens: readonly BashToken[]): CommandHead {
  let index = 0;
  let atCommandStart = true;
  for (;;) {
    const head = tokens[index];
    if (head === undefined) return { kind: "none" };
    if (atCommandStart && !head.quoted && SHELL_KEYWORDS.has(head.text)) {
      index += 1;
      continue;
    }
    if (head.text === "builtin") {
      index += 1;
      atCommandStart = false;
      continue;
    }
    if (head.text !== "command") return { kind: "head", index, token: head };
    const option = tokens[index + 1];
    if (option === undefined) return { kind: "none" };
    if (option.text === "-v" || option.text === "-V") return { kind: "none" };
    if (option.text.startsWith("-")) return { kind: "unmodelled", text: option.text };
    index += 1;
    atCommandStart = false;
  }
}

/**
 * Reads a segment as a possible `cd`, resolving its target against every
 * frame in `cwd` via the caller-supplied `resolvePath` (the same containment
 * callback both policy modules already receive from `policy.ts`).
 *
 * Resolves against ALL reachable frames, not just the first, for the same
 * reason `checkPayload`'s `resolveAll` did: after a short-circuit join more
 * than one frame can be live at once (see `createWorkingDirectoryTracker`),
 * and a target that is safe from one frame but escapes from another must not
 * be silently narrowed to the safe one.
 */
export function cdTargetsFor(
  segment: BashSegment,
  cwd: readonly string[],
  resolvePath: (candidate: string, cwd: string) => string | null,
): CdTargetResult {
  const head = commandHead(segment.tokens);
  if (head.kind === "none") return { kind: "not-cd" };
  if (head.kind === "unmodelled") return head;
  const command = head.token.text;
  if (command === "popd") return { kind: "unmodelled", text: command };
  if (command !== "cd" && command !== "pushd") return { kind: "not-cd" };

  const target = segment.tokens[head.index + 1];
  if (target === undefined) return { kind: "no-target" };
  // `pushd +N` rotates the directory stack; the resulting directory is not a
  // path this reader can resolve.
  if (command === "pushd" && /^\+\d+$/.test(target.text)) return { kind: "unmodelled", text: target.text };

  // `cd -` returns to $OLDPWD and `cd -P x` puts the path in a later slot:
  // both leave a naive reader tracking `<root>/-` as the new frame of
  // reference while the shell is somewhere else. Option-shaped, not modelled.
  if (target.text.startsWith("-")) return { kind: "option-shaped", text: target.text };
  if (target.opaque) return { kind: "opaque", text: target.text };

  const resolved = cwd.map((directory) => resolvePath(target.text, directory));
  if (!resolved.every((path): path is string => path !== null)) return { kind: "unresolved", text: target.text };
  return { kind: "resolved", targets: resolved };
}

/**
 * Folds a segment's `cd` targets (if any) into the running set of reachable
 * working directories.
 *
 * The shell runs a command list left to right, and a simple command can end in
 * success OR failure (an unmodelled failure, or a `cd` whose target does not
 * exist). A short-circuit then keeps the non-executing paths alive: they rejoin
 * at the next `;`, and a conditional branch (`if ... then ... fi`) may never
 * execute at all. Tracking the reachable frames per exit status keeps every
 * such path's working directory live, so a later relative path is judged
 * against ALL of them — the previous separator's target-only replacement
 * dropped the frames a failed `cd` or a skipped branch leaves behind.
 *
 * `|` runs each stage in a subshell, so a `cd` in it never moves the parent and
 * every later stage sees the cwd the pipeline started in. `&` backgrounds the
 * whole and-or list: the parent resumes at the list's entry directory.
 */
export interface WorkingDirectoryTracker {
  /** Frames the next segment executes under. */
  readonly frames: readonly string[];
  /** Advance past `segment` after its payload check produced `cdTargets` (undefined for a non-cd or unmodelled segment). */
  advance(segment: BashSegment, cdTargets: readonly string[] | undefined): void;
}

function unique(paths: readonly string[]): readonly string[] {
  return [...new Set(paths)];
}

export function createWorkingDirectoryTracker(initialPath: string): WorkingDirectoryTracker {
  let entryFrames: readonly string[] = [initialPath];
  let successFrames: readonly string[] = [initialPath];
  let failureFrames: readonly string[] = [initialPath];
  let pipelineFrames: readonly string[] | undefined;
  let pending: BashSegment["separator"];

  const framesForPending = (): readonly string[] => {
    switch (pending) {
      case "&&":
        return successFrames;
      case "||":
        return failureFrames;
      case ";":
        return unique([...successFrames, ...failureFrames]);
      case "|":
        return pipelineFrames ?? unique([...successFrames, ...failureFrames]);
      case "&":
        return entryFrames;
      case undefined:
        return entryFrames;
    }
  };

  return {
    get frames() {
      return framesForPending();
    },
    advance(segment, cdTargets) {
      const executed = framesForPending();
      const segSuccess = unique(cdTargets ?? executed);
      const segFailure = unique(executed);

      let nextSuccess: readonly string[];
      let nextFailure: readonly string[];
      if (pending === "&&") {
        nextSuccess = segSuccess;
        nextFailure = unique([...segFailure, ...failureFrames]);
      } else if (pending === "||") {
        nextSuccess = unique([...segSuccess, ...successFrames]);
        nextFailure = segFailure;
      } else if (pending === "|") {
        // A pipeline stage runs in a subshell: its cwd effect never reaches
        // the parent, and the pipeline status is not determinable here.
        nextSuccess = executed;
        nextFailure = executed;
      } else {
        nextSuccess = segSuccess;
        nextFailure = segFailure;
      }

      const out = segment.separator;
      if (out === ";") {
        entryFrames = unique([...nextSuccess, ...nextFailure]);
        pipelineFrames = undefined;
      } else if (out === "&") {
        // The whole and-or list is backgrounded: the parent stays in the
        // directory the list started in.
        nextSuccess = entryFrames;
        nextFailure = entryFrames;
        pipelineFrames = undefined;
      } else if (out === "|") {
        pipelineFrames = pipelineFrames ?? executed;
        nextSuccess = pipelineFrames;
        nextFailure = pipelineFrames;
      } else {
        pipelineFrames = undefined;
      }
      successFrames = nextSuccess;
      failureFrames = nextFailure;
      pending = out;
    },
  };
}
