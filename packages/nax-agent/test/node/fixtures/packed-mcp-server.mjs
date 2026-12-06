import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

const server = new Server({ name: "packed", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler("tools/list", () => ({
  tools: [{ name: "ping", description: "ping", inputSchema: { type: "object", properties: {} } }],
}));
server.setRequestHandler("tools/call", () => ({ content: [{ type: "text", text: "pong" }] }));
await server.connect(new StdioServerTransport());
