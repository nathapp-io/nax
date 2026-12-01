// Verbatim copy of nax's src/agents/nax-owned-writes.ts (S3-2), the S2-3c precedent: nax-agent's engine tests exercise the port with nax's real rules; nax's own tests pin the original.
/**
 * Which paths nax refuses to let an agent touch, and to which tools.
 *
 * These rules are nax's, so the module lives in nax (src/agents/) and is
 * injected into nax-agent through the OwnedPathsPolicy port (S3 spec 6.5,
 * D16): nax-agent defines the seam, nax supplies the policy behind it. The
 * `naxOwnedPathsPolicy` adapter at the bottom of this file is that injection.
 *
 * A separate file rather than an addition to nax-agent's policy.ts, for the
 * same reason nax-agent's deny-paths.ts is one: that file carries the
 * containment seam and sits at the project's file-size ratchet, while this is
 * a narrower concern -- it has nothing to do with resolving or containing a
 * path, only with refusing one containment would otherwise allow.
 *
 * Segment-exact, never a prefix or substring match: `.naxignore`,
 * `docs/nax/config.json` and `.nax/mono/api/notes.md` are ordinary paths a
 * tool must still reach.
 *
 * Exact CASE too, except where the caller has established that the filesystem
 * folds case (#2347): there `.NAX/CONFIG.JSON` reaches the very file
 * `.nax/config.json` names, so a case-exact segment match is a hole. See
 * `case-insensitive-fs.ts` for the probe and `foldCase` below for where it is
 * threaded.
 */

import { isAbsolute, relative, resolve, sep } from "node:path";
import { realOrRaw } from "#src/internal/realpath";
import type { OwnedBashCandidate, OwnedPathsPolicy } from "#src/tools/owned-paths";
import { isCaseInsensitiveFs } from "./case-insensitive-fs";

/**
 * The one top-level `.nax/` entry agents may write freely: the scratchpad.
 * Must equal the last segment of nax-agent's SCRATCHPAD_DIR, pinned by a test.
 */
export const NAX_SCRATCHPAD_ENTRY = "scratchpad";

/**
 * Top-level `.nax/` entries an allowWrite opt-in can never open (nax#2260):
 * config is the trust anchor for ungated commands, `mono` holds package
 * configs, and `features` holds every PRD plus the running feature's state.
 */
const NAX_NEVER_OPT_IN: ReadonlySet<string> = new Set(["config.json", "config.local.json", "mono", "features"]);

/**
 * Entries nax loads as human-authored input. The sandbox denies these even
 * when absent, so an agent cannot create one: a new `.nax/rules/x.md` would be
 * injected into every later session's prompt, and `hooks.json` / `plugins/`
 * run unsandboxed on the next `nax run`. `templates/` and `prompts/` held
 * human-authored prompt files (the removed `prompts.overrides` pointed there) and
 * stay denied so an agent cannot plant one. nax creates none of them mid-run (CLI only).
 */
export const NAX_ALWAYS_DENIED_ENTRIES: readonly string[] = [
  "config.json",
  "config.local.json",
  "mono",
  "rules",
  "context.md",
  "hooks.json",
  "plugins",
  "templates",
  "prompts",
];

/**
 * A test file directly inside a feature dir: the acceptance and suggested
 * tests under their per-language names (`.nax-acceptance.test.ts`,
 * `_nax_acceptance_test.py`, `.nax-acceptance.rs`, ...) or a custom
 * `acceptance.testPath`, which is itself a test file name.
 */
const FEATURE_TEST_FILE = /^\.nax-(acceptance|suggested)|[._-](test|spec)\.[a-z0-9]+$/i;

const NO_OPT_INS: ReadonlySet<string> = new Set();

/**
 * Top-level `.nax/` entries a human opened for agent writes by listing them in
 * `execution.sandbox.filesystem.allowWrite` (nax#2260). Only an exact entry
 * counts -- `.nax/rules`, never `.nax/rules/a.md` -- and never the scratchpad
 * (always open) or a NAX_NEVER_OPT_IN entry. Relative entries resolve against
 * `root`, as the sandbox's own write roots do.
 */
