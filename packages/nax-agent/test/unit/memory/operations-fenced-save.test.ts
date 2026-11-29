/**
 * `saveMemoryNote` while a sync of this process fences the mirror.
 *
 * A save that joins a sync already holding the mirror is queued without staging: the mirror
 * belongs to that sync, and the entry in the outbox is what makes the write durable. Two
 * failures of that path are pinned here, and neither of them is about the index-overflow guard
 * the deleted `operations-full.test.ts` covered:
 *
 * - the mirror directory can be replaced by a prune's next generation while the save waits for
 *   its turn. The queued entry is the durable fact, so it has to survive into the generation
 *   that follows rather than die with the directory it was written against;
 * - releasing the generation lock can fail *after* the entry is already committed. The save has
 *   committed at that point, so it answers its own result and logs the failure; throwing would
 *   tell the caller a save it will nonetheless receive did not happen.
 *
 * Both are file-level, so the store, the outbox and the lock are real; only the clock, the
 * provider, the logger and the sync claim are seams.
 */
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  createMemoryOutbox,
  createMemoryStore,
  type MemoryNoteWrite,
  type MemoryOutbox,
  type MemorySaveInput,
  type MemorySaveResult,
  type MemoryStore,
  saveMemoryNote,
} from "@nathapp/nax-agent";
import { acquireMirrorDirLock, storeLockTargets } from "#src/memory/mirror-lock";
import { claimSync, releaseSync } from "#src/memory/sync-flight";
import { _lockDeps } from "#src/session-store/session-lock";
import {
  assertDefined,
  type FakeClock,
  type MemoryProviderMock,
  type MockLogger,
  makeFakeClock,
  makeLogger,
  makeMemoryProvider,
  waitForCondition,
  withTempDir,
} from "#test/helpers/index";

/** The instant every test's injected clock reports. */
const STAMP = "2026-11-09T07:45:00.000Z";
/** The label every save in these tests is made under. */
const SOURCE = "nax-chat";
/** The grace a fence waits before the generation lock is released: one clock step past it. */
const FENCE_STEP_MS = 10;
/** How long the fenced save is given to reach its fence before the prune replaces the mirror. */
const FENCE_TIMEOUT_MS = 5000;

/** The write a save carries: the example note from the memory-store design. */
function write(overrides: Partial<MemoryNoteWrite> = {}): MemoryNoteWrite {
  return {
    slug: "replay-budget",
    type: "project",
    scope: "project",
    description: "replay budget stays 2,048 MiB",
    body: "The replay budget stays 2,048 MiB.",
    ...overrides,
  };
}

/** The pieces one save runs against, all pointed at `<dir>/projects/project`. */
interface Harness {
  readonly store: MemoryStore;
  readonly outbox: MemoryOutbox;
  readonly provider: MemoryProviderMock;
  readonly logger: MockLogger;
  readonly clock: FakeClock;
  /** The save's input: this harness's pieces, plus any per-test override. */
  save(overrides?: Partial<MemorySaveInput>): Promise<MemorySaveResult>;
}

function harness(dir: string): Harness {
  const logger = makeLogger();
  const clock = makeFakeClock();
  const store = createMemoryStore({ projectDir: join(dir, "projects", "project"), logger });
  const outbox = createMemoryOutbox({ dir: store.paths.outboxDir, now: () => new Date(STAMP) });
  const provider = makeMemoryProvider();
  return {
    store,
    outbox,
    provider,
    logger,
    clock,
    save: (overrides = {}) =>
      saveMemoryNote({
        store,
        outbox,
        provider,
        logger,
        now: () => new Date(STAMP),
        timers: clock,
        write: write(),
        writeMode: "direct",
        source: SOURCE,
        ...overrides,
      }),
  };
}

describe("saveMemoryNote fenced by a sync of this process", () => {
  test("a fenced save during prune survives in the next mirror generation", async () => {
    await withTempDir(async (dir) => {
      const h = harness(dir);
      const projectDir = h.store.paths.projectDir;
      const userDir = join(dir, "user");
      const coordinationDir = join(dir, "lock-state");
      const store = createMemoryStore({ projectDir, userDir, coordinationDir, logger: h.logger });
      // The prune: it holds the mirror's own generation lock, so the save below has to fence.
      const release = await acquireMirrorDirLock({ dir: projectDir, coordinationDir, logger: h.logger });
      assertDefined(release, "prune lock");
      expect(existsSync(join(coordinationDir, ".project.generation.lock"))).toBe(true);
      const userLock = storeLockTargets(store).find((target) => target.dir.endsWith("/user"))?.path;
      assertDefined(userLock, "canonical user lock");
      claimSync(userLock);
      let finished = false;
      const save = h.save({ store }).finally(() => {
        finished = true;
      });
      try {
        // The save has reached its fence: it is waiting on the generation lock to be free.
        await waitForCondition(() => h.clock.pending() > 0 || finished, FENCE_TIMEOUT_MS);
        // The prune replaces the whole mirror directory while that save waits.
        await rename(projectDir, join(dir, "detached"));
        await rm(join(dir, "detached"), { recursive: true });
      } finally {
        await release();
        await h.clock.advance(FENCE_STEP_MS);
        releaseSync(userLock);
      }
      await save;
      // The queued entry is the durable fact, so it survives the generation it was staged against.
      expect((await h.outbox.list()).map((entry) => entry.slug)).toEqual([write().slug]);
    });
  });

  test("a fenced save returns its committed result despite release failure", async () => {
    await withTempDir(async (dir) => {
      const h = harness(dir);
      const [target] = storeLockTargets(h.store);
      assertDefined(target, "project lock");
      claimSync(target.path);
      const remove = _lockDeps.remove;
      _lockDeps.remove = (path, options) => {
        if (String(path).endsWith(".generation.lock")) throw new Error("cannot release generation");
        return remove(path, options);
      };
      try {
        // The enqueue committed before the release failed, so the caller gets the save's answer.
        expect((await h.save()).delivered).toBe(false);
        expect(await h.outbox.list()).toHaveLength(1);
        expect(h.logger.warn).toHaveBeenCalled();
      } finally {
        _lockDeps.remove = remove;
        releaseSync(target.path);
      }
    });
  });
});
