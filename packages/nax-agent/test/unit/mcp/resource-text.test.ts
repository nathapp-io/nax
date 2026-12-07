import { describe, expect, test } from "bun:test";
import { formatResourceContents, formatResourceList } from "#src/mcp/resource-text";

describe("formatResourceList", () => {
  test("renders resources and templates in the server's order, with the optional parts", () => {
    const text = formatResourceList({
      resources: [
        {
          uri: "file:///docs/a.md",
          name: "a.md",
          mimeType: "text/markdown",
          description: "The first doc",
        },
        { uri: "db://users", name: "users" },
      ],
      templates: [
        { uriTemplate: "db://users/{id}", name: "user", mimeType: "application/json", description: "One user by id" },
      ],
    });
    expect(text).toBe(
      [
        "Resources (2):",
        "- file:///docs/a.md  a.md (text/markdown): The first doc",
        "- db://users  users",
        "Resource templates (1):",
        "- db://users/{id}  user (application/json): One user by id",
      ].join("\n"),
    );
  });

  test("both headers are present, with (0), when the server listed nothing", () => {
    expect(formatResourceList({ resources: [], templates: [] })).toBe("Resources (0):\nResource templates (0):");
  });

  test("an empty mimeType or description is omitted rather than rendered empty", () => {
    expect(
      formatResourceList({
        resources: [{ uri: "file:///a", name: "a", mimeType: "", description: "" }],
        templates: [],
      }),
    ).toBe("Resources (1):\n- file:///a  a\nResource templates (0):");
  });
});

describe("formatResourceContents", () => {
  test("a text item is its header followed by its text", () => {
    const text = formatResourceContents([{ uri: "file:///docs/a.md", mimeType: "text/markdown", text: "# A" }]);
    expect(text).toBe("--- file:///docs/a.md (text/markdown) ---\n# A");
  });

  test("a blob item is described by its decoded length, never its bytes", () => {
    const text = formatResourceContents([{ uri: "file:///docs/logo.png", mimeType: "image/png", blobBytes: 2048 }]);
    expect(text).toBe("--- file:///docs/logo.png (image/png) ---\n[binary content, 2048 bytes, not shown]");
  });

  test("one block per item, in the server's order", () => {
    const text = formatResourceContents([
      { uri: "file:///docs/a.md", mimeType: "text/markdown", text: "# A" },
      { uri: "file:///docs/logo.png", mimeType: "image/png", blobBytes: 2048 },
    ]);
    expect(text).toBe(
      [
        "--- file:///docs/a.md (text/markdown) ---",
        "# A",
        "--- file:///docs/logo.png (image/png) ---",
        "[binary content, 2048 bytes, not shown]",
      ].join("\n"),
    );
  });

  test("a header without a mimeType omits the parenthesised part", () => {
    expect(formatResourceContents([{ uri: "file:///docs/a.md", text: "body" }])).toBe(
      "--- file:///docs/a.md ---\nbody",
    );
  });

  test("no items yields (no contents)", () => {
    expect(formatResourceContents([])).toBe("(no contents)");
  });
});
