import { describe, expect, test } from "bun:test";
import { NaxError } from "#src/infra/index";
import { parseRuleList, parseToolExpression } from "#src/permissions/index";

describe("parseToolExpression", () => {
  test.each([
    ["Read", { tool: "Read", patterns: ["*"] }],
    ["Write(src/**,test/**)", { tool: "Write", patterns: ["src/**", "test/**"] }],
    ["Git(diff,log)", { tool: "Git", patterns: ["diff", "log"] }],
    ["Bash(bun test *)", { tool: "Bash", patterns: ["bun test *"] }],
    ["Write()", { tool: "Write", patterns: ["*"] }],
    ["  Read  ", { tool: "Read", patterns: ["*"] }],
  ])("parses %s", (expression, expected) => {
    expect(parseToolExpression(expression)).toEqual(expected);
  });

  test("AC-1/2: rejects an unclosed expression with its text in the error", () => {
    let caught: unknown;
    try {
      parseToolExpression("Write(.env");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(NaxError);
    if (!(caught instanceof NaxError)) throw new Error("Expected a NaxError");
    expect(caught.code).toBe("PERMISSION_RULE_INVALID");
    expect(caught.message).toContain("Write(.env");
  });

  test("AC-3: rejects an opening parenthesis without a later close", () => {
    expect(() => parseToolExpression(")Write(")).toThrow(expect.objectContaining({ code: "PERMISSION_RULE_INVALID" }));
  });
});

describe("parseRuleList", () => {
  test("parses each expression into a grant", () => {
    expect(parseRuleList(["Read", "Write(src/**)"])).toEqual([
      { tool: "Read", patterns: ["*"] },
      { tool: "Write", patterns: ["src/**"] },
    ]);
  });

  test("AC-4: rejects an unclosed expression in the list", () => {
    expect(() => parseRuleList(["Read", "Write(src/**"])).toThrow(
      expect.objectContaining({ code: "PERMISSION_RULE_INVALID" }),
    );
  });

  test("empty list yields empty array", () => {
    expect(parseRuleList([])).toEqual([]);
  });
});
