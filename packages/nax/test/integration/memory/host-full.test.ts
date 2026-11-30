/**
 * host-full.test.ts — a save that takes the index past its byte cap, and the index that says so.
 *
 * Each case starts on a mirror whose index is already full: 60 notes under a 512-byte cap, so
 * the renderer is already leaving entries out. The save of a new slug is therefore the save that
 * pushes the index further over — and it is accepted. Nothing in nax refuses a save for being
 * full; what a session still gets is the index's own account of what it left out, the trailing
 * `- N more entries not shown` line.
 *
 * The same save is asserted through the four surfaces that answer for it, each on its own host:
 * the save's own promise (AC-1), the mirror's project listing (AC-2), the rendered index's
 * `omitted` count and its last line (AC-3, AC-4), and the `nax-memory__save` tool a session
 * actually calls (AC-5). No `_memoryHostDeps` method is stubbed: the save under test is the
 * real one, so what these cases pin is the host's own behaviour rather than a seam's.
 *
 * `renderIndex` is pinned against the renderer itself at the end, so that moving `readIndex`
 * out of `host.ts` stays provably behaviour-neutral.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createMemoryStore,
  type MemoryDecision,
  type MemoryNote,
  type MemoryNoteWrite,
  type MemoryStore,
  type ProviderTool,
  type RenderedMemoryIndex,
  renderMemoryIndex,
  serializeMemoryNote,
  type ToolResult,
} from "@nathapp/nax-agent";
import { assertDefined, cleanupTempDir, type MockLogger, makeLogger, makeNaxConfig, makeTempDir } from "@test/helpers";
import { createMemoryHost, createMemoryToolProvider, type MemoryHost } from "@/memory";

/** The byte cap these cases open with: the schema's floor, small enough to omit notes. */
const SMALL_INDEX_BYTES = 512;

/** How many project notes the full mirror holds: enough that the cap is reached. */
const MANY_NOTES = 60;

/** A cap nothing in these fixtures reaches: used to render one index whole. */
const ROOMY_BYTES = 262_144;

/** The run context a tool is handed; the memory tools read the host, not the root. */
const RUN_CONTEXT = { root: "/workspace", resolvedPaths: [], maxBytes: 300_000, maxFileBytes: 300_000 };

/** The new slug every case saves past the cap. */
const NEW_SLUG = "brand-new";

/** The save the tool is called with: the four fields a save cannot be made without. */
const NEW_NOTE_INPUT = { slug: NEW_SLUG, type: "project", description: "about brand-new", body: "body of brand-new" };

/** A mirror note with the given slug, and whatever else the case needs. */
function noteFor(slug: string, overrides: Partial<MemoryNote> = {}): MemoryNote {
  return {
    id: slug,
    slug,
    type: "project",
    scope: "project",
    description: `about ${slug}`,
    source: "nax-chat",
    updatedAt: "2026-11-02T08:00:00Z",
    status: "active",
    body: `body of ${slug}`,
    ...overrides,
  };
}

/** Slug order, as the host serves it. */
function bySlug(left: MemoryNote, right: MemoryNote): number {
  return left.slug < right.slug ? -1 : left.slug > right.slug ? 1 : 0;
}

/** The write a save tool would hand a host for one note. */
function writeFor(note: MemoryNote): MemoryNoteWrite {
  const { slug, type, scope, description, body } = note;
  return { slug, type, scope, description, body };
}

/** The last line of an index that left entries out: how many, and how to reach them. */
function omittedLine(omitted: number): string {
  return `- ${omitted} more entries not shown; use the memory tool to search.`;
}

