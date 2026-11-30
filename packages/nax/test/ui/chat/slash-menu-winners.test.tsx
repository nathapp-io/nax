/**
 * The slash menu over a catalog whose two packages declare the same command name.
 *
 * `/deploy` is declared by the first package and shadowed by the second, so a menu built from
 * every loaded resource would draw it twice. Each frame here is the screen's own output, driven
 * by the key sequences a terminal sends, so the assertions are about what the user sees and what
 * the host was asked to send. The screen reports its size through a `resize` event because
 * `ink-testing-library`'s stream carries no rows until one is defined.
 */
import { afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, render } from "ink-testing-library";
import { act } from "react";
import { type ChatHost, type ChatHostState, createChatAskController } from "@/chat";
import { buildResourceCatalog, type CommandResource, type ResourcePackage } from "@/resources";
import { ChatApp } from "@/tui/chat";

const RETURN = "\r";

/** The microtask turns a command's async expansion and send need before the frame is read. */
const SETTLE_TICKS = 6;

/** The menu rows that name `deploy`: the pointer's, or an unselected one's. */
const DEPLOY_ROW = /^(❯ | {2})\/deploy\b/;

/** The listener a send is handed, so the fake takes the same two arguments a real one does. */
type SendListener = Parameters<ChatHost["send"]>[1];

const STATE: ChatHostState = {
  sessionId: "winner-session",
  mode: "guarded",
  model: "winner-model",
  meta: {
    schemaVersion: 1,
    sessionId: "winner-session",
    cwd: "/repo",
    mode: "ask",
    model: "winner-model",
    bashApproval: "gated",
    title: null,
    createdAt: "now",
    updatedAt: null,
    costUsd: 0,
  },
};

/** A `claude-project` package holding one catalog command. */
function packageOf(id: string, command: CommandResource): ResourcePackage {
  return {
    id,
    origin: { kind: "claude-project" },
    root: `/${id}`,
    commands: [command],
    skills: [],
    agents: [],
    mcpServers: [],
    hooks: [],
    diagnostics: [],
  };
}

/** A catalog command named `deploy`, whose template names the package it came from. */
function deploy(template: string, path: string): CommandResource {
  return {
    kind: "command",
    name: "deploy",
    qualifiedName: "deploy",
    description: `Run ${template}`,
    template,
    path,
    origin: { kind: "claude-project" },
  };
}

/** The catalog a repository with a shadowed `deploy` loads: the first package wins the name. */
function shadowedCatalog(): ChatHost["catalog"] {
  return buildResourceCatalog([
    packageOf("first", deploy("first $ARGUMENTS", "/first/deploy.md")),
    packageOf("second", deploy("second $ARGUMENTS", "/second/deploy.md")),
  ]);
}

/** A mounted screen on an 80x30 terminal over a typed fake host. */
async function screen() {
  const send = mock<ChatHost["send"]>(async (_message: string, _listener: SendListener) => {});
  const host: ChatHost = {
    repoRoot: "/repo",
    catalog: shadowedCatalog(),
    models: [STATE.model],
    asks: createChatAskController({ mode: "guarded", answer: () => {} }),
    current: () => STATE,
    notice: () => undefined,
    send,
    cancel: mock(() => {}),
    close: mock(async () => {}),
    start: async () => {},
    clear: async () => {},
    resume: mock(async (_input: { id?: string }) => {}),
    switchTo: async () => {},
    listSessions: async () => [],
  };
  const ui = render(<ChatApp host={host} />);
  await Promise.resolve(
    act(async () => {
      Object.defineProperty(ui.stdout, "columns", { value: 80, configurable: true });
      Object.defineProperty(ui.stdout, "rows", { value: 30, configurable: true });
      ui.stdout.emit("resize");
    }),
  );
  /** The frame's rows as the terminal shows them: no escape codes, no trailing blanks. */
  const rows = (): string[] =>
    Bun.stripANSI(ui.lastFrame() ?? "")
      .split("\n")
      .map((row) => row.trimEnd());
  /** One keypress per frame, the way a terminal delivers typing. */
  const type = (text: string): void => {
    for (const char of text) {
      act(() => {
        ui.stdin.write(char);
      });
    }
  };
  /** Return on the row the menu has selected, drained through the screen's own command path. */
  const runSelected = async (): Promise<void> => {
    await Promise.resolve(
      act(async () => {
        ui.stdin.write(RETURN);
      }),
    );
    for (let tick = 0; tick < SETTLE_TICKS; tick++) {
      await Promise.resolve(
        act(async () => {
          await Promise.resolve();
        }),
      );
    }
  };
  return { ui, host, send, rows, type, runSelected };
}

afterEach(() => {
  cleanup();
  mock.restore();
});

describe("SlashMenu over a shadowed catalog command", () => {
  test("winners AC-13 /dep draws one row for the deploy two packages declare", async () => {
    const ui = await screen();
    ui.type("/dep");
    const drawn = ui.rows().filter((row) => DEPLOY_ROW.test(row));
    expect(drawn).toHaveLength(1);
    expect(drawn[0]).toStartWith("❯ /deploy");
  });

  test("winners AC-14 return on that row runs the first package's deploy", async () => {
    const ui = await screen();
    ui.type("/dep");
    expect(ui.rows().some((row) => row.startsWith("❯ /deploy"))).toBe(true);
    await ui.runSelected();
    expect(ui.send).toHaveBeenCalledTimes(1);
    expect(ui.send.mock.calls[0]?.[0]).toStartWith("first");
  });
});
