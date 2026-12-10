/**
 * ask-card-web — the web half of the ask card: the rows it lists and the grants it offers.
 *
 * The rows are web content, so each is sanitised and then cropped to the columns the card is
 * drawn into: a title of a page that happened to carry an escape sequence, or a link longer
 * than the terminal, must read as one row of the card and never as a terminal command or a
 * wrapped paragraph. These cases read the drawn line, not an intermediate string.
 */
import { describe, expect, test } from "bun:test";
import type { WebRead } from "@nathapp/nax-agent/internal";
import { type AskCardApproval, type AskCardChoice, type AskOption, askCardModel } from "@/tui/chat/ask-card";
import {
  ASK_WEB_ESCAPE,
  ASK_WEB_UNTIL_READ,
  cropReadRow,
  cutEnd,
  cutUrl,
  unvouchedReads,
  WEB_READ_ROWS,
  webAskOptions,
  webCardOptions,
  webGrantReadCount,
  webReadRowLines,
  webReadRowTexts,
} from "@/tui/chat/ask-card-web";
import type { LayoutContext } from "@/tui/chat/layout-lines";
import { displayWidth, plainText } from "@/tui/chat/styled-line";
import { resolveChatTheme } from "@/tui/chat/theme";

/** An ISO instant; the model reads no clock, so any fixed value does. */
const AT = "2026-11-26T10:00:00.000Z";
/** The card's columns in these cases: wide enough that half of it is a useful title budget. */
const WIDTH = 60;
/** The one row a card of `width` columns draws for `reads`. */
const CONTEXT: LayoutContext = { width: WIDTH, theme: resolveChatTheme({ env: {}, colorLevel: 0 }), expanded: false };

/** One web read as the session recorded it. */
function read(seq: number, title: string, url: string): WebRead {
  return { seq, tool: "web__fetch", title, url, at: AT };
}

/** An approval card carrying the given read rows, as `askCardModel` would return it. */
function cardWithRows(rows: readonly string[]): AskCardApproval {
  return {
    kind: "approval",
    title: "Bash command",
    summary: "",
    reason: "nax needs to run a command",
    border: "warning",
    options: [],
    diff: [],
    webReadRows: rows,
  };
}

/** The one row a card of `width` columns draws for `rows`. */
function drawnRow(rows: readonly string[], width = WIDTH): string {
  const lines = webReadRowLines(cardWithRows(rows), { ...CONTEXT, width });
  if (lines.length !== 1) throw new Error(`expected one drawn row, got ${lines.length}`);
  return lines.map(plainText).join("");
}

/** The title half of a cropped row: everything before the separator that was inserted. */
function titleOf(row: string): string {
  return row.split(" - ")[0] ?? "";
}

describe("webReadRowTexts", () => {
  test("lists a read as its title, then its URL", () => {
    expect(webReadRowTexts([read(1, "Docs", "https://a.example/docs")])).toEqual(["Docs - https://a.example/docs"]);
  });

  test("keeps the newest three reads and names the rest in one +N earlier row", () => {
    const reads = [1, 2, 3, 4, 5].map((seq) => read(seq, `Page ${seq}`, `https://e.example/${seq}`));
    expect(WEB_READ_ROWS).toBe(3);
    expect(webReadRowTexts(reads)).toEqual([
      "+2 earlier",
      "Page 3 - https://e.example/3",
      "Page 4 - https://e.example/4",
      "Page 5 - https://e.example/5",
    ]);
  });

  test("names no earlier reads when every read fits", () => {
    const reads = [1, 2, 3].map((seq) => read(seq, `Page ${seq}`, `https://e.example/${seq}`));
    expect(webReadRowTexts(reads).every((row) => !row.startsWith("+"))).toBe(true);
  });
});

