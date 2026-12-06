import { describe, expect, test } from "bun:test";
import { toolResultPreview } from "@nathapp/nax-agent";
import {
  CARD_TAIL_LINE_MAX_CHARS,
  CARD_TAIL_LINES,
  type CardLine,
  CHILD_PREVIEW_LINES,
  DIFF_PREVIEW_LINES,
  diffLines,
  TOOL_ARG_LIMIT,
  type ToolCardModel,
  toolCardModel,
  toolTitle,
} from "@/tui/chat/tool-card";
import type { TranscriptEntry } from "@/tui/chat/transcript-model";

const AT = "2026-10-01T00:00:00.000Z";

type ToolEntry = Extract<TranscriptEntry, { kind: "tool" }>;
type ToolChild = ToolEntry["children"][number];

function toolEntry(overrides: Partial<ToolEntry> = {}): ToolEntry {
  return {
    kind: "tool",
    turnId: "t1",
    callId: "c1",
    name: "Read",
    input: { path: "a.ts" },
    startedAt: AT,
    status: "running",
    children: [],
    ...overrides,
  };
}

function card(overrides: Partial<ToolEntry> = {}): ToolCardModel {
  return toolCardModel(toolEntry(overrides), { expanded: false });
}

function child(callId: string, name: string, input: unknown): ToolChild {
  return { callId, name, input, status: "running" };
}

/** An entry whose call has finished: the only status that carries a result summary. */
function okCard(overrides: Partial<ToolEntry> = {}, expanded = false): ToolCardModel {
  return toolCardModel(toolEntry({ status: "ok", ...overrides }), { expanded });
}

/** Five result lines: a collapsed card keeps the first `BASH_PREVIEW_LINES` of them. */
const FIVE_LINES = "l1\nl2\nl3\nl4\nl5";

/** `AT` plus 38 seconds, so an agent's duration is a whole number of seconds. */
const AT_PLUS_38S = "2026-10-01T00:00:38.000Z";
/** `AT` plus 125 seconds: the agent run AC-16 states as `2m 05s`. */
const AT_PLUS_125S = "2026-10-01T00:02:05.000Z";

/** Ten removed and ten added lines: no common prefix or suffix, so a 20-line diff. */
const TEN_OLD_LINES = Array.from({ length: 10 }, (_, n) => `old${n}`).join("\n");
const TEN_NEW_LINES = Array.from({ length: 10 }, (_, n) => `new${n}`).join("\n");

/** `bytes` ASCII characters spread over `lines` lines, so the preview cap is reached exactly. */
function previewOfSize(bytes: number, lines: number): string {
  const chars = bytes - (lines - 1);
  const perLine = Math.floor(chars / lines);
  const rows = Array.from({ length: lines - 1 }, () => "x".repeat(perLine));
  rows.push("x".repeat(chars - perLine * (lines - 1)));
  return rows.join("\n");
}

/** One agent run's two finished children, in the order the card lists them. */
function twoChildren(): readonly ToolChild[] {
  return [child("c1", "Read", { path: "a.ts" }), child("c2", "Bash", { command: "ls" })];
}

/** Five children of one agent run: the preview keeps the last three, so two are counted. */
function fiveChildren(): readonly ToolChild[] {
  return [1, 2, 3, 4, 5].map((n) => child(`c${n}`, "Read", { path: `f${n}.ts` }));
}

const TITLE_CASES: Array<[string, string]> = [
  ["nax-skills__load", "Skill"],
  ["Read", "Read"],
  ["Bash", "Bash"],
];

const PATH_TOOLS: Array<[string, string]> = [
  ["Read", "src/a.ts"],
  ["Write", "src/a.ts"],
  ["Edit", "src/a.ts"],
  ["Delete", "src/a.ts"],
];

/** Names every plain object already has: a lookup must not answer for these. */
const INHERITED_NAMES: Array<[string, string]> = [
  ["constructor", "constructor"],
  ["toString", "toString"],
  ["__proto__", "__proto__"],
  ["hasOwnProperty", "hasOwnProperty"],
];

describe("toolTitle", () => {
  test("names the nax-agents run tool Agent", () => {
    expect(toolTitle("nax-agents__run")).toBe("Agent");
  });

  test.each(TITLE_CASES)("maps %s to %s", (name, expected) => {
    expect(toolTitle(name)).toBe(expected);
  });

  test.each(INHERITED_NAMES)("leaves the inherited object name %s unchanged", (name, expected) => {
    expect(toolTitle(name)).toBe(expected);
  });
});

