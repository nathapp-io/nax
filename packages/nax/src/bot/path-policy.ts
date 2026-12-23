// Pure policies for canonical, repo-relative Git paths (forward-slash separated).

/** Root-anchored agent-config paths; each entry also covers its descendants. */
export const BASE_PINNED_PATHS = [
  ".nax/rules",
  ".claude",
  ".cursor",
  ".mcp.json",
  ".github/copilot-instructions.md",
  ".opencode",
  "opencode.json",
  ".gemini",
  ".codex",
  ".pi",
  ".aider.conf.yml",
  ".windsurfrules",
] as const;

/** Exact agent-instruction basenames pinned at any repository depth. */
export const BASE_PINNED_NAMES = [
  "AGENTS.md",
  "CLAUDE.md",
  "GEMINI.md",
  "codex.md",
  ".cursorrules",
  "AGENTS.override.md",
  "CLAUDE.local.md",
] as const;

/**
 * Every comparison below ignores case: case-insensitive filesystems (macOS, Windows) load
 * `claude.md` or `.Claude/settings.json` as the real file, so a PR spelling it differently
 * reaches the same bytes. Results keep the input's spelling, order and duplicates.
 */
const PINNED_PATHS_LOWER = BASE_PINNED_PATHS.map((path) => path.toLowerCase());
const PINNED_NAMES_LOWER: ReadonlySet<string> = new Set(BASE_PINNED_NAMES.map((name) => name.toLowerCase()));
const CONTROL_DIRECTORIES = [".nax/", ".github/", ".gitlab/"];
const CONTROL_FILE = ".gitlab-ci.yml";
const SENSITIVE_NAMES: ReadonlySet<string> = new Set(["package.json", ".npmrc", "bunfig.toml"]);

/** Whether `name` is a pinned instruction filename, whatever its case. */
export function isPinnedName(name: string): boolean {
  return PINNED_NAMES_LOWER.has(name.toLowerCase());
}

/** Agent configuration: root paths and their descendants, or exact basenames at any depth. */
export function isPinnedPath(file: string): boolean {
  const path = file.toLowerCase();
  return (
    PINNED_PATHS_LOWER.some((pinned) => path === pinned || path.startsWith(`${pinned}/`)) ||
    isPinnedName(fileName(path))
  );
}

function isControlPath(file: string): boolean {
  const path = file.toLowerCase();
  return path === CONTROL_FILE || CONTROL_DIRECTORIES.some((prefix) => path.startsWith(prefix));
}

function fileName(file: string): string {
  return file.slice(file.lastIndexOf("/") + 1);
}

function isAgentConfigOrHookPath(file: string): boolean {
  return isPinnedPath(file) || file.toLowerCase().startsWith(".husky/");
}

/** Files the review summary should flag, preserving input order and spelling. */
export function sensitivePaths(files: readonly string[]): string[] {
  return files.filter(
    (file) => isControlPath(file) || isAgentConfigOrHookPath(file) || SENSITIVE_NAMES.has(fileName(file).toLowerCase()),
  );
}

/** Files a fix must never change; manifests alone are deliberately not protected. */
export function fixProtectedPaths(files: readonly string[]): string[] {
  return files.filter((file) => {
    const name = fileName(file).toLowerCase();
    return (
      isControlPath(file) ||
      isAgentConfigOrHookPath(file) ||
      name === ".env" ||
      name.startsWith(".env.") ||
      name === ".npmrc" ||
      name.endsWith(".pem") ||
      name.endsWith(".key") ||
      name.startsWith("id_rsa")
    );
  });
}
