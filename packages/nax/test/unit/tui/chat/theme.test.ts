import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render } from "ink-testing-library";
import { sandboxSpan } from "@/tui/chat/chat-status";
import { StyledLineView } from "@/tui/chat/styled-line";
import { type ChatColorToken, type ChatTheme, resolveChatTheme, type TableGlyphs } from "@/tui/chat/theme";

type ColorLevel = 0 | 1 | 2 | 3;
type Env = Readonly<Record<string, string | undefined>>;

const ALL_TOKENS = [
  "accent",
  "muted",
  "success",
  "warning",
  "danger",
  "diffAdd",
  "diffRemove",
  "userBand",
  "border",
  "borderFocus",
  "syntaxKeyword",
  "syntaxString",
  "syntaxComment",
  "syntaxNumber",
  "syntaxTitle",
] as const satisfies readonly ChatColorToken[];

const DARK_HEX = {
  accent: "#2bb5a3",
  muted: "#7d8f8c",
  success: "#4cc38a",
  warning: "#e5b84a",
  danger: "#f0625b",
  diffAdd: "#12352a",
  diffRemove: "#3d1a1c",
  userBand: "#17221f",
  border: "#2a3a37",
  borderFocus: "#2bb5a3",
  syntaxKeyword: "#d19af2",
  syntaxString: "#9ccc8a",
  syntaxComment: "#6f817e",
  syntaxNumber: "#e5a46c",
  syntaxTitle: "#7cc4f0",
} satisfies Record<ChatColorToken, string>;

const LIGHT_HEX = {
  accent: "#0f7f71",
  muted: "#465653",
  success: "#176b43",
  warning: "#9a6b00",
  danger: "#c23a33",
  diffAdd: "#d7f2e3",
  diffRemove: "#fadcdb",
  userBand: "#eaf1ef",
  border: "#c7d3d0",
  borderFocus: "#0f7f71",
  syntaxKeyword: "#8a3fbf",
  syntaxString: "#2f7d32",
  syntaxComment: "#52615e",
  syntaxNumber: "#a65a14",
  syntaxTitle: "#1f6fae",
} satisfies Record<ChatColorToken, string>;

const ANSI_16 = {
  accent: "cyan",
  muted: "gray",
  success: "green",
  warning: "yellow",
  danger: "red",
  diffAdd: undefined,
  diffRemove: undefined,
  userBand: undefined,
  border: "gray",
  borderFocus: "cyan",
  syntaxKeyword: "magenta",
  syntaxString: "green",
  syntaxComment: "gray",
  syntaxNumber: "yellow",
  syntaxTitle: "blue",
} satisfies Record<ChatColorToken, string | undefined>;

const UNICODE_SPINNER = ["·", "✢", "✳", "✶", "✻", "✽"];
const ASCII_SPINNER = ["-", "\\", "|", "/"];

const UNICODE_TABLE = {
  horizontal: "─",
  vertical: "│",
  topLeft: "┌",
  topJoin: "┬",
  topRight: "┐",
  midLeft: "├",
  midJoin: "┼",
  midRight: "┤",
  bottomLeft: "└",
  bottomJoin: "┴",
  bottomRight: "┘",
} satisfies TableGlyphs;

const ASCII_TABLE = {
  horizontal: "-",
  vertical: "|",
  topLeft: "+",
  topJoin: "+",
  topRight: "+",
  midLeft: "+",
  midJoin: "+",
  midRight: "+",
  bottomLeft: "+",
  bottomJoin: "+",
  bottomRight: "+",
} satisfies TableGlyphs;

function theme(env: Env = {}, colorLevel: ColorLevel = 3): ChatTheme {
  return resolveChatTheme({ env, colorLevel });
}

function expectNoColors(resolved: ChatTheme): void {
  expect(Object.keys(resolved.colors).sort()).toEqual([...ALL_TOKENS].sort());
  for (const token of ALL_TOKENS) {
    expect(resolved.colors[token]).toBeUndefined();
  }
}

