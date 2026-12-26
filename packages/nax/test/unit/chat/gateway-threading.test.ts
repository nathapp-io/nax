import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { join } from "node:path";
import {
  type AgentSession,
  type CommandShadow,
  createMemoryTranscriptStore,
  createSessionStorage,
  type SessionBackend,
} from "@nathapp/nax-agent";
import { cleanupTempDir, makeLogger, makeNaxConfig, makePRD, makeStory, makeTempDir } from "@test/helpers";
import { _openChatSessionDeps, openChatSession } from "@/chat/open-chat-session";
import { _subagentSessionDeps, runSubagent } from "@/chat/subagent-session";
import { _dispatchAskDeps, buildDispatchAskWiring } from "@/interaction/dispatch-ask";
import { classifyPendingStories } from "@/routing/classifier";
import { _storyClassifierDeps } from "@/routing/classifier/client";

const gateway = { url: "https://gw.example.com", keyEnv: "EXAMPLE_GATEWAY_KEY" };
const withGateway = () => makeNaxConfig({ agent: { native: { gateway } } });
const backend: SessionBackend = {
  kind: "native",
  async open() {
    throw new Error("unused");
  },
};
const shadow: CommandShadow = { observe: () => {}, settle: () => {}, drain: async () => {} };
const session: AgentSession = {
  id: "s",
  backend: { kind: "native", capabilities: {} },
  lastTurn: undefined,
  async *send() {},
  answer: () => "unknown",
  cancel() {},
  async close() {},
};

let dir: string;
beforeEach(() => {
  dir = makeTempDir("gw-thread-");
});
afterEach(() => {
  mock.restore();
  cleanupTempDir(dir);
});

async function openChat(config = withGateway()) {
  const nativeBackend = mock((_o: Parameters<typeof _openChatSessionDeps.nativeBackend>[0]) => backend);
  const buildCommandShadow = mock((_o: Parameters<typeof _openChatSessionDeps.buildCommandShadow>[0]) => shadow);
  const storage = createSessionStorage({ dir, pid: process.pid, now: () => new Date(0), logger: makeLogger() });
  const deps = {
    ..._openChatSessionDeps,
    nativeBackend,
    buildCommandShadow,
    createAgentSession: mock(async () => session),
    createFileTranscriptStore: () => createMemoryTranscriptStore(),
  };
  const handle = await openChatSession(
    { storage, cwd: join(dir, "w"), repoRoot: dir, model: "anthropic/x", loopHandlers: [], config },
    deps,
  );
  await handle.release();
  return { nativeBackend, buildCommandShadow };
}

describe("gateway threading", () => {
  test("AC-1 chat session passes gateway to nativeBackend", async () => {
    const { nativeBackend } = await openChat();
    expect(nativeBackend.mock.calls[0]?.[0].gateway).toEqual(gateway);
  });

  test("AC-3 guarded chat session passes gateway to buildCommandShadow", async () => {
    const { buildCommandShadow } = await openChat();
    expect(buildCommandShadow.mock.calls[0]?.[0].gateway).toEqual(gateway);
  });

  test("AC-6 no gateway: no gateway property on backend or shadow options", async () => {
    const { nativeBackend, buildCommandShadow } = await openChat(makeNaxConfig());
    expect(nativeBackend.mock.calls[0]?.[0]).not.toHaveProperty("gateway");
    expect(buildCommandShadow.mock.calls[0]?.[0]).not.toHaveProperty("gateway");
  });

  test("AC-2 chat subagent passes gateway to nativeBackend", async () => {
    const nativeBackend = mock((_o: Parameters<typeof _subagentSessionDeps.nativeBackend>[0]) => backend);
    const deps = {
      ..._subagentSessionDeps,
      nativeBackend,
      createAgentSession: mock(async () => session),
      createMemoryTranscriptStore: () => createMemoryTranscriptStore(),
      resolveRuleSet: mock(async () => ({
        rules: [],
        repoRulesTotal: 0,
        repoRulesMatchedPaths: 0,
        packageRulesCount: 0,
      })),
    };
    await runSubagent(
      {
        agent: {
          kind: "agent",
          name: "r",
          qualifiedName: "r",
          description: "d",
          prompt: "p",
          path: "/r.md",
          origin: { kind: "claude-project" },
        },
        task: "t",
        mode: "guarded",
        model: "anthropic/x",
        toolProviders: [],
        loopHandlers: [],
        cwd: "/repo",
        repoRoot: "/repo",
        config: withGateway(),
        parentSessionId: "c",
        onEvent: () => {},
      },
      deps,
    ).catch(() => undefined);
    expect(nativeBackend.mock.calls[0]?.[0].gateway).toEqual(gateway);
  });

  test("AC-4 buildDispatchAskWiring passes gateway to buildCommandShadow", async () => {
    const buildCommandShadow = mock((_o: Parameters<typeof _dispatchAskDeps.buildCommandShadow>[0]) => shadow);
    await buildDispatchAskWiring(
      {
        config: withGateway(),
        interaction: undefined,
        outputDir: dir,
        runId: "r",
        repoRoot: "/repo",
        projectRoot: "/repo",
        featureName: "f",
        stageModes: ["gated"],
      },
      { ..._dispatchAskDeps, stdinIsTTY: () => true, buildCommandShadow },
    );
    expect(buildCommandShadow.mock.calls[0]?.[0].gateway).toEqual(gateway);
  });

  test("AC-5 classifyPendingStories creates its classifier with the gateway", async () => {
    const createClassify = mock((_o: Parameters<typeof _storyClassifierDeps.createClassify>[0]): never => {
      throw new Error("stop");
    });
    const saved = _storyClassifierDeps.createClassify;
    _storyClassifierDeps.createClassify = createClassify;
    try {
      const config = makeNaxConfig({
        agent: { native: { gateway } },
        routing: { classifier: { mode: "shadow", model: "p/m", timeoutMs: 1000 } },
      });
      const prd = makePRD({ userStories: [makeStory({ id: "US-1" })] });
      await classifyPendingStories(prd, prd.userStories, config).catch(() => undefined);
    } finally {
      _storyClassifierDeps.createClassify = saved;
    }
    expect(createClassify.mock.calls[0]?.[0].gateway).toEqual(gateway);
  });
});