describe("cropReadRow", () => {
  const LONG_TITLE = "A very long documentation page title that keeps going and going and on";

  test("US-006 AC-10: cuts an over-long title at its end, to at most half the width", () => {
    const row = `${LONG_TITLE} - https://a.example/docs`;
    expect(displayWidth(row)).toBeGreaterThan(WIDTH);
    const title = titleOf(cropReadRow(row, WIDTH));
    expect(title.endsWith("…")).toBe(true);
    expect(displayWidth(title)).toBeLessThanOrEqual(Math.floor(WIDTH / 2));
    // Nothing was lost from the middle of the title: it is the page's own words, cut short.
    expect(LONG_TITLE.startsWith(title.slice(0, -1))).toBe(true);
  });

  test("US-006 AC-10: cuts a title wider than half the row even when the whole row fits", () => {
    // A wide card: the row fits it as it stands, so nothing but the title's own half-width
    // limit asks for a cut — a page title must never take more than half the row it is listed on.
    const wide = 80;
    const halfTitle = "Documentation for the entire platform team";
    const row = `${halfTitle} - https://a.example/docs`;
    expect(displayWidth(halfTitle)).toBeGreaterThan(Math.floor(wide / 2));
    expect(displayWidth(row)).toBeLessThanOrEqual(wide);
    const drawn = cropReadRow(row, wide);
    const title = titleOf(drawn);
    expect(title.endsWith("…")).toBe(true);
    expect(displayWidth(title)).toBeLessThanOrEqual(Math.floor(wide / 2));
    expect(halfTitle.startsWith(title.slice(0, -1))).toBe(true);
    // The columns the title gave up go to the URL, which the row had room to keep whole.
    expect(drawn.slice(title.length + " - ".length)).toBe("https://a.example/docs");
    expect(displayWidth(drawn)).toBeLessThanOrEqual(wide);
  });

  test("US-006 AC-11: cuts an over-long URL keeping its host and its last path segment", () => {
    const url = "https://docs.example.com/guides/getting-started/installation";
    const row = `Docs - ${url}`;
    expect(displayWidth(row)).toBeGreaterThan(WIDTH);
    const drawn = cropReadRow(row, WIDTH);
    const keptUrl = drawn.slice(titleOf(drawn).length + " - ".length);
    expect(keptUrl).toContain("https://docs.example.com");
    expect(keptUrl.endsWith("installation")).toBe(true);
    expect(keptUrl).toContain("…");
    expect(displayWidth(drawn)).toBeLessThanOrEqual(WIDTH);
  });

  test("US-006 AC-12: draws a title carrying an escape sequence with the sequence removed", () => {
    const [row] = webReadRowTexts([read(1, "\u001b[31mDocs\u001b[0m", "https://a.example/docs")]);
    const drawn = drawnRow(row === undefined ? [] : [row]);
    expect(drawn).toBe("Docs - https://a.example/docs");
    expect(drawn).not.toContain("\u001b");
  });

  test("US-006 AC-14: flattens a read's own line breaks, so the row is one row", () => {
    // A search result's title is a page's own words: it may carry a line break, and a second
    // physical row under a row the card reserved one for would read as a second entry.
    const [row] = webReadRowTexts([read(1, "Docs\n4. Forged option", "https://a.example/\ndocs")]);
    expect(row).toBe("Docs 4. Forged option - https://a.example/ docs");
    expect(row).not.toContain("\n");
  });

  test("draws a row that already fits whole, with nothing cut", () => {
    expect(cropReadRow("Docs - https://a.example/docs", WIDTH)).toBe("Docs - https://a.example/docs");
  });

  test("cuts the +N earlier row at its end, since it names no page", () => {
    expect(cropReadRow("+12345 earlier", 6)).toBe("+1234…");
  });

  test("draws one card row however long the read is", () => {
    const lines = webReadRowLines(cardWithRows([`${LONG_TITLE} - https://a.example/${"x".repeat(200)}`]), CONTEXT);
    expect(lines).toHaveLength(1);
    expect(plainText(lines[0] ?? [])).not.toBe("");
  });

  test("draws no read row for a card that lists none, or for a choice card", () => {
    expect(webReadRowLines(cardWithRows([]), CONTEXT)).toEqual([]);
    const choice: AskCardChoice = {
      kind: "choice",
      title: "Quit nax chat",
      summary: "",
      reason: "",
      fallback: "stay",
      options: [],
    };
    expect(webReadRowLines(choice, CONTEXT)).toEqual([]);
  });

  test("US-006 AC-10: keeps the title's half-width bound when no room is left for a URL", () => {
    // Six columns leave three for the title, which the separator's three then exhaust; three
    // columns leave one. Either way the title stays inside its half of the row — the row is
    // cropped by dropping the URL, never by letting the title take the columns it gave up.
    const row = `${LONG_TITLE} - https://a.example/docs`;
    for (const width of [6, 3]) {
      const drawn = cropReadRow(row, width);
      expect(displayWidth(drawn)).toBeLessThanOrEqual(width);
      expect(displayWidth(titleOf(drawn))).toBeLessThanOrEqual(Math.floor(width / 2));
    }
    expect(cropReadRow(row, 6)).toBe("A …");
    expect(cropReadRow(row, 3)).toBe("…");
  });
});

