/**
 * Picker — the framed list the chat screen shows in place of its input while a slash
 * command's argument can only be chosen (US-027).
 *
 * `/model`, `/resume`, `/mode` and `/effort` without arguments answer with a `picker` outcome
 * rather than sending anything (`slash-commands.ts`). The screen draws the host's models,
 * the two permission modes, the saved sessions, or the eight reasoning effort levels.
 * Model, mode and effort lists mark the session's own choice `(current)`. `/jobs` and `/help`
 * are drawn by the same machinery: the jobs list, and the help overlay's block of built-ins
 * and keys (US-003).
 *
 * The model and feature lists are the two kinds a typed query filters (`filtersByQuery`), so
 * both draw the filter row and both resolve a queued keystroke against the whole list rather
 * than the rows last drawn — a feature's spec may be older than the newest rows the cap keeps
 * (US-007).
 *
 * The pure half is the list: `pickerModel` builds the rows a picker draws and `pickerLayout`
 * turns them into styled lines, windowed to `PICKER_MAX_ROWS` around the pointer and never
 * taller than the rows the screen can spare. The help overlay is the one kind not windowed to
 * that cap — it is a block of text rather than a list to choose from, so only the rows the
 * screen can spare bound it (`entryCap`), and its closing rule is the one place that says so:
 * `closingRuleRow` writes how many rows the window withholds above or below it, and every other
 * kind draws a plain rule. `pickerRows` is the same arithmetic without a theme, because the
 * screen measures the rows it reserves before it draws them — the entry
 * window is capped by that budget, so the footer stays on the screen's last row however many
 * models a catalogue holds. `measurePicker` reports that arithmetic as a measurement: the
 * rows the list draws whatever it holds, the fewest rows a list can be used in (its fixed
 * rows and one selected entry, or only the fixed rows when there is nothing to point at), and
 * the rows it draws when nothing is withheld.
 *
 * `useChatPicker.ts` owns the state: which picker is open and what it is waiting on, so the screen owns
 * no part of a list it merely mounts. Every choice runs through `useChatKeys.runControl`,
 * which is what makes a rejected `switchTo` or `resume` an error entry in the transcript
 * rather than an unhandled rejection, and what keeps two host actions from overlapping. The
 * picker closes on the choice — a list that has answered has nothing left to say — so the
 * input returns whether the host accepted the choice or not.
 *
 * Keys have one owner here: escape (cancel), return (choose), the unmodified up / down (move)
 * and pageUp / pageDown (move by the entry rows the window draws, so a page is what the user
 * can see), plus left / right for model effort only. A shifted or chorded key belongs to
 * another surface — shift+tab cycles the mode, ctrl+o toggles collapsed detail, ctrl-c quits —
 * and home / end stay with the transcript viewport, which the screen renders inactive while a
 * picker is shown. The pointer is kept in a ref as well as in the state because two keys
 * delivered in one batch both run before the re-render that would show the first one's move,
 * and a return in that batch would otherwise choose the row the picker no longer shows.
 */
import { Box, type Key, useInput } from "ink";
import { type ReactElement, useRef, useState } from "react";
import { resolveWidth, SPACE, styled } from "./layout-lines";
import {
  displayText,
  filtersByQuery,
  type PickerEntry,
  type PickerModel,
  type PickerNote,
  queryEntries,
} from "./picker-model";
import type { PickerKind } from "./slash-commands";
import { displayWidth, plainText, type Span, type StyledLine, StyledLineView } from "./styled-line";
import type { ChatTheme } from "./theme";
import { packItems } from "./widening-preview";
import { cutSpans, elideSpansEnd, markSpansEnd } from "./wrap";

/** The most entries the picker draws at once; past this the window follows the pointer. */
export const PICKER_MAX_ROWS = 8;

/** The rows the frame's two rules and its title claim, before any entry is drawn. */
const FRAME_ROWS = 3;

/** The first entry's index — where the pointer starts for every list. */
const FIRST_ENTRY = 0;

/** The columns between a row's label and what follows it: the pointer's own gap. */
const COLUMN_GAP = "  ";

