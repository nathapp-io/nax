/**
 * US-004 — the masked-variable plan in the command launcher.
 *
 * The launcher resolves each plan entry through the secret source, hands the
 * resolved values to the backend (`wrap`), then reads the backend's wrapper argv
 * to decide whether the runtime really applied its own dummy assignment. Every
 * masked name stays out of the launched process's environment whether or not the
 * backend masked it. A value never reaches a log line or a `SandboxRecord`.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { quote as runtimeQuote } from "@anthropic-ai/sandbox-runtime/dist/utils/shell-quote.js";
import { getSafeLogger, setAgentLogger } from "#src/infra/index";
import type { SecretRead, SecretSource } from "#src/native/credentials/secret-source";
import {
  _launcherDeps,
  type CommandLauncherOptions,
  createCommandLauncher,
  DISABLED_SANDBOX_STATE,
  type LaunchRequest,
  type SandboxBackend,
  type SandboxPolicy,
  type SandboxState,
} from "#src/sandbox/index";
import type { MaskedEnvPlan } from "#src/sandbox/launcher";
import * as launcherModule from "#src/sandbox/launcher";
import { assertDefined, makeFakeSandboxBackend, makeLogger, withDepsRestore } from "#test/helpers/index";

const KEY = "EXAMPLE_API_KEY";
const HOST = "api.example.com";
const SECRET = "s3cret";

const ROOT = "/repo";
const POLICY: SandboxPolicy = { writeRoots: [], denyWrite: [], denyRead: [], network: { allowedDomains: [HOST] } };
const LIST_STATE: SandboxState = { kind: "available", backend: "srt", network: [HOST] };
const OPEN_STATE: SandboxState = { kind: "available", backend: "srt", network: "open" };
const ENTRY = { name: KEY, injectHosts: [HOST] };

/** The wrapped argv a backend that really masked `KEY` returns (macOS shape). */
const APPLIED_ARGV = ["sh", "-c", "env EXAMPLE_API_KEY=fake_value_1 cmd"];
/** The wrapped argv the runtime writes on Linux (`--setenv NAME fake_value_…`). */
const APPLIED_BWRAP_ARGV = ["bwrap", "--setenv EXAMPLE_API_KEY fake_value_1 cmd"];
/** A wrapped argv that mentions the variable name but carries no dummy assignment. */
const UNAPPLIED_ARGV = ["sh", "-c", "curl -H $EXAMPLE_API_KEY https://api.example.com"];

type RunArgvCall = Parameters<typeof _launcherDeps.runArgv>[0];

interface CallingSource extends SecretSource {
  readonly readNames: string[];
}

function secretSource(read: (name: string) => SecretRead): CallingSource {
  const readNames: string[] = [];
  return {
    readNames,
    async read(name: string): Promise<SecretRead> {
      readNames.push(name);
      return read(name);
    },
  };
}

function valueSource(value: string = SECRET): CallingSource {
  return secretSource(() => ({ kind: "value", value }));
}

function planWith(overrides: Partial<MaskedEnvPlan> = {}): MaskedEnvPlan {
  return { entries: [ENTRY], ...overrides };
}

function backendReturning(argv: readonly string[]): ReturnType<typeof makeFakeSandboxBackend> {
  return makeFakeSandboxBackend("enforce", { argv: () => argv });
}

function stubRunArgv(): RunArgvCall[] {
  const calls: RunArgvCall[] = [];
  _launcherDeps.runArgv = async (options) => {
    calls.push(options);
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
  };
  return calls;
}

function request(overrides: Partial<LaunchRequest> = {}): LaunchRequest {
  return {
    spec: { kind: "shell", shell: "/bin/sh", command: "cmd" },
    root: ROOT,
    cwd: ROOT,
    timeoutMs: 1000,
    stripEnvVars: [],
    ...overrides,
  };
}

function launcher(options: {
  readonly state?: SandboxState;
  readonly backend?: SandboxBackend;
  readonly maskedEnv?: MaskedEnvPlan;
}) {
  const state = options.state ?? LIST_STATE;
  const base: CommandLauncherOptions = {
    state,
    ...(options.backend !== undefined ? { backend: options.backend } : {}),
    ...(state.kind === "available" ? { policyFor: async () => POLICY } : {}),
    ...(options.maskedEnv !== undefined ? { maskedEnv: options.maskedEnv } : {}),
  };
  return createCommandLauncher(base);
}