describe("toolCardModel identity", () => {
  test("carries the title and the call's path for a running Read", () => {
    const model = card({ name: "Read", input: { path: "src/a.ts" } });
    expect(model.title).toBe("Read");
    expect(model.arg).toBe("src/a.ts");
  });

  test.each(INHERITED_NAMES)("keeps the inherited object name %s as its title", (name, expected) => {
    expect(card({ name }).title).toBe(expected);
  });

  test("is running with an empty summary while the call is in flight", () => {
    const model = card({ name: "Read", input: { path: "src/a.ts" } });
    expect(model.tone).toBe("running");
    expect(model.summary).toEqual([]);
  });
});

describe("toolCardModel sandbox marker (#2890)", () => {
  test.each([
    { name: "Bash", input: { command: "ls" } },
    { name: "RunCommand", input: { argv: ["bun", "test"] } },
  ])("$name carries the status the result reported", ({ name, input }) => {
    expect(okCard({ name, input, sandbox: "sandboxed" }).sandbox).toBe("sandboxed");
    expect(okCard({ name, input, sandbox: "unsandboxed" }).sandbox).toBe("unsandboxed");
  });

  test("a Bash card without a reported status has no marker", () => {
    expect("sandbox" in okCard({ name: "Bash", input: { command: "ls" } })).toBe(false);
  });

  test("a tool that is not Bash or Exec never shows the marker", () => {
    expect("sandbox" in okCard({ name: "Read", sandbox: "sandboxed" })).toBe(false);
  });
});

