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
  spawnCopy: async (text: string): Promise<number> => _clipboardDeps.spawn(["pbcopy"], stdinOf(text)).exited,
  /**
   * `tmux load-buffer -w -`: the buffer, and (tmux 3.2+) the outer terminal's clipboard through
   * tmux's own OSC 52. tmux drops an application's OSC 52 unless `set-clipboard on`, and the
   * default is `external`, so inside tmux this is the path that reaches the clipboard over SSH.
   */
  spawnTmux: async (text: string): Promise<number> =>
    _clipboardDeps.spawn(["tmux", "load-buffer", "-w", "-"], stdinOf(text)).exited,
};

export function osc52(text: string): string {
  return `\u001b]52;c;${Buffer.from(text, "utf8").toString("base64")}\u0007`;
}

/** OSC 52 first (any terminal that honours it), then tmux's buffer, then pbcopy on macOS; each best effort. */
export async function copyToClipboard(text: string): Promise<void> {
  _clipboardDeps.write(osc52(text));
  if (_clipboardDeps.inTmux()) {
    try {
      await _clipboardDeps.spawnTmux(text);
    } catch {
      // Best effort: OSC 52 was already sent; tmux may be missing from PATH.
    }
  }
  if (_clipboardDeps.platform !== "darwin") return;
  try {
    await _clipboardDeps.spawnCopy(text);
  } catch {
    // Best effort: OSC 52 was already sent; pbcopy may be unavailable.
  }
}
