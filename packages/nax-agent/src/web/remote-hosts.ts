/**
 * The hosts a repository's git remotes name: one remote URL at a time (`remoteUrlHost`), or the
 * whole `git remote -v` listing (`gitRemoteHostsOf`). Pure parsers: no git is run here, the host
 * reads the remotes (or its own clone URLs) and hands the text in.
 *
 * An embedder appends these hosts to an exposed web session's allowlist, so a build that may
 * reach the package registries may also reach the git host the repository is pushed to.
 */

/** A git remote URL's scheme prefix (`https://`, `ssh://`, `git://`, `file://`). */
const REMOTE_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

/**
 * An SCP-style remote: `[user@]host:path`. The colon must be followed by a path, so a bare
 * `host:` is not read as one, and the host field excludes `/` so a local path never matches.
 */
const SCP_REMOTE = /^(?:[^@/\s]+@)?([^:/\s]+):\S+$/;

/** The host one remote URL names, lowercased, or `null` when it names none. */
export function remoteUrlHost(text: string): string | null {
  const url = text.trim();
  if (REMOTE_SCHEME.test(url)) {
    try {
      return hostOrNull(new URL(url).hostname);
    } catch {
      // Text that looks like a URL but does not parse names no host we can trust.
      return null;
    }
  }
  const scp = SCP_REMOTE.exec(url);
  return scp === null ? null : hostOrNull(scp[1]);
}

/** A hostname lowercased, or `null` for the empty one a `file://` remote carries. */
function hostOrNull(hostname: string | undefined): string | null {
  const lower = (hostname ?? "").toLowerCase();
  return lower === "" ? null : lower;
}

/** The URL field of one `git remote -v` line (`<name>\t<url> (fetch|push)`), if it has one. */
function remoteUrlOf(line: string): string | undefined {
  return line.trim().split(/\s+/)[1];
}

/**
 * The hosts a repository's remotes name, from the output of `git remote -v`.
 *
 * `(fetch)` and `(push)` lines for one remote repeat its URL, so the result is deduplicated —
 * lowercased, because srt matches a hostname case-insensitively and two spellings of one host
 * would otherwise occupy two entries. Ports and paths are dropped: the allowlist holds hosts.
 */
export function gitRemoteHostsOf(remoteVerboseOutput: string): readonly string[] {
  const hosts: string[] = [];
  const seen = new Set<string>();
  for (const line of remoteVerboseOutput.split("\n")) {
    const url = remoteUrlOf(line);
    const host = url === undefined ? null : remoteUrlHost(url);
    if (host === null || seen.has(host)) continue;
    seen.add(host);
    hosts.push(host);
  }
  return hosts;
}