export function naxWriteOptIns(root: string, allowWrite: readonly string[]): ReadonlySet<string> {
  const naxDir = resolve(root, ".nax");
  const names = allowWrite
    .map((p) => relative(naxDir, isAbsolute(p) ? resolve(p) : resolve(root, p)))
    .filter((rel) => rel !== "" && !rel.startsWith("..") && !rel.includes(sep) && !isAbsolute(rel))
    .filter((name) => name !== NAX_SCRATCHPAD_ENTRY && !NAX_NEVER_OPT_IN.has(name));
  return new Set(names);
}

/** Exact-case segment comparison: the default for every caller with no filesystem to probe. */
const sameCase = (a: string, b: string): boolean => a === b;

/** Case-insensitive comparison, for a filesystem that folds case (see `isCaseInsensitiveFs`). */
const sameIgnoringCase = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** The one comparison a matcher uses, chosen by its `foldCase` flag. */
type SegmentMatch = (a: string, b: string) => boolean;

/**
 * `.nax/config.json`, or `.nax/mono/<package...>/config.json`, as root-relative segments.
 *
 * `foldCase` relaxes all three comparisons; it is on only where the caller has
 * established that the filesystem holding the path folds case. Every existing
 * caller passes nothing and keeps exact-case behaviour -- including the
 * dispatch-specific wrapper in `config-read-gate.ts`, which folds the file this
 * matches through `isNaxConfigFile` instead.
 */
export function isNaxConfigSegments(segments: readonly string[], foldCase = false): boolean {
  const matches = foldCase ? sameIgnoringCase : sameCase;
  const first = segments[0] ?? "";
  const last = segments[segments.length - 1] ?? "";
  if (!matches(first, ".nax")) return false;
  if (segments.length === 2 && matches(last, "config.local.json")) return true;
  if (!matches(last, "config.json")) return false;
  return segments.length === 2 || (segments.length >= 4 && matches(segments[1] ?? "", "mono"));
}

/**
 * Is `resolved` one of nax's own CONFIG files, relative to `root`?
 *
 * `.nax/config.json`, and `.nax/mono/<package>/config.json` in a monorepo.
 *
 * Why these at all: `quality.commands` are run by key
 * through a shell and never pass the permission gate -- they are trusted
 * because a HUMAN wrote them. That trust rests entirely on a model being
 * unable to write them. An agent holding `Write` under the default
 * `unrestricted` profile could otherwise add a quality command and receive an
 * ungated shell on the next run, routing around every `Bash(...)` rule, the
 * lexer's construct refusals and containment itself.
 *
 * The base policy refuses every tool, reads included. The dispatch-specific
 * wrapper in `src/agents/config-read-gate.ts` conditionally opens read-only
 * access after a clean config-secret scan; writes remain refused.
 */
export function isNaxConfigFile(root: string, resolved: string): boolean {
  const rel = relative(realOrRaw(root), resolved);
  if (rel === "" || rel.startsWith("..")) return false;
  // `.nax/config.json` (2), or `.nax/mono/<package>/config.json` at ANY package
  // depth (>= 4). The real override path is nested -- `loadConfigForWorkdir`
  // reads `.nax/mono/<packageDir>/config.json` where packageDir is the
  // repo-relative package path (nax's `src/config/loader.ts:382`), so a normal
  // `packages/*` layout is 5 segments, not 4. A length-exact rule left every
  // such override writable whenever the story's root was the repo root.
  return isNaxConfigSegments(rel.split(sep), isCaseInsensitiveFs(root));
}

/**
 * The path-bearing tools that MUTATE. Read, Grep, Glob and Git are read-only
 * and are deliberately absent: an agent legitimately reads its own PRD, and
 * refusing that would break ordinary work to close one hole.
 *
 * Bash and Exec are absent because they carry no path fields -- a shell
 * redirect into `.nax/` is gated by the human-authored `Bash(...)` rules and
 * the lexer, which is a different seam from this one.
 */
export const NAX_OWNED_WRITE_TOOLS: ReadonlySet<string> = new Set(["Write", "Edit", "Delete", "GitCommit"]);

