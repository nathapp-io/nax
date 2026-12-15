import { join } from "node:path";
import { errorMessage } from "@nathapp/nax-agent/internal";
import {
  acpAgentLabel,
  type ChatAcpModel,
  type ChatHost,
  type ChatMcpPrompts,
  EFFORT_LEVELS,
  formatAgentsListing,
  formatMcpListing,
  isEffortLevel,
  parseChatAcpModel,
  withEffort,
} from "@/chat";
import { featureDir } from "@/config";
import { NaxError } from "@/errors";
import { formatMemoryStatus, formatMemorySyncResult } from "@/memory";
import { buildChatFeatureMessage, buildSkillInvocationMessage } from "@/prompts";
import { buildResourceCatalog, formatPluginsListing, formatSkillsListing } from "@/resources";
import { formatSessionsListing } from "./session-listing";

/** The no-argument commands whose argument is chosen in a picker rather than typed. */
export type PickerKind = "model" | "resume" | "mode" | "effort" | "jobs" | "help" | "feature" | "copy";

export type SlashOutcome =
  | { kind: "send"; message: string }
  | { kind: "command"; name: string; template: string; rest: string }
  /**
   * `/model`, `/resume`, `/mode`, `/effort`, `/jobs`, `/help` and `/feature` without arguments
   * open the named picker. The help overlay's rows are the built-ins, the chat's keys and the
   * catalog's summary (US-003); the feature picker's rows are the repository's features (US-004).
   */
  | { kind: "picker"; picker: PickerKind }
  /**
   * `/compact` asks the screen to compact the conversation (US-005). The screen runs it
   * because the screen owns the turn slot a compaction holds while it runs — the same slot a
   * send holds, which is what makes a line typed meanwhile queue.
   */
  | { kind: "compact" }
  /**
   * `/image` asks the screen to attach a picture: read from the clipboard, or from the file
   * `path` names. The command reads nothing itself — the screen's attach hook owns the reads,
   * the placeholder and the notices.
   */
  | { kind: "attach"; path?: string }
  /**
   * `/copy [N]` asks the screen to copy the response `back` turns ago (1 = latest). The screen
   * owns the transcript, so it reads the response, and it opens the copy picker when the
   * response holds code blocks.
   */
  | { kind: "copy"; back: number }
  /**
   * `/server:prompt` (US-008): a line naming one of an attached MCP server's prompts, cut into
   * the server before the first `:` and the prompt after it, with the typed argument line
   * untouched. The screen owns the send, because the prompt has to be asked for — freshly, and
   * through the capability gate — before there is anything to send (see `mcp-prompt-send`).
   */
  | { kind: "mcp-prompt"; serverId: string; prompt: string; rest: string };

export interface SlashCommand {
  name: string;
  args: string[];
  rest: string;
}

export const _slashCommandDeps = {
  async readText(path: string): Promise<string | undefined> {
    try {
      return await Bun.file(path).text();
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
      throw error;
    }
  },
};
/** The built-ins in the order `/help` and the slash menu list them. */
export const COMMANDS = [
  "help",
  "mode",
  "model",
  "effort",
  "sessions",
  "resume",
  "clear",
  "cost",
  "feature",
  "skills",
  "plugins",
  "image",
  "mcp",
  "agents",
  "compact",
  "copy",
  "jobs",
  "memory",
  "quit",
] as const;

export type SlashCommandName = (typeof COMMANDS)[number];

/** What each built-in does: the help text and the slash menu's second column. */
export const COMMAND_DESCRIPTIONS = {
  help: "Show commands and skills",
  mode: "Switch permission mode",
  model: "Switch model",
  effort: "Switch reasoning effort",
  sessions: "List saved sessions",
  resume: "Resume a saved session",
  clear: "Clear the conversation",
  cost: "Show session cost",
  feature: "Load a feature spec into the conversation",
  skills: "List skills",
  plugins: "List plugins and what they provide",
  image: "Attach an image to the next message",
  mcp: "List MCP servers",
  agents: "List agents",
  compact: "Compact the conversation history",
  copy: "Copy a response; optional N (1 = latest)",
  jobs: "Show nax jobs and background tasks",
  memory: "Show memory notes and sync status",
  quit: "Quit nax chat",
} satisfies Record<SlashCommandName, string>;

