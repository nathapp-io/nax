/**
 * The three-way trust prompt (US-002).
 *
 * `[p]arent` exists because trust attaches to a folder and covers everything
 * beneath it (design R-2): answering `p` for `<workspace>/repo` trusts
 * `<workspace>`, which covers repositories cloned there later. It is offered
 * only when there is a parent to trust -- `null` means the caller refused one
 * (a protected folder, or the root of the filesystem), and then `p` means no.
 *
 * The default is No. `promptForConfirmation` defaults to yes and offers two
 * choices, so it cannot express this question.
 */

import type { Readable } from "node:stream";
import type { TrustChoice } from "./types";

/** What trusting a folder lets nax do: the line under the folder the question names. */
const CONSEQUENCE = "nax will run this project's plugins, hooks, MCP servers and test commands.";
/** How far the folder and the choices sit in from the question, so the paths read as a block. */
const INDENT = "  ";

/**
 * The question, one fact per line: what is asked, the folder, what trust allows, then each
 * choice on its own row (the parent's full path on its own line, never wrapped into the
 * sentence) and a short answer prompt. Plain text: stderr may not be a terminal.
 */
function trustQuestion(root: string, parent: string | null): string {
  const choices = [
    `${INDENT}y  trust this folder`,
    ...(parent === null ? [] : [`${INDENT}p  trust the parent folder and every project under it: ${parent}`]),
    `${INDENT}N  do not trust it (default)`,
  ];
  const keys = parent === null ? "y/N" : "y/p/N";
  return [
    "Trust this folder?",
    `${INDENT}${root}`,
    `${INDENT}${CONSEQUENCE}`,
    "",
    ...choices,
    `Answer [${keys}]: `,
  ].join("\n");
}

/**
 * Injectable seam for reading one answer. The production `ask` writes the
 * question to stderr -- never stdout, which the gate's callers may be piping --
 * and reads one line from stdin.
 */
export const _trustPromptDeps: { ask: (question: string) => Promise<string | null> } = {
  ask: async (question) => {
    process.stderr.write(question);
    return readStdinLine();
  },
};

/**
 * Ask whether `root` may be trusted, returning the operator's choice.
 *
 * `parent` is the folder to offer as the `[p]arent` answer, or `null` when the
 * caller decided no parent may be trusted.
 */
export async function promptTrustChoice(root: string, parent: string | null): Promise<TrustChoice> {
  const answer = (await _trustPromptDeps.ask(trustQuestion(root, parent)))?.trim().toLowerCase() ?? "";
  if (answer === "y" || answer === "yes") return "yes";
  // An unoffered parent choice is not consent to the parent: refuse, do not guess.
  if (parent !== null && (answer === "p" || answer === "parent")) return "parent";
  return "no";
}

/**
 * One line from stdin without its terminator, or `null` at end of input.
 *
 * Reads through `process.stdin` -- the stream Ink reads later -- and leaves it as
 * found: the listeners are removed and any bytes read past the newline are
 * pushed back. Iterating `Bun.stdin.stream()` and returning early cancels that
 * stream, after which Ink's raw-mode reads never receive data (#2733).
 */
export function readStdinLine(stdin: Readable = process.stdin): Promise<string | null> {
  return new Promise((resolve) => {
    // An already-ended stream emits no further `end`; waiting would hang.
    if (stdin.readableEnded) {
      resolve(null);
      return;
    }
    const decoder = new TextDecoder();
    let buffer = "";
    const finish = (line: string | null) => {
      stdin.off("readable", onReadable);
      stdin.off("end", onEnd);
      resolve(line === null ? null : stripCarriageReturn(line));
    };
    const onEnd = () => {
      buffer += decoder.decode();
      finish(buffer === "" ? null : buffer);
    };
    const onReadable = () => {
      for (let chunk = stdin.read(); chunk !== null; chunk = stdin.read()) {
        buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
        const newline = buffer.indexOf("\n");
        if (newline === -1) continue;
        const rest = buffer.slice(newline + 1);
        if (rest !== "") stdin.unshift(rest);
        finish(buffer.slice(0, newline));
        return;
      }
    };
    stdin.on("readable", onReadable);
    stdin.once("end", onEnd);
  });
}

/** A CRLF terminal sends `\r` before `\n`; the answer is the text before both. */
function stripCarriageReturn(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}
