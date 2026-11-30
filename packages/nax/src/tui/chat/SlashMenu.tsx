/**
 * Slash menu — the filtered command list the chat screen draws under its prompt while the
 * input holds a `/` query.
 *
 * Which items a query keeps, how many rows are drawn and which of them the window shows is
 * the model's (`slash-menu.ts`); this component draws them. The window is at most
 * `slashMenuMaxRows`' rows — a third of the terminal's height, never under
 * `SLASH_MENU_MAX_ROWS` — and follows the pointer, so a long catalogue — every built-in
 * plus a repository's own commands and skills — never pushes the footer off the screen. The
 * screen caps it further with the `maxRows` the short terminal can spare, and `slashMenuRows`
 * is what it measures to reserve the rows the menu occupies, so the height it allocates is the
 * height drawn: every row is one physical row, and a description too wide for the terminal is
 * elided with the theme's ellipsis (`…`, or `...` on the ASCII theme) rather than wrapped into
 * rows nobody reserved.
 *
 * The menu owns five keys while it is open: up and down move the pointer (no wrap), tab
 * writes the selected name into the input with the space its arguments follow, return runs
 * exactly that name, and escape puts the menu away and leaves the query the user typed.
 * Nothing else. pageUp, pageDown, home, end and the shifted arrows stay with the transcript
 * viewport, ctrl combinations stay with the screen and `useChatKeys`, and typing stays with
 * the input. A shifted key is never the menu's, so shift+up still scrolls the transcript and
 * shift+tab still cycles the permission mode.
 *
 * The pointer is placed by the query: a new query is a new list, so the pointer starts on its
 * first match. The newest pointer is kept in a ref as well as in the state, because two keys
 * delivered in one batch both run before the re-render that would show the first one's move —
 * and a return in that batch would otherwise run the row the menu no longer shows. The claim
 * itself is read the same way, through `ownsKeys` (`use-slash-menu-keys.ts`): a tab that
 * completes a name ends the menu's ownership of the prompt in the same batch, so the return
 * after it is the input's and this handler stays out of its way.
 */
import { Box, type Key, useInput } from "ink";
import { type ReactElement, useRef, useState } from "react";
import { resolveWidth, SPACE, styled } from "./layout-lines";
import {
  SLASH_MENU_MAX_ROWS,
  type SlashMenuItem,
  type SlashMenuQueryState,
  type SlashMenuWindow,
  slashMenuWindow,
} from "./slash-menu";
import { displayWidth, type Span, type StyledLine, StyledLineView } from "./styled-line";
import type { ChatTheme } from "./theme";
import { cutSpans, elideSpansEnd } from "./wrap";

/** The columns between a command's name and its description — the gap `/help` uses. */
const NAME_GAP = "  ";

/** The first match's index, and where the pointer starts for every query. */
const FIRST_MATCH = 0;

/** The pointer's own columns: the glyph and a space, or the blank that keeps names aligned. */
function pointerPrefix(theme: ChatTheme, chosen: boolean): Span {
  const pointer = theme.glyphs.pointer;
  if (!chosen) return styled(SPACE.repeat(displayWidth(pointer) + SPACE.length));
  return styled(`${pointer}${SPACE}`, { color: "accent" });
}

/** One row: the pointer or its blank, `/name`, and the description, elided at the terminal. */
function menuRow(
  item: SlashMenuItem,
  options: { chosen: boolean; width: number; nameWidth: number; theme: ChatTheme },
): StyledLine {
  const { chosen, width, nameWidth, theme } = options;
  const text = `/${item.name}`;
  const name = styled(text, chosen ? { bold: true } : {});
  const padding = SPACE.repeat(nameWidth - displayWidth(text));
  const description = styled(`${padding}${NAME_GAP}${item.description}`, { color: "muted" });
  const row = [pointerPrefix(theme, chosen), name, description];
  return elideSpansEnd(row, width, styled(theme.glyphs.ellipsis, { color: "muted" }));
}

export interface SlashMenuLayoutOptions {
  /** The columns the menu is drawn into. */
  readonly width: number;
  readonly theme: ChatTheme;
  /** The match the pointer is on, as the screen tracked it; clamped to the matches it has. */
  readonly selected?: number;
  /** The most rows the screen has room for; absent means `SLASH_MENU_MAX_ROWS`. */
  readonly maxRows?: number;
}

/** The rows the menu draws for one query, already windowed around the pointer. */
export interface SlashMenuLayout {
  /** The pointer's row, clamped to the matches. */
  readonly selected: number;
  /** The index of the first match drawn. */
  readonly first: number;
  /** Every row the menu occupies — `lines.length`, at most `maxRows`. */
  readonly rows: number;
  readonly lines: readonly StyledLine[];
}

/** The window of an empty menu: no rows, and nothing withheld. */
const NO_WINDOW: SlashMenuWindow = { first: FIRST_MATCH, rows: 0 };

