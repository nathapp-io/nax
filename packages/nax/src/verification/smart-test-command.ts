/**
 * The heuristic that gives a test command the test files to run, for projects without a
 * `testScoped` template.
 */

// BUG-18/ENH-2: flags that take a path argument. A token immediately following one
// of these (or a `--flag=<path>` combined form) is a flag's config path, not a
// positional test-path argument, and must never be replaced by scoped test
// files — doing so silently drops the flag's value (e.g. `--config
// ./vitest.config.ts` -> `--config '<test files>'`). ENH-2: pnpm/turbo/nx
// monorepo scoping flags (`--filter`, `--dir`, `-F`) were missing, silently
// breaking scoped runs like `pnpm --filter ./packages/api test`.
const PATH_TAKING_FLAGS = ["--config", "-c", "--project", "-p", "--filter", "--dir", "-F"];

/**
 * VER-2: quote-aware split of a shell command line into tokens. Preserves
 * each token's raw text (quotes included) so `parts.join(" ")` reconstructs
 * an equivalent command; a plain `split(/\s+/)` breaks any argument
 * containing whitespace inside quotes (e.g. `"test dir/"`) into multiple
 * bogus parts.
 */
function tokenizeCommand(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (const char of command.trim()) {
    if (quote) {
      current += char;
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += char;
  }
  if (current) tokens.push(current);
  return tokens;
}

/** Strips one layer of matching surrounding quotes, for content inspection only. */
function unquote(token: string): string {
  if (token.length >= 2 && (token[0] === '"' || token[0] === "'") && token[token.length - 1] === token[0]) {
    return token.slice(1, -1);
  }
  return token;
}

// BUG-26 (D-18): interpreters whose first argument is a script path. The
// smart-runner heuristic must NOT replace that script operand with scoped
// test files — `node 'test/unit/foo.test.ts'` runs the wrong file. Falling
// back to *append* runs a superset (the full suite plus the extra argument),
// which is the fail-safe direction for a verification gate.
const INTERPRETERS = ["bash", "sh", "zsh", "node", "bun", "deno", "python", "python3", "ruby", "npx", "tsx", "ts-node"];

const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const COMMAND_SEPARATORS = ["&&", "||", ";"];
/** Commands that only prepare the shell for the one after them. */
const SETUP_COMMANDS = ["cd", "source", ".", "export", "set"];
/** Programs that run the command after them, past their own flags, assignments and a duration. */
const WRAPPERS = ["env", "sudo", "time", "nohup", "exec", "timeout"];
const WRAPPER_ARGUMENT = /^(-.*|\d+(\.\d+)?[smhd]?)$/;
const CARGO_TEST_SUBCOMMANDS = ["test", "t", "nextest", "llvm-cov", "tarpaulin"];

/**
 * Where the one command that can be the test runner starts, or -1. The files must never go to
 * another command of the line (`bun test && rm -rf coverage`), so only setup commands may come
 * before it and nothing after it.
 */
function runnerStart(parts: string[]): number {
  let start = 0;
  for (const [index, part] of parts.entries()) {
    if (COMMAND_SEPARATORS.includes(part)) {
      if (!SETUP_COMMANDS.includes(parts[start])) return -1;
      start = index + 1;
    } else if (/;|\||&&/.test(part.replace(/'[^']*'|"[^"]*"/g, ""))) {
      // A pipeline, or an operator written without spaces around it.
      return -1;
    }
  }
  return start < parts.length ? start : -1;
}

/** Index of the program, past assignments and wrappers. */
function commandWordIndex(parts: string[], start: number): number {
  let index = start;
  let wrapped = false;
  for (; index < parts.length - 1; index++) {
    const part = unquote(parts[index]);
    if (WRAPPERS.includes(part)) wrapped = true;
    else if (!ENV_ASSIGNMENT.test(part) && !(wrapped && WRAPPER_ARGUMENT.test(part))) break;
  }
  return index;
}

/** Cargo's test commands take a test name: a path is a usage error or a filter that matches nothing. */
function takesNoTestFiles(parts: string[], wordIndex: number): boolean {
  const program = unquote(parts[wordIndex] ?? "");
  if (program !== "cargo" && !program.endsWith("/cargo")) return false;
  const subcommand = parts.slice(wordIndex + 1).find((part) => !/^[+-]/.test(part));
  return subcommand !== undefined && CARGO_TEST_SUBCOMMANDS.includes(subcommand);
}

/** Whether the token at `index` is a path, and not the value of a path-taking flag. */
function isPathArgument(parts: string[], index: number): boolean {
  const bare = unquote(parts[index]);
  if (!bare.includes("/")) return false;
  if (PATH_TAKING_FLAGS.includes(unquote(parts[index - 1]))) return false;
  return !PATH_TAKING_FLAGS.some((flag) => bare.startsWith(`${flag}=`));
}

/**
 * Index of the last positional argument that is a path, or -1. The program itself
 * (`./scripts/test.sh`) is not one: replacing it would run a test file as a program.
 */
function lastPathArgument(parts: string[], wordIndex: number): number {
  return parts.findLastIndex((_part, i) => i > wordIndex && isPathArgument(parts, i));
}

/**
 * Build a scoped test command targeting specific test files.
 *
 * When `testFiles` is non-empty, replaces the last path-like argument in
 * `baseCommand` (a token containing `/`) with the specific test file paths
 * joined by spaces. If no path argument is found, appends the test files.
 * The program itself is never replaced, even when it is a path.
 *
 * When `testFiles` is empty, or the command cannot be given files (cargo's
 * test commands, a pipeline, a chain of more than setup and the runner), returns `baseCommand` unchanged (full-suite
 * fallback).
 *
 * @param testFiles   - Test file paths to scope the run to
 * @param baseCommand - Full test command (e.g. `"bun test test/"`)
 * @returns Scoped command string
 *
 * @example
 * ```typescript
 * buildSmartTestCommand(["test/unit/foo.test.ts"], "bun test test/")
 * // => "bun test test/unit/foo.test.ts"
 *
 * buildSmartTestCommand([], "bun test test/")
 * // => "bun test test/"
 * ```
 */
export function buildSmartTestCommand(testFiles: string[], baseCommand: string): string {
  if (testFiles.length === 0) {
    return baseCommand;
  }

  const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
  const quotedTestFiles = testFiles.map(shellQuote);

  const parts = tokenizeCommand(baseCommand);
  const start = runnerStart(parts);
  if (start === -1) return baseCommand;
  const wordIndex = commandWordIndex(parts, start);
  if (takesNoTestFiles(parts, wordIndex)) return baseCommand;

  const lastPathIndex = lastPathArgument(parts, wordIndex);

  // BUG-26 (D-18): if the last path candidate is an interpreter's script
  // operand (e.g. `node ./scripts/run-tests.js`), replace-then-append would
  // drop the script and run the wrong target. Fall back to append so the
  // runner executes the script (which then chooses its own scope) with the
  // extra argument as a hint — never the wrong file.
  if (lastPathIndex === wordIndex + 1 && INTERPRETERS.includes(unquote(parts[wordIndex]))) {
    return `${baseCommand} ${quotedTestFiles.join(" ")}`;
  }

  if (lastPathIndex === -1) {
    // No path argument — append test files
    return `${baseCommand} ${quotedTestFiles.join(" ")}`;
  }

  // Replace the last path argument with the specific test files,
  // preserving any flags that appear after the path (e.g. --timeout=60000).
  const beforePath = parts.slice(0, lastPathIndex);
  const afterPath = parts.slice(lastPathIndex + 1);
  const newParts = [...beforePath, ...quotedTestFiles, ...afterPath];
  return newParts.join(" ");
}
