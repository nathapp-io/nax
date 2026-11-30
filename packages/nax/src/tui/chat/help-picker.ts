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
 * `summary` is the note under the rows: `helpSummary` builds it from the catalog the menu lists,
 * so `/help` counts the rows `/` would offer rather than every copy a package ships.
 */
import type { ChatHost } from "@/chat";
import { CHAT_KEYBOARD_HELP, resourceHelp } from "./help-text";
import type { PickerEntry, PickerModel } from "./picker-model";
import { acpBrainOf, COMMAND_DESCRIPTIONS, COMMANDS } from "./slash-commands";
import { catalogMenuEntries } from "./slash-menu";

/** The overlay's title, drawn by the picker's own frame. */
export const HELP_TITLE = "Help";

/** The slash every command row's label starts with. */
const SLASH = "/";

/**
 * The columns every built-in label is padded to: the widest one, `/sessions`. Read from
 * `COMMANDS` rather than written down, so a longer built-in added later re-aligns the block
 * instead of leaving the new row's description out of line.
 */
const BUILTIN_LABEL_COLUMNS = Math.max(...COMMANDS.map((name) => name.length + SLASH.length));

/** The keyboard block's own lines: its heading first, then one row per key. */
const KEYBOARD_LINES = CHAT_KEYBOARD_HELP.split("\n");
const KEYBOARD_HEADING = KEYBOARD_LINES[0] ?? "";

/**
 * One row per built-in, in `COMMANDS` order: its slash name as the value a choice names, the
 * padded label, and the description the slash menu gives it. Nothing here names a catalog
 * command or skill — `/help` points at `/` search and `/skills` instead.
 */
function builtinEntries(): readonly PickerEntry[] {
  return COMMANDS.map((name) => ({
    value: name,
    label: `${SLASH}${name}`.padEnd(BUILTIN_LABEL_COLUMNS),
    detail: COMMAND_DESCRIPTIONS[name],
  }));
}

/** The keyboard rows: every line of the block after its heading, in the block's own order. */
function keyboardEntries(): readonly PickerEntry[] {
  return KEYBOARD_LINES.slice(1).map((line) => ({ value: "", label: line }));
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
