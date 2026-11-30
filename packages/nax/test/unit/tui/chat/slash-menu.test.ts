import { describe, expect, test } from "bun:test";
import {
  buildResourceCatalog,
  type CommandResource,
  type ResourceCatalog,
  type ResourcePackage,
  type SkillResource,
} from "@/resources";
import { COMMAND_DESCRIPTIONS, COMMANDS } from "@/tui/chat/slash-commands";
import {
  catalogMenuEntries,
  filterSlashMenu,
  SLASH_MENU_MAX_ROWS,
  type SlashMenuItem,
  slashMenuItems,
  slashMenuMaxRows,
  slashMenuQueryState,
  slashMenuRows,
  slashMenuWindow,
} from "@/tui/chat/slash-menu";

const ORIGIN = { kind: "claude-project" } as const;

/** A catalog command; an absent `description` keeps the field off the resource entirely. */
function makeCommand(name: string, description?: string): CommandResource {
  return {
    kind: "command",
    name,
    qualifiedName: name,
    ...(description === undefined ? {} : { description }),
    template: `${name} $ARGUMENTS`,
    path: `/kit/${name}.md`,
    origin: ORIGIN,
  };
}

function makeSkill(name: string, description: string): SkillResource {
  return {
    kind: "skill",
    name,
    qualifiedName: name,
    description,
    body: "",
    baseDir: `/kit/${name}`,
    path: `/kit/${name}/SKILL.md`,
    modelInvocable: true,
    origin: ORIGIN,
  };
}

function makePackage(
  id: string,
  resources: { readonly commands?: readonly CommandResource[]; readonly skills?: readonly SkillResource[] } = {},
): ResourcePackage {
  return {
    id,
    origin: ORIGIN,
    root: `/${id}`,
    commands: resources.commands ?? [],
    skills: resources.skills ?? [],
    agents: [],
    mcpServers: [],
    hooks: [],
    diagnostics: [],
  };
}

function makeCatalog(
  commands: readonly CommandResource[] = [],
  skills: readonly SkillResource[] = [],
): ResourceCatalog {
  return buildResourceCatalog([makePackage("claude-project", { commands, skills })]);
}

/** `deploy`, declared by both packages: the first wins the name, the second is shadowed. */
const DEPLOY_A = makeCommand("deploy", "A");
const DEPLOY_B = makeCommand("deploy", "B");

/** `review`, declared by both packages: the first wins the name, the second is shadowed. */
const REVIEW_FIRST = makeSkill("review", "First");
const REVIEW_SECOND = makeSkill("review", "Second");

/** The two-package catalog a repository with one shadowed command and one shadowed skill loads. */
function shadowedCatalog(): ResourceCatalog {
  return buildResourceCatalog([
    makePackage("first", { commands: [DEPLOY_A], skills: [REVIEW_FIRST] }),
    makePackage("second", { commands: [DEPLOY_B], skills: [REVIEW_SECOND] }),
  ]);
}

const BUILTIN_COUNT = COMMANDS.length;

function names(items: readonly SlashMenuItem[]): readonly string[] {
  return items.map((item) => item.name);
}

describe("COMMAND_DESCRIPTIONS", () => {
  test("AC-1 describes every built-in command", () => {
    for (const name of COMMANDS) {
      expect(COMMAND_DESCRIPTIONS[name].trim()).not.toBe("");
    }
  });
});

describe("slashMenuItems", () => {
  const host = { catalog: makeCatalog([makeCommand("deploy", "Ship it")], [makeSkill("review", "Review code")]) };

  test("AC-2 lists the built-ins first, in COMMANDS order", () => {
    const items = slashMenuItems(host);
    expect(names(items).slice(0, BUILTIN_COUNT)).toEqual([...COMMANDS]);
    for (const item of items.slice(0, BUILTIN_COUNT)) expect(item.description.trim()).not.toBe("");
  });

  test("AC-3 describes a catalog command after the built-ins", () => {
    expect(slashMenuItems(host).at(BUILTIN_COUNT)).toEqual({ name: "deploy", description: "(command) Ship it" });
  });

  test("AC-4 describes a skill last", () => {
    expect(slashMenuItems(host).at(-1)).toEqual({ name: "review", description: "(skill) Review code" });
  });

  test("AC-5 a host without a catalog offers exactly the built-ins", () => {
    expect(names(slashMenuItems({}))).toEqual([...COMMANDS]);
  });

  test("sanitises catalog text and keeps each item on one row", () => {
    const esc = String.fromCharCode(27);
    const items = slashMenuItems({
      catalog: makeCatalog([makeCommand(`bad${esc}[31m`, `Ship${esc}[?1049lit\nnow`)], []),
    });
    expect(items.at(BUILTIN_COUNT)).toEqual({ name: "bad", description: "(command) Shipit now" });
  });
});

