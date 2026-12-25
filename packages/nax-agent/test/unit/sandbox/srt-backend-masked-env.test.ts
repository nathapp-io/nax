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
  /** Resolves once the nth (1-based) wrap call has been entered. */
  reached(callNumber: number): Promise<void>;
}

interface DoubleOptions {
  /** The environment object the backend reads and writes. Owned by the test. */
  readonly env?: Record<string, string | undefined>;
  /** What the nth wrap call does. Defaults to resolving a bare argv. */
  readonly onWrap?: (callIndex: number) => Promise<WrapResult>;
}

/** The runtime double. `_srtBackendDeps.platform` is pinned to darwin: no Linux ledger. */
function installSrtDouble(options: DoubleOptions = {}): SrtDouble {
  const initialize: InitConfig[] = [];
  const updates: InitConfig[] = [];
  const perCommand: (PerCommandConfig | undefined)[] = [];
  const envAtCall: Record<string, string | undefined>[] = [];
  const waiting: { callNumber: number; release: () => void }[] = [];
  let calls = 0;

  function releaseReached(): void {
    for (const waiter of waiting) if (waiter.callNumber <= calls) waiter.release();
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
        releaseReached();
        return options.onWrap === undefined ? Promise.resolve({ argv: ["wrapped"], env: {} }) : options.onWrap(calls);
      },
      annotateStderrWithSandboxFailures: (_command, stderr) => stderr,
      cleanupAfterCommand: () => {},
      reset: async () => {},
    },
  });

  return {
    initialize,
    updates,
    perCommand,
    envAtCall,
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
