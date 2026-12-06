/**
 * A provider tool's card argument.
 *
 * A provider tool's input is its own JSON schema's business, so the card takes the first own
 * field, in key order, that reads as an argument. Key order alone put a repository path in the
 * header — `codebase-memory · search graph(/Users/u/repo)` — because `project`/`root`/`cwd`
 * usually come first, so a path is passed over while any field that names something more
 * specific is available, and is taken only when nothing else does.
 *
 * This is a leaf module: it imports nothing, and in particular never `tool-card.ts`, which
 * imports it. `isPlainObject` stays in `tool-card.ts` for its other callers; the plain-object
 * check here is private to this rule.
 */

/**
 * An absolute path in either spelling the clients produce: POSIX (`/a`), home-relative
 * (`~/a`), or a drive letter followed by either separator (`C:\a`, `C:/a`).
 */
const ABSOLUTE_PATH = /^(?:\/|~\/|[A-Za-z]:[\\/])/;

/** Whether a value is a plain object: an object that is not an array, and not `null`. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One field's value as the card's argument, or undefined when it does not read as one. */
export function fieldArg(value: unknown): string | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : undefined;
  if (typeof value !== "string" || value.trim() === "") return undefined;
  return value;
}

/**
 * A provider tool's argument: the value of its input's first own field, in key order, that
 * reads as one — a non-blank string or a finite number, written as its decimal text — passing
 * over an absolute path while a field that is not one follows. When every field that reads as
 * an argument is an absolute path, the first of them is the argument. A call whose input is not
 * a plain object, and one with no such field, carries no argument.
 */
export function providerArg(input: unknown): string | undefined {
  if (!isPlainObject(input)) return undefined;
  let firstPath: string | undefined;
  for (const value of Object.values(input)) {
    const arg = fieldArg(value);
    if (arg === undefined) continue;
    if (!ABSOLUTE_PATH.test(arg)) return arg;
    firstPath ??= arg;
  }
  return firstPath;
}
