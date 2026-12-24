/**
 * US-004 — `nax config migrate` rewrites the old `{ agent, model: "<tier>" }`
 * selector spelling on disk.
 *
 * Every case builds a real temp project plus a temp global config directory
 * (`NAX_GLOBAL_CONFIG_DIR`), runs the command, and then inspects the bytes on
 * disk and the two streams it wrote to — never an internal plan. AC-1 to AC-3
 * drive the registered CLI (`bin/nax.ts`) end to end, two more cases drive the
 * Commander registration in-process, and the rest call the command with
 * recording output deps.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { cleanupTempDir, makeTempDir } from "@test/helpers";
import { Command } from "commander";
import {
  _configMigrateDeps,
  type ConfigMigrateDeps,
  configMigrateCommand,
  displayPath,
  registerConfigMigrateCommand,
} from "@/cli/config-migrate";
import { loadConfig } from "@/config";

const BIN = join(import.meta.dir, "..", "..", "..", "bin", "nax.ts");
const UPGRADE_NOTE = "Upgrade every nax that shares these files first: older versions cannot read the tier spelling.";

let root: string;
let globalDir: string;
let projectDir: string;
let savedGlobalEnv: string | undefined;

beforeEach(() => {
  // realpath: the command resolves the directory it is given, so the paths it
  // reports and writes are the canonical ones (/private/var on macOS, not /var).
  root = realpathSync(makeTempDir("nax-config-migrate-"));
  globalDir = join(root, "global");
  projectDir = join(root, "project");
  mkdirSync(globalDir, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  savedGlobalEnv = process.env.NAX_GLOBAL_CONFIG_DIR;
  process.env.NAX_GLOBAL_CONFIG_DIR = globalDir;
});

afterEach(() => {
  if (savedGlobalEnv === undefined) delete process.env.NAX_GLOBAL_CONFIG_DIR;
  else process.env.NAX_GLOBAL_CONFIG_DIR = savedGlobalEnv;
  cleanupTempDir(root);
});

/** A JSON document as the command reads it, with or without its final newline. */
function json(value: unknown, trailingNewline = true): string {
  const body = JSON.stringify(value, null, 2);
  return trailingNewline ? `${body}\n` : body;
}

