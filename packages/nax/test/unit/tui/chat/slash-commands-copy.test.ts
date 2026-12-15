/**
 * `/copy [N]` answers with a `copy` outcome naming how many responses back to copy; the screen
 * reads the transcript, so the command itself only validates the number. It is a built-in no
 * ACP brain owns, so an ACP session copies the same way a native one does.
 */
import { describe, expect, test } from "bun:test";
import { type ChatHost, type ChatHostState, createChatAskController } from "@/chat";
import { COMMAND_DESCRIPTIONS, COMMANDS, parseSlashCommand, runSlashCommand } from "@/tui/chat/slash-commands";

function stateOf(model: string): ChatHostState {
  return {
    sessionId: "copy-command-session",
    mode: "guarded",
    model,
    meta: {
      schemaVersion: 1,
      sessionId: "copy-command-session",
      cwd: "/repo",
      mode: "ask",
      model,
      bashApproval: "gated",
      title: null,
      createdAt: "now",
      updatedAt: null,
      costUsd: 0,
    },
  };
}

function hostOn(model: string): ChatHost {
  return {
    repoRoot: "/repo",
    models: [model],
    asks: createChatAskController({ mode: "guarded", answer: () => {} }),
    current: () => stateOf(model),
    notice: () => undefined,
    send: async () => {},
    start: async () => {},
    clear: async () => {},
    resume: async () => {},
    switchTo: async () => {},
    cancel: () => {},
    close: async () => {},
    listSessions: async () => [],
  };
}

async function run(line: string, model = "openai/gpt-6") {
  const shown: string[] = [];
  const command = parseSlashCommand(line);
  if (!command) throw new Error("fixture must be a slash command");
  const outcome = await runSlashCommand(command, { host: hostOn(model), show: (text) => shown.push(text) });
  return { outcome, shown };
}

describe("/copy", () => {
  test("is a listed built-in whose description names the optional response index", () => {
    expect(COMMANDS).toContain("copy");
    // US-005: the Help row and the slash menu both read this line, so it says what the number
    // after `/copy` counts — and which number is the latest response.
    expect(COMMAND_DESCRIPTIONS.copy).toBe("Copy a response; optional N (1 = latest)");
  });

  test("no argument copies the latest response", async () => {
    expect(await run("/copy")).toEqual({ outcome: { kind: "copy", back: 1 }, shown: [] });
  });

  test("a positive number copies that many responses back", async () => {
    expect(await run("/copy 3")).toEqual({ outcome: { kind: "copy", back: 3 }, shown: [] });
  });

  test.each(["0", "-1", "two", "1.5", "1 2"])("rejects %p with the usage line", async (arg) => {
    expect(await run(`/copy ${arg}`)).toEqual({ outcome: undefined, shown: ["usage: /copy [N]  (1 = latest)"] });
  });

  test("an ACP brain copies too rather than forwarding the line", async () => {
    expect(await run("/copy", "acp:codex")).toEqual({ outcome: { kind: "copy", back: 1 }, shown: [] });
  });
});