describe("toolCardModel arg", () => {
  test.each(PATH_TOOLS)("uses the path of a %s call", (name, path) => {
    expect(card({ name, input: { path } }).arg).toBe(path);
  });

  test("uses the first line of a Bash command", () => {
    expect(card({ name: "Bash", input: { command: "bun test\nexit" } }).arg).toBe("bun test");
  });

  test("keeps a single-line Bash command whole", () => {
    expect(card({ name: "Bash", input: { command: "bun run typecheck" } }).arg).toBe("bun run typecheck");
  });

  test("quotes a Grep pattern and appends the path when there is one", () => {
    expect(card({ name: "Grep", input: { pattern: "foo", path: "src" } }).arg).toBe('"foo", src');
  });

  test("quotes a Grep pattern that has no path", () => {
    expect(card({ name: "Grep", input: { pattern: "foo" } }).arg).toBe('"foo"');
  });

  test("uses a Glob's pattern", () => {
    expect(card({ name: "Glob", input: { pattern: "src/**/*.ts" } }).arg).toBe("src/**/*.ts");
  });

  test("uses a Git call's subcommand", () => {
    expect(card({ name: "Git", input: { subcommand: "log" } }).arg).toBe("log");
  });

  test("joins an agent call's agent and task", () => {
    const model = card({ name: "nax-agents__run", input: { agent: "explorer", task: "find x" } });
    expect(model.title).toBe("Agent");
    expect(model.arg).toBe("explorer: find x");
  });

  test("AC-12 an agent call with a model names it in brackets", () => {
    const model = card({
      name: "nax-agents__run",
      input: { agent: "explorer", task: "find x" },
      model: "openai/gpt-x",
    });
    expect(model.arg).toBe("explorer [openai/gpt-x]: find x");
  });

  test("AC-13 an agent call without a model keeps the plain text", () => {
    expect(card({ name: "nax-agents__run", input: { agent: "explorer", task: "find x" } }).arg).toBe(
      "explorer: find x",
    );
  });

  test("AC-3 an agentless call names the general agent beside its model and that model's source", () => {
    const model = card({
      name: "nax-agents__run",
      input: { task: "find x" },
      model: "p/x",
      modelSource: "override",
    });
    expect(model.arg).toBe("general [p/x · override]: find x");
  });

  test("AC-4 names where the call's model came from beside the model", () => {
    const model = card({
      name: "nax-agents__run",
      input: { agent: "explorer", task: "find x" },
      model: "openai/gpt-x",
      modelSource: "agent file",
    });
    expect(model.arg).toBe("explorer [openai/gpt-x · agent file]: find x");
  });

  test("AC-5 names only the model when the call's source is unknown", () => {
    const model = card({
      name: "nax-agents__run",
      input: { agent: "explorer", task: "find x" },
      model: "openai/gpt-x",
    });
    expect(model.arg).toBe("explorer [openai/gpt-x]: find x");
  });

  test("AC-6 an agent that is not a string leaves the call without an arg", () => {
    expect(card({ name: "nax-agents__run", input: { agent: 3, task: "find x" } }).arg).toBeUndefined();
  });

  test("AC-7 an agentless call without a model names the general agent alone", () => {
    expect(card({ name: "nax-agents__run", input: { task: "find x" } }).arg).toBe("general: find x");
  });

  test("names no source when the call carries a source but no model", () => {
    const model = card({
      name: "nax-agents__run",
      input: { task: "find x" },
      modelSource: "override",
    });
    expect(model.arg).toBe("general: find x");
  });

  test("uses a skill call's name", () => {
    const model = card({ name: "nax-skills__load", input: { name: "review" } });
    expect(model.title).toBe("Skill");
    expect(model.arg).toBe("review");
  });

  test("truncates a value longer than the limit with the theme-independent ellipsis", () => {
    const path = `src/${"x".repeat(66)}`;
    expect(path).toHaveLength(70);
    expect(card({ name: "Read", input: { path } }).arg).toBe(`${path.slice(0, TOOL_ARG_LIMIT)}…`);
  });

  test("keeps a value of exactly the limit whole", () => {
    const path = "y".repeat(TOOL_ARG_LIMIT);
    expect(card({ name: "Read", input: { path } }).arg).toBe(path);
  });

  test("turns line breaks in a value into spaces", () => {
    expect(card({ name: "Read", input: { path: "src/a\nb.ts" } }).arg).toBe("src/a b.ts");
    expect(card({ name: "Read", input: { path: "src/a\r\nb.ts" } }).arg).toBe("src/a b.ts");
  });

  test("takes a provider tool's first field as its arg", () => {
    expect(card({ name: "acme__get", input: { path: "src/a.ts" } }).arg).toBe("src/a.ts");
  });

  test("has no arg for a tool that is not a provider tool and that it does not know", () => {
    expect(card({ name: "Frobnicate", input: { path: "src/a.ts" } }).arg).toBeUndefined();
  });

  test("has no arg when the field it needs is not a string", () => {
    expect(card({ name: "Read", input: { path: 3 } }).arg).toBeUndefined();
    expect(card({ name: "Grep", input: { path: "src" } }).arg).toBeUndefined();
    expect(card({ name: "nax-agents__run", input: { agent: "explorer" } }).arg).toBeUndefined();
  });

  test("has no arg when the call carries no input at all", () => {
    expect(card({ name: "Read", input: null }).arg).toBeUndefined();
  });
});

describe("toolCardModel tone", () => {
  test("is success for an ok call", () => {
    expect(card({ status: "ok", preview: "done" }).tone).toBe("success");
  });

  test("is danger for an error call", () => {
    expect(card({ status: "error", preview: "boom" }).tone).toBe("danger");
  });
});

describe("toolCardModel error summary", () => {
  test("shows the first non-empty preview line", () => {
    const model = card({ status: "error", preview: "\n  boom\nmore" });
    expect(model.summary).toEqual([
      { text: "boom", tone: "danger" },
      { text: "more", tone: "plain", clip: true },
    ]);
  });

  test("says failed when the error carries no preview", () => {
    expect(card({ status: "error" }).summary).toEqual([{ text: "failed", tone: "danger" }]);
  });

  test("says failed when the preview is blank", () => {
    expect(card({ status: "error", preview: "\n   \n" }).summary).toEqual([{ text: "failed", tone: "danger" }]);
  });
});