/** A padded label column takes at most 1/LABEL_COLUMN_SHARE of the picker's width. */
const LABEL_COLUMN_SHARE = 2;

/** The marker a list puts on the value the session is already on. */
const CURRENT_MARK = "(current)";

/** The rule glyphs that open a withheld-rows cue, before the cue itself: two columns of rule. */
const CUE_LEAD_GLYPHS = 2;

export {
  _pickerDeps,
  type PickerEntry,
  type PickerModel,
  type PickerModelInput,
  type PickerNote,
  pickerModel,
} from "./picker-model";
export { type ChatPicker, type ChatPickerOptions, useChatPicker } from "./useChatPicker";

export interface PickerLayoutOptions {
  /** The columns the picker is drawn into. */
  readonly width: number;
  readonly theme: ChatTheme;
  /** The rows the screen can give the picker; the entry window never exceeds them. */
  readonly budget: number;
  /** The entry the pointer is on, as the picker tracked it; clamped to the entries it has. */
  readonly selected?: number;
}

/** The rows the picker draws, already windowed around the pointer. */
export interface PickerLayout {
  /** The pointer's row, clamped to the entries. */
  readonly selected: number;
  /** The index of the first entry drawn. */
  readonly first: number;
  /** Every row the picker occupies — `lines.length`. */
  readonly rows: number;
  readonly lines: readonly StyledLine[];
}

/** The rows a picker's frame and title claim, plus its filter row and the note row when it has one. */
function fixedRows(model: PickerModel): number {
  return FRAME_ROWS + (filtersByQuery(model.kind) ? 1 : 0) + (model.note === undefined ? 0 : 1);
}

/**
 * The most entries a kind of picker draws at once. Every list is windowed to
 * `PICKER_MAX_ROWS`; the help overlay is not a list to choose from but a block of text, so its
 * window is bounded by the rows the screen can spare and nothing else (US-003).
 */
function entryCap(model: PickerModel): number {
  return model.kind === "help" ? model.entries.length : PICKER_MAX_ROWS;
}

/** How many entries the picker draws: the window's rows, never past the rows it was given. */
function visibleEntries(model: PickerModel, budget: number): number {
  return Math.min(model.entries.length, entryCap(model), Math.max(0, budget - fixedRows(model)));
}

/**
 * How far pageUp and pageDown move the pointer: the entry rows the window draws, so a page is
 * exactly what the user can see, and never zero — a window with no room for an entry still
 * pages one row at a time rather than doing nothing.
 */
function pageRows(model: PickerModel, budget: number): number {
  return Math.max(1, visibleEntries(model, Math.max(1, Math.floor(budget))));
}

/**
 * The picker measured: the rows it occupies whatever its list holds, the fewest rows a list
 * can still be used in, and the rows it draws when nothing is withheld. The screen allocates
 * the bottom region from these rather than from the picker's own constants, so a measurement
 * and the drawing cannot disagree.
 */
export interface PickerMeasurement {
  /** Rows drawn whatever the list holds: both rules, the title, the filter row and the note. */
  readonly fixed: number;
  /**
   * The fewest rows the list can be used in: `fixed`, plus one selected entry row while the
   * filtered list has any entry. An empty list has none to point at, so it needs only `fixed`.
   */
  readonly minimum: number;
  /** Every row the picker draws when nothing is withheld: `fixed` plus its entry window. */
  readonly desired: number;
}

/** The picker measured for its list at its own caps; the budget only ever takes rows away. */
export function measurePicker(model: PickerModel): PickerMeasurement {
  const fixed = fixedRows(model);
  return {
    fixed,
    minimum: fixed + (model.entries.length === 0 ? 0 : 1),
    desired: fixed + Math.min(model.entries.length, entryCap(model)),
  };
}

/** The index of the first entry drawn, so the window always holds the pointer. */
function windowStart(count: number, selected: number, rows: number): number {
  return Math.max(FIRST_ENTRY, Math.min(selected - rows + 1, count - rows));
}

/** The frame's rule: the theme's rule glyph across the picker, in the border tone. */
function ruleRow(theme: ChatTheme, columns: number): StyledLine {
  return [styled(theme.glyphs.rule.repeat(columns), { color: "border" })];
}

