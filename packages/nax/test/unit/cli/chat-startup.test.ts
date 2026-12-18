/**
 * US-001: `nax chat`'s trusted startup owns the terminal until the screen takes it over, and
 * late optional ACP diagnostics never reach the mounted terminal.
 *
 * Every case here drives `chatCommand` itself with injected seams: discovery held on a deferred
 * promise, signals captured rather than sent, the renderer injected, and — where the screen is
 * the subject — the real `renderChat` mounted against a captured Ink stdout, so the frames read
 * back are the frames a terminal would show. Nothing spawns the CLI or signals the process.
 */
import { afterEach, describe, expect, mock, test } from "bun:test";
import { PassThrough } from "node:stream";
import {
  assertDefined,
  makeLogger,
  makeNaxConfig,
  makeScriptedSession,
  waitForCondition,
  withConsoleCapture,
} from "@test/helpers";
import type { Instance } from "ink";
import { cleanup, render as inkRender } from "ink-testing-library";
import { act, createElement, Fragment, type ReactElement, type ReactNode, useEffect } from "react";
import { type ChatHostState, type ChatMcp, createAcpCatalog, createChatHost, createChatStorage } from "@/chat";
import { _acpCatalogDeps } from "@/chat/acp/acp-catalog";
import type { AcpOfferStore } from "@/chat/acp/acp-offer-store";
import { createChatLogger, createStartupOwnership, STARTUP_PROGRESS } from "@/cli/chat-startup";
import { NaxError } from "@/errors";
import { initLogger, resetLogger } from "@/logger";
import { PluginRegistry } from "@/plugins";
import { buildResourceCatalog } from "@/resources";
import { _renderChatDeps, type ChatAppProps, LEAVE_ALT_SCREEN } from "@/tui/chat";
import { createMouseInput } from "@/tui/chat/mouse-input";

/** The progress line a trusted interactive startup shows. */
const PROGRESS = "Starting chat · Ctrl+C to cancel";
/** What undoes that line on a terminal: back to column 1, then the row cleared. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the erase sequence is a control byte.
const CLEARED = /^\r(?:\u001b\[2?K|\s+\r)$/;
const CTRL_C = "\x03";
const RETURN = "\r";
const RULE = "─";

const EXIT_STATE: ChatHostState = {
  sessionId: "abc123",
  mode: "guarded",
  model: "openai/gpt-6",
  meta: {
    schemaVersion: 1,
    sessionId: "abc123",
    cwd: "/repo",
    mode: "ask",
    model: "openai/gpt-6",
    bashApproval: "gated",
    title: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: null,
    costUsd: 0.875,
  },
};
const EXIT_SUMMARY = "✻ nax chat session abc123 · $0.88\n  resume with: nax chat --resume abc123";

/** The two ACP agents whose binary resolves here: the two whose probes this fixture holds. */
const PROBED_AGENTS: readonly string[] = ["claude", "codex"];

const originalAcpDeps = { ..._acpCatalogDeps };
const originalRenderDeps = { ..._renderChatDeps };

afterEach(() => {
  cleanup();
  Object.assign(_acpCatalogDeps, originalAcpDeps);
  Object.assign(_renderChatDeps, originalRenderDeps);
  resetLogger();
  mock.restore();
});

/**
 * Resolves the mount's exit gate when the Ink tree unmounts — what Ink's own `waitUntilExit`
 * waits on, and what a screen that closes on a keypress produces.
 */
function ExitGate({ onExit, children }: { readonly onExit: () => void; readonly children?: ReactNode }): ReactElement {
  useEffect(() => () => onExit(), [onExit]);
  return createElement(Fragment, null, children);
}

