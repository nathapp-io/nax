import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OAuthFlowProhibitedError } from "../../src/auth/oauth-policy.ts";
import { createPiAuthResolver, toPiCredentialStore } from "../../src/auth/pi-auth.ts";
import { CredentialStoreError } from "../../src/credentials/errors.ts";
import { createFileCredentialStore } from "../../src/credentials/file-store.ts";
import { createMemoryCredentialStore as memoryStore } from "../../src/credentials/memory-store.ts";
import { AuthResolutionError } from "../../src/protocols/errors.ts";

describe("toPiCredentialStore", () => {
  it("presents an api-key credential in pi's shape", async () => {
    const pi = toPiCredentialStore(memoryStore({ deepseek: { kind: "api-key", key: "sk-1" } }));
    expect(await pi.read("deepseek")).toEqual({ type: "api_key", key: "sk-1" });
  });

  it("presents an oauth credential in pi's shape", async () => {
    const pi = toPiCredentialStore(
      memoryStore({ "openai-codex": { kind: "oauth", access: "a", refresh: "r", expires: 42 } }),
    );
    expect(await pi.read("openai-codex")).toEqual({ type: "oauth", access: "a", refresh: "r", expires: 42 });
  });

  it("round-trips env through modify without dropping it", async () => {
    const store = memoryStore({
      cloudflare: { kind: "api-key", key: "$CF_KEY", env: { CF_ACCOUNT: "acct-1" } },
    });
    const pi = toPiCredentialStore(store);

    await pi.modify("cloudflare", async (current) => {
      expect(current).toEqual({ type: "api_key", key: "$CF_KEY", env: { CF_ACCOUNT: "acct-1" } });
      return current;
    });

    expect(await store.read("cloudflare")).toEqual({
      kind: "api-key",
      key: "$CF_KEY",
      env: { CF_ACCOUNT: "acct-1" },
    });
  });

  it("treats key as opaque and never rewrites a template", async () => {
    const pi = toPiCredentialStore(memoryStore({ deepseek: { kind: "api-key", key: "!op read op://x/y" } }));
    expect((await pi.read("deepseek"))?.key).toBe("!op read op://x/y");
  });

  it("resolves undefined for a provider with no credential", async () => {
    expect(await toPiCredentialStore(memoryStore()).read("nope")).toBeUndefined();
  });

  it("deletes through to the underlying store", async () => {
    const store = memoryStore({ deepseek: { kind: "api-key", key: "sk-1" } });
    await toPiCredentialStore(store).delete("deepseek");
    expect(await store.read("deepseek")).toBeUndefined();
  });

  it("leaves the credential unchanged when the modify fn returns undefined, pi's no-op-refresh contract", async () => {
    const store = memoryStore({ deepseek: { kind: "api-key", key: "sk-1" } });
    await toPiCredentialStore(store).modify("deepseek", async () => undefined);
    expect(await store.read("deepseek")).toEqual({ kind: "api-key", key: "sk-1" });
  });

  it("keeps a concurrently refreshed credential when a second modify fn declines with undefined", async () => {
    const store = memoryStore({ "openai-codex": { kind: "oauth", access: "stale", refresh: "r", expires: 1 } });
    const pi = toPiCredentialStore(store);

    // First caller refreshes under the store lock.
    await pi.modify("openai-codex", async () => ({ type: "oauth", access: "fresh", refresh: "r2", expires: 2 }));
    // Second caller sees the refreshed credential and yields to it: undefined.
    const seen = await pi.modify("openai-codex", async (current) => {
      expect(current).toEqual({ type: "oauth", access: "fresh", refresh: "r2", expires: 2 });
      return undefined;
    });

    expect(seen).toEqual({ type: "oauth", access: "fresh", refresh: "r2", expires: 2 });
    expect(await store.read("openai-codex")).toEqual({
      kind: "oauth",
      access: "fresh",
      refresh: "r2",
      expires: 2,
    });
  });

  it("enumerates nothing, because nax-ai does not own account listing", async () => {
    expect(await toPiCredentialStore(memoryStore({ a: { kind: "api-key", key: "k" } })).list()).toEqual([]);
  });
});

