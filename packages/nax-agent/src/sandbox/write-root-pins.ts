/**
 * macOS: a write root stays where it is.
 *
 * Seatbelt's `(subpath X)` covers X itself, so a command that may write in a folder
 * may also remove it and leave a link in its place. srt has no option against that,
 * so the rules are added to the profile it returns, last, because the last matching
 * rule wins. An absent root can still be created as a folder. On Linux a write root
 * is a mount point, which cannot be removed, and an absent one is not granted.
 */
import { NaxError } from "#src/infra/nax-error";

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const PROFILE_FLAG = " -p '";
/** How srt writes a single quote inside its single-quoted profile argument. */
const QUOTED_QUOTE = `'"'"'`;

function profileEnd(line: string): number {
  const flag = line.indexOf(PROFILE_FLAG, line.indexOf(SANDBOX_EXEC));
  if (flag === -1) return -1;
  let at = line.indexOf("'", flag + PROFILE_FLAG.length);
  while (at !== -1 && line.startsWith(QUOTED_QUOTE, at)) at = line.indexOf("'", at + QUOTED_QUOTE.length);
  return at;
}

/**
 * `argv` with every write root pinned. Throws when the profile argument cannot be
 * found (an srt whose format changed), so a command is refused rather than run unpinned.
 */
export function pinWriteRoots(argv: readonly string[], writeRoots: readonly string[]): string[] {
  const index = argv.findIndex((arg) => arg.includes(SANDBOX_EXEC));
  const line = argv[index];
  if (line === undefined || writeRoots.length === 0) return [...argv];
  const end = profileEnd(line);
  if (end === -1) {
    throw new NaxError("[sandbox] the sandbox profile has no end to add write rules to", "SANDBOX_PROFILE_UNKNOWN", {
      stage: "sandbox",
    });
  }
  const roots = writeRoots.map((path) => `(literal ${JSON.stringify(path)})`).join(" ");
  const rules = [
    "",
    `(deny file-write-unlink ${roots})`,
    `(deny file-write-create (require-all (vnode-type SYMLINK) (require-any ${roots})))`,
  ].join("\n");
  const quoted = rules.replaceAll("'", QUOTED_QUOTE);
  return argv.map((arg, i) => (i === index ? line.slice(0, end) + quoted + line.slice(end) : arg));
}