describe("a save past the index cap", () => {
  let globalDir: string;
  let repoRoot: string;
  let logger: MockLogger;
  let host: MemoryHost;
  let savedGlobalEnv: string | undefined;

  /** The mirror the host reads, built from the directories it resolved. */
  function mirror(): MemoryStore {
    return createMemoryStore({ projectDir: host.dirs.projectDir, userDir: host.dirs.userDir, logger });
  }

  /** Commit one repository note under `<repoRoot>/.nax/memory`, from the note it describes. */
  function writeRepoNote(note: MemoryNote): void {
    const dir = join(repoRoot, ".nax", "memory");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${note.slug}.md`), serializeMemoryNote(note));
  }

  /**
   * Put `count` notes in the mirror in one pass, as `<notesDir>/<slug>.md` files.
   *
   * A `store.writeNote` pins the notes directory by spawning a worker process and proving
   * the pinned identity, so a bulk fixture of 60 writes would be 60 processes. The cap is
   * what these cases assert and the notes are only the input to it, so they are written
   * here through the store's own serializer and read back through the store the host builds.
   */
  function seedMirrorNotes(count: number): void {
    const notesDir = mirror().paths.notesDir;
    mkdirSync(notesDir, { recursive: true });
    for (let index = 1; index <= count; index += 1) {
      const note = noteFor(`note-${String(index).padStart(2, "0")}`);
      writeFileSync(join(notesDir, `${note.slug}.md`), serializeMemoryNote(note));
    }
  }

  /** Open the host under test, with whatever config the case needs. */
  async function openHost(config = makeNaxConfig()): Promise<void> {
    const created = await createMemoryHost({ config, repoRoot, source: "nax-chat", logger });
    assertDefined(created, "the memory host");
    host = created;
  }

  /** A host whose index is already at its byte cap, with 60 notes behind it. */
  async function openFullHost(): Promise<void> {
    await openHost(makeNaxConfig({ memory: { indexBytes: SMALL_INDEX_BYTES } }));
    seedMirrorNotes(MANY_NOTES);
  }

  /** One rendering of an index, whole: what AC-19 pins the host's own render against. */
  function rendering(input: {
    readonly projectNotes: readonly MemoryNote[];
    readonly userNotes: readonly MemoryNote[];
    readonly decisions?: readonly MemoryDecision[];
  }): RenderedMemoryIndex {
    return renderMemoryIndex({
      projectNotes: [...input.projectNotes].sort(bySlug),
      userNotes: [...input.userNotes].sort(bySlug),
      decisions: input.decisions ?? [],
      maxBytes: ROOMY_BYTES,
    });
  }

  /** One of the host's provider tools, as a session reaches it. */
  async function toolNamed(provider: MemoryHost, name: string): Promise<ProviderTool> {
    const tool = (await createMemoryToolProvider(provider).tools(repoRoot)).find(
      (candidate) => candidate.localName === name,
    );
    assertDefined(tool, `the ${name} tool`);
    return tool;
  }

  beforeEach(() => {
    globalDir = makeTempDir("nax-host-full-global-");
    repoRoot = makeTempDir("nax-host-full-repo-");
    logger = makeLogger();
    savedGlobalEnv = process.env.NAX_GLOBAL_CONFIG_DIR;
    process.env.NAX_GLOBAL_CONFIG_DIR = globalDir;
  });

  afterEach(() => {
    if (savedGlobalEnv === undefined) {
      delete process.env.NAX_GLOBAL_CONFIG_DIR;
    } else {
      process.env.NAX_GLOBAL_CONFIG_DIR = savedGlobalEnv;
    }
    cleanupTempDir(globalDir);
    cleanupTempDir(repoRoot);
  });

  test("AC-1 accepts the save of a new slug when the index is at its byte cap", async () => {
    await openFullHost();

    await expect(host.save(writeFor(noteFor(NEW_SLUG)))).resolves.toMatchObject({ slug: NEW_SLUG });
  });

  test("AC-2 holds the saved slug in the project scope afterwards", async () => {
    await openFullHost();

    await host.save(writeFor(noteFor(NEW_SLUG)));

    expect((await host.notes("project")).map((note) => note.slug)).toContain(NEW_SLUG);
  });

  test("AC-3 reports omitted entries in the index after that save", async () => {
    await openFullHost();

    await host.save(writeFor(noteFor(NEW_SLUG)));

    expect((await host.renderIndex()).omitted).toBeGreaterThan(0);
  });

  test("AC-4 ends that index with the line naming the entries it left out", async () => {
    await openFullHost();

    await host.save(writeFor(noteFor(NEW_SLUG)));
    const index = await host.renderIndex();

    expect({ omitted: index.omitted > 0, endsWith: index.text.endsWith(omittedLine(index.omitted)) }).toEqual({
      omitted: true,
      endsWith: true,
    });
  });

  test("AC-5 answers the save tool without an error for the same past-cap save", async () => {
    await openFullHost();
    const save = await toolNamed(host, "save");

    const result: ToolResult = await save.run(NEW_NOTE_INPUT, RUN_CONTEXT);

    expect({ isError: result.isError ?? false, body: JSON.parse(result.content) }).toEqual({
      isError: false,
      body: { slug: NEW_SLUG, status: "active", delivered: true },
    });
  });

  test("AC-19 renderIndex is the renderer's own answer for both scopes, the decisions and the repository note", async () => {
    await openHost();
    const projectNotes = [noteFor("alpha"), noteFor("beta", { type: "reference" })];
    const userNotes = [noteFor("tone", { scope: "user", type: "user" })];
    const repoNote = noteFor("staging-db", { description: "the staging database is shared; never reset it" });
    const decisions: readonly MemoryDecision[] = [
      {
        id: "d1",
        subject: "replay budget",
        predicate: "is",
        object: "2048 MiB",
        updatedAt: "2026-11-02T08:00:00Z",
        status: "active",
      },
    ];
    for (const note of projectNotes) await mirror().writeNote(note);
    for (const note of userNotes) await mirror().writeNote(note);
    await mirror().writeDecisions(decisions);
    writeRepoNote(repoNote);

    const index = await host.renderIndex();

    const expected = rendering({ projectNotes: [...projectNotes, repoNote], userNotes, decisions });
    expect(index).toEqual(expected);
    expect(index.omitted).toBe(0);
    expect({
      project: index.text.includes("## Project"),
      decisions: index.text.includes("## Decisions"),
      user: index.text.includes("## User"),
      repo: index.text.includes("staging-db"),
    }).toEqual({ project: true, decisions: true, user: true, repo: true });
  });
});
