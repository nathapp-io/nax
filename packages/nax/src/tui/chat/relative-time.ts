/**
 * How long ago a session was last touched, in the words the resume picker shows (US-026).
 *
 * The formatter is pure and reads the clock from its caller, so a picker's rows and a test
 * agree on the instant they measure against. A timestamp the storage layer could not supply
 * (a `null` `updatedAt`) or could not parse has no relative time at all: the row then shows
 * the rest of its columns rather than a claim about when the session was last used.
 */

const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const MINUTES_PER_HOUR = 60;
const HOURS_PER_DAY = 24;

const MINUTE_MS = SECONDS_PER_MINUTE * MS_PER_SECOND;
const HOUR_MS = MINUTES_PER_HOUR * MINUTE_MS;
const DAY_MS = HOURS_PER_DAY * HOUR_MS;
/** Past this age a timestamp is no longer "yesterday" but a calendar date. */
const TWO_DAYS_MS = 2 * DAY_MS;

const JUST_NOW = "just now";
const YESTERDAY = "yesterday";
/** What an unreadable timestamp renders as: nothing, leaving the row's other columns. */
const NO_TIME = "";

/** UTC month abbreviations, indexed by `Date#getUTCMonth`. */
const MONTH_LABELS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/** The timestamp's instant, or null when it is missing or unreadable — the one parse both formatters read. */
function parsedMs(updatedAt: string | null | undefined): number | null {
  if (updatedAt === null || updatedAt === undefined) return null;
  const ms = Date.parse(updatedAt);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * The coarse elapsed time between `updatedAt` and `nowMs`: `just now` under a minute, whole
 * minutes under an hour, whole hours under a day, `yesterday` under two days, and the UTC
 * `<Mon> <D>` of the timestamp beyond that. A future timestamp (a skewed clock) reads
 * `just now` rather than a negative count.
 */
export function relativeTime(updatedAt: string | null | undefined, nowMs: number): string {
  const thenMs = parsedMs(updatedAt);
  if (thenMs === null) return NO_TIME;
  const elapsedMs = nowMs - thenMs;
  if (elapsedMs < MINUTE_MS) return JUST_NOW;
  if (elapsedMs < HOUR_MS) return `${Math.floor(elapsedMs / MINUTE_MS)} min ago`;
  if (elapsedMs < DAY_MS) return `${Math.floor(elapsedMs / HOUR_MS)} h ago`;
  if (elapsedMs < TWO_DAYS_MS) return YESTERDAY;
  // The calendar date is read in UTC so a session's row does not name two different days
  // depending on where the terminal is running.
  const at = new Date(thenMs);
  return `${MONTH_LABELS[at.getUTCMonth()]} ${at.getUTCDate()}`;
}

/** The UTC wall clock of an instant, both digits padded: `04:07`. */
function utcClock(at: Date): string {
  return `${String(at.getUTCHours()).padStart(2, "0")}:${String(at.getUTCMinutes()).padStart(2, "0")}`;
}

/**
 * The same age a picker row shows, but with the time of day on it: where `relativeTime` names a
 * calendar date (an age of two days or more), that date is followed by the UTC `HH:MM` of the
 * timestamp — `Dec 3 14:05` — so two sessions or jobs used on the same day can be told apart.
 * Everything under two days old reads exactly as `relativeTime` reads it, since `5 min ago` is
 * already finer than a clock time, and an unreadable timestamp still has no time at all.
 *
 * Only the /resume and jobs pickers read this; `/sessions` keeps `relativeTime` and its widths.
 */
export function pickerTime(updatedAt: string | null | undefined, nowMs: number): string {
  const thenMs = parsedMs(updatedAt);
  if (thenMs === null) return NO_TIME;
  const age = relativeTime(updatedAt, nowMs);
  if (nowMs - thenMs < TWO_DAYS_MS) return age;
  return `${age} ${utcClock(new Date(thenMs))}`;
}
