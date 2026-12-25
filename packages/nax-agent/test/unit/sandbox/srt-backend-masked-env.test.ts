/**
 * US-003 — masking in the sandbox backend.
 *
 * The runtime can only be given a real value through the hosting process's
 * environment, which it reads inside `wrapWithSandboxArgv`. The backend therefore
 * opens a synchronous window: set, call without awaiting, restore, then await.
 * Every case here drives the backend through a runtime double and an environment
 * object of the test's own, so the window is observable with no child process.
 */
import { describe, expect, test } from "bun:test";
import { SentinelRegistry } from "@anthropic-ai/sandbox-runtime/dist/sandbox/credential-sentinel.js";
import type { SandboxConfig } from "#src/config/schemas-sandbox";
import { _sandboxRegistryDeps } from "#src/sandbox/registry";
import { _srtBackendDeps, createSrtBackend } from "#src/sandbox/srt-backend";
import type { ResolvedMaskedEnv, SandboxWrapRequest } from "#src/sandbox/types";
import { assertDefined, withDepsRestore } from "#test/helpers/index";

type Manager = Awaited<ReturnType<typeof _srtBackendDeps.load>>["SandboxManager"];
type InitConfig = Parameters<Manager["initialize"]>[0];
type PerCommandConfig = Parameters<Manager["wrapWithSandboxArgv"]>[2];
type WrapResult = Awaited<ReturnType<Manager["wrapWithSandboxArgv"]>>;

const API_HOST = "api.example.com";
const KEY = "EXAMPLE_API_KEY";

/** The start-up credentials section the registry passes through. */
const CREDENTIALS: NonNullable<SandboxConfig["credentials"]> = {
  maskedEnv: [{ name: KEY, injectHosts: [API_HOST] }],
};

/** One resolved variable, as the launcher hands it to the backend. */
const RESOLVED: ResolvedMaskedEnv = { name: KEY, value: "s3cret", injectHosts: [API_HOST] };

const ALLOWED: SandboxConfig["network"] = { allowedDomains: [API_HOST] };

interface SrtDouble {
  readonly initialize: InitConfig[];
  readonly updates: InitConfig[];
  /** The per-command config of each wrap call, in call order. */
  readonly perCommand: (PerCommandConfig | undefined)[];
  /** `_srtBackendDeps.env()` snapshotted at the moment each wrap call was entered. */
  readonly envAtCall: Record<string, string | undefined>[];
  /** The sentinel registrations the runtime really made, when a registry is supplied. */
  readonly registered: MaskRegistration[];
  /** Resolves once the nth (1-based) wrap call has been entered. */
  reached(callNumber: number): Promise<void>;
}

/** One registration the pinned runtime's `SentinelRegistry` was asked for. */
interface MaskRegistration {
  readonly name: string;
  readonly sentinel: string;
  readonly real: string;
  readonly injectHosts: readonly string[];
}

interface DoubleOptions {
  /** The environment object the backend reads and writes. Owned by the test. */
  readonly env?: Record<string, string | undefined>;
  /** What the nth wrap call does. Defaults to resolving a bare argv. */
  readonly onWrap?: (callIndex: number) => Promise<WrapResult>;
  /**
   * B3: when given, the double mirrors the pinned runtime's own credential
   * registration — the real `SentinelRegistry` from the installed package, so
   * a colliding registration is observable as the runtime really behaves.
   */
  readonly registry?: SentinelRegistry;
}

