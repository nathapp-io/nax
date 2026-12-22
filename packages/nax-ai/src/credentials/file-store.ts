/**
 * A file-backed CredentialStore whose modify() holds a cross-process lock.
 *
 * pi-ai serialises credential writes within a process. It cannot serialise
 * across them, so two `nax` invocations refreshing the same OAuth token race:
 * both read the old token, both refresh, and the second write discards the
 * first. The refresh that lost is not recoverable — the provider has already
 * rotated it — so the user is logged out. Holding a lock across the whole
 * read-modify-write is the only fix, which is why CredentialStore exposes
 * modify() rather than a bare write.
 *
 * The lock comes from proper-lockfile rather than a hand-rolled one: the hard
 * part is not taking a lock but releasing one whose owner died, and getting
 * staleness wrong turns a crash into a permanent lockout.
 */

import { randomUUID } from "node:crypto";
import { chmod, link, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import lockfile from "proper-lockfile";
import type { CredentialStore, ProviderId, StoredCredential } from "../types.ts";
import { CredentialStoreError } from "./errors.ts";

/** Owner-only, on both the file and the directory holding it. */
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

/**
 * How long a held lock may go unrefreshed before another process may break it.
 * proper-lockfile refreshes the lock's mtime while the holder lives, so this
 * bounds how long a crashed holder blocks everyone else.
 */
const STALE_MS = 10_000;

/** How long to wait for a lock another process is legitimately holding. */
const DEFAULT_LOCK_TIMEOUT_MS = 5_000;

/**
 * Acquisition backoff. The first retry comes quickly, because most contention
 * is a write that finishes almost at once; the growth keeps a long-lived holder
 * from being polled hundreds of times.
 */
const ACQUIRE_BACKOFF_START_MS = 20;
const ACQUIRE_BACKOFF_FACTOR = 1.6;

export interface FileCredentialStoreOptions {
  /** Absolute path to the credential file. Created on first write. */
  readonly path: string;
  /** How long to wait for a contended lock before giving up. */
  readonly lockTimeoutMs?: number;
}

/** What is on disk. Versioned so a later shape change can be detected. */
interface FileShape {
  readonly version: 1;
  readonly credentials: Readonly<Record<string, StoredCredential>>;
}

const EMPTY: FileShape = { version: 1, credentials: {} };

/**
 * Parsing deliberately does not fall back to an empty store. A file that
 * cannot be read is far more likely to be a bug, a partial restore or the
 * wrong path than a file that should be discarded — and discarding it would
 * silently log the user out of every provider at once.
 *
 * Two shapes are refused. A `credentials` value that is not an object (null, an
 * array, a string) cannot be a credential map, and a `version` other than 1 is a
 * layout this build does not understand. Writing either back as version 1 would
 * destroy it: an array would be re-keyed by index, and a later version would be
 * silently downgraded. Refusing costs one clear error; overwriting costs the
 * user every credential in the file.
 *
 * The cause is not attached: a JSON parse error quotes the text it failed on,
 * which here is the credential file. Neither message quotes the file, so no
 * stored key reaches a log or a terminal.
 */
async function readShape(path: string): Promise<FileShape> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return EMPTY;
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CredentialStoreError(
      "unreadable",
      `The credential file at ${path} could not be parsed. Refusing to overwrite it.`,
    );
  }

  if (!isRecord(parsed) || !isRecord(parsed.credentials)) {
    throw new CredentialStoreError(
      "unreadable",
      `The credential file at ${path} could not be parsed as a credential store. Refusing to overwrite it.`,
    );
  }
  if (parsed.version !== 1) {
    throw new CredentialStoreError(
      "unreadable",
      `The credential file at ${path} is not a version 1 credential store. Refusing to overwrite it.`,
    );
  }
  // The entries themselves are not validated: a store that cannot read back one
  // provider's credential is a different failure, and this gate is about the
  // file's shape.
  return { version: 1, credentials: parsed.credentials as Readonly<Record<string, StoredCredential>> };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * One provider's entry, and only its own: an absent provider is absent.
 *
 * ProviderId is an unrestricted string and a credential map parsed from JSON
 * inherits Object.prototype, so a bare `credentials[id]` answers "constructor",
 * "toString" or "__proto__" with an inherited member instead. That is not a
 * credential: `fn` would be handed a function, `structuredClone` would throw
 * DataCloneError on it, and the provider could never be stored — or, in the
 * lost-lock comparison, an inherited function would look like another writer's
 * change. Every lookup of a provider's entry goes through here.
 */