const LIGHT_SURFACES = ["#ffffff", LIGHT_HEX.diffAdd, LIGHT_HEX.diffRemove, LIGHT_HEX.userBand] as const;
const REQUIRED_CONTRAST = 4.5;

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255);
  const linear = channels.map((channel) => (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4));
  return 0.2126 * (linear[0] ?? 0) + 0.7152 * (linear[1] ?? 0) + 0.0722 * (linear[2] ?? 0);
}

function contrastRatio(foreground: string, background: string): number {
  const values = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return ((values[0] ?? 0) + 0.05) / ((values[1] ?? 0) + 0.05);
}

afterEach(cleanup);

describe("resolveChatTheme — colour tokens", () => {
  test("AC-1: an empty environment at colour level 3 enables colour and a dark background", () => {
    const resolved = theme({}, 3);
    expect(resolved.color).toBe(true);
    expect(resolved.background).toBe("dark");
  });

  test("AC-2: accent resolves to the dark hex at colour level 3", () => {
    expect(theme({}, 3).colors.accent).toBe("#2bb5a3");
  });

  test("AC-2 (table): every token resolves to its dark hex at colour levels 2 and 3", () => {
    for (const level of [2, 3] as const) {
      expect(theme({}, level).colors).toEqual(DARK_HEX);
    }
  });

  test("AC-3: COLORFGBG '0;15' selects the light background and light hexes", () => {
    const resolved = theme({ COLORFGBG: "0;15" }, 3);
    expect(resolved.background).toBe("light");
    expect(resolved.colors.accent).toBe("#0f7f71");
    expect(resolved.colors).toEqual(LIGHT_HEX);
  });

  const lightTheme = theme({ COLORFGBG: "0;15" }, 3);
  test.each([
    ["AC-1", "muted"],
    ["AC-2", "success"],
    ["AC-3", "syntaxComment"],
  ] as const)("%s: %s reaches 4.5:1 on every light surface", (_ac, token) => {
    const foreground = lightTheme.colors[token];
    expect(foreground).toBeDefined();
    for (const surface of LIGHT_SURFACES) {
      expect(contrastRatio(foreground ?? "", surface)).toBeGreaterThanOrEqual(REQUIRED_CONTRAST);
    }
  });

  test("AC-4: dark truecolor retains the existing muted/success/comment triplet", () => {
    const dark = theme({}, 3).colors;
    expect([dark.muted, dark.success, dark.syntaxComment]).toEqual([
      DARK_HEX.muted,
      DARK_HEX.success,
      DARK_HEX.syntaxComment,
    ]);
  });

  test("AC-5: unavailable-sandbox warning stays readable without color", () => {
    const span = sandboxSpan({ kind: "unavailable", backend: "srt", reason: "test" });
    if (span === undefined) throw new Error("unavailable sandbox warning span is missing");
    const resolved = theme({ NO_COLOR: "1" }, 3);
    const { lastFrame } = render(StyledLineView({ line: [span], theme: resolved }));
    expect(lastFrame()).toContain("sandbox unavailable");
    expect(resolved.colors.warning).toBeUndefined();
  });

  test("AC-3 (edge): only the last COLORFGBG field selects the background", () => {
    expect(theme({ COLORFGBG: "0;7" }, 3).background).toBe("light");
    expect(theme({ COLORFGBG: "0;8" }, 3).background).toBe("dark");
    expect(theme({ COLORFGBG: "" }, 3).background).toBe("dark");
  });

  test("AC-4: COLORFGBG '15;0' stays on the dark background", () => {
    expect(theme({ COLORFGBG: "15;0" }, 3).background).toBe("dark");
  });

  test("AC-5: colour level 1 resolves the accent to the 16-colour name", () => {
    expect(theme({}, 1).colors.accent).toBe("cyan");
  });

  test("AC-5 (table): every token resolves to its 16-colour name at colour level 1", () => {
    expect(theme({}, 1).color).toBe(true);
    expect(theme({}, 1).colors).toEqual(ANSI_16);
  });

  test("AC-6: background-only tokens are undefined at colour level 1", () => {
    const resolved = theme({}, 1);
    expect(resolved.colors.diffAdd).toBeUndefined();
    expect(resolved.colors.diffRemove).toBeUndefined();
    expect(resolved.colors.userBand).toBeUndefined();
  });

  test("AC-7: colour level 0 disables colour and leaves every token undefined", () => {
    const resolved = theme({}, 0);
    expect(resolved.color).toBe(false);
    expectNoColors(resolved);
  });

  test("AC-8: a non-empty NO_COLOR disables colour and leaves every token undefined", () => {
    const resolved = theme({ NO_COLOR: "1" }, 3);
    expect(resolved.color).toBe(false);
    expectNoColors(resolved);
  });

  test("AC-8 (edge): NO_COLOR '0' still disables colour — any non-empty value counts", () => {
    expect(theme({ NO_COLOR: "0" }, 3).color).toBe(false);
  });

  test("AC-9: an empty NO_COLOR keeps colour enabled", () => {
    const resolved = theme({ NO_COLOR: "" }, 3);
    expect(resolved.color).toBe(true);
    expect(resolved.colors).toEqual(DARK_HEX);
  });

  test("AC-10: TERM=dumb disables colour", () => {
    expect(theme({ TERM: "dumb" }, 3).color).toBe(false);
  });

  test("TERM other than dumb keeps colour enabled", () => {
    expect(theme({ TERM: "xterm-256color" }, 3).color).toBe(true);
  });
});

