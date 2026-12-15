/**
 * `/copy [N]`: which agent response a number names, the fenced code blocks inside it, and the
 * picker rows offered when a response holds any.
 */
import { describe, expect, test } from "bun:test";
import { codeBlocks, copyChoices, copyPickerModel, copyTarget, responses } from "@/tui/chat/copy-response";
import type { TranscriptEntry } from "@/tui/chat/transcript-model";

const reply = (turnId: string, text: string): TranscriptEntry => ({ kind: "reply", turnId, text });
const user = (text: string): TranscriptEntry => ({ kind: "user", text });
const tool: TranscriptEntry = {
  kind: "tool",
  turnId: "t1",
  callId: "c1",
  name: "Bash",
  input: {},
  startedAt: "now",
  status: "ok",
  children: [],
};

describe("responses", () => {
  test("one response per turn, oldest first, a turn's text pieces joined across tool calls", () => {
    const entries = [user("a"), reply("t1", "first"), tool, reply("t1", "second"), user("b"), reply("t2", "next")];
    expect(responses(entries)).toEqual(["first\n\nsecond", "next"]);
  });

  test("whitespace-only replies are not responses", () => {
    expect(responses([reply("t1", "  \n"), reply("t2", "real")])).toEqual(["real"]);
  });

  test("a resumed turn is one response: replayed replies group by the user message before them", () => {
    const entries = [
      user("a"),
      reply("history-1", "before the tool"),
      tool,
      reply("history-3", "after the tool"),
      user("b"),
      reply("history-5", "second turn"),
      reply("live-1", "live turn"),
    ];
    expect(responses(entries)).toEqual(["before the tool\n\nafter the tool", "second turn", "live turn"]);
  });

  test("no replies, no responses", () => {
    expect(responses([user("a"), { kind: "notice", text: "n" }])).toEqual([]);
  });
});

describe("codeBlocks", () => {
  test("backtick and tilde fences, with and without a language", () => {
    const text = ["intro", "```ts", "const a = 1;", "```", "mid", "~~~", "plain", "two", "~~~"].join("\n");
    expect(codeBlocks(text)).toEqual([
      { lang: "ts", code: "const a = 1;" },
      { lang: "", code: "plain\ntwo" },
    ]);
  });

  test("a closing fence must use the same character and be at least as long", () => {
    const text = ["````md", "```", "inner", "```", "````"].join("\n");
    expect(codeBlocks(text)).toEqual([{ lang: "md", code: "```\ninner\n```" }]);
  });

  test("an indented fence is still a fence; its indent is stripped from the body", () => {
    const text = ["1. step", "   ```sh", "   bun run test", "   ```"].join("\n");
    expect(codeBlocks(text)).toEqual([{ lang: "sh", code: "bun run test" }]);
  });

  test("an unclosed fence runs to the end", () => {
    expect(codeBlocks("```py\nprint(1)\nprint(2)")).toEqual([{ lang: "py", code: "print(1)\nprint(2)" }]);
  });

  test("inline triple backticks at the start of a line open no fence", () => {
    const text = "```npm i``` installs it.\n\nThen:\n\n```sh\nbun test\n```\nend";
    expect(codeBlocks(text)).toEqual([{ lang: "sh", code: "bun test" }]);
  });

  test("a tab-indented fence strips the same tab from its body", () => {
    expect(codeBlocks("\t```py\n\tx = 1\n\t```")).toEqual([{ lang: "py", code: "x = 1" }]);
  });

  test("no fences, no blocks", () => {
    expect(codeBlocks("just `inline` code")).toEqual([]);
  });
});

describe("copyTarget", () => {
  const entries = [reply("t1", "old"), reply("t2", "new")];

  test("1 is the latest response, 2 the one before", () => {
    expect(copyTarget(entries, 1)).toEqual({ text: "new" });
    expect(copyTarget(entries, 2)).toEqual({ text: "old" });
  });

  test("nothing to copy yet", () => {
    expect(copyTarget([], 1)).toEqual({ notice: "no response to copy yet" });
  });

  test("a number past the oldest response says how many there are", () => {
    expect(copyTarget(entries, 3)).toEqual({ notice: "only 2 responses to copy" });
    expect(copyTarget([reply("t1", "x")], 2)).toEqual({ notice: "only 1 response to copy" });
  });
});

describe("copyChoices and copyPickerModel", () => {
  test("a response without code blocks offers only itself", () => {
    expect(copyChoices("plain")).toEqual([{ label: "Full response", detail: "1 line", text: "plain" }]);
  });

  test("the full response first, then each block labelled by language and first line", () => {
    const text = "see\n```ts\nconst a = 1;\nconst b = 2;\n```\n```\nls\n```";
    expect(copyChoices(text)).toEqual([
      { label: "Full response", detail: "8 lines", text },
      { label: "ts  const a = 1;", detail: "2 lines", text: "const a = 1;\nconst b = 2;" },
      { label: "code  ls", detail: "1 line", text: "ls" },
    ]);
  });

  test("the picker names each choice by its index", () => {
    const model = copyPickerModel(copyChoices("```\nx\n```"));
    expect(model.kind).toBe("copy");
    expect(model.title).toBe("Copy response");
    expect(model.entries.map((entry) => [entry.value, entry.label, entry.detail])).toEqual([
      ["0", "Full response", "3 lines"],
      ["1", "code  x", "1 line"],
    ]);
  });

  test("a label is one display-safe row", () => {
    const [, block] = copyChoices("```\n\u001b[31mred\u001b[0m\n```");
    expect(block?.label).toBe("code  red");
  });
});
