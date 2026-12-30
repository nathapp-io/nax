import { mkdir, mkdtemp, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { errorMessage } from "@nathapp/nax-agent/internal";
import { NaxError } from "@/errors";
import type { PrInfo, PrRef } from "@/forge";
import { getSafeLogger } from "@/logger";
import { WorktreeManager } from "../worktree/manager";
import { snapshotBaseNax } from "./base-config";
import { botGit } from "./git";
import { BASE_PINNED_PATHS, isPinnedName } from "./path-policy";

export const BOT_GIT_NETWORK_TIMEOUT_MS = 120_000;
/** Deleting a large node_modules is slow, not stuck: the default git cap kills it halfway and leaves the folder. */
export const BOT_WORKTREE_REMOVE_TIMEOUT_MS = 300_000;

export const _checkoutDeps = {
  runGit: botGit,
  reserveWorktree: async (path: string): Promise<void> => {
    await mkdir(dirname(path), { recursive: true });
    await mkdir(path); // Exclusive: an existing checkout (even an empty directory) is never ours.
  },
  ensureGitExcludes: (repoRoot: string): Promise<void> => new WorktreeManager().ensureGitExcludes(repoRoot),
  snapshotBaseNax,
  rm: (path: string): Promise<void> => rm(path, { recursive: true, force: true }),
  rmdir: (path: string): Promise<void> => rmdir(path),
  mkdtemp: (): Promise<string> => mkdtemp(join(tmpdir(), "nax-bot-checkout-")),
  getLogger: getSafeLogger,
  reportError: (message: string): void => {
    process.stderr.write(`${message}\n`);
  },
};

export interface CheckoutRefs {
  readonly head: string;
  readonly base: string;
}

export function checkoutRefs(n: number, suffix: string): CheckoutRefs {
  const prefix = `refs/nax-bot/pr-${n}/checkout-${suffix}`;
  return { head: `${prefix}/head`, base: `${prefix}/base` };
}

export interface PrCheckout {
  readonly worktree: string;
  readonly inPlace?: boolean;
  readonly startHead?: string;
  readonly baseSha: string;
  readonly mergeBase: string;
  readonly snapshotDir: string;
  readonly hasBaseNax: boolean;
  readonly changedFiles: string[];
  /** Keep this checkout as a durable recovery artifact instead of deleting unfinished work. */
  retain?(): void;
  dispose(): Promise<void>;
}

export function botWorktreePath(repoRoot: string, n: number, suffix: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(suffix))
    throw new NaxError("[bot] Invalid checkout suffix", "BOT_CHECKOUT_SUFFIX_INVALID", { stage: "bot", suffix });
  return join(repoRoot, ".nax-wt", `bot-pr-${n}-${suffix}`); // nax-worktree-id-allow: Canonical bot PR path, not a story worktree.
}

async function git(argv: string[], cwd: string, timeoutMs?: number): Promise<string> {
  const result = await _checkoutDeps.runGit(argv, cwd, timeoutMs);
  if (result.exitCode !== 0) {
    const detail = result.timedOut ? "timed out" : result.stderr;
    throw new NaxError(`[bot] git ${argv[0]} failed: ${detail}`, "BOT_CHECKOUT_FAILED", {
      stage: "bot",
      cwd,
      argv,
      exitCode: result.exitCode,
    });
  }
  return result.stdout;
}

/** Compare committed trees, not the base-pinned index. Disabling renames keeps both sides of moves. */
export async function changedPaths(cwd: string, from: string): Promise<string[]> {
  return (await git(["diff", "--name-only", "-z", "--no-renames", from, "HEAD"], cwd)).split("\0").filter(Boolean);
}

async function removeSymlinks(worktree: string): Promise<void> {
  const entries = (await git(["ls-files", "-s", "-z"], worktree)).split("\0");
  for (const entry of entries) {
    if (entry.startsWith("120000 ")) await _checkoutDeps.rm(join(worktree, entry.slice(entry.indexOf("\t") + 1)));
  }
}

function instructionPaths(output: string): string[] {
  return output.split("\0").filter((path) => isPinnedName(basename(path)));
}

async function removePinnedPath(path: string): Promise<void> {
  try {
    await _checkoutDeps.rm(path);
  } catch (cause) {
    // A head-controlled regular-file parent means this nested path is already absent.
    if (
      typeof cause === "object" &&
      cause !== null &&
      "code" in cause &&
      (cause.code === "ENOENT" || cause.code === "ENOTDIR")
    )
      return;
    throw cause;
  }
}

async function pinInstructions(worktree: string, baseSha: string): Promise<void> {
  // Remove head links BEFORE any nested path is touched: a PR can make .nax or packages a link.
  await removeSymlinks(worktree);
  for (const path of BASE_PINNED_PATHS) {
    await removePinnedPath(join(worktree, path));
    const names = (await git(["ls-tree", "--name-only", "-z", baseSha, "--", path], worktree)).split("\0");
    if (names.includes(path)) await git(["checkout", baseSha, "--", path], worktree);
  }
  await removeSymlinks(worktree);
  const headFiles = instructionPaths(await git(["ls-files", "-z"], worktree));
  for (const path of headFiles) await _checkoutDeps.rm(join(worktree, path));
  const baseFiles = instructionPaths(await git(["ls-tree", "-r", "--name-only", "-z", baseSha], worktree));
  for (const path of baseFiles) await git(["checkout", baseSha, "--", path], worktree);
  await removeSymlinks(worktree);
}

function hasErrorCode(cause: unknown, codes: readonly string[]): boolean {
  return typeof cause === "object" && cause !== null && "code" in cause && codes.includes(String(cause.code));
}

