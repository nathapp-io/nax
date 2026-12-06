/**
 * US-004: `/feature` with no name answers with the feature picker instead of a usage line, and
 * a named feature still builds the send the command has always built. The named case is here
 * so the picker's arrival cannot quietly change the path a typed `/feature <name>` takes.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { type ChatHost, type ChatHostState, createChatAskController } from "@/chat";
import { _slashCommandDeps, parseSlashCommand, runSlashCommand } from "@/tui/chat/slash-commands";

const NATIVE_MODEL = "openai/gpt-6";
const ORIGINAL_READ_TEXT = _slashCommandDeps.readText;

afterEach(() => {
  _slashCommandDeps.readText = ORIGINAL_READ_TEXT;
});

function stateOf(model: string): ChatHostState {
  return {
    sessionId: "feature-command-session",
    mode: "guarded",
    model,
    meta: {
      schemaVersion: 1,
      sessionId: "feature-command-session",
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

function makeHost(model = NATIVE_MODEL): ChatHost {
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

/** The files the command's reads answer, by the path the read was given. */
function stubReads(files: Readonly<Record<string, string>>): void {
  _slashCommandDeps.readText = async (path) => files[path];
}

async function run(line: string, host: ChatHost = makeHost()) {
  const shown: string[] = [];
  const command = parseSlashCommand(line);
  if (!command) throw new Error("fixture must be a slash command");
  const outcome = await runSlashCommand(command, { host, show: (text) => shown.push(text) });
  return { outcome, shown };
}

describe("runSlashCommand for /feature", () => {
  test("AC-1 with no argument opens the feature picker and shows nothing", async () => {
    const { outcome, shown } = await run("/feature");
    expect(outcome).toEqual({ kind: "picker", picker: "feature" });
    expect(shown).toEqual([]);
  });

  test("AC-2 with a name and a spec.md in place still sends the feature message", async () => {
    stubReads({ "/repo/.nax/features/demo/spec.md": "# Demo spec" });
    const { outcome, shown } = await run("/feature demo");
    expect(outcome?.kind).toBe("send");
    const message = outcome?.kind === "send" ? outcome.message : "";
    expect(message).toContain("## Feature demo");
    expect(message).toContain("# Demo spec");
    expect(shown).toEqual([]);
  });

  test("a named feature with no spec.md still warns and sends nothing", async () => {
    stubReads({});
    const { outcome, shown } = await run("/feature demo");
    expect(outcome).toBeUndefined();
    expect(shown).toEqual(["no feature demo (looked in /repo/.nax/features/demo)"]);
  });
});
