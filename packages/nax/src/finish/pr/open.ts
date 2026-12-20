/**
 * Opening and maintaining the finish PR: draft-first creation (D7), the
 * terminal promote-or-create, and the non-fatal body write.
 *
 * Ported from `flows/nax-finish/steps/pr.ts` (read-only reference, never
 * imported). Restructured so the forge is a required argument — the flow's
 * `knownForge?` fallback existed because the flow had two independent
 * detection sites; the caller detects once and passes it in, which stops the
 * body and the create command from disagreeing about it — and so I/O arrives
 * as `ForgeDeps` rather than a module-level `_prDeps` seam.
 */
import { errorMessage } from "@nathapp/nax-agent/internal";
import { NaxError } from "@/errors";
import type { ForgeDeps, ForgeKind } from "@/forge";
import { baseArgv, extractUrl, hasOpenPr, openPr, readPrHeadSha, viewArgv } from "@/forge";
import { getSafeLogger } from "@/logger";

/** `ForgeDeps` carries no `warn` — this is `updatePrBody`'s own injectable seam, so its
 * non-fatal-failure tests can assert a warning fired instead of only "did not throw". */
export const _openDeps = {
  warn: (message: string, details: Record<string, unknown>): void => {
    process.emitWarning(message, { detail: JSON.stringify(details) });
  },
};

/** How much of a head sha a hold message names it by — the same 12 the publish's own hold uses. */
const SHORT_SHA_LENGTH = 12;

/**
 * Parse `gh pr view --json isDraft,url,state` / `glab mr view --output json` stdout.
 * Closed or merged records must not be reused as the branch's active PR/MR.
 */
export function parseView(stdout: string, forge: ForgeKind): { isDraft: boolean; url?: string; closed: boolean } {
  try {
    const parsed = JSON.parse(stdout) as Record<string, unknown>;
    const closed =
      forge === "github"
        ? parsed.state === "CLOSED" || parsed.state === "MERGED"
        : parsed.state === "closed" || parsed.state === "merged";
    if (forge === "github") {
      return {
        isDraft: parsed.isDraft === true,
        url: typeof parsed.url === "string" ? parsed.url : undefined,
        closed,
      };
    }
    const isDraft = parsed.isDraft === true || parsed.draft === true || parsed.work_in_progress === true;
    return { isDraft, url: extractUrl(stdout), closed };
  } catch {
    return { isDraft: false, url: extractUrl(stdout), closed: false };
  }
}

export interface OpenOrPromoteArgs {
  workdir: string;
  branch: string;
  title: string;
  body: string;
  forge: ForgeKind;
  committedThisRun: boolean;
  /** A4: leave (or create) the PR as a draft instead of promoting it. */
  keepDraft?: boolean;
  /**
   * US-003: the branch a created PR/MR targets (`workflow.prBase`). Absent leaves the forge's default
   * branch, which is what every caller did before the key existed. An already-open PR keeps its own
   * base: this only ever rides a create argv.
   */
  base?: string;
  /**
   * B2 (ci-final-head): the one commit the caller's CI passed on, when the promotion is bound to it.
   * The PR's live head is read immediately before the ready write and must still be that sha; a head
   * that moved — or that cannot be read — refuses the promotion instead of releasing it. If the
   * existing PR cannot be found, ready creation is refused too. Absent preserves the create fallback.
   */
  expectedHeadSha?: string;
}

/**
 * B2: the live PR head read right before the ready write, when the caller bound the promotion to a
 * tested sha. `openOrPromotePr` promotes by branch, so without this a push landing between the
 * caller's CI verdict and this write would mark a head ready that no run ever tested.
 */
async function confirmPromoteHead(args: OpenOrPromoteArgs, deps: ForgeDeps): Promise<void> {
  const expected = args.expectedHeadSha;
  if (expected === undefined) return;
  const live = await readPrHeadSha(args.forge, args.branch, deps, args.workdir);
  if (live === undefined) {
    throw new NaxError(
      `Cannot confirm the PR head of "${args.branch}" before marking it ready`,
      "FINISH_PR_HEAD_UNREADABLE",
      { stage: "finish-pr", branch: args.branch },
    );
  }
  if (live === expected) return;
  throw new NaxError(
    `PR/MR "${args.branch}" head is ${live.slice(0, SHORT_SHA_LENGTH)} but CI passed on ${expected.slice(0, SHORT_SHA_LENGTH)}`,
    "FINISH_PR_HEAD_MOVED",
    { stage: "finish-pr", branch: args.branch, live, expected },
  );
}

