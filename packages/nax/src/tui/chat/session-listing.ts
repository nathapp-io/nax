/**
 * `/sessions` as a listing: one row per saved session, in the order the host returns them,
 * each with its title, how long ago it was used and its full id.
 *
 * The three columns are aligned rather than ragged: the title cell is padded to the widest
 * title in the list, and the time cell to the widest time. Padding is measured in display
 * columns (`displayWidth`), never in code units, so a CJK title is padded by the columns a
 * terminal actually draws and the times after it still line up.
 *
 * The title column is capped at `SESSION_TITLE_COLUMNS`: a wider title is cut to 23 columns
 * plus `…`, which keeps a row — a capped title, the widest time (`NN min ago`) and a
 * 36-character id — at 73 columns, so it fits an 80-column chat without wrapping. A row
 * held by a live session says so after its id, and that suffix is the only part that may
 * push a row past the width. An empty list is not silence: it says there are none.
 *
 * The title is `sessionTitleText`'s (a legacy skill envelope's name, or `untitled <first
 * eight of id>`), flattened to one row first, so a title carrying a newline cannot add a row
 * to the screen.
 */
import { type ChatSessionRow, sessionTitleText } from "@/chat";
import { singleRow } from "./layout-lines";
import { relativeTime } from "./relative-time";
import { displayWidth } from "./styled-line";
import { headColumns } from "./wrap";

/** The widest title column; a wider title is cut to 23 columns plus `…`. */
export const SESSION_TITLE_COLUMNS = 24;

/** What an empty list answers with, so `/sessions` never prints nothing at all. */
const NO_SESSIONS = "no saved sessions in this directory";

/** What a row whose timestamp carries no relative time shows in its time column. */
const NO_TIME = "-";

/** The blank columns between two of a row's three columns. */
const COLUMN_GAP = "  ";

/** The one-column marker a title cut at the cap ends with. */
const ELLIPSIS = "…";

/** What a row a live session holds says after its id, or nothing when nothing holds it. */
function heldSuffix(heldByPid: number | undefined): string {
  return heldByPid === undefined ? "" : `${COLUMN_GAP}in use by pid ${heldByPid}`;
}

/** One row's title cell: one row, and no wider than the title column's cap. */
function titleCell(row: ChatSessionRow): string {
  const title = singleRow(sessionTitleText(row.title, row.sessionId));
  if (displayWidth(title) <= SESSION_TITLE_COLUMNS) return title;
  return `${headColumns(title, SESSION_TITLE_COLUMNS - 1).text}${ELLIPSIS}`;
}

/** One row's time cell: the time the row reports, or `-` when it has none to report. */
function timeCell(updatedAt: string | null, nowMs: number): string {
  const time = relativeTime(updatedAt, nowMs);
  return time === "" ? NO_TIME : time;
}

/** `text` followed by the blank columns that bring it to `columns` display columns. */
function padToColumns(text: string, columns: number): string {
  return text + " ".repeat(Math.max(0, columns - displayWidth(text)));
}

/** The width of the widest of `texts`, in display columns. */
function widestWidth(texts: readonly string[]): number {
  return texts.reduce((widest, text) => Math.max(widest, displayWidth(text)), 0);
}

/**
 * The `/sessions` listing: `no saved sessions in this directory` for no rows, otherwise one
 * line per row — the padded title, two spaces, the padded time, two spaces, the full id, and
 * the holder when there is one. The rows are joined with newlines and the host's order is
 * kept: this lists, it does not sort, filter or page.
 */
export function formatSessionsListing(rows: readonly ChatSessionRow[], nowMs: number): string {
  if (rows.length === 0) return NO_SESSIONS;
  const titles = rows.map(titleCell);
  const times = rows.map((row) => timeCell(row.updatedAt, nowMs));
  const titleColumns = widestWidth(titles);
  const timeColumns = widestWidth(times);
  return rows
    .map((row, at) => {
      const title = padToColumns(titles[at] ?? "", titleColumns);
      const time = padToColumns(times[at] ?? "", timeColumns);
      return `${title}${COLUMN_GAP}${time}${COLUMN_GAP}${row.sessionId}${heldSuffix(row.heldByPid)}`;
    })
    .join("\n");
}
