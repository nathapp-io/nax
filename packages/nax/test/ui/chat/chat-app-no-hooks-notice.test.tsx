/**
 * US-006 — the startup screen has no hooks notice.
 *
 * The message moved into `/plugins` (US-005), so the screen a person starts with no longer
 * says anything about declared hooks. Every test here mounts the real screen over a real host
 * (`createChatHost`) whose catalog holds two Claude-project packages, and reads the frame back
 * the way a terminal shows it: the rows a hooks-declaring catalog draws are the rows a catalog
 * with no hooks draws, and what survives a resume is the interrupted-turn notice.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { SessionMeta } from "@nathapp/nax-agent";
import { makeLogger, makeNaxConfig, mountChatPicker as mount } from "@test/helpers";
import { cleanup } from "ink-testing-library";
import { type ChatHost, createChatHost, createChatStorage } from "@/chat";
import { buildResourceCatalog, type ResourcePackage } from "@/resources";

/** The wording that must appear in no startup row. */
const HOOKS_TEXT = "not executed by nax";
/** The welcome banner's summary row: what a fresh session has to work with. */
const WELCOME = "skills 0 · commands 0";
/** What a resume of a session whose last turn was interrupted draws. */
const INTERRUPTED = "The last turn was interrupted. Send a message to continue it.";
const ORIGIN = { kind: "claude-project" } as const;

const hosts: ChatHost[] = [];

afterEach(async () => {
  cleanup();
  await Promise.all(hosts.splice(0).map((host) => host.close()));
});

/** One Claude-project package, declaring `hookCount` hook files under the same origin. */
function makePackage(id: string, hookCount: number): ResourcePackage {
  return {
    id,
    origin: ORIGIN,
    root: `/${id}`,
    skills: [],
    commands: [],
    agents: [],
    mcpServers: [],
    diagnostics: [],
    hooks: Array.from({ length: hookCount }, (_, index) => ({
      kind: "hooks" as const,
      origin: ORIGIN,
      path: `/${id}/hooks-${index}.json`,
      events: ["Start", "Stop"],
    })),
  };
}

function sessionMeta(): SessionMeta {
  return {
    schemaVersion: 1,
    sessionId: "abcdefgh-1234",
    cwd: "/repo",
    mode: "ask",
    model: "test-model",
    bashApproval: "gated",
    title: null,
    createdAt: "now",
    updatedAt: null,
    costUsd: 0,
  };
}

/** A real host over `packages`, whose opened session's last turn was interrupted. */
function makeHost(packages: readonly ResourcePackage[]): ChatHost {
  const meta = sessionMeta();
  const host = createChatHost({
    config: makeNaxConfig(),
    cwd: "/repo",
    repoRoot: "/repo",
    chain: null,
    now: () => new Date(),
    logger: makeLogger(),
    storage: createChatStorage({ pid: process.pid, now: () => new Date(), logger: makeLogger() }),
    resources: {
      catalog: buildResourceCatalog(packages),
      toolProviders: [],
      pluginHandlers: [],
      naxPlugins: [],
      teardown: async () => {},
    },
    open: async () => ({
      meta,
      release: async () => {},
      session: {
        id: meta.sessionId,
        backend: { kind: "native", capabilities: {} },
        async *send() {},
        answer: () => "unknown",
        cancel() {},
        close: async () => {},
        lastTurn: { status: "interrupted", turnId: "t1" },
      },
    }),
  });
  hosts.push(host);
  return host;
}

/** Start the host, then mount the screen over it: the state a person's first frame reads. */
async function startAndMount(packages: readonly ResourcePackage[]) {
  const host = makeHost(packages);
  await host.start({ mode: "guarded", model: "test-model" });
  const ui = mount({ host });
  await ui.settle();
  return ui;
}

/** The rows a hooks-declaring catalog draws, read off the mounted frame and then unmounted. */
async function rowsOf(packages: readonly ResourcePackage[]): Promise<string[]> {
  const ui = await startAndMount(packages);
  const rows = ui.rows();
  ui.ui.unmount();
  return rows;
}

describe("the startup screen over a hooks-declaring catalog", () => {
  test("AC-1 draws the same rows as a catalog with no hooks: the welcome rows and no notice row", async () => {
    const withHooks = await rowsOf([makePackage("one", 2), makePackage("two", 1)]);
    const withoutHooks = await rowsOf([makePackage("one", 0), makePackage("two", 0)]);
    // The catalog is not empty and its counts reach the banner, so the comparison is of a
    // drawn screen rather than of two frames that failed to render.
    expect(withHooks.join("\n")).toContain(WELCOME);
    expect(withHooks.join("\n")).toContain("nax chat");
    expect(withHooks).toEqual(withoutHooks);
    expect(withHooks.filter((row) => row.includes(HOOKS_TEXT))).toEqual([]);
  });

  test("AC-2 draws the interrupted-turn notice after /resume other", async () => {
    const ui = await startAndMount([makePackage("one", 2), makePackage("two", 1)]);
    expect(ui.rows().join("\n")).not.toContain(INTERRUPTED);
    await ui.submit("/resume other");
    const frame = ui.rows().join("\n");
    expect(frame.split(INTERRUPTED)).toHaveLength(2);
  });

  test("AC-3 holds no row mentioning not executed by nax after that resume", async () => {
    const ui = await startAndMount([makePackage("one", 2), makePackage("two", 1)]);
    await ui.submit("/resume other");
    const rows = ui.rows();
    // The frame is the post-resume one: its notice row is drawn, so the absence below is
    // asserted of a screen that rendered rather than of one that never did.
    expect(rows.join("\n")).toContain(INTERRUPTED);
    expect(rows.filter((row) => row.includes(HOOKS_TEXT))).toEqual([]);
  });
});