/** The ACP probes the catalog starts, held so a case decides when — and how — they settle. */
function heldProbes() {
  const pending = new Map<string, ReturnType<typeof Promise.withResolvers<Readonly<Record<string, unknown>>>>>();
  _acpCatalogDeps.launchCandidateKind = (agent) => (PROBED_AGENTS.some((name) => name === agent) ? "local" : undefined);
  _acpCatalogDeps.probeAcpAgent = ({ agent }) => {
    const probe = Promise.withResolvers<Readonly<Record<string, unknown>>>();
    pending.set(agent, probe);
    return probe.promise;
  };
  const store: AcpOfferStore = { load: async () => new Map(), save: async () => {} };
  _acpCatalogDeps.createAcpOfferStore = () => store;
  return {
    pending,
    /** Fail the installed agents' probes as a logged-out CLI — the reason `/model` reports. */
    failLoggedOut(): void {
      for (const probe of pending.values()) {
        probe.reject(new NaxError("[chat] not logged in", "AGENT_SESSION_AUTH_REQUIRED", { stage: "chat" }));
      }
    },
    /** Let every failed probe finish its own handling before a case reads the terminal. */
    async settle(): Promise<void> {
      await Promise.allSettled([...pending.values()].map((probe) => probe.promise));
      await Promise.resolve();
    },
  };
}

/** The terminal seams a mounted `renderChat` draws through, replaced so the test reads the screen. */
function screenHarness(rendered: PromiseWithResolvers<void>) {
  const writes: string[] = [];
  /** Everything the terminal would have received, in order: frames, control writes, stderr lines. */
  const capture: { readonly stream: "out" | "ctl" | "err"; readonly text: string }[] = [];
  const exited = Promise.withResolvers<void>();
  const mounts: ReturnType<typeof inkRender>[] = [];
  let exitHook: () => void = () => {};
  const source = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    setRawMode: () => source,
    ref: () => source,
    unref: () => source,
  });
  const facade = createMouseInput(source);
  facade.dispose();
  const mouse = { stdin: facade.stdin, events: { subscribe: () => () => {} }, dispose: mock(() => {}) };
  _renderChatDeps.stdin = () => facade.stdin;
  _renderChatDeps.createMouseInput = () => mouse;
  _renderChatDeps.write = (text: string): void => {
    writes.push(text);
    capture.push({ stream: "ctl", text });
  };
  _renderChatDeps.onResize = () => () => {};
  _renderChatDeps.onExit = () => () => {};
  _renderChatDeps.render = (node: ReactNode): Instance => {
    const ui = inkRender(
      createElement(
        ExitGate,
        {
          onExit: () => {
            exitHook();
            exited.resolve();
          },
        },
        node,
      ),
    );
    const write = ui.stdout.write;
    ui.stdout.write = (frame: string): void => {
      capture.push({ stream: "out", text: frame });
      write(frame);
    };
    mounts.push(ui);
    rendered.resolve();
    return {
      rerender: ui.rerender,
      unmount: () => ui.unmount(),
      cleanup: ui.cleanup,
      clear: () => {},
      repaint: () => {},
      waitUntilExit: () => exited.promise,
    };
  };
  const ui = (): ReturnType<typeof inkRender> => {
    const mounted = mounts.at(-1);
    if (mounted === undefined) throw new Error("the screen never mounted");
    return mounted;
  };
  return {
    writes,
    capture,
    ui,
    exited,
    /** A stderr line the chat wrote, recorded in the same terminal capture as the frames. */
    recordStderr(text: string): void {
      capture.push({ stream: "err", text });
    },
    /** Run `hook` when the mounted screen leaves, before the exit gate opens. */
    observeExit(hook: () => void): void {
      exitHook = hook;
    },
    /** The mounted frame's rows as a terminal shows them: no escapes, no trailing blanks. */
    rows(): string[] {
      return (
        (ui().lastFrame() ?? "")
          // biome-ignore lint/suspicious/noControlCharactersInRegex: frames are read back with their escapes stripped.
          .replace(/\u001b\[[0-9;?]*[a-zA-Z]/g, "")
          .split("\n")
          .map((row) => row.trimEnd())
      );
    },
    /** One keypress, in its own act, so the frame read afterwards is the frame it produced. */
    press(sequence: string): Promise<void> {
      return Promise.resolve(
        act(async () => {
          ui().stdin.write(sequence);
          await Promise.resolve();
        }),
      );
    },
    /** Give the mounted screen the terminal size the frame is read at, then let it redraw. */
    resize(columns: number, rows: number): Promise<void> {
      const stdout = ui().stdout;
      Object.defineProperty(stdout, "columns", { value: columns, configurable: true });
      Object.defineProperty(stdout, "rows", { value: rows, configurable: true });
      return Promise.resolve(
        act(async () => {
          stdout.emit("resize");
          await Promise.resolve();
        }),
      );
    },
  };
}

