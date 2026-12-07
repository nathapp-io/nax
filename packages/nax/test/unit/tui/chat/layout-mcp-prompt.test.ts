/**
 * An MCP prompt's transcript row: the same skill card a person's own `/skill` draws, with its
 * header naming the prompt rather than the skill. The entry comes from `sentEntries`, so the
 * row a live turn draws is the row a resumed one draws.
 */
import { describe, expect, test } from "bun:test";
import { buildMcpPromptMessage } from "@/chat";
import { layoutTranscript } from "@/tui/chat/layout";
import { sentEntries } from "@/tui/chat/mention-send";
import { plainText, type StyledLine } from "@/tui/chat/styled-line";
import { type ChatTheme, resolveChatTheme } from "@/tui/chat/theme";
import type { TranscriptEntry } from "@/tui/chat/transcript-model";

/** Colour on, so a case can assert a row is muted rather than only what it says. */
const theme: ChatTheme = resolveChatTheme({ env: {}, colorLevel: 3 });
const WIDTH = 120;

/** Fixture M: the envelope US-004 writes for a prompt whose body is three lines. */
const MCP_PROMPT = buildMcpPromptMessage({ server: "docs", name: "review", args: "a.ts", body: "l1\nl2\nl3" });

/** Where a card's rows start: the gutter, the result glyph and the two columns after it. */
const PREFIX = `  ${theme.glyphs.result}  `;

type SkillEntry = Extract<TranscriptEntry, { kind: "skill" }>;

/** The plain text of every row the layout drew. */
function texts(lines: readonly StyledLine[]): readonly string[] {
  return lines.map(plainText);
}

/** Lay out the entries a sent message produced, collapsed or expanded. */
function layoutOf(message: string, expanded = false): readonly StyledLine[] {
  return layoutTranscript(sentEntries(message), { width: WIDTH, theme, expanded });
}

/** Lay out one skill entry as it stands, collapsed or expanded. */
function layoutEntry(entry: SkillEntry, expanded = false): readonly StyledLine[] {
  return layoutTranscript([entry], { width: WIDTH, theme, expanded });
}

describe("layoutTranscript: an mcp prompt entry", () => {
  test("AC-4 labels the collapsed row as an MCP prompt, with its server-qualified name", () => {
    const rows = texts(layoutOf(MCP_PROMPT));
    expect(rows).toEqual(["> /docs:review a.ts", `${PREFIX}MCP prompt docs:review · 3 lines (ctrl+o to show)`]);
    expect(rows[1]).toContain("MCP prompt docs:review · 3 lines");
  });

  test("AC-4 the prompt header is muted like a skill's", () => {
    const header = layoutOf(MCP_PROMPT)[1];
    for (const span of header) expect(span.color).toBe("muted");
  });

  test("expansion still reveals the prompt's body behind the card indent", () => {
    const rows = texts(layoutOf(MCP_PROMPT, true));
    expect(rows).toEqual([
      "> /docs:review a.ts",
      `${PREFIX}MCP prompt docs:review · 3 lines (ctrl+o to hide)`,
      "     l1",
      "     l2",
      "     l3",
    ]);
  });
});

describe("layoutTranscript: a skill entry with no origin", () => {
  const skill: SkillEntry = { kind: "skill", name: "brainstorming", args: "", body: "a\nb\nc" };

  test("AC-5 keeps today's skill label rather than the prompt one", () => {
    const rows = texts(layoutEntry(skill));
    expect(rows[1]).toContain("skill brainstorming");
    expect(rows[1]).toBe(`${PREFIX}skill brainstorming · 3 lines (ctrl+o to show)`);
    expect(rows[1]).not.toContain("MCP prompt");
  });
});
