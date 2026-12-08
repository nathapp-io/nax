/**
 * US-007 — nax chat running on the shared nax-agent rules: the moved modules are re-exports (so
 * a caller reaches the one function object), and the two host seams this package keeps —
 * `createChatMcp` and `expandChatMentions` — delegate to them rather than carrying a second copy
 * of the gates, the grammar and the budget.
 *
 * The identity tests enter through the barrels a caller actually uses (`@/chat`,
 * `src/tui/chat/*`) and compare the binding with the nax-agent entry's. A re-export keeps the
 * function object; a wrapper would not.
 */
import { afterEach, describe, expect, mock, test } from "bun:test";
import { join } from "node:path";
import type { ProviderTool, ToolProvider } from "@nathapp/nax-agent";
import type { McpPromptAnswer, McpPromptInfo, McpServerCallResult } from "@nathapp/nax-agent/mcp";
import * as agentMcp from "@nathapp/nax-agent/mcp";
import { assertDefined, makeNaxConfig, withTempDir } from "@test/helpers";
import {
  _chatMcpDeps,
  _mentionExpandDeps,
  buildMcpPromptMessage,
  createChatMcp,
  expandChatMentions,
  findMentionTokens,
  formatMentionMessage,
  type MentionWhere,
  parseMcpPromptMessage,
  parseMentionMessage,
  renderMcpPrompt,
} from "@/chat";
import type { ChatMcpResources } from "@/chat/chat-mcp";
import type { McpServerConfig } from "@/config";
import type { McpPool } from "@/mcp";
import { buildResourceCatalog } from "@/resources";
import { parsePromptArgs, promptUsage } from "@/tui/chat/mcp-prompt-args";
import { prepareMcpPromptSend } from "@/tui/chat/mcp-prompt-send";

describe("the chat surface re-exports the nax-agent rules", () => {
  test("AC-1 renderMcpPrompt from @/chat is the nax-agent function object", () => {
    expect(renderMcpPrompt).toBe(agentMcp.renderMcpPrompt);
  });

  test("AC-2 buildMcpPromptMessage from @/chat is the nax-agent function object", () => {
    expect(buildMcpPromptMessage).toBe(agentMcp.buildMcpPromptMessage);
  });

  test("AC-3 parseMcpPromptMessage from @/chat is the nax-agent function object", () => {
    expect(parseMcpPromptMessage).toBe(agentMcp.parseMcpPromptMessage);
  });

  test("AC-4 formatMentionMessage from @/chat is the nax-agent function object", () => {
    expect(formatMentionMessage).toBe(agentMcp.formatMentionMessage);
  });

  test("AC-5 parseMentionMessage from @/chat is the nax-agent function object", () => {
    expect(parseMentionMessage).toBe(agentMcp.parseMentionMessage);
  });

  test("AC-6 findMentionTokens from @/chat is the nax-agent function object", () => {
    expect(findMentionTokens).toBe(agentMcp.findMentionTokens);
  });

  test("AC-7 parsePromptArgs from src/tui/chat/mcp-prompt-args is the nax-agent function object", () => {
    expect(parsePromptArgs).toBe(agentMcp.parsePromptArgs);
  });

  test("AC-8 promptUsage from src/tui/chat/mcp-prompt-args is the nax-agent function object", () => {
    expect(promptUsage).toBe(agentMcp.promptUsage);
  });

  test("AC-9 prepareMcpPromptSend from src/tui/chat/mcp-prompt-send is the nax-agent prepare function", () => {
    expect(prepareMcpPromptSend).toBe(agentMcp.prepareMcpPrompt);
  });
});

const REPO_ROOT = "/repo-root";
const DOCS_TIMEOUT_MS = 7_000;

const REVIEW: McpPromptInfo = {
  name: "review",
  description: "Review a file",
  arguments: [{ name: "file", required: true }],
};

const PROMPTS: readonly McpPromptInfo[] = [REVIEW];

const ANSWER: McpPromptAnswer = {
  ok: true,
  result: { messages: [{ role: "user", content: { type: "text", text: "Review a.ts" } }] },
};

const NO_PROMPTS = 'MCP server "docs" offers no prompts to this chat';

/** One attached `docs` server, at the timeout the pool call must carry. */
function server(overrides: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    command: "docs-mcp",
    args: [],
    env: {},
    stages: ["*"],
    timeoutMs: DOCS_TIMEOUT_MS,
    enabled: true,
    ...overrides,
  };
}

/** A tool the SERVER discovered: no `builtin` marker, so it is one of the server's own. */
function ownTool(localName: string): ProviderTool {
  return { localName, description: localName, inputSchema: { type: "object" }, run: async () => ({ content: "" }) };
}

/** One of 2a's built-in resource tools: the marker says the PROVIDER offers it, never the server. */
function builtinTool(localName: string): ProviderTool {
  return { ...ownTool(localName), builtin: true };
}

type ToolsFn = ToolProvider["tools"];

/** A stub provider whose `tools()` answers once, as the gate reads it. */
function provider(id: string, tools: readonly ProviderTool[]): ToolProvider {
  const answer = mock<ToolsFn>(async () => tools);
  return { id, kind: "discovered", stages: ["*"], tools: answer };
}

type PoolPromptEntries = NonNullable<McpPool["promptEntries"]>;
type PoolGetPrompt = NonNullable<McpPool["getPrompt"]>;
type PoolListTools = McpPool["listTools"];
type PoolCall = McpPool["call"];