interface FixtureInput {
  /** Whether stderr is an interactive terminal (its `isTTY`). */
  readonly stderrTTY?: boolean;
  /** Mount the real `renderChat` behind the injected Ink renderer. */
  readonly screen?: boolean;
}

async function fixture(input: FixtureInput = {}) {
  const api = await import("@/cli/chat");
  const config = structuredClone(makeNaxConfig({ models: { native: { balanced: "openai/gpt-6" } } }));
  const logger = makeLogger();
  const storage = createChatStorage({ pid: process.pid, now: () => new Date(), logger });
  /** The host actions a case watches or stubs, one mock set for every host the command builds. */
  const hostFns = {
    start: mock(async (_input: Parameters<ReturnType<typeof createChatHost>["start"]>[0]) => {}),
    resume: mock(async (_input: { id?: string }) => {}),
    switchTo: mock(async (_input: Parameters<ReturnType<typeof createChatHost>["switchTo"]>[0]) => {}),
    close: mock(async () => {}),
  };
  const hosts: ReturnType<typeof createChatHost>[] = [];
  /** The real host over the deps `chatCommand` composed — the ACP catalog among them. */
  const buildHost = (hostInput: Parameters<typeof createChatHost>[0]): ReturnType<typeof createChatHost> => {
    const created = Object.assign(createChatHost(hostInput), hostFns);
    created.current = () => EXIT_STATE;
    created.history = () => ({
      messages: [
        { role: "user", content: "what is this repo?" },
        { role: "assistant", content: "It orchestrates coding agents." },
      ],
    });
    hosts.push(created);
    return created;
  };
  const handlers = new Map<string, () => Promise<void>>();
  const removed: string[] = [];
  const rendered = Promise.withResolvers<void>();
  const exited = Promise.withResolvers<void>();
  const shell = {
    unmount: mock(() => exited.resolve()),
    waitUntilExit: () => Promise.resolve(),
  };
  const screen = input.screen === true ? screenHarness(rendered) : undefined;
  const realRenderChat = api._chatCommandDeps.renderChat;
  const deps = {
    ...api._chatCommandDeps,
    collectAuthList: mock(
      async (_ids: readonly string[]): Promise<import("@/cli/auth-list").AuthListReport> => ({
        source: "file",
        providers: [],
      }),
    ),
    listCatalogModels: mock(async (_ids: readonly string[]): Promise<readonly string[]> => []),
    lookupThinkingLevels: mock(
      async (_provider: string, _model: string): Promise<readonly import("@/chat").SupportedEffort[] | undefined> =>
        undefined,
    ),
    stdinIsTTY: () => true,
    stderrIsTTY: () => input.stderrTTY === true,
    writeErrRaw: mock((_text: string) => {}),
    ensureTrusted: async () => {},
    loadPlugins: async () => new PluginRegistry([]),
    loadResourceCatalog: async () => buildResourceCatalog([]),
    createChatMcp: async (..._args: Parameters<typeof api._chatCommandDeps.createChatMcp>): Promise<ChatMcp> => ({
      state: { servers: [], diagnostics: [], events: () => [], withheld: () => [] },
      providers: [],
      close: async () => {},
    }),
    env: { CLAUDE_CONFIG_DIR: "/nonexistent-claude" },
    loadConfig: mock(async (..._args: Parameters<typeof api._chatCommandDeps.loadConfig>) => config),
    findProjectDir: mock((_dir: string): string | null => "/repo/.nax"),
    initInteractionChain: mock(
      async (
        ..._args: Parameters<typeof api._chatCommandDeps.initInteractionChain>
      ): Promise<ReturnType<typeof import("@test/helpers").makeInteractionChain> | null> => null,
    ),
    createChatStorage: mock(() => storage),
    // A real catalog over stubbed probe seams: a case reads the offers it learned and why one
    // agent is unavailable, which a stub catalog cannot answer.
    createAcpCatalog: (catalogInput: Parameters<typeof api._chatCommandDeps.createAcpCatalog>[0]) =>
      createAcpCatalog({ ...catalogInput, sessionsDir: undefined }),
    // A stub, so no chat command test reads or writes the real recent-model file.
    createRecentModelStore: (_input2: Parameters<typeof api._chatCommandDeps.createRecentModelStore>[0]) => ({
      load: async () => [],
      save: async () => {},
    }),
    createChatHost: mock((hostInput: Parameters<typeof createChatHost>[0]) => buildHost(hostInput)),
    // Chat command tests touch no real global nax directory: the memory mirror lives there.
    createMemoryHost: mock(async (..._args: Parameters<typeof api._chatCommandDeps.createMemoryHost>) => null),
    renderChat: mock((props: ChatAppProps): ReturnType<typeof api._chatCommandDeps.renderChat> => {
      if (screen !== undefined) return realRenderChat(props);
      rendered.resolve();
      return shell;
    }),
    onSignal: (signal: Parameters<typeof api._chatCommandDeps.onSignal>[0], handler: () => Promise<void>) => {
      handlers.set(signal, handler);
      return () => {
        removed.push(signal);
        handlers.delete(signal);
      };
    },
    writeErr: mock((text: string) => {
      screen?.recordStderr(text);
    }),
    writeOut: mock((_message: string) => {}),
    setExitCode: mock((_code: number) => {}),
    exit: mock(() => {}),
  };
  return { ...api, deps, hostFns, hosts, config, handlers, removed, rendered, screen, shell, realRenderChat };
}