/**
 * nax's run-control files at the root: the command channel an agent could
 * otherwise use to PAUSE, ABORT or SKIP stories without writing any code.
 *
 * `.queue.txt.processing` is the atomic-rename target the queue handler reads
 * from (nax's src/execution/queue-handler.ts), so guarding only `.queue.txt` would
 * leave the same hole one rename downstream.
 */
export const QUEUE_CONTROL_FILES: ReadonlySet<string> = new Set([".queue.txt", ".queue.txt.processing"]);

/**
 * The kinds of nax-owned path the raw Bash screen refuses by name.
 * `"config"` is produced by the lexical `isNaxConfigFile` pass, never by
 * `naxOwnedKind` -- see that function.
 */
export type NaxOwnedKind = "prd" | "queue" | "config";

/**
 * Is this path one nax owns the writes to, independent of WHICH tool is asking?
 *
 * `naxOwnedWriteRefusal` answers the same question for the four file-writing
 * tools and returns prose. This predicate is the tool-agnostic half, extracted
 * so the `raw` bash screen (ADR-030) can consult exactly the same path set
 * without being in `NAX_OWNED_WRITE_TOOLS`. One definition, two callers.
 *
 * @param rel - Path relative to the permitted root, `/`-joined.
 *
 * Folds case unconditionally: this path is consulted with no root in hand
 * (`OwnedPathsPolicy.writeRefusal`'s context carries none), so there is nothing
 * to probe. On a case-sensitive volume that also refuses a typed write to a
 * stray `.QUEUE.TXT`, which is never nax's own file there -- refusing it costs
 * nothing, while missing the queue on a volume that DOES fold case costs the
 * run.
 */
export function isNaxOwnedWritePath(rel: string): boolean {
  return naxOwnedKind(rel, true) !== undefined;
}

/**
 * Which kind of nax-owned write path `rel` is, or undefined when it is not one.
 *
 * `/`-joined and root-relative, like `isNaxOwnedWritePath`. Never returns
 * `"config"` -- nax config files are recognised by the lexical
 * `isNaxConfigFile` pass, which `bashRefusal` below runs FIRST over the raw
 * screen's candidates. Keeping the two apart is what lets the policy name the
 * kind it matched without duplicating the config rule here.
 *
 * `foldCase` is the caller's answer to "does the filesystem holding this path
 * fold case?", which only a caller with a root can obtain (see
 * `isCaseInsensitiveFs`). The typed-write path passes `true` with no probe.
 */
export function naxOwnedKind(rel: string, foldCase = false): "prd" | "queue" | undefined {
  const segments = rel.split("/");
  const matches = foldCase ? sameIgnoringCase : sameCase;
  // SEC-5: the run-control file lives at the root, so match it exactly there
  // and not at any other depth -- a nested `sub/.queue.txt` is an ordinary
  // file, not the queue nax reads.
  if (segments.length === 1 && isQueueControlName(segments[0] ?? "", matches)) return "queue";
  const first = segments[0] ?? "";
  const last = segments[segments.length - 1] ?? "";
  if (matches(first, ".nax") && matches(segments[1] ?? "", "features") && matches(last, "prd.json")) {
    return "prd";
  }
  return undefined;
}

/** Is `name` one of the root run-control files, under the caller's comparison? */
function isQueueControlName(name: string, matches: SegmentMatch): boolean {
  for (const file of QUEUE_CONTROL_FILES) if (matches(file, name)) return true;
  return false;
}

/**
 * Refusal text for a Bash command that names (verb "names") or redirects into
 * (verb "redirects into") a nax-owned file.
 *
 * Kind-specific on purpose. The previous screen returned one modification-only
 * sentence for every kind, which read as "you cannot WRITE this" -- so an agent
 * that only wanted to READ a PRD retried a command it will never be allowed to
 * run. Each branch now says what the file IS and what the agent can do instead.
 *
 * The text never spells `.nax/features/` literally: this file is covered by
 * the `check:feature-dir-ssot` gate, so the PRD branch names the token the agent
 * used (`hit`) rather than the tree layout.
 *
 * US-002: `opts.sandboxWrapped` (an available launcher) swaps only the PRD
 * sentence -- reading through Bash is then allowed, writing still is not.
 * `config` and `queue` are unchanged in both modes.
 */