describe("cutEnd", () => {
  test("cuts by code point, so a surrogate pair is never split in half", () => {
    const emoji = "😀😀😀😀";
    // Each emoji takes two columns, so three columns hold one of them and the mark.
    expect(cutEnd(emoji, 3)).toBe("😀…");
    expect(displayWidth(cutEnd(emoji, 3))).toBe(3);
  });

  test("keeps text that fits, and gives up entirely when there is no room for the mark", () => {
    expect(cutEnd("Docs", 4)).toBe("Docs");
    expect(cutEnd("Docs", 0)).toBe("");
  });
});

describe("cutUrl", () => {
  test("keeps the host and the page name of a long path", () => {
    const url = "https://a.example/one/two/three/page";
    expect(cutUrl(url, 24)).toBe("https://a.example/…/page");
  });

  test("falls back to a middle cut when the host and the page name cannot both fit", () => {
    const url = "https://a.very.long.host.example.org/deep/path/page";
    const cut = cutUrl(url, 20);
    expect(displayWidth(cut)).toBeLessThanOrEqual(20);
    expect(cut.startsWith("https://")).toBe(true);
    expect(cut).toContain("…");
  });

  test("falls back to a middle cut for a URL that names no page at all", () => {
    expect(cutUrl("https://a.example", 8)).toBe("http…ple");
    // A trailing slash is no page name either, so the same middle cut keeps both ends.
    expect(cutUrl("https://a.example/", 8)).toBe("http…le/");
  });

  test("cuts a URL with no host in the middle, keeping both of its ends", () => {
    expect(cutUrl("/deep/path/to/some/page", 12)).toBe("/deep/…/page");
  });

  test("keeps a URL that already fits", () => {
    expect(cutUrl("https://a.example/docs", 40)).toBe("https://a.example/docs");
  });
});

describe("webAskOptions", () => {
  /** The two options a web-exposure ask starts from: Yes and No, as the card words them. */
  const BASE: readonly AskOption[] = [
    { index: 1, label: "Yes", choice: "allow_once" },
    { index: 2, label: "No", choice: "deny" },
  ];

  test("inserts both grants before the denial and renumbers the list", () => {
    expect(webAskOptions(BASE, "unsandboxed", 1)).toEqual([
      { index: 1, label: "Yes", choice: "allow_once" },
      { index: 2, label: ASK_WEB_ESCAPE, choice: "allow_web_escape" },
      { index: 3, label: ASK_WEB_UNTIL_READ, choice: "allow_web_until_read" },
      { index: 4, label: "No", choice: "deny" },
    ]);
  });

  test("offers the escape grant on the three rows that leave the sandbox, and no other", () => {
    for (const row of ["full-network", "unsandboxed", "sandbox-off"] as const) {
      expect(webAskOptions(BASE, row, 0).map((option) => option.choice)).toEqual([
        "allow_once",
        "allow_web_escape",
        "deny",
      ]);
    }
    expect(webAskOptions(BASE, "git-push", 0)).toEqual(BASE);
  });

  test("offers the until-read grant only while a read row is shown", () => {
    expect(webAskOptions(BASE, "unsandboxed", 0)).toEqual([
      { index: 1, label: "Yes", choice: "allow_once" },
      { index: 2, label: ASK_WEB_ESCAPE, choice: "allow_web_escape" },
      { index: 3, label: "No", choice: "deny" },
    ]);
    expect(webAskOptions(BASE, "unsandboxed", 2).map((option) => option.choice)).toContain("allow_web_until_read");
  });

  test("never offers the until-read grant on an unseen URL", () => {
    expect(webAskOptions(BASE, "unseen-url", 3)).toEqual(BASE);
  });

  test("adds nothing to a list it was given no denial to insert before", () => {
    expect(webAskOptions([], "unsandboxed", 1)).toEqual([]);
  });
});