describe("chatCommand trusted startup (US-001)", () => {
  test("AC-1: announces the progress line on interactive stderr before discovery settles", async () => {
    const f = await fixture({ stderrTTY: true });
    const discovery = Promise.withResolvers<import("@/cli/auth-list").AuthListReport>();
    f.deps.collectAuthList.mockImplementation(() => discovery.promise);
    const running = f.chatCommand({}, f.deps);
    await waitForCondition(() => f.deps.collectAuthList.mock.calls.length === 1);
    expect(f.deps.writeErrRaw).toHaveBeenCalledWith(PROGRESS);
    discovery.resolve({ source: "file", providers: [] });
    await running;
  });

  test("opens with configured models and refreshes an open /model when auth settles", async () => {
    const f = await fixture({ screen: true });
    const discovery = Promise.withResolvers<import("@/cli/auth-list").AuthListReport>();
    f.deps.listCatalogModels.mockResolvedValue(["other/late-model"]);
    f.deps.lookupThinkingLevels.mockResolvedValue(["low"]);
    let renderedAtDiscovery = false;
    f.deps.collectAuthList.mockImplementation(() => {
      renderedAtDiscovery = f.deps.renderChat.mock.calls.length === 1;
      return discovery.promise;
    });
    const running = f.chatCommand({}, f.deps);
    await waitForCondition(() => f.deps.renderChat.mock.calls.length === 1);
    await f.rendered.promise;
    const host = f.hosts[0];
    assertDefined(host, "mounted host");
    expect(renderedAtDiscovery).toBe(true);
    expect(host.models).toContain("openai/gpt-6");
    expect(host.models).not.toContain("other/late-model");
    await f.screen?.resize(100, 32);
    for (const char of "/model") await f.screen?.press(char);
    await f.screen?.press(RETURN);
    for (const char of "late") await f.screen?.press(char);
    expect(f.screen?.rows().join(" ")).toContain("loading");
    await Promise.resolve(
      act(async () => {
        discovery.resolve({ source: "file", providers: [] });
        await host.modelsReady;
      }),
    );
    expect(host.effortLevels?.("other/late-model")).toEqual(["default", "low"]);
    expect(f.screen?.rows().join(" ")).toContain("late-model");
    expect(f.screen?.rows().join(" ")).not.toContain("loading");
    await f.screen?.press(CTRL_C);
    await f.screen?.press(CTRL_C);
    await running;
  });

  test("discovery preserves the highlighted model when a recent row appears above it", async () => {
    const f = await fixture({ screen: true });
    const discovery = Promise.withResolvers<import("@/cli/auth-list").AuthListReport>();
    f.config.models.native = { balanced: "openai/gpt-6", powerful: "demo/target" };
    f.deps.collectAuthList.mockImplementation(() => discovery.promise);
    f.deps.listCatalogModels.mockResolvedValue(["other/late-model"]);
    const running = f.chatCommand(
      {},
      {
        ...f.deps,
        createRecentModelStore: () => ({
          load: async () => ["openai/gpt-6", "other/late-model"],
          save: async () => {},
        }),
      },
    );
    await f.rendered.promise;
    await f.screen?.press("/model");
    await f.screen?.press(RETURN);
    await f.screen?.press("\x1b[B");
    expect(f.screen?.rows().join(" ")).toContain("❯ demo/target");
    await Promise.resolve(
      act(async () => {
        discovery.resolve({ source: "file", providers: [] });
        await f.hosts[0]?.modelsReady;
      }),
    );
    expect(f.screen?.rows().join(" ")).toContain("other/late-model");
    await f.screen?.press(RETURN);
    await f.screen?.press(CTRL_C);
    await running;
    expect(f.hostFns.switchTo).toHaveBeenCalledWith({ model: "demo/target" });
  });

  test("a resumed model gets its effort limits before provider discovery", async () => {
    const f = await fixture({ screen: true });
    const discovery = Promise.withResolvers<import("@/cli/auth-list").AuthListReport>();
    f.deps.collectAuthList.mockImplementation(() => discovery.promise);
    f.deps.lookupThinkingLevels.mockResolvedValue(["low"]);
    f.deps.createChatHost.mockImplementation((input) => {
      const host = createChatHost({
        ...input,
        open: async () => ({
          session: makeScriptedSession(EXIT_STATE.sessionId, async function* () {}),
          meta: { ...EXIT_STATE.meta, model: "other/resumed[low]" },
          release: async () => {},
        }),
      });
      f.hosts.push(host);
      return host;
    });
    const running = f.chatCommand({ resume: EXIT_STATE.sessionId }, f.deps);
    await f.rendered.promise;
    const host = f.hosts[0];
    assertDefined(host, "resumed host");
    const levels = host.effortLevels?.(host.current().model);
    await f.screen?.press("/effort high");
    await f.screen?.press(RETURN);
    expect(f.screen?.rows().join(" ")).toContain('effort "high" is not available');
    discovery.resolve({ source: "file", providers: [] });
    await f.screen?.press(CTRL_C);
    await running;
    expect(levels).toEqual(["default", "low"]);
  });

  test("opening /model after discovery never draws a loading frame", async () => {
    const f = await fixture({ screen: true });
    const running = f.chatCommand({}, f.deps);
    await f.rendered.promise;
    await f.hosts[0]?.modelsReady;
    const pending = f.hosts[0]?.modelsReady;
    await f.screen?.press("/model");
    const start = f.screen?.capture.length;
    await f.screen?.press(RETURN);
    const frames = f.screen?.capture
      .slice(start)
      .map(({ text }) => text)
      .join(" ");
    await f.screen?.press(CTRL_C);
    await f.screen?.press(CTRL_C);
    await running;
    expect(pending).toBeUndefined();
    expect(frames).toContain("openai/gpt-6");
    expect(frames).not.toContain("loading");
  });

  test("AC-2: a refused project exits 2 with no progress announcement", async () => {
    const f = await fixture({ stderrTTY: true });
    f.deps.ensureTrusted = async () => {
      throw new NaxError("Project not trusted: /repo", "PROJECT_UNTRUSTED", { stage: "trust", root: "/repo" });
    };
    await f.chatCommand({}, f.deps);
    expect(f.deps.setExitCode).toHaveBeenCalledWith(2);
    expect(f.deps.writeErrRaw).not.toHaveBeenCalled();
    // The same launch, trusted, does announce: the refusal comes before the announcement.
    const trusted = await fixture({ stderrTTY: true });
    await trusted.chatCommand({}, trusted.deps);
    expect(trusted.deps.writeErrRaw).toHaveBeenCalledWith(PROGRESS);
  });

  test("AC-3: SIGINT during a trusted startup exits with 130", async () => {
    const f = await fixture({ stderrTTY: true });
    const config = Promise.withResolvers<import("@/config").NaxConfig>();
    f.deps.loadConfig.mockImplementation(() => config.promise);
    const running = f.chatCommand({}, f.deps);
    await waitForCondition(() => f.handlers.has("SIGINT"));
    const interrupt = f.handlers.get("SIGINT");
    assertDefined(interrupt, "the startup SIGINT handler");
    await interrupt();
    expect(f.deps.setExitCode).toHaveBeenCalledWith(130);
    config.resolve(f.config);
    await running;
  });

  test("AC-3: a step that rejects after SIGINT leaves the interrupt as the outcome", async () => {
    const f = await fixture({ stderrTTY: true });
    const config = Promise.withResolvers<import("@/config").NaxConfig>();
    f.deps.loadConfig.mockImplementation(() => config.promise);
    const running = f.chatCommand({}, f.deps);
    await waitForCondition(() => f.deps.loadConfig.mock.calls.length === 1);
    const interrupt = f.handlers.get("SIGINT");
    assertDefined(interrupt, "the startup SIGINT handler");
    await interrupt();
    // The awaited composition step fails after the user already interrupted it.
    config.reject(new Error("config unreadable"));
    await running;
    expect(f.deps.setExitCode.mock.calls.map(([code]) => code)).toEqual([130]);
    expect(f.deps.writeErr).not.toHaveBeenCalled();
    expect(f.deps.renderChat).not.toHaveBeenCalled();
  });

  test("AC-4: a cancelled startup whose config settles late never mounts the screen", async () => {
    const f = await fixture({ stderrTTY: true });
    const config = Promise.withResolvers<import("@/config").NaxConfig>();
    f.deps.loadConfig.mockImplementation(() => config.promise);
    const running = f.chatCommand({}, f.deps);
    await waitForCondition(() => f.handlers.has("SIGINT"));
    const interrupt = f.handlers.get("SIGINT");
    assertDefined(interrupt, "the startup SIGINT handler");
    await interrupt();
    config.resolve(f.config);
    await running;
    expect(f.deps.renderChat).not.toHaveBeenCalled();
    expect(f.deps.createChatHost).not.toHaveBeenCalled();
    expect(f.deps.writeErr).not.toHaveBeenCalled();
  });

  test("AC-6: a fatal setup error exits 1", async () => {
    const f = await fixture({ stderrTTY: true });
    f.deps.loadConfig.mockRejectedValue(new Error("config failed"));
    await f.chatCommand({}, f.deps);
    expect(f.deps.setExitCode).toHaveBeenCalledWith(1);
    expect(f.deps.renderChat).not.toHaveBeenCalled();
  });

  test("AC-7: a fatal setup failure clears the progress line before reporting its error", async () => {
    const f = await fixture({ stderrTTY: true });
    const order: string[] = [];
    f.deps.writeErrRaw.mockImplementation((text: string) => {
      order.push(CLEARED.test(text) ? "clear" : text === PROGRESS ? "progress" : "other");
    });
    f.deps.writeErr.mockImplementation((text: string) => {
      order.push(`err:${text}`);
    });
    f.deps.loadConfig.mockRejectedValue(new Error("config failed"));
    await f.chatCommand({}, f.deps);
    expect(order).toEqual(["progress", "clear", "err:config failed"]);
    expect(f.deps.setExitCode).toHaveBeenCalledWith(1);
  });

  test("AC-12: a cancelled startup releases an acquired host exactly once", async () => {
    const f = await fixture({ stderrTTY: true });
    const started = Promise.withResolvers<void>();
    f.hostFns.start.mockImplementation(() => {
      started.resolve();
      return new Promise<void>(() => {});
    });
    const running = f.chatCommand({}, f.deps);
    await started.promise;
    expect(f.deps.createChatHost).toHaveBeenCalledTimes(1);
    const interrupt = f.handlers.get("SIGINT");
    assertDefined(interrupt, "the startup SIGINT handler");
    await interrupt();
    await running;
    expect(f.hostFns.close).toHaveBeenCalledTimes(1);
    expect(f.deps.renderChat).not.toHaveBeenCalled();
    expect(f.deps.setExitCode).toHaveBeenCalledWith(130);
  });

  test("AC-13: a redirected stderr gets no transient progress control bytes", async () => {
    const f = await fixture({ stderrTTY: false });
    await f.chatCommand({}, f.deps);
    expect(f.deps.writeErrRaw).not.toHaveBeenCalled();
    expect(f.deps.renderChat).toHaveBeenCalledTimes(1);
    // The interactive stderr of the same startup is the one that carries the line.
    const interactive = await fixture({ stderrTTY: true });
    await interactive.chatCommand({}, interactive.deps);
    expect(interactive.deps.writeErrRaw).toHaveBeenCalledWith(PROGRESS);
  });

  test("AC-14: the progress line is cleared before the first interactive frame", async () => {
    const f = await fixture({ stderrTTY: true });
    const order: string[] = [];
    f.deps.writeErrRaw.mockImplementation((text: string) => {
      order.push(CLEARED.test(text) ? "clear" : text === PROGRESS ? "progress" : "other");
    });
    f.deps.renderChat.mockImplementation(() => {
      order.push("render");
      return f.shell;
    });
    await f.chatCommand({}, f.deps);
    expect(order).toEqual(["progress", "clear", "render"]);
  });
});