/**
 * What a window withholds, as the closing rule says it: nothing when it withholds nothing,
 * the rows below it, the rows above it, or both. `/help` is the only picker that says this —
 * every other list pages with a cap the user can move the pointer through.
 */
function withheldCue(above: number, below: number): string | undefined {
  if (above === 0 && below === 0) return undefined;
  if (above === 0) return `${below} more below`;
  if (below === 0) return `${above} more above`;
  return `${above} above · ${below} below`;
}

/**
 * The picker's closing rule. Every kind but `help` draws a plain rule; the help overlay draws
 * the cue a window of a block of text needs, because nothing else on the overlay says that the
 * rows below it are a window rather than the whole block — two rule glyphs, a space, the cue, a
 * space and rule to the picker's columns, cut to them like every row.
 */
function closingRuleRow(
  model: PickerModel,
  theme: ChatTheme,
  columns: number,
  window: { readonly first: number; readonly rows: number },
): StyledLine {
  if (model.kind !== "help") return ruleRow(theme, columns);
  const above = window.first;
  const below = model.entries.length - window.first - window.rows;
  const cue = withheldCue(above, below);
  if (cue === undefined) return ruleRow(theme, columns);
  // The cue is muted and the spaces on either side of it go with it, so the rule that fills
  // the rest of the row is measured against the whole cue span.
  const cueText = `${SPACE}${cue}${SPACE}`;
  const filled = Math.max(0, columns - CUE_LEAD_GLYPHS - displayWidth(cueText));
  return cutSpans(
    [
      styled(theme.glyphs.rule.repeat(CUE_LEAD_GLYPHS), { color: "border" }),
      styled(cueText, { color: "muted" }),
      styled(theme.glyphs.rule.repeat(filled), { color: "border" }),
    ],
    columns,
  );
}

/** The pointer on the chosen row, and the blank that holds an unselected label in its column. */
function pointerPrefix(theme: ChatTheme, chosen: boolean): Span {
  const pointer = theme.glyphs.pointer;
  if (!chosen) return styled(SPACE.repeat(displayWidth(pointer) + SPACE.length));
  return styled(`${pointer}${SPACE}`, { color: "accent" });
}

/** The columns that say another process holds a session. */
function heldLabel(pid: number): string {
  return `in use (pid ${pid})`;
}

/**
 * The column every detail starts after: the widest label among the drawn rows that carry a
 * detail (a long id scrolled out of the window does not widen the rows on screen), capped at
 * half the picker so one long label cannot push the others' details off the row.
 */
function labelColumns(entries: readonly PickerEntry[], columns: number): number {
  const widest = Math.max(0, ...entries.filter(hasDetail).map((e) => displayWidth(e.label)));
  return Math.min(widest, Math.floor(columns / LABEL_COLUMN_SHARE));
}

/**
 * Keep job state, age and optional progress together when possible. On narrow
 * screens reserve a third of the available space for the command and drop
 * trailing facts whole. A state that cannot fit beside even an ellipsis is omitted.
 */
function fitJobRows(entries: readonly PickerEntry[], columns: number, theme: ChatTheme): readonly PickerEntry[] {
  const room = columns - displayWidth(theme.glyphs.pointer) - SPACE.length - COLUMN_GAP.length;
  const marker = styled(theme.glyphs.ellipsis);
  const minLabel = displayWidth(marker.text);
  const maxLabel = labelColumns(entries, columns);
  const detailRoom = room - Math.min(maxLabel, Math.floor(room / 3));
  const details = entries.map(({ detail }) => {
    if (!detail) return undefined;
    const facts = packItems(detail.split(" · "), detailRoom)[0];
    return facts && displayWidth(facts) <= room - minLabel ? facts : undefined;
  });
  const widest = Math.max(0, ...details.map((detail) => displayWidth(detail ?? "")));
  const width = Math.min(maxLabel, room - widest);
  const labels = entries.map((entry) => plainText(elideSpansEnd([styled(entry.label)], width, marker)));
  return entries.map((entry, index) => {
    const detail = details[index];
    const label = labels[index] ?? entry.label;
    // The model disambiguates identical commands, but clipping can create new
    // collisions or drop a trailing ID. Keep the random end of the ASCII ID.
    if (labels.indexOf(label) === labels.lastIndexOf(label) || detail?.endsWith(` · ${entry.value}`)) {
      return { ...entry, label, detail };
    }
    const suffix = ` ${entry.value}`.slice(-Math.max(1, width - minLabel));
    const marked = markSpansEnd([styled(entry.label)], width, styled(marker.text + suffix));
    return { ...entry, label: plainText(marked), detail };
  });
}

