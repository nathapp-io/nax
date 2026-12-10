/**
 * US-004 AC-9: the mounted screen draws the web marker in its footer row.
 *
 * The footer is the last row of the frame, and the state it is drawn from is the host's
 * `current()` — so this is the whole path from an exposed session's meta to the drawn row.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { SessionMeta } from "@nathapp/nax-agent";
import { mountChatPicker } from "@test/helpers";
import { cleanup } from "ink-testing-library";

/** The web an exposed session's meta carries: three successful searches and one read. */
const EXPOSED_WEB: NonNullable<SessionMeta["web"]> = {
  exposedAt: "2026-11-26T10:00:00.000Z",
  seenUrls: ["https://example.com/docs"],
  searches: 3,
  reads: [
    {
      seq: 1,
      tool: "web__search",
      title: "Docs",
      url: "https://example.com/docs",
      at: "2026-11-26T10:00:00.000Z",
    },
  ],
  readCount: 1,
  trustedThrough: null,
  sandboxEscapeAllowed: false,
};

/** The stored meta an exposed chat session reports to the screen. */
function exposedMeta(): SessionMeta {
  return {
    schemaVersion: 1,
    sessionId: "picker-session",
    cwd: "/repo",
    mode: "ask",
    model: "model-a",
    bashApproval: "gated",
    title: null,
    createdAt: "now",
    updatedAt: null,
    costUsd: 0,
    web: EXPOSED_WEB,
  };
}

/** The frame's last row — the footer. */
function footerRow(screen: ReturnType<typeof mountChatPicker>): string {
  return screen.rows().at(-1) ?? "";
}

afterEach(() => {
  cleanup();
});

describe("ChatApp footer over an exposed session", () => {
  test("AC-9 the footer row of a screen over an exposed host carries the web marker", () => {
    const screen = mountChatPicker({ current: { meta: exposedMeta() } });
    expect(footerRow(screen)).toContain("web");
    expect(footerRow(screen)).toContain("web 3 searches");
  });

  test("the same screen over a session that has not read the web draws no marker", () => {
    const unexposed = { ...exposedMeta(), web: { exposedAt: null, seenUrls: [], searches: 0 } };
    const screen = mountChatPicker({ current: { meta: unexposed } });
    expect(footerRow(screen)).not.toContain("web");
  });
});