describe("chatCommand mounted terminal (US-001)", () => {
  test("AC-5: after handoff one Ctrl+C reaches the mounted ChatApp idle exit once", async () => {
    const f = await fixture({ screen: true });
    const closesAtExit: number[] = [];
    f.screen?.observeExit(() => closesAtExit.push(f.hostFns.close.mock.calls.length));
    let settled = false;
    const running = f.chatCommand({}, f.deps).then(() => {
      settled = true;
    });
    await f.rendered.promise;
    // The startup handler is gone at handoff, so the mounted screen owns Ctrl+C.
    expect(f.handlers.has("SIGINT")).toBe(false);
    expect(f.removed).toEqual(["SIGINT"]);
    expect(f.hostFns.close).not.toHaveBeenCalled();
    await f.screen?.press(CTRL_C);
    await running;
    expect(settled).toBe(true);
    expect(closesAtExit).toEqual([1]);
    expect(f.deps.writeOut).toHaveBeenCalledWith(EXIT_SUMMARY);
    expect(f.deps.setExitCode).not.toHaveBeenCalled();
  });

  test("AC-8: two late ACP probe failures leave the fallback stderr unchanged", async () => {
    const probes = heldProbes();
    const f = await fixture({ screen: true });
    const running = f.chatCommand({}, f.deps);
    await f.rendered.promise;
    expect(probes.pending.size).toBe(2);
    const before = f.deps.writeErr.mock.calls.length;
    probes.failLoggedOut();
    await probes.settle();
    expect(f.deps.writeErr.mock.calls.length).toBe(before);
    await f.screen?.press(CTRL_C);
    await running;
  });

  test("AC-8: two late ACP probe failures leave the initialized logger's output unchanged", async () => {
    const probes = heldProbes();
    initLogger({ level: "debug", useChalk: false });
    const f = await fixture({ screen: true });
    const { lines } = await withConsoleCapture(async () => {
      const running = f.chatCommand({}, f.deps);
      await f.rendered.promise;
      probes.failLoggedOut();
      await probes.settle();
      await f.screen?.press(CTRL_C);
      await running;
    });
    expect(probes.pending.size).toBe(2);
    expect(lines.filter((line) => /ACP/.test(line))).toEqual([]);
  });

  test("AC-9: the 80x24 terminal capture keeps the header above the transcript with the footer last", async () => {
    const probes = heldProbes();
    const f = await fixture({ screen: true });
    const running = f.chatCommand({}, f.deps);
    await f.rendered.promise;
    await f.screen?.resize(80, 24);
    const mountedAt = f.screen?.capture.length ?? 0;
    probes.failLoggedOut();
    await probes.settle();
    // Nothing the late probes reported reached the terminal the screen is drawing on.
    expect((f.screen?.capture.slice(mountedAt) ?? []).filter((entry) => entry.stream === "err")).toEqual([]);
    const rows = f.screen?.rows() ?? [];
    const header = rows.findIndex((row) => row.includes("nax chat"));
    const transcript = rows.findIndex((row) => row.includes("what is this repo?"));
    expect(header).toBe(0);
    expect(rows[2]).toBe(RULE.repeat(80));
    expect(transcript).toBeGreaterThan(2);
    expect(rows.at(-1)).toContain("guarded");
    await f.screen?.press(CTRL_C);
    await running;
  });

  test("AC-10: /model shows the unavailable agent's note after an installed ACP probe failed", async () => {
    const probes = heldProbes();
    const f = await fixture({ screen: true });
    const running = f.chatCommand({}, f.deps);
    await f.rendered.promise;
    probes.failLoggedOut();
    await probes.settle();
    await f.screen?.resize(80, 24);
    for (const char of "/model") await f.screen?.press(char);
    await f.screen?.press(RETURN);
    const rows = f.screen?.rows() ?? [];
    expect(rows.some((row) => row.includes("Claude Code") && row.includes("unavailable: not logged in"))).toBe(true);
    await f.screen?.press(CTRL_C);
    await f.screen?.press(CTRL_C);
    await running;
  });

  test("AC-11: a normal quit prints the session summary on stdout after the screen is restored", async () => {
    const f = await fixture({ screen: true });
    let writesAtSummary = -1;
    f.deps.writeOut.mockImplementation(() => {
      writesAtSummary = f.screen?.writes.length ?? -1;
    });
    const running = f.chatCommand({}, f.deps);
    await f.rendered.promise;
    await f.screen?.press(CTRL_C);
    await running;
    expect(f.deps.writeOut).toHaveBeenCalledTimes(1);
    expect(f.deps.writeOut).toHaveBeenCalledWith(EXIT_SUMMARY);
    const leaveAt = (f.screen?.writes.indexOf(LEAVE_ALT_SCREEN) ?? -1) + 1;
    expect(leaveAt).toBeGreaterThan(0);
    expect(writesAtSummary).toBeGreaterThanOrEqual(leaveAt);
    expect(f.deps.setExitCode).not.toHaveBeenCalled();
  });
});

