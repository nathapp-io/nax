/**
 * The stored session meta's optional `web` field: a chat session's exposure snapshot
 * survives resume and compaction, meta written before the field existed stays readable
 * and unexposed, and a malformed value fails closed -- the session stays exposed --
 * instead of making the whole meta unreadable.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { cleanupTempDir, makeTempDir } from "@nathapp/nax-test-kit/bun/temp";
import type { SessionMeta, SessionStorage } from "#src/index";
import { createSessionStorage } from "#src/index";
import {
  createWebExposure,
  WEB_READ_CAP,
  WEB_READ_TITLE_MAX,
  WEB_READ_URL_MAX,
  WEB_SEEN_URL_CAP,
  type WebRead,
} from "#src/web/index";
import { makeLogger } from "#test/helpers/agent-logger";
import { assertDefined } from "#test/helpers/index";

const CREATED_AT = "2026-11-26T09:00:00.000Z";
const UPDATED_AT = "2026-11-26T11:00:00.000Z";
const EXPOSED_AT = "2026-11-26T10:00:00.000Z";
const FILE = "a.session.json";

/** The meta every case starts from: no `web`, and a `createdAt`/`updatedAt` pair that differ. */
const base: SessionMeta = {
  schemaVersion: 1,
  sessionId: "a",
  cwd: "/w",
  mode: "ask",
  model: "anthropic/claude-sonnet-5-5",
  bashApproval: "gated",
  title: null,
  createdAt: CREATED_AT,
  updatedAt: UPDATED_AT,
};

/** The exact snapshot AC-2 spells out; AC-8 writes the same value through the store. */
const web = {
  exposedAt: EXPOSED_AT,
  seenUrls: ["https://a.example/"],
  searches: 3,
};

/** One stored read row, as the exposure writes it. */
function read(overrides: Partial<WebRead> = {}): WebRead {
  return { seq: 1, tool: "web__search", title: "Alpha", url: "https://a.example/one", at: EXPOSED_AT, ...overrides };
}

/** The web a session that read once and was vouched for stores: the trust fields beside the old three. */
const trustedWeb = {
  exposedAt: EXPOSED_AT,
  seenUrls: ["https://a.example/"],
  searches: 3,
  reads: [read()],
  readCount: 1,
  trustedThrough: 1,
  sandboxEscapeAllowed: true,
};

/**
 * The value a malformed `web` degrades to: exposed at `exposedAt`, with no URLs, no searches,
 * no reads, no trust and no escape grant.
 */
const closed = (exposedAt: string) => ({
  exposedAt,
  seenUrls: [],
  searches: 0,
  reads: [],
  readCount: 0,
  trustedThrough: null,
  sandboxEscapeAllowed: false,
});

let dir: string;
let store: SessionStorage;

beforeEach(() => {
  dir = makeTempDir("agent-meta-web-");
  store = createSessionStorage({ dir, pid: 1000, now: () => new Date(CREATED_AT), logger: makeLogger() });
});
afterEach(() => cleanupTempDir(dir));

/**
 * Store a meta file by hand and read it back, so a case can persist a shape the
 * `SessionMeta` type itself forbids without casting one into existence.
 */
async function readStored(extra: Record<string, unknown> = {}): Promise<SessionMeta> {
  await writeFile(join(dir, FILE), JSON.stringify({ ...base, ...extra }));
  const meta = await store.readMeta("a");
  if (meta === null) throw new Error("stored session meta read back null");
  return meta;
}

describe("metadata web field", () => {
  test("metadata stored without web reads back with web undefined", async () => {
    expect((await readStored()).web).toBeUndefined();
  });

  test("a stored web snapshot reads back unchanged", async () => {
    expect((await readStored({ web })).web).toEqual(web);
  });

  test("an unexposed snapshot with no URLs and no searches reads back unchanged", async () => {
    const never = { exposedAt: null, seenUrls: [], searches: 0 };
    expect((await readStored({ web: never })).web).toEqual(never);
  });

  test("a non-object web falls back to updatedAt with no URLs and no searches", async () => {
    expect((await readStored({ web: "bad" })).web).toEqual(closed(UPDATED_AT));
  });

  test("the fail-closed web value leaves every other field unchanged", async () => {
    expect(await readStored({ web: "bad" })).toEqual({ ...base, web: closed(UPDATED_AT) });
  });

  test("a negative search count falls back to createdAt when updatedAt is null", async () => {
    const meta = await readStored({ updatedAt: null, web: { exposedAt: EXPOSED_AT, seenUrls: [], searches: -1 } });
    expect(meta.web).toEqual(closed(CREATED_AT));
  });

  test("more seen URLs than the cap fall back to no URLs and no searches", async () => {
    const seenUrls = Array.from({ length: WEB_SEEN_URL_CAP + 1 }, (_, index) => `https://a.example/${index}`);
    const meta = await readStored({ web: { exposedAt: EXPOSED_AT, seenUrls, searches: 1 } });
    expect(meta.web).toEqual(closed(UPDATED_AT));
  });

  test("a web value written through the store reads back unchanged", async () => {
    await store.writeMeta({ ...base, web });
    expect((await store.readMeta("a"))?.web).toEqual(web);
  });

  test("a meta written with a web value keeps schemaVersion 1 on disk and on read", async () => {
    await store.writeMeta({ ...base, web });
    expect(JSON.parse(await readFile(join(dir, FILE), "utf8"))).toMatchObject({ schemaVersion: 1, web });
    expect(await store.readMeta("a")).toEqual({ ...base, web });
  });
});

