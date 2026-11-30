/**
 * run-memory-close.test.ts — what a run's memory says about its saves at close.
 *
 * `run-memory.test.ts` covers the composition, the counting view the tools write through and
 * the close lifecycle. This file is the report those counts feed: how many saves the mirror
 * took — `Memory: <saved> saved (<pending> pending)` — and, when the index is at its cap, how
 * full it is. The fill line is an instruction for the person: `nax run` never compacts
 * anything, so the close names the command and nothing else.
 *
 * No save is refused for being full any more, so there is no refusal count and no refusal
 * line. A host that still throws `MEMORY_FULL` is a host whose save did not land — the counts
 * say so by not moving, and the close says nothing about it. AC-10 pins that: the phrase the
 * former refusal line was built from must never appear in a log.
 *
 * Split from the sibling file by concern: that one is already at its size target, and the
 * close report is a describe block of its own.
 *
 * Everything runs through `_runMemoryDeps` (restored after each case) over a real host composed
 * on this case's temp mirror, with only the method a case is about replaced — so what is
 * counted is what a session's `nax-memory__save` did.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type {
  MemoryNoteStatus,
  MemorySaveResult,
  MemorySyncResult,
  ProviderTool,
  ToolResult,
} from "@nathapp/nax-agent";
import {
  assertDefined,
  cleanupTempDir,
  type LogCall,
  type MockLogger,
  makeLogger,
  makeNaxConfig,
  makeTempDir,
} from "@test/helpers";
import type { NaxConfig } from "@/config";
import { NaxError } from "@/errors";
import {
  _runMemoryDeps,
  type CreateMemoryHostInput,
  createMemoryHost,
  createRunMemory,
  type MemoryHost,
  RUN_MEMORY_SOURCE,
  type RunMemory,
} from "@/memory";

/** A sync that held the lock and moved nothing: what a quiet run reports. */
const SYNCED: MemorySyncResult = { outcome: "synced", pushed: 0, rejected: 0, pulled: 0, skipped: 0 };

/** The run context a tool is handed; the memory tools read the host, not the root. */
const RUN_CONTEXT = { root: "/workspace", resolvedPaths: [], maxBytes: 300_000, maxFileBytes: 300_000 };

/** The note the save cases hand the tool, as the model writes it: no scope, so `project`. */
const REPLAY_BUDGET_INPUT = { slug: "replay-budget", type: "project", description: "replay budget", body: "2048 MiB" };

/** The project every line of this file names, so the run line can be spelled out in full. */
const PROJECT = "acme";

/**
 * A legal byte cap, so a text of known length has a fill a reader can name:
 * 900 bytes of a 1000-byte cap is 90% full, above the default 0.8 threshold.
 */
const INDEX_BYTES = 1000;

/** An index at 90% of its byte cap: above the threshold, so nearly full. */
const NEARLY_FULL = { text: "x".repeat(900), omitted: 0 };

/** An index at 10% of its byte cap with nothing omitted: room to spare. */
const ROOMY = { text: "x".repeat(100), omitted: 0 };

/** The percentage the nearly-full fixture works out to, as the run line prints it. */
const NEARLY_FULL_PERCENT = 90;

/** The counts line a run that saved nothing logs. */
const COUNT_LINE = "Memory: 0 saved (0 pending)";

/** The counts line a run that landed one save logs. */
const ONE_SAVED_LINE = "Memory: 1 saved (0 pending)";

/**
 * The phrase the removed refusal line was built from.
 *
 * The close must never log it: a save that cannot land is already visible as a count that did
 * not move, and a line naming a refusal would tell the person to compact a mirror that has
 * nothing to do with it.
 */
const REFUSAL_PROSE = "saves refused";

/** The line a run whose index is nearly full logs. */
const NEARLY_FULL_LINE = `Memory for ${PROJECT} is ${NEARLY_FULL_PERCENT}% full; run nax memory compact.`;

/** The config every case composes over: a named project with a cap a test can compute from. */
function namedConfig(): NaxConfig {
  return makeNaxConfig({ name: PROJECT, memory: { indexBytes: INDEX_BYTES } });
}

/**
 * The code nax used to refuse a save with when the index had no room.
 *
 * It is a regression fixture, not a behaviour: no `failure()` branch maps it and no host the
 * run composes can raise it, so what these cases pin is that such a host is treated as any
 * other failing one.
 */
function indexFullRefusal(): NaxError {
  return new NaxError("memory index is full: a new note would drop entries from the index", "MEMORY_FULL", {
    stage: "memory",
    scope: "project",
    slug: "replay-budget",
  });
}

