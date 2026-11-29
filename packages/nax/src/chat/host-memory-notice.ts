/**
 * host-memory-notice.ts — the one line a parent chat's memory tool result carries when the
 * project's index is full, and the state that decides when it is owed.
 *
 * ## Why a line on a tool result
 *
 * The index a session is handed is capped, so a project that keeps saving notes eventually has
 * some left out of it. Nothing refuses a save any more, and `nax chat` no longer asks the person
 * about a compaction on its own initiative: the agent is told instead, on the results it is
 * already reading, and raising a compaction with the person becomes the agent's job. The line is
 * therefore written as an instruction to the agent — offer it at a natural pause, never compact
 * without their approval — and it names the one tool that can act on it.
 *
 * ## Two levels, once each
 *
 * `nearly` says the fill has passed the threshold and nothing is omitted yet. `past-cap` says the
 * index has already started leaving notes out, and names how many: the notes are still stored and
 * still searchable, but a session that only reads the index no longer sees them. Each is announced
 * once per conversation, and announcing `past-cap` settles `nearly` too — a later drop below the
 * cap is not news. A conversation that is fully told, or one where the person declined a
 * compaction, costs the host no read at all.
 *
 * ## A conversation is one session id
 *
 * `restart` is what the chat calls when the conversation changes — a new session id, or a
 * compaction that was applied. Because a tool result is settled by an `await`, a call can still be
 * inside its reads when that happens, so each call reads the generation it began in before its
 * tool runs and decides everything against that: a call whose conversation has been replaced
 * claims nothing, records nothing and speaks nothing, so it can neither block the new
 * conversation's notice nor spend it. A host that cannot read its index costs the tool result
 * nothing: the result is returned unchanged and one `warn` says the notice did not land, and the
 * level stays owed. Every decision to append is also taken twice, the second time after the last
 * `await` and with no `await` between it and the append: a person can decline a compaction, and a
 * later call can announce `past-cap`, while this one is still reading its note count.
 */
import type { RenderedMemoryIndex, ToolProvider, ToolResult, ToolRunContext } from "@nathapp/nax-agent";
import { errorMessage } from "@nathapp/nax-agent/internal";
import type { MemoryConfig } from "@/config";
import type { Logger } from "@/logger";
import { type MemoryHost, memoryIndexFill, memoryNearlyFull } from "@/memory";
import { buildMemoryFullNotice } from "@/prompts";

/** The stage every line this module logs is attributed to. */
const STAGE = "chat";

/** The two things a full index can have to say, once each, in the order they are reached. */
type NoticeLevel = "nearly" | "past-cap";

/** What the notice is given by the chat that owns the conversation. */
export interface HostMemoryNoticeInput {
  /** The config's memory block: its cap and its threshold decide when the index is nearly full. */
  readonly memory: MemoryConfig;
  /** The project key every line names. */
  readonly project: string;
  /** The host the index and the project note count are read from. */
  readonly host: Pick<MemoryHost, "notes" | "renderIndex">;
  /** Whether the person declined a compaction in the conversation that is open now. */
  readonly declined: () => boolean;
  readonly logger: Pick<Logger, "warn">;
}

/** The parent chat's memory notice: its state, and the provider wrapper that carries it. */
export interface HostMemoryNotice {
  /**
   * The provider with the notice on its results, and nothing else changed: the same id, the same
   * tools under the same names, the same schemas, descriptions, `summaryFields`, `readOnly` and
   * `cancelGraceMs`, and the provider's own instructions. Only `run` is wrapped.
   */
  wrap(provider: ToolProvider): ToolProvider;
  /** A conversation began (a new session id, or an applied compaction): count its notices afresh. */
  restart(): void;
}

/**
 * What a rendered index announces, or nothing when it is well under its cap.
 *
 * Entries the caps left out are the stronger fact and are read first: an index already dropping
 * notes is past its cap whatever its ratios say, and `memoryNearlyFull` answers true for it too.
 */
function noticeLevel(index: RenderedMemoryIndex, memory: MemoryConfig): NoticeLevel | undefined {
  if (index.omitted > 0) return "past-cap";
  return memoryNearlyFull(index, memory) ? "nearly" : undefined;
}

/**
 * Create one chat's notice.
 *
 * @param input.memory - The config block the fill and the threshold are measured against
 * @param input.host - The memory host a tool result's index and note count come from
 */
