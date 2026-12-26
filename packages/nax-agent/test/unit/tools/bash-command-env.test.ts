/**
 * US-001 — `commandEnv` on the Bash tool.
 *
 * The environment order for one Bash command: hosting env, stripped by
 * `stripEnvVars`, the `agentOutputOverlay` `AGENT=1` rule, and every
 * `commandEnv` entry last. Steps 3 and 4 form the one `env` record passed to
 * `_bashToolDeps.runArgv` or `launcher.run`; when both produce no entry no
 * `env` key is passed at all.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { buildCodingToolSupport } from "#src/coding-tools/coding-tool-support";
import { getSafeLogger, setAgentLogger } from "#src/infra/index";
import { _agentOutputEnvDeps } from "#src/internal/agent-output-env";
import type { RunArgvOptions } from "#src/internal/argv-exec";
import { _argvExecDeps } from "#src/internal/argv-exec";
import type { CommandLauncher, LaunchRequest, SandboxPolicy } from "#src/sandbox/index";
import { _launcherDeps, createCommandLauncher, DISABLED_SANDBOX_STATE } from "#src/sandbox/index";
import type { MaskedEnvPlan } from "#src/sandbox/launcher";
import type { BackgroundCommandPort } from "#src/tools/bash-background";
import { _bashToolDeps, createBashTool } from "#src/tools/index";
import {
  assertDefined,
  cleanupTempDir,
  makeFakeSandboxBackend,
  makeLogger,
  makeSpawn,
  makeTempDir,
  withDepsRestore,
} from "#test/helpers/index";

let root: string;
let calls: RunArgvOptions[];

beforeEach(() => {
  root = makeTempDir("bash-command-env-");
  calls = [];
});

afterEach(() => cleanupTempDir(root));

const ctx = () => ({ root, resolvedPaths: [], maxBytes: 40_000, maxFileBytes: 2_000_000 });

function stubRunArgv(result: Partial<Awaited<ReturnType<typeof _bashToolDeps.runArgv>>> = {}): void {
  _bashToolDeps.runArgv = async (options) => {
    calls.push(options);
    return { exitCode: 0, stdout: "out", stderr: "", timedOut: false, ...result };
  };
}

/** A launcher that records every request and reports a clean run. */
function recordingLauncher(requests: LaunchRequest[]): CommandLauncher {
  return {
    state: DISABLED_SANDBOX_STATE,
    async run(req) {
      requests.push(req);
      return {
        exitCode: 0,
        stdout: "out",
        stderr: "",
        timedOut: false,
        executed: ["/bin/sh", "-c", "true"],
        sandbox: { backend: "none", wrapped: false },
      };
    },
  };
}

