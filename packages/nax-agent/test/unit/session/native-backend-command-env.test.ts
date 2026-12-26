/**
 * US-003: a session's `commandEnv` and `stripEnvVars` reach the Bash tool the
 * session advertises — directly through `buildSessionToolSupport`, and through
 * a session `nativeBackend` opens from the package's public entry.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { type AgentSession, createAgentSession, type SessionEvent } from "@nathapp/nax-agent";
import { _sessionSandboxDeps } from "#src/coding-tools/coding-tool-sandbox";
import * as codingSupport from "#src/coding-tools/coding-tool-support";
import { DEFAULT_SANDBOX_CONFIG, type SandboxConfig } from "#src/config/schemas-sandbox";
import { _argvExecDeps } from "#src/internal/argv-exec";
import { chainAskLinks } from "#src/permissions/index";
import { nativeBackend } from "#src/session/native-backend";
import type { NativeBackendOptions } from "#src/session/native-backend-options";
import { buildSessionToolSupport, type SessionToolSupportArgs } from "#src/session/session-tool-support";
import type { ProtectedPathsPolicy } from "#src/tools/protected-paths";
import {
  installScriptedProvider,
  MODEL,
  resetScriptedProvider,
  sessionOptions,
  textRound,
  toolRound,
  turnEndOf,
} from "#test/helpers/agent-session";
import {
  assertDefined,
  cleanupTempDir,
  makeSpawn,
  makeTempDir,
  stubSessionSandboxDeps,
  withDepsRestore,
  withSessionSandboxSeam,
} from "#test/helpers/index";

const EMPTY: ProtectedPathsPolicy = { gitExcludePathspecs: [], gitIgnorePatterns: [] };
const tempDirs: string[] = [];

function makeTestDir(prefix: string): string {
  const dir = makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) cleanupTempDir(dir);
});

function baseArgs(extra: Partial<SessionToolSupportArgs> = {}): SessionToolSupportArgs {
  return {
    profile: "full",
    root: makeTestDir("nax-command-env-"),
    sessionName: "s1",
    protectedPaths: EMPTY,
    bashApproval: "raw",
    launcher: undefined,
    askResolver: chainAskLinks([]),
    interceptor: undefined,
    ...extra,
  };
}

/** The argument `buildSessionToolSupport` handed `buildCodingToolSupport`. */
function codingSupportArg(
  extra: Partial<SessionToolSupportArgs>,
): Parameters<typeof codingSupport.buildCodingToolSupport>[0] {
  const spy = spyOn(codingSupport, "buildCodingToolSupport");
  let arg: Parameters<typeof codingSupport.buildCodingToolSupport>[0] | undefined;
  try {
    buildSessionToolSupport(baseArgs(extra));
    arg = spy.mock.calls[0]?.[0];
  } finally {
    // Restoring a spy clears its recorded calls, so the argument is read first.
    spy.mockRestore();
  }
  if (arg === undefined) throw new Error("buildCodingToolSupport was not called");
  return arg;
}

