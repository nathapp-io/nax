/** Old selectors `nax config migrate` cannot settle from one file: it reports them, never skips them silently. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cleanupTempDir, makeTempDir } from "@test/helpers";
import { _configMigrateDeps, configMigrateCommand } from "@/cli/config-migrate";
import { loadConfig } from "@/config";

let root: string;
let originalGlobalDir: string | undefined;

beforeEach(() => {
  root = makeTempDir("nax-config-migrate-unresolved-");
  mkdirSync(join(root, ".nax"), { recursive: true });
  originalGlobalDir = process.env.NAX_GLOBAL_CONFIG_DIR;
  process.env.NAX_GLOBAL_CONFIG_DIR = join(root, ".global-nax");
});

afterEach(() => {
  if (originalGlobalDir === undefined) delete process.env.NAX_GLOBAL_CONFIG_DIR;
  else process.env.NAX_GLOBAL_CONFIG_DIR = originalGlobalDir;
  cleanupTempDir(root);
});

const projectConfigPath = (): string => join(root, ".nax", "config.json");
const globalConfigPath = (): string => join(root, ".global-nax", "config.json");
const planConfig = (selector: unknown): string => JSON.stringify({ plan: { model: selector } });

function writeTextFile(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

async function migrate(options: { write?: boolean } = {}): Promise<{ out: string }> {
  const out: string[] = [];
  const deps = { ..._configMigrateDeps, writeOut: (text: string): void => void out.push(text) };
  await configMigrateCommand({ dir: root, write: options.write === true }, deps);
  return { out: out.join("") };
}

describe("nax config migrate — old selectors it can only report", () => {
  test.each([{ model: "powerful" }, { model: "powerful[high]" }])(
    "reports %j, which inherits its agent from a lower file",
    async (selector) => {
      writeTextFile(globalConfigPath(), planConfig({ agent: "native", tier: "fast" }));
      const text = planConfig(selector);
      writeTextFile(projectConfigPath(), text);

      const result = await migrate({ write: true });

      expect(result.out).toContain(`skip     plan.model  { model: ${selector.model} }`);
      expect(result.out).toContain('it inherits its "agent" from another file');
      expect(result.out).toContain("0 selectors rewritten in 0 files, 1 skipped.");
      expect(readFileSync(projectConfigPath(), "utf8")).toBe(text);
    },
  );

  test("the spelling the report asks for loads where the old one is refused", async () => {
    writeTextFile(globalConfigPath(), planConfig({ agent: "native", model: "openai/gpt-5" }));
    writeTextFile(projectConfigPath(), planConfig({ model: "powerful[high]" }));
    await expect(loadConfig(root)).rejects.toThrow("names a tier");
    writeTextFile(projectConfigPath(), planConfig({ tier: "powerful", effort: "high" }));

    expect((await loadConfig(root)).plan.model).toEqual({ agent: "native", tier: "powerful", effort: "high" });
  });

  test("reports a tier that only a profile declares, naming the profile (#3228)", async () => {
    writeTextFile(projectConfigPath(), planConfig({ agent: "native", model: "cheap" }));
    const models = { native: { cheap: "anthropic/claude-sonnet-5" } };
    writeTextFile(join(root, ".nax", "profiles", "cheap.json"), JSON.stringify({ models }));
    await expect(loadConfig(root, { profile: "cheap" })).rejects.toThrow("names a tier");

    const result = await migrate();

    expect(result.out).toContain("skip     plan.model  { agent: native, model: cheap }");
    expect(result.out).toContain('tier "cheap" is declared only by the profile .nax/profiles/cheap.json');
  });

  test("a model id is not reported because a profile gives another agent a tier of that name", async () => {
    writeTextFile(projectConfigPath(), planConfig({ agent: "claude", model: "opus" }));
    const models = { native: { opus: "anthropic/claude-opus-5-5" } };
    writeTextFile(join(root, ".nax", "profiles", "work.json"), JSON.stringify({ models }));

    expect((await migrate()).out).not.toContain("plan.model");
    await expect(loadConfig(root, { profile: "work" })).resolves.toBeDefined();
  });

  test("a model id without an agent is not reported", async () => {
    writeTextFile(projectConfigPath(), planConfig({ model: "openai/gpt-5" }));

    expect((await migrate()).out).not.toContain("plan.model");
  });

  test("reports a tier under the retired finish.autoFlow location", async () => {
    const reviewers = {
      quality: { agent: "native", model: "powerful" },
      fix: { agent: "native", model: "openai/gpt-5" },
    };
    writeTextFile(projectConfigPath(), JSON.stringify({ finish: { autoFlow: { reviewers } } }));

    const result = await migrate();

    expect(result.out).toContain("skip     finish.autoFlow.reviewers.quality  { agent: native, model: powerful }");
    expect(result.out).toContain("move it to finish.reviewers.quality");
    expect(result.out).not.toContain("reviewers.fix");
  });
});
