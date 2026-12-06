import { describe, expect, test } from "bun:test";
import * as resources from "@/resources";
import {
  buildResourceCatalog,
  type HookResource,
  type ResourceCatalog,
  type ResourceDiagnostic,
  type ResourceOrigin,
  type ResourcePackage,
  type SkillResource,
} from "@/resources";
import { originLabel } from "@/resources/listing";
import { displayWidth } from "@/tui/chat/styled-line";

const origins: ResourceOrigin[] = [
  { kind: "claude-project" },
  { kind: "claude-user" },
  { kind: "claude-plugin", plugin: "superpowers", marketplace: "m" },
  { kind: "nax-plugin", plugin: "kit" },
];
const skills: SkillResource[] = origins.map((origin, i) => ({
  kind: "skill",
  name: `s${i}`,
  qualifiedName: `qualified${i}`,
  description: "",
  body: "",
  baseDir: `/s${i}`,
  path: `/s${i}/SKILL.md`,
  modelInvocable: true,
  origin,
}));
const origin: ResourceOrigin = { kind: "claude-plugin", plugin: "sp", marketplace: "m" };
const pkg: ResourcePackage = {
  id: "sp@m",
  origin,
  root: "/sp",
  skills: skills.slice(0, 1),
  commands: [],
  agents: ["a", "b"].map((name) => ({
    kind: "agent",
    name,
    qualifiedName: name,
    description: "",
    prompt: "",
    path: `/sp/${name}.md`,
    origin,
  })),
  mcpServers: [
    {
      kind: "mcp",
      name: "server",
      transport: "stdio",
      scope: "plugin",
      server: { transport: "stdio", command: "x", args: [], env: {} },
      path: "/sp/.mcp.json",
      origin,
    },
  ],
  hooks: [{ kind: "hooks", events: ["Start", "Stop"], path: "/sp/hooks.json", origin }],
  diagnostics: [{ severity: "warn", path: "/sp/plugin.json", message: "plugin warning", origin }],
};
/** One hook declaration, for a package whose hook count a case pins. */
function hookDeclaration(path: string): HookResource {
  return { kind: "hooks", events: ["Start"], path, origin };
}
/** A skill resource with one description and one origin, for the /skills row cases. */
function skillResource(name: string, description: string, skillOrigin: ResourceOrigin): SkillResource {
  return {
    kind: "skill",
    name,
    qualifiedName: name,
    description,
    body: "",
    baseDir: `/${name}`,
    path: `/${name}/SKILL.md`,
    modelInvocable: true,
    origin: skillOrigin,
  };
}
/** A catalog holding `listed` skills in order, and the diagnostics a case names. */
function skillsCatalog(listed: SkillResource[], diagnostics: ResourceDiagnostic[] = []): ResourceCatalog {
  return buildResourceCatalog([{ ...pkg, skills: listed, diagnostics }]);
}
/** The display column `text` starts at on `line`, counting from 0. */
function columnOf(line: string, text: string): number {
  return displayWidth(line.slice(0, line.indexOf(text)));
}
/** The package line `id` is listed with, or `undefined` when no line starts that way. */
function packageLineOf(listing: string, id: string): string | undefined {
  return listing.split("\n").find((line) => line.startsWith(`${id}  `));
}

describe("originLabel", () => {
  test("AC-10: labels the nax built-in origin", () => {
    expect(originLabel({ kind: "nax-builtin" })).toBe("built-in");
  });

  test("AC-11: still labels a user skill", () => {
    expect(originLabel({ kind: "claude-user" })).toBe("user");
  });

  test("AC-12: still labels a nax plugin resource", () => {
    expect(originLabel({ kind: "nax-plugin", plugin: "kit" })).toBe("nax-plugin kit");
  });
});

