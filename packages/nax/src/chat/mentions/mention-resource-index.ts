/**
 * The `@` picker's index when the chat attached MCP servers: the file list it always had, plus
 * one row per resource a server lists, as `<server>:<uri>`.
 *
 * When the listings are asked for is the whole design. The picker asks its index only when it
 * opens — not again while a query is typed — so an index that listed lazily would draw nothing
 * the first time anyone typed `@`. This one starts the listings when it is created (the screen
 * builds it once per mount, at chat start) and `get()` never waits for one: it appends the rows
 * of the listings that have already settled, so an answer that lands while the picker is shut is
 * drawn the next time it opens.
 *
 * The listings run one after another, in `ids` order, like the session's own provider
 * resolution, so mounting a screen with several servers does not connect them all at once. A
 * listing that answers a list is kept for this index's lifetime — one screen mount, one chat
 * session — and never asked again. One that answers `undefined` or rejects is asked again the
 * next time the picker opens, with at most one request in flight per server. Asking again helps
 * only a listing that timed out or failed on a live connection: the pool keeps a failed connect
 * for the rest of the session, so such a server simply stays without rows.
 */
import type { ChatMcpResources } from "../chat-mcp";
import type { MentionFileIndex, MentionFileList, MentionFileRow } from "./types";

/** What separates the server id from the uri in a resource row's path: `docs:mem://a`. */
const SERVER_SEPARATOR = ":";
/** A resource row completes a token, never a folder: nothing below `<server>:<uri>` is listed. */
const NOT_A_FOLDER = false;

/** One attached server's listing: the rows it produced, and whether it has answered at all. */
interface ServerListing {
  readonly id: string;
  /** The rows its listing produced; empty until one answers with a list. */
  rows: readonly MentionFileRow[];
  /** True once a listing answered a list: that set is kept for this index's lifetime. */
  listed: boolean;
}

/**
 * The file rows, then a row per listed resource.
 *
 * `resources` absent means no server attached, so the file index is returned untouched: a host
 * without MCP asks exactly what it asked before, and nothing here wraps it.
 */
export function createMentionResourceIndex(
  files: MentionFileIndex,
  resources: ChatMcpResources | undefined,
  workdir: string,
): MentionFileIndex {
  if (resources === undefined) return files;
  const attached = resources;
  const servers: ServerListing[] = attached.ids.map((id) => ({ id, rows: [], listed: false }));
  /** True while a pass is in progress: the listings run one at a time, never side by side. */
  let listing = false;

  /**
   * Ask every server that has not answered yet, one after another in `ids` order. A pass in
   * progress is not joined and not restarted: the answers it produces are all the picker needs,
   * and a second request to a server already being asked is exactly what must not happen.
   */
  async function listServers(): Promise<void> {
    if (listing) return;
    listing = true;
    try {
      for (const server of servers) {
        if (server.listed) continue;
        await listOne(server);
      }
    } finally {
      listing = false;
    }
  }

  /** One server's listing; an absence or a failure leaves it to be asked again on a later pass. */
  async function listOne(server: ServerListing): Promise<void> {
    try {
      const entries = await attached.entries(server.id, workdir);
      if (entries === undefined) return;
      server.rows = entries.map((entry) => ({
        path: `${server.id}${SERVER_SEPARATOR}${entry.uri}`,
        folder: NOT_A_FOLDER,
      }));
      server.listed = true;
    } catch {
      // A listing that failed is not an answer: the server keeps offering no rows here and is
      // asked again the next time the picker opens, so a transient failure costs no rows.
    }
  }

  // Started here, not on the first `get()`: the picker asks its index only when it opens, so a
  // listing begun at mount has the whole time before anyone types `@` to answer.
  void listServers();

  return {
    async get(): Promise<MentionFileList> {
      const list = await files.get();
      // No file list from git means the picker draws its own line, so resource rows would never
      // be shown: nothing is asked for and the list is the file index's own.
      if (!list.git) return list;
      // Asked for, never awaited: the picker draws the rows that have already settled.
      void listServers();
      const listed = servers.flatMap((server) => server.rows);
      return listed.length === 0 ? list : { git: true, rows: [...list.rows, ...listed] };
    },
  };
}