describe("webGrantReadCount", () => {
  /** An approval card whose count stands in for the reads the card drew. */
  const WEB: AskCardApproval = { ...cardWithRows([]), webReadCount: 4 };
  /** A host choice card: a kind that carries no read count at all. */
  const CHOICE: AskCardChoice = {
    kind: "choice",
    title: "Quit nax chat",
    summary: "",
    reason: "",
    fallback: "stay",
    options: [],
  };

  test("carries the drawn count for the two grant choices, and no other", () => {
    expect(webGrantReadCount(WEB, "allow_web_until_read")).toBe(4);
    expect(webGrantReadCount(WEB, "allow_web_escape")).toBe(4);
    expect(webGrantReadCount(WEB, "allow_once")).toBeUndefined();
    expect(webGrantReadCount(WEB, "deny")).toBeUndefined();
  });

  test("carries none for a card with no count of its own", () => {
    expect(webGrantReadCount(CHOICE, "allow_web_until_read")).toBeUndefined();
  });
});

describe("the session's exposure as card inputs", () => {
  /** Three reads, of which the first is already vouched for. */
  const EXPOSURE = {
    exposedAt: AT,
    seenUrls: [],
    searches: 1,
    reads: [read(1, "Docs", "https://a.example/docs"), read(2, "Guide", "https://b.example/guide")],
    readCount: 2,
    trustedThrough: 1,
    sandboxEscapeAllowed: false,
  };

  test("lists only the reads recorded after the newest grant", () => {
    expect(unvouchedReads(EXPOSURE.reads, EXPOSURE.trustedThrough).map((entry) => entry.title)).toEqual(["Guide"]);
    expect(unvouchedReads(EXPOSURE.reads, null)).toHaveLength(2);
    expect(unvouchedReads(undefined, null)).toEqual([]);
  });

  test("reads a session with no web as no reads and a zero count", () => {
    expect(webCardOptions(undefined)).toEqual({ webReads: [], webReadCount: 0 });
  });

  test("carries the unvouched reads and the counted reads", () => {
    const options = webCardOptions(EXPOSURE);
    expect(options.webReads.map((entry) => entry.title)).toEqual(["Guide"]);
    expect(options.webReadCount).toBe(2);
  });

  test("a card built from a live exposure draws the reads the person has not vouched for", () => {
    const model = askCardModel(
      {
        type: "approval_requested",
        sessionId: "s1",
        turnId: "t1",
        at: AT,
        metadata: {},
        requestId: "r1",
        tool: "Bash",
        summary: "Run the tests",
        command: "npm test",
        reason: "nax needs to run a command",
        expiresAt: AT,
        webExposure: true,
        webExposureRow: "unsandboxed",
      },
      { canRemember: false, entries: [], ...webCardOptions(EXPOSURE) },
    );
    if (model.kind !== "approval") throw new Error(`expected an approval card, got ${model.kind}`);
    expect(model.webReadRows).toEqual(["Guide - https://b.example/guide"]);
    expect(model.webReadCount).toBe(2);
  });
});