export function naxOwnedBashRefusal(
  tool: string,
  kind: NaxOwnedKind,
  hit: string,
  verb: "names" | "redirects into",
  opts?: { sandboxWrapped?: boolean },
): string {
  switch (kind) {
    case "prd":
      return (
        `${tool} command ${verb} "${hit}", which holds this story's acceptance criteria. ` +
        "nax updates it itself during the run, so it shows as modified. " +
        (opts?.sandboxWrapped === true
          ? "Reading it through Bash is allowed; writing it is not -- nax updates it itself. "
          : "Bash commands naming it are refused, reads included -- leave it as is. ") +
        "To view it, use the `Read` tool."
      );
    case "queue":
      return (
        `${tool} command ${verb} "${hit}", which is nax's run-control queue. ` +
        "Bash commands naming it are refused, reads included -- change the run through the queue command."
      );
    case "config":
      return (
        `${tool} command ${verb} "${hit}", which is nax configuration. ` +
        "Bash commands naming it are refused, reads included -- nax configuration is not changed from inside a run."
      );
  }
}

/**
 * Why `tool` may not touch `rel`, or `undefined` when it may.
 *
 * `rel` MUST be the canonical, posix-separated, root-relative spelling the
 * policy itself derived -- never the caller's own. Matching the caller's
 * spelling means this guard and the policy that approved the call are reading
 * different strings, and every alternate spelling ("./x", "a/../x") walks past
 * the guard. Same rule, and the same reason, as `matchesDenyPaths`.
 *
 * The PRD defines the acceptance criteria the story is judged against. An
 * agent that can rewrite it can pass any review without writing any code,
 * which defeats the review layer without touching a config file.
 *
 * The queue file is the other half of the same concern: it is the run-control
 * channel, and a write there can pause, abort or skip stories outright.
 */
export function naxOwnedWriteRefusal(
  tool: string,
  rel: string,
  exemptRel?: string,
  optIns: ReadonlySet<string> = NO_OPT_INS,
): string | undefined {
  if (!NAX_OWNED_WRITE_TOOLS.has(tool)) return undefined;
  if (!isNaxOwnedWritePath(rel)) {
    return exemptRel !== undefined && rel === exemptRel ? undefined : naxStateRefusal(rel, optIns);
  }
  const segments = rel.split("/");
  // SEC-5: the run-control file lives at the root, so match it exactly
  // there and not at any other depth -- a nested `sub/.queue.txt` is an
  // ordinary file, not the queue nax reads.
  if (segments.length === 1) {
    return `"${rel}" is nax's own run state: it carries the PAUSE/ABORT/SKIP commands that control this run, so no tool may modify it. Change the run through the queue command, not by writing its file.`;
  }
  // nax#2115: the plan session is the ONE writer of a PRD -- its op declares
  // `fileOutput: (input) => input.outputPath` and every plan prompt instructs
  // the agent to write the PRD there rather than reply with it. #2095 added
  // this guard without an exemption, which severed that contract and left
  // `nax plan` unable to produce a PRD in ANY mode.
  //
  // The exemption is PATH-EXACT, not role-shaped: the plan session may write
  // the single path its own op declared, and nothing else. A sibling feature's
  // PRD stays refused even to the plan session, so a planner cannot reach
  // across features to rewrite criteria it is not authoring. `exemptRel` must
  // be the caller's canonical, posix-separated, root-relative spelling --
  // derived by the policy itself, never taken from the agent's own arguments.
  if (exemptRel !== undefined && rel === exemptRel) return undefined;
  return `"${rel}" is nax's own run state: it holds the acceptance criteria this story is judged against, so no tool may modify it. Change the code, not the criteria.`;
}

/**
 * nax#2260: everything else under `.nax/` is nax's own state. Writable: the
 * scratchpad, test files directly inside a feature dir (FEATURE_TEST_FILE --
 * the tool-audit ledgers show these are the only file-tool writes agents need
 * there; the feature's context.md, spec and state files stay refused), and
 * opted-in entries. Config files are left to the earlier, more specific
 * `isNaxConfigFile` refusal, which covers reads too.
 *
 * Only a leading `.nax/` segment is matched, so a monorepo package's own
 * `.nax/` is excluded on purpose -- see `projectStateDenies` in
 * `packages/nax-agent/src/sandbox/policy-builder.ts` for why that is mostly
 * safe to delete and where the one gap (package `rules/`) remains.
 */