describe("the web field's trust metadata", () => {
  test("AC-7: a web carrying the four trust fields with valid values reads back unchanged", async () => {
    expect((await readStored({ web: trustedWeb })).web).toEqual(trustedWeb);
  });

  test("AC-8: a web lacking the four trust fields parses with them absent", async () => {
    const parsed = (await readStored({ web })).web;
    expect(parsed?.reads).toBeUndefined();
    expect(parsed?.readCount).toBeUndefined();
    expect(parsed?.trustedThrough).toBeUndefined();
    expect(parsed?.sandboxEscapeAllowed).toBeUndefined();
  });

  test("AC-9: a trustedThrough above the read count falls back to the fail-closed web", async () => {
    const meta = await readStored({ web: { ...trustedWeb, readCount: 1, trustedThrough: 2 } });
    expect(meta.web).toEqual(closed(UPDATED_AT));
  });

  test("AC-10: the fail-closed web carries no reads, no trust and no escape grant", async () => {
    const failed = (await readStored({ web: "bad" })).web;
    expect(failed?.reads).toEqual([]);
    expect(failed?.trustedThrough).toBeNull();
    expect(failed?.sandboxEscapeAllowed).toBe(false);
  });

  test("AC-11: a read whose seq is above the read count falls back to the fail-closed web", async () => {
    const meta = await readStored({
      web: { ...trustedWeb, reads: [read({ seq: 2 })], readCount: 1, trustedThrough: null },
    });
    expect(meta.web).toEqual(closed(UPDATED_AT));
  });

  test("AC-12: more reads than the cap fall back to the fail-closed web", async () => {
    const reads = Array.from({ length: WEB_READ_CAP + 1 }, (_, index) => read({ seq: index + 1 }));
    const meta = await readStored({
      web: { ...trustedWeb, reads, readCount: reads.length, trustedThrough: null },
    });
    expect(meta.web).toEqual(closed(UPDATED_AT));
  });

  test("AC-13: a read title longer than its cap falls back to the fail-closed web", async () => {
    const meta = await readStored({
      web: { ...trustedWeb, reads: [read({ title: "x".repeat(WEB_READ_TITLE_MAX + 1) })] },
    });
    expect(meta.web).toEqual(closed(UPDATED_AT));
  });

  test("AC-14: a read URL longer than its cap falls back to the exposed fail-closed web", async () => {
    const url = `https://a.example/${"x".repeat(WEB_READ_URL_MAX)}`;
    const meta = await readStored({ web: { ...trustedWeb, reads: [read({ url })] } });
    expect(meta.web?.exposedAt).toBe(UPDATED_AT);
    expect(meta.web?.reads).toEqual([]);
    expect(meta.web?.readCount).toBe(0);
    expect(meta.web?.trustedThrough).toBeNull();
    expect(meta.web?.sandboxEscapeAllowed).toBe(false);
  });

  test("AC-7: a read title of WEB_READ_TITLE_MAX emoji reads back unchanged", async () => {
    // The exposure cuts a title by Unicode code points, so this is a title AT the cap. Its
    // UTF-16 length is twice the cap, which a `String.length` bound would refuse -- taking the
    // whole web value, reads and grant included, down the fail-closed path.
    const title = "🙂".repeat(WEB_READ_TITLE_MAX);
    const meta = await readStored({ web: { ...trustedWeb, reads: [read({ title })] } });
    expect(meta.web?.reads?.map((entry) => entry.title)).toEqual([title]);
    expect(meta.web?.trustedThrough).toBe(trustedWeb.trustedThrough);
  });

  test("AC-7: a read URL of WEB_READ_URL_MAX code points reads back unchanged", async () => {
    const prefix = "https://a.example/";
    const url = `${prefix}${"🙂".repeat(WEB_READ_URL_MAX - prefix.length)}`;
    const meta = await readStored({ web: { ...trustedWeb, reads: [read({ url })] } });
    expect(meta.web?.reads?.map((entry) => entry.url)).toEqual([url]);
    expect(meta.web?.trustedThrough).toBe(trustedWeb.trustedThrough);
  });

  test("AC-13: a read title of WEB_READ_TITLE_MAX + 1 emoji falls back to the fail-closed web", async () => {
    // The other side of the same unit: one code point over the cap is over it, however the
    // text is encoded.
    const title = "🙂".repeat(WEB_READ_TITLE_MAX + 1);
    const meta = await readStored({ web: { ...trustedWeb, reads: [read({ title })] } });
    expect(meta.web).toEqual(closed(UPDATED_AT));
  });

  test("AC-15: an earlier-build web restored through createWebExposure grants nothing", async () => {
    const stored = (await readStored({ web })).web;
    assertDefined(stored, "the stored web");
    const snapshot = createWebExposure(stored).snapshot();
    // The stored state itself survives: a schema that made the four fields required would
    // fail this value closed, and the exposure would come back wiped rather than restored.
    expect(snapshot.exposedAt).toBe(web.exposedAt);
    expect(snapshot.seenUrls).toEqual(web.seenUrls);
    expect(snapshot.searches).toBe(web.searches);
    expect(snapshot.reads).toEqual([]);
    expect(snapshot.readCount).toBe(0);
    expect(snapshot.trustedThrough).toBeNull();
    expect(snapshot.sandboxEscapeAllowed).toBe(false);
  });
});
