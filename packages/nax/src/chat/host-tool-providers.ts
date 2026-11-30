/**
 * The chat session's tool providers, composed in one place.
 *
 * Always last: the `nax-agents` provider, which is offered even when the catalog has no
 * agent of its own — the built-in general and explore agents are reachable regardless. It
 * is also the only provider that can start a run in the background, so it is the one place
 * the host hands its background registry across.
 *
 * This is also where the parent chat's two parent-only additions attach, and both are applied
 * to the list this module builds rather than to `resources.toolProviders`. That distinction is
 * the whole point of US-004 and US-005: the resources' list is what `createSubagentRuns` hands
 * a nested session, so a provider living there — or a notice wrapped round one — would reach
 * subagents that cannot compact and must not be told how full their parent's index is.
 */
import type { ToolProvider } from "@nathapp/nax-agent";
import { MEMORY_TOOL_PROVIDER_ID } from "@/memory";
import type { ResourceCatalog } from "@/resources";
import { createAgentsProvider } from "./agents-provider";
import type { HostMemoryCompact } from "./host-memory-compact";
import type { SubagentRuns } from "./subagent-runs";

export interface ChatToolProvidersInput {
  readonly catalog: ResourceCatalog;
  /** The resources' and the jobs' providers, in the order the session offers them. */
  readonly providers: readonly ToolProvider[];
  /** The chat's nested runs: the provider starts both foreground and background ones. */
  readonly runs: SubagentRuns;
  /** US-004/US-005: the parent chat's compaction and its memory notice; absent without a memory host. */
  readonly compact?: HostMemoryCompact;
}

/**
 * The parent chat's own list: the memory notice round `nax-memory`, then the compaction
 * provider. Both are the parent session's alone, so a host with no memory host gets the list it
 * already had, untouched and unwrapped.
 *
 * @param providers - The resources', the jobs' and the tasks' providers, in that order
 * @param compact - The factory, when the chat has a memory host
 */
function parentProviders(
  providers: readonly ToolProvider[],
  compact: HostMemoryCompact | undefined,
): readonly ToolProvider[] {
  if (compact === undefined) return providers;
  const noticed = providers.map((provider) =>
    provider.id === MEMORY_TOOL_PROVIDER_ID ? compact.wrap(provider) : provider,
  );
  return [...noticed, compact.provider];
}

/** The provider list one chat session opens with. */
export function chatToolProviders(input: ChatToolProvidersInput): readonly ToolProvider[] {
  const { catalog, compact, providers, runs } = input;
  const agents = createAgentsProvider({
    catalog,
    run: runs.run,
    runInBackground: runs.runInBackground,
    backgroundAvailable: runs.backgroundAvailable,
  });
  return [...parentProviders(providers, compact), agents];
}
