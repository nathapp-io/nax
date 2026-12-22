import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFileCredentialStore } from "../../src/credentials/file-store.ts";
import type { StoredCredential } from "../../src/types.ts";

/**
 * ProviderId is an unrestricted string, and a credential map parsed from JSON
 * inherits Object.prototype. A bare `credentials[id]` lookup therefore resolves
 * "constructor", "toString" and "__proto__" to inherited members rather than to
 * an absent provider: `fn` is handed a function, `structuredClone` throws
 * DataCloneError on it, and the provider can never be initialized.
 */
const ENTRY: StoredCredential = { kind: "api-key", key: "provider-secret-1" };
const UPDATED: StoredCredential = { kind: "api-key", key: "provider-secret-2" };

const INHERITED_NAMES = ["constructor", "toString", "__proto__"] as const;

const dirs: string[] = [];

function seed(credentials: Record<string, StoredCredential> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "nax-ai-provider-names-"));
  dirs.push(dir);
  const path = join(dir, "credentials.json");
  writeFileSync(path, JSON.stringify({ version: 1, credentials }, null, 2), "utf8");
  return path;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function credentialsOnDisk(path: string): Record<string, StoredCredential> {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { credentials: Record<string, StoredCredential> };
  return parsed.credentials;
}

describe("createFileCredentialStore for a provider named after an inherited property", () => {
  it.each(INHERITED_NAMES)("reads %s as absent before it is stored", async (providerId) => {
    const path = seed();
    const store = createFileCredentialStore({ path });
    expect(await store.read(providerId)).toBeUndefined();
  });

  it.each(INHERITED_NAMES)("hands the callback undefined for a provider named %s", async (providerId) => {
    const path = seed();
    const store = createFileCredentialStore({ path });
    const seen: (StoredCredential | undefined)[] = [];
    await store.modify(providerId, async (current) => {
      seen.push(current);
      return ENTRY;
    });
    expect(seen).toEqual([undefined]);
  });

  it.each(INHERITED_NAMES)("stores and reads back a provider named %s", async (providerId) => {
    const path = seed({ other: UPDATED });
    const store = createFileCredentialStore({ path });
    await expect(store.modify(providerId, async () => ENTRY)).resolves.toEqual(ENTRY);
    expect(await store.read(providerId)).toEqual(ENTRY);
    // The entry written as an own property, and every other provider kept.
    expect(credentialsOnDisk(path)).toEqual({ other: UPDATED, [providerId]: ENTRY });
  });

  it.each(INHERITED_NAMES)("updates a stored provider named %s and then deletes it", async (providerId) => {
    const path = seed();
    const store = createFileCredentialStore({ path });
    await store.modify(providerId, async () => ENTRY);
    await store.modify(providerId, async () => UPDATED);
    expect(await store.read(providerId)).toEqual(UPDATED);
    await store.delete(providerId);
    expect(await store.read(providerId)).toBeUndefined();
    expect(credentialsOnDisk(path)).toEqual({});
  });
});
