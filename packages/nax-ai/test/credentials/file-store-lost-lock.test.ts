import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LockOptions } from "proper-lockfile";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFileCredentialStore } from "../../src/credentials/file-store.ts";
import type { StoredCredential } from "../../src/types.ts";

/**
 * A lost credential lock is ordinary cross-process behaviour, not a bug in the
 * caller: proper-lockfile reports it through `onCompromised`, whose default
 * throws — crashing the process — and whose `release()` then rejects `ERELEASED`.
 *
 * The mock captures the `onCompromised` callback and lets a test call it the
 * way proper-lockfile's staleness timer would. The `<path>.lock` directory is
 * removed first, because a real compromise means the directory is no longer
 * ours: calling the option alone would leave the directory, and the second
 * lock would just time out on it.
 */
const io = vi.hoisted(() => ({
  calls: 0,
  compromised: new Map<number, (error: Error) => void>(),
  /** Called as lock() is entered, after onCompromised has been captured. */
  onLock: undefined as ((options: LockOptions | undefined) => void) | undefined,
  /** Called after the real lock has been acquired, before its release is handed back. */
  afterLock: undefined as ((call: number, file: string) => void) | undefined,
  /** When set for a call, lock() returns this release instead of taking the real lock. */
  release: undefined as ((call: number) => (() => Promise<void>) | undefined) | undefined,
}));

vi.mock("proper-lockfile", async (importOriginal) => {
  const actual = await importOriginal<typeof import("proper-lockfile")>();
  return {
    default: {
      lock: async (file: string, options?: LockOptions) => {
        const call = io.calls;
        io.calls += 1;
        const compromised = options?.onCompromised;
        if (compromised !== undefined) io.compromised.set(call, compromised);
        io.onLock?.(options);
        const override = io.release?.(call);
        if (override !== undefined) return override;
        const release = await actual.lock(file, options);
        io.afterLock?.(call, file);
        return release;
      },
      unlock: actual.unlock,
      check: actual.check,
    },
  };
});

const GIVEN_KEY = "given-secret-1";
const NEXT_KEY = "returned-secret-2";
const OTHER_KEY = "other-secret-3";
const DEEPSEEK_KEY = "deepseek-secret-4";
const MUTATED_KEY = "mutated-secret-5";

const GIVEN: StoredCredential = { kind: "api-key", key: GIVEN_KEY };
const NEXT: StoredCredential = { kind: "api-key", key: NEXT_KEY };
const OTHER: StoredCredential = { kind: "api-key", key: OTHER_KEY };
const DEEPSEEK: StoredCredential = { kind: "api-key", key: DEEPSEEK_KEY };
const MUTATED: StoredCredential = { kind: "api-key", key: MUTATED_KEY };

const TIMED_OUT = "Timed out waiting for the credential file lock";

type CodedError = Error & { readonly code?: string; readonly cause?: unknown };

const dirs: string[] = [];

beforeEach(() => {
  io.calls = 0;
  io.compromised.clear();
  io.onLock = undefined;
  io.afterLock = undefined;
  io.release = undefined;
});

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "nax-ai-lost-lock-"));
  dirs.push(dir);
  return join(dir, "credentials.json");
}

function seed(path: string, credentials: Record<string, StoredCredential>): void {
  writeFileSync(path, JSON.stringify({ version: 1, credentials }, null, 2), "utf8");
}

function credentialsOnDisk(path: string): Record<string, StoredCredential> {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { credentials: Record<string, StoredCredential> };
  return parsed.credentials;
}

/** Writes the file as another process would, keeping every other entry. */
function writeAsOtherWriter(path: string, providerId: string, credential: StoredCredential): void {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as {
    version: number;
    credentials: Record<string, StoredCredential>;
  };
  const shape = {
    ...parsed,
    credentials: { ...parsed.credentials, [providerId]: credential },
  };
  writeFileSync(path, JSON.stringify(shape, null, 2), "utf8");
}