/** The runtime double. `_srtBackendDeps.platform` is pinned to darwin: no Linux ledger. */
function installSrtDouble(options: DoubleOptions = {}): SrtDouble {
  const initialize: InitConfig[] = [];
  const updates: InitConfig[] = [];
  const perCommand: (PerCommandConfig | undefined)[] = [];
  const envAtCall: Record<string, string | undefined>[] = [];
  const registered: MaskRegistration[] = [];
  const waiting: { callNumber: number; release: () => void }[] = [];
  let calls = 0;

  function releaseReached(): void {
    for (const waiter of waiting) if (waiter.callNumber <= calls) waiter.release();
  }

  /** srt's `buildMaskedEnvVars`: read the real value off the host env, register it by name. */
  function registerMasks(config: PerCommandConfig | undefined): void {
    const registry = options.registry;
    if (registry === undefined) return;
    for (const entry of config?.credentials?.envVars ?? []) {
      const real = _srtBackendDeps.env()[entry.name] ?? "";
      const injectHosts = [...(entry.injectHosts ?? [])];
      const sentinel = registry.register(entry.name, real, injectHosts);
      registered.push({ name: entry.name, sentinel, real, injectHosts });
    }
  }

  _srtBackendDeps.platform = () => "darwin";
  _srtBackendDeps.mkdir = async () => undefined;
  if (options.env !== undefined) {
    const env = options.env;
    _srtBackendDeps.env = () => env;
  }
  _srtBackendDeps.load = async () => ({
    SandboxManager: {
      initialize: async (config) => {
        initialize.push(structuredClone(config));
      },
      updateConfig: (config) => {
        updates.push(structuredClone(config));
      },
      isSupportedPlatform: () => true,
      wrapWithSandboxArgv: (...args) => {
        calls += 1;
        perCommand.push(args[2]);
        envAtCall.push({ ..._srtBackendDeps.env() });
        registerMasks(args[2]);
        releaseReached();
        return options.onWrap === undefined ? Promise.resolve({ argv: ["wrapped"], env: {} }) : options.onWrap(calls);
      },
      annotateStderrWithSandboxFailures: (_command, stderr) => stderr,
      cleanupAfterCommand: () => {},
      reset: async () => {
        options.registry?.clear();
      },
    },
  });

  return {
    initialize,
    updates,
    perCommand,
    envAtCall,
    registered,
    reached(callNumber: number): Promise<void> {
      if (calls >= callNumber) return Promise.resolve();
      return new Promise<void>((resolve) => {
        waiting.push({ callNumber, release: resolve });
      });
    },
  };
}

function request(overrides: Partial<SandboxWrapRequest> = {}): SandboxWrapRequest {
  return {
    command: "true",
    shell: "/bin/sh",
    cwd: "/repo",
    commandId: "masked-env",
    policy: { writeRoots: [], denyRead: [], denyWrite: [], network: { allowedDomains: [API_HOST] } },
    ...overrides,
  };
}

/** A mask with one value, for the wrap requests that carry one. */
function masking(value: string): ResolvedMaskedEnv {
  return { ...RESOLVED, value };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let settle: (value: T) => void = () => {};
  const promise = new Promise<T>((resolve) => {
    settle = resolve;
  });
  return { promise, resolve: (value) => settle(value) };
}

/** The wrapped argv a resolved runtime hands back. */
const WRAPPED: WrapResult = { argv: ["wrapped"], env: {} };

test("AC-3: the default env seam is process.env itself", () => {
  expect(_srtBackendDeps.env()).toBe(process.env);
});

describe("US-003 masked env start-up config", () => {
  withDepsRestore(_srtBackendDeps);

  test("AC-4: an allow-list with credentials initializes tlsTerminate as an empty object", async () => {
    const srt = installSrtDouble();
    const backend = createSrtBackend(ALLOWED, CREDENTIALS);

    await backend.wrap(request());

    const config = srt.initialize[0];
    assertDefined(config, "the initialize config");
    expect(config.network.tlsTerminate).toEqual({});
  });

  test("AC-5: an allow-list with credentials initializes an empty credential list", async () => {
    const srt = installSrtDouble();
    const backend = createSrtBackend(ALLOWED, CREDENTIALS);

    await backend.wrap(request());

    const config = srt.initialize[0];
    assertDefined(config, "the initialize config");
    expect(config.credentials).toEqual({ envVars: [] });
  });

  test("AC-6: an allow-list without credentials initializes neither key", async () => {
    const srt = installSrtDouble();
    const backend = createSrtBackend(ALLOWED);

    await backend.wrap(request());

    const config = srt.initialize[0];
    assertDefined(config, "the initialize config");
    expect("credentials" in config).toBe(false);
    expect("tlsTerminate" in config.network).toBe(false);
  });

  test("AC-7: credentials with an open network initialize neither key", async () => {
    const srt = installSrtDouble();
    const backend = createSrtBackend({}, CREDENTIALS);

    await backend.wrap(request());

    const config = srt.initialize[0];
    assertDefined(config, "the initialize config");
    expect("credentials" in config).toBe(false);
    expect("tlsTerminate" in config.network).toBe(false);
  });

  test("AC-8: updateNetwork keeps tlsTerminate and the empty credential list", async () => {
    const srt = installSrtDouble();
    const backend = createSrtBackend(ALLOWED, CREDENTIALS);
    await backend.wrap(request());

    assertDefined(backend.updateNetwork, "the backend's updateNetwork");
    await backend.updateNetwork([API_HOST, "b.example.com"]);

    const config = srt.updates[0];
    assertDefined(config, "the updateConfig config");
    expect(config.network.tlsTerminate).toEqual({});
    expect(config.credentials).toEqual({ envVars: [] });
    expect(config.network.allowedDomains).toEqual([API_HOST, "b.example.com"]);
  });
});

