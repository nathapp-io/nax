/** An MCP client on the tool host, as the agent's adapter would connect. */
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

export async function mcpClient(url: string, token: string): Promise<Client> {
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }),
  );
  return client;
}
