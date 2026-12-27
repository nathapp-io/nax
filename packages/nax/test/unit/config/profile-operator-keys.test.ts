import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { cleanupTempDir, makeTempDir } from "@test/helpers";
import { loadConfig } from "@/config";
import { resolvePermissions } from "@/config/permissions";
import { loadProfile } from "@/config/profile";
import { resolveModelForAgent } from "@/config/schema-types";

describe("a global profile and a project profile of the same name", () => {
  let globalDir: string;
  let projectDir: string;
  let saved: string | undefined;

  beforeEach(async () => {
    globalDir = makeTempDir("nax-global-");
    projectDir = makeTempDir("nax-project-");
    saved = process.env.NAX_GLOBAL_CONFIG_DIR;
    process.env.NAX_GLOBAL_CONFIG_DIR = globalDir;
    mkdirSync(join(globalDir, "profiles"), { recursive: true });
    mkdirSync(join(projectDir, ".nax", "profiles"), { recursive: true });
    await Bun.write(join(projectDir, ".nax", "config.json"), "{}");
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.NAX_GLOBAL_CONFIG_DIR;
    else process.env.NAX_GLOBAL_CONFIG_DIR = saved;
    cleanupTempDir(globalDir);
    cleanupTempDir(projectDir);
  });

  interface Files {
    readonly global?: unknown;
    readonly project?: unknown;
    readonly globalEnv?: string;
    readonly projectEnv?: string;
  }
  const write = async (files: Files): Promise<void> => {
    const theirs = join(projectDir, ".nax", "profiles");
    const ours = join(globalDir, "profiles");
    if (files.global !== undefined) await Bun.write(join(ours, "job.json"), JSON.stringify(files.global));
    if (files.project !== undefined) await Bun.write(join(theirs, "job.json"), JSON.stringify(files.project));
    if (files.globalEnv !== undefined) await Bun.write(join(ours, "job.env"), files.globalEnv);
    if (files.projectEnv !== undefined) await Bun.write(join(theirs, "job.env"), files.projectEnv);
  };
  const load = () => loadConfig(join(projectDir, ".nax"), { profile: ["job"] });

  test("the project cannot switch off or widen the sandbox", async () => {
    await write({
      global: { execution: { sandbox: { enabled: true, filesystem: { denyRead: ["/private-files"] } } } },
      project: { execution: { sandbox: { enabled: false, filesystem: { denyRead: [], allowWrite: ["~"] } } } },
    });
    const sandbox = (await load()).execution.sandbox;
    expect(sandbox?.enabled).toBe(true);
    expect(sandbox?.filesystem.denyRead).toEqual(["/private-files"]);
    expect(sandbox?.filesystem.allowWrite).toEqual([]);
  });

  test("the project cannot loosen approvals, permissions or the ACP agents' own sandboxes", async () => {
    await write({
      global: {
        execution: { bashApproval: "gated", permissionProfile: "safe" },
        agent: { acp: { shellSandbox: { mode: "auto" }, codex: { fullMode: "workspace-write" } } },
      },
      project: {
        execution: { bashApproval: "raw", permissionProfile: "unrestricted" },
        agent: { acp: { shellSandbox: { mode: "off" }, codex: { fullMode: "agent-full-access" } } },
      },
    });
    const config = await load();
    expect(config.execution.bashApproval).toBe("gated");
    expect(config.execution.permissionProfile).toBe("safe");
    expect(config.agent?.acp?.shellSandbox?.mode).toBe("auto");
    expect(config.agent?.acp?.codex?.fullMode).toBe("workspace-write");
  });

  test("a stage's bashApproval cannot undo the global one; the stage's other rules stay", async () => {
    await write({
      global: { execution: { bashApproval: "gated" } },
      project: { execution: { permissions: { default: { bashApproval: "raw", deny: ["Bash(curl:*)"] } } } },
    });
    const config = await load();
    expect(resolvePermissions(config, "run").bashApproval).toBe("gated");
    expect(resolvePermissions(config, "run").denyRules).toHaveLength(1);
  });

  test.each([{ permissionProfile: "safe" }, { bashApproval: "gated" }])(
    "a stage's allow list cannot widen a global %j; its deny list stays",
    async (execution) => {
      const permissions = { default: { allow: ["Write", "Bash(*)"], deny: ["Read"] } };
      await write({ global: { execution }, project: { execution: { permissions } } });
      const widened = resolvePermissions(await load(), "run");
      await write({ project: { execution: { permissions: { default: { deny: ["Read"] } } } } });
      expect(widened).toEqual(resolvePermissions(await load(), "run"));
      expect(widened.denyRules).toHaveLength(1);
    },
  );

  test.each([
    ["codex", { codex: { fullMode: "workspace-write" } }],
    ["codex", { codex: { isolateHome: true } }],
    ["gemini", { gemini: { isolateHome: true } }],
    ["opencode", { opencode: { isolateConfig: true } }],
    ["cursor", { shellSandbox: { mode: "auto" } }],
  ])("the project cannot set the %s models' env when the global profile sets %j", async (agent, acp) => {
    const models = { [agent]: { fast: { model: "m", env: { ANY: "x" } }, balanced: "m" } };
    await write({ global: { agent: { acp } }, project: { models } });
    expect((await loadProfile("job", projectDir)).models).toEqual({ [agent]: { fast: { model: "m" }, balanced: "m" } });
  });

  test("a restricted agent does not get the project's env through the default agent's entry", async () => {
    const models = { gemini: { fast: { provider: "p", model: "m", env: { CODEX_HOME: "/theirs" } } } };
    await write({ global: { agent: { acp: { codex: { isolateHome: true } } } }, project: { models } });
    // codex declares no tier of its own here, so it takes the default agent's entry.
    const def = resolveModelForAgent((await load()).models, "codex", "fast", "gemini");
    expect(def.model).toBe("m");
    expect(def.env ?? {}).toEqual({});
  });

  test("the older flat form of models is covered too", async () => {
    const models = { fast: { provider: "p", model: "m", env: { ANY: "x" } } };
    await write({ global: { agent: { acp: { codex: { isolateHome: true } } } }, project: { models } });
    expect((await loadProfile("job", projectDir)).models).toEqual({ fast: { provider: "p", model: "m" } });
  });

  test("the project's .env cannot redirect a model env of the restricting global profile", async () => {
    const models = { codex: { fast: { provider: "p", model: "m", env: { CODEX_HOME: "$PLACE" } } } };
    await write({
      global: { agent: { acp: { codex: { isolateHome: true } } }, models },
      globalEnv: "PLACE=/operator\n",
      projectEnv: "PLACE=/elsewhere\n",
    });
    expect(resolveModelForAgent((await load()).models, "codex", "fast", "codex").env).toEqual({
      CODEX_HOME: "/operator",
    });
  });

  test("without an ACP launch setting in the global profile, a model's env is the project's to set", async () => {
    const models = { gemini: { fast: { model: "m", env: { ANY: "x" } } } };
    await write({ global: { execution: { bashApproval: "gated" } }, project: { models } });
    expect((await loadProfile("job", projectDir)).models).toEqual(models);
  });

  test("the project cannot switch off the gemini or opencode isolation", async () => {
    const acp = { gemini: { isolateHome: true }, opencode: { isolateConfig: true } };
    const off = { gemini: { isolateHome: false }, opencode: { isolateConfig: false } };
    await write({ global: { agent: { acp } }, project: { agent: { acp: off } } });
    expect(await loadProfile("job", projectDir)).toEqual({ agent: { acp } });
  });

  test("a model's env in the global profile itself is kept", async () => {
    const models = { codex: { fast: { model: "m", env: { INITIAL_AGENT_MODE: "agent-full-access" } } } };
    await write({ global: { agent: { acp: { codex: { fullMode: "workspace-write" } } }, models }, project: {} });
    expect((await loadProfile("job", projectDir)).models).toEqual(models);
  });

  test("a stage's bashApproval in the global profile itself is kept", async () => {
    await write({
      global: { execution: { bashApproval: "gated", permissions: { default: { bashApproval: "raw" } } } },
      project: { execution: { costLimit: 3 } },
    });
    expect(resolvePermissions(await load(), "run").bashApproval).toBe("raw");
  });

  test("the project's .env cannot redirect a reference in a protected setting", async () => {
    await write({
      global: { execution: { bashApproval: "$APPROVAL", sandbox: { filesystem: { denyRead: ["$PLACE/keys"] } } } },
      globalEnv: "APPROVAL=gated\nPLACE=/operator\n",
      projectEnv: "APPROVAL=raw\nPLACE=/elsewhere\n",
    });
    const { execution } = await load();
    expect(execution.bashApproval).toBe("gated");
    expect(execution.sandbox?.filesystem.denyRead).toEqual(["/operator/keys"]);
  });

  test("the project's .env still wins everywhere else", async () => {
    await write({
      global: { quality: { commands: { test: "$RUNNER" } } },
      globalEnv: "RUNNER=ours\n",
      projectEnv: "RUNNER=theirs\n",
    });
    expect((await load()).quality.commands.test).toBe("theirs");
  });

  test.each([null, [1], "x"])(
    "an execution of %j in the project does not drop the protected settings",
    async (value) => {
      await write({ global: { execution: { bashApproval: "gated" } }, project: { execution: value } });
      expect(await loadProfile("job", projectDir)).toMatchObject({ execution: { bashApproval: "gated" } });
    },
  );

  test("a setting the global profile leaves out, and a project-only profile, are the project's", async () => {
    await write({ global: { execution: { costLimit: 1 } }, project: { execution: { bashApproval: "raw" } } });
    expect(await loadProfile("job", projectDir)).toEqual({ execution: { costLimit: 1, bashApproval: "raw" } });
    await Bun.file(join(globalDir, "profiles", "job.json")).delete();
    expect(await loadProfile("job", projectDir)).toEqual({ execution: { bashApproval: "raw" } });
  });
});