/**
 * The `keepDraft` path (A4 spec 7.1): update an existing PR's title and body
 * without promoting it, or create the PR as a draft when the branch has none.
 *
 * A PR a human already marked ready is not demoted; `already-ready` is
 * reported so the result does not claim a draft that does not exist.
 */
async function createDraftPr(args: OpenOrPromoteArgs, deps: ForgeDeps): Promise<{ status: "draft"; url?: string }> {
  const created = await openPr(
    args.forge,
    { title: args.title, body: args.body, branch: args.branch, draft: true, ...(args.base ? { base: args.base } : {}) },
    deps,
    args.workdir,
  );
  if (!created.success) {
    throw new NaxError(
      `Failed to create draft PR/MR for "${args.branch}": ${created.message}`,
      "FINISH_PR_CREATE_FAILED",
      { stage: "finish-pr", branch: args.branch },
    );
  }
  return { status: "draft", url: created.url };
}

async function keepDraftPr(
  args: OpenOrPromoteArgs,
  view: { exitCode: number; stdout: string },
  deps: ForgeDeps,
): Promise<{ status: "draft" | "already-ready"; url?: string }> {
  if (view.exitCode === 0) {
    const before = parseView(view.stdout, args.forge);
    if (!before.closed) {
      // The existing PR's metadata is best-effort, but the forge's post-write state
      // determines whether the result can still refer to it.
      await updatePrBody({ ...args, keepDraft: before.isDraft }, deps);
      const reView = await deps.run(viewArgv(args.forge, args.branch, "isDraft,url,state"), { cwd: args.workdir });
      const after = reView.exitCode === 0 ? parseView(reView.stdout, args.forge) : before;
      if (!after.closed) {
        return { status: after.isDraft ? "draft" : "already-ready", url: after.url ?? before.url };
      }
    }
  }
  return createDraftPr(args, deps);
}

/**
 * Promote the finish's draft PR to ready, or create the PR when the branch
 * has none (the view command failed or the branch's PR/MR is already closed).
 *
 * `committedThisRun` gates the `already-ready` branch's body write (#1674
 * part 3, H2): a run that finds the PR already ready AND made no commit of
 * its own has nothing new to describe, and unconditionally overwriting the
 * body there was destroying human edits — reviewer notes, added context, a
 * checklist — on every re-run, including ones that changed nothing at all.
 * The `opened` and `promoted` branches are unconditional on purpose: `opened`
 * writes the body once at creation time (nothing to clobber yet), and
 * `promoted` means this run itself just moved the PR out of draft, which is
 * squarely "this run produced something to describe".
 */
export async function openOrPromotePr(
  args: OpenOrPromoteArgs & { keepDraft: true },
  deps: ForgeDeps,
): Promise<{ status: "draft" | "already-ready"; url?: string }>;
export async function openOrPromotePr(
  args: OpenOrPromoteArgs & { keepDraft?: false },
  deps: ForgeDeps,
): Promise<{ status: "opened" | "promoted" | "already-ready"; url?: string }>;
export async function openOrPromotePr(
  args: OpenOrPromoteArgs,
  deps: ForgeDeps,
): Promise<{ status: "opened" | "promoted" | "already-ready" | "draft"; url?: string }>;
export async function openOrPromotePr(
  args: OpenOrPromoteArgs,
  deps: ForgeDeps,
): Promise<{ status: "opened" | "promoted" | "already-ready" | "draft"; url?: string }> {
  const view = await deps.run(viewArgv(args.forge, args.branch, "isDraft,url,state"), { cwd: args.workdir });
  if (args.keepDraft) return keepDraftPr(args, view, deps);

  const parsedView = view.exitCode === 0 ? parseView(view.stdout, args.forge) : undefined;
  if (!parsedView || parsedView.closed) {
    if (args.expectedHeadSha !== undefined) {
      throw new NaxError(
        `Cannot confirm the existing PR/MR for "${args.branch}" before marking it ready`,
        "FINISH_PR_HEAD_UNREADABLE",
        { stage: "finish-pr", branch: args.branch },
      );
    }
    const createCmd =
      args.forge === "github"
        ? ["gh", "pr", "create", "--title", args.title, "--body", args.body, "--head", args.branch]
        : ["glab", "mr", "create", "--title", args.title, "--description", args.body, "--source-branch", args.branch];
    const create = await deps.run([...createCmd, ...baseArgv(args.forge, args.base)], { cwd: args.workdir });
    if (create.exitCode !== 0) {
      throw new NaxError(
        `Failed to create PR/MR for "${args.branch}": ${create.stderr.trim() || `exit ${create.exitCode}`}`,
        "FINISH_PR_CREATE_FAILED",
        { stage: "finish-pr", branch: args.branch },
      );
    }
    return { status: "opened", url: extractUrl(create.stdout) };
  }

  const { isDraft, url } = parsedView;
  if (isDraft) {
    // B2: the last read before the ready write — a head that moved since the caller's CI verdict
    // keeps the PR a draft (the throw leaves no write behind at all).
    await confirmPromoteHead(args, deps);
    const readyCmd =
      args.forge === "github" ? ["gh", "pr", "ready", args.branch] : ["glab", "mr", "update", args.branch, "--ready"];
    const ready = await deps.run(readyCmd, { cwd: args.workdir });
    if (ready.exitCode !== 0) {
      throw new NaxError(
        `Failed to promote PR/MR "${args.branch}" to ready: ${ready.stderr.trim() || `exit ${ready.exitCode}`}`,
        "FINISH_PR_PROMOTE_FAILED",
        { stage: "finish-pr", branch: args.branch },
      );
    }
    await updatePrBody(args, deps);
    return { status: "promoted", url };
  }

  if (args.committedThisRun) {
    await updatePrBody(args, deps);
  }
  return { status: "already-ready", url };
}

