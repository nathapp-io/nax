/**
 * openAcpSession's close/failure ordering (US-004): a close that lands while the
 * profile's launch env is still being prepared must launch nothing, and a failed
 * open must wait for the process it killed to be gone before it rethrows. The
 * in-memory launcher (test/helpers/in-memory-launch.ts) resolves `exited` the
 * moment kill() runs, so the wait needs a launcher whose exit the test holds and
 * releases itself — `heldExitLauncher` below.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cleanupTempDir, makeTempDir } from "@nathapp/nax-test-kit/bun/temp";
import { waitForCondition } from "@nathapp/nax-test-kit/bun/timeout";
import { createInboundRouter } from "#src/client/inbound";
import type { AgentExit, LaunchedAgent, LaunchFn, LaunchRequest } from "#src/client/launch";
import { openAcpSession } from "#src/client/open";
import { type AcpBackendOptions, resolveAcpOptions } from "#src/client/options";
import { rejectLocally } from "#src/client/permissions";
import type { FakeScript } from "#test/fixtures/fake-agent/script";
import { rejection, sessionError } from "#test/helpers/errors";
import { inMemoryAgent } from "#test/helpers/in-memory-launch";
import { openContext } from "#test/helpers/open-context";

/** initialize answers with JSON-RPC authRequired (-32000): step() maps it to AGENT_SESSION_AUTH_REQUIRED. */
const AUTH_FAILURE: FakeScript = { initializeFailure: { code: -32000, message: "login" } };

let dir: string;

beforeEach(() => {
  dir = makeTempDir("acp-open-close-race-");
});

afterEach(() => cleanupTempDir(dir));

function options(extra: Partial<AcpBackendOptions> = {}) {
  return resolveAcpOptions(
    { agent: "claude", allowUnsandboxed: true, command: "fake-claude", ...extra },
    { PATH: "/usr/bin" },
  );
}

function handlers() {
  return createInboundRouter(async (r) => rejectLocally(r)).handlers;
}

interface CountingLauncher {
  readonly launch: LaunchFn;
  /** Every launch request the backend made, in order. */
  readonly requests: LaunchRequest[];
  readonly fake: ReturnType<typeof inMemoryAgent>;
}

/** Counts launches and forwards to an in-memory agent, so a launch that should not happen still works. */
function countingLauncher(script: FakeScript): CountingLauncher {
  const fake = inMemoryAgent(script);
  const requests: LaunchRequest[] = [];
  const launch: LaunchFn = (request) => {
    requests.push(request);
    return fake.launch(request);
  };
  return { launch, requests, fake };
}

interface HeldLauncher {
  readonly launch: LaunchFn;
  /** How many times the backend killed the process. */
  kills(): number;
  /** Resolves the held `exited`, as the killed process being reaped would. */
  release(exit?: AgentExit): void;
}

/**
 * A launcher whose `exited` the test holds: `kill()` is counted but ends nothing,
 * so only `release()` says the killed process is gone.
 */
function heldExitLauncher(script: FakeScript): HeldLauncher {
  const inner = inMemoryAgent(script);
  let kills = 0;
  let release: (exit: AgentExit) => void = () => {};
  const launch: LaunchFn = (request) => {
    const launched = inner.launch(request);
    const exited = new Promise<AgentExit>((resolve) => {
      release = resolve;
    });
    const held: LaunchedAgent = {
      ...launched,
      exited,
      kill: () => {
        kills += 1;
      },
    };
    return held;
  };
  return {
    launch,
    kills: () => kills,
    release: (exit = { code: null, signal: "SIGKILL" }) => release(exit),
  };
}

describe("openAcpSession: close during policyLaunchEnv (US-004)", () => {
  /**
   * Abort the signal synchronously after the call, before its promise is awaited:
   * openAcpSession has run up to `await policyLaunchEnv(...)`, so the abort lands
   * in the window between the policy and the launch.
   */
  async function closeDuringPolicy(launcher: CountingLauncher) {
    const controller = new AbortController();
    const opened = openAcpSession(
      options(),
      openContext(dir, { openSignal: controller.signal }),
      handlers(),
      launcher.launch,
    );
    controller.abort();
    return rejection(opened);
  }

  test("AC-1: rejects AGENT_SESSION_CLOSED when the signal aborts before the policy settles", async () => {
    const launcher = countingLauncher(AUTH_FAILURE);
    const err = sessionError(await closeDuringPolicy(launcher));
    expect(err.code).toBe("AGENT_SESSION_CLOSED");
    expect(err.context).toMatchObject({ sessionId: "session-1" });
    // The prelaunch check is what produced it: a launch would have reached a launch request.
    expect(launcher.requests).toHaveLength(0);
  });

  test("AC-2: launch is called zero times", async () => {
    const launcher = countingLauncher(AUTH_FAILURE);
    await closeDuringPolicy(launcher);
    expect(launcher.requests).toHaveLength(0);
    expect(launcher.fake.callsTo("initialize")).toHaveLength(0);
  });
});

describe("openAcpSession: a failed open waits for the process it killed (US-004)", () => {
  /** Open with a failing initialize and a held exit; resolves once kill() has run. */
  async function openUntilKilled(launcher: HeldLauncher) {
    const opened = openAcpSession(options(), openContext(dir), handlers(), launcher.launch);
    let settled = false;
    const tracked = opened.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await waitForCondition(() => launcher.kills() === 1, 1_000);
    return { opened, tracked, hasSettled: () => settled };
  }

  test("AC-3: the promise stays pending until the killed process's exited is released", async () => {
    const launcher = heldExitLauncher(AUTH_FAILURE);
    const run = await openUntilKilled(launcher);
    // Long enough for a rethrow that did not wait to have settled the promise.
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(run.hasSettled()).toBe(false);
    launcher.release();
    await run.tracked;
    expect(run.hasSettled()).toBe(true);
    expect(sessionError(await rejection(run.opened)).code).toBe("AGENT_SESSION_AUTH_REQUIRED");
  });

  test("AC-4: kill is called exactly once", async () => {
    const launcher = heldExitLauncher(AUTH_FAILURE);
    const run = await openUntilKilled(launcher);
    launcher.release();
    expect(sessionError(await rejection(run.opened)).code).toBe("AGENT_SESSION_AUTH_REQUIRED");
    expect(launcher.kills()).toBe(1);
  });

  test("AC-5: rejects with the error the initialize failure produces today", async () => {
    const launcher = heldExitLauncher(AUTH_FAILURE);
    const run = await openUntilKilled(launcher);
    launcher.release();
    const err = sessionError(await rejection(run.opened));
    expect(err.code).toBe("AGENT_SESSION_AUTH_REQUIRED");
    expect(err.message).toBe("The ACP agent requires authentication (initialize): login");
    expect(err.context).toMatchObject({ step: "initialize" });
  });
});
