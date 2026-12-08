import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { cleanupTempDir, makeNaxConfig, makeTempDir } from "@test/helpers";
import chalk from "chalk";
import {
  applyRunCliOverrides,
  parseRunPreconditionFlags,
  type RunActionOptions,
  refuseInvalidPublishOverride,
  resolveRunProjectContext,
  // biome-ignore lint/style/noRestrictedImports: CLI entry helpers live in bin/, outside the @/ source alias.
} from "../../../bin/run-action";

function options(overrides: Partial<RunActionOptions> = {}): RunActionOptions {
  return { feature: "demo", dir: "/tmp", dryRun: false, ...overrides };
}

const maxMessage = "nax run -m/--max-iterations was removed: workflow mode bounds a run by its stories";
const parallelMessage = "nax run --parallel was removed: workflow mode runs stories one at a time";
const noBatchMessage = "nax run --no-batch was removed: workflow mode runs stories one at a time";
const noContextMessage = "nax run --no-context was removed: workflow mode builds each prompt's context itself";

describe("parseRunPreconditionFlags", () => {
  const exitError = new Error("exit");
  let stderr: ReturnType<typeof spyOn<typeof console, "error">>;
  let exit: ReturnType<typeof spyOn<typeof process, "exit">>;
  const colorLevel = chalk.level;

  beforeEach(() => {
    chalk.level = 1;
    stderr = spyOn(console, "error").mockImplementation(() => {});
    exit = spyOn(process, "exit").mockImplementation(() => {
      throw exitError;
    });
  });
  afterEach(() => {
    stderr.mockRestore();
    exit.mockRestore();
    chalk.level = colorLevel;
  });

  test.each([
    ["AC-1", { maxIterations: "5" }, maxMessage],
    ["AC-2", { parallel: "2" }, parallelMessage],
    ["AC-3", { maxIterations: "5", parallel: "2" }, maxMessage],
    ["defined empty -m", { maxIterations: "" }, maxMessage],
    ["defined empty parallel", { parallel: "" }, parallelMessage],
  ])("%s: rejects removed flags in order with red stderr and exit 1", (_name, flags, message) => {
    expect(() => parseRunPreconditionFlags(options(flags))).toThrow(exitError);
    expect(stderr.mock.calls).toEqual([[`\u001b[31m${message}\u001b[39m`]]);
    expect(exit.mock.calls).toEqual([[1]]);
  });

  // US-001 AC-1 / AC-2: --no-batch is a removal message, not a silent no-op.
  test("US-001 AC-1 + AC-2: --no-batch prints the removal message in red once and exits 1", () => {
    expect(() => parseRunPreconditionFlags(options({ batch: false }))).toThrow(exitError);
    expect(stderr.mock.calls).toEqual([[`\u001b[31m${noBatchMessage}\u001b[39m`]]);
    expect(exit.mock.calls).toEqual([[1]]);
  });

  // US-001 AC-3 / AC-4: the --parallel check keeps precedence over --no-batch.
  test("US-001 AC-3 + AC-4: --parallel wins over --no-batch, exiting 1 on the --parallel message", () => {
    expect(() => parseRunPreconditionFlags(options({ batch: false, parallel: "2" }))).toThrow(exitError);
    expect(stderr.mock.calls).toEqual([[`\u001b[31m${parallelMessage}\u001b[39m`]]);
    expect(exit.mock.calls).toEqual([[1]]);
  });

  // US-001 AC-11: -m keeps precedence over both --parallel and --no-batch.
  test("US-001 AC-11: -m wins over --parallel and --no-batch", () => {
    expect(() => parseRunPreconditionFlags(options({ maxIterations: "5", parallel: "2", batch: false }))).toThrow(
      exitError,
    );
    expect(stderr.mock.calls).toEqual([[`\u001b[31m${maxMessage}\u001b[39m`]]);
    expect(exit.mock.calls).toEqual([[1]]);
  });

  test("AC-1: rejects removed --no-context with red stderr and exit 1", () => {
    expect(() => parseRunPreconditionFlags(options({ context: false }))).toThrow(exitError);
    expect(stderr.mock.calls).toEqual([[`\u001b[31m${noContextMessage}\u001b[39m`]]);
    expect(exit.mock.calls).toEqual([[1]]);
  });

  test("AC-2: does not reject --context", () => {
    expect(parseRunPreconditionFlags(options({ context: true }))).toEqual({ chatAsksDir: undefined });
    expect(exit).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
  });

  test("does not reject batch: true (commander's --no-batch default)", () => {
    expect(parseRunPreconditionFlags(options({ batch: true }))).toEqual({ chatAsksDir: undefined });
    expect(exit).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
  });

  test("AC-4: returns only chatAsksDir without exiting", () => {
    const result = parseRunPreconditionFlags(options());
    expect(Object.keys(result)).toEqual(["chatAsksDir"]);
    expect(result.chatAsksDir).toBeUndefined();
    expect(exit).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
  });

  test("preserves chat-asks parsing", () => {
    expect(parseRunPreconditionFlags(options({ chatAsks: "/tmp/asks" }))).toEqual({ chatAsksDir: "/tmp/asks" });
    expect(() => parseRunPreconditionFlags(options({ chatAsks: "" }))).toThrow(exitError);
    expect(stderr).toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(1);
  });
});