describe("formatSkillsListing", () => {
  test("US-015 AC-1/2 lists all four origin labels, and qualified names", () => {
    const catalog = buildResourceCatalog([{ ...pkg, skills, diagnostics: [] }]);
    expect(resources.formatSkillsListing(catalog)).toBe(
      ["qualified0  project", "qualified1  user", "qualified2  plugin superpowers", "qualified3  nax-plugin kit"].join(
        "\n",
      ),
    );
  });
  test("US-015 AC-3 appends only SKILL.md diagnostics after skills", () => {
    const catalog = buildResourceCatalog([
      {
        ...pkg,
        diagnostics: [
          ...pkg.diagnostics,
          { severity: "error", path: "/bad/SKILL.md", message: "bad skill", origin },
          { severity: "warn", path: "/other/SKILL.md", message: "other skill", origin },
          { severity: "warn", path: "/NOTSKILL.md", message: "not a skill", origin },
        ],
      },
    ]);
    expect(resources.formatSkillsListing(catalog)).toBe(
      "qualified0  project\nerror  /bad/SKILL.md  bad skill\nwarn  /other/SKILL.md  other skill",
    );
  });
  test("US-002 AC-1 pads the name and origin columns and ends each row with its description", () => {
    const catalog = skillsCatalog([
      skillResource("a", "Does A", { kind: "claude-project" }),
      skillResource("bb-long", "Does B", origin),
    ]);
    expect(resources.formatSkillsListing(catalog)).toBe("a        project    Does A\nbb-long  plugin sp  Does B");
  });
  test("US-002 AC-2 a skill with no description ends its row at the origin, without trailing spaces", () => {
    const catalog = skillsCatalog([
      skillResource("a", "", { kind: "claude-project" }),
      skillResource("bb-long", "Does B", origin),
    ]);
    expect(resources.formatSkillsListing(catalog)).toBe("a        project\nbb-long  plugin sp  Does B");
  });
  test("US-002 AC-3 a multi-line description reads as one line on its row", () => {
    const catalog = skillsCatalog([skillResource("a", "Line one\nline two", { kind: "claude-project" })]);
    expect(resources.formatSkillsListing(catalog)).toBe("a  project  Line one line two");
  });
  test("US-002 AC-4 a 130-character description ends with 119 characters and a cut mark", () => {
    const catalog = skillsCatalog([skillResource("a", "x".repeat(130), { kind: "claude-project" })]);
    expect(resources.formatSkillsListing(catalog)).toBe(`a  project  ${"x".repeat(119)}…`);
  });
  test("US-002 AC-5 no skill row carries the skill's path", () => {
    const listed = [
      skillResource("a", "Does A", { kind: "claude-project" }),
      skillResource("bb-long", "Does B", origin),
    ];
    const listing = resources.formatSkillsListing(skillsCatalog(listed));
    for (const skill of listed) expect(listing).not.toContain(skill.path);
  });
  test("US-002 AC-6 SKILL.md diagnostics keep their paths after the skill rows", () => {
    const diagnostics: ResourceDiagnostic[] = [
      { severity: "error", path: "/bad/SKILL.md", message: "bad skill", origin },
    ];
    const listed = [skillResource("a", "Does A", { kind: "claude-project" })];
    const listing = resources.formatSkillsListing(skillsCatalog(listed, diagnostics));
    expect(listing).toBe("a  project  Does A\nerror  /bad/SKILL.md  bad skill");
    expect(listing.split("\n").at(-1)).toBe("error  /bad/SKILL.md  bad skill");
  });
  test("US-002 AC-7 a catalog with no skills and no diagnostics is empty", () => {
    expect(resources.formatSkillsListing(buildResourceCatalog([]))).toBe("");
  });
  test("US-002 names and origins are padded by display columns, so Unicode names align", () => {
    const lines = resources
      .formatSkillsListing(
        skillsCatalog([
          skillResource("a", "Does A", { kind: "claude-project" }),
          skillResource("日本", "Does B", { kind: "claude-user" }),
        ]),
      )
      .split("\n");
    expect(lines[0]).toBe("a     project  Does A");
    expect(lines[1]).toBe("日本  user     Does B");
    expect(columnOf(lines[0] ?? "", "Does A")).toBe(columnOf(lines[1] ?? "", "Does B"));
  });
});
describe("formatPluginsListing", () => {
  test("US-015 AC-4/5 lists package counts, deferred capabilities, diagnostics and nax extensions", () => {
    expect(
      resources.formatPluginsListing(buildResourceCatalog([pkg]), [
        { name: "kit", provides: ["resources", "loop-handlers"] },
      ]),
    ).toBe(
      `Claude Code plugins\nsp@m  skills 1, agents 2, mcp 1, hooks 1 (not run by nax)\nwarn  /sp/plugin.json  plugin warning\n${resources.CLAUDE_HOOKS_NOTE}\n\nnax plugins\nkit  resources, loop-handlers`,
    );
  });
  test("US-015 AC-6 non-Claude packages do not populate Claude section", () => {
    expect(
      resources.formatPluginsListing(
        buildResourceCatalog([{ ...pkg, origin: { kind: "nax-plugin", plugin: "kit" } }]),
        [],
      ),
    ).toBe("Claude Code plugins\n(none)\n\nnax plugins\n(none)");
  });
  test("US-002 AC-10/11 agents count carries no not-delivered wording", () => {
    const line = resources
      .formatPluginsListing(buildResourceCatalog([pkg]), [])
      .split("\n")
      .find((l) => l.startsWith("sp@m"));
    expect(line).toContain("agents 2,");
    expect(line).not.toContain("(not delivered yet)");
  });
  test("US-002 AC-12 hooks stay listed as not run by nax", () => {
    expect(resources.formatPluginsListing(buildResourceCatalog([pkg]), [])).toContain("hooks 1 (not run by nax)");
  });
  test("US-005 AC-1 a hook-declaring package ends its line with the hook count", () => {
    const declared = { ...pkg, hooks: [hookDeclaration("/sp/hooks.json"), hookDeclaration("/sp/more.json")] };
    expect(packageLineOf(resources.formatPluginsListing(buildResourceCatalog([declared]), []), "sp@m")).toBe(
      "sp@m  skills 1, agents 2, mcp 1, hooks 2 (not run by nax)",
    );
  });
  test("US-005 AC-2 a package with no hooks ends its line at the mcp count", () => {
    const bare = { ...pkg, mcpServers: [], hooks: [], diagnostics: [] };
    const line = packageLineOf(resources.formatPluginsListing(buildResourceCatalog([bare]), []), "sp@m");
    expect(line).toBe("sp@m  skills 1, agents 2");
  });
  test("US-005 AC-3 CLAUDE_HOOKS_NOTE names the files nax does run hooks from", () => {
    expect(resources.CLAUDE_HOOKS_NOTE).toBe(
      "hooks from Claude Code settings and plugins are not run by nax; nax runs agent hooks from .nax/hooks.json (project) and ~/.nax/hooks.json (global)",
    );
  });
  test("US-005 AC-4 the note follows every package and diagnostic line", () => {
    const other: ResourcePackage = {
      ...pkg,
      id: "other@m",
      skills: [],
      agents: [],
      mcpServers: [],
      hooks: [hookDeclaration("/other/hooks.json")],
      diagnostics: [{ severity: "error", path: "/other/plugin.json", message: "other warning", origin }],
    };
    expect(resources.formatPluginsListing(buildResourceCatalog([pkg, other]), [])).toBe(
      [
        "Claude Code plugins",
        "sp@m     skills 1, agents 2, mcp 1, hooks 1 (not run by nax)",
        "warn  /sp/plugin.json  plugin warning",
        "other@m  hooks 1 (not run by nax)",
        "error  /other/plugin.json  other warning",
        resources.CLAUDE_HOOKS_NOTE,
        "",
        "nax plugins",
        "(none)",
      ].join("\n"),
    );
  });
  test("US-005 AC-5 a user settings package declaring hooks adds the note after (none)", () => {
    const userSettings: ResourcePackage = {
      ...pkg,
      id: "user",
      origin: { kind: "claude-user" },
      skills: [],
      agents: [],
      mcpServers: [],
      diagnostics: [],
      hooks: [hookDeclaration("/home/.claude/hooks.json")],
    };
    expect(resources.formatPluginsListing(buildResourceCatalog([userSettings]), [])).toBe(
      ["Claude Code plugins", "(none)", resources.CLAUDE_HOOKS_NOTE, "", "nax plugins", "(none)"].join("\n"),
    );
  });
  test("US-005 AC-6 a project settings package declaring hooks puts the note after (none)", () => {
    const projectSettings: ResourcePackage = {
      ...pkg,
      id: "project",
      origin: { kind: "claude-project" },
      skills: [],
      agents: [],
      mcpServers: [],
      diagnostics: [],
      hooks: [hookDeclaration("/repo/.claude/settings.json")],
    };
    expect(
      resources
        .formatPluginsListing(buildResourceCatalog([projectSettings]), [])
        .split("\n")
        .slice(0, 3),
    ).toEqual(["Claude Code plugins", "(none)", resources.CLAUDE_HOOKS_NOTE]);
  });
  test("US-005 AC-7 a nax-plugin package's hooks add no note", () => {
    expect(
      resources.formatPluginsListing(
        buildResourceCatalog([{ ...pkg, origin: { kind: "nax-plugin", plugin: "kit" } }]),
        [],
      ),
    ).toBe("Claude Code plugins\n(none)\n\nnax plugins\n(none)");
  });
  test("US-005 AC-8 a catalog with no declared hooks has no note line", () => {
    const lines = resources
      .formatPluginsListing(buildResourceCatalog([{ ...pkg, hooks: [] }]), [{ name: "kit", provides: ["resources"] }])
      .split("\n");
    expect(lines).not.toContain(resources.CLAUDE_HOOKS_NOTE);
  });
  /** A Claude Code package line of a listing, by the id that opens it. */
  function lineOf(listing: string, id: string): string {
    return listing.split("\n").find((line) => line.startsWith(id)) ?? "";
  }
  /** The display column a package line's counts start at. */
  function countsColumn(line: string, counts: string): number {
    return displayWidth(line.slice(0, line.indexOf(counts)));
  }
  /** A package declaring nothing at all, under the id a case names. */
  function emptyPackage(id: string): ResourcePackage {
    return { ...pkg, id, skills: [], commands: [], agents: [], mcpServers: [], hooks: [], diagnostics: [] };
  }
  test("US-004 AC-11 a package's line lists only the counts it declares", () => {
    const listing = resources.formatPluginsListing(buildResourceCatalog([{ ...pkg, hooks: [] }]), []);
    expect(packageLineOf(listing, "sp@m")).toBe("sp@m  skills 1, agents 2, mcp 1");
  });
  test("US-004 AC-12 a package declaring nothing reads nothing declared", () => {
    const listing = resources.formatPluginsListing(buildResourceCatalog([emptyPackage("z@m")]), []);
    expect(packageLineOf(listing, "z@m")).toBe("z@m  nothing declared");
  });
  test("US-004 AC-13 a package declaring only hooks ends its line at the hook count", () => {
    const hooked: ResourcePackage = {
      ...emptyPackage("other@m"),
      hooks: [hookDeclaration("/other/hooks.json")],
    };
    const listing = resources.formatPluginsListing(buildResourceCatalog([hooked]), []);
    expect(packageLineOf(listing, "other@m")).toBe("other@m  hooks 1 (not run by nax)");
  });
  test("US-004 AC-14 ids are padded to the widest package id, so every count starts at column 9", () => {
    const other: ResourcePackage = { ...emptyPackage("other@m"), hooks: [hookDeclaration("/other/hooks.json")] };
    const listing = resources.formatPluginsListing(buildResourceCatalog([pkg, other]), []);
    const declared = lineOf(listing, "sp@m");
    const hooked = lineOf(listing, "other@m");
    expect(declared).toBe("sp@m     skills 1, agents 2, mcp 1, hooks 1 (not run by nax)");
    expect(hooked).toBe("other@m  hooks 1 (not run by nax)");
    expect(countsColumn(declared, "skills")).toBe(9);
    expect(countsColumn(hooked, "hooks")).toBe(9);
  });
  test("US-004 AC-15 nax plugin names are padded to the widest name", () => {
    const lines = resources
      .formatPluginsListing(buildResourceCatalog([]), [
        { name: "kit", provides: ["resources"] },
        { name: "longname", provides: ["loop-handlers"] },
      ])
      .split("\n");
    expect(lines).toContain("kit       resources");
    expect(lines).toContain("longname  loop-handlers");
  });
  /** The display column a line's `text` starts at, counting from 0. */
  function textColumn(line: string, text: string): number {
    return displayWidth(line.slice(0, line.indexOf(text)));
  }
  test("B2 nax plugin names are padded by display columns, so Unicode names align", () => {
    const lines = resources
      .formatPluginsListing(buildResourceCatalog([]), [
        { name: "kit", provides: ["resources"] },
        { name: "日本", provides: ["loop-handlers"] },
      ])
      .split("\n");
    const kit = lines.find((line) => line.startsWith("kit ")) ?? "";
    const wide = lines.find((line) => line.startsWith("日本")) ?? "";
    expect(kit).toBe("kit   resources");
    expect(wide).toBe("日本  loop-handlers");
    expect(textColumn(kit, "resources")).toBe(6);
    expect(textColumn(wide, "loop-handlers")).toBe(6);
  });
  test("B2 package ids are padded by display columns, so Unicode ids align", () => {
    const wide: ResourcePackage = { ...emptyPackage("日本@m"), hooks: [hookDeclaration("/w/hooks.json")] };
    const listing = resources.formatPluginsListing(buildResourceCatalog([{ ...pkg, hooks: [] }, wide]), []);
    const declared = packageLineOf(listing, "sp@m") ?? "";
    const hooked = packageLineOf(listing, "日本@m") ?? "";
    expect(declared).toBe("sp@m    skills 1, agents 2, mcp 1");
    expect(hooked).toBe("日本@m  hooks 1 (not run by nax)");
    expect(countsColumn(declared, "skills")).toBe(8);
    expect(countsColumn(hooked, "hooks")).toBe(8);
  });
});
