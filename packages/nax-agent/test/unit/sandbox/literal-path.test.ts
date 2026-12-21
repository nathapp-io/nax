/**
 * US-008 (M7): the ONE predicate for "can this path be a literal sandbox deny?".
 *
 * A glob character in the RESOLVED path would make every policy build throw
 * (`SANDBOX_POLICY_NOT_LITERAL`), so discovered sandbox inputs (`.nax` entries,
 * nested mandatory-deny matches) are filtered with this before the builder sees
 * them. `realOrRaw` follows symlinks -- including dangling ones -- so a link
 * whose NAME is plain and whose TARGET is glob-named is caught here too.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { realOrRaw } from "#src/internal/realpath";
import { isLiteralPath } from "#src/sandbox/literal-path";
import { cleanupTempDir, makeTempDir } from "#test/helpers/index";

let base: string;

beforeEach(() => {
  base = realOrRaw(makeTempDir("sbx-literal-path-"));
  mkdirSync(join(base, "outside"), { recursive: true });
});
afterEach(() => cleanupTempDir(base));

describe("isLiteralPath", () => {
  test("US-008 AC-7: false for a symlink whose resolved target path contains '*'", () => {
    const link = join(base, "zz");
    symlinkSync(join(base, "outside", "a*b"), link);
    expect(isLiteralPath(link)).toBe(false);
  });

  test("US-008 AC-7: true for a plain directory path", () => {
    const dir = join(base, "plain");
    mkdirSync(dir);
    expect(isLiteralPath(dir)).toBe(true);
  });

  test("US-008 AC-7: false for the string /tmp/a*b", () => {
    expect(isLiteralPath("/tmp/a*b")).toBe(false);
  });
});