describe("applyRunCliOverrides", () => {
  test("preserves agent and max-cost overrides", () => {
    const defaultsBefore = structuredClone(makeNaxConfig());
    // CLI overrides mutate nested objects; the factory shares untouched default branches.
    const config = structuredClone(makeNaxConfig());
    const result = applyRunCliOverrides(config, options({ agent: "codex", maxCost: "12.5" }));
    expect(result.agent?.default).toBe("codex");
    expect(result.execution.costLimit).toBe(12.5);
    expect(makeNaxConfig()).toEqual(defaultsBefore);
  });
});

describe("refuseInvalidPublishOverride (US-001)", () => {
  const exitError = new Error("exit");
  let stderr: ReturnType<typeof spyOn<typeof console, "error">>;
  let exit: ReturnType<typeof spyOn<typeof process, "exit">>;
  const colorLevel = chalk.level;

  beforeEach(() => {
    chalk.level = 1;
    stderr = spyOn(console, "error").mockImplementation(() => {});
    exit = spyOn(process, "exit").mockImplementation(() => {
      throw exitError;
    });
  });
  afterEach(() => {
    stderr.mockRestore();
    exit.mockRestore();
    chalk.level = colorLevel;
  });

  test("a mode the flag accepts passes without printing or exiting", () => {
    expect(() => refuseInvalidPublishOverride(options({ publish: "none" }))).not.toThrow();
    expect(() => refuseInvalidPublishOverride(options())).not.toThrow();
    expect(stderr).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  test("an unknown mode is printed in red and exits 1", () => {
    expect(() => refuseInvalidPublishOverride(options({ publish: "draft" }))).toThrow(exitError);
    expect(stderr.mock.calls).toEqual([
      ['\u001b[31mnax run --publish must be one of pr, push, none (got "draft")\u001b[39m'],
    ]);
    expect(exit.mock.calls).toEqual([[1]]);
  });
});

describe("refuseInvalidPublishOverride — --pr-base (US-002)", () => {
  const exitError = new Error("exit");
  let stderr: ReturnType<typeof spyOn<typeof console, "error">>;
  let exit: ReturnType<typeof spyOn<typeof process, "exit">>;
  const colorLevel = chalk.level;

  beforeEach(() => {
    chalk.level = 1;
    stderr = spyOn(console, "error").mockImplementation(() => {});
    exit = spyOn(process, "exit").mockImplementation(() => {
      throw exitError;
    });
  });
  afterEach(() => {
    stderr.mockRestore();
    exit.mockRestore();
    chalk.level = colorLevel;
  });

  test("AC-8 an invalid --pr-base is printed in red and exits 1 before any config loads", () => {
    expect(() => refuseInvalidPublishOverride(options({ feature: "f1", prBase: "-x" }))).toThrow(exitError);
    expect(stderr.mock.calls).toEqual([
      [
        '\u001b[31mnax run --pr-base must be a branch name: letters, digits, ".", "_", "/" or "-", not starting with "-" or "/", not ending with "/" or ".lock", without ".." or "//", and not HEAD (got "-x")\u001b[39m',
      ],
    ]);
    expect(exit.mock.calls).toEqual([[1]]);
  });

  test("AC-9 a valid --pr-base passes without printing or exiting", () => {
    expect(() => refuseInvalidPublishOverride(options({ feature: "f1", prBase: "dev" }))).not.toThrow();
    expect(stderr).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });
});

describe("resolveRunProjectContext — --pr-base (US-002)", () => {
  let workdir: string;

  beforeEach(() => {
    // A directory with no `.nax` above it: findProjectDir returns null, so no profile or
    // context override is added and the `workflow` key is the only thing under test.
    workdir = makeTempDir("nax-run-pr-base-context-");
  });

  afterEach(() => {
    cleanupTempDir(workdir);
  });

  test("AC-6 --pr-base alone becomes the workflow block of cliOverrides", async () => {
    const { cliOverrides } = await resolveRunProjectContext(workdir, options({ feature: "f1", prBase: "dev" }));

    expect(cliOverrides.workflow).toEqual({ prBase: "dev" });
  });

  test("AC-7 --pr-base combines with --publish in the workflow block", async () => {
    const { cliOverrides } = await resolveRunProjectContext(
      workdir,
      options({ feature: "f1", publish: "push", prBase: "dev" }),
    );

    expect(cliOverrides.workflow).toEqual({ publish: "push", prBase: "dev" });
  });
});

describe("resolveRunProjectContext — --publish (US-001)", () => {
  let workdir: string;

  beforeEach(() => {
    // A directory with no `.nax` above it: findProjectDir returns null, so no profile or
    // context override is added and the `workflow` key is the only thing under test.
    workdir = makeTempDir("nax-run-publish-context-");
  });

  afterEach(() => {
    cleanupTempDir(workdir);
  });

  test("AC-7 a publish mode becomes the workflow block of cliOverrides", async () => {
    const { cliOverrides } = await resolveRunProjectContext(workdir, options({ feature: "f1", publish: "none" }));

    expect(cliOverrides.workflow).toEqual({ publish: "none" });
  });

  test("AC-8 without --publish cliOverrides carries no workflow key", async () => {
    const { cliOverrides } = await resolveRunProjectContext(workdir, options({ feature: "f1" }));

    expect(cliOverrides).not.toHaveProperty("workflow");
  });

  test("AC-17 --publish combines with --publish-only, selecting the rerun's publish depth", async () => {
    const { cliOverrides } = await resolveRunProjectContext(
      workdir,
      options({ feature: "f1", publishOnly: true, publish: "push" }),
    );

    expect(cliOverrides.workflow).toEqual({ publish: "push" });
  });
});