async function removeWorktreeParent(repoRoot: string): Promise<void> {
  try {
    await _checkoutDeps.rmdir(join(repoRoot, ".nax-wt")); // nax-worktree-id-allow: Remove only the empty shared bot checkout parent.
  } catch (cause) {
    // Active/retained checkouts and concurrent reservations must never be removed.
    if (!hasErrorCode(cause, ["ENOTEMPTY", "EEXIST", "ENOENT"])) throw cause;
  }
}

async function reserveWorktree(path: string): Promise<void> {
  try {
    await _checkoutDeps.reserveWorktree(path);
  } catch (cause) {
    if (!hasErrorCode(cause, ["ENOENT"])) throw cause;
    // Cleanup can remove the parent between the reservation's two mkdir calls.
    await _checkoutDeps.reserveWorktree(path);
  }
}

export async function cleanupCheckout(input: {
  repoRoot: string;
  worktree?: string;
  snapshotDir?: string;
  failedAdd?: boolean;
  skipWorktreeRemove?: boolean;
  refs?: CheckoutRefs;
}): Promise<void> {
  const { repoRoot, worktree, snapshotDir } = input;
  const actions = [
    // Release refs before another checkout can reuse the exclusive reservation path.
    ...Object.values(input.refs ?? {}).map((ref) => () => git(["update-ref", "-d", ref], repoRoot)),
    ...(worktree && !input.skipWorktreeRemove
      ? [() => git(["worktree", "remove", "--force", worktree], repoRoot, BOT_WORKTREE_REMOVE_TIMEOUT_MS)]
      : []),
    // Git may have failed before registering our exclusively reserved empty directory.
    ...(worktree && input.failedAdd ? [() => _checkoutDeps.rm(worktree)] : []),
    ...(worktree ? [() => removeWorktreeParent(repoRoot)] : []),
    ...(snapshotDir ? [() => _checkoutDeps.rm(snapshotDir)] : []),
  ];
  for (const action of actions) {
    try {
      await action();
    } catch (cause) {
      _checkoutDeps.getLogger()?.warn("bot", "Failed to dispose PR checkout artifact", {
        ...input,
        error: errorMessage(cause),
      });
      // The run log is closed by now and the bot console is silent, so the warning alone reaches nobody.
      const target = worktree ?? snapshotDir ?? repoRoot;
      _checkoutDeps.reportError(`[bot] Checkout cleanup failed for ${target}: ${errorMessage(cause)}`);
    }
  }
}

export async function fetchCheckoutRefs(input: {
  repoRoot: string;
  ref: PrRef;
  info: PrInfo;
  refs: CheckoutRefs;
}): Promise<{ baseSha: string; mergeBase: string }> {
  const { repoRoot, ref, info, refs } = input;
  const headSpec = ref.forge === "github" ? `pull/${ref.number}/head` : `merge-requests/${ref.number}/head`;
  await git(
    ["fetch", "--no-tags", "origin", `+${headSpec}:${refs.head}`, `+refs/heads/${info.baseRef}:${refs.base}`],
    repoRoot,
    BOT_GIT_NETWORK_TIMEOUT_MS,
  );
  const headSha = (await git(["rev-parse", refs.head], repoRoot)).trim();
  if (headSha !== info.headSha) {
    throw new NaxError(`[bot] PR ${ref.number} head moved`, "BOT_PR_HEAD_MOVED", {
      stage: "bot",
      expected: info.headSha,
      actual: headSha,
      number: ref.number,
    });
  }
  const baseSha = (await git(["rev-parse", refs.base], repoRoot)).trim();
  const mergeBase = (await git(["merge-base", baseSha, info.headSha], repoRoot)).trim();
  return { baseSha, mergeBase };
}

/** Prepare an isolated repo-root-contained PR checkout; unwind all owned artifacts on any failure. */
export async function preparePrCheckout(input: {
  repoRoot: string;
  ref: PrRef;
  info: PrInfo;
  suffix: string;
  pinBaseFiles: boolean;
}): Promise<PrCheckout> {
  const { repoRoot, ref, info, suffix, pinBaseFiles } = input;
  const worktree = botWorktreePath(repoRoot, ref.number, suffix);
  const refs = checkoutRefs(ref.number, suffix);
  let created = false;
  let addAttempted = false;
  let added = false;
  let snapshotDir: string | undefined;
  try {
    await _checkoutDeps.ensureGitExcludes(repoRoot);
    await reserveWorktree(worktree);
    created = true; // Only our exclusive reservation grants cleanup ownership on a failed add.
    const { baseSha, mergeBase } = await fetchCheckoutRefs({ repoRoot, ref, info, refs });
    addAttempted = true;
    await git(["worktree", "add", "--detach", worktree, info.headSha], repoRoot, BOT_GIT_NETWORK_TIMEOUT_MS);
    added = true;
    snapshotDir = await _checkoutDeps.mkdtemp();
    const hasBaseNax = await _checkoutDeps.snapshotBaseNax(repoRoot, baseSha, snapshotDir);
    if (pinBaseFiles) await pinInstructions(worktree, baseSha);
    const changedFiles = await changedPaths(worktree, mergeBase);
    const artifacts = { repoRoot, worktree, snapshotDir, refs };
    let retained = false;
    return {
      worktree,
      baseSha,
      mergeBase,
      snapshotDir,
      hasBaseNax,
      changedFiles,
      retain: () => {
        retained = true;
      },
      dispose: () => cleanupCheckout({ ...artifacts, worktree: retained ? undefined : worktree }),
    };
  } catch (cause) {
    await cleanupCheckout({
      repoRoot,
      worktree: created ? worktree : undefined,
      refs: created ? refs : undefined,
      snapshotDir,
      failedAdd: !added,
      skipWorktreeRemove: !addAttempted,
    });
    throw cause;
  }
}
