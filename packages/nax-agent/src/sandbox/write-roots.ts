/**
 * Which folders a command may write, settled so that no command can move one.
 *
 * The policy is rebuilt for every command, and a command can leave links behind
 * wherever it may write, for this session or for a later one with another root. So a
 * link counts only where no sandboxed command could have made it. Each entry is
 * resolved in one walk, because a process left running can swap a folder and a link
 * between two looks.
 */
import { dirname, parse, sep } from "node:path";
import { realOrRaw, resolveWithLinks } from "#src/internal/realpath";

export interface WriteRoots {
  /** Resolved, without duplicates, the session root first. */
  readonly roots: readonly string[];
  /** Roots left out, as given, because of a link on the way to them. */
  readonly linked: readonly string[];
}

export interface WriteRootsInput {
  /** The session root, resolved: always granted. */
  readonly root: string;
  /** The user's home, resolved. */
  readonly home: string;
  /** Links on the way to the home folder: an entry may spell its path through them. */
  readonly homeLinks: readonly string[];
  /** nax's own list: a link on the way is refused inside a folder this session may write, or a shared one. */
  readonly builtin: readonly string[];
  /** Folders that another session may write though this one may not, resolved: no link in them counts. */
  readonly shared: readonly string[];
  /** `allowWrite`: may name any place, one that another session wrote included, so its links are held to more. */
  readonly configured: readonly string[];
  /** Read-denied paths that a mount hides; a root inside one is kept even when another root covers it. */
  readonly masked: readonly string[];
}

interface Candidate {
  readonly given: string;
  readonly real: string | null;
  readonly links: readonly string[];
  readonly configured: boolean;
}

function within(folder: string, path: string): boolean {
  return path === folder || path.startsWith(folder.endsWith(sep) ? folder : `${folder}${sep}`);
}

/** `/tmp`, `/var`, `~/data`: nax opens neither the top folder nor the home folder itself for writing. */
function isUsersOwnLink(link: string, home: string): boolean {
  const folder = dirname(link);
  return folder === parse(link).root || folder === home;
}

export function settleWriteRoots(input: WriteRootsInput): WriteRoots {
  const { root, home, homeLinks, builtin, shared, configured, masked } = input;
  const candidate = (given: string, isConfigured: boolean): Candidate => {
    const { path, links } = resolveWithLinks(given);
    return { given, real: path, links, configured: isConfigured };
  };
  const candidates = [
    ...[...new Set(builtin)].map((given) => candidate(given, false)),
    ...[...new Set(configured)].map((given) => candidate(given, true)),
  ];
  // Refused candidates count as writable here too: that can only refuse more.
  const writable = [root, ...shared, ...candidates.flatMap(({ real }) => (real === null ? [] : [real]))];
  const isTrusted = ({ links, configured: strict }: Candidate): boolean =>
    links.every(
      (link) =>
        !writable.some((folder) => within(folder, link)) &&
        (!strict || homeLinks.includes(link) || isUsersOwnLink(link, home)),
    );
  const grantOf = (c: Candidate): string[] => (c.real !== null && isTrusted(c) ? [c.real] : []);
  const kept = [...new Set([root, ...candidates.flatMap(grantOf)])];
  const hidden = masked.map(realOrRaw);
  // A root inside another is writable already. Naming it again would only have the
  // runtime resolve it once more, after a command had the chance to swap it.
  const covered = (path: string): boolean =>
    path !== root &&
    kept.some((other) => other !== path && within(other, path)) &&
    !hidden.some((folder) => within(folder, path));
  return {
    roots: kept.filter((path) => !covered(path)),
    // One that leads back into a granted folder loses nothing.
    linked: candidates
      .filter((c) => grantOf(c).length === 0 && !kept.some((folder) => c.real !== null && within(folder, c.real)))
      .map(({ given }) => given),
  };
}
