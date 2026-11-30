/**
 * The welcome row's resource counts: one per name, the rows `/` lists and `/help` counts,
 * not every package's copy of a shadowed command or skill.
 */

import { describe, expect, test } from "bun:test";
import { buildResourceCatalog, type ResourcePackage } from "@/resources";
import { welcomeEntry } from "@/tui/chat/session-transcript";

const ORIGIN = { kind: "claude-project" } as const;

/** One package declaring the named commands and skills. */
function makePackage(name: string, commands: readonly string[], skills: readonly string[]): ResourcePackage {
  return {
    id: name,
    origin: ORIGIN,
    root: `/${name}`,
    agents: [],
    mcpServers: [],
    hooks: [],
    diagnostics: [],
    commands: commands.map((command) => ({
      kind: "command",
      name: command,
      qualifiedName: `${name}:${command}`,
      description: `Run ${command}`,
      template: command,
      path: `/${name}/${command}.md`,
      origin: ORIGIN,
    })),
    skills: skills.map((skill) => ({
      kind: "skill",
      name: skill,
      qualifiedName: `${name}:${skill}`,
      description: `Explore ${skill}`,
      body: skill,
      baseDir: `/${name}/${skill}`,
      path: `/${name}/${skill}/SKILL.md`,
      modelInvocable: true,
      origin: ORIGIN,
    })),
  };
}

describe("welcomeEntry", () => {
  test("counts a command and a skill two packages both declare once each", () => {
    const catalog = buildResourceCatalog([
      makePackage("kit", ["deploy"], ["review", "explore"]),
      makePackage("extra", ["deploy"], ["review"]),
    ]);
    expect(welcomeEntry({ catalog })).toMatchObject({ kind: "welcome", commands: 1, skills: 2 });
  });

  test("a host with no catalog counts nothing", () => {
    expect(welcomeEntry({})).toMatchObject({ commands: 0, skills: 0, agents: 0, mcpServers: 0, mcpConnected: 0 });
  });
});
