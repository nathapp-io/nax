/**
 * nax#3262: a session opened through `createAgentSession` confines its temp
 * writes to a folder of its own, like the sessions of `nax run`, and removes
 * that folder when it closes or fails to open.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type AgentSession, createAgentSession, nativeBackend } from "@nathapp/nax-agent";
import { _sessionSandboxDeps } from "#src/coding-tools/coding-tool-sandbox";
import { DEFAULT_SANDBOX_CONFIG, type SandboxConfig } from "#src/config/schemas-sandbox";
import { _sessionTmpCleanupDeps, removeSessionTmpFoldersNow, sessionTmpFor } from "#src/session/session-tmp-folder";
import { MODEL, resetScriptedProvider, sessionOptions } from "#test/helpers/agent-session";
import {
  cleanupTempDir,
  makeTempDir,
  stubSessionSandboxDeps,
  withDepsRestore,
  withSessionSandboxSeam,
} from "#test/helpers/index";

const tempDirs: string[] = [];
const sessions: AgentSession[] = [];

function makeTestDir(): string {
  const dir = makeTempDir("nax-session-tmp-");
  tempDirs.push(dir);
  return dir;
}

async function openSession(
  sessionId: string,
  sandbox: SandboxConfig = DEFAULT_SANDBOX_CONFIG,
  extra: { readonly keepTmpUntilExit?: boolean } = {},
): Promise<AgentSession> {
  const session = await createAgentSession(
    sessionOptions({
      sessionId,
      profile: "full",
      workdir: makeTestDir(),
      backend: nativeBackend({ model: MODEL, bashApproval: "raw", sandbox, ...extra }),
    }),
  );
  sessions.push(session);
  return session;
}

/** What a command of the session leaves behind, without running one. */
async function leaveFile(sessionId: string): Promise<string> {
  const { root, dir } = sessionTmpFor(sessionId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "left.txt"), "x");
  return root;
}

afterEach(async () => {
  await Promise.allSettled(sessions.splice(0).map((session) => session.close()));
  for (const dir of tempDirs.splice(0)) cleanupTempDir(dir);
  resetScriptedProvider();
});

describe("sessionTmpFor", () => {
  test("gives one session the same folder each time, so a resumed chat finds its path again", () => {
    expect(sessionTmpFor("chat-1").dir).toBe(sessionTmpFor("chat-1").dir);
    expect(sessionTmpFor("chat-1").dir.startsWith(`${sessionTmpFor("chat-1").root}/`)).toBe(true);
  });

  test("gives different sessions different folders, also when their ids only differ in replaced characters", () => {
    expect(sessionTmpFor("a/b").root).not.toBe(sessionTmpFor("a_b").root);
  });

  test("never lets a session id choose the path", () => {
    expect(sessionTmpFor("../../etc").root).toMatch(/^\/tmp\/nax[^/]*\/session-[0-9a-f]{16}$/);
  });
});

describe("temp confinement of a native session", () => {
  withDepsRestore(_sessionSandboxDeps);
  withDepsRestore(_sessionTmpCleanupDeps);
  withSessionSandboxSeam(_sessionSandboxDeps);

  // CI runs this suite inside nax's sandbox, which refuses the real parent under `/tmp`.
  beforeEach(() => {
    const parent = makeTestDir();
    _sessionTmpCleanupDeps.root = (name) => join(parent, name);
  });

  test("grants the session's own folder instead of the shared temp folders", async () => {
    const seam = stubSessionSandboxDeps(_sessionSandboxDeps);
    const session = await openSession("tmp-confined");
    const { root, dir } = sessionTmpFor("tmp-confined");
    expect(session.backend.sandbox).toMatchObject({ kind: "available", sharedTmp: false });
    expect(seam.mkdirCalls).toEqual([dir]);
    expect(seam.runTempRootCalls.map((call) => call.runTmpRoot)).toContain(root);
  });

  test("allowSharedTmp: true still opens the shared temp folders", async () => {
    const seam = stubSessionSandboxDeps(_sessionSandboxDeps);
    const session = await openSession("tmp-shared", {
      ...DEFAULT_SANDBOX_CONFIG,
      filesystem: { ...DEFAULT_SANDBOX_CONFIG.filesystem, allowSharedTmp: true },
    });
    expect(session.backend.sandbox).not.toHaveProperty("sharedTmp");
    expect(seam.runTempRootCalls).toEqual([]);
  });

  test("removes the folder when the session closes", async () => {
    stubSessionSandboxDeps(_sessionSandboxDeps);
    const session = await openSession("tmp-closed");
    const root = await leaveFile("tmp-closed");
    await session.close();
    expect(existsSync(root)).toBe(false);
  });

  test("removes the folder when the session fails to open", async () => {
    stubSessionSandboxDeps(_sessionSandboxDeps);
    _sessionSandboxDeps.probe = async () => ({ available: false, reason: "no srt" });
    const root = await leaveFile("tmp-failed");
    await expect(openSession("tmp-failed")).rejects.toThrow("needs a usable sandbox");
    expect(existsSync(root)).toBe(false);
  });

  test("closing one of two sessions with the same id keeps the folder for the other", async () => {
    stubSessionSandboxDeps(_sessionSandboxDeps);
    const first = await openSession("tmp-same-id");
    const second = await openSession("tmp-same-id");
    const root = await leaveFile("tmp-same-id");
    await first.close();
    expect(existsSync(root)).toBe(true);
    await second.close();
    expect(existsSync(root)).toBe(false);
  });

  test("a failed open keeps the folder of the live session with that id", async () => {
    stubSessionSandboxDeps(_sessionSandboxDeps);
    await openSession("tmp-live");
    const root = await leaveFile("tmp-live");
    _sessionSandboxDeps.probe = async () => ({ available: false, reason: "no srt" });
    await expect(openSession("tmp-live")).rejects.toThrow("needs a usable sandbox");
    expect(existsSync(root)).toBe(true);
  });

  test("keepTmpUntilExit keeps the folder past the close, for a reopen and for background commands", async () => {
    stubSessionSandboxDeps(_sessionSandboxDeps);
    const session = await openSession("tmp-kept", DEFAULT_SANDBOX_CONFIG, { keepTmpUntilExit: true });
    const root = await leaveFile("tmp-kept");
    await session.close();
    expect(existsSync(root)).toBe(true);
    removeSessionTmpFoldersNow();
    expect(existsSync(root)).toBe(false);
  });

  test("removes a read-only tree, such as a Go module cache", async () => {
    stubSessionSandboxDeps(_sessionSandboxDeps);
    const session = await openSession("tmp-readonly");
    const { root, dir } = sessionTmpFor("tmp-readonly");
    await mkdir(join(dir, "mod"), { recursive: true });
    await writeFile(join(dir, "mod", "a.go"), "x");
    await chmod(join(dir, "mod"), 0o555);
    await session.close();
    expect(existsSync(root)).toBe(false);
  });

  test("a folder that cannot be removed does not fail the close", async () => {
    stubSessionSandboxDeps(_sessionSandboxDeps);
    const session = await openSession("tmp-stuck");
    _sessionTmpCleanupDeps.remove = async () => {
      throw new Error("EACCES");
    };
    await expect(session.close()).resolves.toBeUndefined();
  });
});
