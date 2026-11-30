/**
 * US-003 — `/help` as an overlay: the picker's rows, its summary note and the window the
 * picker draws them in.
 *
 * `/help` used to print into the transcript, with one row per built-in and a second row per
 * keyboard key. It now answers with a `picker` outcome, and the screen's existing picker draws
 * it: built-in rows whose descriptions line up in one column, the keyboard block below them,
 * and one muted summary row naming the catalog's commands and skills.
 *
 * The rows are asserted from the exported model rather than from a rendered frame — the frame
 * lives in `test/ui/chat/chat-help-overlay.test.tsx` — so a label's padding, a description and
 * the order they are drawn in are each pinned to the letter.
 */
import { describe, expect, test } from "bun:test";
import { type ChatHost, type ChatHostState, createChatAskController } from "@/chat";
import { buildResourceCatalog, type ResourcePackage } from "@/resources";
import { helpPickerModel, helpSummary } from "@/tui/chat/help-picker";
import { CHAT_KEYBOARD_HELP } from "@/tui/chat/help-text";
import { pickerLayout, pickerRows } from "@/tui/chat/Picker";
import { COMMAND_DESCRIPTIONS, COMMANDS, runSlashCommand } from "@/tui/chat/slash-commands";
import { plainText } from "@/tui/chat/styled-line";
import { resolveChatTheme } from "@/tui/chat/theme";

const NATIVE_MODEL = "openai/gpt-6";
const ACP_MODEL = "acp:codex";

/** The width every built-in's label is padded to: `/sessions`, the longest, is nine columns. */
const LABEL_COLUMNS = 9;

/** The columns a row's pointer prefix, its label and the column gap take before the detail. */
const DETAIL_COLUMN = 13;

/** The one summary line a catalog-producing host draws under its rows. */
const TWO_AND_ONE = "2 commands · 1 skill — type / to search; /skills for details";

const THEME = resolveChatTheme({ env: {}, colorLevel: 0 });
const ORIGIN = { kind: "claude-project" } as const;

/** A command row's label: its slash name, padded to the one width every row shares. */
function paddedLabel(name: string): string {
  return `/${name}`.padEnd(LABEL_COLUMNS);
}