function naxStateRefusal(rel: string, optIns: ReadonlySet<string>): string | undefined {
  const segments = rel.split("/");
  // #2347: the leading `.nax/` segment folds, so `.NAX/config.json` is refused.
  // The two compares below it stay EXACT, and both fail closed:
  //   - `isNaxConfigSegments` runs with no fold, so a case-variant config file is
  //     refused with this state text instead of being skipped for the config
  //     refusal (which on this path has no root to probe either);
  //   - the scratchpad entry stays exact, so `.NAX/SCRATCHPAD/x` is refused.
  if (!sameIgnoringCase(segments[0] ?? "", ".nax") || isNaxConfigSegments(segments)) return undefined;
  const entry = segments[1];
  if (segments.length > 2 && (entry === NAX_SCRATCHPAD_ENTRY || optIns.has(entry ?? ""))) return undefined;
  if (segments.length === 4 && entry === "features" && FEATURE_TEST_FILE.test(segments[3] ?? "")) return undefined;
  return (
    `"${rel}" is nax's own state, which agents do not modify. Under .nax/, write only to your scratchpad ` +
    "(.nax/scratchpad/) or to a feature's acceptance test file. " +
    "A human can open a path for a story by listing it in execution.sandbox.filesystem.allowWrite in the project config."
  );
}

/** `outOfRootReason`'s text for a nax config file (completes `path "x" <text>`). */
export const NAX_CONFIG_REFUSAL =
  // The base policy refuses reads too; config-read-gate.ts conditionally opens
  // read-only tools after a clean secret scan. This text describes the base rule.
  "is one of nax's own config files, which every tool is refused regardless of grant -- " +
  "`quality.commands` are run through a shell WITHOUT passing the " +
  "permission gate because a human wrote them, so editing this file is a route to running " +
  "an ungated command on the next run";

/**
 * The first frame that hits, in today's two-pass order per frame (see the raw
 * Bash screen in policy-bash-raw.ts): the lexical config check, then the
 * resolver's PRD/queue check. Both fold case when the root's filesystem does
 * (#2347), probed once here rather than per candidate.
 */
function firstOwnedHit(root: string, candidates: readonly OwnedBashCandidate[]): NaxOwnedKind | undefined {
  const foldCase = isCaseInsensitiveFs(root);
  for (const candidate of candidates) {
    if (isNaxConfigFile(root, candidate.lexical)) return "config";
    const kind = candidate.rel === null ? undefined : naxOwnedKind(candidate.rel, foldCase);
    if (kind !== undefined) return kind;
  }
  return undefined;
}

/** nax's OwnedPathsPolicy: this module's rules behind the S3-2 port. */
export const naxOwnedPathsPolicy: OwnedPathsPolicy = {
  writeRefusal: (tool, rel, ctx) => naxOwnedWriteRefusal(tool, rel, ctx.exemptRel, ctx.optIns),
  configRefusal: (root, resolved) => (isNaxConfigFile(root, resolved) ? NAX_CONFIG_REFUSAL : undefined),
  bashRefusal: (tool, token, candidates, ctx) => {
    const kind = firstOwnedHit(ctx.root, candidates);
    if (kind === undefined) return undefined;
    // US-002: sandbox-wrapped, a token that only NAMES a PRD is allowed.
    if (ctx.verb === "names" && ctx.sandboxWrapped && kind === "prd") return undefined;
    return naxOwnedBashRefusal(tool, kind, token, ctx.verb, { sandboxWrapped: ctx.sandboxWrapped });
  },
  deniedEntries: NAX_ALWAYS_DENIED_ENTRIES,
  rootWriteDenies: [...QUEUE_CONTROL_FILES],
  scratchpadEntry: NAX_SCRATCHPAD_ENTRY,
  writeOptIns: naxWriteOptIns,
};
