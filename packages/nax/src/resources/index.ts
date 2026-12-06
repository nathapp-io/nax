export { buildResourceCatalog, loadResourceCatalog } from "./catalog";
export { _claudePathsDeps, agentsSkillsDir, claudeConfigDir, claudeJsonPath, naxAgentsDir } from "./claude-paths";
export { discoverClaudeCodePackages } from "./claude-sources";
export { runCommandShellLines } from "./command-shell";
export type { ResourceFrontmatterResult } from "./frontmatter";
export { readResourceFrontmatter } from "./frontmatter";
export { CLAUDE_HOOKS_NOTE, formatPluginsListing, formatSkillsListing, listingDescription } from "./listing";
export { expandMcpValue, mcpServerId } from "./mcp-expand";
export type { McpServerSource, MergedMcpServers } from "./mcp-merge";
export { mergeCatalogMcpServers, resolveCatalogMcpConfig } from "./mcp-merge";
export { naxPluginPackages } from "./nax-plugin-packages";
export { parseAgentFile } from "./parse-agent";
export { parseCommandFile } from "./parse-command";
export type { HookParseResult } from "./parse-hooks";
export { hooksFromSettings, parseHooksJson } from "./parse-hooks";
export { parseMcpJson, parseMcpServers } from "./parse-mcp";
export { SKILL_NAME_RE } from "./parse-shared";
export { parseSkillFile } from "./parse-skill";
export type { ResourceScanResult } from "./scan-dirs";
export {
  _resourceFsDeps,
  MAX_RESOURCE_FILES_PER_DIR,
  scanAgentsDir,
  scanCommandsDir,
  scanSkillsDir,
} from "./scan-dirs";
export {
  _skillsProviderDeps,
  createSkillsProvider,
  MAX_SKILL_FILE_BYTES,
  SKILL_BASE_DIR_PREFIX,
} from "./skills-provider";
export type {
  AgentResource,
  CommandResource,
  HookResource,
  McpServerResource,
  McpServerScope,
  McpServerSpec,
  ResourceCatalog,
  ResourceDiagnostic,
  ResourceOrigin,
  ResourcePackage,
  SkillResource,
} from "./types";