describe("a run memory's close report", () => {
  let globalDir: string;
  let repoRoot: string;
  let logger: MockLogger;
  let savedGlobalEnv: string | undefined;
  let originalDeps: typeof _runMemoryDeps;
  /** How many times a case's host was released. */
  let releases: number;

  /**
   * The real host over this case's temp mirror, with whatever the case replaces.
   *
   * Only the method a case is about is swapped; every other read still goes to the
   * store the composition built, so the object handed back is a host, not a stub
   * standing in for one. `close` is counted by default, so "releases the host" is
   * something every case can assert without replacing it twice.
   */
  async function openHost(config: NaxConfig, overrides: Partial<MemoryHost> = {}): Promise<MemoryHost> {
    const created = await createMemoryHost({ config, repoRoot, source: RUN_MEMORY_SOURCE, logger });
    assertDefined(created, "the memory host");
    return {
      ...created,
      close: async () => {
        releases += 1;
      },
      ...overrides,
    };
  }

  /** Serve `host` from the composition seam, and answer the opens it recorded. */
  function serve(host: MemoryHost | null): CreateMemoryHostInput[] {
    const calls: CreateMemoryHostInput[] = [];
    _runMemoryDeps.createMemoryHost = async (input) => {
      calls.push(input);
      return host;
    };
    return calls;
  }

  /** The run memory for this case, composed over `overrides` on a real host. */
  async function runMemory(overrides: Partial<MemoryHost> = {}, config = namedConfig()): Promise<RunMemory> {
    serve(await openHost(config, overrides));
    const created = await createRunMemory({ config, repoRoot, logger });
    assertDefined(created, "the run memory");
    return created;
  }

  /** Every call of one level this case's logger has been given, in order. */
  function callsAt(level: LogCall["level"]): readonly LogCall[] {
    return logger.calls.filter((call) => call.level === level);
  }

  /** Every `info` this case's logger has been given, in order. */
  function infos(): readonly LogCall[] {
    return callsAt("info");
  }

  /** Every `warn` this case's logger has been given, in order. */
  function warns(): readonly LogCall[] {
    return callsAt("warn");
  }

  /** The messages of one level, in order: what "which lines, in which order" is asserted on. */
  function messagesAt(level: LogCall["level"]): readonly string[] {
    return callsAt(level).map((call) => call.message);
  }

  /** The host's answer to one save: a complete result, of which the ACs name the status. */
  function saveResult(slug: string, status: MemoryNoteStatus): MemorySaveResult {
    return { slug, status, delivered: true };
  }

  /** One of the run memory's own tools, run as a run-stage session runs it. */
  async function runTool(memory: RunMemory, name: string, input: Record<string, unknown>): Promise<ToolResult> {
    const tool = (await memory.provider.tools(repoRoot)).find(
      (candidate: ProviderTool) => candidate.localName === name,
    );
    assertDefined(tool, `the ${name} tool`);
    return tool.run(input, RUN_CONTEXT);
  }

  /** One save made through the run's own tool. */
  async function save(memory: RunMemory): Promise<ToolResult> {
    return await runTool(memory, "save", REPLAY_BUDGET_INPUT);
  }

  beforeEach(() => {
    globalDir = makeTempDir("nax-run-memory-close-global-");
    repoRoot = makeTempDir("nax-run-memory-close-repo-");
    logger = makeLogger();
    releases = 0;
    savedGlobalEnv = process.env.NAX_GLOBAL_CONFIG_DIR;
    process.env.NAX_GLOBAL_CONFIG_DIR = globalDir;
    originalDeps = { ..._runMemoryDeps };
  });

  afterEach(() => {
    _runMemoryDeps.createMemoryHost = originalDeps.createMemoryHost;
    if (savedGlobalEnv === undefined) {
      delete process.env.NAX_GLOBAL_CONFIG_DIR;
    } else {
      process.env.NAX_GLOBAL_CONFIG_DIR = savedGlobalEnv;
    }
    cleanupTempDir(globalDir);
    cleanupTempDir(repoRoot);
  });

  describe("a save the host failed", () => {
    // The counting view must not turn a throw into an answer of its own: the tool still
    // hears about it, and the counts stay where they were rather than recording a save.
    test("reaches the tool as an error, and counts nothing", async () => {
      const memory = await runMemory({
        save: async () => {
          throw indexFullRefusal();
        },
      });

      const result = await save(memory);

      expect({ isError: result.isError, counts: memory.summary() }).toEqual({
        isError: true,
        counts: { saved: 0, pending: 0 },
      });
    });

    // AC-10 of the story that removed the guard: a save that cannot land is a count that did
    // not move. The close used to spend a line on it ("N saves refused (index full)"), and
    // that line told the person to compact — which is exactly what a full-ish index must not
    // provoke in a run. The whole message list is asserted, so a refused line logged with any
    // count fails here as well as the prose filter.
    test("AC-10 logs no line containing `saves refused` for that save", async () => {
      const memory = await runMemory({
        sync: async () => SYNCED,
        renderIndex: async () => ROOMY,
        save: async () => {
          throw indexFullRefusal();
        },
      });
      await save(memory);

      await memory.close();

      expect({
        refusedProse: messagesAt("info").filter((message) => message.includes(REFUSAL_PROSE)),
        messages: messagesAt("info"),
        warns: warns(),
      }).toEqual({ refusedProse: [], messages: [COUNT_LINE], warns: [] });
    });
  });

  describe("close", () => {
    // AC-9: the counts line names what the run took, in the one wording every memory surface
    // uses. The logged fields carry the same two numbers, so a line and its data agree.
    test("AC-9 logs the counts line for one landed save", async () => {
      const memory = await runMemory({
        sync: async () => SYNCED,
        renderIndex: async () => ROOMY,
        save: async (write) => saveResult(write.slug, "active"),
      });
      await save(memory);

      await memory.close();

      expect(infos()).toContainEqual({
        level: "info",
        stage: "run",
        message: ONE_SAVED_LINE,
        data: { storyId: "_run", saved: 1, pending: 0 },
      });
    });

    // The counts line is unconditional and nothing else is: a quiet run's close is one line,
    // after one read of the index. A close that logged anything else would fail the list here.
    test("logs the counts line alone for a run that saved nothing", async () => {
      let renders = 0;
      const memory = await runMemory({
        sync: async () => SYNCED,
        renderIndex: async () => {
          renders += 1;
          return ROOMY;
        },
      });

      await memory.close();

      expect({ renders, messages: messagesAt("info"), warns: warns() }).toEqual({
        renders: 1,
        messages: [COUNT_LINE],
        warns: [],
      });
    });

    // AC-11: `nax run` never compacts, so a nearly-full index is the person's problem and the
    // line names the command for them. Unchanged by the removal of the refusal line.
    test("AC-11 logs how full memory is when the index is nearly full", async () => {
      const memory = await runMemory({ sync: async () => SYNCED, renderIndex: async () => NEARLY_FULL });

      await memory.close();

      expect(infos()).toContainEqual({
        level: "info",
        stage: "run",
        message: NEARLY_FULL_LINE,
        data: { storyId: "_run", percent: NEARLY_FULL_PERCENT },
      });
    });

    // The other side of the same condition: the close reads the index once and finds room,
    // so nothing about the fill is said — a run with space must not be told to compact.
    test("logs no fill line when the index has room", async () => {
      let renders = 0;
      const memory = await runMemory({
        sync: async () => SYNCED,
        renderIndex: async () => {
          renders += 1;
          return ROOMY;
        },
      });

      await memory.close();

      expect({ renders, messages: messagesAt("info") }).toEqual({ renders: 1, messages: [COUNT_LINE] });
    });

    test("logs the counts and the fill in order, then releases the host", async () => {
      const loggedBeforeRelease: string[][] = [];
      const memory = await runMemory({
        sync: async () => SYNCED,
        renderIndex: async () => NEARLY_FULL,
        save: async (write) => saveResult(write.slug, "active"),
        close: async () => {
          releases += 1;
          loggedBeforeRelease.push([...messagesAt("info")]);
        },
      });
      await save(memory);

      await memory.close();

      expect({ messages: messagesAt("info"), loggedBeforeRelease, releases }).toEqual({
        messages: [ONE_SAVED_LINE, NEARLY_FULL_LINE],
        loggedBeforeRelease: [[ONE_SAVED_LINE, NEARLY_FULL_LINE]],
        releases: 1,
      });
    });

    test("logs no fill line and one warning when the close-time render throws", async () => {
      const memory = await runMemory({
        sync: async () => SYNCED,
        renderIndex: async () => {
          throw new Error("bad index");
        },
      });

      await memory.close();

      expect({ messages: messagesAt("info"), warns: warns() }).toEqual({
        messages: [COUNT_LINE],
        warns: [
          {
            level: "warn",
            stage: "run",
            message: "memory index unavailable",
            data: { storyId: "_run", error: "bad index" },
          },
        ],
      });
    });

    test("releases the host when the close-time render throws", async () => {
      const memory = await runMemory({
        sync: async () => SYNCED,
        renderIndex: async () => {
          throw new Error("bad index");
        },
      });

      await memory.close();

      expect({ releases, warnings: warns().length }).toEqual({ releases: 1, warnings: 1 });
    });

    test("never compacts the memory, even with a nearly-full index", async () => {
      let compactions = 0;
      const memory = await runMemory({
        sync: async () => SYNCED,
        renderIndex: async () => NEARLY_FULL,
        applyCompaction: async () => {
          compactions += 1;
          throw new Error("nax run must not compact");
        },
      });

      await memory.close();

      expect({ compactions, messages: messagesAt("info") }).toEqual({
        compactions: 0,
        messages: [COUNT_LINE, NEARLY_FULL_LINE],
      });
    });

    test("two overlapping closes log one set of lines and release the host once", async () => {
      let syncs = 0;
      const memory = await runMemory({
        sync: async () => {
          syncs += 1;
          return SYNCED;
        },
        renderIndex: async () => NEARLY_FULL,
      });

      await Promise.all([memory.close(), memory.close()]);

      expect({ syncs, releases, messages: messagesAt("info") }).toEqual({
        syncs: 2,
        releases: 1,
        messages: [COUNT_LINE, NEARLY_FULL_LINE],
      });
    });
  });
});
