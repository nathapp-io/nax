/**
 * US-001 (issue item 7), end to end: a native session's close waits for the
 * tool work it already admitted.
 *
 * The abandon race answers the turn at once when the turn signal aborts, so the
 * turn settles while an embedder tool's `run` is still in flight. Before
 * US-001 the backend's `close` was a no-op and `AgentSession.close()` resolved
 * with that run still pending. Now `opened.close()` is the interaction
 * handler's `close()`, which waits — within `MAX_CANCEL_GRACE_MS` — for the
 * run to settle.
 *
 * The run is held by the test, so the only thing that can release it is the
 * test: a close that resolved early would settle before the release.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { type AgentSession, createAgentSession, type EmbedderTool, type EmbedderToolResult } from "@nathapp/nax-agent";
import { _agentSessionDeps } from "#src/session/agent-session-deps";
import {
  collect,
  installScriptedProvider,
  reader,
  resetScriptedProvider,
  sessionOptions,
  textRound,
  toolRound,
  turnEndOf,
} from "#test/helpers/agent-session";
import { withDepsRestore, withTempDir } from "#test/helpers/index";

const TOOL_NAME = "acme__hold";
/** Every case here cancels through the session, which aborts with its own reason instead of the allowed 60s deadline. */
const TURN_TIMEOUT_SECONDS = 600;

const sessions: AgentSession[] = [];
/**
 * Test-held releases, released before the cleanup close: a case that fails
 * before its own release must not leave `afterEach` waiting out the close
 * bound.
 */
const releases: (() => void)[] = [];

afterEach(async () => {
  for (const release of releases.splice(0)) release();
  try {
    await Promise.all(sessions.splice(0).map((session) => session.close()));
  } finally {
    resetScriptedProvider();
  }
});

/** A promise the test settles by hand: the embedder tool's run. */
interface Held<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function held<T>(): Held<T> {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** An embedder tool that ignores its signal: only the held release ends its run. */
function heldTool(gate: Promise<EmbedderToolResult>): { readonly tool: EmbedderTool; readonly started: Promise<void> } {
  let reportStart: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    reportStart = resolve;
  });
  const tool: EmbedderTool = {
    name: TOOL_NAME,
    description: "a long write that never answers on its own",
    inputSchema: { type: "object" },
    approval: "never",
    run() {
      reportStart();
      return gate;
    },
  };
  return { tool, started };
}

/** Whether `pending` has settled, without consuming its value or its rejection. */
function track(pending: Promise<unknown>): { readonly done: () => boolean } {
  let settled = false;
  void pending.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  return { done: () => settled };
}

/**
 * Lets queued promises and macrotasks run. The close cascade behind `close()`
 * is promise-only once the turn has settled — the session's root is a supplied
 * workdir, so its cleanup does no filesystem work — which is what makes a fixed
 * number of macrotask turns enough to see a close that resolves at all.
 */
async function drainTicks(turns = 10): Promise<void> {
  for (let i = 0; i < turns; i++) await new Promise((resolve) => setImmediate(resolve));
}

describe("native session close drains admitted tool work (US-001)", () => {
  withDepsRestore(_agentSessionDeps);

  test("AC-19: cancel then close waits for the held run and resolves after it is released", async () => {
    await withTempDir(async (workdir) => {
      const provider = installScriptedProvider();
      provider.push(toolRound([{ id: "call-1", name: TOOL_NAME, input: { path: "a.txt" } }]));
      const gate = held<EmbedderToolResult>();
      releases.push(() => gate.resolve({ content: "released by the harness" }));
      const { tool, started } = heldTool(gate.promise);
      const session = await createAgentSession(
        sessionOptions({
          sessionId: "native-close-drains",
          workdir,
          tools: [tool],
          turnTimeoutSeconds: TURN_TIMEOUT_SECONDS,
        }),
      );
      sessions.push(session);

      const events = reader(session.send("write a.txt"));
      await events.until("tool_call");
      await started;
      session.cancel();
      expect(turnEndOf(await events.rest()).status).toBe("cancelled");

      const closing = session.close();
      const settled = track(closing);
      await drainTicks();
      expect(settled.done()).toBe(false);

      gate.resolve({ content: "written" });
      await closing;
      expect(settled.done()).toBe(true);
    });
  });

  test("AC-19: a session whose turn left no tool work behind still closes at once", async () => {
    await withTempDir(async (workdir) => {
      const provider = installScriptedProvider();
      provider.push(textRound("nothing to do"));
      const session = await createAgentSession(sessionOptions({ sessionId: "native-close-idle", workdir }));
      sessions.push(session);

      expect(turnEndOf(await collect(session.send("hi"))).status).toBe("completed");
      const closing = session.close();
      const settled = track(closing);
      await drainTicks();
      expect(settled.done()).toBe(true);
      await closing;
    });
  });
});