describe("US-003 AC-2: the registry's default backend factory", () => {
  withDepsRestore(_srtBackendDeps);

  test("AC-2: the default createBackend initializes credentials and tlsTerminate", async () => {
    const srt = installSrtDouble();
    const backend = _sandboxRegistryDeps.createBackend(ALLOWED, CREDENTIALS);

    await backend.wrap(request());

    const config = srt.initialize[0];
    assertDefined(config, "the initialize config");
    expect(config.credentials).toEqual({ envVars: [] });
    expect(config.network.tlsTerminate).toEqual({});
  });

  test("AC-2 boundary: the same factory without credentials initializes neither key", async () => {
    const srt = installSrtDouble();
    const backend = _sandboxRegistryDeps.createBackend(ALLOWED);

    await backend.wrap(request());

    const config = srt.initialize[0];
    assertDefined(config, "the initialize config");
    expect("credentials" in config).toBe(false);
    expect("tlsTerminate" in config.network).toBe(false);
  });
});

describe("US-003 masked env per-command config", () => {
  withDepsRestore(_srtBackendDeps);

  test("AC-9: a masked wrap passes one mask entry per resolved variable", async () => {
    const srt = installSrtDouble();
    const backend = createSrtBackend(ALLOWED, CREDENTIALS);

    await backend.wrap(request({ maskedEnv: [RESOLVED] }));

    const config = srt.perCommand[0];
    assertDefined(config, "the per-command config");
    expect(config.credentials?.envVars).toEqual([{ name: KEY, mode: "mask", injectHosts: [API_HOST] }]);
  });

  test("AC-10: a wrap with no masked env carries no credential entry", async () => {
    const srt = installSrtDouble();
    const backend = createSrtBackend(ALLOWED, CREDENTIALS);

    await backend.wrap(request());
    await backend.wrap(request({ maskedEnv: [] }));

    expect(srt.perCommand).toHaveLength(2);
    for (const config of srt.perCommand) {
      assertDefined(config, "the per-command config");
      expect("credentials" in config).toBe(false);
    }
  });
});