export function createHostMemoryNotice(input: HostMemoryNoticeInput): HostMemoryNotice {
  /** True once this conversation has been told its index is nearly full. */
  let announcedNearly = false;
  /** True once this conversation has been told its index is past its cap. */
  let announcedPastCap = false;
  /**
   * Which conversation those flags describe. Every `restart` starts a new generation, so a call
   * that took a claim in the old one can neither block the new one's notice nor record itself
   * against it.
   */
  let generation = 0;
  /**
   * The levels a call is announcing right now, and the generation each was taken in.
   *
   * A tool's result is settled by an `await`, so two calls can both find a level due before
   * either records it; the claim closes that window. The generation is what keeps a claim from
   * outliving the conversation it was taken in.
   */
  const announcing = new Map<NoticeLevel, number>();

  /** Whether this conversation still has to hear about `level`. */
  function due(level: NoticeLevel): boolean {
    return level === "past-cap" ? !announcedPastCap : !announcedNearly;
  }

  /** Record that the conversation has now been told `level`; past-cap settles `nearly` too. */
  function announced(level: NoticeLevel): void {
    announcedNearly = true;
    if (level === "past-cap") announcedPastCap = true;
  }

  /**
   * Whether there is nothing more to say in this conversation: both levels announced, or the
   * person declined. Read before the index is, so a settled conversation costs no host read.
   */
  function settled(): boolean {
    return input.declined() || (announcedNearly && announcedPastCap);
  }

  /**
   * Take the right to announce `level` in the conversation that is open now, or answer that it is
   * already taken.
   *
   * Synchronous on purpose, and re-checking `settled()`: a wrapped tool awaits its own reads, so
   * two overlapping calls can both find a level due, and a compaction can be declined between one
   * of them reading the index and appending the line. Deciding and taking the claim in one turn
   * with no `await` in between is what makes "once per conversation" hold for calls that overlap,
   * not only for calls made one after another.
   *
   * A claim left over from an earlier generation does not block this one: that conversation has
   * been replaced, and the level is owed again in the one that replaced it.
   *
   * @param level - The level the caller means to announce
   * @returns The generation the claim was taken in, or `undefined` when it was refused
   */
  function take(level: NoticeLevel): number | undefined {
    if (settled() || !due(level) || announcing.get(level) === generation) return undefined;
    announcing.set(level, generation);
    return generation;
  }

  /**
   * One tool result with the one notice this conversation still owes, when one is due.
   *
   * Only a result the tool itself succeeded at carries a notice: an `isError` answer is the
   * session's own problem to act on, and a line about the index beside it would be noise about
   * something else.
   *
   * `startedIn` is the generation the call began in, read before its tool ran. Every decision
   * below is taken against it rather than against the live generation: a call that outlives its
   * conversation may neither claim, record nor speak a notice into the one that replaced it.
   *
   * @param result - What the wrapped tool answered
   * @param startedIn - The generation this call began in
   */
  async function noticed(result: ToolResult, startedIn: number): Promise<ToolResult> {
    if (result.isError === true || settled() || startedIn !== generation) return result;
    let claimed: { readonly level: NoticeLevel; readonly generation: number } | undefined;
    try {
      const index = await input.host.renderIndex();
      // The conversation can be replaced while the index is read, so the claim is taken only by a
      // call that still belongs to the conversation it started in: taking it here would record
      // the notice against the new conversation and spend the level the new one is owed.
      if (startedIn !== generation) return result;
      const level = noticeLevel(index, input.memory);
      if (level === undefined) return result;
      const claimedIn = take(level);
      if (claimedIn === undefined) return result;
      claimed = { level, generation: claimedIn };
      // Read only now: a conversation that has already heard everything pays for no count.
      const notes = (await input.host.notes("project")).length;
      const line = buildMemoryFullNotice({
        project: input.project,
        fill: Math.round(memoryIndexFill(index, input.memory.indexBytes) * 100),
        notes,
        omitted: index.omitted,
      });
      // Decided again with no `await` between the decision and the append, because the count
      // above is a second window: the person can decline a compaction while it is read, and
      // another call can announce `past-cap` first — which settles `nearly` — while this one
      // still means to say its older, weaker line. A claim taken in a conversation that has
      // since been replaced says nothing at all.
      if (startedIn !== generation || settled() || !due(level)) return result;
      announced(level);
      return { ...result, content: `${result.content}\n${line}` };
    } catch (error) {
      input.logger.warn(STAGE, "memory full notice not added", { error: errorMessage(error) });
      return result;
    } finally {
      // Hand the level back only when this call still holds what it took: a claim from an earlier
      // generation may already have been replaced by a newer one for the same level.
      if (claimed !== undefined && announcing.get(claimed.level) === claimed.generation) {
        announcing.delete(claimed.level);
      }
    }
  }

  return {
    wrap(provider: ToolProvider): ToolProvider {
      return {
        ...provider,
        tools: async (workdir: string) =>
          (await provider.tools(workdir)).map((tool) => ({
            ...tool,
            run: async (toolInput: Record<string, unknown>, ctx: ToolRunContext) => {
              // Read before the tool runs, never after it answers: a conversation that changes
              // while this call is in flight must not have this call's notice recorded against
              // it, nor its own notice spent on a result nobody will read any more.
              const startedIn = generation;
              return noticed(await tool.run(toolInput, ctx), startedIn);
            },
          })),
      };
    },
    restart(): void {
      // `announcing` is deliberately left alone: an in-flight claim is resolved by its own
      // `finally` (which only deletes what it still holds), and clearing it here would let that
      // call and a fresh one announce the same level into the new conversation.
      generation += 1;
      announcedNearly = false;
      announcedPastCap = false;
    },
  };
}
