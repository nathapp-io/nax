/**
 * US-008 (M7): the ONE definition of "can this path be a literal sandbox deny?".
 *
 * Every path the policy emits must be literal: srt's Linux backend would drop a
 * glob deny silently, so `literal()` in policy-builder.ts fails closed instead
 * (`SANDBOX_POLICY_NOT_LITERAL`). That is why agent-controlled inputs -- a `.nax/`
 * entry name or a nested mandatory-deny match -- are filtered before the builder
 * sees them. A symlink whose NAME is plain but whose TARGET holds a glob
 * character (`.nax/zz -> /tmp/a*b`) resolves to a path the builder refuses, so
 * one such link used to make every following sandboxed command fail.
 *
 * The test is on the RESOLVED path (`realOrRaw`, which follows dangling links
 * too), and every site that screens discovered sandbox inputs shares it:
 * `listNaxEntries`, `nestedDenyPaths` and `git-guards.ts`.
 */
import { realOrRaw } from "#src/internal/realpath";
import { SANDBOX_GLOB_CHARS } from "../config/schemas-sandbox.ts";

/** True when `p`'s resolved form holds no sandbox glob character. */
export function isLiteralPath(p: string): boolean {
  return !SANDBOX_GLOB_CHARS.test(realOrRaw(p));
}
