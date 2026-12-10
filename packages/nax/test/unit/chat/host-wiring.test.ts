/**
 * US-004 AC-1..AC-2: the mounted screen's state carries the session's *live* web exposure.
 *
 * The handle's own `meta.web` is the snapshot the session opened with: the host writes a new
 * exposure straight to storage and leaves that object alone, so a turn that reads the web
 * mid-turn would show nothing until the turn ended. `chatHostState` overlays the live snapshot.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SessionMeta } from "@nathapp/nax-agent";
import { assertDefined, makeChatWebHarness, WEB_NOW } from "@test/helpers";
import { chatHostState } from "@/chat/host-wiring";
import type { ChatSessionHandle } from "@/chat/open-chat-session";

let h: ReturnType<typeof makeChatWebHarness>;

beforeEach(() => {
  h = makeChatWebHarness();
});
afterEach(async () => {
  await h.dispose();
});

/** The stored meta of a handle with no web at all, so `chatHostState` has one to hand back. */
function metaOf(web?: SessionMeta["web"]): SessionMeta {
  return {
    schemaVersion: 1,
    sessionId: "no-web-session",
    cwd: "/repo",
    mode: "ask",
    model: "anthropic/test",
    bashApproval: "gated",
    title: null,
    createdAt: WEB_NOW.toISOString(),
    updatedAt: null,
    costUsd: 0,
    ...(web === undefined ? {} : { web }),
  };
}

/**
 * A handle of the shape `openChatSession` returns for a session whose web is off: a session,
 * a stored meta and a release, and no `web` member at all.
 */
function handleWithoutWeb(web?: SessionMeta["web"]): ChatSessionHandle {
  return {
    meta: metaOf(web),
    release: async () => {},
    session: {
      id: "no-web-session",
      backend: { kind: "native", capabilities: {} },
      async *send() {},
      answer: () => "unknown",
      cancel: () => {},
      close: async () => {},
      lastTurn: undefined,
    },
  };
}

describe("chatHostState — the session's web", () => {
  test("AC-1 a read recorded mid-turn reaches the state while the handle's meta is still unexposed", async () => {
    const handle = await h.open();
    const web = h.web();
    assertDefined(web, "session web");
    // The fixture's premise: the turn has read nothing yet, and nothing has written the handle's meta.
    expect(handle.meta.web).toBeUndefined();
    // `recordRead` counts the read but does not itself expose the session; `markExposed` does.
    web.exposure.recordRead("web__search", [{ title: "Docs", url: "https://example.com/docs" }], WEB_NOW);
    expect(handle.web?.exposure.isExposed()).toBe(false);
    web.exposure.markExposed(WEB_NOW);

    const state = chatHostState(handle, undefined);

    assertDefined(state.meta.web, "state.meta.web");
    expect(state.meta.web.exposedAt).toBe(WEB_NOW.toISOString());
    expect(state.meta.web.reads).toEqual([
      {
        seq: 1,
        tool: "web__search",
        title: "Docs",
        url: "https://example.com/docs",
        at: WEB_NOW.toISOString(),
      },
    ]);
    // The overlay is the state's, never the handle's: the handle still carries what it opened with.
    expect(handle.meta.web).toBeUndefined();
  });

  test("AC-2 a handle without web states the meta's own web, whatever it holds", () => {
    const stored: SessionMeta["web"] = {
      exposedAt: "2026-11-01T00:00:00.000Z",
      seenUrls: ["https://a.example/"],
      searches: 2,
    };
    expect(chatHostState(handleWithoutWeb(stored), undefined).meta.web).toEqual(stored);
    expect(chatHostState(handleWithoutWeb(), undefined).meta.web).toBeUndefined();
  });
});