/** The rows the menu draws at a given width: the window around the pointer, one row each. */
export function slashMenuLayout(matches: readonly SlashMenuItem[], options: SlashMenuLayoutOptions): SlashMenuLayout {
  const selected = Math.min(Math.max(options.selected ?? FIRST_MATCH, FIRST_MATCH), matches.length - 1);
  const maxRows = options.maxRows ?? SLASH_MENU_MAX_ROWS;
  const more = matches.length > maxRows && maxRows >= 2;
  const drawn =
    matches.length === 0 ? NO_WINDOW : slashMenuWindow(matches.length, selected, more ? maxRows - 1 : maxRows);
  const width = resolveWidth(options.width);
  const items = matches.slice(drawn.first, drawn.first + drawn.rows);
  const nameWidth = items.reduce((widest, item) => Math.max(widest, displayWidth(`/${item.name}`)), 0);
  const lines = items.map((item, at) =>
    menuRow(item, { chosen: drawn.first + at === selected, width, nameWidth, theme: options.theme }),
  );
  if (more) {
    const text = `  ${options.theme.glyphs.ellipsis} ${matches.length - items.length} more`;
    lines.push(cutSpans([styled(text, { color: "muted" })], width));
  }
  return { selected, first: drawn.first, rows: lines.length, lines };
}

/** Where the pointer is, and which query's list it was placed in. */
interface MenuSelection {
  readonly query: string;
  readonly index: number;
}

export interface SlashMenuProps {
  /** What the screen's query state decided: the matches drawn, and whether they are shown. */
  readonly menu: SlashMenuQueryState;
  readonly width: number;
  readonly theme: ChatTheme;
  /** False while another surface — an ask card, a picker — owns the keys. */
  readonly active?: boolean;
  /**
   * True while this menu owns the navigation keys, read at key time rather than at render
   * time: a tab in one batch rewrites the prompt, and the return that follows in that same
   * batch must be the prompt's — the menu is not open for the text the tab wrote.
   */
  readonly ownsKeys?: () => boolean;
  /** The most rows the screen has room for; absent means `SLASH_MENU_MAX_ROWS`. */
  readonly maxRows?: number;
  /** Tab: the name becomes the input's text, with the space its arguments follow. */
  readonly onComplete: (name: string) => void;
  /** Return: the screen runs exactly this name. */
  readonly onRun: (name: string) => void;
  /** Escape: the query stays, the menu goes. */
  readonly onClose: () => void;
}

/** The keys the menu owns, and no others. */
function ownsMenuKey(key: Key): boolean {
  return Boolean(key.escape || key.tab || key.return || key.upArrow || key.downArrow);
}

/**
 * The filtered list under the chat input. It draws the rows `slashMenuLayout` decides and
 * hands the selected name to the screen for the two keys that act on it.
 */
export function SlashMenu({
  menu,
  width,
  theme,
  active = true,
  ownsKeys,
  maxRows,
  onComplete,
  onRun,
  onClose,
}: SlashMenuProps): ReactElement {
  const matches = menu.matches ?? [];
  const [selection, setSelection] = useState<MenuSelection>({ query: menu.query, index: FIRST_MATCH });
  /** The newest pointer, ahead of the re-render two keys in one batch would share. */
  const latest = useRef<MenuSelection>(selection);
  if (latest.current.query !== menu.query) latest.current = { query: menu.query, index: FIRST_MATCH };
  /**
   * The pointer as the last key left it, clamped to the matches on screen now. Every handler
   * reads this rather than the render's `selected`: two keys delivered in one batch both run
   * before the re-render, so a return in that batch would otherwise run the row the pointer
   * has already moved off.
   */
  const pointer = (): number => Math.min(Math.max(latest.current.index, FIRST_MATCH), matches.length - 1);

  /** Move the pointer `delta` rows from where the last key left it, never past either end. */
  const move = (delta: number): void => {
    const value: MenuSelection = {
      query: menu.query,
      index: Math.min(Math.max(pointer() + delta, FIRST_MATCH), matches.length - 1),
    };
    latest.current = value;
    setSelection(value);
  };

  useInput(
    (_input, key) => {
      if (!ownsMenuKey(key)) return;
      // The claim is the prompt's as the newest key left it: once a tab in this batch has
      // rewritten the line — or an escape has put the menu away — the rest of the batch is
      // the input's and this handler must not act on the row it no longer shows.
      if (ownsKeys !== undefined && !ownsKeys()) return;
      if (key.escape) {
        onClose();
        return;
      }
      // A shifted key is another surface's: shift+arrows scroll the viewport, shift+tab
      // cycles the mode, shift+return is a newline in the prompt.
      if (key.shift || key.ctrl || key.meta) return;
      const item = matches[pointer()];
      if (item === undefined) return;
      if (key.tab) onComplete(item.name);
      else if (key.return) onRun(item.name);
      else if (key.upArrow) move(-1);
      else if (key.downArrow) move(1);
    },
    { isActive: active },
  );

  const layout = slashMenuLayout(matches, { width, theme, selected: pointer(), maxRows });
  return (
    <Box flexDirection="column">
      {layout.lines.map((line, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the menu's rows are positional and redrawn whole as the window moves.
        <StyledLineView key={index} line={line} theme={theme} />
      ))}
    </Box>
  );
}
