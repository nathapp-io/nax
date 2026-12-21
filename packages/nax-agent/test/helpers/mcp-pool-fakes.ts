import type { McpServerConfig } from "#src/mcp/config-types";
import type { connectMcpServer } from "#src/mcp/server-connect";
import type { McpServerCallResult, McpServerConnection, McpToolDescriptor } from "#src/mcp/server-types";

export type ConnectArgs = Parameters<typeof connectMcpServer>[0];

export const stdioServer: McpServerConfig = {
  command: "fake",
  args: [],
  env: {},
  stages: ["*"],
  timeoutMs: 1000,
  enabled: true,
};

/** A url server: no command, a streamable-HTTP endpoint (the transport the pool sends no `transport` for). */
export const urlServer: McpServerConfig = {
  url: "https://mcp.example.test/mcp",
  headers: {},
  args: [],
  env: {},
  stages: ["*"],
  timeoutMs: 1000,
  enabled: true,
};

export const fakeTool: McpToolDescriptor = { name: "t", description: "d", inputSchema: { type: "object" } };

export const okResult: McpServerCallResult = { content: "ok", isError: false, bytesPreTruncation: 2 };

export interface FakeConnection {
  readonly connection: McpServerConnection;
  readonly closeCalls: () => number;
  /** Report a process exit to every registered listener. */
  readonly exit: (reason: string) => void;
}

/** A connection whose `callTool`, pid and instructions a test chooses; it records `close()` calls. */
export function fakeConnection(
  args: ConnectArgs,
  behaviour: {
    pid?: number | null;
    instructions?: string;
    callTool?: McpServerConnection["callTool"];
    /** Report this exit the moment a listener registers (an exit seen before anyone listened). */
    exitOnListen?: string;
  } = {},
): FakeConnection {
  const listeners: ((reason: string) => void)[] = [];
  let closes = 0;
  const connection: McpServerConnection = {
    ...(behaviour.instructions === undefined ? {} : { instructions: behaviour.instructions }),
    serverId: args.serverId,
    workdir: args.workdir,
    pid: behaviour.pid ?? null,
    listTools: async () => [fakeTool],
    callTool: behaviour.callTool ?? (async () => okResult),
    onClose: (listener) => {
      listeners.push(listener);
      if (behaviour.exitOnListen !== undefined) listener(behaviour.exitOnListen);
    },
    close: async () => {
      closes++;
    },
  };
  return {
    connection,
    closeCalls: () => closes,
    exit: (reason) => {
      for (const listener of listeners) listener(reason);
    },
  };
}