describe("resolveChatTheme — glyphs", () => {
  test("AC-11: an empty environment uses the Unicode bullet and result glyphs", () => {
    const resolved = theme({}, 3);
    expect(resolved.glyphs.bullet).toBe("⏺");
    expect(resolved.glyphs.result).toBe("⎿");
  });

  test("AC-11 (table): the full Unicode glyph set", () => {
    const { glyphs } = theme({}, 3);
    expect(glyphs.pointer).toBe("❯");
    expect(glyphs.modeGuarded).toBe("⏵");
    expect(glyphs.modeFull).toBe("⏵⏵");
    expect(glyphs.notice).toBe("※");
    expect(glyphs.warning).toBe("⚠");
    expect(glyphs.error).toBe("✗");
    expect(glyphs.thinking).toBe("✻");
    expect(glyphs.ellipsis).toBe("…");
    expect(glyphs.rule).toBe("─");
    expect(glyphs.codeTop).toBe("┌");
    expect(glyphs.codeSide).toBe("│");
    expect(glyphs.codeBottom).toBe("└");
    expect(glyphs.spinner).toEqual(UNICODE_SPINNER);
  });

  test("AC-15 the Unicode set marks a busy terminal title with ✳", () => {
    expect(theme({}, 3).glyphs.busy).toBe("✳");
  });

  test("todo glyphs: ▸ and ○, > and - in ASCII", () => {
    expect(theme({}, 3).glyphs.todoActive).toBe("▸");
    expect(theme({}, 3).glyphs.todoPending).toBe("○");
    expect(theme({ NAX_ASCII: "1" }, 3).glyphs.todoActive).toBe(">");
    expect(theme({ NAX_ASCII: "1" }, 3).glyphs.todoPending).toBe("-");
  });

  test("AC-12: the check glyph marks a chosen option, ✓ or + in ASCII", () => {
    expect(theme({}, 3).glyphs.check).toBe("✓");
    expect(theme({ NAX_ASCII: "1" }, 3).glyphs.check).toBe("+");
  });

  test("AC-12: NAX_ASCII=1 selects the ASCII bullet and spinner", () => {
    const resolved = theme({ NAX_ASCII: "1" }, 3);
    expect(resolved.glyphs.bullet).toBe("*");
    expect(resolved.glyphs.spinner).toEqual(["-", "\\", "|", "/"]);
  });

  test("AC-12 (table): the full ASCII glyph set", () => {
    const { glyphs } = theme({ NAX_ASCII: "1", LANG: "en_US.UTF-8" }, 3);
    expect(glyphs.result).toBe("|");
    expect(glyphs.pointer).toBe(">");
    expect(glyphs.modeGuarded).toBe(">");
    expect(glyphs.modeFull).toBe(">>");
    expect(glyphs.notice).toBe("-");
    expect(glyphs.warning).toBe("!");
    expect(glyphs.error).toBe("x");
    expect(glyphs.thinking).toBe("*");
    expect(glyphs.ellipsis).toBe("...");
    expect(glyphs.rule).toBe("-");
    expect(glyphs.codeTop).toBe("+");
    expect(glyphs.codeSide).toBe("|");
    expect(glyphs.codeBottom).toBe("+");
    expect(glyphs.spinner).toEqual(ASCII_SPINNER);
  });

  test("AC-16 the ASCII set marks a busy terminal title with a plain star", () => {
    expect(theme({ NAX_ASCII: "1" }, 3).glyphs.busy).toBe("*");
  });

  test("AC-12 (edge): NAX_ASCII values other than '1' keep the Unicode set", () => {
    expect(theme({ NAX_ASCII: "0" }, 3).glyphs.bullet).toBe("⏺");
    expect(theme({ NAX_ASCII: "" }, 3).glyphs.bullet).toBe("⏺");
    expect(theme({ NAX_ASCII: "true" }, 3).glyphs.bullet).toBe("⏺");
  });

  test("AC-13: a non-UTF-8 LANG selects the ASCII set", () => {
    expect(theme({ LANG: "C" }, 3).glyphs.bullet).toBe("*");
  });

  test("AC-13 (edge): LC_CTYPE is honoured when LC_ALL is unset", () => {
    expect(theme({ LC_CTYPE: "C", LANG: "en_US.UTF-8" }, 3).glyphs.bullet).toBe("*");
    expect(theme({ LC_CTYPE: "en_US.utf8", LANG: "C" }, 3).glyphs.bullet).toBe("⏺");
  });

  test("AC-14: LC_ALL takes precedence over a non-UTF-8 LANG", () => {
    expect(theme({ LC_ALL: "en_US.UTF-8", LANG: "C" }, 3).glyphs.bullet).toBe("⏺");
  });

  test("AC-14 (edge): an empty LC_ALL falls through to the next locale variable", () => {
    expect(theme({ LC_ALL: "", LC_CTYPE: "", LANG: "C" }, 3).glyphs.bullet).toBe("*");
    expect(theme({ LC_ALL: "", LANG: "ja_JP.UTF-8" }, 3).glyphs.bullet).toBe("⏺");
  });

  test("glyphs resolve independently of colour support", () => {
    const resolved = theme({ NO_COLOR: "1" }, 0);
    expect(resolved.color).toBe(false);
    expect(resolved.glyphs.bullet).toBe("⏺");
  });
});