describe("US-001 — Bash commandEnv", () => {
  withDepsRestore(_bashToolDeps, ["runArgv"]);
  withDepsRestore(_agentOutputEnvDeps, ["processEnv"]);

  const noMarker = (): Record<string, string | undefined> => ({ PATH: "/usr/bin" });

  test("AC-1: without a launcher, runArgv receives the commandEnv entry in env", async () => {
    _agentOutputEnvDeps.processEnv = noMarker;
    stubRunArgv();
    await createBashTool({ commandEnv: { EXAMPLE_REGION: "eu-west-1" } }).run({ command: "true" }, ctx());
    assertDefined(calls[0], "the runArgv call");
    expect(calls[0].env?.EXAMPLE_REGION).toBe("eu-west-1");
  });

  test("AC-2: with a launcher, launcher.run receives the commandEnv entry in env", async () => {
    _agentOutputEnvDeps.processEnv = noMarker;
    const requests: LaunchRequest[] = [];
    await createBashTool({
      commandEnv: { EXAMPLE_REGION: "eu-west-1" },
      launcher: recordingLauncher(requests),
    }).run({ command: "true" }, ctx());
    assertDefined(requests[0], "the launch request");
    expect(requests[0].env?.EXAMPLE_REGION).toBe("eu-west-1");
  });

  test("AC-3: commandEnv layers over the AGENT=1 overlay", async () => {
    _agentOutputEnvDeps.processEnv = () => ({});
    stubRunArgv();
    await createBashTool({ commandEnv: { EXAMPLE_REGION: "eu-west-1" } }).run({ command: "true" }, ctx());
    expect(calls[0]?.env).toEqual({ AGENT: "1", EXAMPLE_REGION: "eu-west-1" });
  });

  test("AC-4: commandEnv wins over the AGENT=1 overlay for the same name", async () => {
    _agentOutputEnvDeps.processEnv = () => ({});
    stubRunArgv();
    await createBashTool({ commandEnv: { AGENT: "0" } }).run({ command: "true" }, ctx());
    expect(calls[0]?.env?.AGENT).toBe("0");
  });

  test("AC-5: an inherited CLAUDECODE marker suppresses the overlay; commandEnv still applies", async () => {
    _agentOutputEnvDeps.processEnv = () => ({ CLAUDECODE: "1" });
    stubRunArgv();
    await createBashTool({ commandEnv: { EXAMPLE_REGION: "eu-west-1" } }).run({ command: "true" }, ctx());
    expect(calls[0]?.env).toEqual({ EXAMPLE_REGION: "eu-west-1" });
  });

  test("AC-6: with no overlay and an empty commandEnv, runArgv receives no env key", async () => {
    _agentOutputEnvDeps.processEnv = () => ({ CLAUDECODE: "1" });
    stubRunArgv();
    await createBashTool({ commandEnv: {} }).run({ command: "true" }, ctx());
    assertDefined(calls[0], "the runArgv call");
    expect("env" in calls[0]).toBe(false);
  });

  test("AC-7: without commandEnv the AGENT=1 overlay is unchanged", async () => {
    _agentOutputEnvDeps.processEnv = () => ({});
    stubRunArgv();
    await createBashTool().run({ command: "true" }, ctx());
    expect(calls[0]?.env).toEqual({ AGENT: "1" });
  });

  test("AC-8: stripEnvVars is passed beside env, and commandEnv still sets the stripped name", async () => {
    _agentOutputEnvDeps.processEnv = noMarker;
    stubRunArgv();
    await createBashTool({
      stripEnvVars: ["EXAMPLE_REGION"],
      commandEnv: { EXAMPLE_REGION: "eu-west-1" },
    }).run({ command: "true" }, ctx());
    assertDefined(calls[0], "the runArgv call");
    expect(calls[0].stripEnvVars).toEqual(["EXAMPLE_REGION"]);
    expect(calls[0].env?.EXAMPLE_REGION).toBe("eu-west-1");
  });

  test("AC-9: an unsandboxed call reaches the launcher with unwrapped true and the commandEnv env", async () => {
    _agentOutputEnvDeps.processEnv = noMarker;
    const requests: LaunchRequest[] = [];
    await createBashTool({
      commandEnv: { EXAMPLE_REGION: "eu-west-1" },
      launcher: recordingLauncher(requests),
      unsandboxedCommands: true,
    }).run({ command: "true", unsandboxed: true }, ctx());
    assertDefined(requests[0], "the launch request");
    expect(requests[0].unwrapped).toBe(true);
    expect(requests[0].env?.EXAMPLE_REGION).toBe("eu-west-1");
  });

  test("AC-10: a background command reaches runArgv with the commandEnv env", async () => {
    _agentOutputEnvDeps.processEnv = noMarker;
    const port: BackgroundCommandPort = {
      adopt: () => ({ id: "bash-1a2b3c4d", append: () => {} }),
      foreground: () => () => {},
    };
    stubRunArgv();
    const result = await createBashTool({
      background: port,
      commandEnv: { EXAMPLE_REGION: "eu-west-1" },
    }).run({ command: "true", runInBackground: true }, ctx());
    expect(result.content).toBe("started in the background as bash-1a2b3c4d");
    // The background launch is scheduled on the microtask queue; drain it.
    for (let i = 0; i < 20 && calls.length === 0; i++) await Promise.resolve();
    assertDefined(calls[0], "the background runArgv call");
    expect(calls[0].env?.EXAMPLE_REGION).toBe("eu-west-1");
  });
});