describe("createPiAuthResolver", () => {
  /** Stands in for pi-ai's Models, which is the only part of it we call. */
  function fakeModels(result: unknown) {
    return { getAuth: async () => result } as unknown as Parameters<typeof createPiAuthResolver>[0];
  }

  it("returns the resolved api key for a provider", async () => {
    const resolver = createPiAuthResolver(fakeModels({ auth: { apiKey: "sk-live" } }));
    expect(await resolver.resolve({ provider: "deepseek", model: "deepseek-chat" })).toEqual({ apiKey: "sk-live" });
  });

  it("forwards resolved headers and drops the nulls pi uses to suppress defaults", async () => {
    const resolver = createPiAuthResolver(
      fakeModels({ auth: { headers: { authorization: "Bearer t", "x-drop": null } } }),
    );
    expect(await resolver.resolve({ provider: "openai-codex", model: "gpt-5.4" })).toEqual({
      headers: { authorization: "Bearer t" },
    });
  });

  it("resolves empty for an unconfigured provider rather than throwing", async () => {
    const resolver = createPiAuthResolver(fakeModels(undefined));
    expect(await resolver.resolve({ provider: "deepseek", model: "deepseek-chat" })).toEqual({});
  });
});

describe("toPiCredentialStore OAuth policy", () => {
  const oauth = { kind: "oauth", access: "acc", refresh: "ref", expires: 99 } as const;

  it("hides an anthropic oauth credential from pi", async () => {
    expect(await toPiCredentialStore(memoryStore({ anthropic: oauth })).read("anthropic")).toBeUndefined();
  });

  it("hides a github-copilot oauth credential from pi", async () => {
    expect(await toPiCredentialStore(memoryStore({ "github-copilot": oauth })).read("github-copilot")).toBeUndefined();
  });

  it("keeps the hidden credential in the underlying store after a read", async () => {
    const store = memoryStore({ anthropic: oauth });
    await toPiCredentialStore(store).read("anthropic");
    expect(await store.read("anthropic")).toEqual(oauth);
  });

  it("still presents a permitted oauth credential", async () => {
    const pi = toPiCredentialStore(memoryStore({ "openai-codex": oauth }));
    expect(await pi.read("openai-codex")).toEqual({ type: "oauth", access: "acc", refresh: "ref", expires: 99 });
  });

  it("still presents an anthropic api-key credential", async () => {
    const pi = toPiCredentialStore(memoryStore({ anthropic: { kind: "api-key", key: "sk-test" } }));
    expect(await pi.read("anthropic")).toEqual({ type: "api_key", key: "sk-test" });
  });

  it("hands modify undefined as the current value for a hidden credential", async () => {
    const seen: unknown[] = [];
    await toPiCredentialStore(memoryStore({ anthropic: oauth })).modify("anthropic", async (current) => {
      seen.push(current);
      return undefined;
    });
    expect(seen).toEqual([undefined]);
  });

  it("rejects a modify that writes an oauth credential for a prohibited provider and leaves the store empty", async () => {
    const store = memoryStore();
    const pi = toPiCredentialStore(store);
    await expect(
      pi.modify("anthropic", async () => ({ type: "oauth", access: "a", refresh: "r", expires: 1 })),
    ).rejects.toBeInstanceOf(OAuthFlowProhibitedError);
    expect(await store.read("anthropic")).toBeUndefined();
  });

  it("keeps the hidden credential when modify returns undefined", async () => {
    const store = memoryStore({ anthropic: oauth });
    await toPiCredentialStore(store).modify("anthropic", async () => undefined);
    expect(await store.read("anthropic")).toEqual(oauth);
  });

  it("does not expose a hidden credential through the modify result", async () => {
    const store = memoryStore({ anthropic: oauth });
    const result = await toPiCredentialStore(store).modify("anthropic", async () => undefined);
    expect(result).toBeUndefined();
  });

  it("still deletes a hidden credential through the explicit delete", async () => {
    const store = memoryStore({ anthropic: oauth });
    await toPiCredentialStore(store).delete("anthropic");
    expect(await store.read("anthropic")).toBeUndefined();
  });
});