describe("catalogMenuEntries", () => {
  test("winners AC-1 keeps only the first package's command when two declare the same name", () => {
    expect(catalogMenuEntries(shadowedCatalog()).commands).toEqual([DEPLOY_A]);
  });

  test("winners AC-2 keeps only the first package's skill when two declare the same name", () => {
    expect(catalogMenuEntries(shadowedCatalog()).skills).toEqual([REVIEW_FIRST]);
  });

  test("winners AC-3 lists no skill whose name a catalog command of the same name runs", () => {
    const catalog = makeCatalog([makeCommand("deploy", "Ship it")], [makeSkill("deploy", "Deploy it")]);
    expect(catalogMenuEntries(catalog).skills).toEqual([]);
  });

  test("winners AC-4 lists no command whose name a built-in answers first", () => {
    expect(catalogMenuEntries(makeCatalog([makeCommand("help", "Mine")], [])).commands).toEqual([]);
  });

  test("winners AC-5 lists no skill whose name a built-in answers first", () => {
    expect(catalogMenuEntries(makeCatalog([], [makeSkill("mode", "Mine")])).skills).toEqual([]);
  });

  test("winners AC-6 an absent catalog has no entries", () => {
    expect(catalogMenuEntries(undefined)).toEqual({ commands: [], skills: [] });
  });
});

describe("slashMenuItems over a shadowed catalog", () => {
  test("winners AC-7 offers one deploy item for a command two packages declare", () => {
    const items = slashMenuItems({ catalog: shadowedCatalog() });
    expect(items.filter((item) => item.name === "deploy")).toHaveLength(1);
  });

  test("winners AC-8 offers one review item for a skill two packages declare", () => {
    const items = slashMenuItems({ catalog: shadowedCatalog() });
    expect(items.filter((item) => item.name === "review")).toHaveLength(1);
  });

  test("winners AC-9 offers the built-in skills row alone for a skill named skills", () => {
    const items = slashMenuItems({ catalog: makeCatalog([], [makeSkill("skills", "List skills")]) });
    expect(items.filter((item) => item.name === "skills")).toEqual([{ name: "skills", description: "List skills" }]);
  });

  test("winners AC-10 reads an empty command description as (command) alone", () => {
    const items = slashMenuItems({ catalog: makeCatalog([makeCommand("deploy", "")], []) });
    expect(items.at(BUILTIN_COUNT)).toEqual({ name: "deploy", description: "(command)" });
  });

  test("winners AC-11 reads a whitespace-only command description as (command) alone", () => {
    const items = slashMenuItems({ catalog: makeCatalog([makeCommand("deploy", "   ")], []) });
    expect(items.at(BUILTIN_COUNT)).toEqual({ name: "deploy", description: "(command)" });
  });

  test("winners AC-12 reads a command with no description field as (command) alone", () => {
    const items = slashMenuItems({ catalog: makeCatalog([makeCommand("deploy")], []) });
    expect(items.at(BUILTIN_COUNT)).toEqual({ name: "deploy", description: "(command)" });
  });

  test("winners AC-15 a host without a catalog offers the built-ins only, in COMMANDS order", () => {
    const items = slashMenuItems({});
    expect(names(items)).toEqual([...COMMANDS]);
    expect(items.map((item) => item.description)).toEqual(COMMANDS.map((name) => COMMAND_DESCRIPTIONS[name]));
  });
});

describe("filterSlashMenu", () => {
  const items = slashMenuItems({
    catalog: makeCatalog([makeCommand("deploy", "Ship it")], [makeSkill("review", "Review code")]),
  });

  test("AC-6 lists the names starting with the query first, in item order", () => {
    expect(names(filterSlashMenu(items, "/re") ?? []).slice(0, 2)).toEqual(["resume", "review"]);
  });

  test("AC-7 then lists the names containing the query elsewhere, in item order", () => {
    expect(names(filterSlashMenu(items, "/re") ?? []).slice(2)).toEqual(["feature"]);
  });

  test("AC-8 matches case-insensitively", () => {
    expect(filterSlashMenu(items, "/RE")).toHaveLength(3);
    expect(filterSlashMenu(items, "/RE")).toEqual(filterSlashMenu(items, "/re"));
  });

  test("AC-9 a bare slash keeps every item in item order", () => {
    expect(names(filterSlashMenu(items, "/") ?? [])).toEqual(names(items));
  });

  test("AC-10 an input with whitespace is not a menu query", () => {
    expect(filterSlashMenu(items, "/mode full")).toBeNull();
  });

  test("AC-11 an input that does not start with a slash is not a menu query", () => {
    expect(filterSlashMenu(items, "hello")).toBeNull();
  });

  test("AC-12 a query that matches nothing keeps no item", () => {
    expect(filterSlashMenu(items, "/zzz")).toEqual([]);
  });

  test("AC-13 an exact skill name outranks the built-in it prefixes", () => {
    const withSkill = slashMenuItems({ catalog: makeCatalog([], [makeSkill("skill", "Review code")]) });
    expect(names(filterSlashMenu(withSkill, "/skill") ?? []).slice(0, 2)).toEqual(["skill", "skills"]);
  });
});

