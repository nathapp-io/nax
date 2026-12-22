/**
 * US-004 AC-3: the web snapshot a host persists hands out its own `reads` array.
 *
 * The exposure's snapshot is a live view of state the session keeps mutating; the stored meta
 * must be a value, so a caller holding one cannot see it change under itself.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { SessionEvent } from "@nathapp/nax-agent";
import { createSessionWeb } from "@nathapp/nax-agent/internal";
import { assertDefined, makeChatWebHarness, turnEndEvent } from "@test/helpers";
import { sessionWebSnapshot } from "@/chat/session-web";

let h: ReturnType<typeof makeChatWebHarness>;
beforeEach(() => {
  h = makeChatWebHarness();
});
afterEach(async () => {
  await h.dispose();
});

const NOW = new Date("2026-11-26T10:00:00.000Z");

/** A real session web, with two reads recorded on it. */
function sessionWebWithReads() {
  const web = createSessionWeb({
    maxResults: 5,
    fetch: { maxBytes: 1000, timeoutMs: 1000 },
    remoteHosts: [],
  });
  web.exposure.recordRead("web__search", [{ title: "Docs", url: "https://example.com/docs" }], NOW);
  web.exposure.recordRead("web__fetch", [{ title: "Page", url: "https://example.com/page" }], NOW);
  return web;
}

/** The snapshot a listener of the exposure would receive: what the state holds right now. */
function exposureSnapshot(web: ReturnType<typeof sessionWebWithReads>) {
  return web.exposure.snapshot();
}

test("AC-3 the stored reads are a fresh array, equal to the exposure's element by element", () => {
  const web = sessionWebWithReads();
  const live = exposureSnapshot(web);
  expect(live.reads).toHaveLength(2);

  const stored = sessionWebSnapshot(web, undefined);

  assertDefined(stored, "stored web");
  assertDefined(stored.reads, "stored reads");
  expect(stored.reads).not.toBe(live.reads);
  expect(stored.reads).toEqual([...live.reads]);
});

async function openExposedSession() {
  const handle = await h.open();
  assertDefined(handle.web, "web");
  return { handle, web: handle.web };
}

async function sendAll(session: Awaited<ReturnType<typeof openExposedSession>>["handle"]["session"]) {
  const events: SessionEvent[] = [];
  for await (const event of session.send("hello")) events.push(event);
  return events;
}

test("AC-1 a successful later exposure write clears the earlier send failure", async () => {
  const { handle, web } = await openExposedSession();
  h.script(async function* () {
    yield turnEndEvent("first");
    yield turnEndEvent("second");
  });
  let writes = 0;
  h.storage.writeMeta = async () => {
    if (++writes === 1) throw new Error("disk full");
  };
  web.exposure.countSearch();
  web.exposure.countSearch();
  const events = await sendAll(handle.session);
  expect(events).toHaveLength(2);
  expect(writes).toBe(2);
});

test("AC-2 release succeeds after a failed exposure write is healed", async () => {
  const { handle, web } = await openExposedSession();
  let writes = 0;
  h.storage.writeMeta = async () => {
    if (++writes === 1) throw new Error("disk full");
  };
  web.exposure.countSearch();
  web.exposure.countSearch();
  await expect(handle.release()).resolves.toBeUndefined();
  h.handles.pop();
});

test("AC-3 a send fails with disk full when no later exposure write succeeds", async () => {
  const { handle, web } = await openExposedSession();
  h.storage.writeMeta = async () => {
    throw new Error("disk full");
  };
  web.exposure.countSearch();
  await expect(sendAll(handle.session)).rejects.toThrow("disk full");
  await expect(handle.release()).rejects.toThrow("disk full");
  h.handles.pop();
});

test("AC-4 successive sends both observe the retained disk full failure", async () => {
  const { handle, web } = await openExposedSession();
  h.storage.writeMeta = async () => {
    throw new Error("disk full");
  };
  web.exposure.countSearch();
  await expect(sendAll(handle.session)).rejects.toThrow("disk full");
  await expect(sendAll(handle.session)).rejects.toThrow("disk full");
  await expect(handle.release()).rejects.toThrow("disk full");
  h.handles.pop();
});

test("AC-5 a missing stored session does not clear an earlier write failure", async () => {
  const { handle, web } = await openExposedSession();
  const readMeta = h.storage.readMeta;
  let reads = 0;
  h.storage.readMeta = async (id) => (++reads === 2 ? null : readMeta(id));
  h.storage.writeMeta = async () => {
    throw new Error("disk full");
  };
  web.exposure.countSearch();
  web.exposure.countSearch();
  await expect(sendAll(handle.session)).rejects.toThrow("disk full");
  await expect(handle.release()).rejects.toThrow("disk full");
  h.handles.pop();
});

test("AC-6 a later failed write remains the release failure", async () => {
  const { handle, web } = await openExposedSession();
  let writes = 0;
  h.storage.writeMeta = async () => {
    if (++writes === 2) throw new Error("disk full");
  };
  web.exposure.countSearch();
  web.exposure.countSearch();
  await expect(handle.release()).rejects.toThrow("disk full");
  h.handles.pop();
});

test("AC-7 release reports the latest queued write failure", async () => {
  const { handle, web } = await openExposedSession();
  let writes = 0;
  h.storage.writeMeta = async () => {
    const error = ++writes === 1 ? "first" : "second";
    throw new Error(error);
  };
  web.exposure.countSearch();
  web.exposure.countSearch();
  await expect(handle.release()).rejects.toThrow("second");
  h.handles.pop();
});

test("AC-8 release fails closed when the only exposure write fails", async () => {
  const { handle, web } = await openExposedSession();
  h.storage.writeMeta = async () => {
    throw new Error("disk full");
  };
  web.exposure.countSearch();
  await expect(handle.release()).rejects.toThrow("disk full");
  h.handles.pop();
});
