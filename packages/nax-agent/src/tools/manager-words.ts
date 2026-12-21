/**
 * Whether an argv names a package manager (spec US-007).
 *
 * `deniedFlag` screens installer flags — `--registry`, `-i`, `-g` — that a
 * verb-prefix grant cannot see. Two of those entries are two-character short
 * options, and `-i`/`-g` mean something entirely different to everything else:
 * `grep -i`, `sed -i`, `find . -iname x` and `rg -g x` are ordinary reads, not
 * installer redirects. So the short entries apply only where a package manager
 * reads them, and this leaf answers that question.
 *
 * It is a LEAF on purpose: `exec-guard.ts` is imported by `policy-bash.ts` and
 * `package-managers-table.ts`, and the import-cycle baseline is 0. Importing
 * `package-managers-table.ts` (or `package-managers.ts`, which reaches it)
 * here would close a loop, so the names below are a copy of MANAGER_TABLE's
 * keys plus the launcher aliases. The drift guard is a test:
 * `test/unit/tools/manager-words.test.ts` asserts every MANAGER_TABLE key
 * answers `true` here, so the copy cannot silently fall behind.
 */

/**
 * The package-manager command names: every key of `MANAGER_TABLE`
 * (`package-managers-table.ts`) plus the launcher aliases that front one
 * (`pipx` runs pip, `yarnpkg` runs yarn, `uvx` runs uv). Keep this list in
 * step with MANAGER_TABLE — the drift-guard test in
 * `test/unit/tools/manager-words.test.ts` compares the two.
 */
const MANAGER_WORDS: ReadonlySet<string> = new Set([
  "bun",
  "npm",
  "pnpm",
  "yarn",
  "pip",
  "uv",
  "go",
  "cargo",
  // Launcher aliases (the tool a manager ships, rather than its own name).
  "pipx",
  "yarnpkg",
  "uvx",
]);

/** Separators a word can carry a directory prefix on: POSIX and Windows. */
const PATH_SEPARATOR = /[/\\]/;
/** A launcher suffix a Windows shell would resolve (`npm.cmd`, `pip.exe`). */
const LAUNCHER_SUFFIX = /\.(?:cmd|exe|ps1|bat)$/;
/** A trailing version suffix on an interpreter name: `pip3`, `pip3.12`, `python3.11`. */
const VERSION_SUFFIX = /\d+(?:\.\d+)*$/;

/**
 * The command name a single word addresses: its basename, lower-cased, with a
 * launcher suffix and then a trailing version number stripped. `pip3.12` and
 * `/usr/local/bin/NPM.cmd` both come back as a manager name.
 */
function commandName(word: string): string {
  const base = word.split(PATH_SEPARATOR).pop() ?? word;
  return base.toLowerCase().replace(LAUNCHER_SUFFIX, "").replace(VERSION_SUFFIX, "");
}

/**
 * True when any word names a package manager — the head of an argv, but also a
 * word behind a wrapper (`env npm i`) or a path-qualified launcher
 * (`/usr/local/bin/NPM.cmd i`). The scan is over EVERY word, not just argv[0],
 * so a wrapper cannot hide the manager that the short flags below belong to.
 */
export function hasManagerWord(words: readonly string[]): boolean {
  return words.some((word) => MANAGER_WORDS.has(commandName(word)));
}
