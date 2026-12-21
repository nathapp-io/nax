/**
 * M22 / US-007: the ACP backend writes policy files only into a state directory
 * this user owns — the default is per-user, and every writer checks the directory
 * after creating it, refusing a foreign, group-writable or symlinked one.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentSession, createAgentSession, createMemoryTranscriptStore } from "@nathapp/nax-agent";
import { _acpBackendDeps, acpBackend } from "#src/client/backend";
import { DEFAULT_STATE_DIR } from "#src/client/options";
import { _policyFilesDeps, ensureOwnedStateDir, writeCursorPolicy, writeStateFile } from "#src/client/policy-files";
import { _shellSandboxDeps } from "#src/client/shell-sandbox";
import { rejection, sessionError } from "#test/helpers/errors";
import { type InMemoryAgent, inMemoryAgent } from "#test/helpers/in-memory-launch";
import { openContext } from "#test/helpers/open-context";

const originalFiles = { ..._policyFilesDeps };
const originalBackend = { ..._acpBackendDeps };
const originalSandbox = { ..._shellSandboxDeps };

let root: string;
/** The state directory under this test's own temporary parent. */
const stateDirOf = () => join(root, "state");
const sessions: AgentSession[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "acp-state-dir-"));
  _shellSandboxDeps.homedir = () => root;
});
afterEach(async () => {
  for (const session of sessions.splice(0)) await session.close().catch(() => undefined);
  Object.assign(_policyFilesDeps, originalFiles);
  Object.assign(_acpBackendDeps, originalBackend);
  Object.assign(_shellSandboxDeps, originalSandbox);
  await rm(root, { recursive: true, force: true });
});

/** What the injected lstat answers; a private directory of this user unless overridden. */
function dirStat(overrides: Partial<{ uid: number; mode: number; symlink: boolean }> = {}) {
  const symlink = overrides.symlink === true;
  return {
    isSymbolicLink: () => symlink,
    isDirectory: () => !symlink,
    uid: overrides.uid ?? currentUid(),
    mode: overrides.mode ?? 0o40700,
  };
}

function currentUid(): number {
  const uid = process.getuid;
  return uid === undefined ? 0 : uid();
}

/** A state directory of this user at `mode`, made on disk under the test's parent. */
async function stateDirAt(mode: number): Promise<string> {
  const stateDir = stateDirOf();
  await mkdir(stateDir, { mode });
  await chmod(stateDir, mode);
  return stateDir;
}

/** Mkdir that refuses one path with `code` and delegates the rest. */
function refusingMkdir(blocked: string, code: string): void {
  _policyFilesDeps.mkdir = async (path, options) => {
    if (path === blocked) throw Object.assign(new Error(`mkdir refused (${code})`), { code });
    return originalFiles.mkdir(path, options);
  };
}

describe("DEFAULT_STATE_DIR", () => {
  test("AC-1: the per-user directory under tmpdir where the platform has a uid", () => {
    const uid = process.getuid;
    const name = uid === undefined ? "nax-agent-acp" : `nax-agent-acp-${uid()}`;
    expect(DEFAULT_STATE_DIR).toBe(join(tmpdir(), name));
  });
});

describe("ensureOwnedStateDir: creating and accepting a private directory", () => {
  test("AC-2: a missing state directory is created at mode 0o700", async () => {
    const stateDir = stateDirOf();
    await ensureOwnedStateDir(stateDir);
    const created = await stat(stateDir);
    expect(created.isDirectory()).toBe(true);
    expect(created.mode & 0o777).toBe(0o700);
  });

  test("AC-3: an existing directory of this user at mode 0o755 resolves", async () => {
    await expect(ensureOwnedStateDir(await stateDirAt(0o755))).resolves.toBeUndefined();
  });

  test("AC-4: an existing directory of this user at mode 0o750 resolves", async () => {
    await expect(ensureOwnedStateDir(await stateDirAt(0o750))).resolves.toBeUndefined();
  });

  test("a fresh private state directory under the test's parent resolves", async () => {
    const stateDir = await mkdtemp(join(root, "owned-"));
    await chmod(stateDir, 0o700);
    await expect(ensureOwnedStateDir(stateDir)).resolves.toBeUndefined();
  });
});

