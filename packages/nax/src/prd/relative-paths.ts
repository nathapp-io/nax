/**
 * Repo-relative paths in PRD prose (nax#3278).
 *
 * The planner writes where it looked into `analysis`, and that text reaches every
 * implementation agent. An absolute checkout path names nothing in another clone,
 * a worktree or a container, so it is rewritten before the PRD is stored.
 *
 * Prose only: declared path fields have their own frame, decided by
 * `canonicalizePrdWorkdirs`. Pure and deterministic, no I/O.
 */

import type { PRD, StoryRouting, UserStory } from "./types";

const ROOT_IN_PROSE = "the repository root";
const ROOT_IN_CODE = ".";

/** A `~~~` fence, or a code span or fence closed by a backtick run as long as its opening one. */
const CODE_SPAN = /~~~[\s\S]*?~~~|(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g;

/** What stands around a root that is a word in a sentence, not a value such as `--cwd=<root>` or `<root>:/app`. */
const WORD_BEFORE = /(?:^|[\s("'*])$/;
const WORD_AFTER = /^(?:$|[\s.,;!?)"'*]|:(?:\s|$))/;

/**
 * Drop trailing slashes, and drop roots of fewer than two segments: text such as
 * the route `/app/users` would read as a path inside a checkout at `/app`.
 * Longest first, so a root nested in another one is matched whole.
 */
function usableRoots(roots: readonly string[]): string[] {
  const trimmed = roots.map((root) => root.replace(/\/+$/, ""));
  return [...new Set(trimmed)]
    .filter((root) => root.startsWith("/") && root.split("/").filter(Boolean).length >= 2)
    .sort((a, b) => b.length - a.length);
}

/**
 * Matches a root as a whole path. The first alternative is a path below it, whose
 * prefix is removed; the second (captured) is the root itself. Neither matches a
 * longer sibling name (`app-two`, `app.bak`) or a longer path ending in the root.
 */
function rootPattern(roots: readonly string[]): RegExp {
  const escaped = roots.map((root) => root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const before = "(?<![\\p{L}\\p{N}_./~@%+})-])(?:file://)?";
  const below = "/+(?=[^\\s/`'\")>,;:])(?!</|[.\\]?!…]+(?:\\s|$))";
  const itself = "(/*)(?![\\p{L}\\p{N}_@%~+-]|\\.[\\p{L}\\p{N}_])";
  return new RegExp(`${before}(?:${escaped})(?:${below}|${itself})`, "gu");
}

/** Rewrite every path inside one of `roots` as repo-relative; other text is unchanged. */
export function relativizeCheckoutPaths(text: string, roots: readonly string[]): string {
  const usable = usableRoots(roots);
  if (usable.length === 0) return text;
  const pattern = rootPattern(usable);
  const codeSpans = [...text.matchAll(CODE_SPAN)].map((span) => [span.index, span.index + span[0].length] as const);
  return text.replace(pattern, (match: string, itself: string | undefined, offset: number) => {
    if (itself === undefined) return "";
    const end = offset + match.length;
    const inCode = codeSpans.some(([from, to]) => offset >= from && end <= to);
    const isWord =
      WORD_BEFORE.test(text.slice(Math.max(0, offset - 1), offset)) && WORD_AFTER.test(text.slice(end, end + 2));
    return isWord && !inCode ? ROOT_IN_PROSE : ROOT_IN_CODE;
  });
}

function relativizeRouting(routing: StoryRouting, one: (text: string) => string): StoryRouting {
  return {
    ...routing,
    ...(routing.reasoning !== undefined ? { reasoning: one(routing.reasoning) } : {}),
    ...(routing.noTestJustification !== undefined ? { noTestJustification: one(routing.noTestJustification) } : {}),
  };
}

/**
 * Rewrite the prose fields of a PRD. With `scope`, only the named stories change:
 * a caller that adds stories to an existing PRD does not own the rest of it.
 */
export function relativizePrdPaths(prd: PRD, roots: readonly string[], scope?: ReadonlySet<string>): PRD {
  const one = (text: string): string => relativizeCheckoutPaths(text, roots);
  const story = (item: UserStory): UserStory => ({
    ...item,
    title: one(item.title),
    description: one(item.description),
    acceptanceCriteria: item.acceptanceCriteria.map(one),
    ...(item.suggestedCriteria !== undefined ? { suggestedCriteria: item.suggestedCriteria.map(one) } : {}),
    ...(item.outOfScope !== undefined ? { outOfScope: item.outOfScope.map(one) } : {}),
    ...(item.routing !== undefined ? { routing: relativizeRouting(item.routing, one) } : {}),
  });

  const userStories = prd.userStories.map((item) => (scope && !scope.has(item.id) ? item : story(item)));
  if (scope) return { ...prd, userStories };
  return {
    ...prd,
    ...(prd.analysis !== undefined ? { analysis: one(prd.analysis) } : {}),
    ...(prd.outOfScope !== undefined ? { outOfScope: prd.outOfScope.map(one) } : {}),
    userStories,
  };
}