describe("US-004 masked variables in the command launcher", () => {
  withDepsRestore(_launcherDeps);

  beforeEach(() => {
    _launcherDeps.runArgv = async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false });
  });

  test("MASK_DUMMY_PREFIX is the runtime's dummy prefix", () => {
    expect(launcherModule.MASK_DUMMY_PREFIX).toBe("fake_value_");
  });

  test("AC-1: a value from the source is handed to the backend as maskedEnv", async () => {
    const backend = backendReturning(APPLIED_ARGV);
    const source = valueSource();
    const result = await launcher({
      backend,
      maskedEnv: planWith({ source }),
    }).run(request());

    expect(backend.calls).toHaveLength(1);
    expect(backend.calls[0]?.maskedEnv).toEqual([{ name: KEY, value: SECRET, injectHosts: [HOST] }]);
    expect(source.readNames).toEqual([KEY]);
    expect(result.sandbox.wrapped).toBe(true);
  });

  test("AC-2: a dummy assignment in the returned argv records masked", async () => {
    const backend = backendReturning(APPLIED_ARGV);
    const result = await launcher({ backend, maskedEnv: planWith({ source: valueSource() }) }).run(request());

    expect(result.sandbox.maskedEnv).toEqual([{ name: KEY, status: "masked" }]);
  });

  test("AC-3: a returned argv without the dummy assignment records not-applied", async () => {
    const backend = backendReturning(UNAPPLIED_ARGV);
    const result = await launcher({ backend, maskedEnv: planWith({ source: valueSource() }) }).run(request());

    expect(result.sandbox.maskedEnv).toEqual([{ name: KEY, status: "withheld", reason: "not-applied" }]);
  });

  test("AC-4: the Linux --setenv dummy assignment also records masked", async () => {
    const backend = backendReturning(APPLIED_BWRAP_ARGV);
    const result = await launcher({ backend, maskedEnv: planWith({ source: valueSource() }) }).run(request());

    expect(result.sandbox.maskedEnv).toEqual([{ name: KEY, status: "masked" }]);
  });

  test("AC-5: an open network records the variable withheld with open-network", async () => {
    const backend = backendReturning(APPLIED_ARGV);
    const result = await launcher({
      state: OPEN_STATE,
      backend,
      maskedEnv: planWith({ source: valueSource() }),
    }).run(request());

    expect(result.sandbox.maskedEnv).toEqual([{ name: KEY, status: "withheld", reason: "open-network" }]);
  });

  test("AC-6: an open-network launch never asks the source for a value", async () => {
    const source = valueSource();
    const result = await launcher({
      state: OPEN_STATE,
      backend: backendReturning(APPLIED_ARGV),
      maskedEnv: planWith({ source }),
    }).run(request());

    expect(result.sandbox.maskedEnv).toEqual([{ name: KEY, status: "withheld", reason: "open-network" }]);
    expect(source.readNames).toHaveLength(0);
  });

  test("AC-7: an open-network wrap request carries no maskedEnv property", async () => {
    const backend = backendReturning(APPLIED_ARGV);
    const result = await launcher({
      state: OPEN_STATE,
      backend,
      maskedEnv: planWith({ source: valueSource() }),
    }).run(request());

    const call = backend.calls[0];
    assertDefined(call, "the backend.wrap call");
    expect("maskedEnv" in call).toBe(false);
    expect(result.sandbox.maskedEnv).toEqual([{ name: KEY, status: "withheld", reason: "open-network" }]);
  });

  test("AC-8: a plan with no source records no-helper and does not ask for a value", async () => {
    const backend = backendReturning(APPLIED_ARGV);
    const result = await launcher({ backend, maskedEnv: planWith() }).run(request());

    expect(result.sandbox.maskedEnv).toEqual([{ name: KEY, status: "withheld", reason: "no-helper" }]);
  });

  test("AC-9: a forced reason wins over every other condition", async () => {
    const backend = backendReturning(APPLIED_ARGV);
    const result = await launcher({
      backend,
      maskedEnv: planWith({ source: valueSource(), forcedReason: "unsupported-platform" }),
    }).run(request());

    expect(result.sandbox.maskedEnv).toEqual([{ name: KEY, status: "withheld", reason: "unsupported-platform" }]);
  });

  test("AC-10: a forced-reason launch never asks the source for a value", async () => {
    const source = valueSource();
    const result = await launcher({
      backend: backendReturning(APPLIED_ARGV),
      maskedEnv: planWith({ source, forcedReason: "unsupported-platform" }),
    }).run(request());

    expect(result.sandbox.maskedEnv).toEqual([{ name: KEY, status: "withheld", reason: "unsupported-platform" }]);
    expect(source.readNames).toHaveLength(0);
  });

  test("AC-11: a declined read records the variable withheld with declined", async () => {
    const backend = backendReturning(APPLIED_ARGV);
    const result = await launcher({
      backend,
      maskedEnv: planWith({ source: secretSource(() => ({ kind: "declined" })) }),
    }).run(request());

    expect(result.sandbox.maskedEnv).toEqual([{ name: KEY, status: "withheld", reason: "declined" }]);
  });

  test("AC-12: a declined read still runs the command once", async () => {
    const runCalls = stubRunArgv();
    const result = await launcher({
      backend: backendReturning(APPLIED_ARGV),
      maskedEnv: planWith({ source: secretSource(() => ({ kind: "declined" })) }),
    }).run(request());

    expect(runCalls).toHaveLength(1);
    expect(result.sandbox.maskedEnv).toEqual([{ name: KEY, status: "withheld", reason: "declined" }]);
  });

  test("AC-13: a failed read records helper-failed", async () => {
    const backend = backendReturning(APPLIED_ARGV);
    const result = await launcher({
      backend,
      maskedEnv: planWith({ source: secretSource(() => ({ kind: "failed", detail: "x" })) }),
    }).run(request());

    expect(result.sandbox.maskedEnv).toEqual([{ name: KEY, status: "withheld", reason: "helper-failed" }]);
  });

  test("AC-14: unwrapped: true records every entry withheld with not-sandboxed", async () => {
    const backend = backendReturning(APPLIED_ARGV);
    const result = await launcher({
      backend,
      maskedEnv: planWith({ source: valueSource() }),
    }).run(request({ unwrapped: true }));

    expect(result.sandbox.maskedEnv).toEqual([{ name: KEY, status: "withheld", reason: "not-sandboxed" }]);
    expect(backend.calls).toHaveLength(0);
  });

  test("AC-15: an unwrapped: true launch never asks the source for a value", async () => {
    const source = valueSource();
    const result = await launcher({
      backend: backendReturning(APPLIED_ARGV),
      maskedEnv: planWith({ source }),
    }).run(request({ unwrapped: true }));

    expect(result.sandbox.maskedEnv).toEqual([{ name: KEY, status: "withheld", reason: "not-sandboxed" }]);
    expect(source.readNames).toHaveLength(0);
  });

  test("AC-16: an unavailable launcher records every entry withheld with not-sandboxed", async () => {
    const source = valueSource();
    const result = await launcher({
      state: { kind: "unavailable", backend: "srt", reason: "no bwrap" },
      maskedEnv: planWith({ source }),
    }).run(request());

    expect(result.sandbox.maskedEnv).toEqual([{ name: KEY, status: "withheld", reason: "not-sandboxed" }]);
    expect(source.readNames).toHaveLength(0);
  });

  test("AC-17: a disabled launcher strips every masked name from runArgv", async () => {
    const runCalls = stubRunArgv();
    const result = await launcher({
      state: DISABLED_SANDBOX_STATE,
      maskedEnv: planWith({ source: valueSource() }),
    }).run(request());

    const call = runCalls[0];
    assertDefined(call, "the runArgv call");
    expect(call.stripEnvVars).toContain(KEY);
    expect(result.sandbox.maskedEnv).toEqual([{ name: KEY, status: "withheld", reason: "not-sandboxed" }]);
  });

  test("AC-18: a masked launch adds every masked name to the request's stripEnvVars", async () => {
    const runCalls = stubRunArgv();
    await launcher({
      backend: backendReturning(APPLIED_ARGV),
      maskedEnv: planWith({ source: valueSource() }),
    }).run(request({ stripEnvVars: ["OTHER_TOKEN"] }));

    const call = runCalls[0];
    assertDefined(call, "the runArgv call");
    expect(call.stripEnvVars).toContain("OTHER_TOKEN");
    expect(call.stripEnvVars).toContain(KEY);
  });

  test("AC-19: the caller's env overlay loses every masked name", async () => {
    const runCalls = stubRunArgv();
    await launcher({
      backend: backendReturning(APPLIED_ARGV),
      maskedEnv: planWith({ source: valueSource() }),
    }).run(request({ env: { [KEY]: "leak", KEEP: "1" } }));

    const call = runCalls[0];
    assertDefined(call, "the runArgv call");
    expect(call.env).toEqual({ KEEP: "1" });
  });

  test("AC-20: a launcher without a plan records no maskedEnv property", async () => {
    const planned = await launcher({
      backend: backendReturning(APPLIED_ARGV),
      maskedEnv: planWith({ source: valueSource() }),
    }).run(request());
    const wrapped = await launcher({ backend: backendReturning(APPLIED_ARGV) }).run(request());
    const unwrapped = await launcher({ state: DISABLED_SANDBOX_STATE }).run(request());

    expect(planned.sandbox.maskedEnv).toEqual([{ name: KEY, status: "masked" }]);
    expect("maskedEnv" in wrapped.sandbox).toBe(false);
    expect("maskedEnv" in unwrapped.sandbox).toBe(false);
  });

  test("AC-21: the first withheld outcome for a name logs one warning with name and reason", async () => {
    const logger = makeLogger();
    const previous = getSafeLogger();
    setAgentLogger(logger);
    try {
      const launcherInstance = launcher({
        backend: backendReturning(APPLIED_ARGV),
        maskedEnv: planWith({ source: secretSource(() => ({ kind: "declined" })) }),
      });
      await launcherInstance.run(request());
      await launcherInstance.run(request());

      const warnings = logger.calls.filter((call) => call.level === "warn");
      expect(warnings).toHaveLength(1);
      const warning = warnings[0];
      assertDefined(warning, "the withheld warning");
      expect(warning.stage).toBe("sandbox");
      const fields = JSON.stringify(warning.data);
      expect(fields).toContain(KEY);
      expect(fields).toContain("declined");
    } finally {
      setAgentLogger(previous);
    }
  });

  test("AC-22: no logger call ever carries the masked value", async () => {
    const logger = makeLogger();
    const previous = getSafeLogger();
    setAgentLogger(logger);
    try {
      const masked = await launcher({
        backend: backendReturning(APPLIED_ARGV),
        maskedEnv: planWith({ source: valueSource() }),
      }).run(request());
      const unapplied = await launcher({
        backend: backendReturning(UNAPPLIED_ARGV),
        maskedEnv: planWith({ source: valueSource() }),
      }).run(request());

      expect(masked.sandbox.maskedEnv).toEqual([{ name: KEY, status: "masked" }]);
      expect(unapplied.sandbox.maskedEnv).toEqual([{ name: KEY, status: "withheld", reason: "not-applied" }]);
      // The withheld run proves the logger double is wired to the launcher.
      expect(logger.calls.length).toBeGreaterThan(0);
      for (const call of logger.calls) {
        const args = JSON.stringify([call.stage, call.message, call.data]);
        expect(args).not.toContain(SECRET);
      }
    } finally {
      setAgentLogger(previous);
    }
  });

  test("AC-23: the recorded sandbox serialises without the masked value", async () => {
    const result = await launcher({
      backend: backendReturning(APPLIED_ARGV),
      maskedEnv: planWith({ source: valueSource() }),
    }).run(request());

    expect(JSON.stringify(result.sandbox.maskedEnv)).not.toContain(SECRET);
    expect(JSON.stringify(result.sandbox)).not.toContain(SECRET);
  });
});