/**
 * The listing a command's shown text becomes, by command name. A command here shows one
 * listing entry per run; every other command's text becomes a notice entry instead.
 */
export const LISTING_TITLES: ReadonlyMap<string, string> = new Map([
  ["skills", "Skills"],
  ["plugins", "Plugins"],
  ["mcp", "MCP servers"],
  ["agents", "Agents"],
  ["memory", "Memory"],
  ["sessions", "Sessions"],
  ["cost", "Cost"],
]);

export function parseSlashCommand(text: string): SlashCommand | null {
  if (!text.startsWith("/")) return null;
  const name = text.slice(1).match(/^\S*/)?.[0] ?? "";
  const rest = text.slice(name.length + 1);
  return { name, args: rest.trim() ? rest.trim().split(/\s+/) : [], rest };
}

/**
 * The `/feature <name> [message]` turn: the spec, the PRD when there is one, and the personal
 * message typed after the name. Only a named feature reaches here — an argument-less `/feature`
 * opens the picker — so a name is always present.
 */
async function featureMessage(
  feature: string,
  command: SlashCommand,
  { host, show }: CommandContext,
): Promise<string | undefined> {
  const dir = featureDir(host.repoRoot, feature);
  const spec = await _slashCommandDeps.readText(join(dir, "spec.md"));
  if (spec === undefined) {
    show(`no feature ${feature} (looked in ${dir})`);
    return;
  }
  const prd = await _slashCommandDeps.readText(join(dir, "prd.json"));
  const message = command.rest.replace(/^\s*\S+\s?/, "");
  return buildChatFeatureMessage({ feature, spec, prd, message });
}

interface CommandContext {
  host: ChatHost;
  show(text: string): void;
}

/** The ACP brain a model string names, or `undefined` for a native model or a malformed `acp:` string. */
export function acpBrainOfModel(model: string): ChatAcpModel | undefined {
  try {
    return parseChatAcpModel(model);
  } catch {
    // A malformed `acp:` string never opened a session; treat it as native rather than fail a menu draw.
    return undefined;
  }
}

/** The ACP brain the session is on, or `undefined` for a native model or when no session is open yet. */
export function acpBrainOf(host: { readonly current?: ChatHost["current"] }): ChatAcpModel | undefined {
  let model: string | undefined;
  try {
    model = host.current?.().model;
  } catch (error) {
    if (error instanceof NaxError && error.code === "CHAT_SESSION_NOT_OPEN") return undefined;
    throw error;
  }
  return model === undefined ? undefined : acpBrainOfModel(model);
}

/** What each native-only built-in says on an ACP brain, after `/<name> is not available on <agent>: it uses its own `. */
const ACP_OWN_FEATURES: Readonly<Record<string, string>> = {
  skills: "skills",
  mcp: "MCP servers",
  agents: "subagents",
};

/**
 * The built-ins an ACP brain answers with its own command (US-005): the line goes to the
 * agent exactly as typed, the way any command it does not own does. `/compact` is one — an
 * ACP agent compacts its own session, so nax never compacts it on the agent's behalf.
 */
const ACP_FORWARDED: ReadonlySet<string> = new Set(["compact"]);

function isBuiltin(name: string): boolean {
  return COMMANDS.some((builtin) => builtin === name);
}

/**
 * What an ACP brain does with a slash line before the built-in switch sees it: the native-only
 * built-ins say they are not available, a line the agent owns goes to it as typed, and a line
 * that is not a built-in at all does the same. `undefined` means the line is an ordinary
 * built-in and runs as on a native brain.
 */
