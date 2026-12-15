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
import { helpPickerModel, helpSummary, stagesFromHelp } from "@/tui/chat/help-picker";
import { CHAT_KEYS } from "@/tui/chat/help-text";
import { pickerLayout, pickerModel, pickerRows } from "@/tui/chat/Picker";
import { COMMAND_DESCRIPTIONS, COMMANDS, runSlashCommand } from "@/tui/chat/slash-commands";
import { displayWidth, plainText } from "@/tui/chat/styled-line";
import { resolveChatTheme } from "@/tui/chat/theme";

const NATIVE_MODEL = "openai/gpt-6";
const ACP_MODEL = "acp:codex";

/** The width every built-in's label is padded to: `/sessions`, the longest, is nine columns. */
const LABEL_COLUMNS = 9;

/** The columns a row's pointer prefix, its label and the column gap take before the detail. */
const DETAIL_COLUMN = 13;

/** The width every keyboard key is padded to: `shift+up/down`, the widest, is thirteen columns. */
const KEY_COLUMNS = 13;

/** The columns a keyboard row's pointer prefix, its padded key and the gap take before the action. */
const KEY_ACTION_COLUMN = 17;

/** The columns every picker is laid out into by the layout cases. */
const WIDTH = 80;

/** The rows a help picker's frame and title claim, before any entry is drawn. */
const FRAME_ROWS = 3;

/** The one summary line a catalog-producing host draws under its rows. */
const TWO_AND_ONE = "2 commands · 1 skill — type / to search; /skills for details";

const THEME = resolveChatTheme({ env: {}, colorLevel: 0 });
const ORIGIN = { kind: "claude-project" } as const;

/** A command row's label: its slash name, padded to the one width every row shares. */
function paddedLabel(name: string): string {
  return `/${name}`.padEnd(LABEL_COLUMNS);
}

/** The built-ins whose Help row stages the command instead of running it (US-005). */
const STAGED = new Set(["clear", "quit"]);

/**
 * What a built-in's Help row draws after its label: the description the slash menu gives it,
 * then what Return does with the row — run the command, or stage its line into the prompt.
 */
