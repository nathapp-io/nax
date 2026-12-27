/**
 * Starting Bun again from inside Bun.
 *
 * Bun reads `bunfig.toml` and `.env` from the directory it starts in, and a
 * `preload` there runs before the program does. nax starts itself, and small
 * helpers, inside a repository's checkout, on the host: the repository would
 * then run code in that process. These flags leave both files unread. A project's
 * own `bun` commands are not started through here and still read them.
 */
export const NEUTRAL_BUN_FLAGS: readonly string[] = ["--config=/dev/null", "--no-env-file"];

/** The head of an argv that runs this same runtime again. Node takes neither flag and reads neither file. */
export function neutralRuntimeArgv(
  execPath: string = process.execPath,
  versions: Readonly<Record<string, string | undefined>> = process.versions,
): readonly string[] {
  return versions.bun === undefined ? [execPath] : [execPath, ...NEUTRAL_BUN_FLAGS];
}