function readCredential(
  credentials: Readonly<Record<string, StoredCredential>>,
  providerId: ProviderId,
): StoredCredential | undefined {
  return Object.hasOwn(credentials, providerId) ? credentials[providerId] : undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** How a staged write may publish, and when it must not. */
interface StageOptions {
  /** Publish by link, never replacing a file that already exists. */
  readonly createOnly?: boolean;
  /**
   * Whether the caller's lock has been reported lost. Staging takes two awaits
   * and the lock can be reported lost during either, leaving another writer
   * free to take it and save credentials this write has not read; so ownership
   * is asked again immediately before the snapshot is published, not once when
   * the write starts.
   */
  readonly isLockLost?: () => boolean;
}

/**
 * Write through a temporary file in the same directory, then rename. rename is
 * atomic within a filesystem, so a reader never observes a half-written file
 * and a crash mid-write leaves the previous credentials intact. That is what
 * lets read() skip the lock entirely.
 *
 * Answers false when `isLockLost` reported a loss at the publish point and the
 * write was abandoned: the snapshot is then not renamed over whatever another
 * writer has saved since, and the temporary file is removed by the `finally`.
 */
async function writeShape(path: string, shape: FileShape, options: StageOptions = {}): Promise<boolean> {
  const temp = join(dirname(path), `.${process.pid}-${randomUUID()}.tmp`);
  try {
    await writeFile(temp, `${JSON.stringify(shape, null, 2)}\n`, { encoding: "utf8", mode: FILE_MODE, flag: "wx" });
    // writeFile's mode applies only when it creates the file, and rename
    // preserves the source's mode, so set it explicitly.
    await chmod(temp, FILE_MODE);
    if (options.createOnly === true) {
      // Publish complete JSON without replacing a concurrent initializer or
      // writer. Opening the destination with wx would expose partial JSON.
      try {
        await link(temp, path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      return true;
    }
    if (options.isLockLost?.() === true) return false;
    await rename(temp, path);
    return true;
  } finally {
    await unlink(temp).catch(() => {});
  }
}

/**
 * Releases a lock nobody was handed, without letting the cleanup decide what
 * the caller sees. The caller has already been answered — with a timeout — so
 * a slow release must not delay that answer and a failing one must not replace
 * it with an error about a lock the caller never held.
 */
function releaseQuietly(release: () => Promise<void>): void {
  release().catch(() => {});
}

/**
 * A copy of one provider's entry, taken before the callback runs. The callback
 * receives the live entry and may change it in place, so comparing against the
 * entry it was handed would mistake its own mutation for another writer's.
 */
function copyCredential(credential: StoredCredential | undefined): StoredCredential | undefined {
  return credential === undefined ? undefined : structuredClone(credential);
}

/** Replaces one provider's entry, or removes it when `next` is undefined. */
function withCredential(shape: FileShape, providerId: ProviderId, next: StoredCredential | undefined): FileShape {
  const credentials =
    next === undefined
      ? Object.fromEntries(Object.entries(shape.credentials).filter(([id]) => id !== providerId))
      : { ...shape.credentials, [providerId]: next };
  return { ...shape, credentials };
}

/** The file and provider, never a credential value. */
function lockLostError(path: string, providerId: ProviderId): CredentialStoreError {
  return new CredentialStoreError(
    "lock-lost",
    `The lock for the credential file at ${path} was lost before ${providerId} could be written.`,
  );
}

/** A lock this store holds, and whether proper-lockfile has reported it lost. */
interface HeldLock {
  readonly release: () => Promise<void>;
  readonly isLost: () => boolean;
}

export function createFileCredentialStore(options: FileCredentialStoreOptions): CredentialStore {
  const { path } = options;
  const lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;

  /** proper-lockfile locks an existing path, so the file must be there first. */
  async function ensureFile(): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: DIR_MODE });
    // No lock is held here, so there is no ownership to lose; link-based
    // creation keeps a concurrent initializer's file anyway.
    await writeShape(path, EMPTY, { createOnly: true });
  }

  /** What one bounded lock() call came to. */
  type Attempt =
    | { readonly kind: "acquired"; readonly lock: HeldLock }
    | { readonly kind: "held"; readonly error: unknown }
    | { readonly kind: "deadline" };

  /**
   * One lock() call, raced against the time left before the deadline.
   *
   * The attempt itself is filesystem I/O and can settle long after the budget
   * has gone: probed with a 20 ms budget, lock() answered at 67 ms. Awaiting it
   * reports the timeout whenever that call happens to finish, so the wait is
   * bounded by a timer instead.
   *
   * An attempt abandoned this way is not cancelled — lock() keeps running — so
   * whatever it wins afterwards is released at once. Nobody was handed it, and
   * keeping it would block every writer until it went stale. Its late rejection
   * is swallowed for the same reason: the caller has already been answered.
   */
  function attemptLock(remainingMs: number): Promise<Attempt> {
    let lost = false;
    const pending = lockfile.lock(path, {
      realpath: false,
      stale: STALE_MS,
      retries: 0,
      // proper-lockfile's default throws here, which kills the process. Record
      // the loss instead: modify decides whether it can still reconcile.
      onCompromised: () => {
        lost = true;
      },
    });
    return new Promise<Attempt>((resolve) => {
      const timer = setTimeout(() => {
        pending.then(releaseQuietly, () => {});
        resolve({ kind: "deadline" });
      }, remainingMs);

      pending.then(
        (release) => {
          clearTimeout(timer);
          resolve({ kind: "acquired", lock: { release, isLost: () => lost } });
        },
        (error: unknown) => {
          clearTimeout(timer);
          resolve({ kind: "held", error });
        },
      );
    });
  }

  /**
   * One deadline for the whole acquisition, not a per-attempt maximum.
   *
   * proper-lockfile's own retry loop multiplies a capped backoff by its retry
   * count, so `lockTimeoutMs` used to bound each wait instead of the total: a
   * caller asking for 200 ms could wait over a second, and a lock released
   * after the deadline could still be taken. Here each attempt is a single
   * non-retrying lock() call bounded by the time left, and the deadline is
   * checked before each attempt, after each sleep, and once more when an
   * attempt succeeds — the last one because lock() can answer just past the
   * deadline on a busy event loop that delayed the timer.
   */
  async function acquire(): Promise<HeldLock> {
    const deadline = Date.now() + lockTimeoutMs;
    let backoff = ACQUIRE_BACKOFF_START_MS;
    let lastError: unknown;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw lockTimeout(lastError);

      const attempt = await attemptLock(remaining);
      if (attempt.kind === "deadline") throw lockTimeout(lastError);

      if (attempt.kind === "acquired") {
        // A lock that arrives after the deadline is not one this caller asked
        // to wait for, and the caller's callback must not run under it. It is
        // released rather than kept, so a late acquisition does not leave the
        // file locked for everyone else. The release is not awaited for the
        // same reason the abandoned attempt's is not: it is cleanup, and the
        // caller's answer is already overdue.
        if (Date.now() < deadline) return attempt.lock;
        releaseQuietly(attempt.lock.release);
        throw lockTimeout(lastError);
      }

      if ((attempt.error as NodeJS.ErrnoException).code !== "ELOCKED") throw attempt.error;
      lastError = attempt.error;
      const left = deadline - Date.now();
      if (left <= 0) throw lockTimeout(lastError);
      await sleep(Math.min(backoff, left));
      backoff *= ACQUIRE_BACKOFF_FACTOR;
    }
  }

  function lockTimeout(cause: unknown): CredentialStoreError {
    return new CredentialStoreError(
      "lock-timeout",
      `Timed out waiting for the credential file lock at ${path}. Another process is holding it.`,
      { cause },
    );
  }

  /**
   * Releases a held lock, skipping the call entirely once proper-lockfile has
   * reported the lock lost: the lock is no longer ours, and releasing it could
   * delete the lock another process has since taken. A release that still
   * answers `ERELEASED` or `ECOMPROMISED` is ignored for the same reason; any
   * other failure is the caller's business.
   */
  async function releaseLock(lock: HeldLock): Promise<void> {
    if (lock.isLost()) return;
    try {
      await lock.release();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ERELEASED" || code === "ECOMPROMISED") return;
      throw error;
    }
  }

  async function withLock<T>(fn: (lock: HeldLock) => Promise<T>): Promise<T> {
    await ensureFile();
    const lock = await acquire();
    try {
      return await fn(lock);
    } finally {
      await releaseLock(lock);
    }
  }

  /**
   * The second half of a lost-lock modify. The first lock was lost while the
   * callback ran, so this takes a fresh one, re-reads the file and only writes
   * if the provider's entry is still what the callback was given: entries for
   * other providers written meanwhile are kept. If this provider's entry also
   * changed, writing would discard another writer's value, so it refuses.
   */
  async function writeAfterLostLock(
    providerId: ProviderId,
    original: StoredCredential | undefined,
    next: StoredCredential | undefined,
  ): Promise<StoredCredential | undefined> {
    const lock = await acquire();
    try {
      const latest = await readShape(path);
      if (!isDeepStrictEqual(readCredential(latest.credentials, providerId), original)) {
        throw lockLostError(path, providerId);
      }
      if (lock.isLost()) throw lockLostError(path, providerId);
      const published = await writeShape(path, withCredential(latest, providerId, next), {
        isLockLost: () => lock.isLost(),
      });
      // The second lock went while this snapshot was staged: the file may
      // already hold another writer's credentials, so the abandoned write is
      // reported as the loss it is rather than reconciled a third time.
      if (!published) throw lockLostError(path, providerId);
      return next;
    } finally {
      await releaseLock(lock);
    }
  }

  return {
    // Unlocked on purpose: writeShape renames into place, so a concurrent
    // write is either wholly visible or not visible at all. Taking the lock
    // here would make every read create the file and contend with refreshes.
    async read(providerId: ProviderId): Promise<StoredCredential | undefined> {
      return readCredential((await readShape(path)).credentials, providerId);
    },

    async modify(
      providerId: ProviderId,
      fn: (current: StoredCredential | undefined) => Promise<StoredCredential | undefined>,
    ): Promise<StoredCredential | undefined> {
      return withLock(async (lock) => {
        const shape = await readShape(path);
        // Copied before fn so an in-place change by fn is not mistaken for
        // another writer's change if the lock turns out to have been lost.
        const current = readCredential(shape.credentials, providerId);
        const original = copyCredential(current);
        const next = await fn(current);
        if (!lock.isLost()) {
          const published = await writeShape(path, withCredential(shape, providerId, next), {
            isLockLost: () => lock.isLost(),
          });
          // Abandoned: the lock went while the snapshot was staged, so the
          // write neither happened nor may be reported as having happened.
          if (published) return next;
        }
        // A lost lock with nothing to save needs no second acquisition. `fn`
        // is never called again: it may have spent a single-use refresh token.
        if (isDeepStrictEqual(next, original)) return next;
        return writeAfterLostLock(providerId, original, next);
      });
    },

    async delete(providerId: ProviderId): Promise<void> {
      await this.modify(providerId, async () => undefined);
    },
  };
}
