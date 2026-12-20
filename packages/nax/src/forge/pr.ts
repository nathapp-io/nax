/**
 * Reading and creating PRs/MRs through the `gh` and `glab` CLIs.
 */
import { NaxError } from "@/errors";
import type { ForgeDeps, ForgeKind } from "./types";

/** Matches the first http(s) URL — `gh`/`glab` print the URL on stdout. */
const URL_REGEX = /https?:\/\/\S+/;

/** Best-effort URL extraction: try `{url}`/`{web_url}` JSON first, then a raw regex. */
export function extractUrl(stdout: string): string | undefined {
  try {
    const parsed = JSON.parse(stdout) as { url?: string; web_url?: string };
    if (parsed.url) return parsed.url;
    if (parsed.web_url) return parsed.web_url;
  } catch {
    // fall through to regex extraction
  }
  return stdout.match(URL_REGEX)?.[0];
}

/** Argv for reading the branch's existing PR/MR as JSON. */
export function viewArgv(forge: ForgeKind, branch: string, githubFields: string): string[] {
  return forge === "github"
    ? ["gh", "pr", "view", branch, "--json", githubFields]
    : ["glab", "mr", "view", branch, "--output", "json"];
}

/** The field `gh pr view` reports the head sha in; `readPrHeadSha` asks for it alone. */
const GITHUB_HEAD_FIELD = "headRefOid";
/** GitLab's MR object carries its head sha as `sha`, the field `readPrInfo` reads too. */
const GITLAB_HEAD_FIELD = "sha";

/** A parsed JSON object: the only shape a `view` answer's head can be read from. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The head sha a forge's `view` answer carries, when it carries one. */
function headOf(forge: ForgeKind, fields: Record<string, unknown>): string | undefined {
  const value = fields[forge === "github" ? GITHUB_HEAD_FIELD : GITLAB_HEAD_FIELD];
  return typeof value === "string" ? value : undefined;
}

/**
 * The PR/MR's head sha as the forge reports it now, read with the same view command a `view` of the
 * PR's state uses. `undefined` on a non-zero exit, an unusable answer or no sha at all — never a
 * guess: a caller about to release a head it has not checked must read an unknown head as a hold.
 *
 * It lives in the forge layer because every layer above reads the head the same way — `nax workflow
 * promote` before its checks and again before the ready write, and a final-mode publish before
 * promoting the draft PR its CI just passed.
 */
export async function readPrHeadSha(
  forge: ForgeKind,
  prRef: string,
  deps: ForgeDeps,
  cwd: string,
): Promise<string | undefined> {
  try {
    const result = await deps.run(viewArgv(forge, prRef, GITHUB_HEAD_FIELD), { cwd });
    if (result.exitCode !== 0) return undefined;
    const out = result.stdout.trim();
    const parsed: unknown = out === "" ? undefined : JSON.parse(out);
    return isRecord(parsed) ? headOf(forge, parsed) : undefined;
  } catch {
    // An unreadable or unparseable answer is an unknown head, exactly as a missing one is.
    return undefined;
  }
}

/**
 * The argv that lists a branch's open PRs/MRs. GitHub names the repository explicitly when the caller
 * supplies one: the CLI otherwise resolves it from its own environment — `GH_REPO`, else the working
 * directory's remote — which need not be the repository the caller is about to write to.
 */
function listArgv(forge: ForgeKind, branch: string, repo: string | undefined): string[] {
  if (forge !== "github") return ["glab", "mr", "list", "--source-branch", branch, "--output", "json"];
  const repository = repo === undefined ? [] : ["--repo", repo];
  return ["gh", "pr", "list", "--head", branch, "--state", "open", "--json", "number", ...repository];
}