/** Whether a row carries a detail at all — a literal one, or the items a narrow row packs. */
function hasDetail(entry: PickerEntry): boolean {
  return entry.detailItems !== undefined || entry.detail !== undefined;
}

/** The columns a row's trailing marks claim after its detail: the current mark and a holder. */
function trailingColumns(entry: PickerEntry): number {
  const current = entry.current === true ? COLUMN_GAP.length + displayWidth(CURRENT_MARK) : 0;
  const held = entry.heldPid === undefined ? 0 : COLUMN_GAP.length + displayWidth(heldLabel(entry.heldPid));
  return current + held;
}

/**
 * A row's detail as it is drawn: the literal text, or — for an entry whose detail is a list of
 * facts — as many of them as the columns the row has left can hold, joined. The facts are
 * never cut in half, so a narrow row loses a whole fact rather than half a phrase (US-003).
 */
function detailText(entry: PickerEntry, theme: ChatTheme, columns: number, labelWidth: number): string | undefined {
  if (entry.detailItems === undefined) return entry.detail;
  const label = Math.max(labelWidth, displayWidth(entry.label));
  const used = displayWidth(theme.glyphs.pointer) + SPACE.length + label + COLUMN_GAP.length + trailingColumns(entry);
  return packItems(entry.detailItems, columns - used)[0];
}

/** One entry: the pointer, its label, then the detail, the marker and its holder's column. */
function entryRow(entry: PickerEntry, chosen: boolean, theme: ChatTheme, columns: number, labelWidth = 0): StyledLine {
  const spans: Span[] = [pointerPrefix(theme, chosen), styled(entry.label, chosen ? { bold: true } : {})];
  const detail = detailText(entry, theme, columns, labelWidth);
  if (detail !== undefined) {
    const pad = SPACE.repeat(Math.max(0, labelWidth - displayWidth(entry.label)));
    spans.push(styled(`${pad}${COLUMN_GAP}${detail}`, { color: "muted" }));
  }
  if (entry.current === true) spans.push(styled(`${COLUMN_GAP}${CURRENT_MARK}`, { color: "accent" }));
  if (entry.heldPid !== undefined) {
    spans.push(styled(`${COLUMN_GAP}${heldLabel(entry.heldPid)}`, { color: "warning" }));
  }
  return cutSpans(spans, columns);
}

/** The picker's one note row: muted while it only reports, warning-toned when it warns. */
function noteRow(note: PickerNote, theme: ChatTheme, columns: number): StyledLine {
  const text = displayText(note.text);
  const spans: Span[] =
    note.tone === "warning"
      ? [styled(`${theme.glyphs.warning}${SPACE}`, { color: "warning" }), styled(text, { color: "warning" })]
      : [styled(text, { color: "muted" })];
  return cutSpans(spans, columns);
}

/** The rows the picker occupies for a budget: its frame, title, window and note, and no more. */
export function pickerRows(model: PickerModel, budget: number): number {
  return measurePicker(model).fixed + visibleEntries(model, Math.max(1, Math.floor(budget)));
}

