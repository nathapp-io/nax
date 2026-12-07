/**
 * The `/` menu's prompt rows: one listing per attached MCP server, asked when the chat opens.
 *
 * When the listings are asked for is the whole design, as it is for the `@` picker's resource
 * index. The menu must have rows before anyone types `/`, so this index starts listing at
 * creation — the screen builds it once per mount, at chat start — and `rows()` never waits for a
 * listing: it answers the listings that have already settled, so an answer that lands while the
 * menu is shut is drawn the next time it opens (the screen's counter re-renders for it).
 *
 * The listings run one after another, in `ids` order, so this index has at most one listing in
 * flight and a screen opened on several servers does not connect them all at once. A listing that
 * answers a list is kept for this index's lifetime — one screen mount, one chat session — and is
 * never asked again. One that answers `undefined` or rejects keeps no rows for its server and is
 * not retried here: the server either failed 2a's gate or could not be reached, and the run path
 * asks it again when a person actually types the command. `notifications/prompts/list_changed` is
 * not watched for the same reason: the menu shows the listing it made when the chat opened, and
 * the run path asks the server again each time.
 *
 * `dispose()` ends that lifetime. The screen calls it on unmount, and a listing that settles
 * afterwards keeps no rows and tells nobody — a screen that is gone must not be asked to render,
 * and no further server is listed once the mount it was listing for is over.
 */
import type { McpPromptInfo } from "@nathapp/nax-agent/mcp";
import type { ChatMcpPrompts } from "@/chat";

/** One row of the menu: one prompt of one attached server. */
export interface McpPromptRow {
  readonly serverId: string;
  readonly prompt: McpPromptInfo;
}

/** The mount's prompt rows, and the verb that ends the mount. */
export interface McpPromptIndex {
  /** The rows of every listing that has settled, servers in `ids` order, each server's prompts in its own. */
  rows(): readonly McpPromptRow[];
  /** Stop listing: a listing that settles after this keeps no rows, and no further server is asked. */
  dispose(): void;
}

/**
 * The rows one server's listing answers, or `undefined` when it answered no list at all. A
 * rejection is no answer here: a failing server costs the menu its rows rather than the chat its
 * frame.
 */
async function listedRows(
  prompts: ChatMcpPrompts,
  serverId: string,
  workdir: string,
): Promise<readonly McpPromptRow[] | undefined> {
  let entries: readonly McpPromptInfo[] | undefined;
  try {
    entries = await prompts.entries(serverId, workdir);
  } catch {
    // A listing that failed is not an answer: the server offers no menu rows until the next chat
    // start, and drawing a failure into the menu would outlive the failure it describes.
    return undefined;
  }
  return entries?.map((prompt) => ({ serverId, prompt }));
}

/**
 * The menu's prompt rows for one mount: the attached servers' listings, sequential and disposable.
 *
 * `prompts` absent means no server is attached, so nothing is listed and no row is offered — a
 * host without MCP asks exactly what it asked before.
 */
export function createMcpPromptIndex(
  prompts: ChatMcpPrompts | undefined,
  workdir: string,
  onChange: () => void,
): McpPromptIndex {
  /** The rows of the servers answered so far, in the order their listings settled — `ids` order. */
  const kept: McpPromptRow[] = [];
  /** True once the mount is over: nothing settles into `kept` and nobody is told. */
  let disposed = false;
  const index: McpPromptIndex = {
    rows: () => kept,
    dispose: () => {
      disposed = true;
    },
  };
  // No server attached: the index has its rows (none) and its dispose, and never lists anything.
  if (prompts === undefined) return index;
  const attached = prompts;

  /** One server's listing, kept and reported once it answered a list and while the mount is live. */
  async function listOne(serverId: string): Promise<void> {
    const rows = await listedRows(attached, serverId, workdir);
    // The listing may have settled since the screen went away: its rows belong to no menu now,
    // and calling back would be a state update on an unmounted screen.
    if (disposed || rows === undefined) return;
    // Appended one at a time: `push(...rows)` passes an argument per row, and a server is free to
    // list enough prompts to exceed the engine's call-argument limit — the throw would reject the
    // listing loop and cost every later server its rows.
    for (const row of rows) kept.push(row);
    onChange();
  }

  /** Every server, one after another: the next listing starts only once the previous settled. */
  async function listServers(ids: readonly string[]): Promise<void> {
    for (const id of ids) {
      if (disposed) return;
      await listOne(id);
    }
  }

  // Started here, not on the first `rows()`: the menu asks its index only when the prompt holds a
  // `/` query, so a listing begun at mount has the whole time before anyone types it to answer.
  void listServers(attached.ids);
  return index;
}