/**
 * Whether an open PR/MR exists for the branch.
 *
 * BUG-8: a non-zero exit must NOT read as "no open PR". A `gh` auth failure or a
 * transient API error both exit non-zero, and treating that as a green light let
 * two concurrent runs each open a PR. Throwing makes the caller decide, and the
 * safe decision is to skip.
 *
 * `glab mr list` has no `--state` flag: it lists open MRs unless told otherwise (nax#2598).
 *
 * @param repo - The repository to ask about, as `[HOST/]OWNER/REPO`, when the caller has verified which
 *   repository it is about to push to. GitHub is then asked about that repository and no other, so a
 *   `GH_REPO` set in the environment, or a checkout whose default remote differs, cannot answer for a
 *   different repository. Naming the host (`github.com/owner/repo`) is what keeps `GH_HOST` from
 *   answering for a repository of the same name on another host. `glab` resolves its own repository and
 *   ignores this.
 */
export async function hasOpenPr(
  forge: ForgeKind,
  branch: string,
  deps: ForgeDeps,
  cwd: string,
  repo?: string,
): Promise<boolean> {
  const result = await deps.run(listArgv(forge, branch, repo), { cwd });
  if (result.exitCode !== 0) {
    throw new NaxError(
      `hasOpenPr: forge CLI exited with code ${result.exitCode}: ${result.stderr.trim()}`,
      "FORGE_PR_LIST_FAILED",
      { forge, branch, exitCode: result.exitCode },
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch (cause) {
    throw new NaxError(`[forge] Cannot parse open PR list for ${branch}`, "FORGE_PR_LIST_UNPARSEABLE", {
      stage: "forge",
      forge,
      branch,
      cause,
    });
  }
  if (!Array.isArray(parsed)) {
    throw new NaxError(`[forge] Open PR list is not an array for ${branch}`, "FORGE_PR_LIST_UNPARSEABLE", {
      stage: "forge",
      forge,
      branch,
    });
  }
  return parsed.length > 0;
}

/** Inputs required to open a PR/MR. */
export interface OpenPrInput {
  title: string;
  body: string;
  branch: string;
  draft: boolean;
  /**
   * The branch the PR/MR targets (US-003). Absent leaves the forge's own default branch as the base,
   * which is what every caller did before `workflow.prBase` existed — so the argv is unchanged then.
   */
  base?: string;
}

/**
 * The base-branch flag pair, empty when no base was requested. Placed directly after the head/source
 * pair and before `--draft`: `gh`/`glab` accept the flags in any order, but a stable position keeps
 * the argv readable and the tests exact. Exported so the inline create argv in `finish/pr/open.ts`
 * spells the flags here rather than in a second copy (US-003).
 */
export function baseArgv(forge: ForgeKind, base: string | undefined): string[] {
  if (base === undefined) return [];
  return forge === "github" ? ["--base", base] : ["--target-branch", base];
}

/**
 * Structurally assignable to `PostRunActionResult` so the auto-PR plugin can
 * return it unchanged, without this module depending on the plugin types.
 */
export interface OpenPrResult {
  success: boolean;
  message: string;
  url?: string;
}

/** Open a PR/MR, as a draft or ready for review. */
export async function openPr(
  forge: ForgeKind,
  input: OpenPrInput,
  deps: ForgeDeps,
  cwd: string,
): Promise<OpenPrResult> {
  const baseCmd =
    forge === "github"
      ? ["gh", "pr", "create", "--title", input.title, "--body", input.body]
      : ["glab", "mr", "create", "--title", input.title, "--description", input.body];
  const branchArg = forge === "github" ? ["--head", input.branch] : ["--source-branch", input.branch];
  const draftArg = input.draft ? ["--draft"] : [];

  const result = await deps.run([...baseCmd, ...branchArg, ...baseArgv(forge, input.base), ...draftArg], { cwd });
  if (result.exitCode !== 0) {
    return {
      success: false,
      message: result.stderr.trim() || `forge CLI exited with code ${result.exitCode}`,
    };
  }
  const url = extractUrl(result.stdout);
  return {
    success: true,
    message: `Opened ${forge === "github" ? "PR" : "MR"} for ${input.branch}`,
    ...(url ? { url } : {}),
  };
}
