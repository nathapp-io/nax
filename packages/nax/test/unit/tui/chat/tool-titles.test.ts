/**
 * Provider tool titles and the first-field argument (US-002).
 *
 * A provider tool is a name with `__` and a non-empty part on each side of the first one
 * (`github__create_issue`). Its card titles it `<provider> · <tool>` with the separators read
 * as spaces, except for a `nax-jobs` launch, which keeps the words the approval card already
 * uses (`nax bot fix`). The card's argument is the input's first field that reads as one: a
 * non-blank string or a finite number, passing over an absolute path while a field that names
 * something more specific follows (chat-transcript-honesty US-003 — see `provider-arg.test.ts`
 * for that rule's own contract).
 *
 * The three seams a title reaches are exercised here too — the card header, an agent card's
 * child row, and the working line's `Running <title>…` — because each reaches `toolTitle`
 * through its own caller rather than formatting a title itself.
 */
import { describe, expect, test } from "bun:test";
import { GLYPHS, type TurnStatus, workingLine } from "@/tui/chat/chat-status";
import { layoutTranscript } from "@/tui/chat/layout";
import { plainText } from "@/tui/chat/styled-line";
import { resolveChatTheme } from "@/tui/chat/theme";
import { TOOL_ARG_LIMIT, toolCardModel, toolTitle } from "@/tui/chat/tool-card";
import { isProviderTool, jobLaunchTitle, providerToolTitle } from "@/tui/chat/tool-titles";
import type { TranscriptEntry } from "@/tui/chat/transcript-model";

const theme = resolveChatTheme({ env: {}, colorLevel: 3 });

const AT = "2026-10-01T00:00:00.000Z";
const AT_PLUS_2S = "2026-10-01T00:00:02.000Z";
/** The width the header and child-row seams are laid out at. */
const WIDTH = 80;

type ToolEntry = Extract<TranscriptEntry, { kind: "tool" }>;
type ToolChild = ToolEntry["children"][number];

function toolEntry(overrides: Partial<ToolEntry> = {}): ToolEntry {
  return {
    kind: "tool",
    turnId: "t1",
    callId: "c1",
    name: "acme__get",
    input: {},
    startedAt: AT,
    status: "running",
    children: [],
    ...overrides,
  };
}

/** A finished call: the only status that carries a result summary. */
function okEntry(overrides: Partial<ToolEntry> = {}): ToolEntry {
  return toolEntry({ status: "ok", ...overrides });
}

/** The card model of a finished call, collapsed unless `expanded`. */
function okCard(name: string, input: unknown, expanded = false): ReturnType<typeof toolCardModel> {
  return toolCardModel(okEntry({ name, input }), { expanded });
}

function child(callId: string, name: string, input: unknown): ToolChild {
  return { callId, name, input, status: "running" };
}

/** A transcript laid out at `WIDTH`, collapsed unless `expanded`. */
function layoutOf(entries: readonly TranscriptEntry[], expanded = false): readonly string[] {
  return layoutTranscript(entries, { width: WIDTH, theme, expanded }).map(plainText);
}

/** A status in the tool phase, naming the tool that is running. */
function toolStatus(toolName: string): TurnStatus {
  return { running: true, startedAt: AT, phase: "tool", toolName, inputTokens: 0, outputTokens: 0, streamedChars: 0 };
}

const LAUNCH_TITLES: Array<[string, string]> = [
  ["nax-jobs__plan", "nax plan"],
  ["nax-jobs__run", "nax run"],
  ["nax-jobs__bot_review", "nax bot review"],
  ["nax-jobs__bot_fix", "nax bot fix"],
  ["nax-jobs__publish", "nax publish"],
  ["nax-jobs__cancel", "Cancel nax job"],
  ["nax-jobs__chain", "nax chain"],
];

const PROVIDER_TITLES: Array<[string, string]> = [
  ["nax-jobs__list", "nax jobs · list"],
  ["nax-jobs__chain_stop", "nax jobs · chain stop"],
  ["nax-workflow__state", "nax workflow · state"],
  ["github__create_issue", "github · create issue"],
  ["a__b__c", "a · b c"],
  ["a__b__c__d", "a · b c d"],
];

const NOT_PROVIDER_TOOLS = ["Bash", "__proto__", "acme__", "__get"];

const TITLE_CASES: Array<[string, string]> = [
  ["nax-agents__run", "Agent"],
  ["nax-skills__load", "Skill"],
  ["ask_human", "Asked"],
  ["nax-jobs__list", "nax jobs · list"],
  ["__proto__", "__proto__"],
  ["constructor", "constructor"],
];

describe("jobLaunchTitle", () => {
  test.each(LAUNCH_TITLES)("AC-1 titles the launch tool %s %s", (tool, expected) => {
    expect(jobLaunchTitle(tool)).toBe(expected);
  });

  test.each(["nax-jobs__list", "nax-jobs__chain_stop", "nax-workflow__state", "Bash"])(
    "AC-2 has no launch title for %s",
    (tool) => {
      expect(jobLaunchTitle(tool)).toBeUndefined();
    },
  );
});

describe("providerToolTitle", () => {
  test("AC-3 keeps the launch title of a nax-jobs launch tool", () => {
    expect(providerToolTitle("nax-jobs__bot_fix")).toBe("nax bot fix");
  });

  test.each(PROVIDER_TITLES)("AC-4 reads %s as %s", (tool, expected) => {
    expect(providerToolTitle(tool)).toBe(expected);
  });

  test.each(NOT_PROVIDER_TOOLS)("AC-5 has no provider title for %s", (name) => {
    expect(providerToolTitle(name)).toBeUndefined();
  });
});

