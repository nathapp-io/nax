/**
 * host-memory-compact-provider.test.ts — the `nax-memory-compact` provider the parent chat holds.
 *
 * One tool, `compact`, and one rule: the agent may only ask for a compaction the person has
 * agreed to, so the tool always goes through the card and never through an approval already
 * given. Each case pins one half of that contract — the call it makes, the answer it gives, and
 * the two input shapes it refuses before anything runs.
 *
 * The compaction itself is a recording stub, not the factory: the tool's job is the input it
 * hands `compactMemory` and the result it shapes from the report, so a case can assert exactly
 * what would otherwise be buried inside the factory's own busy guard and card.
 *
 * The refused shapes are the two a schema cannot stop: a number (a model id is a string) and a
 * blank one. Both are answered, never thrown — a tool that throws costs the turn, and the model
 * can correct itself from the line.
 */
import { describe, expect, test } from "bun:test";
import type { ProviderTool, ToolRunContext } from "@nathapp/nax-agent";
import { resolveProviderTools } from "@nathapp/nax-agent";
import { assertDefined, makeFakeMemoryHost, makeLogger, makeNaxConfig } from "@test/helpers";
import type { ChatCompactInput, ChatCompactReport } from "@/chat/chat-host-types";
import {
  chatHostCompact,
  createHostMemoryCompact,
  createMemoryCompactProvider,
  type HostMemoryCompactInput,
} from "@/chat/host-memory-compact";
import { buildMemoryCompactToolInstructions } from "@/prompts";

/** What a compaction that changed the mirror reports, in `nax memory compact`'s own words. */
const APPLIED_LINE =
  "Compacted memory: retired 2, merged 3 into 1 (85% -> 41%). Undo: nax memory undo 20261125T101500Z-3fa2c1";

const APPLIED: ChatCompactReport = { kind: "applied", line: APPLIED_LINE };

/** The answer a card the person cancelled gives: a normal outcome, not a tool failure. */
const DECLINED: ChatCompactReport = {
  kind: "declined",
  line: "[memory] the user declined the compaction; do not offer it again in this conversation unless the user asks",
};

/** The one report the model is told to stop retrying: the compaction threw. */
const FAILED: ChatCompactReport = { kind: "not-applied", line: "[memory] compaction failed: boom" };

/** What the tool answers when the model names a model it cannot use. */
const MODEL_REFUSAL = "[memory] compact: model must be a non-empty string";

/** A compaction to hand the provider, and the inputs it was called with. */
interface Recording {
  readonly compact: (input: ChatCompactInput) => Promise<ChatCompactReport>;
  /** Every input the provider's tool handed the compaction, in order. */
  readonly calls: ChatCompactInput[];
}

function recorder(report: ChatCompactReport): Recording {
  const calls: ChatCompactInput[] = [];
  return {
    calls,
    compact: async (input) => {
      calls.push(input);
      return report;
    },
  };
}

/** The one tool the provider offers, so every case below drives the real schema'd entry. */
async function compactTool(recording: Recording): Promise<ProviderTool> {
  const tool = (await createMemoryCompactProvider(recording.compact).tools("/repo")).find(
    (entry) => entry.localName === "compact",
  );
  assertDefined(tool, "the compact tool");
  return tool;
}

/** The tool's run context: only the turn's signal matters to this tool. */
function context(signal?: AbortSignal): ToolRunContext {
  return {
    root: "/repo",
    resolvedPaths: [],
    maxBytes: 1_000_000,
    maxFileBytes: 1_000_000,
    ...(signal === undefined ? {} : { signal }),
  };
}

