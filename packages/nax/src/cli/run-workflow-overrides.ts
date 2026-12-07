/**
 * `nax run --publish <mode>` and `nax run --pr-base <branch>` → the `workflow` block
 * of `cliOverrides` (US-002).
 *
 * Extracted from `bin/nax.ts` for the same reason as `run-publish-override.ts`:
 * `bin/` is a CLI entry point with no unit test of its own and `../../` imports
 * are banned, so a mapping that lived inline there could not be tested at all.
 *
 * Only `workflow.publish` and `workflow.prBase` are set, and an unset flag
 * contributes no key. The CLI layer deep-merges last
 * (`.nax/rules/config-patterns.md` → *Layering Order*), so every other configured
 * `workflow` key — `maxFixRounds`, `timeouts`, … — keeps its value for this run.
 *
 * The branch-name rule itself is not restated here: `isValidPrBase` owns it, the
 * config schema validates with it, and a second copy in `src/cli/` could drift
 * from what the config layer accepts.
 */

import { isValidPrBase, type WorkflowPublishMode } from "@/config";
import { resolvePublishCliOverride } from "./run-publish-override";

/** The `nax run` flags this mapping consumes; an unset flag never replaces a configured value. */
export interface WorkflowCliFlags {
  readonly publish?: string;
  readonly prBase?: string;
}

/** The `workflow` block of `cliOverrides`, `undefined` when neither flag was passed, or the refusal text. */
export type WorkflowCliOverride =
  | { readonly workflow: { readonly publish?: WorkflowPublishMode; readonly prBase?: string } }
  | { readonly error: string };

/** The accepted branch-name shape, as the refusal spells it out for the operator. */
const PR_BASE_RULE =
  'letters, digits, ".", "_", "/" or "-", not starting with "-" or "/", not ending with "/" or ".lock", without ".." or "//", and not HEAD';

/**
 * A recognised value becomes a `workflow` key; an unset flag yields nothing so it never replaces a
 * configured value; an invalid value yields the refusal the CLI prints and exits on.
 *
 * `--publish` is consulted first so that when both flags are invalid the `--publish` refusal is the
 * one the operator sees.
 */
export function resolveWorkflowCliOverrides(flags: WorkflowCliFlags): WorkflowCliOverride | undefined {
  const publish = resolvePublishCliOverride(flags.publish);
  if (publish !== undefined && "error" in publish) return publish;

  if (flags.prBase !== undefined && !isValidPrBase(flags.prBase)) {
    return { error: `nax run --pr-base must be a branch name: ${PR_BASE_RULE} (got "${flags.prBase}")` };
  }

  const workflow: { publish?: WorkflowPublishMode; prBase?: string } = {};
  if (publish !== undefined) workflow.publish = publish.workflow.publish;
  if (flags.prBase !== undefined) workflow.prBase = flags.prBase;
  if (Object.keys(workflow).length === 0) return undefined;
  return { workflow };
}
