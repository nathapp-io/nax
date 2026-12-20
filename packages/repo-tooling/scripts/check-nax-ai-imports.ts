#!/usr/bin/env bun

/**
 * Fails if @nathapp/nax-ai is imported outside the allow-listed sites of the
 * package being scanned (read from its package.json name).
 * Default-deny: a package with no allow-list entry fails the gate (#2323).
 * - packages/nax: src/agents/catalog/ and src/routing/classifier/ (the story classifier client). nax reaches the R3 usage and rate
 *   types through @nathapp/nax-agent's re-export (S1 spec section 7).
 * - packages/nax-agent: src/native/ and the R3 re-export src/cost/standard-types.ts.
 *
 * The package is swappable only while its surface has one consumer. Mirrors
 * scripts/check-adapter-no-config-import.sh, and nax-ai's own
 * check-pi-ai-imports gate.
 *
 * Takes an optional root so the gate can be tested against a fixture tree.
 */

import type { Dirent } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";

const ROOT = process.argv[2] ?? process.cwd();
const SCAN = join(ROOT, "src");

interface AllowList {
  readonly prefixes: readonly string[];
  readonly files: readonly string[];
}

const NAX: AllowList = {
  prefixes: [join("src", "agents", "catalog") + sep, join("src", "routing", "classifier") + sep],
  files: [],
};
const NAX_AGENT: AllowList = {
  prefixes: [join("src", "native") + sep],
  files: [join("src", "cost", "standard-types.ts")],
};

/**
 * The scanned package's allow-list. Default-deny, like the RULES map in
 * check-package-boundaries.ts: a package (or a tree with no readable package
 * name) with no entry fails the gate instead of silently inheriting nax's
 * rule — a fourth package would otherwise be policed by a rule written for a
 * different dependency layout (#2323 item 3).
 */
async function allowListFor(root: string): Promise<AllowList> {
  const pkg = Bun.file(join(root, "package.json"));
  const name = (await pkg.exists()) ? ((await pkg.json()) as { name?: string }).name : undefined;
  if (name === "@nathapp/nax-agent") return NAX_AGENT;
  if (name === "@nathapp/nax") return NAX;
  console.error(
    `check-nax-ai-imports: no nax-ai allow-list for package ${name ?? "(package.json missing or has no name)"} — ` +
      "the gate refuses to fall back to nax's rule. Add the package to allowListFor.",
  );
  process.exit(1);
}

const ALLOWED = await allowListFor(ROOT);
const IMPORT = /@nathapp\/nax-ai/;

async function* walk(dir: string): AsyncGenerator<string> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.name.endsWith(".ts")) yield full;
  }
}

const violations: { file: string; line: number; text: string }[] = [];

for await (const file of walk(SCAN)) {
  const rel = relative(ROOT, file);
  if (ALLOWED.prefixes.some((prefix) => rel.startsWith(prefix)) || ALLOWED.files.includes(rel)) continue;

  const source = await readFile(file, "utf8");
  source.split("\n").forEach((text, index) => {
    const stripped = text.trim();
    if (stripped.startsWith("*") || stripped.startsWith("//")) return;
    if (IMPORT.test(text)) violations.push({ file: rel, line: index + 1, text: stripped });
  });
}

if (violations.length > 0) {
  console.error(`@nathapp/nax-ai may only be imported from ${[...ALLOWED.prefixes, ...ALLOWED.files].join(", ")}:`);
  for (const v of violations) console.error(`  ${v.file}:${v.line}  ${v.text}`);
  process.exit(1);
}

console.log("check-nax-ai-imports: clean");
