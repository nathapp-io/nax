/**
 * The slash menu's model: the items a `/` input can offer, and the ones a typed query
 * keeps. `slash-commands.ts` owns the built-ins and their descriptions, and the host's
 * catalog supplies the commands and skills that follow them — built-ins first because
 * `/help` and `/mode` win over a catalog command of the same name when a line runs.
 *
 * A catalog's name and description come from a repository's own files, so both pass
 * through `sanitizeText` here, where an item first becomes display text: an escape
 * sequence in a description cannot leave the alternate screen, and a description that
 * spans lines is flattened, because a menu row is one row by definition.
 *
 * The row arithmetic lives here too — how many rows the menu draws, which of them the window
 * shows around the pointer, and whether the menu is shown for the prompt at all — so the
 * screen measures the rows it reserves with the same rules the component draws with, and the
 * component carries no state the screen cannot see.
 *
 * An attached MCP server's prompts join the same list (US-009), after the catalog's, as
 * `/<server>:<prompt>`. They are the rows `mcp-prompt-index` listed when the chat opened, and
 * each is dropped when something else already answers its name or the envelope could not carry
 * it — the menu never offers a line the run path would refuse.
 */
import { type ChatHost, isPromptNameSafe } from "@/chat";
import type { CommandResource, ResourceCatalog, SkillResource } from "@/resources";
import { oneLine } from "./layout-lines";
import type { McpPromptRow } from "./mcp-prompt-index";
import { acpBrainOf, acpBrainOfModel, COMMAND_DESCRIPTIONS, COMMANDS } from "./slash-commands";
import { sanitizeText } from "./styled-line";

/** One row of the menu: the command's name without its slash, and what it does. */
export interface SlashMenuItem {
  readonly name: string;
  readonly description: string;
}

/** The catalog's commands and skills that `/name` runs: one per name, in catalog order. */
export interface CatalogMenuEntries {
  readonly commands: readonly CommandResource[];
  readonly skills: readonly SkillResource[];
}

/** An empty listing, for a host whose catalog is absent. */
const NO_ENTRIES: CatalogMenuEntries = { commands: [], skills: [] };

/** The names a built-in answers before any catalog resource of the same name is looked at. */
const BUILTIN_NAMES: ReadonlySet<string> = new Set(COMMANDS);

/**
 * True when `/name` runs this command: it is the winner for its name — a later package's copy
 * of the name is shadowed — and no built-in answers the name first. The winner is the object
 * `findCommand` returns, compared by identity because `buildResourceCatalog` indexes the very
 * object it lists.
 */
function isListedCommand(catalog: ResourceCatalog, command: CommandResource): boolean {
  return catalog.findCommand(command.name) === command && !BUILTIN_NAMES.has(command.name);
}

/**
 * True when `/name` runs this skill: as for a command, it is the winner for its name and no
 * built-in answers the name — and no catalog command wins it, because `runSlashCommand` looks a
 * command up before it looks a skill up.
 */
function isListedSkill(catalog: ResourceCatalog, skill: SkillResource): boolean {
  return (
    catalog.findSkill(skill.name) === skill &&
    !BUILTIN_NAMES.has(skill.name) &&
    catalog.findCommand(skill.name) === undefined
  );
}

/**
 * The winners `slashMenuItems` lists; empty lists for an absent catalog. One per name: a
 * shadowed resource keeps its qualified name (`/<plugin>:<name>`) reachable through
 * `findCommand`/`findSkill`, but the menu does not draw a row `/name` would not run.
 */
export function catalogMenuEntries(catalog: ResourceCatalog | undefined): CatalogMenuEntries {
  if (catalog === undefined) return NO_ENTRIES;
  return {
    commands: catalog.commands.filter((command) => isListedCommand(catalog, command)),
    skills: catalog.skills.filter((skill) => isListedSkill(catalog, skill)),
  };
}

/**
 * What the items are built from — a host whose catalog is absent offers the built-ins alone. `current`
 * is optional: without it, or before a session is open, the menu offers the catalog as well.
 */
export type SlashMenuHost = Pick<ChatHost, "catalog"> & Partial<Pick<ChatHost, "current">>;

const WHITESPACE = /\s/;

/** Display-safe single-row text for a string the host did not write. */
function displayText(text: string): string {
  return oneLine(sanitizeText(text));
}

function builtinItems(): readonly SlashMenuItem[] {
  return COMMANDS.map((name) => ({ name, description: COMMAND_DESCRIPTIONS[name] }));
}

/**
 * Every item the menu can offer: the built-ins in `COMMANDS` order, then the catalog's
 * commands as `(command) <description>`, then its skills as `(skill) <description>`. On an ACP
 * brain the built-ins alone: the agent has its own commands and skills.
 */
