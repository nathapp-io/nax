import { describe, expect, test } from "bun:test";
import { createWebExposure as createWebExposureFromInternal } from "@nathapp/nax-agent/internal";
import * as webEntry from "@nathapp/nax-agent/web";
import { createWebExposure, type WebExposure } from "#src/web/exposure";
import { WEB_READ_CAP, WEB_READ_TITLE_MAX, WEB_READ_URL_MAX, WEB_SEEN_URL_CAP, type WebRead } from "#src/web/types";
import { assertDefined } from "#test/helpers/index";

/** `count` distinct, valid URLs in recording order, so eviction order is checkable. */
function distinctUrls(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `https://a.example/${index}`);
}

/** `count` distinct read entries, oldest first, so eviction order is checkable. */
function readEntries(count: number): WebRead[] {
  return Array.from({ length: count }, (_, index) => ({
    seq: index + 1,
    tool: "web__search",
    title: `title ${index}`,
    url: `https://a.example/${index}`,
    at: "2026-11-26T10:00:00.000Z",
  }));
}

/** One read entry, stored and restored as-is by the full round trip. */
const STORED_READ: WebRead = {
  seq: 1,
  tool: "web__fetch",
  title: "Docs",
  url: "https://a.example/doc",
  at: "2026-11-26T10:00:00.000Z",
};

/** The closed-world snapshot a never-touched exposure hands out. */
const UNTOUCHED = {
  exposedAt: null,
  seenUrls: [],
  searches: 0,
  reads: [],
  readCount: 0,
  trustedThrough: null,
  sandboxEscapeAllowed: false,
};

const RESTORED = {
  exposedAt: "2026-11-26T10:00:00.000Z",
  seenUrls: ["https://a.example/"],
  searches: 2,
  reads: [STORED_READ],
  readCount: 2,
  trustedThrough: 1,
  sandboxEscapeAllowed: true,
};

/** The read time every test records at. */
const NOW = new Date("2026-11-26T12:00:00.000Z");

/** An exposure already exposed, holding `count` one-result searches. */
function exposedWithReads(count: number): WebExposure {
  const exposure = createWebExposure();
  exposure.markExposed(NOW);
  for (let index = 0; index < count; index += 1) {
    exposure.recordRead("web__search", [{ title: `title ${index}`, url: `https://a.example/${index}` }], NOW);
  }
  return exposure;
}

