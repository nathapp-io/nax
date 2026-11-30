import { describe, expect, test } from "bun:test";
import { parseCommandFile } from "@/resources/parse-command";

const origin = { kind: "claude-user" } as const;
const path = "/commands/commit.md";

describe("parseCommandFile", () => {
  test("AC-7 preserves an unquoted bracketed argument hint", () => {
    expect(
      parseCommandFile(path, "---\ndescription: Create a git commit\nargument-hint: [msg]\n---\nCommit", origin),
    ).toMatchObject({
      resource: { name: "commit", description: "Create a git commit", argumentHint: "[msg]", template: "Commit" },
    });
  });
  test("ignores bracketed trailing YAML comments in an unquoted hint", () => {
    expect(parseCommandFile(path, "---\nargument-hint: [msg] # optional [text]\n---\n", origin)).toHaveProperty(
      "resource.argumentHint",
      "[msg]",
    );
  });
  test("AC-8 preserves the whole template without frontmatter, including @file", () => {
    const text = "Commit @file\n$ARGUMENTS\n";
    expect(parseCommandFile(path, text, origin)).toEqual({
      resource: {
        kind: "command",
        name: "commit",
        qualifiedName: "commit",
        template: text,
        path,
        origin,
        // No frontmatter description, so the body's first line stands in for one.
        description: "Commit @file",
      },
    });
  });
  test.each(["---\nname: a", "---\n- a\n---\nBody"])("rejects invalid frontmatter %s", (text) => {
    expect(parseCommandFile(path, text, origin)).toHaveProperty("diagnostic.severity", "error");
  });
  test("rejects an invalid filename", () => {
    expect(parseCommandFile("/commands/bad name.md", "body", origin)).toHaveProperty("diagnostic.severity", "error");
  });
  test("ignores non-string optional fields and qualifies plugin names", () => {
    expect(
      parseCommandFile(path, "---\ndescription: 12\nargument-hint: true\n---\nBody", {
        kind: "nax-plugin",
        plugin: "p",
      }),
    ).toEqual({
      resource: {
        kind: "command",
        name: "commit",
        qualifiedName: "p:commit",
        template: "Body",
        path,
        origin: { kind: "nax-plugin", plugin: "p" },
        description: "Body",
      },
    });
  });
  test.each(['"[msg]"', "'[msg]'", "[msg, other]"])("reads hint %s", (hint) => {
    expect(parseCommandFile(path, `---\nargument-hint: ${hint}\n---\n`, origin)).toHaveProperty(
      "resource.argumentHint",
      hint.replace(/^['"]|['"]$/g, ""),
    );
  });

  describe("a command with no description falls back to its body", () => {
    test.each([
      [
        "the first prose line, past a heading",
        "# Code Review\n\nComprehensive review of changes:\n\n1. Step",
        "Comprehensive review of changes:",
      ],
      ["a heading's text when the body has no prose", "## Deploy\n", "Deploy"],
      ["the first line when the body has no heading", "Run the release.\nThen tag.", "Run the release."],
      ["trimmed of surrounding whitespace", "\n   Spaced line   \n", "Spaced line"],
      ["past a fenced code block", "```bash\ngit status\n```\nShow the status.", "Show the status."],
      ["past a tilde fence", "~~~\ncode\n~~~\nAfter the fence.", "After the fence."],
      ["past the arguments placeholder", "$ARGUMENTS\nUse the arguments.", "Use the arguments."],
      ["past a positional placeholder", "$1\nFirst argument.", "First argument."],
      ["past a file reference", "@src/a.ts\nReview it.", "Review it."],
      ["past a shell line", "!`git diff`\nExplain the diff.", "Explain the diff."],
      ["past a one-line HTML comment", "<!-- internal note -->\nReal text.", "Real text."],
      ["past a multi-line HTML comment", "<!--\nhidden\n-->\nShown.", "Shown."],
      ["a bare-hash heading as a heading", "#Title\n", "Title"],
    ])("%s", (_name, body, expected) => {
      expect(parseCommandFile(path, body, origin)).toHaveProperty("resource.description", expected);
    });

    test("a blank frontmatter description also falls back", () => {
      expect(parseCommandFile(path, "---\ndescription: '  '\n---\nDo it", origin)).toHaveProperty(
        "resource.description",
        "Do it",
      );
    });

    test("an empty body leaves the description absent", () => {
      const parsed = parseCommandFile(path, "---\nargument-hint: x\n---\n", origin);
      expect(parsed).not.toHaveProperty("resource.description");
    });

    test("a frontmatter description wins over the body", () => {
      expect(parseCommandFile(path, "---\ndescription: Commit\n---\n# Other", origin)).toHaveProperty(
        "resource.description",
        "Commit",
      );
    });
  });
});
