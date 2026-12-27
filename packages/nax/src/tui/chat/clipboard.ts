/** A spawn that takes its input on stdin and ignores the output. */
type ClipboardSpawn = (
  command: string[],
  options: { stdin: Uint8Array; stdout: "ignore"; stderr: "ignore" },
) => Pick<Bun.Subprocess, "exited">;

/** The UTF-8 bytes a clipboard subprocess reads on stdin. */
function stdinOf(text: string): { stdin: Uint8Array; stdout: "ignore"; stderr: "ignore" } {
  return { stdin: new TextEncoder().encode(text), stdout: "ignore", stderr: "ignore" };
}

/** Whether an environment is a tmux pane's: tmux sets `TMUX` for every pane, empty means none. */
export function tmuxFromEnv(env: Readonly<Record<string, string | undefined>>): boolean {
  return Boolean(env.TMUX);
}

/** Injectable terminal, tmux and macOS clipboard effects. */
export const _clipboardDeps = {
  write: (text: string): void => {
    process.stdout.write(text);
  },
  platform: process.platform,
  inTmux: (): boolean => tmuxFromEnv(process.env),
  spawn: Bun.spawn as ClipboardSpawn,
  // spawn-deadline: copies in the chat UI only; no run waits on it
  spawnCopy: async (text: string): Promise<number> => _clipboardDeps.spawn(["pbcopy"], stdinOf(text)).exited,
  /**
   * `tmux load-buffer -w -`: the buffer, and (tmux 3.2+) the outer terminal's clipboard through
   * tmux's own OSC 52. tmux drops an application's OSC 52 unless `set-clipboard on`, and the
   * default is `external`, so inside tmux this is the path that reaches the clipboard over SSH.
   */
  spawnTmux: async (text: string): Promise<number> =>
    // spawn-deadline: copies in the chat UI only; no run waits on it
    _clipboardDeps.spawn(["tmux", "load-buffer", "-w", "-"], stdinOf(text)).exited,
};

export function osc52(text: string): string {
  return `\u001b]52;c;${Buffer.from(text, "utf8").toString("base64")}\u0007`;
}

/**
 * What the transports reported for one copy request — evidence, never a delivery claim. OSC 52 has
 * no acknowledgement channel, so a write is only ever a request; a local helper's exit status is
 * the one observation there is to settle feedback on.
 */
export type CopyOutcome =
  /** OSC 52 was written and no local helper applied: the request stands, unacknowledged. */
  | "requested"
  /** The tmux buffer load exited zero and pbcopy did not confirm — the buffer, not the clipboard. */
  | "tmux"
  /** pbcopy exited zero: the one helper that confirms the clipboard itself took the text. */
  | "pbcopy"
  /** A local helper ran and none succeeded, or the OSC write threw with no helper to tell. */
  | "unconfirmed";

/** Write OSC 52, reporting whether the terminal took the write; a throw is not a delivery either. */
function requestOsc(text: string): boolean {
  try {
    _clipboardDeps.write(osc52(text));
    return true;
  } catch {
    // A writer that throws leaves the request unacknowledged; the local helpers below still run.
    return false;
  }
}

/** Whether a local helper's observed result is a success: a nonzero exit or a rejection is not. */
async function helperOk(run: (text: string) => Promise<number>, text: string): Promise<boolean> {
  try {
    return (await run(text)) === 0;
  } catch {
    // A helper that cannot be spawned is a failed helper, not a missing one: the copy is unconfirmed.
    return false;
  }
}

/**
 * OSC 52 first (any terminal that honours it), then tmux's buffer, then pbcopy on macOS; each best
 * effort, in that order, and a throw from any of them settles nothing but that transport. The
 * outcome is the strongest observed evidence: a confirming pbcopy, then a loaded tmux buffer,
 * then a request when no local helper applied, otherwise unconfirmed.
 */
export async function copyToClipboard(text: string): Promise<CopyOutcome> {
  const requested = requestOsc(text);
  const tmux = _clipboardDeps.inTmux() ? await helperOk(_clipboardDeps.spawnTmux, text) : undefined;
  const pbcopy = _clipboardDeps.platform === "darwin" ? await helperOk(_clipboardDeps.spawnCopy, text) : undefined;
  if (pbcopy === true) return "pbcopy";
  if (tmux === true) return "tmux";
  if (tmux === undefined && pbcopy === undefined) return requested ? "requested" : "unconfirmed";
  return "unconfirmed";
}