function writeTextFile(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

const projectConfigPath = (): string => join(projectDir, ".nax", "config.json");
const projectLocalPath = (): string => join(projectDir, ".nax", "config.local.json");
const globalConfigPath = (): string => join(globalDir, "config.json");
const globalProfilePath = (name: string): string => join(globalDir, "profiles", `${name}.json`);

/** The `plan` block a tier-naming selector on the built-in `native` agent sits in. */
const TIER_PLAN = { plan: { model: { agent: "native", model: "powerful" } } };

/** A config holding one selector, at `plan.model`, on the built-in models. */
function planConfig(selector: unknown): string {
  return json({ plan: { model: selector } });
}

/** The parsed `plan.model` of a file on disk. */
function planModelOf(path: string): unknown {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { plan?: { model?: unknown } };
  return parsed.plan?.model;
}

interface MigrateResult {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

/** Run the command with recording streams, against the temp dirs by default. */
async function migrate(
  options: { write?: boolean; dir?: string } = {},
  overrides: Partial<ConfigMigrateDeps> = {},
): Promise<MigrateResult> {
  const out: string[] = [];
  const err: string[] = [];
  const deps: ConfigMigrateDeps = {
    ..._configMigrateDeps,
    ...overrides,
    writeOut: (text: string): void => {
      out.push(text);
    },
    writeErr: (text: string): void => {
      err.push(text);
    },
  };
  const code = await configMigrateCommand({ dir: options.dir ?? projectDir, write: options.write === true }, deps);
  return { code, out: out.join(""), err: err.join("") };
}

/** Run the registered CLI in a subprocess, as an operator would. */
async function spawnCli(argv: readonly string[]): Promise<MigrateResult> {
  const proc = Bun.spawn(["bun", BIN, ...argv], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, NAX_GLOBAL_CONFIG_DIR: globalDir },
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, out: stdout, err: stderr };
}

describe("nax config migrate — the CLI", () => {
  test("AC-1: -d <project> prints a rewrite line for the project's plan.model", async () => {
    writeTextFile(projectConfigPath(), json(TIER_PLAN));

    const result = await spawnCli(["config", "migrate", "-d", projectDir]);

    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(result.out).toContain("rewrite  plan.model");
  });

  test("AC-2: the dry run leaves the file's bytes unchanged", async () => {
    const original = json(TIER_PLAN);
    writeTextFile(projectConfigPath(), original);

    await spawnCli(["config", "migrate", "-d", projectDir]);

    expect(readFileSync(projectConfigPath(), "utf8")).toBe(original);
  });

  test("AC-3: --write turns plan.model on disk into the explicit tier shape", async () => {
    writeTextFile(projectConfigPath(), json(TIER_PLAN));

    const result = await spawnCli(["config", "migrate", "-d", projectDir, "--write"]);

    expect(result.code).toBe(0);
    expect(planModelOf(projectConfigPath())).toEqual({ agent: "native", tier: "powerful" });
  });

  test("AC-3: the registration reads -d from the parent command and records the exit code", async () => {
    writeTextFile(projectConfigPath(), json(TIER_PLAN));
    const codes: number[] = [];
    const deps: ConfigMigrateDeps = {
      ..._configMigrateDeps,
      writeOut: (): void => {},
      writeErr: (): void => {},
      setExitCode: (code: number): void => {
        codes.push(code);
      },
    };
    const program = new Command();
    program.exitOverride((): never => {
      throw new Error("unexpected exit");
    });
    const config = program.command("config").option("-d, --dir <path>", "Project directory", "/nowhere");
    registerConfigMigrateCommand(config, deps);

    await program.parseAsync(["config", "migrate", "-d", projectDir, "--write"], { from: "user" });

    expect(codes).toEqual([0]);
    expect(planModelOf(projectConfigPath())).toEqual({ agent: "native", tier: "powerful" });
  });

  test("AC-24: the parent's --dir default is used when -d is absent", async () => {
    writeTextFile(join(projectDir, ".nax", "config.json"), json(TIER_PLAN));
    const out: string[] = [];
    const deps: ConfigMigrateDeps = {
      ..._configMigrateDeps,
      writeOut: (text: string): void => {
        out.push(text);
      },
      writeErr: (): void => {},
      setExitCode: (): void => {},
    };
    const program = new Command();
    program.exitOverride((): never => {
      throw new Error("unexpected exit");
    });
    const config = program.command("config").option("-d, --dir <path>", "Project directory", projectDir);
    registerConfigMigrateCommand(config, deps);

    await program.parseAsync(["config", "migrate"], { from: "user" });

    expect(out.join("")).toContain("rewrite  plan.model");
  });
});

describe("nax config migrate — the rewritten file", () => {
  test("replaces model in place without printing or losing unrelated selector properties", async () => {
    const note = { private: "do not print" };
    writeTextFile(projectConfigPath(), planConfig({ model: "fast[low]", note, agent: "native" }));
    const result = await migrate({ write: true });
    expect(result.out).not.toContain(note.private);
    expect(readFileSync(projectConfigPath(), "utf8")).toBe(
      planConfig({ tier: "fast", effort: "low", note, agent: "native" }),
    );
  });

  test("a null models reset restores the defaults for migration", async () => {
    writeTextFile(projectConfigPath(), json({ ...TIER_PLAN, models: null }));
    expect((await migrate({ write: true })).code).toBe(0);
    expect(planModelOf(projectConfigPath())).toEqual({ agent: "native", tier: "powerful" });
  });

  test("AC-4: a rewrite keeps the order of the file's top-level keys", async () => {
    writeTextFile(projectConfigPath(), json({ zeta: 1, plan: TIER_PLAN.plan, alpha: 2 }));

    await migrate({ write: true });

    const text = readFileSync(projectConfigPath(), "utf8");
    expect(text.indexOf('"zeta"')).toBeLessThan(text.indexOf('"plan"'));
    expect(text.indexOf('"plan"')).toBeLessThan(text.indexOf('"alpha"'));
  });

  test("AC-5: a rewritten file ends with a newline when the original did", async () => {
    writeTextFile(projectConfigPath(), json(TIER_PLAN, true));

    await migrate({ write: true });

    expect(readFileSync(projectConfigPath(), "utf8").endsWith("\n")).toBe(true);
  });

  test("AC-5: a rewritten file keeps the absence of a final newline", async () => {
    writeTextFile(projectConfigPath(), json(TIER_PLAN, false));

    await migrate({ write: true });

    expect(readFileSync(projectConfigPath(), "utf8").endsWith("\n")).toBe(false);
  });

  test("AC-6: a rewritten file whose mode was 0600 still has mode 0600", async () => {
    writeTextFile(projectConfigPath(), json(TIER_PLAN));
    chmodSync(projectConfigPath(), 0o600);

    await migrate({ write: true });

    expect(statSync(projectConfigPath()).mode & 0o777).toBe(0o600);
  });

  test("AC-7: with --write, a file with nothing to rewrite keeps its exact bytes", async () => {
    const text =
      '{"plan":{"model":"fast"},"advisor":{"fallbackModels":[{"agent":"native","model":"openai/gpt-5.4-mini"}]}}';
    writeTextFile(projectConfigPath(), text);

    const result = await migrate({ write: true });

    expect(result.code).toBe(0);
    expect(readFileSync(projectConfigPath(), "utf8")).toBe(text);
  });

  test("AC-11: a suffixed tier at plan.model becomes the explicit tier with its effort", async () => {
    writeTextFile(projectConfigPath(), planConfig({ agent: "native", model: "powerful[high]" }));

    const result = await migrate({ write: true });

    expect(result.out).toContain("-> { agent: native, tier: powerful, effort: high }");
    expect(planModelOf(projectConfigPath())).toEqual({ agent: "native", tier: "powerful", effort: "high" });
  });
});

describe("nax config migrate — which files it reads", () => {
  test("AC-8: a tier-naming selector in the global config.local.json is rewritten", async () => {
    const local = join(globalDir, "config.local.json");
    writeTextFile(local, json(TIER_PLAN));

    await migrate({ write: true });

    expect(planModelOf(local)).toEqual({ agent: "native", tier: "powerful" });
  });

  test("AC-8: a tier-naming selector in a global profile is rewritten", async () => {
    const profile = globalProfilePath("x");
    writeTextFile(profile, json(TIER_PLAN));

    await migrate({ write: true });

    expect(planModelOf(profile)).toEqual({ agent: "native", tier: "powerful" });
  });

  test("profiles are reported in name order", async () => {
    writeTextFile(globalProfilePath("b"), json(TIER_PLAN));
    writeTextFile(globalProfilePath("a"), json(TIER_PLAN));

    const result = await migrate();

    expect(result.out.indexOf("profiles/a.json")).toBeLessThan(result.out.indexOf("profiles/b.json"));
  });

  test("does not survey or rewrite profiles through a directory symlink", async () => {
    writeTextFile(projectConfigPath(), json({}));
    const outside = join(root, "external", "x.json");
    writeTextFile(outside, json(TIER_PLAN));
    symlinkSync(dirname(outside), join(projectDir, ".nax", "profiles"));
    const result = await migrate({ write: true });
    expect(readFileSync(outside, "utf8")).toBe(json(TIER_PLAN));
    expect(result.out + result.err).toContain(".nax/profiles");
    expect(result.out).not.toContain("plan.model");
  });

  test("does not follow a symlink in a package root on the way to profiles", async () => {
    writeTextFile(projectConfigPath(), json({}));
    writeTextFile(join(projectDir, ".nax", "mono", "a", "config.json"), json({}));
    const outside = join(root, "external", ".nax", "profiles", "x.json");
    writeTextFile(outside, json(TIER_PLAN));
    symlinkSync(join(root, "external"), join(projectDir, "a"));
    await migrate({ write: true });
    expect(readFileSync(outside, "utf8")).toBe(json(TIER_PLAN));
  });

  test("surveys hidden packages and their profiles, reporting file symlinks without replacing them", async () => {
    writeTextFile(projectConfigPath(), json({}));
    const mono = join(projectDir, ".nax", "mono", ".hidden");
    const config = join(mono, "a", "config.json");
    const linked = join(mono, "b", "config.json");
    const target = join(root, "target.json");
    const profile = join(projectDir, ".hidden", "b", ".nax", "profiles", "x.json");
    writeTextFile(config, json(TIER_PLAN));
    writeTextFile(target, json(TIER_PLAN));
    writeTextFile(profile, json(TIER_PLAN));
    mkdirSync(dirname(linked));
    symlinkSync(target, linked);
    const result = await migrate({ write: true });
    expect(result.code).toBe(0);
    expect(result.out).toContain(".hidden/b/config.json\n  skip");
    expect(lstatSync(linked).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toBe(json(TIER_PLAN));
    for (const path of [config, profile]) expect(planModelOf(path)).toEqual({ agent: "native", tier: "powerful" });
  });

  test("AC-9: a tier-naming selector in .nax/mono/packages/a/config.json is rewritten", async () => {
    writeTextFile(projectConfigPath(), json({}));
    const mono = join(projectDir, ".nax", "mono", "packages", "a", "config.json");
    writeTextFile(mono, json(TIER_PLAN));

    await migrate({ write: true });

    expect(planModelOf(mono)).toEqual({ agent: "native", tier: "powerful" });
  });

  test("AC-10: a package profile naming a tier declared only by the package config is rewritten", async () => {
    writeTextFile(projectConfigPath(), json({}));
    writeTextFile(
      join(projectDir, ".nax", "mono", "packages", "a", "config.json"),
      json({ models: { native: { mega: "anthropic/claude-opus-5-5" } } }),
    );
    const profile = join(projectDir, "packages", "a", ".nax", "profiles", "x.json");
    writeTextFile(profile, planConfig({ agent: "native", model: "mega" }));

    const result = await migrate({ write: true });

    expect(result.out).toContain("rewrite  plan.model");
    expect(planModelOf(profile)).toEqual({ agent: "native", tier: "mega" });
  });

  test("AC-12: a global profile naming a tier declared only by the project is not rewritten", async () => {
    const profile = globalProfilePath("x");
    const text = planConfig({ agent: "native", model: "projonly" });
    writeTextFile(profile, text);
    writeTextFile(projectConfigPath(), json({ models: { native: { projonly: "anthropic/claude-opus-5-5" } } }));

    const result = await migrate({ write: true });

    expect(readFileSync(profile, "utf8")).toBe(text);
    expect(result.out).not.toContain("plan.model");
  });

  test("a local tier removal keeps the shared model a loadable literal pin", async () => {
    const pin = { agent: "claude", model: "opus" };
    writeTextFile(
      projectConfigPath(),
      json({ agent: { default: "claude" }, models: { claude: { opus: "opus" } }, plan: { model: pin } }),
    );
    writeTextFile(projectLocalPath(), json({ models: { claude: { opus: null } } }));
    expect((await loadConfig(projectDir)).plan.model).toEqual(pin);
    const result = await migrate({ write: true });
    expect(result.out).toContain("skip     plan.model");
    expect(result.out).toContain("config.local.json");
    expect((await loadConfig(projectDir)).plan.model).toEqual(pin);
  });

  test("AC-13: a selector naming a tier only config.local.json declares is skipped", async () => {
    const text = planConfig({ agent: "native", model: "localonly" });
    writeTextFile(projectConfigPath(), text);
    writeTextFile(projectLocalPath(), json({ models: { native: { localonly: "anthropic/claude-opus-5-5" } } }));

    const result = await migrate({ write: true });

    expect(result.out).toContain("skip     plan.model");
    expect(result.out).toContain('tier "localonly" is declared only by config.local.json');
    expect(readFileSync(projectConfigPath(), "utf8")).toBe(text);
  });

  test("AC-24: with no project at the directory only the global files are handled", async () => {
    writeTextFile(globalConfigPath(), json(TIER_PLAN));
    const noProject = join(root, "no-project");
    mkdirSync(noProject, { recursive: true });

    const result = await migrate({ dir: noProject });

    expect(result.code).toBe(0);
    expect(result.out).toContain(join(globalDir, "config.json"));
    expect(result.out).toContain("rewrite  plan.model");
  });
});

describe("nax config migrate — what it reports and never rewrites", () => {
  test("AC-14: a tier only the default agent declares is skipped", async () => {
    const text = json({
      models: { native: { cheap: "anthropic/claude-haiku-4-5" } },
      plan: { model: { agent: "pi", model: "cheap" } },
    });
    writeTextFile(projectConfigPath(), text);

    const result = await migrate({ write: true });

    expect(result.out).toContain("skip     plan.model");
    expect(result.out).toContain('tier "cheap" is declared only by the default agent');
    expect(readFileSync(projectConfigPath(), "utf8")).toBe(text);
  });

  const SUFFIXED_NO_EFFORT_SITES: readonly (readonly [string, Record<string, unknown>, string])[] = [
    [
      "an agent.fallback.map rung",
      { agent: { default: "native", fallback: { map: { pi: [{ agent: "native", model: "powerful[high]" }] } } } },
      "agent.fallback.map.pi[0]",
    ],
    [
      "a routing profile target",
      { routing: { agents: { profiles: [{ target: { agent: "native", model: "powerful[high]" } }] } } },
      "routing.agents.profiles[0].target",
    ],
  ];

  test.each(SUFFIXED_NO_EFFORT_SITES)("AC-15: a suffixed tier on %s is skipped", async (_title, document, sitePath) => {
    const text = json(document);
    writeTextFile(projectConfigPath(), text);

    const result = await migrate({ write: true });

    expect(result.out).toContain(`skip     ${sitePath}`);
    expect(result.out).toContain("carries no effort");
    expect(readFileSync(projectConfigPath(), "utf8")).toBe(text);
  });

  test("AC-16: a selector whose model holds a $ reference is skipped", async () => {
    const text = planConfig({ agent: "native", model: "$PLAN_MODEL" });
    writeTextFile(projectConfigPath(), text);

    const result = await migrate({ write: true });

    expect(result.out).toContain("skip     plan.model");
    expect(result.out).toContain('holds a "$" reference');
    expect(readFileSync(projectConfigPath(), "utf8")).toBe(text);
  });

  const CONFLICTING_SELECTORS: readonly (readonly [string, Record<string, unknown>])[] = [
    ["tier", { agent: "native", model: "fast", tier: "balanced" }],
    ["effort", { agent: "native", model: "fast", effort: "high" }],
  ];

  test.each(CONFLICTING_SELECTORS)(
    "AC-17: a selector holding model together with %s is skipped",
    async (_label, selector) => {
      const text = planConfig(selector);
      writeTextFile(projectConfigPath(), text);

      const result = await migrate({ write: true });

      expect(result.out).toContain("skip     plan.model");
      expect(result.out).toContain('holds "model" together with "tier" or "effort"');
      expect(readFileSync(projectConfigPath(), "utf8")).toBe(text);
    },
  );

  test("AC-18: no printed text repeats a secret held in the file's auth block", async () => {
    writeTextFile(
      projectConfigPath(),
      json({ auth: { token: "sk-test" }, plan: { model: { agent: "native", model: "powerful" } } }),
    );

    const result = await migrate({ write: true });

    expect(result.out).toContain("rewrite  plan.model");
    expect(`${result.out}${result.err}`).not.toContain("sk-test");
  });

  test("AC-23: a dry run that finds a rewrite prints the upgrade note", async () => {
    writeTextFile(projectConfigPath(), json(TIER_PLAN));

    const result = await migrate();

    expect(result.out).toContain(UPGRADE_NOTE);
    expect(result.out).toContain("Dry run: nothing written, use --write to apply.");
  });

  test("AC-23: --write applies the rewrites and leaves the upgrade note out", async () => {
    writeTextFile(projectConfigPath(), json(TIER_PLAN));

    const result = await migrate({ write: true });

    expect(result.out).not.toContain(UPGRADE_NOTE);
  });

  test("AC-22: a config file that is a symlink is skipped and stays a symlink", async () => {
    const target = join(root, "linked-config.json");
    const targetText = json(TIER_PLAN);
    writeTextFile(target, targetText);
    mkdirSync(join(projectDir, ".nax"), { recursive: true });
    symlinkSync(target, projectConfigPath());

    const result = await migrate({ write: true });

    expect(result.code).toBe(0);
    expect(result.out).toContain("skip");
    expect(lstatSync(projectConfigPath()).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toBe(targetText);
  });

  test("B1: a symlinked layer's declarations still classify dependent selectors and the result loads", async () => {
    // The symlinked global layer deletes `claude.powerful` and makes claude the
    // default agent, so the project's `{ agent: "claude", model: "powerful" }`
    // is a valid model pin — rewriting it to a tier would fail the next load.
    writeTextFile(projectConfigPath(), planConfig({ agent: "claude", model: "powerful" }));
    const target = join(root, "linked-global.json");
    const targetText = json({ agent: { default: "claude" }, models: { claude: { powerful: null } } });
    writeTextFile(target, targetText);
    symlinkSync(target, globalConfigPath());

    const result = await migrate({ write: true });

    expect(result.code).toBe(0);
    expect(result.out).toContain("skip");
    expect(lstatSync(globalConfigPath()).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toBe(targetText);
    expect(planModelOf(projectConfigPath())).toEqual({ agent: "claude", model: "powerful" });
    const loaded = await loadConfig(projectDir);
    expect(loaded.plan.model).toEqual({ agent: "claude", model: "powerful" });
  });

  test("B1: an unreadable symlinked layer blocks rewrites of dependent files", async () => {
    // With the global layer unreadable, the project's `{ agent: "claude", model: "powerful" }`
    // looks like a tier under the built-in defaults. Rewriting it would make the
    // next load refuse the tier once the layer is readable again.
    writeTextFile(projectConfigPath(), planConfig({ agent: "claude", model: "powerful" }));
    const target = join(root, "unreadable-global.json");
    const targetText = json({ agent: { default: "claude" }, models: { claude: { powerful: null } } });
    writeTextFile(target, targetText);
    symlinkSync(target, globalConfigPath());

    const result = await migrate(
      { write: true },
      {
        readText: async (path) => {
          if (path === globalConfigPath()) throw new Error("EACCES");
          return _configMigrateDeps.readText(path);
        },
      },
    );

    expect(result.code).toBe(1);
    expect(result.err).toContain("config.json");
    expect(result.err).toContain("could not be read");
    expect(result.out).toContain("skip     (file)");
    expect(result.out).toContain("skip     plan.model");
    expect(result.out).toContain("a layer it merges over could not be read");
    expect(planModelOf(projectConfigPath())).toEqual({ agent: "claude", model: "powerful" });
    const loaded = await loadConfig(projectDir);
    expect(loaded.plan.model).toEqual({ agent: "claude", model: "powerful" });
  });
});

describe("nax config migrate — failures", () => {
  const INVALID_FILES: readonly (readonly [string, string, string])[] = [
    ["a file that is not valid JSON", "{ not json", "not valid JSON"],
    ["a file whose models map does not parse", json({ models: { native: { fast: 42 } } }), "does not parse"],
  ];

  test.each(INVALID_FILES)("AC-19: %s is named on stderr and the command returns 1", async (_title, text, reason) => {
    writeTextFile(projectConfigPath(), text);

    const result = await migrate();

    expect(result.code).toBe(1);
    expect(result.err).toContain(".nax/config.json");
    expect(result.err).toContain(reason);
  });

  test("AC-19: a config file that is not a JSON object is named on stderr and returns 1", async () => {
    writeTextFile(projectConfigPath(), "[]\n");

    const result = await migrate();

    expect(result.code).toBe(1);
    expect(result.err).toContain(".nax/config.json: not a JSON object");
  });

  test("AC-19: a config path that cannot be read is named on stderr and returns 1", async () => {
    mkdirSync(join(projectDir, ".nax", "config.json"), { recursive: true });

    const result = await migrate();

    expect(result.code).toBe(1);
    expect(result.err).toContain(".nax/config.json: could not be read");
  });

  test("AC-19: a config path that cannot be inspected is named on stderr and returns 1", async () => {
    // `NAX_GLOBAL_CONFIG_DIR` names a regular file, so `lstat` of the config files
    // under it fails with ENOTDIR — an error that is not "there is nothing there".
    const blocked = join(root, "not-a-directory");
    writeFileSync(blocked, "not a directory\n");
    process.env.NAX_GLOBAL_CONFIG_DIR = blocked;

    const result = await migrate();

    expect(result.code).toBe(1);
    expect(result.err).toContain(join(blocked, "config.json"));
  });

  test("AC-19: a .nax/mono path that cannot be scanned is named on stderr and returns 1", async () => {
    writeTextFile(projectConfigPath(), json({}));
    writeTextFile(join(projectDir, ".nax", "mono"), "not a directory\n");

    const result = await migrate();

    expect(result.code).toBe(1);
    expect(result.err).toContain(".nax/mono");
  });

  test("a profiles enumeration error is reported without stopping other scopes", async () => {
    const profiles = join(globalDir, "profiles");
    mkdirSync(profiles);
    writeTextFile(projectConfigPath(), json(TIER_PLAN));
    const result = await migrate(
      { write: true },
      {
        readdir: async (path) => {
          if (path === profiles) throw new Error("EACCES");
          return _configMigrateDeps.readdir(path);
        },
      },
    );
    expect(result.code).toBe(1);
    expect(result.err).toContain(`${profiles}: EACCES`);
    expect(planModelOf(projectConfigPath())).toEqual({ agent: "native", tier: "powerful" });
  });

  test("does not descend into linked directories inside mono", async () => {
    writeTextFile(projectConfigPath(), json({}));
    const mono = join(projectDir, ".nax", "mono");
    mkdirSync(mono);
    const outside = join(root, "external", "config.json");
    writeTextFile(outside, json(TIER_PLAN));
    symlinkSync(dirname(outside), join(mono, "linked"));
    await migrate({ write: true });
    expect(readFileSync(outside, "utf8")).toBe(json(TIER_PLAN));
  });

  test("B3: an unreadable global profiles directory is named on stderr, other scopes still run, and returns 1", async () => {
    const profiles = join(globalDir, "profiles");
    writeTextFile(profiles, "not a directory\n");
    writeTextFile(projectConfigPath(), json(TIER_PLAN));

    const result = await migrate({ write: true });

    expect(result.code).toBe(1);
    expect(result.err).toContain(profiles);
    expect(planModelOf(projectConfigPath())).toEqual({ agent: "native", tier: "powerful" });
  });

  test("B3: an unreadable project profiles directory is named on stderr and returns 1", async () => {
    writeTextFile(projectConfigPath(), json(TIER_PLAN));
    writeTextFile(join(projectDir, ".nax", "profiles"), "not a directory\n");

    const result = await migrate();

    expect(result.code).toBe(1);
    expect(result.err).toContain(".nax/profiles");
  });

  test("B3: an unreadable package profiles directory is named on stderr and returns 1", async () => {
    writeTextFile(projectConfigPath(), json({}));
    writeTextFile(join(projectDir, ".nax", "mono", "packages", "a", "config.json"), json({}));
    writeTextFile(join(projectDir, "packages", "a", ".nax", "profiles"), "not a directory\n");

    const result = await migrate();

    expect(result.code).toBe(1);
    expect(result.err).toContain("packages/a/.nax/profiles");
  });

  test("B3: absent profile directories are not failures", async () => {
    writeTextFile(projectConfigPath(), json(TIER_PLAN));

    const result = await migrate();

    expect(result.code).toBe(0);
    expect(result.err).toBe("");
  });

  test("AC-20: with one invalid file and --write, the other independent files are still rewritten", async () => {
    writeTextFile(join(globalDir, "profiles", "bad.json"), "{ not json");
    writeTextFile(projectConfigPath(), json(TIER_PLAN));

    const result = await migrate({ write: true });

    expect(result.code).toBe(1);
    expect(result.err).toContain("not valid JSON");
    expect(planModelOf(projectConfigPath())).toEqual({ agent: "native", tier: "powerful" });
  });

  test("B1: an invalid layer blocks dependent rewrites", async () => {
    writeTextFile(globalConfigPath(), "{ not json");
    writeTextFile(projectConfigPath(), json(TIER_PLAN));

    const result = await migrate({ write: true });

    expect(result.code).toBe(1);
    expect(result.err).toContain("not valid JSON");
    expect(result.out).toContain("skip     plan.model");
    expect(result.out).toContain("a layer it merges over could not be read");
    expect(planModelOf(projectConfigPath())).toEqual({ agent: "native", model: "powerful" });
  });

  test("AC-21: a write that fails is named on stderr, the other files still written, exit 1", async () => {
    writeTextFile(globalConfigPath(), json(TIER_PLAN));
    writeTextFile(projectConfigPath(), json({}));
    const localText = json(TIER_PLAN);
    writeTextFile(projectLocalPath(), localText);
    const result = await migrate(
      { write: true },
      {
        writeFileAtomic: async (path, content, mode) => {
          if (path === projectLocalPath()) throw new Error("EACCES: permission denied");
          await _configMigrateDeps.writeFileAtomic(path, content, mode);
        },
      },
    );

    expect(result.code).toBe(1);
    expect(result.err).toContain(".nax/config.local.json");
    expect(readFileSync(projectLocalPath(), "utf8")).toBe(localText);
    expect(planModelOf(globalConfigPath())).toEqual({ agent: "native", tier: "powerful" });
  });

  test("a directory that does not exist is reported and returns 1", async () => {
    const result = await migrate({ dir: join(root, "missing") });

    expect(result.code).toBe(1);
    expect(result.err).toContain("does not exist");
  });
});

describe("displayPath", () => {
  test("a project file is shown relative to the project root", () => {
    expect(displayPath(join(projectDir, ".nax", "config.json"), projectDir)).toBe(".nax/config.json");
  });

  test("a file under the home directory is shown with ~", () => {
    expect(displayPath(join(homedir(), "some-dir", "config.json"), null)).toBe("~/some-dir/config.json");
  });

  test("a file outside both the project and the home directory is shown as it is", () => {
    const path = join(globalDir, "config.json");
    expect(displayPath(path, null)).toBe(path);
  });
});
