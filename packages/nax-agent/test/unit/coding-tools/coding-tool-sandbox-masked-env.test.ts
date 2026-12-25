/**
 * US-005 — `resolveSessionSandbox` builds the masked-variable plan from the
 * session's sandbox config and hands it to every launcher it creates, with the
 * session's secret source and the win32 withholding rule.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  _launcherDeps,
  _sessionSandboxDeps,
  DEFAULT_SANDBOX_CONFIG,
  defaultSecretSource,
  EMPTY_OWNED_PATHS_POLICY,
  type LaunchRequest,
  resolveSessionSandbox,
  type SandboxConfig,
  type SecretRead,
  type SecretSource,
} from "@nathapp/nax-agent/internal";
import {
  cleanupTempDir,
  makeTempDir,
  stubSessionSandboxDeps,
  testProtectedPaths,
  withDepsRestore,
  withSessionSandboxSeam,
} from "#test/helpers/index";

const HOST = "api.example.com";
const KEY = "EXAMPLE_API_KEY";

/** The session config every AC shares: an allow-list and one masked entry. */
const CONFIG: SandboxConfig = {
  ...DEFAULT_SANDBOX_CONFIG,
  enabled: true,
  network: { allowedDomains: [HOST] },
  credentials: { maskedEnv: [{ name: KEY, injectHosts: [HOST] }] },
};

interface RecordingSource extends SecretSource {
  readonly names: string[];
}

function recordingSource(read: (name: string) => SecretRead): RecordingSource {
  const names: string[] = [];
  return {
    names,
    async read(name: string): Promise<SecretRead> {
      names.push(name);
      return read(name);
    },
  };
}

type RunArgvCall = Parameters<typeof _launcherDeps.runArgv>[0];

describe("resolveSessionSandbox — US-005 masked environment variables", () => {
  withDepsRestore(_sessionSandboxDeps);
  withDepsRestore(_launcherDeps);
  withSessionSandboxSeam(_sessionSandboxDeps);

  let root: string;
  beforeEach(() => {
    root = makeTempDir("session-sbx-masked-");
    _launcherDeps.runArgv = async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false });
  });
  afterEach(() => cleanupTempDir(root));

  function request(): LaunchRequest {
    return {
      spec: { kind: "shell", shell: "/bin/sh", command: "true" },
      root,
      cwd: root,
      timeoutMs: 5000,
      stripEnvVars: [],
    };
  }

  test("AC-1: an injected secretSource is read for the configured masked variable", async () => {
    stubSessionSandboxDeps(_sessionSandboxDeps);
    const source = recordingSource(() => ({ kind: "value", value: "s3cret" }));
    const launcher = await resolveSessionSandbox({
      config: CONFIG,
      root,
      needsLauncher: true,
      protectedPaths: testProtectedPaths(),
      ownedPaths: EMPTY_OWNED_PATHS_POLICY,
      secretSource: source,
    });

    await launcher.run(request());

    expect(source.names).toEqual([KEY]);
  });

  test("AC-2: without an injected source, _sessionSandboxDeps.secretSource supplies it", async () => {
    stubSessionSandboxDeps(_sessionSandboxDeps);
    const source = recordingSource(() => ({ kind: "value", value: "s3cret" }));
    _sessionSandboxDeps.secretSource = async () => source;
    const launcher = await resolveSessionSandbox({
      config: CONFIG,
      root,
      needsLauncher: true,
      protectedPaths: testProtectedPaths(),
      ownedPaths: EMPTY_OWNED_PATHS_POLICY,
    });

    await launcher.run(request());

    expect(source.names).toEqual([KEY]);
  });

  test("AC-3: a disabled sandbox still strips the masked name from runArgv", async () => {
    stubSessionSandboxDeps(_sessionSandboxDeps);
    _sessionSandboxDeps.secretSource = async () => undefined;
    const calls: RunArgvCall[] = [];
    _launcherDeps.runArgv = async (options) => {
      calls.push(options);
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    };
    const launcher = await resolveSessionSandbox({
      config: { ...CONFIG, enabled: false },
      root,
      needsLauncher: true,
      protectedPaths: testProtectedPaths(),
      ownedPaths: EMPTY_OWNED_PATHS_POLICY,
    });

    await launcher.run(request());

    expect(launcher.state).toEqual({ kind: "disabled" });
    expect(calls[0]?.stripEnvVars).toContain(KEY);
  });

  test("AC-4: an unavailable probe records the masked variable withheld as not-sandboxed", async () => {
    stubSessionSandboxDeps(_sessionSandboxDeps);
    _sessionSandboxDeps.probe = async () => ({ available: false, reason: "no bwrap" });
    _sessionSandboxDeps.secretSource = async () => undefined;
    const launcher = await resolveSessionSandbox({
      config: CONFIG,
      root,
      needsLauncher: true,
      protectedPaths: testProtectedPaths(),
      ownedPaths: EMPTY_OWNED_PATHS_POLICY,
    });

    const result = await launcher.run(request());

    expect(result.sandbox.maskedEnv).toEqual([{ name: KEY, status: "withheld", reason: "not-sandboxed" }]);
  });

  test("AC-5: on win32 the masked variable is withheld as unsupported-platform", async () => {
    stubSessionSandboxDeps(_sessionSandboxDeps, { platform: "win32" });
    const source = recordingSource(() => ({ kind: "value", value: "s3cret" }));
    const launcher = await resolveSessionSandbox({
      config: CONFIG,
      root,
      needsLauncher: true,
      protectedPaths: testProtectedPaths(),
      ownedPaths: EMPTY_OWNED_PATHS_POLICY,
      secretSource: source,
    });

    const result = await launcher.run(request());

    expect(result.sandbox.maskedEnv).toEqual([{ name: KEY, status: "withheld", reason: "unsupported-platform" }]);
    expect(source.names).toEqual([]);
  });

  test("AC-6: a config with no credentials records no sandbox.maskedEnv property", async () => {
    stubSessionSandboxDeps(_sessionSandboxDeps);
    _sessionSandboxDeps.secretSource = async () => undefined;
    const launcher = await resolveSessionSandbox({
      config: { ...DEFAULT_SANDBOX_CONFIG, enabled: true },
      root,
      needsLauncher: true,
      protectedPaths: testProtectedPaths(),
      ownedPaths: EMPTY_OWNED_PATHS_POLICY,
    });

    const result = await launcher.run(request());

    expect(result.sandbox.wrapped).toBe(true);
    expect("maskedEnv" in result.sandbox).toBe(false);
  });

  test("AC-7: the default _sessionSandboxDeps.secretSource is defaultSecretSource", () => {
    expect(_sessionSandboxDeps.secretSource).toBe(defaultSecretSource);
  });
});
