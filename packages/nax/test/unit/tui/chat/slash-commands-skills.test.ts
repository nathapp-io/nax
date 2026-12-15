/**
 * US-005 — `/skills` on a catalog with nothing to list.
 *
 * The shared skills listing returns an empty string when it has neither a skill row nor a
 * diagnostic to print, and the chat command printed exactly that: a listing titled `Skills`
 * with no rows under it, which reads as a command that failed to answer. `/skills` now says so
 * in that one case, and only in that one case — a catalog whose discovery reported a problem
 * still shows the diagnostic, because the listing around it is what the shared formatter is
 * for. The fallback is local to the chat command: `formatSkillsListing` is unchanged.
 */
import { describe, expect, test } from "bun:test";
import { type ChatHost, type ChatHostState, createChatAskController } from "@/chat";
import { buildResourceCatalog, type ResourceDiagnostic, type ResourcePackage } from "@/resources";
import { parseSlashCommand, runSlashCommand } from "@/tui/chat/slash-commands";

const ORIGIN = { kind: "claude-project" } as const;
/** What `/skills` says when the catalog holds nothing to list and nothing to report. */
const NO_SKILLS = "No skills discovered";

function stateOf(model: string): ChatHostState {
  return {
    sessionId: "skills-session",
    mode: "guarded",
    model,
    meta: {
      schemaVersion: 1,
      sessionId: "skills-session",
      cwd: "/repo",
      mode: "ask",
      model,
      bashApproval: "gated",
      title: null,
      createdAt: "now",
      updatedAt: null,
      costUsd: 0,
    },
  };
}

/** A catalog over `packages`, which is where the skills and the diagnostics come from. */
function catalogOf(packages: readonly ResourcePackage[]): NonNullable<ChatHost["catalog"]> {
  return buildResourceCatalog(packages);
}

/** A package declaring no skill and the diagnostics a case names. */
function packageWith(diagnostics: readonly ResourceDiagnostic[]): ResourcePackage {
  return {
    id: "claude-project",
    origin: ORIGIN,
    root: "/repo",
    agents: [],
    mcpServers: [],
    hooks: [],
    skills: [],
    commands: [],
    diagnostics,
  };
}

/** A host over `catalog`, and what `/skills` showed for it. */
async function skills(catalog: ChatHost["catalog"]): Promise<readonly string[]> {
  const shown: string[] = [];
  const host: ChatHost = {
    repoRoot: "/repo",
    models: ["model-a"],
    ...(catalog === undefined ? {} : { catalog }),
    asks: createChatAskController({ mode: "guarded", answer: () => {} }),
    current: () => stateOf("model-a"),
    notice: () => undefined,
    send: async () => {},
    start: async () => {},
    clear: async () => {},
    resume: async () => {},
    switchTo: async () => {},
    cancel: () => {},
    close: async () => {},
    listSessions: async () => [],
  };
  const command = parseSlashCommand("/skills");
  if (command === null) throw new Error("fixture must be a slash command");
  await runSlashCommand(command, { host, show: (text) => shown.push(text) });
  return shown;
}

describe("/skills with nothing to list", () => {
  test("AC-14 a host with no catalog and no diagnostics says no skills were discovered", async () => {
    expect(await skills(undefined)).toEqual([NO_SKILLS]);
  });

  test("AC-14 a catalog holding no skill and no diagnostic says the same", async () => {
    expect(await skills(catalogOf([packageWith([])]))).toEqual([NO_SKILLS]);
  });

  test("AC-15 a discovery diagnostic is shown instead of the empty fallback", async () => {
    const diagnostic: ResourceDiagnostic = {
      severity: "warn",
      path: "/repo/.claude/settings.json",
      message: "skills directory could not be read",
      origin: ORIGIN,
    };
    const shown = await skills(catalogOf([packageWith([diagnostic])]));
    expect(shown).toHaveLength(1);
    // The diagnostic's own line, as the shared formatter writes it — and not the fallback.
    expect(shown[0]).toBe("warn  /repo/.claude/settings.json  skills directory could not be read");
    expect(shown[0]).not.toContain(NO_SKILLS);
  });

  test("AC-15 a malformed skill's diagnostic is shown too", async () => {
    const diagnostic: ResourceDiagnostic = {
      severity: "error",
      path: "/repo/.claude/skills/broken/SKILL.md",
      message: "missing frontmatter",
      origin: ORIGIN,
    };
    const shown = await skills(catalogOf([packageWith([diagnostic])]));
    expect(shown).toEqual(["error  /repo/.claude/skills/broken/SKILL.md  missing frontmatter"]);
  });
});
