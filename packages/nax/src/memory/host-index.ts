/**
 * host-index.ts — the index a host renders.
 *
 * The index is one render (`renderMemoryIndex`) over both scopes, the project's decisions,
 * the notes a pending forget still holds and the byte cap the config sets. It lives here
 * rather than in `host.ts` because the host answers `renderIndex` with it on every call, and
 * keeping the render one function is what lets the host's snapshot and anything else that
 * asks for the index agree by construction.
 *
 * An index that is over its cap is not an error: the renderer leaves entries out and says how
 * many on its last line, and every surface reads that line. Nothing is refused because of it —
 * a save is accepted whatever the index would look like afterwards.
 *
 * Every type it needs comes from `host.ts` type-only: those imports are erased, so this leaf
 * cannot join an initialisation cycle with the module that calls it.
 *
 * Internal to `src/memory/`: the host answers `renderIndex` with `readIndex`.
 */
import { type RenderedMemoryIndex, renderMemoryIndex } from "@nathapp/nax-agent";
import type { HostInput, HostReads } from "./host";
import { readForgetPendingKeys } from "./host-forget-keys";

/**
 * The index a session starts with: feature 1's renderer over both scopes, the project's
 * decisions, the keys a pending forget holds and the byte cap the config sets. Every part is
 * read now — the index is a snapshot, not a view.
 */
export async function readIndex(reads: HostReads, input: HostInput): Promise<RenderedMemoryIndex> {
  const [projectNotes, userNotes, decisions, heldForgets] = await Promise.all([
    reads.notesOf("project"),
    reads.notesOf("user"),
    input.parts.store.readDecisions(),
    readForgetPendingKeys(input.parts),
  ]);
  return renderMemoryIndex({ projectNotes, userNotes, decisions, heldForgets, maxBytes: input.config.indexBytes });
}