/** The rows the picker draws at a given width and budget, windowed around the pointer. */
export function pickerLayout(model: PickerModel, options: PickerLayoutOptions): PickerLayout {
  const columns = resolveWidth(options.width);
  const budget = Math.max(1, Math.floor(options.budget));
  const rows = visibleEntries(model, budget);
  const last = Math.max(FIRST_ENTRY, model.entries.length - 1);
  const selected = Math.min(Math.max(options.selected ?? FIRST_ENTRY, FIRST_ENTRY), last);
  const first = windowStart(model.entries.length, selected, rows);
  const visible = model.entries.slice(first, first + rows);
  const entries = model.kind === "jobs" ? fitJobRows(visible, columns, options.theme) : visible;
  const labelWidth = labelColumns(entries, columns);
  const lines: StyledLine[] = [
    ruleRow(options.theme, columns),
    cutSpans([styled(displayText(model.title), { bold: true })], columns),
    ...(filtersByQuery(model.kind)
      ? [
          cutSpans(
            [styled(model.query ? `Filter: ${displayText(model.query)}` : "type to filter", { color: "muted" })],
            columns,
          ),
        ]
      : []),
    ...entries.map((entry, at) => entryRow(entry, first + at === selected, options.theme, columns, labelWidth)),
    ...(model.note === undefined ? [] : [noteRow(model.note, options.theme, columns)]),
    closingRuleRow(model, options.theme, columns, { first, rows }),
  ];
  return { selected, first, rows: lines.length, lines };
}

/** ctrl+x: the jobs picker's stop key. */
function isStopKey(input: string, key: Key, kind: PickerKind): boolean {
  return kind === "jobs" && key.ctrl && input === "x";
}

/** The keys the picker owns, and no others. */
function ownsPickerKey(input: string, key: Key, kind: PickerKind): boolean {
  return Boolean(
    key.escape ||
      key.return ||
      key.upArrow ||
      key.downArrow ||
      key.pageUp ||
      key.pageDown ||
      (kind === "model" && (key.leftArrow || key.rightArrow)) ||
      isStopKey(input, key, kind),
  );
}

/** Where the pointer is, and which list it was placed in. */
interface PickerSelection {
  readonly kind: PickerKind;
  readonly query?: string;
  readonly index: number;
  /** The jobs picker's highlight: the row's value, so it follows the row as the list regroups. */
  readonly value?: string;
}

export interface PickerProps {
  readonly model: PickerModel;
  readonly query?: string;
  readonly onQuery?: (query: string) => void;
  readonly width: number;
  readonly theme: ChatTheme;
  /** The rows the screen can give the picker; the entry window never exceeds them. */
  readonly budget: number;
  /** False while another surface — an ask card — owns the keys. */
  readonly active?: boolean;
  readonly onChoose: (entry: PickerEntry) => void;
  readonly onCycle?: (entry: PickerEntry, step: 1 | -1) => void;
  /** ctrl+x on the jobs picker's highlighted entry. */
  readonly onStop?: (entry: PickerEntry) => void;
  readonly onCancel: () => void;
}

interface PickerEntryActions extends Pick<PickerProps, "onChoose" | "onCycle"> {
  move(delta: number): void;
  /** The entry rows the window draws: how far pageUp and pageDown move the pointer. */
  readonly pageRows: number;
}

/** Dispatch an owned, unmodified key after resolving the latest highlighted entry. */
function applyEntryKey(key: Key, entry: PickerEntry, actions: PickerEntryActions): void {
  if (key.return) actions.onChoose(entry);
  else if (key.upArrow) actions.move(-1);
  else if (key.downArrow) actions.move(1);
  else if (key.pageUp) actions.move(-actions.pageRows);
  else if (key.pageDown) actions.move(actions.pageRows);
  else if (key.leftArrow) actions.onCycle?.(entry, -1);
  else if (key.rightArrow) actions.onCycle?.(entry, 1);
}

/** Query deletion follows the same whole-grapheme convention as the chat editor. */
const QUERY_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Query editing for the kinds that filter; chords and navigation stay with their existing owners. */
function editedQuery(input: string, key: Key, query: string): string | undefined {
  if (key.ctrl || key.meta) return undefined;
  if (key.backspace || key.delete) {
    const graphemes = Array.from(QUERY_SEGMENTER.segment(query), (part) => part.segment);
    return graphemes.slice(0, -1).join("");
  }
  if (
    input !== "" &&
    !key.return &&
    !key.upArrow &&
    !key.downArrow &&
    !key.leftArrow &&
    !key.rightArrow &&
    Array.from(input).every((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code >= 0x20 && code !== 0x7f;
    })
  )
    return query + input;
  return undefined;
}