describe("toolCardModel running agent summary", () => {
  test("counts the children it withholds and shows the last three", () => {
    const full = card({
      name: "nax-agents__run",
      input: { agent: "reviewer", task: "scan" },
      children: fiveChildren(),
    });
    expect(full.summary).toHaveLength(CHILD_PREVIEW_LINES + 1);
    expect(full.summary[0].text).toBe("+2 more tool uses");
    expect(full.summary.slice(1).every((line) => line.text.startsWith("Read("))).toBe(true);
  });

  test("lists the children by title and arg", () => {
    const model = card({
      name: "nax-agents__run",
      input: { agent: "reviewer", task: "scan" },
      children: fiveChildren(),
    });
    expect(model.summary.map((line) => line.text)).toEqual([
      "+2 more tool uses",
      "Read(f3.ts)",
      "Read(f4.ts)",
      "Read(f5.ts)",
    ]);
  });

  test("shows every child with no more-line when they fit", () => {
    const children = [child("c1", "Read", { path: "a.ts" }), child("c2", "Bash", { command: "ls\now" })];
    const model = card({ name: "nax-agents__run", input: { agent: "reviewer", task: "scan" }, children });
    expect(model.summary.map((line) => line.text)).toEqual(["Read(a.ts)", "Bash(ls)"]);
  });

  test("titles a child that has no arg with its name alone", () => {
    const model = card({
      name: "nax-agents__run",
      input: { agent: "reviewer", task: "scan" },
      children: [child("c1", "acme__ping", {})],
    });
    expect(model.summary.map((line) => line.text)).toEqual(["acme · ping"]);
  });

  test("tones every summary line muted", () => {
    const model = card({
      name: "nax-agents__run",
      input: { agent: "reviewer", task: "scan" },
      children: fiveChildren(),
    });
    const tones: Array<CardLine["tone"]> = model.summary.map((line) => line.tone);
    expect(tones).toHaveLength(CHILD_PREVIEW_LINES + 1);
    expect(tones.every((tone) => tone === "muted")).toBe(true);
  });
});

describe("diffLines", () => {
  test("keeps the common first and last lines as context around the change", () => {
    expect(diffLines("a\nb\nz", "a\nc\nz")).toEqual([
      { sign: " ", text: "a" },
      { sign: "-", text: "b" },
      { sign: "+", text: "c" },
      { sign: " ", text: "z" },
    ]);
  });

  test("adds a line the old text does not have", () => {
    expect(diffLines("a", "a\nb")).toEqual([
      { sign: " ", text: "a" },
      { sign: "+", text: "b" },
    ]);
  });

  test("takes the common suffix only from what the common prefix left", () => {
    expect(diffLines("a\na", "a")).toEqual([
      { sign: " ", text: "a" },
      { sign: "-", text: "a" },
    ]);
  });

  test("returns no lines for two empty texts", () => {
    expect(diffLines("", "")).toEqual([]);
  });

  test("does not treat a trailing newline as an empty line", () => {
    expect(diffLines("a\n", "a\n")).toEqual([{ sign: " ", text: "a" }]);
  });
});