/** srt's own single-quoting of the command (`'"'"'` for an embedded quote). */
function srtQuoted(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/** The wrapped argv the runtime builds on macOS, with `prefix` ahead of the shell. */
function wrappedArgvFor(req: { readonly command: string }, prefix: string): readonly string[] {
  return ["sh", "-c", `${prefix}/usr/bin/sandbox-exec -p profile /bin/sh -c ${srtQuoted(req.command)}`];
}

describe("US-004 (B5): the dummy assignment is matched at a name boundary, never in the command", () => {
  withDepsRestore(_launcherDeps);

  beforeEach(() => {
    _launcherDeps.runArgv = async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false });
  });

  test("a suffix name is not satisfied by another variable's dummy assignment", async () => {
    const backend = backendReturning([
      "/bin/sh",
      "-c",
      "env API_KEY=fake_value_1 /usr/bin/sandbox-exec -p profile true",
    ]);
    const result = await launcher({
      backend,
      maskedEnv: {
        entries: [
          { name: "API_KEY", injectHosts: [HOST] },
          { name: "KEY", injectHosts: [HOST] },
        ],
        source: valueSource(),
      },
    }).run(request());

    expect(result.sandbox.maskedEnv).toEqual([
      { name: "API_KEY", status: "masked" },
      { name: "KEY", status: "withheld", reason: "not-applied" },
    ]);
  });

  test("the withheld suffix name still logs its warning and strips the variable", async () => {
    const logger = makeLogger();
    const previous = getSafeLogger();
    setAgentLogger(logger);
    const runCalls = stubRunArgv();
    try {
      const result = await launcher({
        backend: backendReturning(["/bin/sh", "-c", "env API_KEY=fake_value_1 /usr/bin/sandbox-exec -p profile true"]),
        maskedEnv: {
          entries: [
            { name: "API_KEY", injectHosts: [HOST] },
            { name: "KEY", injectHosts: [HOST] },
          ],
          source: valueSource(),
        },
      }).run(request());

      expect(result.sandbox.maskedEnv).toContainEqual({ name: "KEY", status: "withheld", reason: "not-applied" });
      const warnings = logger.calls.filter((call) => call.level === "warn");
      expect(warnings.map((call) => JSON.stringify(call.data))).toEqual([expect.stringContaining("KEY")]);
      expect(runCalls[0]?.stripEnvVars).toEqual(expect.arrayContaining(["API_KEY", "KEY"]));
    } finally {
      setAgentLogger(previous);
    }
  });

  test("a command whose own text reads KEY=fake_value_1 is not evidence the runtime applied a dummy", async () => {
    const backend = makeFakeSandboxBackend("enforce", {
      argv: (req) => wrappedArgvFor(req, "env "),
    });
    const result = await launcher({
      backend,
      maskedEnv: planWith({ source: valueSource() }),
    }).run(request({ spec: { kind: "shell", shell: "/bin/sh", command: "echo EXAMPLE_API_KEY=fake_value_1" } }));

    expect(result.sandbox.maskedEnv).toEqual([{ name: KEY, status: "withheld", reason: "not-applied" }]);
  });

  test("the same command is masked when the runtime really wrote the assignment", async () => {
    const backend = makeFakeSandboxBackend("enforce", {
      argv: (req) => wrappedArgvFor(req, "env EXAMPLE_API_KEY=fake_value_2 "),
    });
    const result = await launcher({
      backend,
      maskedEnv: planWith({ source: valueSource() }),
    }).run(request({ spec: { kind: "shell", shell: "/bin/sh", command: "echo EXAMPLE_API_KEY=fake_value_1" } }));

    expect(result.sandbox.maskedEnv).toEqual([{ name: KEY, status: "masked" }]);
  });

  test("a quoted command carrying the assignment is stripped from the scan too", async () => {
    const backend = makeFakeSandboxBackend("enforce", {
      argv: (req) => wrappedArgvFor(req, "env "),
    });
    const result = await launcher({
      backend,
      maskedEnv: planWith({ source: valueSource() }),
    }).run(
      request({
        spec: { kind: "shell", shell: "/bin/sh", command: "echo 'EXAMPLE_API_KEY=fake_value_1'" },
      }),
    );

    expect(result.sandbox.maskedEnv).toEqual([{ name: KEY, status: "withheld", reason: "not-applied" }]);
  });

  test("B5: the Linux proxy startup script's nesting cannot hide a missing dummy", async () => {
    const logger = makeLogger();
    const previous = getSafeLogger();
    setAgentLogger(logger);
    try {
      const backend = makeFakeSandboxBackend("enforce", {
        argv: (req) => linuxWrappedArgv(req.command),
      });
      const result = await launcher({
        backend,
        maskedEnv: planWith({ source: valueSource() }),
      }).run(
        request({
          spec: { kind: "shell", shell: "/bin/sh", command: "echo 'EXAMPLE_API_KEY=fake_value_1'" },
        }),
      );

      // No `--setenv` was installed: the command's own reading of the dummy is
      // not evidence, and the withheld warning is not suppressed.
      expect(result.sandbox.maskedEnv).toEqual([{ name: KEY, status: "withheld", reason: "not-applied" }]);
      const warnings = logger.calls.filter((call) => call.level === "warn");
      expect(warnings).toHaveLength(1);
      expect(JSON.stringify(warnings[0]?.data)).toContain("not-applied");
    } finally {
      setAgentLogger(previous);
    }
  });

  test("B5: the --setenv the runtime wrote is still recognized in the same Linux rendering", async () => {
    const backend = makeFakeSandboxBackend("enforce", {
      argv: (req) => linuxWrappedArgv(req.command, [[KEY, "fake_value_2"]]),
    });
    const result = await launcher({
      backend,
      maskedEnv: planWith({ source: valueSource() }),
    }).run(
      request({
        spec: { kind: "shell", shell: "/bin/sh", command: "echo 'EXAMPLE_API_KEY=fake_value_1'" },
      }),
    );

    expect(result.sandbox.maskedEnv).toEqual([{ name: KEY, status: "masked" }]);
  });

  test("B5: the macOS wrapper the runtime builds with its own quote is recognized", async () => {
    const backend = makeFakeSandboxBackend("enforce", {
      argv: (req) => [
        "/bin/zsh",
        "-c",
        runtimeQuote([
          "env",
          `${KEY}=fake_value_2`,
          "HTTP_PROXY=http://localhost:8080",
          "/usr/bin/sandbox-exec",
          "-p",
          "(version 1)",
          "/bin/zsh",
          "-c",
          req.command,
        ]),
      ],
    });
    const result = await launcher({
      backend,
      maskedEnv: planWith({ source: valueSource() }),
    }).run(
      request({
        spec: { kind: "shell", shell: "/bin/sh", command: "echo 'EXAMPLE_API_KEY=fake_value_1'" },
      }),
    );

    expect(result.sandbox.maskedEnv).toEqual([{ name: KEY, status: "masked" }]);
  });
});