describe("US-003 the synchronous env window", () => {
  withDepsRestore(_srtBackendDeps);

  test("AC-11: the runtime sees the real value while wrapWithSandboxArgv runs", async () => {
    const env: Record<string, string | undefined> = {};
    const srt = installSrtDouble({ env });
    const backend = createSrtBackend(ALLOWED, CREDENTIALS);

    await backend.wrap(request({ maskedEnv: [RESOLVED] }));

    expect(srt.envAtCall).toEqual([{ [KEY]: "s3cret" }]);
    expect(env).toEqual({});
  });

  test("AC-12: an absent variable is absent again while the runtime's promise is pending", async () => {
    const env: Record<string, string | undefined> = {};
    const pending = deferred<WrapResult>();
    const srt = installSrtDouble({ env, onWrap: () => pending.promise });
    const backend = createSrtBackend(ALLOWED, CREDENTIALS);

    const wrapping = backend.wrap(request({ maskedEnv: [RESOLVED] }));
    await srt.reached(1);

    // The window opened, and closed again without leaving the value behind.
    expect(srt.envAtCall).toEqual([{ [KEY]: "s3cret" }]);
    expect(KEY in env).toBe(false);

    pending.resolve(WRAPPED);
    await wrapping;
  });

  test("AC-13: a pre-existing variable is back to its outer value while the promise is pending", async () => {
    const env: Record<string, string | undefined> = { [KEY]: "outer" };
    const pending = deferred<WrapResult>();
    const srt = installSrtDouble({ env, onWrap: () => pending.promise });
    const backend = createSrtBackend(ALLOWED, CREDENTIALS);

    const wrapping = backend.wrap(request({ maskedEnv: [RESOLVED] }));
    await srt.reached(1);

    expect(srt.envAtCall).toEqual([{ [KEY]: "s3cret" }]);
    expect(env[KEY]).toBe("outer");

    pending.resolve(WRAPPED);
    await wrapping;
  });

  test("AC-14: a synchronous throw from wrapWithSandboxArgv restores the env before rejecting", async () => {
    const env: Record<string, string | undefined> = {};
    const srt = installSrtDouble({
      env,
      onWrap: () => {
        throw new Error("wrap threw synchronously");
      },
    });
    const backend = createSrtBackend(ALLOWED, CREDENTIALS);

    await expect(backend.wrap(request({ maskedEnv: [RESOLVED] }))).rejects.toThrow("wrap threw synchronously");

    expect(srt.envAtCall).toEqual([{ [KEY]: "s3cret" }]);
    expect(KEY in env).toBe(false);
  });

  test("AC-15: a rejected wrap promise still leaves the env restored", async () => {
    const env: Record<string, string | undefined> = {};
    const srt = installSrtDouble({ env, onWrap: () => Promise.reject(new Error("wrap rejected")) });
    const backend = createSrtBackend(ALLOWED, CREDENTIALS);

    await expect(backend.wrap(request({ maskedEnv: [RESOLVED] }))).rejects.toThrow("wrap rejected");

    expect(srt.envAtCall).toEqual([{ [KEY]: "s3cret" }]);
    expect(KEY in env).toBe(false);
  });

  test("AC-16: two overlapping masked wraps each expose their own value", async () => {
    const env: Record<string, string | undefined> = {};
    const first = deferred<WrapResult>();
    const second = deferred<WrapResult>();
    const srt = installSrtDouble({ env, onWrap: (call) => (call === 1 ? first.promise : second.promise) });
    const backend = createSrtBackend(ALLOWED, CREDENTIALS);

    const firstWrap = backend.wrap(request({ commandId: "first", maskedEnv: [masking("first")] }));
    const secondWrap = backend.wrap(request({ commandId: "second", maskedEnv: [masking("second")] }));
    await Promise.all([srt.reached(1), srt.reached(2)]);

    const observed = srt.envAtCall.map((snapshot) => snapshot[KEY]);
    expect(observed).toHaveLength(2);
    expect(observed).toContain("first");
    expect(observed).toContain("second");

    first.resolve(WRAPPED);
    second.resolve(WRAPPED);
    await Promise.all([firstWrap, secondWrap]);
  });

  test("AC-17: both variables are gone while both wrap promises are pending", async () => {
    const env: Record<string, string | undefined> = {};
    const first = deferred<WrapResult>();
    const second = deferred<WrapResult>();
    const srt = installSrtDouble({ env, onWrap: (call) => (call === 1 ? first.promise : second.promise) });
    const backend = createSrtBackend(ALLOWED, CREDENTIALS);

    const firstWrap = backend.wrap(request({ commandId: "first", maskedEnv: [masking("first")] }));
    const secondWrap = backend.wrap(request({ commandId: "second", maskedEnv: [masking("second")] }));
    await Promise.all([srt.reached(1), srt.reached(2)]);

    const observed = srt.envAtCall.map((snapshot) => snapshot[KEY]);
    expect(observed).toHaveLength(2);
    expect(observed).toContain("first");
    expect(observed).toContain("second");
    expect(KEY in env).toBe(false);

    first.resolve(WRAPPED);
    second.resolve(WRAPPED);
    await Promise.all([firstWrap, secondWrap]);
  });

  test("a wrap with no masked env never opens a window", async () => {
    const env: Record<string, string | undefined> = { [KEY]: "outer" };
    const srt = installSrtDouble({ env });
    const backend = createSrtBackend(ALLOWED, CREDENTIALS);

    await backend.wrap(request());

    expect(srt.envAtCall).toEqual([{ [KEY]: "outer" }]);
    expect(env).toEqual({ [KEY]: "outer" });
  });
});

/** Host matcher for the registry's own diagnostics: exact host equality. */
function exactHost(host: string, pattern: string): boolean {
  return host === pattern;
}

/**
 * US-003 (B3) — the runtime's sentinel registry is one process-wide map keyed by
 * variable NAME, and re-registering a name rewrites the existing sentinel's real
 * value and host list in place. A later wrap or session could therefore change
 * what an earlier command's dummy authorises. The backend pins one credential
 * policy per name and hands the runtime only what matches it; the registry here
 * is the pinned package's own, so the collision is the runtime's real one.
 */