describe("toolCardModel ok summary", () => {
  test("counts an Edit's new and replaced lines against the path", () => {
    const input = { path: "x.ts", old_string: "a\nb", new_string: "a\nc\nd" };
    expect(okCard({ name: "Edit", input }).summary.map((line) => line.text)).toEqual(["Updated x.ts (+3 -2)"]);
  });

  test("carries the Edit diff of the replaced text", () => {
    const input = { path: "x.ts", old_string: "a\nb", new_string: "a\nc\nd" };
    const model = okCard({ name: "Edit", input });
    expect(model.diff).toEqual(diffLines("a\nb", "a\nc\nd"));
    expect(model.diff.length).toBeGreaterThan(0);
  });

  test("tones an ok summary muted", () => {
    const input = { path: "x.ts", old_string: "a", new_string: "b" };
    expect(okCard({ name: "Edit", input }).summary.map((line) => line.tone)).toEqual(["muted"]);
  });

  test("counts a Write's content lines without the trailing newline", () => {
    const model = okCard({ name: "Write", input: { path: "y.ts", content: "1\n2\n3\n" } });
    expect(model.summary.map((line) => line.text)).toEqual(["Wrote 3 lines to y.ts"]);
  });

  test("shows no diff for a Write", () => {
    expect(okCard({ name: "Write", input: { path: "y.ts", content: "1\n2\n3\n" } }).diff).toEqual([]);
  });

  test("counts a Read's preview lines", () => {
    const model = okCard({ name: "Read", input: { path: "a.ts" }, preview: "a\nb" });
    expect(model.summary.map((line) => line.text)).toEqual(["Read 2 lines"]);
  });

  test("marks a Read whose preview reached the byte cap", () => {
    const preview = previewOfSize(4096, 50);
    expect(preview).toHaveLength(4096);
    const model = okCard({ name: "Read", input: { path: "a.ts" }, preview });
    expect(model.summary.map((line) => line.text)).toEqual(["Read 50+ lines"]);
  });

  test("marks a Read whose preview the cap cut inside a multibyte codepoint", () => {
    const preview = toolResultPreview("日".repeat(2000));
    const model = okCard({ name: "Read", input: { path: "a.ts" }, preview });
    expect(model.summary.map((line) => line.text)).toEqual(["Read 1+ line"]);
  });

  test("does not mark a Read whose preview stayed clear of the byte cap", () => {
    const preview = previewOfSize(4092, 50);
    const model = okCard({ name: "Read", input: { path: "a.ts" }, preview });
    expect(model.summary.map((line) => line.text)).toEqual(["Read 50 lines"]);
  });

  test("shows the first three lines of a Bash result while collapsed", () => {
    const model = okCard({ name: "Bash", input: { command: "ls" }, preview: FIVE_LINES });
    expect(model.summary).toEqual([
      { text: "l1", tone: "plain", clip: true },
      { text: "l2", tone: "plain", clip: true },
      { text: "l3", tone: "plain", clip: true },
    ]);
  });

  test("counts the Bash lines the collapse withholds", () => {
    expect(okCard({ name: "Bash", input: { command: "ls" }, preview: FIVE_LINES }).hiddenLines).toBe(2);
  });

  test("shows the command and every Bash line when expanded", () => {
    const model = okCard({ name: "Bash", input: { command: "ls" }, preview: FIVE_LINES }, true);
    expect(model.summary.map((line) => line.text)).toEqual(["$ ls", "l1", "l2", "l3", "l4", "l5"]);
    expect(model.hiddenLines).toBe(0);
  });

  test("says Done for a Bash result with no output", () => {
    expect(okCard({ name: "Bash", input: { command: "true" }, preview: "" }).summary).toEqual([
      { text: "Done", tone: "muted" },
    ]);
  });

  test("summarises a finished agent run with its tool count and duration", () => {
    const model = okCard({
      name: "nax-agents__run",
      input: { agent: "explorer", task: "find x" },
      children: twoChildren(),
      startedAt: AT,
      endedAt: AT_PLUS_38S,
    });
    expect(model.summary.map((line) => line.text)).toEqual(["Done (2 tool uses · 38s)"]);
  });

  test("US-002 AC-16 states a 125-second agent run as minutes and seconds", () => {
    const model = okCard({
      name: "nax-agents__run",
      input: { agent: "explorer", task: "find x" },
      children: [
        child("c1", "Read", { path: "a.ts" }),
        child("c2", "Bash", { command: "ls" }),
        child("c3", "Glob", { pattern: "*.ts" }),
      ],
      startedAt: AT,
      endedAt: AT_PLUS_125S,
    });
    expect(model.summary).toHaveLength(1);
    expect(model.summary[0].text.endsWith("(3 tool uses · 2m 05s)")).toBe(true);
  });

  test("counts an unparseable duration as no time", () => {
    const model = okCard({
      name: "nax-agents__run",
      input: { agent: "explorer", task: "find x" },
      children: [],
      startedAt: "now",
      endedAt: "now",
    });
    expect(model.summary.map((line) => line.text)).toEqual(["Done (0 tool uses · 0s)"]);
  });

  test("lists every child under an expanded agent run", () => {
    const model = okCard(
      {
        name: "nax-agents__run",
        input: { agent: "explorer", task: "find x" },
        children: twoChildren(),
        startedAt: AT,
        endedAt: AT_PLUS_38S,
      },
      true,
    );
    expect(model.summary.map((line) => line.text)).toEqual(["Done (2 tool uses · 38s)", "Read(a.ts)", "Bash(ls)"]);
  });

  test("lists no child under a collapsed agent run", () => {
    const model = okCard({
      name: "nax-agents__run",
      input: { agent: "explorer", task: "find x" },
      children: twoChildren(),
      startedAt: AT,
      endedAt: AT_PLUS_38S,
    });
    expect(model.summary).toHaveLength(1);
    expect(model.hiddenLines).toBe(2);
  });

  test("shows the first non-empty preview line of any other tool", () => {
    const model = okCard({ name: "Glob", input: { pattern: "src/**/*.ts" }, preview: "3 files\na\nb" });
    expect(model.summary).toEqual([{ text: "3 files", tone: "muted" }]);
  });

  test("says Done for a tool whose preview is empty", () => {
    const model = okCard({ name: "Glob", input: { pattern: "src/**/*.ts" }, preview: "" });
    expect(model.summary).toEqual([{ text: "Done", tone: "muted" }]);
  });
});

