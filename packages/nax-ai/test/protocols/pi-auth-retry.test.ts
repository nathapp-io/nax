import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPiAuthResolver, toPiCredentialStore } from "../../src/auth/pi-auth.ts";
import type { AuthResolver } from "../../src/auth/resolver.ts";
import { CredentialStoreError } from "../../src/credentials/errors.ts";
import { createFileCredentialStore } from "../../src/credentials/file-store.ts";
import { AuthResolutionError } from "../../src/protocols/errors.ts";
import { createPiDeps, createPiProtocol } from "../../src/protocols/pi-client.ts";
import { retryTransportFaults } from "../../src/protocols/retry.ts";
import type { ProtocolEvent, ProtocolRequest } from "../../src/protocols/types.ts";

const REQUEST: ProtocolRequest = {
  model: "gpt-6-astra",
  provider: "openai-codex",
  messages: [{ role: "user", content: "hi" }],
};

const streamNotCalled = (): never => {
  throw new Error("streamSimple must not be called when auth resolution fails");
};

async function collect(events: AsyncIterable<ProtocolEvent>): Promise<ProtocolEvent[]> {
  const out: ProtocolEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

function throwingResolver(error: unknown): { resolver: AuthResolver; calls: () => number } {
  let calls = 0;
  return {
    resolver: {
      resolve: async () => {
        calls += 1;
        throw error;
      },
    },
    calls: () => calls,
  };
}

async function runWrapped(error: unknown): Promise<{ events: ProtocolEvent[]; calls: number }> {
  const { resolver, calls } = throwingResolver(error);
  const protocol = createPiProtocol("openai-completions", createPiDeps({}, streamNotCalled, resolver));
  const events = await collect(
    retryTransportFaults(() => protocol.stream(REQUEST), { retries: 2, sleep: async () => {} }),
  );
  return { events, calls: calls() };
}

describe("retryTransportFaults over protocol auth resolution", () => {
  it("US-005 AC-12 yields one kind auth error event for an AuthResolutionError", async () => {
    const { events } = await runWrapped(new AuthResolutionError("openai-codex", new Error("login refused")));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error", error: { kind: "auth" } });
  });

  it("US-005 AC-13 calls the resolver once for an AuthResolutionError", async () => {
    const { calls } = await runWrapped(new AuthResolutionError("openai-codex", new Error("login refused")));
    expect(calls).toBe(1);
  });

  it("US-005 AC-14 yields one kind transport error event for a lock-timeout store error", async () => {
    const { events } = await runWrapped(
      new CredentialStoreError("lock-timeout", "Timed out waiting for the credential file lock."),
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error", error: { kind: "transport" } });
  });

  it("US-005 AC-15 retries a lock-timeout store error across all three attempts", async () => {
    const { calls } = await runWrapped(
      new CredentialStoreError("lock-timeout", "Timed out waiting for the credential file lock."),
    );
    expect(calls).toBe(3);
  });
});

describe("createPiProtocol auth resolution over real pi-ai models and a file store", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("US-005 AC-18 emits one kind auth error event and calls the token endpoint once for a 400 refresh", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nax-ai-pi-auth-retry-"));
    try {
      const path = join(dir, "credentials.json");
      const store = createFileCredentialStore({ path });
      await store.modify("openai-codex", async () => ({
        kind: "oauth",
        access: "expired-access",
        refresh: "expired-refresh",
        expires: 1,
      }));

      const urls: string[] = [];
      vi.stubGlobal("fetch", async (input: string | URL | Request): Promise<Response> => {
        urls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        return new Response("refused", { status: 400 });
      });

      const authResolver = createPiAuthResolver(builtinModels({ credentials: toPiCredentialStore(store) }));
      const deps = createPiDeps({ credentials: store }, streamNotCalled, authResolver);
      const protocol = createPiProtocol("openai-codex-responses", deps);
      const events = await collect(
        retryTransportFaults(
          () =>
            protocol.stream({
              model: "gpt-6-astra",
              provider: "openai-codex",
              messages: [{ role: "user", content: "hi" }],
            }),
          { retries: 2, sleep: async () => {} },
        ),
      );

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: "error", error: { kind: "auth" } });
      expect(urls).toHaveLength(1);
      expect(urls[0]).toContain("/oauth/token");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