export function Picker({
  model,
  width,
  theme,
  budget,
  active = true,
  onChoose,
  onCycle,
  onStop,
  onCancel,
  query = model.query ?? "",
  onQuery,
}: PickerProps): ReactElement {
  const [selection, setSelection] = useState<PickerSelection>({ kind: model.kind, index: FIRST_ENTRY });
  /** The newest pointer, ahead of the re-render two keys in one batch would share. */
  const latest = useRef<PickerSelection>(selection);
  if (latest.current.kind !== model.kind || latest.current.query !== query) {
    latest.current = { kind: model.kind, query, index: FIRST_ENTRY };
  }
  // Job status changes and newly discovered recent models can reorder an open list.
  // Follow the highlighted identity until it disappears or the user edits the query.
  const trackValue = model.kind === "jobs" || model.kind === "model";
  if (trackValue && !model.entries.some((entry) => entry.value === latest.current.value)) {
    latest.current = { ...latest.current, index: FIRST_ENTRY, value: model.entries[FIRST_ENTRY]?.value };
  }
  const queryRef = useRef(query);
  queryRef.current = query;
  /**
   * Resolve against the synchronous query, not the previous render's filtered rows — and
   * through the same cap the model applies, so a queued keystroke and the Return behind it
   * can only reach a row the picker would draw (US-007).
   */
  const entries = (): readonly PickerEntry[] =>
    filtersByQuery(model.kind)
      ? queryEntries(model.kind, model.allEntries ?? model.entries, queryRef.current).entries
      : model.entries;
  const last = (): number => Math.max(FIRST_ENTRY, entries().length - 1);
  /** The newest pointer, clamped to the latest query's matches even within one input batch. */
  const pointer = (): number => {
    if (trackValue) {
      return Math.max(
        FIRST_ENTRY,
        entries().findIndex((entry) => entry.value === latest.current.value),
      );
    }
    return Math.min(Math.max(latest.current.index, FIRST_ENTRY), last());
  };

  const move = (delta: number): void => {
    const index = Math.min(Math.max(pointer() + delta, FIRST_ENTRY), last());
    const value: PickerSelection = {
      kind: model.kind,
      query: queryRef.current,
      index,
      ...(trackValue ? { value: entries()[index]?.value } : {}),
    };
    latest.current = value;
    setSelection(value);
  };

  /** Returns true when query editing consumed the key, including empty deletion. */
  const editQuery = (input: string, key: Key): boolean => {
    if (!filtersByQuery(model.kind) || key.escape) return false;
    const next = editedQuery(input, key, queryRef.current);
    if (next === undefined) return false;
    if (next === queryRef.current) return true;
    queryRef.current = next;
    onQuery?.(next);
    const reset = { kind: model.kind, query: next, index: FIRST_ENTRY };
    latest.current = reset;
    setSelection(reset);
    return true;
  };

  useInput(
    (input, key) => {
      if (editQuery(input, key)) return;
      if (!ownsPickerKey(input, key, model.kind)) return;
      // ink reports a lone escape as `escape` *and* `meta`, so escape is taken first: the
      // chord rule below is about shifted and ctrl keys, which belong to other surfaces.
      if (key.escape) {
        onCancel();
        return;
      }
      const entry = entries()[pointer()];
      // ctrl+x is the one chord the jobs picker owns, so it is taken before the chord rule.
      if (isStopKey(input, key, model.kind)) {
        if (entry !== undefined) onStop?.(entry);
        return;
      }
      if (key.shift || key.ctrl || key.meta) return;
      if (entry === undefined) return;
      applyEntryKey(key, entry, { onChoose, onCycle, move, pageRows: pageRows(model, budget) });
    },
    { isActive: active },
  );

  const layout = pickerLayout(model, { width, theme, budget, selected: pointer() });
  return (
    <Box flexDirection="column">
      {layout.lines.map((line, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the picker's rows are positional and redrawn whole as the window moves.
        <StyledLineView key={index} line={line} theme={theme} />
      ))}
    </Box>
  );
}