/**
 * The wrapped argv the pinned runtime builds on Linux, from its own `quote`: the
 * command goes into the proxy startup script, that script is quoted into the
 * bwrap argument, and the arguments are quoted into one shell word again.
 */
function linuxWrappedArgv(command: string, setEnv: readonly (readonly [string, string])[] = []): readonly string[] {
  const shell = "/bin/bash";
  const innerScript = [
    "socat TCP-LISTEN:3128,fork,reuseaddr UNIX-CONNECT:/tmp/http.sock >/dev/null 2>&1 &",
    "socat TCP-LISTEN:1080,fork,reuseaddr UNIX-CONNECT:/tmp/socks.sock >/dev/null 2>&1 &",
    'trap "kill %1 %2 2>/dev/null; exit" EXIT',
    `eval ${runtimeQuote([command])}`,
  ].join("\n");
  const bwrapArgs = [
    "--new-session",
    "--die-with-parent",
    ...setEnv.flatMap(([name, value]) => ["--setenv", name, value]),
    "--dev",
    "/dev",
    "--",
    shell,
    "-c",
    `${shell} -c ${runtimeQuote([innerScript])}`,
  ];
  return [shell, "-c", runtimeQuote(["bwrap", ...bwrapArgs])];
}

describe("US-004 (B4): masking matches environment names by platform", () => {
  withDepsRestore(_launcherDeps);

  const UPPER = "API_KEY";
  const MIXED = "Api_Key";
  const upperPlan = (): MaskedEnvPlan => ({
    entries: [{ name: UPPER, injectHosts: [HOST] }],
    source: valueSource(),
  });

  beforeEach(() => {
    _launcherDeps.runArgv = async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false });
  });

  test("on win32 a differently cased overlay key is the same variable and is removed", async () => {
    _launcherDeps.platform = () => "win32";
    const runCalls = stubRunArgv();
    const result = await launcher({
      state: DISABLED_SANDBOX_STATE,
      maskedEnv: upperPlan(),
    }).run(request({ env: { [MIXED]: "leak", KEEP: "1" } }));

    const call = runCalls[0];
    assertDefined(call, "the runArgv call");
    expect(call.env).toEqual({ KEEP: "1" });
    expect(call.stripEnvVars).toContain(UPPER);
    expect(result.sandbox.maskedEnv).toEqual([{ name: UPPER, status: "withheld", reason: "not-sandboxed" }]);
  });

  test("on POSIX the same overlay key is a different variable and survives", async () => {
    _launcherDeps.platform = () => "darwin";
    const runCalls = stubRunArgv();
    await launcher({
      state: DISABLED_SANDBOX_STATE,
      maskedEnv: upperPlan(),
    }).run(request({ env: { [MIXED]: "own", KEEP: "1" } }));

    const call = runCalls[0];
    assertDefined(call, "the runArgv call");
    expect(call.env).toEqual({ [MIXED]: "own", KEEP: "1" });
  });
});
