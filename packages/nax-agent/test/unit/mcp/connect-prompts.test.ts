/**
 * Prompts in the connection layer (US-001): the shared connection's `prompts` capability
 * flag and its `listPrompts`/`getPrompt` verbs over the in-memory fixture server, and the
 * server layer's forwarding of the same three members from a stubbed shared connection.
 *
 * The fixture's `promptCalls` is the evidence that matters for caching and forwarding: it
 * records the requests the server actually received, so a call answered from the SDK's own
 * response cache leaves no entry.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { ProtocolError } from "@modelcontextprotocol/server";
import { connectMcp } from "#src/mcp/connect";
import { McpCallError } from "#src/mcp/errors";
import { connectMcpServer } from "#src/mcp/server-connect";
import { _mcpTransportDeps, type TransportHandle } from "#src/mcp/transport";
import type {
  ConnectMcpOptions,
  McpConnection,
  McpPromptContent,
  McpPromptResult,
  McpResourceCallOptions,
  McpTransportConfig,
} from "#src/mcp/types";
import { assertCaughtInstanceOf } from "#test/helpers/index";
import { type FixturePrompts, type FixtureResources, inMemoryServer } from "#test/helpers/mcp-servers";

const CONFIG: McpTransportConfig = { kind: "http", url: "http://fixture.invalid/mcp", headers: {} };
const SIGNAL = new AbortController().signal;
const OPTS: ConnectMcpOptions = { signal: SIGNAL, timeoutMs: 2000, clientInfo: { name: "t", version: "0" } };
const PROMPT_OPTS: McpResourceCallOptions = { signal: SIGNAL, timeoutMs: 1000 };

const original = _mcpTransportDeps.create;
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  try {
    await Promise.all(cleanups.splice(0).map((close) => close()));
  } finally {
    _mcpTransportDeps.create = original;
  }
});

function serve(fixture: { server: { close(): Promise<void> }; clientTransport: TransportHandle["transport"] }): void {
  cleanups.push(() => fixture.server.close());
  _mcpTransportDeps.create = (): TransportHandle => ({
    transport: fixture.clientTransport,
    pid: () => null,
    stderrTail: () => "",
  });
}

/** Connects to a fresh in-memory fixture; `prompts` absent means the server has no prompts capability. */
async function connectTo(prompts?: FixturePrompts, resources?: FixtureResources) {
  const fixture = await inMemoryServer([], 1000, undefined, undefined, resources, prompts);
  serve(fixture);
  const connection = await connectMcp(CONFIG, OPTS);
  cleanups.push(() => connection.close());
  return { fixture, connection };
}

/** The review/hello listing of the validation context, with a `get` that fills the prompt. */
const REVIEW: FixturePrompts = {
  list: [
    {
      name: "review",
      description: "Review a file",
      arguments: [{ name: "file", required: true }, { name: "focus" }],
    },
    { name: "hello" },
  ],
  get: (_name, args) => ({ messages: [{ role: "user", content: { type: "text", text: `Review ${args.file}` } }] }),
};

/** `getPrompt`, asserted present: the shared connection always sets it. */
async function promptOf(
  connection: McpConnection,
  name: string,
  args: Record<string, string> = {},
): Promise<McpPromptResult> {
  const result = await connection.getPrompt?.(name, args, PROMPT_OPTS);
  if (result === undefined) throw new Error("the connection has no getPrompt");
  return result;
}

/** `listPrompts`, asserted present: the shared connection always sets it. */
async function promptsOf(connection: McpConnection) {
  const list = await connection.listPrompts?.(PROMPT_OPTS);
  if (list === undefined) throw new Error("the connection has no listPrompts");
  return list;
}

/** The content of the one message a `get`-only fixture answers, through a real connection. */
async function onlyContent(get: FixturePrompts["get"]): Promise<McpPromptContent | undefined> {
  const { connection } = await connectTo({ list: [], get });
  const result = await promptOf(connection, "the-prompt");
  return result.messages[0]?.content;
}

