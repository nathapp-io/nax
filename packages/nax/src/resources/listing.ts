import { basename } from "node:path";
import type { NaxPlugin } from "@/plugins";
import type { ResourceCatalog, ResourceDiagnostic, ResourceOrigin, ResourcePackage } from "./types";

/** Display label of an origin; exported for the built-in agent, which no listing prints. */
export function originLabel(origin: ResourceOrigin): string {
  switch (origin.kind) {
    case "claude-project":
      return "project";
    case "claude-user":
      return "user";
    case "claude-plugin":
      return `plugin ${origin.plugin}`;
    case "nax-plugin":
      return `nax-plugin ${origin.plugin}`;
    case "nax-user":
      return "nax-user";
    case "agents-user":
      return "agents-user";
    case "nax-builtin":
      return "built-in";
  }
}

function diagnosticLine(diagnostic: ResourceDiagnostic): string {
  return `${diagnostic.severity}  ${diagnostic.path}  ${diagnostic.message}`;
}

/** Discovery failures live on base packages when no plugin package could be created. */
function discoveryDiagnostics(catalog: ResourceCatalog): readonly ResourceDiagnostic[] {
  const baseDiagnostics = new Set(
    catalog.packages
      .filter((pkg) => pkg.origin.kind === "claude-project" || pkg.origin.kind === "claude-user")
      .flatMap((pkg) => pkg.diagnostics),
  );
  return catalog.diagnostics.filter(
    (entry) =>
      baseDiagnostics.has(entry) &&
      (entry.origin.kind === "claude-plugin" ||
        ["settings.json", "installed_plugins.json"].includes(basename(entry.path))),
  );
}

/** Includes shadowed skills, malformed skills and discovery failures, in catalog order. */
export function formatSkillsListing(catalog: ResourceCatalog): string {
  const discovery = new Set(discoveryDiagnostics(catalog));
  return [
    ...catalog.skills.map((skill) => `${skill.qualifiedName}  ${originLabel(skill.origin)}  ${skill.path}`),
    ...catalog.diagnostics
      .filter((entry) => basename(entry.path) === "SKILL.md" || discovery.has(entry))
      .map(diagnosticLine),
  ].join("\n");
}

function packageLines(pkg: ResourcePackage): string[] {
  return [`${pkg.id}  ${packageCounts(pkg)}`, ...pkg.diagnostics.map(diagnosticLine)];
}

/**
 * What nax does with hooks a Claude Code setting or plugin declares: it lists them and runs
 * none of them. The hooks nax does run are the agent's own, from `.nax/hooks.json`.
 */
export const CLAUDE_HOOKS_NOTE =
  "hooks from Claude Code settings and plugins are not run by nax; nax runs agent hooks from .nax/hooks.json (project) and ~/.nax/hooks.json (global)";

/** The origins whose hooks are Claude Code's: listed, counted, and never run by nax. */
const CLAUDE_HOOK_ORIGINS: ReadonlySet<ResourceOrigin["kind"]> = new Set([
  "claude-plugin",
  "claude-user",
  "claude-project",
]);

/**
 * A package's declared counts. A package that declares no hooks ends at its MCP count —
 * `hooks 0` says nothing a reader of `/plugins` needs — and one that declares any names the
 * count with what nax does not do with them.
 */
function packageCounts(pkg: ResourcePackage): string {
  const counts = `skills ${pkg.skills.length}, commands ${pkg.commands.length}, agents ${pkg.agents.length}, mcp ${pkg.mcpServers.length}`;
  return pkg.hooks.length === 0 ? counts : `${counts}, hooks ${pkg.hooks.length} (not run by nax)`;
}

/** The one line explaining the hooks a Claude Code setting or plugin declares, or nothing at all. */
function claudeHooksNote(catalog: ResourceCatalog): readonly string[] {
  const declared = catalog.packages.some((pkg) => CLAUDE_HOOK_ORIGINS.has(pkg.origin.kind) && pkg.hooks.length > 0);
  return declared ? [CLAUDE_HOOKS_NOTE] : [];
}

/**
 * Deferred capabilities are visible, but are never delivered or executed here. The Claude
 * Code section keeps its package and discovery-diagnostic lines in catalog order, and ends
 * with the one hooks note when a Claude Code setting or plugin declares hooks.
 */
export function formatPluginsListing(
  catalog: ResourceCatalog,
  naxPlugins: readonly Pick<NaxPlugin, "name" | "provides">[],
): string {
  const claude = catalog.packages.filter((pkg) => pkg.origin.kind === "claude-plugin").flatMap(packageLines);
  const printed = new Set(claude);
  claude.push(
    ...discoveryDiagnostics(catalog)
      .map(diagnosticLine)
      .filter((line) => !printed.has(line)),
  );
  const nax = naxPlugins.map((plugin) => `${plugin.name}  ${plugin.provides.join(", ")}`);
  return [
    "Claude Code plugins",
    ...(claude.length ? claude : ["(none)"]),
    ...claudeHooksNote(catalog),
    "",
    "nax plugins",
    ...(nax.length ? nax : ["(none)"]),
  ].join("\n");
}
