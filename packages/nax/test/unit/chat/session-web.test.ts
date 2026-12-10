/**
 * US-004 AC-3: the web snapshot a host persists hands out its own `reads` array.
 *
 * The exposure's snapshot is a live view of state the session keeps mutating; the stored meta
 * must be a value, so a caller holding one cannot see it change under itself.
 */
import { expect, test } from "bun:test";
import { createSessionWeb } from "@nathapp/nax-agent/internal";
import { assertDefined } from "@test/helpers";
import { sessionWebSnapshot } from "@/chat/session-web";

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
