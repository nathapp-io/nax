/**
 * US-008 — every chat ACP call site passes nax's own ACP state directory.
 *
 * `acpStateDir()` lives in `src/config/paths` (moved out of
 * `agents/acp/open-context.ts`) so run sessions, chat sessions, subagents and
 * the ACP probe all hand the backend the same `<globalConfigDir>/acp` path.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { join } from "node:path";
import {
  type AgentSession,
  createMemoryTranscriptStore,
  type EmbedderTool,
  type OpenSessionOpts,
  type SessionBackend,
  type ToolProvider,
  type TranscriptStore,
} from "@nathapp/nax-agent";
import type { AcpBackendOptions } from "@nathapp/nax-agent-acp/client";
import { makeNaxConfig, withEnvVars } from "@test/helpers";
import { backendOptions } from "@/agents/acp/open-context";
import { _acpProbeDeps, probeAcpAgent } from "@/chat/acp/acp-probe";
import { _acpSessionDeps, acpSessionOptions } from "@/chat/acp/acp-session-options";
import { _acpSubagentDeps, acpSubagentSessionOptions } from "@/chat/acp/acp-subagent-session";
import type { ChatAcpTools } from "@/chat/acp/acp-tools";
import { acpStateDir, globalConfigDir } from "@/config/paths";
import { NaxError } from "@/errors";
import type { AgentResource } from "@/resources";

const backend: SessionBackend = {
  kind: "acp:test",
  async open() {
    throw new NaxError("unexpected backend open", "TEST_FAILURE", { stage: "test" });
  },
};

const tool: EmbedderTool = {
  name: "nax-workflow__state",
  description: "d",
  inputSchema: { type: "object", properties: {} },
  approval: "never",
  run: async () => ({ content: "ok" }),
};

const provider: ToolProvider = { id: "nax-workflow", kind: "static", stages: ["*"], tools: async () => [] };

const agentResource: AgentResource = {
  kind: "agent",
  name: "spec-reviewer",
  qualifiedName: "spec-reviewer",
  description: "Reviews specs",
  prompt: "Review the diff carefully.",
  path: "/repo/.claude/agents/spec-reviewer.md",
  origin: { kind: "claude-project" },
};

const OPTS: OpenSessionOpts = {
  agentName: "claude",
  workdir: "/repo",
  resolvedPermissions: { mode: "approve-all", bashApproval: "raw" },
  modelDef: { provider: "anthropic", model: "sonnet", env: {} },
  timeoutSeconds: 600,
};

const originals = {
  session: { ..._acpSessionDeps },
  subagent: { ..._acpSubagentDeps },
  probe: { ..._acpProbeDeps },
};

let sessionBackendMock: ReturnType<typeof mock<(options: AcpBackendOptions) => SessionBackend>>;
let subagentBackendMock: ReturnType<typeof mock<(options: AcpBackendOptions) => SessionBackend>>;
let probeBackendMock: ReturnType<typeof mock<(options: AcpBackendOptions) => SessionBackend>>;

beforeEach(() => {
  sessionBackendMock = mock((_options: AcpBackendOptions) => backend);
  subagentBackendMock = mock((_options: AcpBackendOptions) => backend);
  probeBackendMock = mock((_options: AcpBackendOptions) => backend);
  const chatAcpTools = mock(
    async (_providers: readonly ToolProvider[], _workdir: string): Promise<ChatAcpTools> => ({
      tools: [tool],
    }),
  );
  _acpSessionDeps.acpBackend = sessionBackendMock;
  _acpSessionDeps.chatAcpTools = chatAcpTools;
  _acpSubagentDeps.acpBackend = subagentBackendMock;
  _acpSubagentDeps.chatAcpTools = chatAcpTools;
  _acpProbeDeps.acpBackend = probeBackendMock;
});

afterEach(() => {
  Object.assign(_acpSessionDeps, originals.session);
  Object.assign(_acpSubagentDeps, originals.subagent);
  Object.assign(_acpProbeDeps, originals.probe);
});

describe("acpStateDir", () => {
  test("AC-1: returns join(globalConfigDir(), 'acp')", () => {
    expect(acpStateDir()).toBe(join(globalConfigDir(), "acp"));
  });

  test("AC-1: follows the global config dir override", async () => {
    await withEnvVars({ NAX_GLOBAL_CONFIG_DIR: "/state/nax-global" }, () => {
      expect(acpStateDir()).toBe("/state/nax-global/acp");
    });
  });
});

describe("acpSessionOptions stateDir", () => {
  test("AC-2: calls acpBackend once with stateDir equal to acpStateDir()", async () => {
    await acpSessionOptions({
      acp: { agent: "codex", model: "gpt-5.5", effort: "high" },
      mode: "guarded",
      sessionId: "sess-1",
      cwd: "/repo/work",
      toolProviders: [provider],
    });
    expect(sessionBackendMock).toHaveBeenCalledTimes(1);
    expect(sessionBackendMock.mock.calls[0]?.[0].stateDir).toBe(acpStateDir());
  });
});

describe("acpSubagentSessionOptions stateDir", () => {
  test("AC-3: calls acpBackend once with stateDir equal to acpStateDir()", async () => {
    const store: TranscriptStore = createMemoryTranscriptStore();
    await acpSubagentSessionOptions(
      {
        agent: agentResource,
        task: "review the spec",
        mode: "guarded",
        model: "acp:codex/gpt-6.1-terra",
        toolProviders: [provider],
        loopHandlers: [],
        cwd: "/repo/work",
        repoRoot: "/repo",
        config: makeNaxConfig(),
        parentSessionId: "chat-1",
        onEvent: () => {},
        acp: { agent: "codex" },
        profile: "review",
      },
      () => store,
    );
    expect(subagentBackendMock).toHaveBeenCalledTimes(1);
    expect(subagentBackendMock.mock.calls[0]?.[0].stateDir).toBe(acpStateDir());
  });
});

describe("probeAcpAgent stateDir", () => {
  test("AC-4: calls acpBackend once with stateDir equal to acpStateDir()", async () => {
    const session: AgentSession = {
      id: "probe",
      backend: { kind: "acp", capabilities: {} },
      lastTurn: undefined,
      async *send() {},
      answer: () => "unknown",
      cancel() {},
      close: async () => {},
    };
    _acpProbeDeps.createAgentSession = mock(
      async (_options: Parameters<typeof _acpProbeDeps.createAgentSession>[0]) => session,
    );
    _acpProbeDeps.createMemoryTranscriptStore = mock(() => createMemoryTranscriptStore());
    await probeAcpAgent({ agent: "codex", cwd: "/repo" });
    expect(probeBackendMock).toHaveBeenCalledTimes(1);
    expect(probeBackendMock.mock.calls[0]?.[0].stateDir).toBe(acpStateDir());
  });
});

describe("backendOptions stateDir", () => {
  test("AC-5: still returns stateDir equal to acpStateDir()", () => {
    expect(backendOptions("claude", OPTS).stateDir).toBe(acpStateDir());
  });
});
