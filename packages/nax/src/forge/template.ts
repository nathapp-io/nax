/**
 * Repository PR/MR template discovery.
 *
 * Why preserve-not-fill: passing `--body` / `--description` to `gh` / `glab`
 * suppresses the repo's default template, so callers must read and re-embed it.
 *
 * A candidate is read only when it is a regular file inside the repository
 * (review M16): a template committed as a symlink, directory or FIFO — or one
 * reached through a symlinked directory pointing outside the checkout — is
 * skipped in favour of the next candidate. Accepted content is redacted before
 * it can reach a PR body.
 */
import type { Stats } from "node:fs";
import { lstat } from "node:fs/promises";
import * as path from "node:path";
import { isInside } from "@nathapp/nax-agent/internal";
import { redactSecrets } from "@/logger";
import type { ForgeDeps, ForgeKind } from "./types";

/**
 * Candidate template paths for GitHub, in priority order. Multi-template
 * directories (`PULL_REQUEST_TEMPLATE/`) are intentionally skipped because they
 * are ambiguous unattended.
 */
const GITHUB_TEMPLATE_PATHS: readonly string[] = [
  ".github/PULL_REQUEST_TEMPLATE.md",
  ".github/pull_request_template.md",
  "PULL_REQUEST_TEMPLATE.md",
  "docs/PULL_REQUEST_TEMPLATE.md",
] as const;

/** Preferred single-template location for GitLab. */
const GITLAB_DEFAULT_TEMPLATE_PATH = ".gitlab/merge_request_templates/Default.md";

/**
 * Injectable filesystem seam for the candidate measurement. `lstat` is the
 * default: tests faking a template tree over in-memory paths inject it.
 */
export const _templateDeps: { lstat: (path: string) => Promise<Stats> } = {
  lstat: (path: string): Promise<Stats> => lstat(path),
};

/**
 * Whether `candidatePath` is a regular file inside `workdir`.
 *
 * `lstat` (not `stat`) measures the candidate entry itself, so a symlink is
 * refused even when it points at a regular file in the repository. `isInside`
 * resolves real paths on both sides, refusing a candidate reached through a
 * symlinked directory outside `workdir`. A path that cannot be measured — the
 * ordinary missing-candidate ENOENT, or anything unreadable — is skipped.
 */
async function isRegularFileInside(workdir: string, candidatePath: string): Promise<boolean> {
  let info: Stats;
  try {
    info = await _templateDeps.lstat(candidatePath);
  } catch {
    return false;
  }
  if (!info.isFile()) return false;
  return isInside(workdir, candidatePath);
}

async function firstExisting(workdir: string, deps: ForgeDeps, paths: readonly string[]): Promise<string | null> {
  for (const relPath of paths) {
    const candidatePath = path.join(workdir, relPath);
    if (!(await isRegularFileInside(workdir, candidatePath))) continue;
    const content = await deps.readText(candidatePath);
    if (content !== null) return redactSecrets(content);
  }
  return null;
}

/** Locate the PR/MR template for the repository, or null when none resolves. */
export async function findPrTemplate(workdir: string, forge: ForgeKind, deps: ForgeDeps): Promise<string | null> {
  if (forge === "github") return firstExisting(workdir, deps, GITHUB_TEMPLATE_PATHS);
  if (forge === "gitlab") return firstExisting(workdir, deps, [GITLAB_DEFAULT_TEMPLATE_PATH]);
  return null;
}
