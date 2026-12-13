import { describe, expect, test } from "bun:test";
import { withheldToolReason } from "@/chat";
import type { McpWithheldEntry } from "@/mcp";

const entry = (serverId: string, name: string, reason = "absent-from-lock"): McpWithheldEntry => ({
  serverId,
  name,
  reason,
  lockSource: "project",
  schemaHash: "0123456789abcdef",
  description: "a tool",
});

describe("withheldToolReason", () => {
  test("names the tool, why the lock withheld it and the command that fixes it", () => {
    const reason = withheldToolReason([entry("docs", "search")], "docs__search");
    expect(reason).toContain('"docs__search"');
    expect(reason).toContain("not in the MCP lock");
    expect(reason).toContain("nax mcp lock");
  });

  test("says the schema changed for a schema-changed entry", () => {
    expect(withheldToolReason([entry("docs", "search", "schema-changed")], "docs__search")).toContain(
      "schema changed since it was locked",
    );
  });

  test("is undefined for a name nothing withheld", () => {
    expect(withheldToolReason([entry("docs", "search")], "docs__other")).toBeUndefined();
    expect(withheldToolReason([], "docs__search")).toBeUndefined();
  });
});