describe("US-001 — no commandEnv leaks into the result or the logger", () => {
  withDepsRestore(_bashToolDeps, ["runArgv"]);

  test("AC-14: the command is given the value and the result JSON does not contain it", async () => {
    stubRunArgv({ stdout: "" });
    const result = await createBashTool({ commandEnv: { EXAMPLE_REGION: "value-7f3a" } }).run(
      { command: "true" },
      ctx(),
    );
    assertDefined(calls[0], "the runArgv call");
    expect(calls[0].env?.EXAMPLE_REGION).toBe("value-7f3a");
    expect(JSON.stringify(result)).not.toContain("value-7f3a");
  });

  test("AC-15: no logger call includes the commandEnv value", async () => {
    const previous = getSafeLogger();
    const logger = makeLogger();
    setAgentLogger(logger);
    try {
      stubRunArgv({ stdout: "" });
      await createBashTool({ commandEnv: { EXAMPLE_REGION: "value-7f3a" } }).run({ command: "true" }, ctx());
      assertDefined(calls[0], "the runArgv call");
      expect(calls[0].env?.EXAMPLE_REGION).toBe("value-7f3a");
      for (const call of logger.calls) {
        expect(JSON.stringify(call)).not.toContain("value-7f3a");
      }
    } finally {
      setAgentLogger(previous);
    }
  });
});

describe("US-001 — commandEnv through buildCodingToolSupport", () => {
  withDepsRestore(_argvExecDeps, ["spawn"]);
  withDepsRestore(_agentOutputEnvDeps, ["processEnv"]);

  const supportedBash = (extra: Partial<Parameters<typeof buildCodingToolSupport>[0]> = {}) => {
    mkdirSync(join(root, ".git"), { recursive: true });
    const support = buildCodingToolSupport({
      root,
      declared: ["Bash"],
      grants: [{ tool: "Bash", patterns: ["*"] }],
      ...extra,
    });
    assertDefined(support, "a support with a granted Bash tool");
    return support;
  };

  test("AC-11: a commandEnv entry passed to buildCodingToolSupport reaches the spawned env", async () => {
    _agentOutputEnvDeps.processEnv = () => ({ PATH: "/usr/bin" });
    const stub = makeSpawn(() => "");
    _argvExecDeps.spawn = stub.spawn;
    const support = supportedBash({ commandEnv: { EXAMPLE_REGION: "eu-west-1" } });
    const outcome = await support.runtime.callTool("Bash", { command: "true" });
    expect(outcome.kind).toBe("ok");
    assertDefined(stub.calls[0], "the spawn call");
    expect(stub.lastEnv().EXAMPLE_REGION).toBe("eu-west-1");
  });

  test("AC-12: without commandEnv the spawned env has no EXAMPLE_REGION", async () => {
    _agentOutputEnvDeps.processEnv = () => ({ PATH: "/usr/bin" });
    const stub = makeSpawn(() => "");
    _argvExecDeps.spawn = stub.spawn;
    const previous = process.env.EXAMPLE_REGION;
    delete process.env.EXAMPLE_REGION;
    try {
      const support = supportedBash();
      const outcome = await support.runtime.callTool("Bash", { command: "true" });
      expect(outcome.kind).toBe("ok");
      assertDefined(stub.calls[0], "the spawn call");
      expect(stub.lastEnv().EXAMPLE_REGION).toBeUndefined();
    } finally {
      if (previous !== undefined) process.env.EXAMPLE_REGION = previous;
    }
  });
});

