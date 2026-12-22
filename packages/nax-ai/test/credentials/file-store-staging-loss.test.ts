import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LockOptions } from "proper-lockfile";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFileCredentialStore } from "../../src/credentials/file-store.ts";
import type { StoredCredential } from "../../src/types.ts";

/**
 * A replacement snapshot is staged in a temporary file before it is renamed
 * into place, and staging is two awaits: writeFile, then chmod. Ownership
 * checked only when the write starts is stale by the rename, so a lock reported
 * lost during staging lets another writer take the lock, save newer credentials
 * and then watch this writer rename its older snapshot over them — discarding
 * another provider's credential or overwriting a competing refresh.
 *
 * The compromise is reported from inside the staged write: the fs mock runs the
 * hook after writeFile has taken the bytes and before chmod and rename, which
 * is the window the ownership check has to cover. Nothing here depends on
 * timers or on fs timing.
 */
const io = vi.hoisted(() => ({
  calls: 0,
  compromised: new Map<number, (error: Error) => void>(),
  /** Runs after the store has written a staged file, before it is published. */
  afterStaging: undefined as ((data: string) => void) | undefined,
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
        return actual.lock(file, options);
      },
      unlock: actual.unlock,
      check: actual.check,
    },
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    writeFile: async (target: string, data: string, options: { encoding: "utf8"; mode: number; flag: string }) => {
      await actual.writeFile(target, data, options);
      io.afterStaging?.(data);
    },
  };
});

const GIVEN_KEY = "given-secret-1";
const NEXT_KEY = "returned-secret-2";
const OTHER_KEY = "other-secret-3";
const DEEPSEEK_KEY = "deepseek-secret-4";

const GIVEN: StoredCredential = { kind: "api-key", key: GIVEN_KEY };
const NEXT: StoredCredential = { kind: "api-key", key: NEXT_KEY };
const OTHER: StoredCredential = { kind: "api-key", key: OTHER_KEY };
const DEEPSEEK: StoredCredential = { kind: "api-key", key: DEEPSEEK_KEY };

type CodedError = Error & { readonly code?: string };

const dirs: string[] = [];

beforeEach(() => {
  io.calls = 0;
  io.compromised.clear();
  io.afterStaging = undefined;
});

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "nax-ai-staging-loss-"));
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
  const shape = { ...parsed, credentials: { ...parsed.credentials, [providerId]: credential } };
  writeFileSync(path, JSON.stringify(shape, null, 2), "utf8");
}

/** Reports the lock lost the way proper-lockfile's staleness timer would. */
function loseLock(path: string, call: number): void {
  rmSync(`${path}.lock`, { recursive: true, force: true });
  const compromised = io.compromised.get(call);
  if (compromised === undefined) {
    throw new Error(`proper-lockfile received no onCompromised option for lock call ${call}`);
  }
  compromised(new Error("lock compromised during staging"));
}

/**
 * Arranges for the first staged snapshot carrying `key` — the replacement this
 * writer is about to publish — to report `call`'s lock lost and then let a
 * competing writer save `entry` under `providerId`. The hook runs once.
 */
function competeWhileStaged(
  path: string,
  options: {
    readonly stagedKey: string;
    readonly call: number;
    readonly providerId: string;
    readonly entry: StoredCredential;
  },
): void {
  io.afterStaging = (data) => {
    if (!data.includes(options.stagedKey)) return;
    io.afterStaging = undefined;
    loseLock(path, options.call);
    writeAsOtherWriter(path, options.providerId, options.entry);
  };
}

async function rejection(promise: Promise<unknown>): Promise<CodedError> {
  try {
    await promise;
  } catch (error) {
    return error as CodedError;
  }
  throw new Error("expected the call to reject, but it resolved");
}

describe("createFileCredentialStore when the first snapshot loses its lock while staged", () => {
  it("keeps another provider's entry written while the snapshot was staged", async () => {
    const path = tempPath();
    seed(path, { openai: GIVEN });
    competeWhileStaged(path, { stagedKey: NEXT_KEY, call: 0, providerId: "deepseek", entry: DEEPSEEK });
    const store = createFileCredentialStore({ path });
    await expect(store.modify("openai", async () => NEXT)).resolves.toEqual(NEXT);
    const credentials = credentialsOnDisk(path);
    expect(credentials.openai).toEqual(NEXT);
    expect(credentials.deepseek).toEqual(DEEPSEEK);
  });

  it("rejects with lock-lost and keeps a competing writer's entry when the snapshot was staged past a loss", async () => {
    const path = tempPath();
    seed(path, { openai: GIVEN });
    competeWhileStaged(path, { stagedKey: NEXT_KEY, call: 0, providerId: "openai", entry: OTHER });
    const store = createFileCredentialStore({ path });
    const error = await rejection(store.modify("openai", async () => NEXT));
    expect(error.name).toBe("CredentialStoreError");
    expect(error.code).toBe("lock-lost");
    expect(credentialsOnDisk(path).openai).toEqual(OTHER);
  });

  it("leaves the competing entry in place when the abandoned snapshot equals the original", async () => {
    const path = tempPath();
    seed(path, { openai: GIVEN });
    competeWhileStaged(path, { stagedKey: GIVEN_KEY, call: 0, providerId: "openai", entry: OTHER });
    const store = createFileCredentialStore({ path });
    await expect(store.modify("openai", async () => ({ kind: "api-key", key: GIVEN_KEY }))).resolves.toEqual(GIVEN);
    expect(credentialsOnDisk(path).openai).toEqual(OTHER);
  });
});

describe("createFileCredentialStore when the reconciling snapshot loses its lock while staged", () => {
  it("rejects with lock-lost and keeps a competing writer's entry", async () => {
    const path = tempPath();
    seed(path, { openai: GIVEN });
    competeWhileStaged(path, { stagedKey: NEXT_KEY, call: 1, providerId: "openai", entry: OTHER });
    const store = createFileCredentialStore({ path });
    const error = await rejection(
      store.modify("openai", async () => {
        loseLock(path, 0);
        return NEXT;
      }),
    );
    expect(error.name).toBe("CredentialStoreError");
    expect(error.code).toBe("lock-lost");
    expect(credentialsOnDisk(path).openai).toEqual(OTHER);
  });

  it("writes nothing when the reconciling snapshot was staged past a loss and only another provider changed", async () => {
    const path = tempPath();
    seed(path, { openai: GIVEN });
    competeWhileStaged(path, { stagedKey: NEXT_KEY, call: 1, providerId: "deepseek", entry: DEEPSEEK });
    const store = createFileCredentialStore({ path });
    const error = await rejection(
      store.modify("openai", async () => {
        loseLock(path, 0);
        return NEXT;
      }),
    );
    expect(error.name).toBe("CredentialStoreError");
    expect(error.code).toBe("lock-lost");
    const credentials = credentialsOnDisk(path);
    expect(credentials.openai).toEqual(GIVEN);
    expect(credentials.deepseek).toEqual(DEEPSEEK);
  });
});