describe("the chat logger's terminal gate (US-001 AC-8)", () => {
  /** A real ownership over inert seams, so the handoff is the one the chat command makes. */
  function ownership() {
    return createStartupOwnership({
      stderrIsTTY: () => true,
      writeErrRaw: mock((_text: string) => {}),
      onSignal: () => () => {},
      setExitCode: mock((_code: number) => {}),
    });
  }

  test("writes every level to the terminal it owns and nothing after the handoff", () => {
    const lines: string[] = [];
    const startup = ownership();
    const logger = createChatLogger({ initialized: null, writeErr: (line) => lines.push(line), ownership: startup });
    // The line the command announces is the ownership's own.
    expect(STARTUP_PROGRESS).toBe(PROGRESS);
    logger.warn("chat", "one");
    logger.error("chat", "two");
    logger.info("chat", "three");
    logger.debug("chat", "four");
    expect(lines).toEqual(["[chat] one", "[chat] two", "[chat] three", "[chat] four"]);
    startup.handoff();
    logger.warn("chat", "five");
    logger.error("chat", "six");
    logger.info("chat", "seven");
    logger.debug("chat", "eight");
    expect(lines).toHaveLength(4);
  });

  test("delegates every level to the initialized run logger until the handoff", () => {
    const initialized = makeLogger();
    const startup = ownership();
    const logger = createChatLogger({ initialized, writeErr: () => {}, ownership: startup });
    logger.warn("chat", "one");
    logger.error("chat", "two");
    logger.info("chat", "three", { agent: "claude" });
    logger.debug("chat", "four");
    startup.handoff();
    logger.debug("chat", "five");
    expect(initialized.calls.map(({ level, message }) => `${level}:${message}`)).toEqual([
      "warn:one",
      "error:two",
      "info:three",
      "debug:four",
    ]);
    expect(initialized.calls[2]?.data).toEqual({ agent: "claude" });
  });
});
