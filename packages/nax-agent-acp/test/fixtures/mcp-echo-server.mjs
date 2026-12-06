import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

const server = new Server({ name: "echo", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler("tools/list", async () => ({
  tools: [
    {
      name: "echo",
      description: "echo text",
      inputSchema: { type: "object", properties: { text: { type: "string" } } },
    },
    { name: "secret", description: "print API_TOKEN", inputSchema: { type: "object", properties: {} } },
  ],
}));
server.setRequestHandler("tools/call", async (request) => {
  if (request.params.name === "secret") return { content: [{ type: "text", text: `token=${process.env.API_TOKEN}` }] };
  return { content: [{ type: "text", text: String(request.params.arguments?.text ?? "") }] };
});
await server.connect(new StdioServerTransport());
