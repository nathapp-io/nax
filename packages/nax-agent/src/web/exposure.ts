/**
 * Web exposure: what a chat session remembers once it has read the web.
 *
 * A session becomes exposed the first time a web tool returns a result to the
 * model, and stays exposed for the rest of its life -- there is no reset. Along
 * with the marker the state holds the URLs the session may fetch without asking
 * (bounded by `WEB_SEEN_URL_CAP`, oldest dropped first) and how many searches
 * succeeded. `onChange` is how the host persists it: the subscriber writes the
 * snapshot to the stored session meta as it changes, so a crash mid-turn cannot
 * lose the exposure.
 *
 * Named "exposure", never "taint": the approvals cache has its own taint
 * (`permissions/approvals-taint.ts`), and the two mean different things.
 */

import { codePointLength, normalizeWebUrl } from "./content.ts";
import {
  WEB_READ_CAP,
  WEB_READ_TITLE_MAX,
  WEB_READ_URL_MAX,
  WEB_SEEN_URL_CAP,
  type WebExposureRestore,
  type WebExposureSnapshot,
  type WebRead,
  type WebTrustGrant,
} from "./types.ts";

/** The per-session exposure state one chat session owns. */
export interface WebExposure {
  /** Whether a web tool has already returned a result to the model. */
  isExposed(): boolean;
  /** Mark the session exposed, recording the time of the first result. No-op once exposed. */
  markExposed(now: Date): void;
  /** Record URLs the session may fetch without asking: normalised, deduped, capped. */
  recordUrls(urls: readonly string[]): void;
  /**
   * One read event: `readCount` += 1, then one entry per item (all under the new
   * `seq`, title and URL cut to their caps by code point), and one emit.
   */
  recordRead(
    tool: WebRead["tool"],
    items: readonly { readonly title: string; readonly url: string }[],
    now: Date,
  ): void;
  /** Whether `url` is one of the recorded URLs, compared in its normalised spelling. */
  hasSeen(url: string): boolean;
  /** Count one successful search. */
  countSearch(): void;
  /**
   * Apply a person's grant and emit. `until-next-read` sets `trustedThrough` to the
   * count the person vouched for, never above the current `readCount`; a count that is
   * absent or not finite means "everything read so far". No-op (no emit) while unexposed.
   */
  grant(grant: WebTrustGrant, throughReadCount?: number): void;
  /** True when exposed, with reads, and the person vouched for every one of them. */
  isTrusted(): boolean;
  /** The entries read after the person's grant, newest last; each entry is a copy. */
  unvouchedReads(): readonly WebRead[];
  /** A copy of the current state -- arrays and read entries alike -- safe to persist or hand to a listener. */
  snapshot(): WebExposureSnapshot;
  /** Call `listener` with the new snapshot after every change; returns the unsubscribe. */
  onChange(listener: (s: WebExposureSnapshot) => void): () => void;
}

type ExposureListener = (s: WebExposureSnapshot) => void;

/**
 * At most `max` code points of `text`. The cut counts code points, never UTF-16
 * units, so a title or URL holding an emoji is trimmed at its end instead of being
 * left with half a surrogate pair.
 */
function cutToCodePoints(text: string, max: number): string {
  if (codePointLength(text) <= max) return text;
  return Array.from(text).slice(0, max).join("");
}

/**
 * The read count a person's "until next read" grant vouches for: the count the card
 * showed them, floored to a whole number and clamped to what the session has actually
 * read. A count that is absent or not finite cannot name a point to stop at, so it
 * trusts everything read so far -- and the clamp is what keeps a card drawn before a
 * later read from vouching for that read too.
 */
function trustedThroughFor(throughReadCount: number | undefined, readCount: number): number {
  if (throughReadCount === undefined || !Number.isFinite(throughReadCount)) return readCount;
  return Math.min(Math.max(0, Math.floor(throughReadCount)), readCount);
}

/**
 * Every read entry as a fresh object. The reads are the state a host persists, so a
 * caller handed an entry must not be able to rewrite it: `[...reads]` alone copies the
 * array and leaves every entry shared.
 */
function copyReads(source: readonly WebRead[]): WebRead[] {
  return source.map((read) => ({ ...read }));
}

/**
 * The exposure state, optionally restored from a stored snapshot (`initial`), so
 * a resumed or compacted session keeps its marker, its seen URLs, its count and
 * the trust the person gave it.
 *
 * Every view of the state is a copy: `snapshot()` and every listener get their own
 * arrays and their own read entries, so a caller that mutates what it was handed
 * cannot corrupt the state or another listener's view of it.
 */
