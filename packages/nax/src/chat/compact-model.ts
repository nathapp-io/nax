/**
 * One compaction model, whichever spelling a surface was handed.
 *
 * A compaction can be run with a model other than `memory.compact.model`, and the surfaces that
 * offer one speak three dialects: the chat names a session model (which is an `acp:` brain or a
 * native id), the CLI takes a flag, and both may name a tier. This module is the one place those
 * dialects are read, so `nax memory compact --model` and the chat's compaction cannot disagree
 * about what a string means.
 *
 * The three steps, in order, and the first that matches wins:
 *
 * 1. `acp:<agent>[/<model>]` — an ACP brain, dispatched on the agent it names. ACP's own parser
 *    owns the grammar, so a malformed string throws its error rather than a second one written
 *    here. A brain with no model named compacts on that agent's `balanced` tier, which is
 *    spelled as the explicit tier selector `{ agent, tier: "balanced" }` (US-003).
 * 2. A native `<provider>/<model>` — an agent-pinned `native` selection.
 * 3. Anything else is a tier name, exactly as a tier in the config is, and resolves against the
 *    default agent.
 *
 * The effort suffix (`[high]`, `[low]`) is dropped in both of the first two steps, because a
 * compaction is one one-shot plan call: there is no second turn whose reasoning budget the
 * suffix would have described.
 */
import { parseModelSpec } from "@nathapp/nax-agent";
import type { ConfiguredModel } from "@/config";
import { NaxError } from "@/errors";
import { parseChatAcpModel } from "./acp";

/** The tier an `acp:<agent>` brain with no model named compacts on. */
const ACP_DEFAULT_TIER = "balanced";

/** The refusal a blank `--model` is: a value was asked for and none arrived. */
function blankModel(): NaxError {
  return new NaxError("model must be a non-empty string", "MEMORY_COMPACT_MODEL_INVALID", { stage: "memory" });
}

/**
 * Read one compaction model string as the selection it names.
 *
 * @param model - A tier, a `<provider>/<model>` id, or an `acp:<agent>[/<model>]` brain
 * @throws NaxError `MEMORY_COMPACT_MODEL_INVALID` for a blank string, and the error
 *   `parseChatAcpModel` raises for a malformed `acp:` one
 */
export function compactModelOf(model: string): ConfiguredModel {
  const trimmed = model.trim();
  if (trimmed === "") throw blankModel();
  const acp = parseChatAcpModel(trimmed);
  if (acp !== undefined) {
    // A brain with no model named compacts on its balanced tier: the explicit tier
    // selector, so the selector never has to be read as a tier name (US-003).
    return acp.model === undefined
      ? { agent: acp.agent, tier: ACP_DEFAULT_TIER }
      : { agent: acp.agent, model: acp.model };
  }
  const { model: bare } = parseModelSpec(trimmed);
  return bare.includes("/") ? { agent: "native", model: bare } : bare;
}
