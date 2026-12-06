import { describe, expect, test } from "bun:test";
import { type ChatMcpServerRow, type ChatMcpState, formatMcpListing } from "@/chat";
import type { McpServerEvent, McpWithheldEntry } from "@/mcp";
import type { ResourceDiagnostic } from "@/resources";
import { columnWidth } from "@/utils/text-columns";

function row(overrides: Partial<ChatMcpServerRow> = {}): ChatMcpServerRow {
  return { id: "docs", source: "user", transport: "stdio", locked: true, ...overrides };
}

const connected = (serverId: string, toolCount: number): McpServerEvent => ({
  kind: "connected",
  serverId,
  workdir: "/w",
  at: "t",
  pid: 1,
  toolCount,
});
const failed = (serverId: string, reason: string): McpServerEvent => ({
  kind: "connect-failed",
  serverId,
  workdir: "/w",
  at: "t",
  reason,
  attempt: 1,
});
const disconnected = (serverId: string, reason: string): McpServerEvent => ({
  kind: "disconnected",
  serverId,
  workdir: "/w",
  at: "t",
  reason,
  reconnect: true,
});
const withheldEntry = (serverId: string, name: string): McpWithheldEntry => ({
  serverId,
  name,
  reason: "absent-from-lock",
  lockSource: "project",
  schemaHash: "0123456789abcdef",
  description: "a tool",
});

function state(
  options: {
    servers?: ChatMcpServerRow[];
    events?: McpServerEvent[];
    withheld?: McpWithheldEntry[];
    diagnostics?: ResourceDiagnostic[];
  } = {},
): ChatMcpState {
  return {
    servers: options.servers ?? [row()],
    diagnostics: options.diagnostics ?? [],
    events: () => options.events ?? [],
    withheld: () => options.withheld ?? [],
  };
}

function lineOf(text: string, id: string): string {
  const line = text.split("\n").find((entry) => entry.startsWith(`${id}  `));
  if (line === undefined) throw new Error(`no line for ${id} in:\n${text}`);
  return line;
}

/** The display column `text` starts at on `line`, counting from 0. */
function columnOf(line: string, text: string): number {
  return columnWidth(line.slice(0, line.indexOf(text)));
}