describe("US-003 (B3): one credential policy per masked name", () => {
  withDepsRestore(_srtBackendDeps);

  const OTHER_HOST = "evil.example.com";
  const OTHER: ResolvedMaskedEnv = { name: KEY, value: "other-secret", injectHosts: [OTHER_HOST] };

  test("a wrap with a different host list never re-registers the sentinel", async () => {
    const registry = new SentinelRegistry();
    const srt = installSrtDouble({ registry });
    const backend = createSrtBackend(ALLOWED, CREDENTIALS);

    await backend.wrap(request({ commandId: "first", maskedEnv: [RESOLVED] }));
    const registration = srt.registered[0];
    assertDefined(registration, "the runtime's first registration");

    await backend.wrap(request({ commandId: "second", maskedEnv: [OTHER] }));

    // The registry still holds the first credential at the first hosts, and
    // nothing is injectable at the host the second wrap asked for.
    expect(srt.registered).toHaveLength(1);
    expect(registry.lookupReal(registration.sentinel)).toBe("s3cret");
    expect(registry.namesInjectableAt(OTHER_HOST, exactHost)).toEqual([]);
    expect(registry.namesInjectableAt(API_HOST, exactHost)).toEqual([KEY]);
    expect(registry.size).toBe(1);
  });

  test("the refused entry reaches neither the per-command config nor the env window", async () => {
    const env: Record<string, string | undefined> = {};
    const registry = new SentinelRegistry();
    const srt = installSrtDouble({ registry, env });
    const backend = createSrtBackend(ALLOWED, CREDENTIALS);

    await backend.wrap(request({ commandId: "first", maskedEnv: [RESOLVED] }));
    await backend.wrap(request({ commandId: "second", maskedEnv: [OTHER] }));

    const second = srt.perCommand[1];
    assertDefined(second, "the second per-command config");
    expect("credentials" in second).toBe(false);
    expect(KEY in (srt.envAtCall[1] ?? {})).toBe(false);
    expect(env).toEqual({});
  });

  test("a variable the backend was never configured to mask is refused", async () => {
    const registry = new SentinelRegistry();
    const srt = installSrtDouble({ registry });
    const backend = createSrtBackend(ALLOWED, CREDENTIALS);
    const unconfigured: ResolvedMaskedEnv = { name: "OTHER_API_KEY", value: "s3cret", injectHosts: [API_HOST] };

    await backend.wrap(request({ maskedEnv: [unconfigured] }));

    expect(srt.registered).toEqual([]);
    expect(registry.size).toBe(0);
    const config = srt.perCommand[0];
    assertDefined(config, "the per-command config");
    expect("credentials" in config).toBe(false);
  });

  test("a backend created without a credentials block refuses every mask", async () => {
    const registry = new SentinelRegistry();
    const srt = installSrtDouble({ registry });
    const backend = createSrtBackend(ALLOWED);

    await backend.wrap(request({ maskedEnv: [RESOLVED] }));

    expect(srt.registered).toEqual([]);
    expect(registry.size).toBe(0);
  });

  test("an earlier sentinel can never authorize a later session's credential", async () => {
    const registry = new SentinelRegistry();
    const srt = installSrtDouble({ registry });
    const backend = createSrtBackend(ALLOWED, CREDENTIALS);

    // Session one's command is running under the sentinel of its own credential.
    await backend.wrap(request({ commandId: "first", maskedEnv: [RESOLVED] }));
    const registration = srt.registered[0];
    assertDefined(registration, "the runtime's first registration");

    // A second session with the same name and hosts but another credential asks
    // for the same name: the runtime is asked for nothing, so the earlier
    // command's dummy keeps resolving to its own credential.
    await backend.wrap(request({ commandId: "second", maskedEnv: [{ ...RESOLVED, value: "later-session" }] }));

    expect(srt.registered).toHaveLength(1);
    expect(registry.lookupReal(registration.sentinel)).toBe("s3cret");
    const second = srt.perCommand[1];
    assertDefined(second, "the second per-command config");
    expect("credentials" in second).toBe(false);
  });

  test("a retained sentinel cannot authorize a later session's credential after command completion", async () => {
    const registry = new SentinelRegistry();
    const srt = installSrtDouble({ registry });
    const backend = createSrtBackend(ALLOWED, CREDENTIALS);
    const rotated: ResolvedMaskedEnv = { ...RESOLVED, value: "rotated" };

    await backend.wrap(request({ commandId: "session-one-command", maskedEnv: [RESOLVED] }));
    const registration = srt.registered[0];
    assertDefined(registration, "the runtime's first registration");

    // A session may save its dummy across commands. Finishing its command does
    // not invalidate that dummy in the runtime's registry.
    backend.commandFinished("session-one-command");
    await backend.wrap(request({ commandId: "session-two-command", maskedEnv: [rotated] }));
    backend.commandFinished("session-two-command");
    await backend.wrap(request({ commandId: "session-two-next-command", maskedEnv: [rotated] }));

    expect(registry.lookupReal(registration.sentinel)).toBe("s3cret");
    expect(srt.registered).toHaveLength(1);
    for (const config of srt.perCommand.slice(1)) {
      assertDefined(config, "a later per-command config");
      expect("credentials" in config).toBe(false);
    }
  });

  test("a failed wrap cannot release a sentinel the runtime already registered", async () => {
    const registry = new SentinelRegistry();
    const srt = installSrtDouble({ registry, onWrap: () => Promise.reject(new Error("wrap rejected")) });
    const backend = createSrtBackend(ALLOWED, CREDENTIALS);

    await expect(backend.wrap(request({ commandId: "first", maskedEnv: [RESOLVED] }))).rejects.toThrow("wrap rejected");
    const registration = srt.registered[0];
    assertDefined(registration, "the registration made before the rejection");
    await expect(
      backend.wrap(request({ commandId: "second", maskedEnv: [{ ...RESOLVED, value: "rotated" }] })),
    ).rejects.toThrow("wrap rejected");

    expect(registry.lookupReal(registration.sentinel)).toBe("s3cret");
    expect(srt.registered).toHaveLength(1);
  });

  test("only runtime reset allows a changed credential, with a fresh sentinel", async () => {
    const registry = new SentinelRegistry();
    const srt = installSrtDouble({ registry });
    const backend = createSrtBackend(ALLOWED, CREDENTIALS);

    await backend.wrap(request({ commandId: "first", maskedEnv: [RESOLVED] }));
    const registration = srt.registered[0];
    assertDefined(registration, "the runtime's first registration");
    backend.commandFinished("first");
    await backend.reset();
    expect(registry.lookupReal(registration.sentinel)).toBeUndefined();

    await backend.wrap(request({ commandId: "second", maskedEnv: [{ ...RESOLVED, value: "rotated" }] }));

    expect(srt.registered).toHaveLength(2);
    const next = srt.registered[1];
    assertDefined(next, "the registration after reset");
    expect(next.sentinel).not.toBe(registration.sentinel);
    expect(registry.lookupReal(next.sentinel)).toBe("rotated");
    expect(registry.lookupReal(registration.sentinel)).toBeUndefined();
  });

  test("sequential commands under the same credential may still share its sentinel", async () => {
    const registry = new SentinelRegistry();
    const srt = installSrtDouble({ registry });
    const backend = createSrtBackend(ALLOWED, CREDENTIALS);

    await backend.wrap(request({ commandId: "first", maskedEnv: [RESOLVED] }));
    backend.commandFinished("first");
    await backend.wrap(request({ commandId: "second", maskedEnv: [RESOLVED] }));

    expect(srt.registered).toHaveLength(2);
    expect(srt.registered[1]?.sentinel).toBe(srt.registered[0]?.sentinel);
    expect(registry.size).toBe(1);
    expect(srt.registered[1]?.real).toBe("s3cret");
  });

  test("two commands under the same credential may still share its sentinel", async () => {
    const registry = new SentinelRegistry();
    const srt = installSrtDouble({ registry });
    const backend = createSrtBackend(ALLOWED, CREDENTIALS);

    await backend.wrap(request({ commandId: "first", maskedEnv: [RESOLVED] }));
    await backend.wrap(request({ commandId: "second", maskedEnv: [RESOLVED] }));

    expect(srt.registered).toHaveLength(2);
    expect(srt.registered[1]?.sentinel).toBe(srt.registered[0]?.sentinel);
    expect(registry.size).toBe(1);
    expect(srt.registered[1]?.real).toBe("s3cret");
  });
});