/**
 * Write the finish title/body onto an already-open PR/MR.
 *
 * Non-fatal by design: this runs after the PR exists, so a failed metadata
 * write must not throw away that state — the caller's returned status/url
 * stays valid either way.
 *
 * `keepDraft` matters on GitLab only (nax#2609): GitLab derives draft state from the
 * title's `Draft:` prefix, so a plain `--title` write un-drafts the MR unless `--draft`
 * rides along. `gh pr edit --title` never changes draft state.
 */
export async function updatePrBody(
  args: { workdir: string; branch: string; title: string; body: string; forge: ForgeKind; keepDraft?: boolean },
  deps: ForgeDeps,
): Promise<void> {
  const editCmd =
    args.forge === "github"
      ? ["gh", "pr", "edit", args.branch, "--title", args.title, "--body", args.body]
      : [
          "glab",
          "mr",
          "update",
          args.branch,
          "--title",
          args.title,
          "--description",
          args.body,
          ...(args.keepDraft ? ["--draft"] : []),
        ];
  try {
    const res = await deps.run(editCmd, { cwd: args.workdir });
    if (res.exitCode !== 0) {
      _openDeps.warn("[finish-pr] Failed to write PR title/body", { branch: args.branch, error: res.stderr.trim() });
    }
  } catch (error) {
    _openDeps.warn("[finish-pr] Failed to write PR title/body", { branch: args.branch, error });
  }
}

/**
 * Open the draft PR the finish run holds its work in (D7).
 *
 * Returns null on every unhappy path — no open-PR check, a create that
 * failed, a forge CLI that could not answer. The draft is a convenience: the
 * terminal promote creates the PR when none exists, so failing the run here
 * would discard work that is otherwise fine. `hasOpenPr` throws on a non-zero
 * exit by design (a `gh` auth failure must not read as "no PR"); `openPr`'s
 * own `deps.run` can also reject outright (missing binary, a killed
 * subprocess) rather than merely returning a non-zero exit — both are wrapped
 * in the same try/catch so this function's "never throws" contract (D4.5)
 * holds regardless of which step failed.
 *
 * A failure is still logged (nax#2598): a draft that never opened leaves the CI wait polling a
 * PR that does not exist, and without the warning nothing in the run log says why.
 */
export async function openDraftFinishPr(
  args: { workdir: string; branch: string; title: string; body: string; forge: ForgeKind; base?: string },
  deps: ForgeDeps,
): Promise<{ url: string } | null> {
  try {
    if (await hasOpenPr(args.forge, args.branch, deps, args.workdir)) return null;
    const result = await openPr(
      args.forge,
      {
        title: args.title,
        body: args.body,
        branch: args.branch,
        draft: true,
        ...(args.base ? { base: args.base } : {}),
      },
      deps,
      args.workdir,
    );
    if (!result.success) warnDraftNotOpened(args, result.message);
    return result.success && result.url ? { url: result.url } : null;
  } catch (err) {
    warnDraftNotOpened(args, errorMessage(err));
    return null;
  }
}

function warnDraftNotOpened(args: { branch: string; forge: ForgeKind }, error: string): void {
  getSafeLogger()?.warn("finish", "Draft PR/MR not opened", {
    storyId: "_run",
    branch: args.branch,
    forge: args.forge,
    error,
  });
}