export function slashMenuItems(host: SlashMenuHost): readonly SlashMenuItem[] {
  return acpBrainOf(host) ? builtinItems() : [...builtinItems(), ...catalogItems(host.catalog)];
}

/**
 * The same items for a model string the caller already read, so a memo can depend on the model
 * alone, plus the attached servers' prompt rows (US-009) after the catalog's. `promptRows` is
 * optional so the two-argument call — every caller before prompts existed — offers exactly what it
 * did: no rows, no lookups, the same items in the same order.
 */
export function slashMenuItemsForModel(
  catalog: SlashMenuHost["catalog"],
  model: string,
  promptRows: readonly McpPromptRow[] = [],
): readonly SlashMenuItem[] {
  if (acpBrainOfModel(model)) return builtinItems();
  return [...builtinItems(), ...catalogItems(catalog), ...promptItems(catalog, promptRows)];
}

function catalogItems(catalog: SlashMenuHost["catalog"]): readonly SlashMenuItem[] {
  const entries = catalogMenuEntries(catalog);
  return [...entries.commands.map(commandItem), ...entries.skills.map(skillItem)];
}

/** What a prompt row's description opens with, so a menu row says where the prompt came from. */
const MCP_PROMPT_TAG = "(mcp prompt)";

/**
 * One prompt row's item, or `undefined` when the menu must not offer it at all.
 *
 * Two names are not a row. A name a built-in, a catalog command or a skill already answers is
 * theirs: `/name` runs the winner, so a row here would offer something the menu cannot run
 * (ruling 2 — `findCommand`/`findSkill` answer a qualified `<server>:<prompt>` name too). And a
 * name holding whitespace, a `"` or a control character could not survive the envelope's header,
 * so the run path refuses it and the menu must not pretend otherwise (`isPromptNameSafe`).
 */
function promptItem(catalog: SlashMenuHost["catalog"], row: McpPromptRow): SlashMenuItem | undefined {
  const name = `${row.serverId}:${row.prompt.name}`;
  const shadowed =
    BUILTIN_NAMES.has(name) || catalog?.findCommand(name) !== undefined || catalog?.findSkill(name) !== undefined;
  if (shadowed || !isPromptNameSafe(row.prompt.name)) return undefined;
  const description = row.prompt.description ?? "";
  const text = description.trim() === "" ? MCP_PROMPT_TAG : `${MCP_PROMPT_TAG} ${description}`;
  return { name: displayText(name), description: displayText(text) };
}

/** The prompt rows the menu offers, in the order the index listed them. */
function promptItems(catalog: SlashMenuHost["catalog"], rows: readonly McpPromptRow[]): readonly SlashMenuItem[] {
  const items: SlashMenuItem[] = [];
  for (const row of rows) {
    const item = promptItem(catalog, row);
    if (item !== undefined) items.push(item);
  }
  return items;
}

/**
 * `(command) <description>`; a description that is absent, empty or only whitespace leaves the
 * tag alone, with no trailing gap to draw. The description itself is kept as written, so the
 * sanitisation below is what makes it display-safe.
 */
function commandItem(entry: CommandResource): SlashMenuItem {
  const description = entry.description ?? "";
  const text = description.trim() === "" ? "(command)" : `(command) ${description}`;
  return { name: displayText(entry.name), description: displayText(text) };
}

/** `(skill) <description>`; a skill's description is required by its parser, so it always follows. */
function skillItem(entry: SkillResource): SlashMenuItem {
  return { name: displayText(entry.name), description: displayText(`(skill) ${entry.description}`) };
}

/**
 * The items a typed input keeps, or `null` when the input is not a menu query at all —
 * anything that does not start with `/`, or that carries whitespace (`/mode full` is a
 * line being typed, not a search). The query is what follows the slash; ranked matches
 * are a name equal to it, then one starting with it, then one containing it elsewhere,
 * each group keeping item order, so `/skill` offers a `skill` skill before `/skills`.
 */
export function filterSlashMenu(items: readonly SlashMenuItem[], input: string): readonly SlashMenuItem[] | null {
  if (!input.startsWith("/") || WHITESPACE.test(input)) return null;
  const query = input.slice(1).toLowerCase();
  const equal: SlashMenuItem[] = [];
  const starting: SlashMenuItem[] = [];
  const containing: SlashMenuItem[] = [];
  for (const item of items) {
    const name = item.name.toLowerCase();
    if (name === query) equal.push(item);
    else if (name.startsWith(query)) starting.push(item);
    else if (name.includes(query)) containing.push(item);
  }
  return [...equal, ...starting, ...containing];
}

/** The most rows the menu draws at once; past this the window follows the pointer. */
export const SLASH_MENU_MAX_ROWS = 8;