describe("buildSessionToolSupport: command environment", () => {
  withDepsRestore(_argvExecDeps);

  test("AC-1: commandEnv reaches the Bash tool's spawn environment", async () => {
    const { support } = buildSessionToolSupport(baseArgs({ commandEnv: { EXAMPLE_REGION: "eu-west-1" } }));
    const stub = makeSpawn(() => "");
    _argvExecDeps.spawn = stub.spawn;
    const outcome = await support.runtime.callTool("Bash", { command: "true" });
    expect(outcome.kind).toBe("ok");
    expect(stub.calls).toHaveLength(1);
    expect(stub.lastEnv().EXAMPLE_REGION).toBe("eu-west-1");
  });

  test("AC-2: stripEnvVars removes the hosting process's variable from the spawn environment", async () => {
    const saved = process.env.HOST_ONLY_TOKEN;
    process.env.HOST_ONLY_TOKEN = "host-secret";
    try {
      const { support } = buildSessionToolSupport(baseArgs({ stripEnvVars: ["HOST_ONLY_TOKEN"] }));
      const stub = makeSpawn(() => "");
      _argvExecDeps.spawn = stub.spawn;
      const outcome = await support.runtime.callTool("Bash", { command: "true" });
      expect(outcome.kind).toBe("ok");
      const spawn = stub.calls[0];
      assertDefined(spawn, "the Bash spawn");
      expect(spawn.opts.env).toBeDefined();
      expect(stub.lastEnv().HOST_ONLY_TOKEN).toBeUndefined();
      // The env really was built from process.env, so the absence above is the strip.
      expect(stub.lastEnv().PATH).toBeDefined();
    } finally {
      if (saved === undefined) delete process.env.HOST_ONLY_TOKEN;
      else process.env.HOST_ONLY_TOKEN = saved;
    }
  });

  test("AC-3: masked names lead, the host's names follow, without duplicates", () => {
    const masked: SandboxConfig = {
      ...DEFAULT_SANDBOX_CONFIG,
      credentials: { maskedEnv: [{ name: "EXAMPLE_API_KEY", injectHosts: ["api.example.com"] }] },
    };
    const arg = codingSupportArg({ sandboxConfig: masked, stripEnvVars: ["HOST_ONLY_TOKEN", "EXAMPLE_API_KEY"] });
    expect(arg.stripEnvVars).toEqual(["EXAMPLE_API_KEY", "HOST_ONLY_TOKEN"]);
  });

  test("AC-4: neither option and no masked credential leaves no stripEnvVars property", () => {
    const arg = codingSupportArg({ sandboxConfig: DEFAULT_SANDBOX_CONFIG });
    expect(Object.hasOwn(arg, "stripEnvVars")).toBe(false);
  });

  test("AC-5: an empty stripEnvVars passes no stripEnvVars property", () => {
    const arg = codingSupportArg({ sandboxConfig: DEFAULT_SANDBOX_CONFIG, commandEnv: {}, stripEnvVars: [] });
    expect(Object.hasOwn(arg, "stripEnvVars")).toBe(false);
  });

  test("AC-6: an empty commandEnv passes no commandEnv property", () => {
    const arg = codingSupportArg({ sandboxConfig: DEFAULT_SANDBOX_CONFIG, commandEnv: {}, stripEnvVars: [] });
    expect(Object.hasOwn(arg, "commandEnv")).toBe(false);
  });
});

describe("native backend session command environment", () => {
  withDepsRestore(_sessionSandboxDeps);
  withDepsRestore(_argvExecDeps);
  withSessionSandboxSeam(_sessionSandboxDeps);
  const sessions: AgentSession[] = [];

  afterEach(async () => {
    try {
      await Promise.all(sessions.splice(0).map((session) => session.close()));
    } finally {
      resetScriptedProvider();
    }
  });

  /** One Bash tool call in a fresh session, returning the spawn the call made. */
  async function bashSpawnFor(options: Partial<NativeBackendOptions>) {
    stubSessionSandboxDeps(_sessionSandboxDeps);
    const provider = installScriptedProvider();
    const session = await createAgentSession(
      sessionOptions({
        profile: "full",
        workdir: makeTestDir("nax-command-env-session-"),
        backend: nativeBackend({ model: MODEL, bashApproval: "raw", ...options }),
      }),
    );
    sessions.push(session);
    const stub = makeSpawn(() => "");
    _argvExecDeps.spawn = stub.spawn;
    provider.push(toolRound([{ id: "bash-1", name: "Bash", input: { command: "true" } }]), textRound("ran it"));
    const events: SessionEvent[] = [];
    for await (const event of session.send("run the command")) events.push(event);
    expect(turnEndOf(events).status).toBe("completed");
    const spawn = stub.calls[0];
    if (spawn === undefined) throw new Error("the Bash call did not spawn");
    return { stub, spawn };
  }

  test("AC-7: a commandEnv entry reaches the Bash tool of a native session", async () => {
    const { stub, spawn } = await bashSpawnFor({ commandEnv: { EXAMPLE_REGION: "eu-west-1" } });
    expect(spawn.opts.env).toBeDefined();
    expect(stub.lastEnv().EXAMPLE_REGION).toBe("eu-west-1");
  });

  test("AC-8: stripEnvVars keeps the hosting process's variable out of a native session's Bash spawn", async () => {
    const saved = process.env.HOST_ONLY_TOKEN;
    process.env.HOST_ONLY_TOKEN = "host-secret";
    try {
      const { stub, spawn } = await bashSpawnFor({ stripEnvVars: ["HOST_ONLY_TOKEN"] });
      expect(spawn.opts.env).toBeDefined();
      expect(stub.lastEnv().HOST_ONLY_TOKEN).toBeUndefined();
      expect(stub.lastEnv().PATH).toBeDefined();
    } finally {
      if (saved === undefined) delete process.env.HOST_ONLY_TOKEN;
      else process.env.HOST_ONLY_TOKEN = saved;
    }
  });
});
