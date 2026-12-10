/**
 * US-004 AC-10..AC-18: what the mounted screen announces when a session's web exposure changes.
 *
 * The hook compares drawn host state within one session id, so a mount and a session switch say
 * nothing. Web content is untrusted, so every title and URL passes through `sanitizeText` before
 * it is drawn: an escape sequence a page carried cannot reach the terminal.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { SessionMeta } from "@nathapp/nax-agent";
import { cleanup, render } from "ink-testing-library";
import { act } from "react";
import type { ChatHostState } from "@/chat";
import type { TranscriptEntry } from "@/tui/chat/transcript-model";
import { useSwitchNotices } from "@/tui/chat/use-switch-notices";

type WebMeta = NonNullable<SessionMeta["web"]>;
type WebRead = NonNullable<WebMeta["reads"]>[number];

const SESSION_ID = "switch-session";
const NOW = "2026-11-26T10:00:00.000Z";
/** The one line the exposure notice opens with, and the one it closes with. */
const EXPOSURE_HEAD = "This session read web content";
const EXPOSURE_TAIL =
  "From now on commands outside the sandbox, git push and full-network Bash ask, even in full mode. Start a new session to clear this.";
/** The read a search of "docs" made, as the exposure keeps it. */
const DOCS: WebRead = { seq: 1, tool: "web__search", title: "Docs", url: "https://example.com/docs", at: NOW };
/** The read that ends a grant: the session read new content after the person vouched for the last one. */
const RESULT: WebRead = { seq: 2, tool: "web__search", title: "Result", url: "https://r.example/a", at: NOW };

/** A session that has not read the web yet. */
const UNEXPOSED: WebMeta = {
  exposedAt: null,
  seenUrls: [],
  searches: 0,
  reads: [],
  readCount: 0,
  trustedThrough: null,
  sandboxEscapeAllowed: false,
};

/** The first read: exposed, one read entry, no grant. */
const EXPOSED: WebMeta = {
  ...UNEXPOSED,
  exposedAt: NOW,
  seenUrls: [DOCS.url],
  searches: 1,
  reads: [DOCS],
  readCount: 1,
};

/** Exposed by a search that returned nothing, so there is no read entry to name. */
const EXPOSED_WITHOUT_READS: WebMeta = { ...EXPOSED, seenUrls: [], reads: [] };

/** The person vouched for everything read so far: one read, trusted through it. */
const TRUSTED: WebMeta = { ...EXPOSED, trustedThrough: 1 };

/** The next read, after that grant: trust has ended, and the newest read is the cause. */
const TRUST_ENDED: WebMeta = { ...TRUSTED, reads: [DOCS, RESULT], readCount: 2 };

/** A later read with nothing vouched for: exposed, and never trusted. */
const UNTRUSTED_MORE: WebMeta = { ...EXPOSED, reads: [DOCS, RESULT], readCount: 2, trustedThrough: null };

/** The drawn state for one session's web. */
function stateOf(web: WebMeta, sessionId = SESSION_ID): ChatHostState {
  return {
    sessionId,
    mode: "guarded",
    model: "openai/gpt-6",
    meta: {
      schemaVersion: 1,
      sessionId,
      cwd: "/repo",
      mode: "ask",
      model: "openai/gpt-6",
      bashApproval: "gated",
      title: null,
      createdAt: "now",
      updatedAt: null,
      costUsd: 0,
      web,
    },
  };
}

/** The hook mounted over one state, with everything it appends collected. */
function mountNotices(state: ChatHostState, appended: TranscriptEntry[]) {
  const append = (entry: TranscriptEntry): void => {
    appended.push(entry);
  };
  function Harness({ current }: { current: ChatHostState }) {
    useSwitchNotices(current, append);
    return null;
  }
  return { Harness, ui: render(<Harness current={state} />) };
}

/** Everything appended when the drawn state moves from `from` to `to`, in one session. */
function noticesFor(from: ChatHostState, to: ChatHostState): TranscriptEntry[] {
  const appended: TranscriptEntry[] = [];
  const { Harness, ui } = mountNotices(from, appended);
  act(() => ui.rerender(<Harness current={to} />));
  return appended;
}

/** The notice texts of one run: the hook's model and mode notices included, none by default. */
function noticeTextsOf(from: ChatHostState, to: ChatHostState): string[] {
  return noticesFor(from, to).flatMap((entry) => (entry.kind === "notice" ? [entry.text] : []));
}

afterEach(() => {
  cleanup();
});

describe("useSwitchNotices — the exposure notice", () => {
  test("AC-10 announces one notice naming the newest read when the session becomes exposed", () => {
    const texts = noticeTextsOf(stateOf(UNEXPOSED), stateOf(EXPOSED));
    expect(texts).toHaveLength(1);
    expect(texts[0]?.startsWith(`${EXPOSURE_HEAD} (Docs - https://example.com/docs).`)).toBe(true);
  });

  test("AC-11 the exposure notice ends by naming the one way to clear it", () => {
    const texts = noticeTextsOf(stateOf(UNEXPOSED), stateOf(EXPOSED));
    expect(texts[0]?.endsWith(EXPOSURE_TAIL)).toBe(true);
  });

  test("AC-12 a read with no entries is announced without a parenthetical", () => {
    const texts = noticeTextsOf(stateOf(UNEXPOSED), stateOf(EXPOSED_WITHOUT_READS));
    expect(texts).toEqual([`${EXPOSURE_HEAD}. ${EXPOSURE_TAIL}`]);
  });

  test("AC-13 mounting on an already exposed session says nothing", () => {
    const appended: TranscriptEntry[] = [];
    mountNotices(stateOf(EXPOSED), appended);
    expect(appended).toEqual([]);
  });

  test("AC-14 a session switch into an exposed session says nothing", () => {
    const texts = noticeTextsOf(stateOf(UNEXPOSED, "first-session"), stateOf(EXPOSED, "second-session"));
    expect(texts).toEqual([]);
  });
});

describe("useSwitchNotices — the trust-ended notice", () => {
  test("AC-15 announces that trust ended, and which read ended it", () => {
    expect(noticeTextsOf(stateOf(TRUSTED), stateOf(TRUST_ENDED))).toEqual([
      "web trust ended: web__search returned new content (Result - https://r.example/a)",
    ]);
  });

  test("AC-16 a session that was never trusted announces nothing when it reads more", () => {
    const texts = noticeTextsOf(stateOf(EXPOSED), stateOf(UNTRUSTED_MORE));
    expect(texts.filter((text) => text.startsWith("web trust ended"))).toEqual([]);
  });
});

describe("useSwitchNotices — web text is sanitised before it is drawn", () => {
  test("AC-17 an exposure notice carries a title with its escape sequence removed", () => {
    const hostile: WebMeta = { ...EXPOSED, reads: [{ ...DOCS, title: "Docs\u001b[31m" }] };
    const texts = noticeTextsOf(stateOf(UNEXPOSED), stateOf(hostile));
    expect(texts[0]).toContain(`${EXPOSURE_HEAD} (Docs - https://example.com/docs).`);
    expect(texts[0]).not.toContain("\u001b");
  });

  test("AC-18 a trust-ended notice carries a URL with its escape sequence removed", () => {
    const hostile: WebMeta = { ...TRUST_ENDED, reads: [DOCS, { ...RESULT, url: "https://r.example/a\u001b[0m" }] };
    expect(noticeTextsOf(stateOf(TRUSTED), stateOf(hostile))).toEqual([
      "web trust ended: web__search returned new content (Result - https://r.example/a)",
    ]);
  });
});