/** The rows a terminal's height buys the menu: it claims a third of the screen at most. */
const ROWS_PER_TERMINAL_ROW = 3;

/**
 * The most rows the menu asks for on a terminal `terminalRows` tall: a third of it, never
 * under `SLASH_MENU_MAX_ROWS`. A tall terminal has the room for a longer menu, so it draws
 * one; a short one, or a caller that cannot report a height, keeps the eight-row floor and
 * lets the frame allocator cap it further by the rows it can spare.
 */
export function slashMenuMaxRows(terminalRows?: number): number {
  if (terminalRows === undefined || !Number.isFinite(terminalRows) || terminalRows <= 0) return SLASH_MENU_MAX_ROWS;
  return Math.max(SLASH_MENU_MAX_ROWS, Math.floor(terminalRows / ROWS_PER_TERMINAL_ROW));
}

/** The first match's index, and where the pointer starts for every query. */
const FIRST_MATCH = 0;

/** The fewest rows the menu can draw: the screen can budget it away entirely. */
const NO_ROWS = 0;

/**
 * The rows the menu occupies for a query keeping `count` matches: never more than
 * `SLASH_MENU_MAX_ROWS`, and never more than the rows `maxRows` leaves it. The screen passes
 * what the bottom region can spare on a short terminal, so the rows it reserves under the
 * input are the rows drawn rather than a full menu the screen has no room for.
 */
export function slashMenuRows(count: number, maxRows: number = SLASH_MENU_MAX_ROWS): number {
  return Math.min(Math.max(count, FIRST_MATCH), Math.max(NO_ROWS, maxRows));
}

/** The window the menu shows: its height, and the index of the first match drawn. */
export interface SlashMenuWindow {
  readonly first: number;
  readonly rows: number;
}

/**
 * The rows drawn, and the first of them: the pointer stays inside the window, so the window
 * is the last `rows` matches up to the pointer, and never past the last match there is. A
 * window of no rows draws nothing and starts at the first match.
 */
export function slashMenuWindow(
  count: number,
  selected: number,
  maxRows: number = SLASH_MENU_MAX_ROWS,
): SlashMenuWindow {
  const rows = slashMenuRows(count, maxRows);
  if (rows === NO_ROWS) return { first: FIRST_MATCH, rows };
  const furthest = Math.max(FIRST_MATCH, count - rows);
  return { first: Math.min(Math.max(selected - rows + 1, FIRST_MATCH), furthest), rows };
}

/** What the menu shows for a prompt, and whether it is shown at all. */
export interface SlashMenuQueryState {
  /** The prompt's text, which the menu's query is read from. */
  readonly query: string;
  /** The matches the query keeps, in rank order — `null` when the prompt is not a query. */
  readonly matches: readonly SlashMenuItem[] | null;
  /** True while the menu owns the keys and the rows under the input. */
  readonly open: boolean;
  /**
   * The rows the menu would draw: at most `slashMenuMaxRows` for the terminal's height — the
   * eight-row floor, or a third of a taller screen — and none while it is closed. The screen
   * caps this by the room the bottom region can spare (`menuRowsFor`), so a short terminal
   * draws a shorter window rather than a frame taller than the screen.
   */
  readonly rows: number;
  /**
   * True when an escape's suppression no longer applies because the prompt has changed since,
   * so the owner can forget the query it remembered.
   */
  readonly reopen: boolean;
}

/**
 * What the screen shows for the prompt as it stands. The menu is open while the prompt is a
 * `/` query that matches something, while no other surface owns the bottom of the screen
 * (`blocked`: an ask card's keys are its own), and while no escape has put this prompt's menu
 * away. Suppression lasts only until the text next changes, which `reopen` reports so the
 * owner can drop the query it remembered.
 */
export function slashMenuQueryState(input: {
  readonly items: readonly SlashMenuItem[];
  readonly query: string;
  /** The query an escape put the menu away at, while the prompt still holds it. */
  readonly dismissed?: string;
  /** True while another surface — an ask card, a picker — owns the bottom region. */
  readonly blocked: boolean;
  /**
   * The terminal's height, when the screen knows it: a taller terminal asks for a longer
   * menu (`slashMenuMaxRows`). Absent leaves the eight-row cap every other caller gets.
   */
  readonly terminalRows?: number;
}): SlashMenuQueryState {
  const matches = input.blocked ? null : filterSlashMenu(input.items, input.query);
  const open = matches !== null && matches.length > 0 && input.dismissed !== input.query;
  return {
    query: input.query,
    matches,
    open,
    rows: open ? slashMenuRows(matches.length, slashMenuMaxRows(input.terminalRows)) : 0,
    reopen: input.dismissed !== undefined && input.dismissed !== input.query,
  };
}
