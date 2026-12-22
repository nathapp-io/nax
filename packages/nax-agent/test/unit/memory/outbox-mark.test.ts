/**
 * The marks a drain and an operation leave on an entry: `markRejected`, `markUncertain` and
 * `recordBadResponse`.
 *
 * Each of them rewrites the entry file it was asked about, so the entry it rewrites has to be
 * read first — strictly. An entry file that cannot be opened throws, and content that is not an
 * entry throws `MEMORY_OUTBOX_INVALID` without touching its bytes: a skipped mark would leave
 * the write `queued` on disk while the caller reported it as held or counted. Only an id the
 * outbox holds no file for is a no-op, because there is nothing on disk to rewrite.
 */
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createMemoryOutbox, type MemoryWriteRequest } from "@nathapp/nax-agent";
import { _memoryStoreDeps } from "#src/memory/store";
import { assertNaxError, withDepsRestore, withTempDir } from "#test/helpers/index";

const ENQUEUED_AT = "2026-11-02T08:11:00.000Z";

/** One forget request: a mark needs only a stored entry, and a forget carries no note. */
function forgetRequest(overrides: Partial<MemoryWriteRequest> = {}): MemoryWriteRequest {
  return {
    kind: "forget",
    clientId: "client-a",
    scope: "project",
    slug: "old-budget",
    writeMode: "direct",
    reason: "superseded by the new budget",
    ...overrides,
  };
}

/** The outbox directory of a store whose project directory is `<dir>/project`. */
function outboxDir(dir: string): string {
  return join(dir, "project", "outbox");
}

/** A frozen clock: every enqueue in a test stamps the same instant. */
function fixedNow(): Date {
  return new Date(ENQUEUED_AT);
}

/** Drop a file into the outbox by hand, creating its directory. */
async function writeFixture(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await Bun.write(path, text);
}

/** An entry file's exact bytes, read back off the disk. */
async function readText(path: string): Promise<string> {
  return readFile(path, "utf8");
}

/** The rejection of `promise`, or `null` when it resolves. */
async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return null;
  } catch (error) {
    return error;
  }
}

/** Make opening one entry file fail with EACCES, answering the error it throws. */
function refuseOpen(path: string): Error {
  const denied = Object.assign(new Error("permission denied"), { code: "EACCES" });
  const realOpen = _memoryStoreDeps.open;
  _memoryStoreDeps.open = async (target, flags) => {
    if (target === path) throw denied;
    return realOpen(target, flags);
  };
  return denied;
}

describe("memory outbox: marking entries and bad responses", () => {
  withDepsRestore(_memoryStoreDeps);

  test("AC-1: markUncertain rejects with the open error when an entry file under the id cannot be opened", async () => {
    await withTempDir(async (dir) => {
      const outbox = createMemoryOutbox({ dir: outboxDir(dir), now: fixedNow });
      const entry = await outbox.enqueue(forgetRequest({ clientId: "client-locked" }));
      const denied = refuseOpen(join(outboxDir(dir), `00000001-${entry.clientId}.json`));

      expect(await caught(outbox.markUncertain("client-locked", "delivery unknown: socket closed"))).toBe(denied);
    });
  });

  test("AC-2, AC-3: markRejected rejects malformed content with MEMORY_OUTBOX_INVALID and leaves its bytes", async () => {
    await withTempDir(async (dir) => {
      const outDir = outboxDir(dir);
      const outbox = createMemoryOutbox({ dir: outDir, now: fixedNow });
      const path = join(outDir, "00000002-bad.json");
      const malformed = "{ this is not json";
      await writeFixture(path, malformed);

      const error = await caught(outbox.markRejected("bad", "note kind not available"));

      assertNaxError(error, "markRejected over content that is not an entry");
      expect(error).toMatchObject({ code: "MEMORY_OUTBOX_INVALID", context: { stage: "memory" } });
      // A rewrite would invent content for a file the outbox cannot read as an entry.
      expect(await readText(path)).toBe(malformed);
      expect(existsSync(path)).toBe(true);
    });
  });

  test("AC-4: recordBadResponse rejects with the open error when an entry file under the id cannot be opened", async () => {
    await withTempDir(async (dir) => {
      const outbox = createMemoryOutbox({ dir: outboxDir(dir), now: fixedNow });
      const entry = await outbox.enqueue(forgetRequest({ clientId: "client-locked" }));
      const denied = refuseOpen(join(outboxDir(dir), `00000001-${entry.clientId}.json`));

      expect(await caught(outbox.recordBadResponse("client-locked", "bad gateway"))).toBe(denied);
    });
  });

  test("AC-5: markUncertain for a client id the outbox holds no file for resolves", async () => {
    await withTempDir(async (dir) => {
      const outbox = createMemoryOutbox({ dir: outboxDir(dir), now: fixedNow });
      await outbox.enqueue(forgetRequest({ clientId: "client-a" }));

      await expect(outbox.markUncertain("client-missing", "delivery unknown: socket closed")).resolves.toBeUndefined();
      expect((await outbox.list()).map((entry) => entry.clientId)).toEqual(["client-a"]);
    });
  });

  test("AC-7: recordBadResponse for a client id the outbox holds no file for resolves 0", async () => {
    await withTempDir(async (dir) => {
      const outbox = createMemoryOutbox({ dir: outboxDir(dir), now: fixedNow });
      await outbox.enqueue(forgetRequest({ clientId: "client-a" }));

      expect(await outbox.recordBadResponse("client-missing", "bad gateway")).toBe(0);
      const [untouched] = await outbox.list();
      expect(untouched?.badResponses).toBeUndefined();
    });
  });
});
