/**
 * The run-start baseline runs the test command without the names in
 * `quality.stripEnvVars`, like the full-suite gate it is compared against: a
 * test that needs a listed variable must not pass in one and fail in the other.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { makeNaxConfig } from "@test/helpers";
import { _captureDeps, captureRunBaseline } from "@/execution/lifecycle/test-baseline-capture";

const original = { ..._captureDeps };
const savedToken = process.env.EXAMPLE_TOKEN;
afterEach(() => {
  Object.assign(_captureDeps, original);
  if (savedToken === undefined) delete process.env.EXAMPLE_TOKEN;
  else process.env.EXAMPLE_TOKEN = savedToken;
});

const STRIP = ["EXAMPLE_TOKEN"];
const config = makeNaxConfig({ quality: { commands: { test: "bun test" }, stripEnvVars: STRIP } });

/** Capture without a spawn, a git call or a file write; returns the list each command was given. */
function recordStripLists(): (readonly string[] | undefined)[] {
  const seen: (readonly string[] | undefined)[] = [];
  _captureDeps.runCommand = async (_command, _timeoutSeconds, _workdir, stripEnvVars) => {
    seen.push(stripEnvVars);
    return { success: true, output: "", timedOut: false };
  };
  _captureDeps.captureGitRef = async () => "ref";
  _captureDeps.writeRunBaseline = async () => {};
  _captureDeps.writeStoryBaseline = async () => {};
  _captureDeps.clearStoryBaselines = async () => {};
  return seen;
}

describe("captureRunBaseline: stripEnvVars", () => {
  test("the root capture passes the config's list", async () => {
    const seen = recordStripLists();
    _captureDeps.resolveTestCommands = async () => "bun test";
    await captureRunBaseline({ root: "/repo", featureId: "f", config, workdir: "/repo" });
    expect(seen).toEqual([STRIP]);
  });

  test("a per-package capture passes the config's list", async () => {
    const seen = recordStripLists();
    _captureDeps.resolveUnit = async ({ packageDir }) => ({
      packageDir,
      gateEnabled: true,
      timeoutSeconds: 60,
      command: { testCmd: `test ${packageDir}`, cmdWorkdir: `/repo/${packageDir}`, provenance: "overlay" },
    });
    await captureRunBaseline({
      root: "/repo",
      featureId: "f",
      config,
      workdir: "/repo",
      packageDirs: ["a", "b"],
      packages: {
        resolve: () => {
          throw new Error("unused: resolveUnit is stubbed");
        },
      },
    });
    expect(seen).toEqual([STRIP, STRIP]);
  });

  test("the spawned command does not see a listed name", async () => {
    process.env.EXAMPLE_TOKEN = "dummy";
    const command = 'test -z "$EXAMPLE_TOKEN"';
    expect((await original.runCommand(command, 10, process.cwd(), STRIP)).success).toBe(true);
    expect((await original.runCommand(command, 10, process.cwd(), [])).success).toBe(false);
  });
});