function stateOf(model: string): ChatHostState {
  return {
    sessionId: "help-picker-session",
    mode: "guarded",
    model,
    meta: {
      schemaVersion: 1,
      sessionId: "help-picker-session",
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

/** A chat host on one model: `/help` reads nothing else to answer. */
function makeHost(model: string = NATIVE_MODEL): ChatHost {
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

/** One package's commands and skills, named so a shadowed copy is visible as a duplicate. */
function makePackage(name: string, commands: readonly string[], skills: readonly string[]): ResourcePackage {
  return {
    id: name,
    origin: ORIGIN,
    root: `/${name}`,
    agents: [],
    mcpServers: [],
    hooks: [],
    diagnostics: [],
    commands: commands.map((command) => ({
      kind: "command",
      name: command,
      qualifiedName: `${name}:${command}`,
      description: `Run ${command}`,
      template: `${command} $ARGUMENTS`,
      path: `/${name}/${command}.md`,
      origin: ORIGIN,
    })),
    skills: skills.map((skill) => ({
      kind: "skill",
      name: skill,
      qualifiedName: `${name}:${skill}`,
      description: `Explore ${skill}`,
      body: skill,
      baseDir: `/${name}/${skill}`,
      path: `/${name}/${skill}/SKILL.md`,
      modelInvocable: true,
      origin: ORIGIN,
    })),
  };
}

describe("runSlashCommand for /help", () => {
  test("AC-1 a native host answers with the help picker", async () => {
    const outcome = await runSlashCommand({ name: "help", args: [], rest: "" }, { host: makeHost(), show: () => {} });
    expect(outcome).toEqual({ kind: "picker", picker: "help" });
  });

  test("AC-2 a native host shows nothing into the transcript", async () => {
    const shown: string[] = [];
    await runSlashCommand({ name: "help", args: [], rest: "" }, { host: makeHost(), show: (text) => shown.push(text) });
    expect(shown).toEqual([]);
  });

  test("AC-3 the compact row is capitalized like every other description", () => {
    expect(COMMAND_DESCRIPTIONS.compact).toBe("Compact the conversation history");
  });
});

describe("helpPickerModel", () => {
  const model = helpPickerModel({});

  test("AC-4 its kind is help and its title is Help", () => {
    expect(model.kind).toBe("help");
    expect(model.title).toBe("Help");
  });

  test("AC-5 the first eighteen entries are the built-ins, in COMMANDS order", () => {
    // Eighteen is the whole built-in set: the slice below would otherwise silently shorten.
    expect(COMMANDS).toHaveLength(18);
    expect(model.entries.slice(0, COMMANDS.length).map((entry) => entry.value)).toEqual([...COMMANDS]);
  });

  test("AC-6 each built-in's label is its slash name padded to nine columns", () => {
    expect(model.entries.slice(0, COMMANDS.length).map((entry) => entry.label)).toEqual(
      COMMANDS.map((name) => paddedLabel(name)),
    );
    // Every label is the same width, which is what puts the descriptions in one column.
    expect(new Set(model.entries.slice(0, COMMANDS.length).map((entry) => entry.label.length))).toEqual(
      new Set([LABEL_COLUMNS]),
    );
  });

  test("AC-7 each built-in's detail is its description", () => {
    expect(model.entries.slice(0, COMMANDS.length).map((entry) => entry.detail)).toEqual(
      COMMANDS.map((name) => COMMAND_DESCRIPTIONS[name]),
    );
  });

  test("AC-8 the nineteenth entry is the Keyboard heading, naming nothing", () => {
    expect(model.entries[COMMANDS.length]).toEqual({ value: "", label: "Keyboard" });
  });

  test("AC-9 the keyboard rows follow it, one per line of the block after its first", () => {
    const lines = CHAT_KEYBOARD_HELP.split("\n").slice(1);
    expect(model.entries.slice(COMMANDS.length + 1)).toEqual(lines.map((line) => ({ value: "", label: line })));
    // The block's own heading is the entry above these, never the first of them.
    expect(model.entries[COMMANDS.length + 1]?.label).not.toBe("Keyboard");
  });

  test("AC-10 a summary is the model's muted note", () => {
    const noted = helpPickerModel({ summary: TWO_AND_ONE });
    expect(noted.note).toEqual({ text: TWO_AND_ONE, tone: "muted" });
  });

  test("AC-11 no summary means no note row at all", () => {
    expect(model.note).toBeUndefined();
  });

  test("the entries are the built-ins, the heading and the nine keyboard rows", () => {
    expect(model.entries).toHaveLength(COMMANDS.length + 1 + CHAT_KEYBOARD_HELP.split("\n").slice(1).length);
    expect(model.entries).toHaveLength(28);
  });
});

describe("helpSummary", () => {
  test("AC-12 two packages declaring deploy and one declaring review count as one command and one skill", () => {
    const catalog = buildResourceCatalog([
      makePackage("kit", ["deploy"], ["review"]),
      makePackage("extra", ["deploy"], []),
    ]);
    expect(helpSummary({ catalog })).toBe("1 command · 1 skill — type / to search; /skills for details");
  });

  test("AC-13 a host with no catalog has no summary", () => {
    expect(helpSummary({})).toBeUndefined();
  });

  test("AC-14 an ACP brain has no summary even with a catalog", () => {
    const catalog = buildResourceCatalog([makePackage("kit", ["deploy"], [])]);
    expect(helpSummary({ catalog, current: () => stateOf(ACP_MODEL) })).toBeUndefined();
  });

  test("a native model with a catalog keeps its summary", () => {
    const catalog = buildResourceCatalog([makePackage("kit", ["deploy"], [])]);
    expect(helpSummary({ catalog, current: () => stateOf(NATIVE_MODEL) })).toBe(
      "1 command · 0 skills — type / to search; /skills for details",
    );
  });

  test("an empty catalog has no summary to draw", () => {
    expect(helpSummary({ catalog: buildResourceCatalog([]) })).toBeUndefined();
  });
});

describe("the help overlay's rows in the picker", () => {
  const model = helpPickerModel({});

  test("AC-15 a budget of forty rows draws all twenty-eight entries under the three frame rows", () => {
    expect(helpPickerModel({}).entries).toHaveLength(28);
    expect(pickerRows(helpPickerModel({}), 40)).toBe(3 + 28);
  });

  test("AC-16 at width eighty every built-in row starts its description at the same column", () => {
    const layout = pickerLayout(model, { width: 80, budget: 40, theme: THEME });
    // The frame's own two rules and its title come first; the entries follow.
    expect(plainText(layout.lines[1] ?? [])).toBe("Help");
    const rows = layout.lines.slice(2, 2 + COMMANDS.length).map((line) => plainText(line));
    expect(rows).toHaveLength(COMMANDS.length);
    for (const [at, name] of COMMANDS.entries()) {
      const row = rows[at] ?? "";
      expect(row.slice(DETAIL_COLUMN)).toBe(COMMAND_DESCRIPTIONS[name]);
      expect(row.indexOf(COMMAND_DESCRIPTIONS[name])).toBe(DETAIL_COLUMN);
    }
    // The pointer's two columns hold the selected first row and a blank for every other one, so
    // the label starts at the same column whatever the pointer draws.
    expect(rows[0]?.startsWith(`${THEME.glyphs.pointer} `)).toBe(true);
    expect(rows.slice(1).every((row) => row.startsWith("  "))).toBe(true);
    expect(layout.rows).toBe(pickerRows(model, 40));
  });
});
