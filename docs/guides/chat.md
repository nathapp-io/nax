---
title: Chat
description: Using nax as an interactive coding agent in the terminal — modes, models, files and images, subagents, background jobs, web tools and configuration
---

# Chat

`nax chat` opens an interactive coding agent in your terminal. It is the default command, so a bare
`nax` starts it. Chat works in the current repository: it reads, edits and runs code with you, and it
can launch `nax plan`, `nax run` and PR reviews as background jobs when you want nax to take a
feature the rest of the way.

```bash
nax                          # open a new chat session in the current directory
nax --resume                 # resume the latest saved session
nax --resume <id>            # resume a specific session
nax --model <provider/model> # pick the model for this session
nax --mode full              # start without approval prompts (default: guarded)
nax -d ../other-repo         # work in another directory
nax --profile <name>         # overlay a config profile (repeatable)
```

Before the first session, trust the project folder (`nax trust add "$PWD"`) and give the native
agent credentials (`nax auth login <provider>`, or the provider's environment variable). See
[Agents](agents.md) for how the native agent picks its models.

---

## Permission modes

Chat has two modes. `shift+tab` or `/mode` switches between them during a session.

| Mode | What it does |
|:-----|:-------------|
| `guarded` (default for new sessions) | Actions that match an `ask` rule wait for your approval, and `deny` rules refuse outright. A command that would run outside the OS sandbox, or while the sandbox is unavailable, asks first, and so does a tool discovered during the session. With memory `askOnSave` on, saving or forgetting a memory note asks too. |
| `full` | No approval prompts. Bash runs raw, still inside the OS sandbox when it is enabled. |

Guarded mode reads its rules from the `tui` block of `execution.permissions`:

```json
{
  "execution": {
    "permissions": {
      "tui": {
        "bashApproval": "gated",
        "ask": ["Bash(git push*)", "Write"],
        "deny": ["Bash(rm -rf*)"]
      }
    }
  }
}
```

- `bashApproval` is `raw` or `gated`. `escalate` has no meaning in chat and is treated as `gated`.
- Under `raw`, `Bash(...)` patterns in `ask` and `deny` are not consulted; nax warns at start.
- Approvals you choose to remember are kept per project. List and revoke them with
  `nax approvals list` and `nax approvals rm` ([Approvals](approvals.md)).

See [Permissions](permissions.md) for the rule syntax and
[Sandbox & Command Safety](sandbox-and-command-safety.md) for what the sandbox confines.

---

## Models and agents

- `/model` (or `--model` at start) switches the model. `ctrl+t` or `/effort` cycles the reasoning
  effort.
- **ACP agents in chat.** A model named `acp:<agent>` or `acp:<agent>/<model>` runs the session on an
  external agent over ACP instead of nax's native agent. Chat supports `claude` (Claude Code),
  `codex` and `cursor`. The agent brings its own tools, skills, MCP servers and subagents, so
  `/skills`, `/mcp` and `/agents` say they are not available, `/compact` goes to the agent as typed,
  and commands whose template runs shell lines refuse to expand.

---

## Writing messages

| Input | Effect |
|:------|:-------|
| `enter` | Send. `shift+enter`, `alt+enter` and `ctrl+j` add a newline. `shift+enter` requires a terminal supporting the kitty keyboard protocol or xterm's `modifyOtherKeys`; `ctrl+j`, `alt+enter` or `\` then `enter` work in any terminal. If neither protocol is supported, `shift+enter` can submit instead of adding a newline. |
| `@path` | Mention a file. Its contents go with the message, and the `@` menu completes paths. |
| `@server:uri` | Attach one MCP resource to the message. The `@` menu lists resources from servers whose resources the agent may read. |
| `ctrl+v` or `/image [path]` | Attach an image from the clipboard or a file. Images reach models that read images; a text-only model receives the path only. |
| `/feature <name> [message]` | Load a feature's `spec.md` (and `prd.json`, when present) into the conversation. |
| `ctrl+s` | Steer the running turn, or interrupt it and send. |
| `up` on an empty prompt | Edit queued messages. Lines typed while a turn runs are queued; once the queue is empty the same key recalls history. |
| `esc` | Close an overlay, or interrupt the running turn. |

---

## Built-in commands

Type `/` to open the command menu. It lists one row per name; the entry `/name` runs is the one
shown. A shadowed plugin skill or command remains accessible by its qualified name,
`/<plugin>:<name>`. Skills and commands from your resource catalog appear in the same menu (see
[Skills, commands and subagents](#skills-commands-and-subagents)).

| Command | What it does |
|:--------|:-------------|
| `/help` | Open a help overlay listing commands and keyboard controls. Press Return to run an ordinary command; on `/clear` and `/quit` it only writes the command into the prompt, and the Return that submits that line clears the conversation or closes the chat. Esc closes the overlay. |
| `/mode` | Switch permission mode |
| `/model` | Switch model |
| `/effort` | Switch reasoning effort |
| `/sessions` | List saved sessions |
| `/resume` | Resume a saved session |
| `/clear` | Clear the conversation |
| `/cost` | Show session cost |
| `/feature` | Load a feature spec into the conversation |
| `/skills` | List skills; says `No skills discovered` when the catalog holds none and discovery reported nothing |
| `/plugins` | List plugins and what they provide |
| `/image` | Attach an image to the next message |
| `/mcp` | List MCP servers |
| `/agents` | List agents |
| `/compact` | Compact the conversation history |
| `/copy` | Copy a response; optional N (1 = latest) |
| `/jobs` | Show nax jobs and background tasks |
| `/memory` | Show memory notes and sync status |
| `/quit` | Quit nax chat |

### Copying a response

`/copy` copies the latest response as the markdown the model wrote; `/copy N` copies the response
`N` turns back (`/copy 1` is the latest). A response that holds fenced code blocks opens a picker:
the full response first, then one row per block, labelled by its language and first line, which
copies only the block's body.

A copy, by `/copy` or by selecting transcript text with the mouse, writes the OSC 52 clipboard
sequence, which most terminals honour, and also runs `pbcopy` on macOS. Inside tmux it also runs
`tmux load-buffer -w -`: tmux ignores an application's OSC 52 unless `set-clipboard` is `on`, so
this is what fills the tmux buffer and, on tmux 3.2 or later, forwards the copy to the outer
terminal, including over SSH.

---

## Keyboard

| Key | Action |
|:----|:-------|
| `pgup` / `pgdn` | Scroll a page |
| `shift+up` / `shift+down` | Scroll a line |
| `home` / `end` | Jump to the top / the latest output |
| `ctrl+o` | Expand or collapse details |
| `ctrl+g` | Open the jobs picker |
| `shift+tab` | Cycle permission mode. Narrowing to guarded applies at once; full mode needs a second press to confirm. |
| `ctrl+t` | Cycle reasoning effort |
| `ctrl+b` | Move the running command to the background (`ctrl+b ctrl+b` inside tmux) |
| `ctrl+c` | Interrupt the running turn (press again to quit). When idle, it quits; with an unsent draft, a second press discards the draft. |

Live Bash output and the shell view are described in [Chat Shell Output](chat-shells.md).

---

## Skills, commands and subagents

Chat builds a resource catalog when the session opens. It reads:

- your Claude Code setup: the project's `.claude/` skills, commands, agents and settings hooks, your
  user `~/.claude/` skills and commands, installed Claude Code plugins, and MCP servers from
  `.mcp.json`, `.claude.json` and installed plugins (a plugin's `.mcp.json`, plus any servers it
  declares inline under `mcpServers` in `.claude-plugin/plugin.json`; if both declare the same
  server id, the `.mcp.json` entry is kept and a diagnostic notes the clash);
- shared user skills in `~/.agents/skills`;
- nax's own user agents in `~/.nax/agents` (honours `NAX_GLOBAL_CONFIG_DIR`).

A command file can include shell lines written as `` !`command` ``. When you run the command, each
line runs first and its output replaces it in the message; if one fails, the command is not sent.
This works on native models only.

Catalog MCP servers (from `.mcp.json`, `~/.claude.json` and plugins, including servers a plugin
declares inline in `.claude-plugin/plugin.json`) attach only once `nax mcp lock` has pinned them, and a
tool missing from the lock, or whose schema changed, is withheld. The gate is applied when the chat
builds its tool providers, so it holds whichever model the session runs, native or `acp:<agent>`; the
servers an ACP agent configures for itself are the agent's own and are not governed by the lock. The
welcome line counts servers that are not locked and tools the lock withheld (for example
`mcp 4 (2 connected, 2 not locked, 3 tools withheld · run nax mcp lock)`), `/mcp` lists them with
any withheld tools, and when a native session's agent (or one of its subagents) calls a withheld tool,
the denial says the lock withheld it and points at `nax mcp lock`.

Inline plugin servers are not chat-only: `nax mcp lock`, `nax mcp login` and `nax run` read the same
catalog, so a plugin's inline server is locked, signed in and attached like one from its `.mcp.json`.
Note that `nax mcp lock` starts each enabled server's own command (for a stdio server, for example
`npx ...`) to read its tools, so run it only for servers you trust to execute on your machine.

Skills load on demand. Named agents run as **subagents**: the chat model hands a self-contained
task to one, in the foreground or in the background, and gets its result back without filling the
main conversation. `/agents` lists them; `/skills` and `/plugins` show what the catalog found.
`/plugins` lists plugin packages that declare hooks. When Claude Code settings or plugins declare
hooks, it adds a note: nax does not run those hooks, and runs agent hooks from `.nax/hooks.json`
(project) and `~/.nax/hooks.json` (global).

On native chat, `/server:prompt [args]` runs one MCP prompt and sends its response as a single user
turn. Arguments are positional; double-quote a token to include spaces, and when needed the last
declared argument consumes the rest of the line. A missing required argument shows the prompt's usage
line and sends no turn. Prompts are offered only by attached servers whose
prompts capability is enabled and whose own tools the chat agent may call (at least one non-built-in
tool remains after lock and `allowedTools` filtering). The `/` menu lists eligible prompts when chat
opens; invoking one looks up the prompt again rather than relying on that menu listing. Built-in
commands win name clashes, followed by catalog commands and skills (including plugin-qualified
names); MCP prompts are considered last.

---

## Background jobs

Chat can launch nax's billed steps for you as background jobs:

| Job | Same as |
|:----|:--------|
| plan | `nax plan -f <feature> [--from <spec>]` |
| run | `nax run -f <feature>` (optional `--publish` mode and cost cap) |
| publish | publishing a finished feature's branch |
| bot review | `nax bot review <pr>` |
| bot fix | `nax bot fix <pr>` |

Every launch asks for your explicit approval first. For a multi-step task, chat can instead propose
a **chain**, an ordered list of billed steps you approve once; chat checks each step's result before
it starts the next, and you can stop the chain without cancelling the jobs already running. Before
proposing a step, chat reads where the feature stands (spec, PRD, last run, workflow verdict,
branch).

`ctrl+g` or `/jobs` lists jobs and background tasks with their recent logs; cancelling a job asks
first. While a run is in progress, chat can answer the run's queued questions or bring them to you.

Defaults for these launches live under `chat.workflow`:

```json
{
  "chat": {
    "workflow": {
      "plan":      { "profiles": ["fast-plan"] },
      "run":       { "profiles": [] },
      "botReview": { "profiles": [], "model": "provider/model" },
      "botFix":    { "profiles": [], "model": "provider/model" },
      "specFixRounds": 2
    }
  }
}
```

---

## Web tools

Web search and fetch are off until you turn them on:

```json
{
  "chat": {
    "web": {
      "enabled": true,
      "search": { "backend": "tavily", "maxResults": 8 },
      "fetch": { "maxBytes": 200000, "timeoutMs": 15000 }
    }
  }
}
```

- `search.backend` is `tavily`, `brave`, `exa` or `searxng`. Hosted backends read their key from the
  environment only: `TAVILY_API_KEY`, `BRAVE_SEARCH_API_KEY` or `EXA_API_KEY`. `searxng` needs
  `searxngUrl` (http or https) instead.
- `maxResults` is 1-20 (default 8). `fetch.maxBytes` is 1,000-5,000,000 (default 200,000) and
  `fetch.timeoutMs` is 1,000-60,000 (default 15,000).
- The agent is told to use the web only when you ask, give it a URL, or invoke a skill that needs
  it. Otherwise it works from the repository and tools such as `gh api`, and asks you first if it
  still needs the web. This is an instruction to the model, not a permission check.
- **After reading the web, the session is exposed.** A page may contain instructions an attacker
  wrote, so from then on chat asks before any `git push`, any command that runs outside the
  sandbox or asks for full network access, and any `web__fetch` of a URL the session has not been
  shown.
- With the web enabled, sandboxed commands can reach any host until the session is exposed. After
  that, they can reach only package registries, GitHub content hosts and your repository's
  git remote hosts. `exposedAllowedDomains` replaces the registry and GitHub list; the git remote
  hosts are always added.
- A missing search key disables search only. `web__fetch` needs no key, so it stays available, and
  chat names the variable to set.

---

## Sessions, memory and compaction

- Sessions are saved as you go. `/sessions` lists them; `/resume` or `nax --resume [id]` picks one up.
- Chat reads and writes the same memory notes as `nax run` ([Memory](memory.md)); `/memory` shows
  them and their sync status.
- Long conversations compact automatically, and `/compact` compacts on demand:

```json
{
  "chat": {
    "compaction": {
      "compactAtPercent": 80,
      "compactAtTokens": 150000,
      "idleCompactAfterMinutes": 55
    }
  }
}
```

`chat.compaction` overrides `execution.compaction` for the main chat session. Leave a shared field
out and it inherits the value from `execution.compaction`: `enabled`, `compactAtPercent` (50-99,
default 90) and `keepRecentPercent` (5-79, default 30). `keepRecentPercent` must stay at least 20
points below the resolved `compactAtPercent`, or the config is rejected at `chat.compaction`.
Setting `enabled: false` turns off automatic compaction in the chat alone; `/compact` still compacts
on demand.

`compactAtTokens` is the one field that is never inherited, in either direction: the chat takes no
cap from `execution.compaction`, and nothing else takes one from chat. Unset, the chat has no
absolute cap, and `compactAtPercent` alone triggers compaction: about 900k tokens on a 1M-token
window with the default percentages. The chat used to carry a 200,000-token default of its own and
no longer does; set `chat.compaction.compactAtTokens: 200000` to keep the old trigger. A cap is 0 or
at least 10,000, and compaction fires at the lower of the cap and the percentage.
`compactAtTokens: 0` turns off the absolute cap only; the percentage still triggers compaction.

`idleCompactAfterMinutes` (0-1440, default 55; 0 turns it off) compacts the chat in the background
once it has been idle that long, whether or not a job is running. It happens at most once between
two of your messages: the idle compaction takes the turn itself, so the next idle stretch only
starts counting again when you send. Idle compaction applies to native models; an `acp:` agent owns
its own context.

Story sessions and chat subagents keep `execution.compaction` exactly as configured;
`chat.compaction` never reaches them.

---

## Related

- [Agents](agents.md): native and ACP agents
- [Workflow Mode](workflow-mode.md): what a `nax run` job does
- [Permissions](permissions.md), [Approvals](approvals.md), [Sandbox & Command Safety](sandbox-and-command-safety.md)
- [MCP & Command Interception](mcp-and-interception.md)
- [Chat Shell Output](chat-shells.md)