describe("isProviderTool", () => {
  test.each(["acme__get", "nax-jobs__list", "a__b__c"])("AC-6 accepts the provider tool %s", (name) => {
    expect(isProviderTool(name)).toBe(true);
  });

  test.each(NOT_PROVIDER_TOOLS)("AC-6 rejects %s", (name) => {
    expect(isProviderTool(name)).toBe(false);
  });
});

describe("toolTitle", () => {
  test.each(TITLE_CASES)("AC-7 titles %s %s", (name, expected) => {
    expect(toolTitle(name)).toBe(expected);
  });
});

describe("toolCardModel provider argument", () => {
  test("AC-8 takes the first field's value", () => {
    expect(okCard("nax-workflow__state", { feature: "my-feature" }).arg).toBe("my-feature");
  });

  test("AC-9 skips a field that is not an argument and takes the next one", () => {
    expect(okCard("nax-jobs__status", { verbose: true, id: "j-123" }).arg).toBe("j-123");
  });

  test("AC-10 writes a number as its decimal text", () => {
    expect(okCard("nax-jobs__bot_fix", { pr: 3078 }).arg).toBe("3078");
  });

  const NO_ARG_INPUTS: Array<[string, unknown]> = [
    ["an empty input", {}],
    ["an empty string field", { name: "" }],
    ["a blank string field", { name: "   " }],
    ["a boolean field", { flag: true }],
    ["an array input", ["x"]],
    ["a null input", null],
  ];

  test.each(NO_ARG_INPUTS)("AC-11 has no arg for %s", (_label, input) => {
    expect(okCard("acme__get", input).arg).toBeUndefined();
  });

  test("AC-12 elides a long first field at TOOL_ARG_LIMIT", () => {
    const value = "x".repeat(80);
    expect(TOOL_ARG_LIMIT).toBe(60);
    expect(okCard("acme__get", { query: value }).arg).toBe(`${value.slice(0, TOOL_ARG_LIMIT)}…`);
  });
});

describe("toolCardModel provider argument skips an absolute path (US-003)", () => {
  test("AC-8 prefers a field that is not an absolute path", () => {
    expect(okCard("codebase-memory__search_graph", { project: "/Users/u/repo", name_pattern: "Foo" }).arg).toBe("Foo");
  });

  test("AC-9 treats a home-relative path as absolute", () => {
    expect(okCard("acme__get", { root: "~/work/repo", query: "status" }).arg).toBe("status");
  });

  test("AC-10 treats a drive-letter path as absolute", () => {
    expect(okCard("acme__get", { root: "C:\\work\\repo", id: 7 }).arg).toBe("7");
  });

  test("AC-11 falls back to the absolute path when it is the only argument", () => {
    expect(okCard("acme__get", { project: "/Users/u/repo", limit: true }).arg).toBe("/Users/u/repo");
  });

  test("AC-12 keeps a relative field that comes first", () => {
    expect(okCard("nax-workflow__state", { feature: "my-feature" }).arg).toBe("my-feature");
  });

  test("takes the first absolute path when every argument is one", () => {
    expect(okCard("acme__get", { root: "~/a", cwd: "/b", id: "c" }).arg).toBe("c");
    expect(okCard("acme__get", { root: "~/a", cwd: "/b" }).arg).toBe("~/a");
  });

  test.each(["~/w", "C:/w/x", "d:\\w"])("treats %s as an absolute path", (root) => {
    expect(okCard("acme__get", { root, name: "b" }).arg).toBe("b");
  });

  test.each(["~", "rel/dir", "src/~/a", "1:/x", "C:dir"])("leaves %s reading as an argument", (root) => {
    expect(okCard("acme__get", { root }).arg).toBe(root);
  });
});

describe("layoutTranscript provider titles", () => {
  test("AC-13 draws a nax-jobs launch card header as its launch title and the argument", () => {
    const lines = layoutOf([okEntry({ name: "nax-jobs__run", input: { feature: "f1" } })]);
    expect(lines[0]).toBe(`${theme.glyphs.bullet} nax run(f1)`);
  });

  test("AC-14 titles an expanded agent card's provider child row", () => {
    const lines = layoutOf(
      [
        okEntry({
          name: "nax-agents__run",
          input: { agent: "explorer", task: "find x" },
          children: [child("c1", "nax-workflow__state", { feature: "f1" })],
          endedAt: AT_PLUS_2S,
        }),
      ],
      true,
    );
    const row = lines.find((line) => line.includes("nax workflow · state("));
    expect(row?.trim()).toBe("nax workflow · state(f1)");
  });

  test("AC-16 draws a provider card with no argument as its title alone", () => {
    const lines = layoutOf([okEntry({ name: "acme__get", input: {} })]);
    expect(lines[0]).toBe(`${theme.glyphs.bullet} acme · get`);
    expect(lines[0]).not.toContain("(");
  });
});

describe("workingLine provider titles", () => {
  test("AC-15 names a running provider tool by its readable title", () => {
    const text = plainText(workingLine(toolStatus("nax-jobs__list"), Date.parse(AT), GLYPHS) ?? []);
    expect(text).toContain("Running nax jobs · list");
  });
});