describe("US-001 F1 — a commandEnv entry named __proto__ reaches the child", () => {
  withDepsRestore(_bashToolDeps, ["runArgv"]);
  withDepsRestore(_argvExecDeps, ["spawn"]);
  withDepsRestore(_agentOutputEnvDeps, ["processEnv"]);

  test("the __proto__ entry is an own env property handed to the spawn", async () => {
    _agentOutputEnvDeps.processEnv = () => ({ PATH: "/usr/bin" });
    const stub = makeSpawn(() => "");
    _argvExecDeps.spawn = stub.spawn;
    const commandEnv: Readonly<Record<string, string>> = { ["__proto__"]: "proto-value" };
    const result = await createBashTool({ commandEnv }).run({ command: "true" }, ctx());
    expect(result.isError).toBe(false);
    assertDefined(stub.calls[0], "the spawn call");
    const env = stub.lastEnv();
    expect(Object.getOwnPropertyDescriptor(env, "__proto__")?.value).toBe("proto-value");
    expect(Object.getPrototypeOf(env)).toBe(Object.prototype);
  });
});

describe("US-001 B1 — a __proto__ commandEnv entry survives a masking launcher", () => {
  withDepsRestore(_bashToolDeps, ["runArgv"]);
  withDepsRestore(_launcherDeps, ["runArgv"]);
  withDepsRestore(_agentOutputEnvDeps, ["processEnv"]);

  const MASKED = "EXAMPLE_API_KEY";
  const HOST = "api.example.com";
  const POLICY: SandboxPolicy = {
    writeRoots: [],
    denyWrite: [],
    denyRead: [],
    network: { allowedDomains: [HOST] },
  };
  const MASKING_PLAN: MaskedEnvPlan = {
    entries: [{ name: MASKED, injectHosts: [HOST] }],
    source: { read: async () => ({ kind: "value", value: "s3cret" }) },
  };

  const commandEnvWithProto = (): Readonly<Record<string, string>> => ({
    ["__proto__"]: "proto-value",
    EXAMPLE_REGION: "eu-west-1",
  });

  function stubLauncherRunArgv(calls: RunArgvOptions[]): void {
    _launcherDeps.runArgv = async (options) => {
      calls.push(options);
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    };
  }

  test("wrapped: the __proto__ entry stays an own property of the env handed to runArgv", async () => {
    _agentOutputEnvDeps.processEnv = () => ({ PATH: "/usr/bin" });
    const runCalls: RunArgvOptions[] = [];
    stubLauncherRunArgv(runCalls);
    const launcher = createCommandLauncher({
      state: { kind: "available", backend: "srt", network: [HOST] },
      backend: makeFakeSandboxBackend("enforce", {
        argv: () => ["sh", "-c", "env EXAMPLE_API_KEY=fake_value_1 true"],
      }),
      policyFor: async () => POLICY,
      maskedEnv: MASKING_PLAN,
    });

    const result = await createBashTool({ commandEnv: commandEnvWithProto(), launcher }).run(
      { command: "true" },
      ctx(),
    );

    expect(result.isError).toBe(false);
    assertDefined(runCalls[0], "the wrapped runArgv call");
    const env = runCalls[0].env;
    assertDefined(env, "the wrapped env overlay");
    expect(Object.getOwnPropertyDescriptor(env, "__proto__")?.value).toBe("proto-value");
    expect(env.EXAMPLE_REGION).toBe("eu-west-1");
  });

  test("unwrapped: the __proto__ entry stays an own property of the env handed to runArgv", async () => {
    _agentOutputEnvDeps.processEnv = () => ({ PATH: "/usr/bin" });
    const runCalls: RunArgvOptions[] = [];
    stubLauncherRunArgv(runCalls);
    const launcher = createCommandLauncher({
      state: DISABLED_SANDBOX_STATE,
      maskedEnv: MASKING_PLAN,
    });

    const result = await createBashTool({ commandEnv: commandEnvWithProto(), launcher }).run(
      { command: "true" },
      ctx(),
    );

    expect(result.isError).toBe(false);
    assertDefined(runCalls[0], "the unwrapped runArgv call");
    const env = runCalls[0].env;
    assertDefined(env, "the unwrapped env overlay");
    expect(Object.getOwnPropertyDescriptor(env, "__proto__")?.value).toBe("proto-value");
    expect(env.EXAMPLE_REGION).toBe("eu-west-1");
  });
});
