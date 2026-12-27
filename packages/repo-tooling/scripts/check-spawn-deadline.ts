#!/usr/bin/env bun
/**
 * Every process nax starts and waits for has a time limit (#3255).
 *
 * The same bug was fixed one copy at a time (#2900, #3250, #3252): a call site
 * awaited a process with no deadline, or with one that did not really stop it,
 * and a hung command held the whole run. This gate makes the rule structural.
 *
 * Rule: an asynchronous `spawn(...)` / `typedSpawn(...)` / `runtimeSpawn(...)`
 * call in `src/` is either the `spawn:` option of a `runCapped(...)` call, which
 * bounds it, or carries `// spawn-deadline: <reason>` on its own line or in the
 * comment lines directly above, saying what bounds it or why nothing has to.
 * New code should call `runCapped` (`@/quality`) or `gitWithTimeout`.
 *
 * `spawnSync` is out of scope: it is used only for immediate local lookups.
 * Comments and string contents are masked, so a spawn inside a template's
 * `${...}` is not seen.
 */

import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { enclosingCallOpen, mask, matchingClose } from "#scripts/check-git-spawn-env";
import { gatePackageRoot } from "#scripts/lib/package-root";

const SPAWN_CALL = /(?<![\w$])(?:spawn|typedSpawn|runtimeSpawn)\s*\(/g;
const MARKER = /\/\/.*\bspawn-deadline:\s*\S/;
const DECLARATION = /(?:\bfunction|\bprivate|\bprotected|\bpublic|\basync)\s*$/;
const RUN_CAPPED = /\brunCapped\s*$/;

export interface UnboundedSpawn {
  line: number;
  text: string;
}

/** `spawn(...)` as a type or class member: it opens its line and a return type follows. */
function isMember(shape: string, callee: number, close: number): boolean {
  const lineStart = shape.lastIndexOf("\n", callee - 1) + 1;
  return shape.slice(lineStart, callee).trim() === "" && /^\s*:/.test(shape.slice(close + 1));
}

function insideRunCapped(shape: string, at: number): boolean {
  for (let open = enclosingCallOpen(shape, at); open !== -1; open = enclosingCallOpen(shape, open)) {
    if (RUN_CAPPED.test(shape.slice(Math.max(0, open - 40), open))) return true;
  }
  return false;
}

/** A reasoned marker in a real comment, on line `n` (1-based) or in the comment lines directly above it. */
function isMarked(lines: readonly string[], code: readonly string[], n: number): boolean {
  const commentOn = (i: number): string => {
    const raw = lines[i] ?? "";
    const masked = code[i] ?? "";
    let from = 0;
    while (from < raw.length && raw[from] === masked[from]) from += 1;
    return raw.slice(from);
  };
  if (MARKER.test(commentOn(n - 1))) return true;
  for (let i = n - 2; i >= 0 && (lines[i] ?? "").trim().startsWith("//"); i -= 1) {
    if (MARKER.test(lines[i] ?? "")) return true;
  }
  return false;
}

export function findUnboundedSpawns(source: string): UnboundedSpawn[] {
  const { code, shape } = mask(source);
  const lines = source.split("\n");
  const codeLines = code.split("\n");
  const found: UnboundedSpawn[] = [];
  for (const match of shape.matchAll(SPAWN_CALL)) {
    const callee = match.index ?? 0;
    const open = callee + match[0].length - 1;
    if (DECLARATION.test(shape.slice(Math.max(0, callee - 40), callee))) continue;
    if (isMember(shape, callee, matchingClose(shape, open))) continue;
    if (insideRunCapped(shape, callee)) continue;
    const line = shape.slice(0, callee).split("\n").length;
    if (isMarked(lines, codeLines, line)) continue;
    found.push({ line, text: (lines[line - 1] ?? "").trim() });
  }
  return found;
}

if (import.meta.main) {
  const root = gatePackageRoot();
  const files = (await readdir(join(root, "src"), { recursive: true })).filter((name) => /\.tsx?$/.test(name)).sort();
  const found: string[] = [];
  for (const name of files) {
    const file = join(root, "src", name);
    for (const v of findUnboundedSpawns(await readFile(file, "utf8"))) {
      found.push(`  ${relative(root, file)}:${v.line}  ${v.text}`);
    }
  }
  if (found.length > 0) {
    console.error("process started with no stated time limit:");
    for (const line of found) console.error(line);
    console.error("Use runCapped (@/quality) or gitWithTimeout, or say what bounds it: `// spawn-deadline: <reason>`.");
    process.exit(1);
  }
  console.log("check-spawn-deadline: clean");
}