describe("toPiCredentialStore with the real models and file store", () => {
  const saved = new Map<string, string | undefined>();
  let dir: string;

  beforeEach(async () => {
    for (const name of Object.keys(process.env).filter((key) => key.startsWith("ANTHROPIC_"))) {
      saved.set(name, process.env[name]);
      delete process.env[name];
    }
    dir = await mkdtemp(join(tmpdir(), "nax-ai-pi-auth-"));
  });

  afterEach(async () => {
    delete process.env.ANTHROPIC_API_KEY;
    for (const [name, value] of saved) if (value !== undefined) process.env[name] = value;
    saved.clear();
    await rm(dir, { recursive: true, force: true });
  });

  async function resolverWithHiddenOAuth() {
    const store = createFileCredentialStore({ path: join(dir, "credentials.json") });
    await store.modify("anthropic", async () => ({ kind: "oauth", access: "acc", refresh: "ref", expires: 99 }));
    return createPiAuthResolver(builtinModels({ credentials: toPiCredentialStore(store) }));
  }

  it("resolves no apiKey when only a hidden anthropic oauth credential exists", async () => {
    const resolved = await (await resolverWithHiddenOAuth()).resolve({ provider: "anthropic", model: "claude-x" });
    expect(resolved.apiKey).toBeUndefined();
  });

  it("resolves the environment api key rather than the hidden oauth credential", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-env-test";
    const resolved = await (await resolverWithHiddenOAuth()).resolve({ provider: "anthropic", model: "claude-x" });
    expect(resolved.apiKey).toBe("sk-env-test");
  });
});

describe("createPiAuthResolver login-failure classification (unit)", () => {
  const REF = { provider: "openai-codex", model: "gpt-6-astra" } as const;

  function rejectingModels(error: unknown) {
    return {
      getAuth: async (): Promise<never> => {
        throw error;
      },
    } as unknown as Parameters<typeof createPiAuthResolver>[0];
  }

  async function rejection(promise: Promise<unknown>): Promise<unknown> {
    try {
      await promise;
    } catch (error) {
      return error;
    }
    throw new Error("expected the call to reject, but it resolved");
  }

  it("US-005 AC-7 propagates the original error when the chain holds a lock-lost store error", async () => {
    const original = new Error("Credential store modify failed for openai-codex", {
      cause: new CredentialStoreError("lock-lost", "the lock was lost"),
    });
    const resolver = createPiAuthResolver(rejectingModels(original));
    await expect(resolver.resolve(REF)).rejects.toBe(original);
  });

  it("US-005 AC-8 sets the error from getAuth as the AuthResolutionError cause", async () => {
    const original = new Error("Credential store read failed for openai-codex", {
      cause: new CredentialStoreError("unreadable", "the file could not be parsed"),
    });
    const resolver = createPiAuthResolver(rejectingModels(original));
    const error = await rejection(resolver.resolve(REF));
    expect(error).toBeInstanceOf(AuthResolutionError);
    expect((error as AuthResolutionError).cause).toBe(original);
  });

  it("US-005 AC-9 keeps the getAuth error's message on the AuthResolutionError", async () => {
    const original = new Error("Credential store read failed for openai-codex", {
      cause: new CredentialStoreError("unreadable", "the file could not be parsed"),
    });
    const resolver = createPiAuthResolver(rejectingModels(original));
    const error = await rejection(resolver.resolve(REF));
    expect(error).toBeInstanceOf(AuthResolutionError);
    expect((error as AuthResolutionError).message).toBe(original.message);
  });

  it("US-005 AC-10 propagates a self-referential cause chain instead of looping", async () => {
    const original = new Error("self-referential failure");
    (original as Error & { cause?: unknown }).cause = original;
    const resolver = createPiAuthResolver(rejectingModels(original));
    await expect(resolver.resolve(REF)).rejects.toBe(original);
  });
});