function acpDispatch(
  command: SlashCommand,
  brain: ChatAcpModel,
  show: (text: string) => void,
): { readonly outcome: SlashOutcome | undefined } | undefined {
  if (!isBuiltin(command.name) || ACP_FORWARDED.has(command.name)) {
    return { outcome: { kind: "send", message: `/${command.name}${command.rest}` } };
  }
  const own = ACP_OWN_FEATURES[command.name];
  if (own === undefined) return undefined;
  show(`/${command.name} is not available on ${acpAgentLabel(brain.agent)}: it uses its own ${own}`);
  return { outcome: undefined };
}

/** `/jobs` opens the jobs picker, ignoring any argument, when the host has jobs or tasks. */
function jobsCommand({ host, show }: CommandContext): SlashOutcome | undefined {
  if (host.jobs || host.tasks) return { kind: "picker", picker: "jobs" };
  show("jobs are not available in this session");
}

/**
 * What `/memory` answers when its argument is not one of its two subcommands, or names them
 * with more words than they take: `sync`, and `compact` with at most one model after it.
 */
const MEMORY_USAGE = "usage: /memory [sync | compact [model]]";

/** What `/memory compact` says on a host that has a memory host but no compaction behind it. */
const MEMORY_COMPACT_UNAVAILABLE = "memory compaction is not available in this session";

/** Whether the arguments name one subcommand, with nothing after it but `compact`'s one model. */
function memoryArgsValid(args: readonly string[]): boolean {
  const [sub] = args;
  if (args.length === 0) return true;
  if (args.length === 1) return sub === "sync" || sub === "compact";
  return args.length === 2 && sub === "compact";
}

/**
 * `/memory compact [model]`: one compaction, and the line it reports.
 *
 * Typing the command *is* the approval, so the request carries `approval: "given"` and no card
 * goes up — the card belongs to the agent's own tool, which asks on nobody's behalf. A model is
 * passed only when the person typed one: an absent `model` is what makes the host compact on the
 * live session model, and a model typed here may replace it for this one run.
 */
async function memoryCompactCommand(
  host: ChatHost,
  model: string | undefined,
  show: (text: string) => void,
): Promise<void> {
  const compactMemory = host.compactMemory;
  if (compactMemory === undefined) {
    show(MEMORY_COMPACT_UNAVAILABLE);
    return;
  }
  const report = await compactMemory({ ...(model === undefined ? {} : { model }), approval: "given" });
  show(report.line);
}

/**
 * `/memory` with no argument shows the status block and the index; `/memory sync` runs one
 * sync and shows its result; `/memory compact [model]` runs one compaction and shows its
 * report. Nothing else is accepted, and a session without a memory host has nothing to show at
 * all — checked first, so no argument is parsed against a host that cannot answer any of them.
 *
 * The two reads the listing needs are independent, so they are taken together: one failing
 * read is the whole listing's failure, and it is reported as a line rather than thrown — a
 * slash command never ends the session.
 */
async function memoryCommand(command: SlashCommand, { host, show }: CommandContext): Promise<void> {
  const memory = host.memory;
  if (memory === undefined) {
    show("memory is disabled in this session");
    return;
  }
  const [sub, model] = command.args;
  if (!memoryArgsValid(command.args)) {
    show(MEMORY_USAGE);
    return;
  }
  if (sub === "sync") {
    show(formatMemorySyncResult(await memory.sync()));
    return;
  }
  if (sub === "compact") {
    await memoryCompactCommand(host, model, show);
    return;
  }
  try {
    const [status, index] = await Promise.all([memory.status(), memory.renderIndex()]);
    show(formatMemoryStatus(status, index.text));
  } catch (error) {
    show(`memory unavailable: ${errorMessage(error)}`);
  }
}

/**
 * `/image [path]` reads nothing here: it answers with the path the user typed, or with none
 * at all for the clipboard flow, and the screen's attach hook does the reading. A path is
 * `command.rest` trimmed, so a quoted or space-bearing name arrives whole.
 */