function loseLock(path: string, call: number): void {
  rmSync(`${path}.lock`, { recursive: true, force: true });
  const compromised = io.compromised.get(call);
  if (compromised === undefined) {
    throw new Error(`proper-lockfile received no onCompromised option for lock call ${call}`);
  }
  compromised(new Error("lock compromised in test"));
}

function barrier(): { promise: Promise<void>; resolve: () => void } {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, resolve: release };
}

async function rejection(promise: Promise<unknown>): Promise<CodedError> {
  try {
    await promise;
  } catch (error) {
    return error as CodedError;
  }
  throw new Error("expected the call to reject, but it resolved");
}

async function settleQuietly(promise: Promise<unknown>): Promise<void> {
  await promise.catch(() => {});
}

function codeOf(value: unknown): string | undefined {
  if (typeof value === "object" && value !== null && "code" in value) {
    const code = (value as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function mutateInPlace(current: StoredCredential | undefined): StoredCredential | undefined {
  if (current?.kind === "api-key") Object.assign(current, { key: MUTATED_KEY });
  return current;
}

function rejectingRelease(error: Error): () => Promise<void> {
  return async () => {
    throw error;
  };
}

describe("createFileCredentialStore on a lost lock", () => {
  it("returns without throwing when proper-lockfile reports the lock lost during the callback", async () => {
    const path = tempPath();
    seed(path, { openai: GIVEN });
    const store = createFileCredentialStore({ path });
    let returned: unknown = "not called";
    const result = await store.modify("openai", async () => {
      const compromised = io.compromised.get(0);
      if (compromised === undefined) throw new Error("proper-lockfile received no onCompromised option");
      rmSync(`${path}.lock`, { recursive: true, force: true });
      returned = compromised(new Error("lock compromised in test"));
      return NEXT;
    });
    expect(returned).toBeUndefined();
    expect(result).toEqual(NEXT);
  });

  it("saves the new credential under a fresh deadline after the lock is lost", async () => {
    const path = tempPath();
    seed(path, { openai: GIVEN });
    // The callback outlives lockTimeoutMs; the second acquisition must get its
    // own deadline rather than the first one already spent.
    const store = createFileCredentialStore({ path, lockTimeoutMs: 25 });
    const result = await store.modify("openai", async () => {
      loseLock(path, 0);
      await new Promise((resolve) => setTimeout(resolve, 60));
      return NEXT;
    });
    expect(result).toEqual(NEXT);
    expect(await store.read("openai")).toEqual(NEXT);
  });

  it("calls the callback exactly once after the lock is lost", async () => {
    const path = tempPath();
    seed(path, { openai: GIVEN });
    const store = createFileCredentialStore({ path });
    let calls = 0;
    const result = await store.modify("openai", async () => {
      calls += 1;
      loseLock(path, 0);
      return NEXT;
    });
    expect(calls).toBe(1);
    expect(result).toEqual(NEXT);
  });

  it("keeps another provider's entry written while the lock was lost", async () => {
    const path = tempPath();
    seed(path, { openai: GIVEN });
    const store = createFileCredentialStore({ path });
    const result = await store.modify("openai", async () => {
      loseLock(path, 0);
      writeAsOtherWriter(path, "deepseek", DEEPSEEK);
      return NEXT;
    });
    expect(result).toEqual(NEXT);
    const credentials = credentialsOnDisk(path);
    expect(credentials.openai).toEqual(NEXT);
    expect(credentials.deepseek).toEqual(DEEPSEEK);
  });

  it("rejects with lock-lost when another writer replaced the entry", async () => {
    const path = tempPath();
    seed(path, { openai: GIVEN });
    const store = createFileCredentialStore({ path });
    const error = await rejection(
      store.modify("openai", async () => {
        loseLock(path, 0);
        writeAsOtherWriter(path, "openai", OTHER);
        return NEXT;
      }),
    );
    expect(error.name).toBe("CredentialStoreError");
    expect(error.code).toBe("lock-lost");
    expect(await store.read("openai")).toEqual(OTHER);
  });

  it("names the file and provider but no credential value in the lock-lost message", async () => {
    const path = tempPath();
    seed(path, { openai: GIVEN });
    const store = createFileCredentialStore({ path });
    const error = await rejection(
      store.modify("openai", async () => {
        loseLock(path, 0);
        writeAsOtherWriter(path, "openai", OTHER);
        return NEXT;
      }),
    );
    expect(error.message).toContain(path);
    expect(error.message).toContain("openai");
    for (const secret of [GIVEN_KEY, NEXT_KEY, OTHER_KEY]) {
      expect(error.message).not.toContain(secret);
    }
  });

  it("resolves with the callback's value when the lost-lock result equals the original", async () => {
    const path = tempPath();
    seed(path, { openai: GIVEN });
    const store = createFileCredentialStore({ path });
    const result = await store.modify("openai", async () => {
      loseLock(path, 0);
      writeAsOtherWriter(path, "openai", OTHER);
      return { kind: "api-key", key: GIVEN_KEY };
    });
    expect(result).toEqual(GIVEN);
  });

  it("leaves the other writer's entry in place when the lost-lock result equals the original", async () => {
    const path = tempPath();
    seed(path, { openai: GIVEN });
    const store = createFileCredentialStore({ path });
    await store.modify("openai", async () => {
      loseLock(path, 0);
      writeAsOtherWriter(path, "openai", OTHER);
      return { kind: "api-key", key: GIVEN_KEY };
    });
    expect(credentialsOnDisk(path).openai).toEqual(OTHER);
  });

  it("rejects with lock-lost when the second lock is also lost", async () => {
    const path = tempPath();
    seed(path, { openai: GIVEN });
    io.afterLock = (call, file) => {
      if (call === 1) loseLock(file, 1);
    };
    const store = createFileCredentialStore({ path });
    const error = await rejection(
      store.modify("openai", async () => {
        loseLock(path, 0);
        return NEXT;
      }),
    );
    expect(error.name).toBe("CredentialStoreError");
    expect(error.code).toBe("lock-lost");
  });

  it("leaves the file unchanged when the second lock is also lost", async () => {
    const path = tempPath();
    seed(path, { openai: GIVEN });
    const bytes = readFileSync(path);
    io.afterLock = (call, file) => {
      if (call === 1) loseLock(file, 1);
    };
    const store = createFileCredentialStore({ path });
    const error = await rejection(
      store.modify("openai", async () => {
        loseLock(path, 0);
        return NEXT;
      }),
    );
    expect(error.code).toBe("lock-lost");
    expect(readFileSync(path).equals(bytes)).toBe(true);
  });

  it("rejects with lock-timeout when another holder keeps the second lock past the deadline", async () => {
    const path = tempPath();
    seed(path, { openai: GIVEN });
    const holder = createFileCredentialStore({ path, lockTimeoutMs: 2000 });
    const entered = barrier();
    const release = barrier();
    let holding: Promise<unknown> | undefined;
    const store = createFileCredentialStore({ path, lockTimeoutMs: 30 });
    let error: CodedError | undefined;
    try {
      error = await rejection(
        store.modify("openai", async () => {
          loseLock(path, 0);
          holding = holder.modify("anthropic", async () => {
            entered.resolve();
            await release.promise;
            return DEEPSEEK;
          });
          await entered.promise;
          return NEXT;
        }),
      );
    } finally {
      release.resolve();
      if (holding !== undefined) await settleQuietly(holding);
    }
    expect(error?.name).toBe("CredentialStoreError");
    expect(error?.code).toBe("lock-timeout");
  });

  it("leaves the file unchanged when the second lock times out", async () => {
    const path = tempPath();
    seed(path, { openai: GIVEN });
    const bytes = readFileSync(path);
    const holder = createFileCredentialStore({ path, lockTimeoutMs: 2000 });
    const entered = barrier();
    const release = barrier();
    let holding: Promise<unknown> | undefined;
    const store = createFileCredentialStore({ path, lockTimeoutMs: 30 });
    try {
      const error = await rejection(
        store.modify("openai", async () => {
          loseLock(path, 0);
          holding = holder.modify("anthropic", async () => {
            entered.resolve();
            await release.promise;
            return DEEPSEEK;
          });
          await entered.promise;
          return NEXT;
        }),
      );
      expect(error.code).toBe("lock-timeout");
      expect(readFileSync(path).equals(bytes)).toBe(true);
    } finally {
      release.resolve();
      if (holding !== undefined) await settleQuietly(holding);
    }
  });

  it("resolves when the callback mutates its argument in place and the lock is lost", async () => {
    const path = tempPath();
    seed(path, { openai: GIVEN });
    const store = createFileCredentialStore({ path });
    const result = await store.modify("openai", async (current) => {
      const next = mutateInPlace(current);
      loseLock(path, 0);
      return next;
    });
    expect(result).toEqual(MUTATED);
  });

  it("stores the in-place changed credential when the lock is lost", async () => {
    const path = tempPath();
    seed(path, { openai: GIVEN });
    const store = createFileCredentialStore({ path });
    await store.modify("openai", async (current) => {
      const next = mutateInPlace(current);
      loseLock(path, 0);
      return next;
    });
    expect(await store.read("openai")).toEqual(MUTATED);
  });

  it("removes the credential when delete loses its lock before the write", async () => {
    const path = tempPath();
    seed(path, { openai: GIVEN, anthropic: DEEPSEEK });
    io.afterLock = (call, file) => {
      if (call === 0) loseLock(file, 0);
    };
    const store = createFileCredentialStore({ path });
    await expect(store.delete("openai")).resolves.toBeUndefined();
    expect(await store.read("openai")).toBeUndefined();
    expect(await store.read("anthropic")).toEqual(DEEPSEEK);
  });

  it("ignores an ERELEASED release rejection after a successful write", async () => {
    const path = tempPath();
    seed(path, { openai: GIVEN });
    const releaseError = Object.assign(new Error("lock is already released"), { code: "ERELEASED" });
    io.release = (call) => (call === 0 ? rejectingRelease(releaseError) : undefined);
    const store = createFileCredentialStore({ path });
    await expect(store.modify("openai", async () => NEXT)).resolves.toEqual(NEXT);
    expect(await store.read("openai")).toEqual(NEXT);
  });

  it("ignores an ECOMPROMISED release rejection after a successful write", async () => {
    const path = tempPath();
    seed(path, { openai: GIVEN });
    const releaseError = Object.assign(new Error("lock was compromised"), { code: "ECOMPROMISED" });
    io.release = (call) => (call === 0 ? rejectingRelease(releaseError) : undefined);
    const store = createFileCredentialStore({ path });
    await expect(store.modify("openai", async () => NEXT)).resolves.toEqual(NEXT);
    expect(await store.read("openai")).toEqual(NEXT);
  });

  it("propagates a release failure that is not ERELEASED or ECOMPROMISED", async () => {
    const path = tempPath();
    seed(path, { openai: GIVEN });
    const releaseError = Object.assign(new Error("permission denied"), { code: "EACCES" });
    io.release = (call) => (call === 0 ? rejectingRelease(releaseError) : undefined);
    const store = createFileCredentialStore({ path });
    const error = await rejection(store.modify("openai", async () => NEXT));
    expect(error).toBe(releaseError);
    expect(codeOf(error)).toBe("EACCES");
  });

  it("propagates the callback's error when the lock was lost", async () => {
    const path = tempPath();
    seed(path, { openai: GIVEN });
    const store = createFileCredentialStore({ path });
    const error = await rejection(
      store.modify("openai", async () => {
        loseLock(path, 0);
        throw new Error("refresh refused");
      }),
    );
    expect(error.message).toBe("refresh refused");
  });
});

describe("createFileCredentialStore lost lock for a provider named after an inherited property", () => {
  // The reconciliation lookup is the third own-property read. A bare lookup
  // finds Object.prototype's `constructor` on a map that has no such provider,
  // compares that function against the absent copy `fn` was given, and reports
  // a change no other writer made — so a lost-lock save of this provider could
  // never reconcile. `__proto__` is the same lookup with a prototype-shaped key.
  it.each(["constructor", "toString", "__proto__"])(
    "reconciles a lost lock for %s instead of reading an inherited member",
    async (providerId) => {
      const path = tempPath();
      seed(path, {});
      const store = createFileCredentialStore({ path });
      let seen: (StoredCredential | undefined) | "not called" = "not called";
      const result = await store.modify(providerId, async (current) => {
        seen = current;
        loseLock(path, 0);
        return NEXT;
      });
      expect(seen).toBeUndefined();
      expect(result).toEqual(NEXT);
      expect(credentialsOnDisk(path)[providerId]).toEqual(NEXT);
    },
  );
});

describe("createFileCredentialStore typed store errors", () => {
  it("rejects with lock-timeout when another holder keeps the lock past the deadline", async () => {
    const path = tempPath();
    seed(path, { openai: GIVEN });
    const holder = createFileCredentialStore({ path, lockTimeoutMs: 2000 });
    const entered = barrier();
    const release = barrier();
    const holding = holder.modify("anthropic", async () => {
      entered.resolve();
      await release.promise;
      return DEEPSEEK;
    });
    let error: CodedError | undefined;
    try {
      await entered.promise;
      error = await rejection(
        createFileCredentialStore({ path, lockTimeoutMs: 20 }).modify("openai", async () => NEXT),
      );
    } finally {
      release.resolve();
      await settleQuietly(holding);
    }
    expect(error?.name).toBe("CredentialStoreError");
    expect(error?.code).toBe("lock-timeout");
    expect(error?.message.startsWith(TIMED_OUT)).toBe(true);
  });

  it("preserves the ELOCKED error as the cause of a lock-timeout error", async () => {
    const path = tempPath();
    seed(path, { openai: GIVEN });
    const holder = createFileCredentialStore({ path, lockTimeoutMs: 2000 });
    const entered = barrier();
    const release = barrier();
    const holding = holder.modify("anthropic", async () => {
      entered.resolve();
      await release.promise;
      return DEEPSEEK;
    });
    let error: CodedError | undefined;
    try {
      await entered.promise;
      error = await rejection(
        createFileCredentialStore({ path, lockTimeoutMs: 20 }).modify("openai", async () => NEXT),
      );
    } finally {
      release.resolve();
      await settleQuietly(holding);
    }
    expect(error?.name).toBe("CredentialStoreError");
    expect(codeOf(error?.cause)).toBe("ELOCKED");
  });

  it("rejects with an unreadable CredentialStoreError on a file that is not JSON", async () => {
    const path = tempPath();
    writeFileSync(path, "{ not json", "utf8");
    const error = await rejection(createFileCredentialStore({ path }).read("openai"));
    expect(error.name).toBe("CredentialStoreError");
    expect(error.code).toBe("unreadable");
  });

  it("rejects with an unreadable CredentialStoreError when credentials is an array", async () => {
    const path = tempPath();
    writeFileSync(path, JSON.stringify({ version: 1, credentials: [] }), "utf8");
    const error = await rejection(createFileCredentialStore({ path }).read("openai"));
    expect(error.name).toBe("CredentialStoreError");
    expect(error.code).toBe("unreadable");
  });

  it("rejects with an unreadable CredentialStoreError when the version is 2", async () => {
    const path = tempPath();
    writeFileSync(path, JSON.stringify({ version: 2, credentials: { openai: GIVEN } }), "utf8");
    const error = await rejection(createFileCredentialStore({ path }).read("openai"));
    expect(error.name).toBe("CredentialStoreError");
    expect(error.code).toBe("unreadable");
  });

  it("exposes the CredentialStoreError contract from credentials/errors.ts", async () => {
    const { CredentialStoreError } = await import("../../src/credentials/errors.ts");
    const cause = new Error("cause");
    const error = new CredentialStoreError("lock-lost", "message", { cause });
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("CredentialStoreError");
    expect(error.code).toBe("lock-lost");
    expect(error.message).toBe("message");
    expect(error.cause).toBe(cause);
  });
});