describe("connectMcp prompts", () => {
  test("AC-1: a server given the prompts option reports prompts true", async () => {
    const { connection } = await connectTo(REVIEW);
    expect(connection.prompts).toBe(true);
  });

  test("AC-2: a server with no prompts option reports prompts false", async () => {
    const { connection } = await connectTo(undefined);
    expect(connection.prompts).toBe(false);
  });

  test("AC-3: listPrompts returns the prompts the fixture listed, with their arguments", async () => {
    const { connection } = await connectTo(REVIEW);
    const list = await promptsOf(connection);
    expect(list[0]).toStrictEqual({
      name: "review",
      description: "Review a file",
      arguments: [
        { name: "file", required: true },
        { name: "focus", required: false },
      ],
    });
  });

  test("AC-4: a prompt that declared no arguments lists an empty arguments array", async () => {
    const { connection } = await connectTo(REVIEW);
    const hello = (await promptsOf(connection)).find((entry) => entry.name === "hello");
    expect(hello?.arguments).toEqual([]);
    // Nothing the server did not send is invented.
    expect(hello).toStrictEqual({ name: "hello", arguments: [] });
  });

  test("AC-5: two listPrompts calls both reach a server that set a long ttlMs", async () => {
    const list = [...REVIEW.list];
    const { fixture, connection } = await connectTo({ list, get: REVIEW.get, listTtlMs: 60_000 });
    const first = await promptsOf(connection);
    // A ttlMs the server set would let a cache answer the second call; adding a prompt proves
    // the second answer came from the server, not from what the first one cached.
    list.push({ name: "hello-again" });
    const second = await promptsOf(connection);
    expect(fixture.promptCalls.filter((entry) => entry.method === "prompts/list")).toHaveLength(2);
    expect(first.map((entry) => entry.name)).toEqual(["review", "hello"]);
    expect(second.map((entry) => entry.name)).toEqual(["review", "hello", "hello-again"]);
  });

  test("AC-6: getPrompt sends the name and arguments the server received", async () => {
    const { fixture, connection } = await connectTo(REVIEW);
    await promptOf(connection, "review", { file: "a.ts" });
    expect(fixture.promptCalls).toStrictEqual([{ method: "prompts/get", name: "review", args: { file: "a.ts" } }]);
  });

  test("AC-7: a user text message keeps its role and its text", async () => {
    const content = await onlyContent(() => ({
      messages: [{ role: "user", content: { type: "text", text: "Review a.ts" } }],
    }));
    expect(content).toStrictEqual({ type: "text", text: "Review a.ts" });
  });

  test("AC-7: getPrompt returns one message whose role is the server's", async () => {
    const { connection } = await connectTo({
      list: [],
      get: () => ({ messages: [{ role: "user", content: { type: "text", text: "Review a.ts" } }] }),
    });
    expect(await promptOf(connection, "review", { file: "a.ts" })).toStrictEqual({
      messages: [{ role: "user", content: { type: "text", text: "Review a.ts" } }],
    });
  });

  test("AC-8: an assistant message keeps the assistant role", async () => {
    const { connection } = await connectTo({
      list: [],
      get: () => ({ messages: [{ role: "assistant", content: { type: "text", text: "Here is the review" } }] }),
    });
    const result = await promptOf(connection, "review");
    expect(result.messages[0]?.role).toBe("assistant");
  });

  test("AC-9: an image part keeps its base64 payload and mimeType", async () => {
    const content = await onlyContent(() => ({
      messages: [{ role: "user", content: { type: "image", data: "aGk=", mimeType: "image/png" } }],
    }));
    expect(content).toStrictEqual({ type: "image", mimeType: "image/png", data: "aGk=" });
  });

  test("AC-10: an audio part is reduced to its decoded byte count", async () => {
    const content = await onlyContent(() => ({
      messages: [{ role: "user", content: { type: "audio", data: "aGk=", mimeType: "audio/wav" } }],
    }));
    expect(content).toStrictEqual({ type: "audio", mimeType: "audio/wav", bytes: 2 });
    expect(content).not.toHaveProperty("data");
  });

  test("AC-11: an embedded text resource keeps its uri and text", async () => {
    const content = await onlyContent(() => ({
      messages: [
        {
          role: "user",
          content: { type: "resource", resource: { uri: "mem://a", mimeType: "text/plain", text: "body" } },
        },
      ],
    }));
    expect(content).toStrictEqual({ type: "resource", uri: "mem://a", text: "body" });
  });

  test("AC-12: an embedded blob resource is reduced to its decoded byte count", async () => {
    const content = await onlyContent(() => ({
      messages: [{ role: "user", content: { type: "resource", resource: { uri: "mem://b", blob: "aGk=" } } }],
    }));
    expect(content).toStrictEqual({ type: "resource", uri: "mem://b", blobBytes: 2 });
  });

  test("AC-13: a resource link keeps its uri and name", async () => {
    const content = await onlyContent(() => ({
      messages: [
        {
          role: "user",
          content: { type: "resource_link", uri: "mem://c.pdf", name: "c", mimeType: "application/pdf" },
        },
      ],
    }));
    expect(content).toStrictEqual({ type: "resource_link", uri: "mem://c.pdf", name: "c" });
  });

  test("AC-14: a server-side get failure throws McpCallError naming the prompt", async () => {
    const { connection } = await connectTo({
      list: [],
      get: (name) => {
        if (name !== "review") throw new ProtocolError(-32000, "unknown prompt");
        return { messages: [] };
      },
    });
    const error = await promptOf(connection, "nope").catch((e: unknown) => e);
    assertCaughtInstanceOf(error, McpCallError);
    expect(error.message.startsWith("MCP prompt get nope failed: ")).toBe(true);
    expect(error.message).toContain("unknown prompt");
  });

  test("AC-15: a failed prompts/list throws McpCallError with the list prefix", async () => {
    const { connection } = await connectTo({ ...REVIEW, listError: "the prompt store is unavailable" });
    const error = await promptsOf(connection).catch((e: unknown) => e);
    assertCaughtInstanceOf(error, McpCallError);
    expect(error.message.startsWith("MCP prompt list failed: ")).toBe(true);
    expect(error.message).toContain("the prompt store is unavailable");
  });

  test("AC-16: a list after close throws McpCallError saying the connection is closed", async () => {
    const { connection } = await connectTo(REVIEW);
    await connection.close();
    const error = await promptsOf(connection).catch((e: unknown) => e);
    assertCaughtInstanceOf(error, McpCallError);
    expect(error.message.startsWith("MCP prompt list failed: ")).toBe(true);
    expect(error.message).toContain("the connection is closed");
  });

  test("a get after close throws McpCallError saying the connection is closed", async () => {
    const { connection } = await connectTo(REVIEW);
    await connection.close();
    const error = await promptOf(connection, "review").catch((e: unknown) => e);
    assertCaughtInstanceOf(error, McpCallError);
    expect(error.message.startsWith("MCP prompt get review failed: ")).toBe(true);
    expect(error.message).toContain("the connection is closed");
  });

  test("AC-21: the fifth fixture parameter still serves resources when no prompts fixture is given", async () => {
    const { connection } = await connectTo(undefined, {
      list: [{ uri: "mem://a", name: "a" }],
      read: (uri) => ({ contents: [{ uri, text: "t" }] }),
    });
    expect(connection.prompts).toBe(false);
    expect(await connection.readResource?.("mem://a", PROMPT_OPTS)).toEqual([{ uri: "mem://a", text: "t" }]);
  });
});

