/**
 * The path candidate carried by one install-command argv token.
 *
 * Split out as a leaf so `package-managers.ts` stays under its size and
 * complexity limits: the containment check needs a bare value to check, and a
 * single argv token can carry that value in four different shapes (review M5):
 *
 * - a `--long=value` token carries `value`;
 * - a short flag with an attached value (`-r../x`, `-t/tmp/out`) carries the
 *   part after its two-character flag;
 * - a specifier-scheme token (`file:../../x`, `link:../x`, `portal:../x`,
 *   `git+file:///etc/x`) carries the remainder after the scheme, matched
 *   case-insensitively (`FILE:../x`);
 * - any other non-flag token carries itself.
 *
 * A bare flag with no attached value (`--save-dev`, `-r`) carries nothing
 * here — its value, if any, is the next argv token and is considered on its
 * own. `workspace:` is deliberately NOT a path scheme: it is a version-range
 * protocol (`workspace:*`, `workspace:^1.0`), not a filesystem path.
 *
 * Returns the candidate verbatim (no resolution, no trimming): the caller
 * decides whether it looks like a path and resolves it against the cwd this
 * call will actually run from.
 */
const PATH_SPECIFIER_SCHEMES: readonly string[] = ["git+file:", "file:", "link:", "portal:"];

/** Strip a supported path-specifier scheme prefix, case-insensitively. */
function stripPathScheme(value: string): string {
  const lowered = value.toLowerCase();
  for (const scheme of PATH_SPECIFIER_SCHEMES) {
    if (lowered.startsWith(scheme)) return value.slice(scheme.length);
  }
  return value;
}

/** The value a token carries after its flag prefix, or the token itself when unflagged. */
function flagValue(token: string): string | undefined {
  if (token.startsWith("--")) {
    const equals = token.indexOf("=");
    return equals === -1 ? undefined : token.slice(equals + 1);
  }
  if (token.startsWith("-")) {
    return token.length > 2 ? token.slice(2) : undefined;
  }
  return token;
}

export function installPathCandidate(token: string): string | undefined {
  const value = flagValue(token);
  return value === undefined ? undefined : stripPathScheme(value);
}
