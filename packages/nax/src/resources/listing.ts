import { basename } from "node:path";
import type { NaxPlugin } from "@/plugins";
import { padToColumns, widestColumns } from "@/utils/text-columns";
import type { ResourceCatalog, ResourceDiagnostic, ResourceOrigin, ResourcePackage, SkillResource } from "./types";

/** The cap on a listing description, in code points; a longer one is cut and ends in `…`. */
export const LISTING_DESCRIPTION_CHARS = 120;

/** The mark a cut description ends with, so a listing says it was shortened. */
const CUT_MARK = "…";

/**
 * One-line, display-bounded description for a resource listing: whitespace runs collapse to a
 * single space, control characters go, and a description longer than `LISTING_DESCRIPTION_CHARS`
 * code points is cut to `LISTING_DESCRIPTION_CHARS - 1` of them plus `…`. The model-facing index
 * keeps `cleanIndexDescription`; only a listing reads this.
 */
export function listingDescription(text: string): string {
  // Whitespace first, so a tab or newline leaves a separator before controls are removed.
  const cleaned = text
    .replace(/\s+/g, " ")
    .replace(/\p{Cc}/gu, "")
    .replace(/ +/g, " ")
    .trim();
  const points = [...cleaned];
  if (points.length <= LISTING_DESCRIPTION_CHARS) return cleaned;
  const cut = points
    .slice(0, LISTING_DESCRIPTION_CHARS - 1)
    .join("")
    .replace(/ +$/, "");
  return `${cut}${CUT_MARK}`;
}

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

/** One skill row: padded name and origin, then its one-line description; a blank one ends at the origin. */
function skillLine(skill: SkillResource, nameColumns: number, originColumns: number): string {
  const origin = padToColumns(originLabel(skill.origin), originColumns);
  const description = listingDescription(skill.description);
  return `${padToColumns(skill.qualifiedName, nameColumns)}  ${origin}  ${description}`.trimEnd();
}

/** Includes shadowed skills, malformed skills and discovery failures, in catalog order. */
export function formatSkillsListing(catalog: ResourceCatalog): string {
  const discovery = new Set(discoveryDiagnostics(catalog));
  const nameColumns = widestColumns(catalog.skills.map((skill) => skill.qualifiedName));
  const originColumns = widestColumns(catalog.skills.map((skill) => originLabel(skill.origin)));
  return [
    ...catalog.skills.map((skill) => skillLine(skill, nameColumns, originColumns)),
    ...catalog.diagnostics
      .filter((entry) => basename(entry.path) === "SKILL.md" || discovery.has(entry))
      .map(diagnosticLine),
  ].join("\n");
}

function packageLines(pkg: ResourcePackage, idColumns: number): string[] {
  return [`${padToColumns(pkg.id, idColumns)}  ${packageCounts(pkg)}`, ...pkg.diagnostics.map(diagnosticLine)];
}

/** The widest id of `pkgs` in display columns: a package id is a plugin and marketplace name. */
function widestId(pkgs: readonly ResourcePackage[]): number {
  return widestColumns(pkgs.map((pkg) => pkg.id));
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

/** What a package declaring nothing at all reads in place of its counts. */
const NOTHING_DECLARED = "nothing declared";

/**
 * The counts a package declares, in the order a reader scans them: `skills`, `commands`,
 * `agents`, `mcp`. A count of zero is left out — `commands 0` is noise in a listing whose
 * job is to say what a plugin offers — and a package that declares nothing at all says so
 * rather than printing an empty line. A package declaring hooks still ends at them: nax
 * lists the hooks a Claude Code setting or plugin declares and runs none of them.
 */
function packageCounts(pkg: ResourcePackage): string {
  const declaredCounts: readonly (readonly [string, number])[] = [
    ["skills", pkg.skills.length],
    ["commands", pkg.commands.length],
    ["agents", pkg.agents.length],
    ["mcp", pkg.mcpServers.length],
  ];
  const declared = declaredCounts.filter(([, count]) => count > 0).map(([label, count]) => `${label} ${count}`);
  const hooks = pkg.hooks.length === 0 ? [] : [`hooks ${pkg.hooks.length} (not run by nax)`];
  const counts = [...declared, ...hooks];
  return counts.length === 0 ? NOTHING_DECLARED : counts.join(", ");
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
  const packages = catalog.packages.filter((pkg) => pkg.origin.kind === "claude-plugin");
  const idColumns = widestId(packages);
  const claude = packages.flatMap((pkg) => packageLines(pkg, idColumns));
  const printed = new Set(claude);
  claude.push(
    ...discoveryDiagnostics(catalog)
      .map(diagnosticLine)
      .filter((line) => !printed.has(line)),
  );
  const nameColumns = widestColumns(naxPlugins.map((plugin) => plugin.name));
  const nax = naxPlugins.map((plugin) => `${padToColumns(plugin.name, nameColumns)}  ${plugin.provides.join(", ")}`);
  return [
    "Claude Code plugins",
    ...(claude.length ? claude : ["(none)"]),
    ...claudeHooksNote(catalog),
    "",
    "nax plugins",
    ...(nax.length ? nax : ["(none)"]),
  ].join("\n");
}