export function createWebExposure(initial?: WebExposureRestore): WebExposure {
  let exposedAt: string | null = initial?.exposedAt ?? null;
  // Insertion order IS the eviction order: the head is the oldest URL, so passing
  // the cap drops from the front and a long session keeps its most recent links.
  const seenOrder: string[] = [];
  // `seenOrder` alone would make `hasSeen` a linear scan of up to 2000 entries on
  // every fetch, so membership lives in a set beside the order.
  const seen = new Set<string>();
  let searches = initial?.searches ?? 0;
  let readCount = initial?.readCount ?? 0;
  let trustedThrough = initial?.trustedThrough ?? null;
  let sandboxEscapeAllowed = initial?.sandboxEscapeAllowed ?? false;
  // Same eviction order as `seenOrder`: the head is the oldest read. Entries are copied
  // so a caller holding the array it restored from cannot mutate the state through one,
  // and an over-cap list is cut by the same rule `recordRead` applies -- so every
  // snapshot this instance hands out is inside the bound the cap exists to guarantee.
  const reads: WebRead[] = copyReads(initial?.reads ?? []);
  const listeners = new Set<ExposureListener>();

  /**
   * Drop the oldest URLs until the set is back inside the cap. The one eviction
   * rule, applied to both a restored snapshot and every later `recordUrls`, so the
   * order array and the membership set can never drift apart.
   */
  function evictPastCap(): void {
    while (seenOrder.length > WEB_SEEN_URL_CAP) {
      const evicted = seenOrder.shift();
      if (evicted !== undefined) seen.delete(evicted);
    }
  }

  /**
   * Restored state is trusted but not assumed well-formed: a duplicate would make
   * the order and the set disagree, and an over-cap array would break the bound the
   * cap exists to guarantee. Both are reduced here so the invariant holds for every
   * snapshot this instance ever hands out.
   */
  function restore(urls: readonly string[]): void {
    for (const url of urls) {
      if (seen.has(url)) continue;
      seen.add(url);
      seenOrder.push(url);
    }
    evictPastCap();
  }

  /** Drop the oldest read until the list is back inside `WEB_READ_CAP`. */
  function evictReadsPastCap(): void {
    while (reads.length > WEB_READ_CAP) reads.shift();
  }

  function snapshot(): WebExposureSnapshot {
    return {
      exposedAt,
      seenUrls: [...seenOrder],
      searches,
      reads: copyReads(reads),
      readCount,
      trustedThrough,
      sandboxEscapeAllowed,
    };
  }

  /**
   * Tell every listener the state changed. The mutation has already happened, so a
   * listener that throws cannot corrupt the state -- and its failure is NOT swallowed:
   * the subscriber is the persistence path, and a write that silently failed is
   * exactly what the "every change is written at once" rule exists to prevent.
   * Iterating a copy means a listener may unsubscribe while it is being told.
   */
  function emit(): void {
    if (listeners.size === 0) return;
    const next = snapshot();
    for (const listener of [...listeners]) listener(next);
  }

  restore(initial?.seenUrls ?? []);
  evictReadsPastCap();

  return {
    isExposed(): boolean {
      return exposedAt !== null;
    },
    markExposed(now: Date): void {
      // The FIRST result is the one that matters; a later one cannot move the time.
      if (exposedAt !== null) return;
      exposedAt = now.toISOString();
      emit();
    },
    recordUrls(urls: readonly string[]): void {
      let added = false;
      for (const raw of urls) {
        const url = normalizeWebUrl(raw);
        if (url === null || seen.has(url)) continue;
        seen.add(url);
        seenOrder.push(url);
        added = true;
      }
      // Nothing new is not a change: a page whose links the session already holds
      // must not rewrite the stored meta.
      if (!added) return;
      evictPastCap();
      emit();
    },
    recordRead(tool, items, now): void {
      readCount += 1;
      const at = now.toISOString();
      for (const item of items) {
        reads.push({
          seq: readCount,
          tool,
          title: cutToCodePoints(item.title, WEB_READ_TITLE_MAX),
          url: cutToCodePoints(item.url, WEB_READ_URL_MAX),
          at,
        });
      }
      evictReadsPastCap();
      // One event is one change, however many results it carried: a subscriber must
      // persist once per read, not once per result.
      emit();
    },
    hasSeen(url: string): boolean {
      const normalized = normalizeWebUrl(url);
      return normalized !== null && seen.has(normalized);
    },
    countSearch(): void {
      searches += 1;
      emit();
    },
    grant(grant, throughReadCount): void {
      // An unexposed session has read nothing to vouch for, and a grant would only
      // rewrite stored meta nobody can act on yet.
      if (exposedAt === null) return;
      if (grant === "sandbox-escape") sandboxEscapeAllowed = true;
      else trustedThrough = trustedThroughFor(throughReadCount, readCount);
      emit();
    },
    isTrusted(): boolean {
      return exposedAt !== null && readCount > 0 && trustedThrough !== null && trustedThrough === readCount;
    },
    unvouchedReads(): readonly WebRead[] {
      const vouchedThrough = trustedThrough ?? 0;
      return copyReads(reads.filter((read) => read.seq > vouchedThrough));
    },
    snapshot,
    onChange(listener: ExposureListener): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