describe("ensureOwnedStateDir: refusing a state directory this user does not own privately", () => {
  test.each([
    ["AC-5", 0o777],
    ["AC-6", 0o720],
  ])("%s: an existing directory at mode %s is refused, naming it", async (_ac, mode) => {
    const stateDir = await stateDirAt(mode);
    const err = sessionError(await rejection(ensureOwnedStateDir(stateDir)));
    expect(err.code).toBe("AGENT_SESSION_BACKEND_UNAVAILABLE");
    expect(err.message).toContain(stateDir);
  });

  test("AC-7: a symlink to a directory of this user at mode 0o700 is refused, naming it", async () => {
    const target = join(root, "real");
    await mkdir(target, { mode: 0o700 });
    await chmod(target, 0o700);
    const stateDir = stateDirOf();
    await symlink(target, stateDir);
    const err = sessionError(await rejection(ensureOwnedStateDir(stateDir)));
    expect(err.code).toBe("AGENT_SESSION_BACKEND_UNAVAILABLE");
    expect(err.message).toContain(stateDir);
  });

  test("a symlink named with a trailing separator is still refused, naming the symlink path", async () => {
    const target = join(root, "real-slash");
    await mkdir(target, { mode: 0o700 });
    await chmod(target, 0o700);
    const stateDir = stateDirOf();
    await symlink(target, stateDir);
    const err = sessionError(await rejection(ensureOwnedStateDir(`${stateDir}/`)));
    expect(err.code).toBe("AGENT_SESSION_BACKEND_UNAVAILABLE");
    expect(err.message).toContain(stateDir);
  });

  test("writeStateFile through a trailing-separator symlink refuses and leaves its target empty", async () => {
    const target = join(root, "real-write");
    await mkdir(target, { mode: 0o700 });
    await chmod(target, 0o700);
    const stateDir = stateDirOf();
    await symlink(target, stateDir);
    const err = sessionError(await rejection(writeStateFile(`${stateDir}/`, "pi/x.sh", "c", 0o700)));
    expect(err.code).toBe("AGENT_SESSION_BACKEND_UNAVAILABLE");
    expect(err.message).toContain(stateDir);
    expect(await readdir(target)).toEqual([]);
  });

  test("writeStateFile with a trailing separator writes under the named directory", async () => {
    const stateDir = await mkdtemp(join(root, "owned-slash-"));
    await chmod(stateDir, 0o700);
    const path = await writeStateFile(`${stateDir}/`, "pi/x.sh", "c", 0o700);
    expect(path).toBe(join(stateDir, "pi/x.sh"));
    expect(await readFile(path, "utf8")).toBe("c");
  });

  test("AC-8: a directory whose uid is not this user's is refused, naming it", async () => {
    const stateDir = await stateDirAt(0o700);
    _policyFilesDeps.lstat = async () => dirStat({ uid: currentUid() + 1 });
    const err = sessionError(await rejection(ensureOwnedStateDir(stateDir)));
    expect(err.code).toBe("AGENT_SESSION_BACKEND_UNAVAILABLE");
    expect(err.message).toContain(stateDir);
  });

  test("AC-9: a directory another user created before our mkdir (EEXIST) is refused", async () => {
    const stateDir = await stateDirAt(0o700);
    refusingMkdir(stateDir, "EEXIST");
    _policyFilesDeps.lstat = async () => dirStat({ uid: currentUid() + 1 });
    const err = sessionError(await rejection(ensureOwnedStateDir(stateDir)));
    expect(err.code).toBe("AGENT_SESSION_BACKEND_UNAVAILABLE");
    expect(err.message).toContain(stateDir);
  });

  test("AC-10: the refusal says the directory can be removed or another stateDir passed", async () => {
    const stateDir = await stateDirAt(0o777);
    const err = sessionError(await rejection(ensureOwnedStateDir(stateDir)));
    expect(err.message).toContain("can be removed");
    expect(err.message).toContain("another stateDir");
  });

  test("AC-11: a failing mkdir refuses the directory, naming it", async () => {
    const stateDir = stateDirOf();
    refusingMkdir(stateDir, "EACCES");
    const err = sessionError(await rejection(ensureOwnedStateDir(stateDir)));
    expect(err.code).toBe("AGENT_SESSION_BACKEND_UNAVAILABLE");
    expect(err.message).toContain(stateDir);
  });

  test("AC-12: a failing mkdir never lstat's the directory", async () => {
    const stateDir = stateDirOf();
    let checks = 0;
    refusingMkdir(stateDir, "EACCES");
    _policyFilesDeps.lstat = async () => {
      checks++;
      return dirStat();
    };
    await rejection(ensureOwnedStateDir(stateDir));
    expect(checks).toBe(0);
  });
});

