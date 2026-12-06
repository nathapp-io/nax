import { describe, expect, test } from "bun:test";
import { type ChatAgentRow, formatAgentsListing } from "@/chat";

function row(overrides: Partial<ChatAgentRow> = {}): ChatAgentRow {
  return {
    name: "reviewer",
    description: "Reviews diffs",
    model: "a/s",
    modelSource: "alias",
    tools: ["Read"],
    dropped: [],
    ...overrides,
  };
}

describe("formatAgentsListing", () => {
  test("AC-1 prints (no agents) for no rows", () => {
    expect(formatAgentsListing([])).toBe("(no agents)");
  });

  test("AC-2 AC-17 prints name, model with source, tools and description on one line", () => {
    expect(formatAgentsListing([row()])).toBe("reviewer  a/s (alias)  tools Read  Reviews diffs");
  });

  test("AC-3 prints tools all for an agent without a tools list", () => {
    expect(formatAgentsListing([row({ tools: "all" })])).toContain("  tools all  ");
  });

  test("AC-4 prints tools none for an empty tools list", () => {
    expect(formatAgentsListing([row({ tools: [] })])).toContain("  tools none  ");
  });

  test("prints several tools comma separated", () => {
    expect(formatAgentsListing([row({ tools: ["Read", "Grep"] })])).toContain("  tools Read, Grep  ");
  });

  test("AC-5 prints an indented dropped line after the agent line", () => {
    const text = formatAgentsListing([row({ dropped: [{ name: "WebFetch", reason: "no nax equivalent" }] })]);
    expect(text.split("\n")).toEqual([
      "reviewer  a/s (alias)  tools Read  Reviews diffs",
      "  dropped (no nax equivalent): WebFetch",
    ]);
  });

  test("AC-6 cleans a multi-line description onto the agent's line", () => {
    const text = formatAgentsListing([row({ description: "a\nb" })]);
    expect(text).toBe("reviewer  a/s (alias)  tools Read  a b");
  });

  test("prints rows in order, each followed by its own dropped lines", () => {
    const text = formatAgentsListing([
      row({ name: "p:reviewer", dropped: [{ name: "X", reason: "r" }] }),
      row({ name: "planner", model: "m/n", modelSource: "inherit" }),
    ]);
    expect(text.split("\n")).toEqual([
      "p:reviewer  a/s (alias)  tools Read  Reviews diffs",
      "  dropped (r): X",
      "planner  m/n (inherit)  tools Read  Reviews diffs",
    ]);
  });

  test("US-001 AC-8 prints the description after the tools when nothing was dropped", () => {
    expect(formatAgentsListing([row({ description: "Reviews diffs", dropped: [] })])).toBe(
      "reviewer  a/s (alias)  tools Read  Reviews diffs",
    );
  });

  test("US-001 AC-9 folds dropped tools that share a reason into one row", () => {
    const text = formatAgentsListing([
      row({
        dropped: [
          { name: "WebFetch", reason: "no nax equivalent" },
          { name: "WebSearch", reason: "no nax equivalent" },
        ],
      }),
    ]);
    expect(text.split("\n")).toEqual([
      "reviewer  a/s (alias)  tools Read  Reviews diffs",
      "  dropped (no nax equivalent): WebFetch, WebSearch",
    ]);
  });

  test("US-001 AC-10 draws one row per reason, in the order the reasons first appear", () => {
    const text = formatAgentsListing([
      row({
        dropped: [
          { name: "Task", reason: "subagents cannot start subagents" },
          { name: "WebFetch", reason: "no nax equivalent" },
          { name: "Agent", reason: "subagents cannot start subagents" },
        ],
      }),
    ]);
    expect(text.split("\n")).toEqual([
      "reviewer  a/s (alias)  tools Read  Reviews diffs",
      "  dropped (subagents cannot start subagents): Task, Agent",
      "  dropped (no nax equivalent): WebFetch",
    ]);
  });

  test("US-001 AC-11 cuts a long description on the agent line", () => {
    expect(formatAgentsListing([row({ description: "x".repeat(130) })])).toBe(
      `reviewer  a/s (alias)  tools Read  ${"x".repeat(119)}…`,
    );
  });

  test("US-001 AC-12 keeps catalog order, each row followed by its own dropped rows", () => {
    const text = formatAgentsListing([
      row({ name: "p:reviewer", dropped: [{ name: "WebFetch", reason: "no nax equivalent" }] }),
      row({ name: "planner", model: "m/n", modelSource: "inherit", description: "Plans work" }),
    ]);
    expect(text.split("\n")).toEqual([
      "p:reviewer  a/s (alias)  tools Read  Reviews diffs",
      "  dropped (no nax equivalent): WebFetch",
      "planner  m/n (inherit)  tools Read  Plans work",
    ]);
  });

  test("US-001 AC-14 ends the line at the tools when the description is empty", () => {
    expect(formatAgentsListing([row({ description: "" })])).toBe("reviewer  a/s (alias)  tools Read");
  });

  test("US-001 AC-15 keeps the (no agents) placeholder for an empty catalog", () => {
    expect(formatAgentsListing([])).toBe("(no agents)");
  });
});