function imageCommand(command: SlashCommand): SlashOutcome {
  const path = command.rest.trim();
  return path === "" ? { kind: "attach" } : { kind: "attach", path };
}

const COPY_USAGE = "usage: /copy [N]  (1 = latest)";

/**
 * What `/skills` shows when the listing has nothing at all to print (US-005): no skill row and
 * no diagnostic the shared formatter reports. A catalog whose discovery did report something
 * keeps the diagnostic, so this fallback never talks over it — and it lives here, not in the
 * shared formatter, which other callers print verbatim.
 */
const NO_SKILLS_DISCOVERED = "No skills discovered";

/** `/copy [N]`: one optional positive whole number, how many responses back; the screen copies. */
function copyCommand(command: SlashCommand, show: (text: string) => void): SlashOutcome | undefined {
  const [arg, ...extra] = command.args;
  if (arg === undefined) return { kind: "copy", back: 1 };
  if (extra.length > 0 || !/^[1-9]\d*$/.test(arg)) {
    show(COPY_USAGE);
    return;
  }
  return { kind: "copy", back: Number(arg) };
}

/**
 * The `/server:prompt` line `command` names, or undefined when it names none. The server is
 * everything before the FIRST `:` — so a prompt may itself hold one — and only a server the
 * index lists answers at all. An empty prompt name (`/docs:`) is no prompt.
 *
 * This runs after the catalog command and skill lookups, so a built-in, a catalog command or a
 * skill (a plugin-qualified `/<plugin>:<name>` included) that answers `server:prompt` keeps the
 * name, and the prompt beside it is never reachable (ruling 2). On an ACP brain `acpDispatch`
 * has already forwarded the line to the agent as typed.
 */
function mcpPromptCommand(command: SlashCommand, prompts: ChatMcpPrompts | undefined): SlashOutcome | undefined {
  if (prompts === undefined) return undefined;
  const colon = command.name.indexOf(":");
  if (colon < 0) return undefined;
  const serverId = command.name.slice(0, colon);
  const prompt = command.name.slice(colon + 1);
  if (prompt === "" || !prompts.ids.includes(serverId)) return undefined;
  return { kind: "mcp-prompt", serverId, prompt, rest: command.rest };
}

function catalogCommand(command: SlashCommand, { host, show }: CommandContext): SlashOutcome | undefined {
  const resource = host.catalog?.findCommand(command.name);
  if (resource) return { kind: "command", name: command.name, template: resource.template, rest: command.rest };
  const skill = host.catalog?.findSkill(command.name);
  if (skill) return { kind: "send", message: buildSkillInvocationMessage({ skill, args: command.rest }) };
  // Built-ins and catalog names have answered above, so anything left that names an attached
  // server's prompt is the prompt's.
  const prompt = mcpPromptCommand(command, host.mcp?.prompts);
  if (prompt) return prompt;
  show(`unknown command /${command.name}`);
}

async function effortCommand(command: SlashCommand, { host, show }: CommandContext): Promise<SlashOutcome | undefined> {
  if (command.args.length > 1) {
    show("usage: /effort [level]");
    return;
  }
  const arg = command.args[0];
  if (arg === undefined) return { kind: "picker", picker: "effort" };
  const model = host.current().model;
  const levels = host.effortLevels?.(model) ?? EFFORT_LEVELS;
  const level = arg.toLowerCase();
  if (!isEffortLevel(level)) {
    show(`unknown effort "${arg}"; use one of: ${levels.join(", ")}`);
    return;
  }
  if (!levels.includes(level)) {
    show(`effort "${arg}" is not available for ${model}; use one of: ${levels.join(", ")}`);
    return;
  }
  await host.switchTo({ model: withEffort(model, level) });
}