/** The factory input a provider needs: a host that can compact, and no card ever shown. */
function factoryInput(): HostMemoryCompactInput {
  const never = async (): Promise<never> => {
    throw new Error("the provider is built, nothing is compacted");
  };
  return {
    config: makeNaxConfig({ name: "nax-provider-test" }),
    repoRoot: "/repo/nax-provider-test",
    memory: {
      ...makeFakeMemoryHost("the provider test reads no memory"),
      compactionCandidates: never,
      applyCompaction: never,
    },
    asks: { requestHostChoice: async () => "cancel" },
    currentModel: () => "acp:claude/opus",
    sessionId: () => "session-1",
    logger: makeLogger(),
  };
}

describe("createMemoryCompactProvider", () => {
  test("is the nax-memory-compact provider, one compact tool", async () => {
    const provider = createMemoryCompactProvider(recorder(APPLIED).compact);

    expect(provider.id).toBe("nax-memory-compact");
    expect(provider.kind).toBe("static");
    expect((await provider.tools("/repo")).map((tool) => tool.localName)).toEqual(["compact"]);
  });

  // The stages matter as much as the tools: a chat resolves providers at `chat` on ACP and at
  // `session` on the native backend, so a provider attached at one stage only is missing on the
  // other half of the chats nax opens — and `run` must never get it at all.
  test.each(["chat", "session"])("attaches at the %s stage a chat session resolves at", async (stage) => {
    const provider = createMemoryCompactProvider(recorder(APPLIED).compact);

    const resolved = await resolveProviderTools([provider], stage, "/repo");

    expect(resolved.tools.map((tool) => tool.name)).toEqual(["nax-memory-compact__compact"]);
    expect(resolved.skipped).toEqual([]);
  });

  test("a nax run session's stage never attaches the compact tool", async () => {
    const provider = createMemoryCompactProvider(recorder(APPLIED).compact);

    const resolved = await resolveProviderTools([provider], "run", "/repo");

    expect(resolved.tools).toEqual([]);
    expect(resolved.skipped[0]?.reason).toBe("stage-mismatch");
  });

  // AC-1
  test("AC-1 a call with no input compacts on the card approval and the tool call's signal", async () => {
    const recording = recorder(APPLIED);
    const signal = new AbortController().signal;

    await (await compactTool(recording)).run({}, context(signal));

    expect(recording.calls).toHaveLength(1);
    expect(recording.calls[0]?.approval).toBe("card");
    expect(recording.calls[0]?.signal).toBe(signal);
  });

  // AC-1's other half: a call that names nothing passes no model, so the session's own model runs.
  test("a call with no model passes no model to the compaction", async () => {
    const recording = recorder(APPLIED);

    await (await compactTool(recording)).run({}, context());

    expect("model" in (recording.calls[0] ?? {})).toBe(false);
  });

  // The seam US-006's `/memory compact [model]` needs: a named model is handed on as written.
  test("a call naming a model hands that model to the compaction", async () => {
    const recording = recorder(APPLIED);

    await (await compactTool(recording)).run({ model: "openrouter/deepseek-v4" }, context());

    expect(recording.calls[0]?.model).toBe("openrouter/deepseek-v4");
  });

  // AC-2
  test("AC-2 the tool answers with the report's line as its content", async () => {
    const recording = recorder(APPLIED);

    const result = await (await compactTool(recording)).run({}, context());

    expect(result.content).toBe(APPLIED_LINE);
  });

  // AC-3
  test("AC-3 a compaction that failed answers isError true", async () => {
    const recording = recorder(FAILED);

    const result = await (await compactTool(recording)).run({}, context());

    expect(result.isError).toBe(true);
    expect(result.content).toBe(FAILED.line);
  });

  // AC-4
  test("AC-4 a declined compaction answers isError false", async () => {
    const recording = recorder(DECLINED);

    const result = await (await compactTool(recording)).run({}, context());

    expect(result.isError).toBe(false);
    expect(result.content).toBe(DECLINED.line);
  });

  // AC-3's boundary: only the thrown compaction is an error — a "did not apply" is not.
  test("a compaction that did not apply answers isError false", async () => {
    const recording = recorder({ kind: "not-applied", line: "[memory] compaction did not apply: unparseable" });

    const result = await (await compactTool(recording)).run({}, context());

    expect(result.isError).toBe(false);
  });

  // AC-5
  test("AC-5 a non-string model is refused with the model line", async () => {
    const recording = recorder(APPLIED);

    const result = await (await compactTool(recording)).run({ model: 7 }, context());

    expect(result).toEqual({ isError: true, content: MODEL_REFUSAL });
  });

  // AC-6
  test("AC-6 a non-string model never compacts", async () => {
    const recording = recorder(APPLIED);

    await (await compactTool(recording)).run({ model: 7 }, context());

    expect(recording.calls).toEqual([]);
  });

  // AC-7
  test("AC-7 a whitespace-only model is refused with the model line", async () => {
    const recording = recorder(APPLIED);

    const result = await (await compactTool(recording)).run({ model: "  " }, context());

    expect(result).toEqual({ isError: true, content: MODEL_REFUSAL });
  });

  // AC-8
  test("AC-8 a whitespace-only model never compacts", async () => {
    const recording = recorder(APPLIED);

    await (await compactTool(recording)).run({ model: "  " }, context());

    expect(recording.calls).toEqual([]);
  });

  // The schema the model reads says what the checks enforce: `model` is a non-empty string.
  test("the tool's schema advertises the model as a non-empty string", async () => {
    const schema = (await compactTool(recorder(APPLIED))).inputSchema as {
      readonly properties?: { readonly model?: { readonly type?: string; readonly minLength?: number } };
    };

    expect(schema.properties?.model).toMatchObject({ type: "string", minLength: 1 });
  });

  // #3150: the agent filled `model` from config though the user named none. The rule sits on
  // the tool and on the field, where a model reads it while filling the arguments.
  test("the tool and its model field say an omitted model compacts on the conversation's model", async () => {
    const tool = await compactTool(recorder(APPLIED));
    const schema = tool.inputSchema as {
      readonly properties?: { readonly model?: { readonly description?: string } };
    };

    expect(tool.description).toContain("conversation's own model");
    expect(schema.properties?.model?.description).toContain("Only when the user named a model");
    expect(schema.properties?.model?.description).toContain("memory.compact.model");
  });

  // AC-9
  test("AC-9 the factory's provider answers with buildMemoryCompactToolInstructions' text", async () => {
    const provider = createHostMemoryCompact(factoryInput()).provider;

    const instructions = await provider.instructions?.("/repo");

    expect(instructions).toBe(buildMemoryCompactToolInstructions());
  });

  // The provider the host composes is the same one, over the factory's own compaction.
  test("the factory's provider offers the compact tool", async () => {
    const provider = createHostMemoryCompact(factoryInput()).provider;

    expect(provider.id).toBe("nax-memory-compact");
    expect((await provider.tools("/repo")).map((tool) => tool.localName)).toEqual(["compact"]);
  });
});

describe("buildMemoryCompactToolInstructions", () => {
  // AC-10
  test("AC-10 names the wire tool and says it must not be called unless the user agreed here", () => {
    const text = buildMemoryCompactToolInstructions();

    expect(text).toContain("nax-memory-compact__compact");
    expect(text.toLowerCase()).toContain("must not be called unless the user agreed");
  });

  test("AC-10's neighbours: tells the agent why to explain first, that a card is shown, and to name a model only when the user did", () => {
    const text = buildMemoryCompactToolInstructions().toLowerCase();

    expect(text).toContain("tell the user");
    expect(text).toContain("approval card");
    expect(text).toContain("name a model only");
  });
});

describe("chatHostCompact", () => {
  test("a chat without a memory host gets no compaction factory", () => {
    const deps = { config: makeNaxConfig(), repoRoot: "/repo", logger: makeLogger() };
    const asks = { requestHostChoice: async () => "cancel" };

    expect(chatHostCompact({ deps, asks, handle: () => undefined })).toBeUndefined();
  });
});