describe("toolCardModel Scratchpad argument (chat-transcript-honesty US-003)", () => {
  test("AC-14 names the file a ScratchpadRead reads", () => {
    const model = okCard({ name: "ScratchpadRead", input: { path: "notes/plan.md" }, preview: "a\nb" });
    expect(model.arg).toBe("notes/plan.md");
  });

  test("AC-15 names the file a ScratchpadWrite wrote, not what it wrote", () => {
    const model = okCard({
      name: "ScratchpadWrite",
      input: { path: "ruling.txt", content: "x" },
      preview: "wrote 1 bytes",
    });
    expect(model.arg).toBe("ruling.txt");
  });

  test("has no argument for a scratchpad call whose path is not a string", () => {
    expect(okCard({ name: "ScratchpadRead", input: { offset: 2 }, preview: "x" }).arg).toBeUndefined();
  });
});

describe("toolCardModel Delete card summary (chat-transcript-honesty US-003)", () => {
  /** The result text nax-agent's Delete tool returns for a successful removal. */
  const STAGING_HINT = "deleted src/a.ts -- stage the removal by passing the same path to GitCommit";

  test("AC-21 drops the model's staging hint from a finished Delete card", () => {
    const model = okCard({ name: "Delete", input: { path: "src/a.ts" }, preview: STAGING_HINT });
    expect(model.summary).toEqual([{ text: "deleted src/a.ts", tone: "muted" }]);
  });

  test("AC-22 shows a result line with no hint as it is", () => {
    const model = okCard({ name: "Delete", input: { path: "src/a.ts" }, preview: "deleted src/a.ts" });
    expect(model.summary).toEqual([{ text: "deleted src/a.ts", tone: "muted" }]);
  });

  test("AC-24 leaves a Read whose preview holds a hint separator with its own summary", () => {
    const model = okCard({ name: "Read", input: { path: "a.md" }, preview: "line one -- note\nline two" });
    expect(model.summary).toEqual([{ text: "Read 2 lines", tone: "muted" }]);
  });

  test("says Done for a finished Delete card with no result", () => {
    expect(okCard({ name: "Delete", input: { path: "src/a.ts" }, preview: "" }).summary).toEqual([
      { text: "Done", tone: "muted" },
    ]);
  });

  test("keeps a failed Delete card's error rows", () => {
    const model = card({
      name: "Delete",
      input: { path: "src/a.ts" },
      status: "error",
      preview: '"a.ts" does not exist',
    });
    expect(model.summary).toEqual([{ text: '"a.ts" does not exist', tone: "danger" }]);
  });
});

describe("toolCardModel Read and Write summary wording (#2991)", () => {
  function readText(preview: string): readonly string[] {
    return okCard({ name: "Read", input: { path: "a" }, preview }).summary.map((line) => line.text);
  }

  test("summarises an image Read as an image", () => {
    expect(readText("[image: image/png 256x256, 1030 bytes]")).toEqual(["Read image · png · 256×256 · 1 KB"]);
  });

  test("summarises an image Read without a pixel size", () => {
    expect(readText("[image: image/jpeg, 120 bytes]")).toEqual(["Read image · jpeg · 120 B"]);
  });

  test("falls back to the line count for a near-miss label", () => {
    expect(readText("[image: image/png 256x256, 1030 bytes] extra")).toEqual(["Read 1 line"]);
    expect(readText("[image: image/png 256x256, 10x bytes]")).toEqual(["Read 1 line"]);
    expect(readText("[image: image/png 256x256, 1030 bytes]\nmore")).toEqual(["Read 2 lines"]);
    expect(readText("[image: 256x256, 1030 bytes]")).toEqual(["Read 1 line"]);
  });

  test("says 1 line for a one-line Read", () => {
    expect(readText("only")).toEqual(["Read 1 line"]);
  });

  test("keeps the plural and the floor marker", () => {
    expect(readText("a\nb")).toEqual(["Read 2 lines"]);
    expect(readText(previewOfSize(4096, 40))).toEqual(["Read 40+ lines"]);
  });

  test("says 1 line for a one-line Write and keeps the plural", () => {
    const wrote = (content: string) =>
      okCard({ name: "Write", input: { path: "y.ts", content } }).summary.map((line) => line.text);
    expect(wrote("x\n")).toEqual(["Wrote 1 line to y.ts"]);
    expect(wrote("x\ny")).toEqual(["Wrote 2 lines to y.ts"]);
  });
});