describe("slashMenuRows and slashMenuWindow", () => {
  test.each([
    [13, SLASH_MENU_MAX_ROWS],
    [SLASH_MENU_MAX_ROWS, SLASH_MENU_MAX_ROWS],
    [3, 3],
    [0, 0],
  ])("a query keeping %i matches draws %i rows", (count, expected) => {
    expect(slashMenuRows(count)).toBe(expected);
  });

  test.each([
    [0, 0, 0],
    [13, 0, 0],
    [13, SLASH_MENU_MAX_ROWS - 1, 0],
    [13, SLASH_MENU_MAX_ROWS, 1],
    [13, 9, 2],
    [13, 12, 5],
    [3, 2, 0],
  ])("of %i matches with the pointer on %i the window starts at %i", (count, selected, first) => {
    expect(slashMenuWindow(count, selected)).toEqual({ first, rows: Math.min(count, SLASH_MENU_MAX_ROWS) });
  });

  test.each([
    [13, 4, 4],
    [13, 1, 1],
    [2, 4, 2],
    [13, 0, 0],
    [13, -3, 0],
  ])("a %i-match query capped at %i rows reserves %i", (count, maxRows, expected) => {
    expect(slashMenuRows(count, maxRows)).toBe(expected);
  });

  test("a capped window keeps the pointer on its last row", () => {
    expect(slashMenuWindow(13, 5, 4)).toEqual({ first: 2, rows: 4 });
    expect(slashMenuWindow(13, 1, 4)).toEqual({ first: 0, rows: 4 });
  });

  test("a capped window of no rows draws nothing", () => {
    expect(slashMenuWindow(13, 5, 0)).toEqual({ first: 0, rows: 0 });
  });
});

describe("slashMenuMaxRows", () => {
  test.each([[undefined], [0], [-5], [Number.NaN]])(
    "height AC-5 a terminal height of %p asks for the eight-row floor",
    (terminalRows) => {
      expect(slashMenuMaxRows(terminalRows)).toBe(SLASH_MENU_MAX_ROWS);
    },
  );

  test.each([
    [24, 8],
    [50, 16],
    [60, 20],
  ])("height AC-6 a %i-row terminal asks for %i rows", (terminalRows, expected) => {
    expect(slashMenuMaxRows(terminalRows)).toBe(expected);
  });
});

describe("slashMenuQueryState", () => {
  const items = slashMenuItems({ catalog: makeCatalog() });
  const state = (input: { query: string; dismissed?: string; blocked?: boolean }) =>
    slashMenuQueryState({ items, query: input.query, dismissed: input.dismissed, blocked: input.blocked ?? false });

  test("a matching query opens the menu and reserves the rows it draws", () => {
    expect(state({ query: "/" })).toMatchObject({ open: true, rows: SLASH_MENU_MAX_ROWS, reopen: false });
  });

  test("an empty prompt is not a menu query", () => {
    expect(state({ query: "" })).toMatchObject({ open: false, rows: 0, matches: null });
  });

  test("a query that matches nothing draws no rows", () => {
    expect(state({ query: "/zzz" })).toMatchObject({ open: false, rows: 0 });
  });

  test("an escape suppresses the query it closed at", () => {
    expect(state({ query: "/re", dismissed: "/re" })).toMatchObject({ open: false, rows: 0, reopen: false });
  });

  test("a changed prompt lifts that suppression", () => {
    expect(state({ query: "/res", dismissed: "/re" })).toMatchObject({ open: true, reopen: true });
  });

  test("another surface owning the bottom closes the menu", () => {
    expect(state({ query: "/re", blocked: true })).toMatchObject({ open: false, rows: 0, matches: null });
  });
});

describe("slashMenuQueryState at a terminal height", () => {
  /**
   * Thirty matches: more than the eight-row floor and more than the sixteen rows a fifty-row
   * terminal asks for, so the rows reported are the cap and not the match count.
   */
  const items: readonly SlashMenuItem[] = Array.from({ length: 30 }, (_unused, index) => ({
    name: `cmd${index}`,
    description: `description ${index}`,
  }));

  test("height AC-7 a 50-row terminal asks for sixteen rows", () => {
    expect(slashMenuQueryState({ items, query: "/", blocked: false, terminalRows: 50 })).toMatchObject({
      open: true,
      rows: 16,
    });
  });

  test("height AC-8 a caller that reports no terminal height keeps eight rows", () => {
    expect(slashMenuQueryState({ items, query: "/", blocked: false })).toMatchObject({ open: true, rows: 8 });
  });
});