/** A pi read session through acpBackend, with its state directory at `mode`. */
async function piReadSetup(mode: number): Promise<{
  readonly fake: InMemoryAgent;
  readonly stateDir: string;
  open(): Promise<AgentSession>;
}> {
  const stateDir = await stateDirAt(mode);
  const fake = inMemoryAgent({ agentInfo: { name: "pi", version: "1.0.0" } });
  _acpBackendDeps.launch = fake.launch;
  const backend = acpBackend({
    agent: "pi",
    allowUnsandboxed: true,
    command: "fake-pi",
    stateDir,
    rules: { allow: [], deny: [{ tool: "Read", patterns: ["*"] }], ask: [] },
  });
  return {
    fake,
    stateDir,
    open: async () => {
      const session = await createAgentSession({
        backend,
        profile: "read",
        workdir: root,
        transcriptStore: createMemoryTranscriptStore(),
        sessionId: "s-state-dir",
      });
      sessions.push(session);
      return session;
    },
  };
}

describe("acpBackend with pi's read profile and a world-writable state directory", () => {
  test("AC-13: the open fails with AGENT_SESSION_BACKEND_UNAVAILABLE naming the directory", async () => {
    const o = await piReadSetup(0o777);
    const err = sessionError(await rejection(o.open()));
    expect(err.code).toBe("AGENT_SESSION_BACKEND_UNAVAILABLE");
    expect(err.message).toContain(o.stateDir);
  });

  test("AC-14: no agent process is launched", async () => {
    const o = await piReadSetup(0o777);
    await rejection(o.open());
    expect(o.fake.requests).toHaveLength(0);
  });

  test("AC-15: no policy file is written", async () => {
    const o = await piReadSetup(0o777);
    let writes = 0;
    _policyFilesDeps.writeFile = async (path, content) => {
      writes++;
      return originalFiles.writeFile(path, content);
    };
    await rejection(o.open());
    expect(writes).toBe(0);
  });
});

describe("writeStateFile into a world-writable state directory", () => {
  test("AC-16: rejects with AGENT_SESSION_BACKEND_UNAVAILABLE naming the directory", async () => {
    const stateDir = await stateDirAt(0o777);
    const err = sessionError(await rejection(writeStateFile(stateDir, "pi/x.sh", "c", 0o700)));
    expect(err.code).toBe("AGENT_SESSION_BACKEND_UNAVAILABLE");
    expect(err.message).toContain(stateDir);
  });

  test("AC-17: never calls writeFile", async () => {
    const stateDir = await stateDirAt(0o777);
    let writes = 0;
    _policyFilesDeps.writeFile = async (path, content) => {
      writes++;
      return originalFiles.writeFile(path, content);
    };
    await rejection(writeStateFile(stateDir, "pi/x.sh", "c", 0o700));
    expect(writes).toBe(0);
  });

  test("AC-18: leaves no file under the state directory", async () => {
    const stateDir = await stateDirAt(0o777);
    await rejection(writeStateFile(stateDir, "pi/x.sh", "c", 0o700));
    expect(await readdir(stateDir)).toEqual([]);
  });

  test("AC-19: a fresh private state directory of this user writes the file", async () => {
    const stateDir = await mkdtemp(join(root, "owned-"));
    await chmod(stateDir, 0o700);
    const path = await writeStateFile(stateDir, "pi/x.sh", "c", 0o700);
    expect(await readFile(path, "utf8")).toBe("c");
    expect((await stat(path)).mode & 0o777).toBe(0o700);
  });

  test("AC-20: writeCursorPolicy into a world-writable state directory names it", async () => {
    const stateDir = await stateDirAt(0o777);
    const err = sessionError(await rejection(writeCursorPolicy(stateDir, "x")));
    expect(err.code).toBe("AGENT_SESSION_BACKEND_UNAVAILABLE");
    expect(err.message).toContain(stateDir);
  });
});

describe("a shell-sandboxed open with a world-writable state directory", () => {
  test("AC-21: fails with AGENT_SESSION_BACKEND_UNAVAILABLE naming the directory before any spawn", async () => {
    const stateDir = await stateDirAt(0o777);
    const fake = inMemoryAgent({ agentInfo: { name: "opencode", version: "1" } });
    _acpBackendDeps.launch = fake.launch;
    const backend = acpBackend({
      agent: "opencode",
      allowUnsandboxed: true,
      command: "fake-opencode",
      stateDir,
      shellSandbox: { runtime: "/usr/bin/node", runner: ["/opt/nax.js", "sandbox", "exec"] },
    });
    const ctx = openContext(root, {
      profile: "review",
      sandbox: { kind: "policy", policy: { writeRoots: [root], denyWrite: [], denyRead: [], network: {} } },
    });
    const err = sessionError(await rejection(backend.open(ctx)));
    expect(err.code).toBe("AGENT_SESSION_BACKEND_UNAVAILABLE");
    expect(err.message).toContain(stateDir);
    expect(fake.requests).toHaveLength(0);
  });
});