describe("toolCardModel ok collapsing", () => {
  const wideEdit = { path: "z.ts", old_string: TEN_OLD_LINES, new_string: TEN_NEW_LINES };

  test("keeps twelve diff lines of a twenty-line Edit while collapsed", () => {
    expect(okCard({ name: "Edit", input: wideEdit }).diff).toHaveLength(DIFF_PREVIEW_LINES);
  });

  test("counts the diff lines the collapse withholds", () => {
    expect(okCard({ name: "Edit", input: wideEdit }).hiddenLines).toBe(8);
  });

  test("shows the whole diff when expanded", () => {
    const model = okCard({ name: "Edit", input: wideEdit }, true);
    expect(model.diff).toHaveLength(20);
    expect(model.hiddenLines).toBe(0);
  });

  test("withholds nothing when the whole diff fits", () => {
    const input = { path: "x.ts", old_string: "a\nb", new_string: "a\nc\nd" };
    expect(okCard({ name: "Edit", input }).hiddenLines).toBe(0);
  });

  test("has no diff while the Edit is still running", () => {
    const model = card({ name: "Edit", input: { path: "z.ts", old_string: "a", new_string: "b" } });
    expect(model.diff).toEqual([]);
    expect(model.hiddenLines).toBe(0);
  });
});

describe("toolCardModel live tail (US-005)", () => {
  /** A running Bash call carrying `lines` as its live tail. */
  function tailCard(lines: readonly string[], overrides: Partial<ToolEntry> = {}): ToolCardModel {
    return card({ name: "Bash", input: { command: "make" }, liveTail: lines, ...overrides });
  }

  test("AC-13 draws a running Bash call's live tail as muted clipped lines", () => {
    expect(tailCard(["a", "b"]).summary).toEqual([
      { text: "a", tone: "muted", clip: true },
      { text: "b", tone: "muted", clip: true },
    ]);
  });

  test("AC-14 keeps at most CARD_TAIL_LINE_MAX_CHARS characters of one tail line", () => {
    const summary = tailCard(["x".repeat(600)]).summary;
    expect(summary[0]?.text).toHaveLength(CARD_TAIL_LINE_MAX_CHARS);
  });

  test("AC-14 cuts a tail line at the cap and leaves a shorter one whole", () => {
    const summary = tailCard(["y".repeat(CARD_TAIL_LINE_MAX_CHARS + 1), "z"]).summary;
    expect(summary.map((line) => line.text.length)).toEqual([CARD_TAIL_LINE_MAX_CHARS, 1]);
  });

  test("AC-15 has an empty summary for a running Bash call with an empty live tail", () => {
    expect(tailCard([]).summary).toEqual([]);
  });

  test("keeps the newest CARD_TAIL_LINES tail lines", () => {
    const lines = ["l1", "l2", "l3", "l4", "l5", "l6", "l7"];
    expect(tailCard(lines).summary.map((line) => line.text)).toEqual(lines.slice(-CARD_TAIL_LINES));
  });

  test("AC-16 ignores a live tail on a Bash call that already succeeded", () => {
    const plain = okCard({ name: "Bash", input: { command: "make" }, preview: "done" });
    const tailed = okCard({ name: "Bash", input: { command: "make" }, preview: "done", liveTail: ["a"] });
    expect(tailed).toEqual(plain);
  });

  test("AC-17 ignores a live tail on a running RunCommand call", () => {
    const input = { argv: ["bun", "test"] };
    expect(card({ name: "RunCommand", input, liveTail: ["a", "b"] })).toEqual(card({ name: "RunCommand", input }));
  });

  test("ignores a live tail on a Bash call that failed", () => {
    const failed = { status: "error" as const, preview: "boom" };
    expect(card({ name: "Bash", input: { command: "make" }, liveTail: ["a"], ...failed })).toEqual(
      card({ name: "Bash", input: { command: "make" }, ...failed }),
    );
  });
});