/** A shared-layer connection shaped like `connectMcp`'s, without the prompt verbs. */
function stubShared(over: Partial<McpConnection> = {}): McpConnection {
  return {
    kind: "http",
    pid: null,
    tools: [],
    call: async () => ({ text: "", isError: false, bytesBeforeCap: 0 }),
    onClose: () => undefined,
    close: async () => undefined,
    ...over,
  };
}

function connectServer(shared: McpConnection) {
  return connectMcpServer(
    { serverId: "s", workdir: "/w", url: "https://mcp.example.test/mcp", args: [], env: {}, connectTimeoutMs: 1 },
    { connect: async (_config: McpTransportConfig, _opts: ConnectMcpOptions) => shared },
  );
}

describe("connectMcpServer prompts", () => {
  test("AC-17: a shared connection with prompts reports prompts true", async () => {
    const connection = await connectServer(stubShared({ prompts: true }));
    expect(connection.prompts).toBe(true);
  });

  test("AC-17: the shared flag is forwarded as false when the server declared no prompts", async () => {
    const connection = await connectServer(stubShared({ prompts: false }));
    expect(connection.prompts).toBe(false);
  });

  test("AC-18: getPrompt forwards the name, the arguments and a timeout signal", async () => {
    const sent: { name: string; args: Readonly<Record<string, string>>; opts: McpResourceCallOptions }[] = [];
    const shared = stubShared({
      getPrompt: async (name, args, opts) => {
        sent.push({ name, args, opts });
        return { messages: [{ role: "user", content: { type: "text", text: "Review a.ts" } }] };
      },
    });
    const connection = await connectServer(shared);
    const result = await connection.getPrompt?.("review", { file: "a.ts" }, { timeoutMs: 1000 });
    expect(result).toStrictEqual({
      messages: [{ role: "user", content: { type: "text", text: "Review a.ts" } }],
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.name).toBe("review");
    expect(sent[0]?.args).toStrictEqual({ file: "a.ts" });
    expect(sent[0]?.opts.signal).toBeInstanceOf(AbortSignal);
    expect(sent[0]?.opts.timeoutMs).toBe(1000);
  });

  test("AC-19: a shared connection with no listPrompts fails the list explicitly", async () => {
    const connection = await connectServer(stubShared());
    const error = await connection.listPrompts?.({ timeoutMs: 1000 }).catch((e: unknown) => e);
    assertCaughtInstanceOf(error, McpCallError);
    expect(error.message).toBe("MCP prompt list failed: the connection does not support prompts");
  });

  test("AC-20: a shared connection with no getPrompt fails the get explicitly", async () => {
    const connection = await connectServer(stubShared());
    const error = await connection.getPrompt?.("review", {}, { timeoutMs: 1000 }).catch((e: unknown) => e);
    assertCaughtInstanceOf(error, McpCallError);
    expect(error.message).toBe("MCP prompt get review failed: the connection does not support prompts");
  });
});

/**
 * A shared connection whose verbs read their own state through `this`, the way a class-provided
 * connection does. A detached call leaves `this` undefined, so every forwarded verb below fails
 * unless the sender keeps the receiver — which object-literal stubs would never notice.
 */
function thisBoundShared(): McpConnection {
  return {
    ...stubShared(),
    resources: true,
    prompts: true,
    listResources(this: McpConnection) {
      return Promise.resolve(
        this.resources === true
          ? { resources: [{ uri: "mem://a", name: "a" }], templates: [] }
          : { resources: [], templates: [] },
      );
    },
    readResource(this: McpConnection, uri: string) {
      return Promise.resolve(this.resources === true ? [{ uri, text: "t" }] : []);
    },
    listPrompts(this: McpConnection) {
      return Promise.resolve(this.prompts === true ? [{ name: "review", arguments: [] }] : []);
    },
    getPrompt(this: McpConnection, name: string) {
      const replies = this.prompts === true;
      return Promise.resolve({
        messages: [{ role: "user", content: { type: "text", text: `${name}:${String(replies)}` } }],
      });
    },
  };
}

describe("connectMcpServer keeps the shared connection as the receiver", () => {
  test("AC-18: getPrompt reaches a connection whose verb reads `this`", async () => {
    const connection = await connectServer(thisBoundShared());
    expect(await connection.getPrompt?.("review", { file: "a.ts" }, { timeoutMs: 1000 })).toEqual({
      messages: [{ role: "user", content: { type: "text", text: "review:true" } }],
    });
  });

  test("AC-18: listPrompts reaches a connection whose verb reads `this`", async () => {
    const connection = await connectServer(thisBoundShared());
    expect(await connection.listPrompts?.({ timeoutMs: 1000 })).toEqual([{ name: "review", arguments: [] }]);
  });

  // The resource verbs were forwarded the same way, so they are held to the same contract.
  test("the resource verbs reach a connection whose verbs read `this`", async () => {
    const connection = await connectServer(thisBoundShared());
    expect(await connection.listResources?.({ timeoutMs: 1000 })).toEqual({
      resources: [{ uri: "mem://a", name: "a" }],
      templates: [],
    });
    expect(await connection.readResource?.("mem://b", { timeoutMs: 1000 })).toEqual([{ uri: "mem://b", text: "t" }]);
  });
});

/** The prompts fixture reached through the real `connectMcpServer`, so its forwarding is what runs. */
async function connectViaServerLayer(prompts: FixturePrompts) {
  const fixture = await inMemoryServer([], 1000, undefined, undefined, undefined, prompts);
  serve(fixture);
  const connection = await connectMcpServer({
    serverId: "fixture",
    workdir: "/w",
    url: "https://mcp.example.test/mcp",
    args: [],
    env: {},
    connectTimeoutMs: 2000,
    clientName: "t",
  });
  cleanups.push(() => connection.close());
  return connection;
}

describe("connectMcpServer over the fixture server", () => {
  test("AC-17: the fixture's prompts capability reaches the server layer as true", async () => {
    const connection = await connectViaServerLayer(REVIEW);
    expect(connection.prompts).toBe(true);
  });

  test("AC-18: getPrompt resolves the fixture's own messages", async () => {
    const connection = await connectViaServerLayer(REVIEW);
    expect(await connection.getPrompt?.("review", { file: "a.ts" }, { timeoutMs: 1000 })).toStrictEqual({
      messages: [{ role: "user", content: { type: "text", text: "Review a.ts" } }],
    });
  });

  test("listPrompts through the server layer resolves the fixture's listing", async () => {
    const connection = await connectViaServerLayer(REVIEW);
    const list = await connection.listPrompts?.({ timeoutMs: 1000 });
    expect(list?.map((entry) => entry.name)).toEqual(["review", "hello"]);
  });
});