describe("resolveChatTheme — table glyphs", () => {
  test("AC-1: an empty environment resolves the Unicode table set", () => {
    expect(theme({}, 3).glyphs.table).toEqual(UNICODE_TABLE);
  });

  test("AC-2: NAX_ASCII=1 resolves the ASCII table set — bars and '+' joins", () => {
    const table = theme({ NAX_ASCII: "1" }, 3).glyphs.table;
    expect(table.horizontal).toBe("-");
    expect(table.vertical).toBe("|");
    expect(table.topLeft).toBe("+");
    expect(table.topJoin).toBe("+");
    expect(table.topRight).toBe("+");
    expect(table.midLeft).toBe("+");
    expect(table.midJoin).toBe("+");
    expect(table.midRight).toBe("+");
    expect(table.bottomLeft).toBe("+");
    expect(table.bottomJoin).toBe("+");
    expect(table.bottomRight).toBe("+");
    expect(table).toEqual(ASCII_TABLE);
  });

  test("AC-12: adding the table glyphs keeps the Unicode bullet", () => {
    expect(theme({}, 3).glyphs.bullet).toBe("⏺");
  });

  test("AC-13: adding the table glyphs keeps the ASCII bullet", () => {
    expect(theme({ NAX_ASCII: "1" }, 3).glyphs.bullet).toBe("*");
  });

  test("the ASCII table set follows the ASCII selection, not the locale", () => {
    expect(theme({ LANG: "C" }, 3).glyphs.table).toEqual(ASCII_TABLE);
    expect(theme({ LANG: "en_US.UTF-8" }, 3).glyphs.table).toEqual(UNICODE_TABLE);
  });
});
