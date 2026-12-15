/**
 * The `/help` overlay's rows and its one summary line (US-003).
 *
 * `/help` used to print into the transcript: one row per built-in, an optional summary, a blank
 * row and the keyboard block. A 24-row terminal scrolled the command rows out of the viewport,
 * and because the printed rows padded nothing, no description lined up with another. The
 * command now answers with a `picker` outcome and the screen's picker draws this model instead.
 *
 * Two things make the rows align without the picker knowing anything about help. Every
 * built-in label is padded to the widest one (`/sessions`, nine columns), so the picker's
 * existing `entryRow` — label, `COLUMN_GAP`, detail — starts every description in the same
 * column. And the keyboard block's own heading becomes a row of its own, so the keys follow the
 * commands with nothing between them: the picker draws one row per entry, and an empty spacer
 * would have to be an entry the pointer could land on.
 *
 * One row per key is the third thing (US-005): a row holding several `key  action` pairs
 * aligns none of them, so each key gets a row of its own with its key padded to the widest
 * (`shift+up/down`, thirteen columns) and its action two columns after.
 *
 * `summary` is the note under the rows: `helpSummary` builds it from the catalog the menu lists,
 * so `/help` counts the rows `/` would offer rather than every copy a package ships.
 */
import type { ChatHost } from "@/chat";
import { CHAT_KEYBOARD_HELP, CHAT_KEYS, resourceHelp } from "./help-text";
import type { PickerEntry, PickerModel } from "./picker-model";
import { acpBrainOf, COMMAND_DESCRIPTIONS, COMMANDS } from "./slash-commands";
import { catalogMenuEntries } from "./slash-menu";

/** The overlay's title, drawn by the picker's own frame. */
export const HELP_TITLE = "Help";

/** What Return does on a command row the overlay runs at once (US-005). */
const HELP_RUN_HINT = "Enter runs";

/** What Return does on a command row the overlay stages into the prompt instead (US-005). */
const HELP_STAGE_HINT = "Enter stages";

/**
 * The built-ins whose Help row stages the command rather than running it (US-005): `/clear`
 * and `/quit` both end the session the user is reading about, so a Return on either one only
 * puts the line in the prompt. The Return that submits it is then the typed command, and it
 * takes the ordinary path — close confirmation included.
 */
const STAGED_COMMANDS: ReadonlySet<string> = new Set(["clear", "quit"]);

/** Whether Return on the Help row naming `name` stages the command instead of running it. */
export function stagesFromHelp(name: string): boolean {
  return STAGED_COMMANDS.has(name);
}

/** The slash every command row's label starts with. */
const SLASH = "/";

/**
 * The columns every built-in label is padded to: the widest one, `/sessions`. Read from
 * `COMMANDS` rather than written down, so a longer built-in added later re-aligns the block
 * instead of leaving the new row's description out of line.
 */
const BUILTIN_LABEL_COLUMNS = Math.max(...COMMANDS.map((name) => name.length + SLASH.length));

/**
 * The columns every keyboard key is padded to: the widest one, `shift+up/down`. Read from
 * `CHAT_KEYS` for the same reason the built-in column is read from `COMMANDS`.
 */
const KEY_COLUMNS = Math.max(...CHAT_KEYS.map((entry) => entry.key.length));

/** The keyboard block's own heading: the row that separates the commands from the keys. */
const KEYBOARD_HEADING = CHAT_KEYBOARD_HELP.split("\n")[0] ?? "";

/**
 * One row per built-in, in `COMMANDS` order: its slash name as the value a choice names, the
 * padded label, and the description the slash menu gives it — followed by what Return does
 * with the row, which is what tells a row that runs at once from one that only stages its
 * command into the prompt (US-005). Nothing here names a catalog command or skill — `/help`
 * points at `/` search and `/skills` instead.
 */
function builtinEntries(): readonly PickerEntry[] {
  return COMMANDS.map((name) => ({
    value: name,
    label: `${SLASH}${name}`.padEnd(BUILTIN_LABEL_COLUMNS),
    detail: `${COMMAND_DESCRIPTIONS[name]} · ${stagesFromHelp(name) ? HELP_STAGE_HINT : HELP_RUN_HINT}`,
  }));
}

/**
 * The keyboard rows: one per `CHAT_KEYS` entry, its key padded to `KEY_COLUMNS`, two columns
 * and its action — so every action starts in the same column. A keyboard row carries no
 * `detail`, so it never widens the column the built-ins' descriptions are measured against.
 */
function keyboardEntries(): readonly PickerEntry[] {
  return CHAT_KEYS.map((entry) => ({ value: "", label: `${entry.key.padEnd(KEY_COLUMNS)}  ${entry.action}` }));
}

/**
 * The help overlay's rows: built-ins with aligned descriptions, then the keyboard rows;
 * `summary` is its note.
 */
export function helpPickerModel(input: { readonly summary?: string }): PickerModel {
  const summary = input.summary;
  return {
    kind: "help",
    title: HELP_TITLE,
    entries: [...builtinEntries(), { value: "", label: KEYBOARD_HEADING }, ...keyboardEntries()],
    ...(summary === undefined ? {} : { note: { text: summary, tone: "muted" as const } }),
  };
}

/**
 * The catalog summary `/help` shows, or undefined on an ACP brain or for an empty catalog.
 *
 * The counts come from `catalogMenuEntries`, so the line counts the rows `/` lists: a command
 * two packages both declare is one command, exactly as the menu draws it. An ACP brain has its
 * own commands and skills, so its `/help` keeps to the built-ins and the keys.
 */
export function helpSummary(host: Pick<ChatHost, "catalog"> & Partial<Pick<ChatHost, "current">>): string | undefined {
  if (acpBrainOf(host) !== undefined) return undefined;
  const entries = catalogMenuEntries(host.catalog);
  return resourceHelp(entries.commands.length, entries.skills.length);
}
