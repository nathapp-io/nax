/**
 * One keyboard key the chat owns, and the action it runs. `/help` draws one row per pair, so a
 * key's action starts in the same column as every other key's.
 */
export interface KeyHelp {
  readonly key: string;
  readonly action: string;
}

/**
 * The keys the chat implements, in the order `/help` lists them. One row per key: a row holding
 * several `key  action` pairs could align none of them, which is what the block used to do.
 */
export const CHAT_KEYS: readonly KeyHelp[] = [
  { key: "enter", action: "send" },
  { key: "shift+enter", action: "newline (also alt+enter, ctrl+j)" },
  { key: "pgup/pgdn", action: "scroll a page" },
  { key: "shift+up/down", action: "scroll a line" },
  { key: "home/end", action: "top / latest" },
  { key: "ctrl+o", action: "expand/collapse details" },
  { key: "ctrl+g", action: "jobs" },
  { key: "shift+tab", action: "cycle mode (full needs a second press to confirm)" },
  { key: "ctrl+t", action: "cycle reasoning effort" },
  { key: "ctrl+v", action: "paste image" },
  { key: "esc", action: "close overlay or interrupt turn" },
  { key: "ctrl+b", action: "move the running command to the background (twice in tmux)" },
  { key: "ctrl+c", action: "interrupt when running; idle, twice to discard a draft or quit" },
  { key: "ctrl+s", action: "steer the running turn (or interrupt and send)" },
  { key: "up", action: "edit queued messages, then history recall (empty prompt)" },
];

/**
 * The keyboard block `/help` shows under its commands: a heading, then one `<key>  <action>`
 * row per entry of `CHAT_KEYS`, derived from it so the block and the overlay's rows cannot
 * name different keys. Terminal controls, kept together so help stays useful with a large
 * resource catalog.
 */
export const CHAT_KEYBOARD_HELP = ["Keyboard", ...CHAT_KEYS.map((entry) => `${entry.key}  ${entry.action}`)].join("\n");

/** A count with its noun in the form the count reads as: `1 command`, `2 commands`, `0 skills`. */
function counted(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

/**
 * The catalog summary `/help` shows on a native host, or `undefined` when the catalog holds
 * nothing at all — `0 commands · 0 skills` only tells the user there was nothing to list, so
 * the caller omits the line rather than printing it.
 */
export function resourceHelp(commands: number, skills: number): string | undefined {
  if (commands === 0 && skills === 0) return undefined;
  const resources = `${counted(commands, "command", "commands")} · ${counted(skills, "skill", "skills")}`;
  return `${resources} — type / to search; /skills for details`;
}
