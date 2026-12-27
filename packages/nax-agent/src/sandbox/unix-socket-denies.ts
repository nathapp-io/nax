/**
 * macOS: a path a command may not read must not be reachable as a socket either.
 *
 * With an open network srt's Seatbelt profile says `(allow network*)`, which
 * covers unix sockets, and connecting to one is not a file read: an SSH agent
 * below the unreadable `~/.ssh` would still sign. srt has no option for this on an
 * open network, so the rule is added to the profile it returns. On a restricted
 * network srt refuses every unix socket already. On Linux srt blocks
 * creating unix sockets (seccomp), and a mount covers an unreadable path besides.
 */
import { NaxError } from "#src/infra/nax-error";

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const NETWORK_SECTION = "; Network\n";
const OPEN_NETWORK_RULE = "(allow network*)\n";

/** srt passes the profile as one single-quoted shell word. */
function insideSingleQuotes(text: string): string {
  return text.replaceAll("'", `'"'"'`);
}

function denyRule(path: string): string {
  return `(deny network-outbound (remote unix-socket (subpath ${JSON.stringify(path)})))\n`;
}

/**
 * `argv` with a deny per unreadable path straight after the open-network rule:
 * the last matching rule wins in Seatbelt, and srt writes no later network rule.
 * Throws when the profile has no network section (an srt whose format changed),
 * so a command is refused rather than run without the denies.
 */
export function denyUnixSockets(argv: readonly string[], unreadable: readonly string[]): string[] {
  const index = argv.findIndex((arg) => arg.includes(SANDBOX_EXEC));
  const line = argv[index];
  if (line === undefined || unreadable.length === 0) return [...argv];
  // The first section after the program is the profile's: the command comes last.
  const section = line.indexOf(NETWORK_SECTION, line.indexOf(SANDBOX_EXEC));
  if (section === -1) {
    throw new NaxError(
      "[sandbox] the sandbox profile has no network section to add socket rules to",
      "SANDBOX_PROFILE_UNKNOWN",
      { stage: "sandbox" },
    );
  }
  const rules = section + NETWORK_SECTION.length;
  if (!line.startsWith(OPEN_NETWORK_RULE, rules)) return [...argv];
  const at = rules + OPEN_NETWORK_RULE.length;
  const denies = insideSingleQuotes(unreadable.map(denyRule).join(""));
  return argv.map((arg, i) => (i === index ? line.slice(0, at) + denies + line.slice(at) : arg));
}