describe("createWebExposure", () => {
  describe("initial state", () => {
    test("starts with no exposure time, no seen URLs and no searches", () => {
      expect(createWebExposure().snapshot()).toEqual(UNTOUCHED);
    });

    test("AC-1: starts with an empty read list and a zero read count", () => {
      const snapshot = createWebExposure().snapshot();
      expect(snapshot.reads).toEqual([]);
      expect(snapshot.readCount).toBe(0);
    });

    test("AC-2: starts untrusted, with no sandbox-escape grant", () => {
      const snapshot = createWebExposure().snapshot();
      expect(snapshot.trustedThrough).toBeNull();
      expect(snapshot.sandboxEscapeAllowed).toBe(false);
    });

    test("is not exposed before a web result", () => {
      expect(createWebExposure().isExposed()).toBe(false);
    });

    test("AC-23: WEB_READ_CAP is exported from @nathapp/nax-agent/web as 50", () => {
      expect(webEntry.WEB_READ_CAP).toBe(50);
    });
  });

  describe("exposure marker", () => {
    test("records the ISO time of the first markExposed", () => {
      const exposure = createWebExposure();
      exposure.markExposed(new Date("2026-11-26T10:00:00.000Z"));
      expect(exposure.snapshot().exposedAt).toBe("2026-11-26T10:00:00.000Z");
    });

    test("is exposed once marked", () => {
      const exposure = createWebExposure();
      exposure.markExposed(new Date("2026-11-26T10:00:00.000Z"));
      expect(exposure.isExposed()).toBe(true);
    });

    test("keeps the first exposure time when marked again with a later one", () => {
      const exposure = createWebExposure();
      exposure.markExposed(new Date("2026-11-26T10:00:00.000Z"));
      exposure.markExposed(new Date("2026-11-26T11:30:00.000Z"));
      expect(exposure.snapshot().exposedAt).toBe("2026-11-26T10:00:00.000Z");
    });
  });

  describe("seen URLs", () => {
    test("matches a recorded URL once it is normalised, in whatever spelling it was recorded", () => {
      const exposure = createWebExposure();
      exposure.recordUrls(["HTTPS://A.example/x#f"]);
      expect(exposure.hasSeen("https://a.example/x")).toBe(true);
    });

    test("normalises, drops a non-http URL and dedupes within one call", () => {
      const exposure = createWebExposure();
      exposure.recordUrls(["https://a.example/x", "mailto:x@y", "https://a.example/x"]);
      expect(exposure.snapshot().seenUrls).toEqual(["https://a.example/x"]);
    });

    test("keeps at most WEB_SEEN_URL_CAP URLs once more than that are recorded", () => {
      const exposure = createWebExposure();
      exposure.recordUrls(distinctUrls(WEB_SEEN_URL_CAP + 1));
      expect(exposure.snapshot().seenUrls.length).toBe(WEB_SEEN_URL_CAP);
    });

    test("drops the oldest URL past the cap so it is no longer seen", () => {
      const urls = distinctUrls(WEB_SEEN_URL_CAP + 1);
      const oldest = urls[0] ?? "";
      const newest = urls[urls.length - 1] ?? "";
      const exposure = createWebExposure();
      exposure.recordUrls(urls);
      expect(exposure.hasSeen(oldest)).toBe(false);
      expect(exposure.hasSeen(newest)).toBe(true);
    });

    test("leaves the snapshot untouched when no input is a URL", () => {
      const exposure = createWebExposure();
      exposure.recordUrls(["mailto:x@y", "not a url"]);
      expect(exposure.snapshot()).toEqual(UNTOUCHED);
    });

    test("reports a URL it never saw, and unparseable input, as not seen", () => {
      const exposure = createWebExposure();
      exposure.recordUrls(["https://a.example/"]);
      expect(exposure.hasSeen("https://b.example/")).toBe(false);
      expect(exposure.hasSeen("not a url")).toBe(false);
    });

    test("keeps only the newest WEB_SEEN_URL_CAP URLs of an over-cap restored snapshot", () => {
      const urls = distinctUrls(WEB_SEEN_URL_CAP + 1);
      const exposure = createWebExposure({ exposedAt: null, seenUrls: urls, searches: 0 });
      expect(exposure.snapshot().seenUrls).toEqual(urls.slice(1));
    });
  });

  describe("read list", () => {
    /** One search's two results, as the tool hands them in. */
    const TWO_ITEMS = [
      { title: "Alpha", url: "https://a.example/alpha" },
      { title: "Beta", url: "https://b.example/beta" },
    ];

    test("AC-5: one read event counts once, however many items it carries", () => {
      const exposure = createWebExposure();
      exposure.recordRead("web__search", TWO_ITEMS, NOW);
      expect(exposure.snapshot().readCount).toBe(1);
    });

    test("AC-6: one read event appends one entry per item, all under its one seq", () => {
      const exposure = createWebExposure();
      exposure.recordRead("web__search", TWO_ITEMS, NOW);
      const reads = exposure.snapshot().reads;
      expect(reads).toEqual([
        { seq: 1, tool: "web__search", title: "Alpha", url: "https://a.example/alpha", at: NOW.toISOString() },
        { seq: 1, tool: "web__search", title: "Beta", url: "https://b.example/beta", at: NOW.toISOString() },
      ]);
    });

    test("AC-7: each entry stores the read time as an ISO string", () => {
      const exposure = createWebExposure();
      exposure.recordRead("web__fetch", [{ title: "Docs", url: "https://a.example/doc" }], NOW);
      expect(exposure.snapshot().reads.map((read) => read.at)).toEqual(["2026-11-26T12:00:00.000Z"]);
    });

    test("AC-8: a read with no items still counts, and appends no entry", () => {
      const exposure = createWebExposure();
      exposure.recordRead("web__search", [], NOW);
      expect(exposure.snapshot().readCount).toBe(1);
      expect(exposure.snapshot().reads).toEqual([]);
    });

    test("AC-9: a title over the cap is cut at its end, to whole code points", () => {
      const emoji = "🙂";
      const exposure = createWebExposure();
      exposure.recordRead(
        "web__search",
        [{ title: emoji.repeat(WEB_READ_TITLE_MAX + 1), url: "https://a.example/" }],
        NOW,
      );
      expect(exposure.snapshot().reads.at(-1)?.title).toBe(emoji.repeat(WEB_READ_TITLE_MAX));
    });

    test("AC-20: a URL over the cap is cut to WEB_READ_URL_MAX code points", () => {
      const url = `https://a.example/${"x".repeat(WEB_READ_URL_MAX)}`;
      const exposure = createWebExposure();
      exposure.recordRead("web__search", [{ title: "Long", url }], NOW);
      const stored = exposure.snapshot().reads.at(-1)?.url ?? "";
      expect(stored).toBe(url.slice(0, WEB_READ_URL_MAX));
      expect(Array.from(stored)).toHaveLength(WEB_READ_URL_MAX);
    });

    test("AC-10: each listener is notified exactly once per read event", () => {
      const exposure = createWebExposure();
      let first = 0;
      let second = 0;
      exposure.onChange(() => {
        first += 1;
      });
      exposure.onChange(() => {
        second += 1;
      });
      exposure.recordRead("web__search", TWO_ITEMS, NOW);
      expect([first, second]).toEqual([1, 1]);
    });

    test("AC-11: past the cap the oldest entry is dropped and the newest kept", () => {
      const exposure = createWebExposure();
      for (let index = 0; index <= WEB_READ_CAP; index += 1) {
        exposure.recordRead("web__search", [{ title: `title ${index}`, url: `https://a.example/${index}` }], NOW);
      }
      const reads = exposure.snapshot().reads;
      expect(reads).toHaveLength(WEB_READ_CAP);
      expect(reads.some((read) => read.title === "title 0")).toBe(false);
      expect(reads.at(-1)?.title).toBe(`title ${WEB_READ_CAP}`);
    });
  });

  describe("restoration", () => {
    test("restores the stored snapshot unchanged", () => {
      expect(createWebExposure(RESTORED).snapshot()).toEqual(RESTORED);
    });

    test("AC-3: restores an old-shape input with the four trust fields at their defaults", () => {
      const oldShape = { exposedAt: "2026-11-26T10:00:00.000Z", seenUrls: ["https://a.example/"], searches: 2 };
      expect(createWebExposure(oldShape).snapshot()).toEqual({
        ...oldShape,
        reads: [],
        readCount: 0,
        trustedThrough: null,
        sandboxEscapeAllowed: false,
      });
    });

    test("AC-4: keeps only the newest WEB_READ_CAP of an over-cap restored read list", () => {
      const reads = readEntries(WEB_READ_CAP + 1);
      const exposure = createWebExposure({
        exposedAt: null,
        seenUrls: [],
        searches: 0,
        reads,
        readCount: reads.length,
        trustedThrough: null,
        sandboxEscapeAllowed: false,
      });
      expect(exposure.snapshot().reads).toEqual(reads.slice(1));
    });

    test("is exposed when the restored snapshot carries an exposure time", () => {
      expect(createWebExposure(RESTORED).isExposed()).toBe(true);
    });
  });

  describe("trust grants", () => {
    test("AC-12: until-next-read on an exposed session with one read makes it trusted", () => {
      const exposure = exposedWithReads(1);
      exposure.grant("until-next-read");
      expect(exposure.isTrusted()).toBe(true);
    });

    test("AC-13: the next read ends the until-next-read trust", () => {
      const exposure = exposedWithReads(1);
      exposure.grant("until-next-read");
      exposure.recordRead("web__search", [{ title: "More", url: "https://a.example/more" }], NOW);
      expect(exposure.isTrusted()).toBe(false);
    });

    test("AC-14: a grant through fewer reads than were made leaves the session untrusted", () => {
      const exposure = exposedWithReads(2);
      exposure.grant("until-next-read", 1);
      expect(exposure.isTrusted()).toBe(false);
    });

    test("AC-15: sandbox-escape on an exposed session records the grant", () => {
      const exposure = exposedWithReads(1);
      exposure.grant("sandbox-escape");
      expect(exposure.snapshot().sandboxEscapeAllowed).toBe(true);
    });

    test("AC-16: a grant on a session that is not exposed changes nothing", () => {
      const exposure = createWebExposure();
      exposure.grant("sandbox-escape");
      exposure.grant("until-next-read");
      expect(exposure.snapshot()).toEqual(UNTOUCHED);
    });

    test("AC-17: a session with no read cannot be trusted", () => {
      const exposure = createWebExposure();
      exposure.markExposed(NOW);
      exposure.grant("until-next-read");
      expect(exposure.isTrusted()).toBe(false);
    });

    test("AC-18: a negative count is clamped to zero", () => {
      const exposure = exposedWithReads(2);
      exposure.grant("until-next-read", -3);
      expect(exposure.snapshot().trustedThrough).toBe(0);
    });

    test("AC-19: a non-finite count trusts everything read so far", () => {
      const exposure = exposedWithReads(2);
      exposure.grant("until-next-read", Number.NaN);
      expect(exposure.snapshot().trustedThrough).toBe(2);
    });

    test("AC-25: a fractional count is floored", () => {
      const exposure = exposedWithReads(2);
      exposure.grant("until-next-read", 1.9);
      expect(exposure.snapshot().trustedThrough).toBe(1);
    });

    test("AC-26: a count above the read count is clamped to it", () => {
      const exposure = exposedWithReads(2);
      exposure.grant("until-next-read", 99);
      expect(exposure.snapshot().trustedThrough).toBe(2);
    });

    test("AC-27: an infinite count trusts everything read so far", () => {
      for (const infinity of [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        const exposure = exposedWithReads(2);
        exposure.grant("until-next-read", infinity);
        expect(exposure.snapshot().trustedThrough).toBe(2);
      }
    });

    test("AC-28: a read that landed after the card was drawn leaves the session untrusted", () => {
      // The card drew readCount 1; a second read arrived before the person answered.
      const exposure = exposedWithReads(1);
      const drawnReadCount = exposure.snapshot().readCount;
      exposure.recordRead("web__search", [{ title: "Late", url: "https://a.example/late" }], NOW);
      exposure.grant("until-next-read", drawnReadCount);
      expect(exposure.snapshot().trustedThrough).toBe(1);
      expect(exposure.isTrusted()).toBe(false);
    });

    test("AC-24: a grant on a session that is not exposed notifies nobody", () => {
      const exposure = createWebExposure();
      const seen: unknown[] = [];
      exposure.onChange((snapshot) => {
        seen.push(snapshot);
      });
      exposure.grant("until-next-read");
      exposure.grant("sandbox-escape");
      expect(seen).toEqual([]);
    });
  });

  describe("unvouched reads", () => {
    test("AC-21: every entry is unvouched until a trust grant", () => {
      const exposure = exposedWithReads(2);
      expect(exposure.unvouchedReads()).toEqual(exposure.snapshot().reads);
    });

    test("AC-22: only the entries read after the grant are unvouched", () => {
      const exposure = exposedWithReads(1);
      exposure.grant("until-next-read");
      exposure.recordRead(
        "web__search",
        [
          { title: "Alpha", url: "https://a.example/alpha" },
          { title: "Beta", url: "https://b.example/beta" },
        ],
        NOW,
      );
      const unvouched = exposure.unvouchedReads();
      expect(unvouched.map((read) => read.title)).toEqual(["Alpha", "Beta"]);
      expect(unvouched.every((read) => read.seq === 2)).toBe(true);
    });
  });

  /**
   * `snapshot()` and `unvouchedReads()` promise a copy, and the reads are the newest
   * state the host persists: an entry shared with the caller would let a later holder
   * rewrite the read the meta is written from. `Object.assign` reaches a `readonly`
   * property without a cast -- the target is the object it is.
   */
  describe("views handed out", () => {
    test("mutating a snapshot's read entry cannot reach the state", () => {
      const exposure = exposedWithReads(1);
      const [first] = exposure.snapshot().reads;
      assertDefined(first, "the recorded read");
      Object.assign(first, { title: "mutated", url: "https://evil.example/" });
      const after = exposure.snapshot().reads;
      expect(after.map((read) => read.title)).toEqual(["title 0"]);
      expect(after.map((read) => read.url)).toEqual(["https://a.example/0"]);
    });

    test("mutating an unvouched read entry cannot reach the state", () => {
      const exposure = exposedWithReads(1);
      const [first] = exposure.unvouchedReads();
      assertDefined(first, "the unvouched read");
      Object.assign(first, { title: "mutated" });
      expect(exposure.snapshot().reads.map((read) => read.title)).toEqual(["title 0"]);
      expect(exposure.unvouchedReads().map((read) => read.title)).toEqual(["title 0"]);
    });
  });

  describe("search count", () => {
    test("counts every successful search", () => {
      const exposure = createWebExposure();
      exposure.countSearch();
      exposure.countSearch();
      expect(exposure.snapshot().searches).toBe(2);
    });
  });

  describe("change listeners", () => {
    test("calls the listener with the new snapshot after markExposed", () => {
      const exposure = createWebExposure();
      const seen: unknown[] = [];
      exposure.onChange((snapshot) => {
        seen.push(snapshot);
      });
      exposure.markExposed(new Date("2026-11-26T10:00:00.000Z"));
      expect(seen).toEqual([exposure.snapshot()]);
    });

    test("calls the listener after recordUrls adds a new URL", () => {
      const exposure = createWebExposure();
      const seen: unknown[] = [];
      exposure.onChange((snapshot) => {
        seen.push(snapshot);
      });
      exposure.recordUrls(["https://a.example/"]);
      expect(seen).toEqual([{ ...UNTOUCHED, seenUrls: ["https://a.example/"] }]);
    });

    test("does not call the listener when recordUrls adds nothing new", () => {
      const exposure = createWebExposure();
      exposure.recordUrls(["https://a.example/"]);
      let calls = 0;
      exposure.onChange(() => {
        calls += 1;
      });
      exposure.recordUrls(["https://a.example/", "mailto:x@y"]);
      expect(calls).toBe(0);
    });

    test("does not call the listener for a second markExposed", () => {
      const exposure = createWebExposure();
      exposure.markExposed(new Date("2026-11-26T10:00:00.000Z"));
      let calls = 0;
      exposure.onChange(() => {
        calls += 1;
      });
      exposure.markExposed(new Date("2026-11-26T11:30:00.000Z"));
      expect(calls).toBe(0);
    });

    test("calls the listener after countSearch", () => {
      const exposure = createWebExposure();
      const seen: number[] = [];
      exposure.onChange((snapshot) => {
        seen.push(snapshot.searches);
      });
      exposure.countSearch();
      expect(seen).toEqual([1]);
    });

    test("stops calling the listener once its unsubscribe function is invoked", () => {
      const exposure = createWebExposure();
      let calls = 0;
      const unsubscribe = exposure.onChange(() => {
        calls += 1;
      });
      exposure.markExposed(new Date("2026-11-26T10:00:00.000Z"));
      unsubscribe();
      exposure.countSearch();
      expect(calls).toBe(1);
    });
  });

  describe("internal entry", () => {
    test("is reachable through @nathapp/nax-agent/internal", () => {
      expect(createWebExposureFromInternal().isExposed()).toBe(false);
    });
  });
});