describe("formatMcpListing", () => {
  test("AC-9 prints id, source, transport and connected tool count", () => {
    const text = formatMcpListing(state({ events: [connected("docs", 3)] }));
    expect(text).toContain("docs  user  stdio  connected, 3 tools");
  });
  test("AC-10 prints the failure reason after connect-failed", () => {
    const text = formatMcpListing(state({ events: [failed("docs", "spawn ENOENT")] }));
    expect(lineOf(text, "docs").endsWith("failed: spawn ENOENT")).toBe(true);
  });
  test("AC-11 a later connected event supersedes an earlier failure", () => {
    const text = formatMcpListing(state({ events: [failed("docs", "boom"), connected("docs", 2)] }));
    expect(lineOf(text, "docs").endsWith("connected, 2 tools")).toBe(true);
  });
  test("US-004 AC-3 a latest disconnected event prints its reason, not 'not connected'", () => {
    const text = formatMcpListing(state({ events: [disconnected("docs", "the server process exited")] }));
    expect(lineOf(text, "docs").endsWith("disconnected: the server process exited")).toBe(true);
  });
  test("US-004 AC-4 a later connected event supersedes a disconnect, with its tool count", () => {
    const text = formatMcpListing(
      state({ events: [disconnected("docs", "the server process exited"), connected("docs", 4)] }),
    );
    expect(lineOf(text, "docs").endsWith("connected, 4 tools")).toBe(true);
  });
  test("a later failure supersedes an earlier connection, and other servers' events are ignored", () => {
    const text = formatMcpListing(state({ events: [connected("docs", 2), failed("other", "x"), failed("docs", "y")] }));
    expect(lineOf(text, "docs").endsWith("failed: y")).toBe(true);
  });
  test("a closed event does not change the status", () => {
    const closed: McpServerEvent = { kind: "closed", serverId: "docs", workdir: "/w", at: "t" };
    const text = formatMcpListing(state({ events: [connected("docs", 2), closed] }));
    expect(lineOf(text, "docs").endsWith("connected, 2 tools")).toBe(true);
  });
  test("AC-12 a server with no event is not connected", () => {
    const text = formatMcpListing(state({ events: [connected("other", 1)] }));
    expect(lineOf(text, "docs").endsWith("not connected")).toBe(true);
  });
  test("AC-13 appends the withheld count for that server only", () => {
    const text = formatMcpListing(
      state({
        events: [connected("docs", 5)],
        withheld: [withheldEntry("docs", "a"), withheldEntry("docs", "b"), withheldEntry("other", "c")],
      }),
    );
    expect(lineOf(text, "docs").endsWith(", 2 withheld (run nax mcp lock)")).toBe(true);
  });
  test("AC-14 labels a plugin server with its plugin name", () => {
    const text = formatMcpListing(
      state({ servers: [row({ id: "chrome-server", source: "plugin", plugin: "chrome" })] }),
    );
    expect(lineOf(text, "chrome-server")).toContain("plugin chrome");
  });
  test("AC-15 labels a configured server config", () => {
    const text = formatMcpListing(state({ servers: [row({ source: "config" })] }));
    expect(lineOf(text, "docs")).toContain("  config  ");
  });
  test.each(["local", "project", "user"] as const)("labels a %s server with its scope", (source) => {
    const text = formatMcpListing(state({ servers: [row({ source })] }));
    expect(lineOf(text, "docs")).toBe(`docs  ${source}  stdio  not connected`);
  });
  test("prints http transport", () => {
    const text = formatMcpListing(state({ servers: [row({ transport: "http" })] }));
    expect(lineOf(text, "docs")).toBe("docs  user  http  not connected");
  });
  test("AC-16 prints a diagnostic as severity, path and message", () => {
    const diagnostics: ResourceDiagnostic[] = [
      { severity: "warn", path: "/r/.mcp.json", message: "m", origin: { kind: "claude-project" } },
    ];
    const lines = formatMcpListing(state({ diagnostics })).split("\n");
    expect(lines).toContain("warn  /r/.mcp.json  m");
    expect(lines.indexOf("warn  /r/.mcp.json  m")).toBeGreaterThan(lines.indexOf("docs  user  stdio  not connected"));
  });
  test("AC-17 undefined state has no servers", () => {
    expect(formatMcpListing(undefined)).toBe("(no MCP servers)");
  });
  test("AC-18 empty state has no servers", () => {
    expect(formatMcpListing(state({ servers: [] }))).toBe("(no MCP servers)");
  });
  test("with no servers, diagnostics still follow the placeholder", () => {
    const diagnostics: ResourceDiagnostic[] = [
      { severity: "error", path: "/r/.mcp.json", message: "bad", origin: { kind: "claude-project" } },
    ];
    expect(formatMcpListing(state({ servers: [], diagnostics }))).toBe("(no MCP servers)\nerror  /r/.mcp.json  bad");
  });
  test("AC-23 an unlocked row prints not locked as its status", () => {
    const text = formatMcpListing(
      state({ servers: [row({ id: "ctx", source: "project", locked: false })], events: [connected("ctx", 1)] }),
    );
    expect(lineOf(text, "ctx")).toBe("ctx  project  stdio  not locked (run nax mcp lock)");
  });
  test("US-002 AC-8 pads id, source label and transport to the widest listed server", () => {
    const servers = [
      row({ id: "a", source: "config", transport: "stdio" }),
      row({ id: "long-id", source: "plugin", plugin: "p", transport: "http" }),
    ];
    expect(formatMcpListing(state({ servers }))).toBe(
      "a        config    stdio  not connected\nlong-id  plugin p  http   not connected",
    );
  });
  test("US-002 AC-9 one server's row is unchanged by the padding", () => {
    expect(formatMcpListing(state({ events: [connected("docs", 3)] }))).toBe("docs  user  stdio  connected, 3 tools");
  });
  test("US-002 AC-10 a diagnostic keeps its own unpadded line after the server rows", () => {
    const servers = [
      row({ id: "a", source: "config", transport: "stdio" }),
      row({ id: "long-id", source: "plugin", plugin: "p", transport: "http" }),
    ];
    const diagnostics: ResourceDiagnostic[] = [
      { severity: "error", path: "/r/.mcp.json", message: "bad", origin: { kind: "claude-project" } },
    ];
    const lines = formatMcpListing(state({ servers, diagnostics })).split("\n");
    expect(lines).toHaveLength(3);
    expect(lines.at(-1)).toBe("error  /r/.mcp.json  bad");
  });
  test("US-002 AC-12 ids are padded by display columns, so the source columns align", () => {
    const lines = formatMcpListing(
      state({
        servers: [row({ id: "docs", source: "user" }), row({ id: "文档", source: "project" })],
      }),
    ).split("\n");
    expect(lines[0]).toBe("docs  user     stdio  not connected");
    expect(lines[1]).toBe("文档  project  stdio  not connected");
    expect(columnOf(lines[0] ?? "", "user")).toBe(columnOf(lines[1] ?? "", "project"));
  });
});