async function modelCommand(command: SlashCommand, context: CommandContext): Promise<SlashOutcome | undefined> {
  const model = command.args[0];
  if (!model) return { kind: "picker", picker: "model" };
  if (model === "refresh") await refreshModels(context);
  else await context.host.switchTo({ model });
}

async function refreshModels({ host, show }: CommandContext): Promise<void> {
  const results = (await host.refreshAcpModels?.()) ?? [];
  if (results.length === 0) show("no ACP agents to refresh");
  for (const result of results) {
    const detail =
      result.outcome === "learned"
        ? `${result.models} ${result.models === 1 ? "model" : "models"}`
        : result.outcome === "failed"
          ? `failed: ${result.reason}`
          : result.outcome;
    show(`${acpAgentLabel(result.agent)}: ${detail}`);
  }
}

/**
 * Built-ins take precedence; catalog commands remain distinct from explicit skill turns.
 *
 * `/mode`, `/model`, `/resume` and `/effort` answer argument-less calls with a `picker` outcome: the
 * session command is not run here, because the choice it needs has to be made on screen.
 */
export async function runSlashCommand(
  command: SlashCommand,
  { host, show }: CommandContext,
): Promise<SlashOutcome | undefined> {
  const arg = command.args[0];
  const brain = acpBrainOf(host);
  const stepped = brain ? acpDispatch(command, brain, show) : undefined;
  if (stepped) return stepped.outcome;
  switch (command.name) {
    case "help":
      // The screen draws the overlay: the rows, the alignment and the summary all belong to
      // the picker, so `/help` prints nothing into the transcript (US-003).
      return { kind: "picker", picker: "help" };
    case "skills": {
      // The shared formatter prints every skill row and the diagnostics it reports; an empty
      // listing is the one case where it had nothing to say, and the chat says so itself
      // (US-005). A diagnostic makes the listing non-empty, so it is never talked over.
      const listing = formatSkillsListing(host.catalog ?? buildResourceCatalog([]));
      show(listing === "" ? NO_SKILLS_DISCOVERED : listing);
      break;
    }
    case "plugins":
      show(formatPluginsListing(host.catalog ?? buildResourceCatalog([]), host.naxPlugins ?? []));
      break;
    case "image":
      return imageCommand(command);
    case "mcp":
      show(formatMcpListing(host.mcp));
      break;
    case "agents":
      show(formatAgentsListing(host.agents?.() ?? []));
      break;
    case "compact":
      // The screen owns the compaction: it holds the turn slot while it runs, so a line typed
      // meanwhile queues, and it is the only place the result's tokens reach the footer.
      return { kind: "compact" };
    case "copy":
      return copyCommand(command, show);
    case "jobs":
      return jobsCommand({ host, show });
    case "memory":
      await memoryCommand(command, { host, show });
      break;
    case "mode":
      if (!arg) return { kind: "picker", picker: "mode" };
      if (arg === "full" || arg === "guarded") await host.switchTo({ mode: arg });
      else show(`unknown mode ${arg}; expected full or guarded`);
      break;
    case "model":
      return modelCommand(command, { host, show });
    case "effort":
      return effortCommand(command, { host, show });
    case "sessions":
      show(formatSessionsListing(await host.listSessions(), Date.now()));
      break;
    case "resume":
      if (!arg) return { kind: "picker", picker: "resume" };
      await host.resume({ id: arg });
      break;
    case "clear":
      await host.clear();
      break;
    case "cost":
      show(`$${(host.current().meta.costUsd ?? 0).toFixed(2)}`);
      break;
    case "feature": {
      // No name: the feature picker offers the repository's features, so the user need not know
      // a directory name to load one (US-004).
      if (!arg) return { kind: "picker", picker: "feature" };
      const message = await featureMessage(arg, command, { host, show });
      return message === undefined ? undefined : { kind: "send", message };
    }
    case "quit":
      // ChatApp owns closing the terminal; never fall through to catalog lookup.
      break;
    default:
      return catalogCommand(command, { host, show });
  }
}
