/**
 * The gates apply `quality.stripEnvVars`, as docs/guides/configuration.md says
 * every quality command does: the list travels on the resolved gate, and
 * `runQualityGates` hands it to the command runner for the gate and its setup.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { makeNaxConfig } from "@test/helpers";
import { DEFAULT_CONFIG } from "@/config";
import { _qualityGateDeps, resolveGateCommands, runQualityGates } from "@/finish";
import type { QualityCommandOptions } from "@/quality";

const original = { ..._qualityGateDeps };
afterEach(() => Object.assign(_qualityGateDeps, original));

const STRIP = ["EXAMPLE_TOKEN"];

describe("resolveGateCommands: stripEnvVars", () => {
  test("a root gate carries the root config's list", async () => {
    _qualityGateDeps.loadConfig = async () =>
      makeNaxConfig({ quality: { commands: { test: "root test" }, stripEnvVars: STRIP } });

    const [gate] = await resolveGateCommands("/repo", []);

    expect(gate?.stripEnvVars).toEqual(STRIP);
  });

  test("a package gate carries the root list, whatever its overlay sets", async () => {
    _qualityGateDeps.loadConfig = async () => makeNaxConfig({ quality: { commands: {}, stripEnvVars: STRIP } });
    _qualityGateDeps.loadPackageOverride = async () => ({
      quality: { ...DEFAULT_CONFIG.quality, commands: { test: "pkg test" }, stripEnvVars: [] },
    });

    const [gate] = await resolveGateCommands("/repo", ["pkg"]);

    expect(gate?.name).toBe("test@pkg");
    expect(gate?.stripEnvVars).toEqual(STRIP);
  });

  test("an explicitly empty list stays empty", async () => {
    _qualityGateDeps.loadConfig = async () =>
      makeNaxConfig({ quality: { commands: { test: "root test" }, stripEnvVars: [] } });

    const [gate] = await resolveGateCommands("/repo", []);

    expect(gate?.stripEnvVars).toEqual([]);
  });
});

describe("runQualityGates: stripEnvVars", () => {
  let seen: QualityCommandOptions[];
  beforeEach(() => {
    seen = [];
    _qualityGateDeps.run = async (opts) => {
      seen.push(opts);
      return {
        commandName: opts.commandName,
        command: "cmd",
        success: true,
        exitCode: 0,
        output: "",
        durationMs: 1,
        timedOut: false,
      };
    };
  });

  test("the gate and its setup both run with the gate's list", async () => {
    await runQualityGates("/repo", [{ name: "e2e", command: "e2e", setup: "up", cwd: "/repo", stripEnvVars: STRIP }]);

    expect(seen.map((opts) => [opts.commandName, opts.stripEnvVars])).toEqual([
      ["e2e:setup", STRIP],
      ["e2e", STRIP],
    ]);
  });

  test("a gate without a list falls back to the default list", async () => {
    await runQualityGates("/repo", [{ name: "test", command: "cmd", cwd: "/repo" }]);

    expect(seen[0]?.stripEnvVars).toEqual(DEFAULT_CONFIG.quality.stripEnvVars);
  });
});

describe("runQualityGates: the spawned environment", () => {
  const NAMES = ["EXAMPLE_TOKEN", "EXAMPLE_KEPT"] as const;
  const saved = NAMES.map((name) => [name, process.env[name]] as const);
  beforeEach(() => {
    for (const name of NAMES) process.env[name] = "dummy";
  });
  afterEach(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  test("a real gate command does not see a listed name and keeps the others", async () => {
    const command = 'echo "token=$' + "{EXAMPLE_TOKEN:-absent} kept=$" + '{EXAMPLE_KEPT:-absent}"';
    const result = await runQualityGates(process.cwd(), [
      { name: "test", command, cwd: process.cwd(), stripEnvVars: STRIP },
    ]);

    expect(result.output).toContain("token=absent kept=dummy");
  });
});
