/**
 * Shared shapes of the web tool family, and the one bound on what a session remembers.
 *
 * These are the names nax needs at its own layer (the config schema, the footer, the
 * session meta) without importing the machinery behind them: a backend id, one search
 * result, and the exposure snapshot a session persists. Nothing here has behaviour, so
 * this file stays importable from anywhere in the package without an import cycle.
 */

/** A search backend nax can be configured with. `searxng` is self-hosted and needs no key. */
export type WebSearchBackendId = "tavily" | "brave" | "exa" | "searxng";

/** One search result, already normalised: the URL is `normalizeWebUrl`'s output. */
export interface WebSearchResult {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
}

/**
 * What a session remembers about the web: when it was first exposed (`null` before),
 * which URLs it may fetch without asking, and how many searches succeeded. Persisted as
 * the stored session meta's `web` field, so resume and compaction keep it.
 *
 * The trust half is what a person vouched for: the newest reads the session made, how many
 * read events it has counted, the count they trusted through (`null` before any grant), and
 * whether they allowed the sandbox escape for the session.
 */
export interface WebExposureSnapshot {
  readonly exposedAt: string | null;
  readonly seenUrls: readonly string[];
  readonly searches: number;
  /** The newest reads, oldest first. Never longer than `WEB_READ_CAP`. */
  readonly reads: readonly WebRead[];
  /** How many read events the session counted; monotonic, and what `reads[].seq` indexes. */
  readonly readCount: number;
  /** The read count the person vouched for, or `null` before any until-next-read grant. */
  readonly trustedThrough: number | null;
  /** Whether the person allowed commands outside the sandbox for the rest of the session. */
  readonly sandboxEscapeAllowed: boolean;
}

/**
 * What `createWebExposure` restores from: a snapshot written by any build, so the trust
 * fields may be absent. Metadata written before the trust fields existed still restores --
 * exposed, with no reads and no grant -- rather than failing to load.
 */
export type WebExposureRestore = Omit<
  WebExposureSnapshot,
  "reads" | "readCount" | "trustedThrough" | "sandboxEscapeAllowed"
> &
  Partial<Pick<WebExposureSnapshot, "reads" | "readCount" | "trustedThrough" | "sandboxEscapeAllowed">>;

/** One web result the session read, as the person is shown it. */
export interface WebRead {
  /** The read event this entry belongs to; one search's results share one seq. */
  readonly seq: number;
  readonly tool: "web__search" | "web__fetch";
  readonly title: string;
  readonly url: string;
  /** ISO time of the read. */
  readonly at: string;
}

/** The two grants a person can give an exposed session. */
export type WebTrustGrant = "sandbox-escape" | "until-next-read";

/** How many read entries a session keeps; past it the oldest entry is dropped. */
export const WEB_READ_CAP = 50;

/** The longest title and URL a read entry stores; longer text is cut at its end. */
export const WEB_READ_TITLE_MAX = 200;
export const WEB_READ_URL_MAX = 2000;

/**
 * How many distinct seen URLs a session keeps. Past this, adding one drops the oldest, so
 * a long session holds a bounded amount of state rather than every link a page ever named.
 */
export const WEB_SEEN_URL_CAP = 2000;

/**
 * A search backend's key: the key itself, or a function the backend calls once per search.
 *
 * The function form lets a host read the key from its own store on every search, so a key it
 * revokes stops working at the next search rather than when the session ends. The backend never
 * caches what the function answers.
 */
export type SearchKey = string | (() => Promise<string | undefined>);