/** The pool the chat holds, with the prompt operations the gates dispatch through. */
function stubPool() {
  const promptEntries = mock<PoolPromptEntries>(async () => PROMPTS);
  const getPrompt = mock<PoolGetPrompt>(async () => ANSWER);
  const listTools = mock<PoolListTools>(async () => []);
  const call = mock<PoolCall>(async () => ({ content: "", isError: false, bytesPreTruncation: 0 }));
  const pool: McpPool = { listTools, call, events: () => [], close: async () => {}, promptEntries, getPrompt };
  return { pool, promptEntries, getPrompt };
}

const originalChatMcpDeps = { ..._chatMcpDeps };

afterEach(() => {
  Object.assign(_chatMcpDeps, originalChatMcpDeps);
});

/** A chat over one attached `docs` server, driven through the given pool and providers. */
async function chatOver(args: { providers: readonly ToolProvider[]; pool: McpPool }) {
  _chatMcpDeps.createMcpPool = mock(() => args.pool);
  _chatMcpDeps.createMcpProviders = mock(() => args.providers);
  _chatMcpDeps.readLock = async () => undefined;
  const chat = await createChatMcp({
    config: makeNaxConfig({ mcp: { servers: { docs: server() } } }),
    catalog: buildResourceCatalog([]),
    repoRoot: REPO_ROOT,
    env: {},
  });
  const prompts = chat.state.prompts;
  assertDefined(prompts, "state.prompts");
  return prompts;
}

describe("createChatMcp delegates its prompt handle to createMcpPromptAccess", () => {
  test("AC-10 entries dispatches through the pool with the configured server timeout", async () => {
    const stub = stubPool();
    const prompts = await chatOver({ providers: [provider("docs", [ownTool("search")])], pool: stub.pool });
    const listed = await prompts.entries("docs", REPO_ROOT);
    expect(stub.promptEntries.mock.calls).toEqual([["docs", REPO_ROOT, { timeoutMs: DOCS_TIMEOUT_MS }]]);
    // The pool's own list, not a rebuilt copy: nothing between the two layers edits a listing.
    expect(listed).toBe(PROMPTS);
  });

  test("AC-11 a provider offering only the built-in tools refuses the prompt without dispatching", async () => {
    const stub = stubPool();
    const providers = [provider("docs", [builtinTool("list_resources"), builtinTool("read_resource")])];
    const prompts = await chatOver({ providers, pool: stub.pool });
    expect(await prompts.get("docs", REPO_ROOT, "review", {})).toEqual({ ok: false, reason: NO_PROMPTS });
    expect(stub.getPrompt).not.toHaveBeenCalled();
  });
});

/** One answer every resource read gives unless a test says otherwise. */
function resourceAnswer(content: string): McpServerCallResult {
  return { content, isError: false, bytesPreTruncation: Buffer.byteLength(content, "utf8") };
}

/** A `ChatMcpResources` stub over one attached server whose `read` answers `content`. */
function resourceStub(content: string): ChatMcpResources {
  return {
    ids: ["docs"],
    entries: async () => undefined,
    read: async () => resourceAnswer(content),
  };
}

/** Where a mention is resolved: `root` is both the cwd and the repo boundary. */
function where(root: string, resources: ChatMcpResources): MentionWhere {
  return { cwd: root, repoRoot: root, resources };
}

/** An empty git repo at `root`: an empty template dir, so no system template is read. */
async function initRepo(root: string): Promise<void> {
  const init = await _mentionExpandDeps.git(["-c", "init.templateDir=", "init", "-q"], root);
  expect(init.exitCode).toBe(0);
}

/** A text file of `lines` ten-character lines, so 90 000 characters for 9 000 of them. */
function repeatedLines(lines: number): string {
  return "abcdefghi\n".repeat(lines);
}

describe("expandChatMentions delegates the token pass to expandMcpMentions", () => {
  test("AC-12 a resource mention then a file mention resolve to two attached records in typed order", async () => {
    await withTempDir(async (root) => {
      await initRepo(root);
      await Bun.write(join(root, "README.md"), "readme\n");
      const result = await expandChatMentions("@docs:mem://a @README.md", where(root, resourceStub("r")));
      expect(result.records).toEqual([
        { path: "docs:mem://a", status: "attached", note: "1 lines", body: "r" },
        { path: "README.md", status: "attached", note: "1 lines", body: "readme\n" },
      ]);
    });
  });

  test("AC-13 the total cap is shared by the file hook and the resource branch", async () => {
    await withTempDir(async (root) => {
      await initRepo(root);
      // 4 x 90 000 = 360 000 characters of the 400 000-character message total.
      for (const name of ["a", "b", "c", "d"]) await Bun.write(join(root, `${name}.txt`), repeatedLines(9_000));
      const resources = resourceStub("x".repeat(50_000));
      const result = await expandChatMentions("@a.txt @b.txt @c.txt @d.txt @docs:mem://a", where(root, resources));
      expect(result.records.map((record) => record.status)).toEqual([
        "attached",
        "attached",
        "attached",
        "attached",
        "path-only",
      ]);
      // The fifth record is the RESOURCE one: the files already spent the cap the resource is held to.
      expect(result.records.at(-1)).toEqual({
        path: "docs:mem://a",
        status: "path-only",
        note: "path only: message too large",
        body: "",
      });
    });
  });
});
