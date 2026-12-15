/**
 * What widening the chat's permission mode states (US-003), in the words the design fixes.
 *
 * The same three facts describe full mode everywhere it is offered: the `/mode` picker's
 * highlighted row, and the preview a first shift+tab arms. They are composed here so the two
 * cannot drift, and packed to a width so a narrow terminal loses the tail rather than a
 * phrase: what full mode really does — fewer prompts, the sandbox posture the session
 * actually has, and the web approvals it still asks about — is the point of the preview.
 *
 * The sandbox posture is the host's own `SandboxState`, read rather than re-derived: a
 * disabled sandbox and one the host never reported are both "off", an available sandbox keeps
 * confining full mode's commands, and an unavailable one is where those commands run outside
 * it.
 */
import type { ChatHostState } from "@/chat";
import { displayWidth } from "./styled-line";

/** The benefit full mode buys: fewer prompts, not none. */
const FEWER_PROMPTS = "Fewer prompts";
/** What full mode still asks about however wide the permission is: a web read is a grant. */
const WEB_MAY_ASK = "Web may ask";

/** The three sandbox postures the preview can state. */
type WideningSandbox = "available" | "unavailable" | "off";

const SANDBOX_LABELS: Readonly<Record<WideningSandbox, string>> = {
  available: "Sandbox on",
  unavailable: "Outside sandbox",
  off: "Sandbox off",
};

/** The separator between two facts on one row. */
const SEPARATOR = " · ";

/** The sandbox posture as the preview names it: off covers a disabled and an absent sandbox. */
export function wideningSandbox(sandbox: ChatHostState["sandbox"]): WideningSandbox {
  if (sandbox?.kind === "available") return "available";
  return sandbox?.kind === "unavailable" ? "unavailable" : "off";
}

/** The facts a widened mode states, in the order they are read. */
export function wideningItems(sandbox: ChatHostState["sandbox"]): readonly string[] {
  return [FEWER_PROMPTS, SANDBOX_LABELS[wideningSandbox(sandbox)], WEB_MAY_ASK];
}

/**
 * The items packed greedily onto rows no wider than `columns`: each row holds as many of the
 * facts as fit, so nothing inside one is cut. A single item wider than the row is returned on
 * a row of its own — the caller cuts it where it draws, as it cuts every over-wide text.
 */
export function packItems(items: readonly string[], columns: number): readonly string[] {
  const width = Math.max(1, Math.floor(columns));
  const rows: string[] = [];
  let row = "";
  for (const item of items) {
    const candidate = row === "" ? item : `${row}${SEPARATOR}${item}`;
    if (displayWidth(candidate) <= width) {
      row = candidate;
      continue;
    }
    if (row !== "") rows.push(row);
    row = item;
  }
  if (row !== "") rows.push(row);
  return rows;
}

/** The preview's own rows: the facts that fit each row of a terminal `columns` wide. */
export function wideningPreviewLines(input: {
  readonly sandbox: ChatHostState["sandbox"];
  readonly columns: number;
}): readonly string[] {
  return packItems(wideningItems(input.sandbox), input.columns);
}