describe("createPiAuthResolver login-failure classification (real models and file store)", () => {
  const REF = { provider: "openai-codex", model: "gpt-6-astra" } as const;
  const EXPIRED = {
    kind: "oauth",
    access: "expired-access",
    refresh: "expired-refresh",
    expires: 1,
  } as const;

  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "nax-ai-pi-auth-login-"));
    path = join(dir, "credentials.json");
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  });

  async function expiredStore(lockTimeoutMs?: number) {
    const store = createFileCredentialStore({
      path,
      ...(lockTimeoutMs !== undefined ? { lockTimeoutMs } : {}),
    });
    await store.modify("openai-codex", async () => EXPIRED);
    return store;
  }

  function resolverFor(store: ReturnType<typeof createFileCredentialStore>) {
    return createPiAuthResolver(builtinModels({ credentials: toPiCredentialStore(store) }));
  }

  function stubTokenEndpoint(status: number | "network-error") {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request): Promise<Response> => {
      urls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (status === "network-error") throw new TypeError("fetch failed");
      return new Response("refused", { status });
    });
    return urls;
  }

  async function rejection(promise: Promise<unknown>): Promise<unknown> {
    try {
      await promise;
    } catch (error) {
      return error;
    }
    throw new Error("expected the call to reject, but it resolved");
  }

  function barrier(): { promise: Promise<void>; resolve: () => void } {
    let release = () => {};
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { promise, resolve: release };
  }

  it("US-005 AC-1 rejects a 400 token refresh with an AuthResolutionError for openai-codex", async () => {
    stubTokenEndpoint(400);
    const error = await rejection(resolverFor(await expiredStore()).resolve(REF));
    expect(error).toBeInstanceOf(AuthResolutionError);
    expect((error as AuthResolutionError).providerId).toBe("openai-codex");
  });

  it.each([401, 403])("US-005 AC-2 rejects a %s token refresh with an AuthResolutionError", async (status) => {
    stubTokenEndpoint(status);
    const error = await rejection(resolverFor(await expiredStore()).resolve(REF));
    expect(error).toBeInstanceOf(AuthResolutionError);
  });

  it.each([408, 429, 503])(
    "US-005 AC-3 rejects a %s token refresh with an error that is not an AuthResolutionError",
    async (status) => {
      stubTokenEndpoint(status);
      const error = await rejection(resolverFor(await expiredStore()).resolve(REF));
      expect(error).not.toBeInstanceOf(AuthResolutionError);
    },
  );

  it("US-005 AC-4 rejects a network failure during refresh with an error that is not an AuthResolutionError", async () => {
    stubTokenEndpoint("network-error");
    const error = await rejection(resolverFor(await expiredStore()).resolve(REF));
    expect(error).not.toBeInstanceOf(AuthResolutionError);
  });

  it("US-005 AC-5 rejects a credential file that is not JSON with an AuthResolutionError", async () => {
    await writeFile(path, "{ not json", "utf8");
    const store = createFileCredentialStore({ path });
    const error = await rejection(resolverFor(store).resolve(REF));
    expect(error).toBeInstanceOf(AuthResolutionError);
  });

  it("US-005 AC-6 rejects a lock timeout during refresh with an error that is not an AuthResolutionError", async () => {
    await expiredStore();
    stubTokenEndpoint(400);
    const holder = createFileCredentialStore({ path, lockTimeoutMs: 2000 });
    const entered = barrier();
    const release = barrier();
    const holding = holder.modify("openai-codex", async () => {
      entered.resolve();
      await release.promise;
      return EXPIRED;
    });
    void holding.catch(() => {});
    await entered.promise;
    try {
      const store = createFileCredentialStore({ path, lockTimeoutMs: 50 });
      const error = await rejection(resolverFor(store).resolve(REF));
      expect(error).not.toBeInstanceOf(AuthResolutionError);
    } finally {
      release.resolve();
      await holding.catch(() => {});
    }
  });
});