function helpDetail(name: (typeof COMMANDS)[number]): string {
  const hint = STAGED.has(name) ? "Enter stages" : "Enter runs";
  return `${COMMAND_DESCRIPTIONS[name]} · ${hint}`;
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

  test("AC-5 the first nineteen entries are the built-ins, in COMMANDS order", () => {
    // Nineteen is the whole built-in set: the slice below would otherwise silently shorten.
    expect(COMMANDS).toHaveLength(19);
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

  test("AC-7 each built-in's detail is its description, then what Return does with it", () => {
    expect(model.entries.slice(0, COMMANDS.length).map((entry) => entry.detail)).toEqual(
      COMMANDS.map((name) => helpDetail(name)),
    );
  });

  test("AC-8 the nineteenth entry is the Keyboard heading, naming nothing", () => {
    expect(model.entries[COMMANDS.length]).toEqual({ value: "", label: "Keyboard" });
  });

  test("AC-3 the keyboard rows follow it, one per CHAT_KEYS entry", () => {
    const labels = CHAT_KEYS.map((entry) => ({
      value: "",
      label: `${entry.key.padEnd(KEY_COLUMNS)}  ${entry.action}`,
    }));
    expect(model.entries.slice(COMMANDS.length + 1)).toEqual(labels);
    // A keyboard row carries no detail, so `labelColumns` keeps measuring only the built-ins
    // and the descriptions stay where they are today (AC-5).
    expect(model.entries.slice(COMMANDS.length + 1).every((entry) => entry.detail === undefined)).toBe(true);
    // The block's own heading is the entry above these, never the first of them.
    expect(model.entries[COMMANDS.length + 1]?.label).not.toBe("Keyboard");
  });

  test("AC-3 pads each key to thirteen columns, two spaces and the action", () => {
    expect(model.entries[COMMANDS.length + 1]?.label).toBe("enter          send");
    // The widest key is what the column is measured from, so no label overruns it.
    expect(KEY_COLUMNS).toBe("shift+up/down".length);
  });

  test("AC-10 a summary is the model's muted note", () => {
    const noted = helpPickerModel({ summary: TWO_AND_ONE });
    expect(noted.note).toEqual({ text: TWO_AND_ONE, tone: "muted" });
  });

  test("AC-11 no summary means no note row at all", () => {
    expect(model.note).toBeUndefined();
  });

  test("the entries are the built-ins, the heading and the fifteen keyboard rows", () => {
    expect(model.entries).toHaveLength(COMMANDS.length + 1 + CHAT_KEYS.length);
    expect(model.entries).toHaveLength(35);
  });
});

describe("what a Help row's Return does (US-005)", () => {
  test("AC-3 only /clear and /quit stage their command instead of running it", () => {
    expect(COMMANDS.filter((name) => stagesFromHelp(name))).toEqual(["clear", "quit"]);
  });

  test("AC-1 an ordinary built-in runs on Return", () => {
    for (const name of COMMANDS.filter((entry) => !STAGED.has(entry))) {
      expect(stagesFromHelp(name)).toBe(false);
    }
  });

  test("AC-1 AC-3 each row advertises the one thing its Return does", () => {
    const entries = helpPickerModel({}).entries.slice(0, COMMANDS.length);
    for (const [at, name] of COMMANDS.entries()) {
      const detail = entries[at]?.detail ?? "";
      expect(detail.endsWith(STAGED.has(name) ? " · Enter stages" : " · Enter runs")).toBe(true);
    }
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

  test("AC-15 a budget of forty rows draws all thirty-five entries under the three frame rows", () => {
    expect(helpPickerModel({}).entries).toHaveLength(35);
    expect(pickerRows(helpPickerModel({}), 40)).toBe(FRAME_ROWS + 35);
  });

  test("AC-16 at width eighty every built-in row starts its description at the same column", () => {
    const layout = pickerLayout(model, { width: 80, budget: 40, theme: THEME });
    // The frame's own two rules and its title come first; the entries follow.
    expect(plainText(layout.lines[1] ?? [])).toBe("Help");
    const rows = layout.lines.slice(2, 2 + COMMANDS.length).map((line) => plainText(line));
    expect(rows).toHaveLength(COMMANDS.length);
    for (const [at, name] of COMMANDS.entries()) {
      const row = rows[at] ?? "";
      expect(row.slice(DETAIL_COLUMN)).toBe(helpDetail(name));
      expect(row.indexOf(helpDetail(name))).toBe(DETAIL_COLUMN);
    }
    // The pointer's two columns hold the selected first row and a blank for every other one, so
    // the label starts at the same column whatever the pointer draws.
    expect(rows[0]?.startsWith(`${THEME.glyphs.pointer} `)).toBe(true);
    expect(rows.slice(1).every((row) => row.startsWith("  "))).toBe(true);
    expect(layout.rows).toBe(pickerRows(model, 40));
  });

  test("AC-4 every key's action starts at display column seventeen", () => {
    const layout = pickerLayout(model, { width: WIDTH, budget: 40, theme: THEME });
    // The frame's two rules and its title, then the built-ins, the heading and the keys.
    const first = 2 + COMMANDS.length + 1;
    const rows = layout.lines.slice(first, first + CHAT_KEYS.length).map((line) => plainText(line));
    expect(rows).toHaveLength(CHAT_KEYS.length);
    for (const [at, entry] of CHAT_KEYS.entries()) {
      const row = rows[at] ?? "";
      // The first seventeen code units are the pointer's two columns, the padded key and the
      // two-column gap: they measure seventeen display columns, so the action starts there.
      expect(displayWidth(row.slice(0, KEY_ACTION_COLUMN))).toBe(KEY_ACTION_COLUMN);
      expect(row.slice(KEY_ACTION_COLUMN)).toBe(entry.action);
    }
  });

  test("AC-5 the keyboard rows leave every built-in description at display column thirteen", () => {
    const layout = pickerLayout(model, { width: WIDTH, budget: 40, theme: THEME });
    const rows = layout.lines.slice(2, 2 + COMMANDS.length).map((line) => plainText(line));
    for (const [at, name] of COMMANDS.entries()) {
      const row = rows[at] ?? "";
      // A keyboard entry carries no detail, so it never widens `labelColumns`: the built-ins'
      // descriptions sit at the column they sat at before the keys were padded.
      expect(displayWidth(row.slice(0, DETAIL_COLUMN))).toBe(DETAIL_COLUMN);
      expect(row.slice(DETAIL_COLUMN)).toBe(helpDetail(name));
    }
  });

  test("AC-6 the longest key row is drawn whole and no row is wider than eighty columns", () => {
    const layout = pickerLayout(model, { width: WIDTH, budget: 40, theme: THEME });
    const rows = layout.lines.map((line) => plainText(line));
    const longest = 2 + COMMANDS.length + 1 + CHAT_KEYS.findIndex((entry) => entry.key === "ctrl+b");
    // `ctrl+b`'s row is the widest of the block: two pointer columns, thirteen, two and
    // fifty-eight make seventy-five, so it fits an eighty-column picker without being cut.
    expect(rows[longest]?.endsWith("(twice in tmux)")).toBe(true);
    expect(displayWidth(rows[longest] ?? "")).toBe(75);
    for (const row of rows) expect(displayWidth(row)).toBeLessThanOrEqual(WIDTH);
  });
});

/**
 * The help overlay's closing rule, which is the one row that says the window is a window: the
 * overlay is a block of text with no paging affordance of its own, so a rule that withheld
 * nothing draws plain and a rule that did says how many rows are above or below the window.
 */
describe("the help picker's closing rule", () => {
  const model = helpPickerModel({});

  /** The closing rule row, as a case reads it back: the last row the picker draws. */
  const closing = (selected: number, budget = 20): string => {
    const layout = pickerLayout(helpPickerModel({}), { width: WIDTH, budget, theme: THEME, selected });
    return plainText(layout.lines.at(-1) ?? []);
  };

  /** `rule` `lead` glyphs, a space, the cue, a space, then `rule` filling the rest of the width. */
  const cueRow = (cue: string): string =>
    `${THEME.glyphs.rule.repeat(2)} ${cue} ${THEME.glyphs.rule.repeat(WIDTH - cue.length - 4)}`;

  test("AC-7 a window on the first entry says how many rows are below it", () => {
    // Three frame rows leave seventeen of the thirty-five entries, so eighteen are withheld.
    expect(pickerLayout(model, { width: WIDTH, budget: 20, theme: THEME, selected: 0 }).lines).toHaveLength(20);
    expect(closing(0)).toBe(cueRow("18 more below"));
    expect(displayWidth(closing(0))).toBe(WIDTH);
  });

  test("AC-8 a window on the last entry says how many rows are above it", () => {
    expect(closing(34)).toBe(cueRow("18 more above"));
    expect(displayWidth(closing(34))).toBe(WIDTH);
  });

  test("AC-9 a window between the two ends counts the rows on both sides", () => {
    expect(closing(20)).toBe(cueRow("4 above · 14 below"));
    expect(displayWidth(closing(20))).toBe(WIDTH);
  });

  test("AC-10 the cue is muted and the rule around it keeps the border tone", () => {
    const layout = pickerLayout(model, { width: WIDTH, budget: 20, theme: THEME, selected: 0 });
    const rule = layout.lines.at(-1) ?? [];
    expect(rule.map((span) => span.text)).toEqual([
      THEME.glyphs.rule.repeat(2),
      " 18 more below ",
      THEME.glyphs.rule.repeat(WIDTH - 17),
    ]);
    expect(rule.map((span) => span.color)).toEqual(["border", "muted", "border"]);
  });

  test("AC-11 a window that withholds nothing draws a plain rule", () => {
    expect(closing(0, 40)).toBe(THEME.glyphs.rule.repeat(WIDTH));
  });

  test("AC-12 only the help picker carries the cue", () => {
    const modelPicker = pickerModel({
      kind: "model",
      models: Array.from({ length: 20 }, (_unused, index) => `p/model-${index + 1}`),
      currentModel: "p/model-1",
      currentMode: "guarded",
    });
    expect(modelPicker.entries).toHaveLength(20);
    const layout = pickerLayout(modelPicker, { width: WIDTH, budget: 12, theme: THEME, selected: 0 });
    // Eight of the twenty rows are drawn, so eleven are withheld — and the rule says nothing
    // about them: the model list pages with a cap, the help overlay does not.
    expect(layout.lines.at(-1)?.map((span) => span.text)).toEqual([THEME.glyphs.rule.repeat(WIDTH)]);
    expect(plainText(layout.lines.at(-1) ?? [])).toBe(THEME.glyphs.rule.repeat(WIDTH));
  });
});
