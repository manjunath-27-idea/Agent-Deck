# Agent Deck swarm plugin

OpenCode plugin that connects your OpenCode sessions to the Agent Deck VS Code
extension over its loopback **bridge** (protocol v2). The Agent Deck extension
writes `~/.agent-deck/bridge.json` while it runs; the sidebar inside VS Code is
the only Agent Deck UI — there is no browser page.

The plugin does two jobs:

1. **Orchestrator tools.** It gives the main OpenCode session (the
   orchestrator / coordinator) tools to deploy and maintain workers inside Agent
   Deck's queue/worktree engine, and gives everyone the shared board.
2. **Live session feed.** It observes the OpenCode event stream, measures the
   exact context-window usage of each session, and pushes a snapshot to
   `POST /api/bridge/sessions` (debounced, heartbeat every 20 s). The Agent Deck
   sidebar uses that feed for the **tokens-left countdown**, the orchestrator
   card, activity lines, touched files, links, skills and side questions.

## Tools

| Tool | Who uses it | What it does |
| --- | --- | --- |
| `swarm` | coordinator (and workers, to add helpers) | `status`, `models`, `title`, `add`, `kill`, `model` |
| `post_message` | everyone | post to the shared board; `@name` wakes a sleeping worker or queues for a busy one; `@all`, `@coordinator` |
| `read_board` | everyone | read board history (`since`, `limit`) |
| `swarm_wait` | coordinator only | long-poll until a post mentions you (or the timeout ends) |

`swarm add` accepts `name`, `brief` (required), plus optional `role`
(`feature|fix|review|tests|docs|refactor|research|ui`), `model`, `isolate`
(own git worktree), `folder`, `tasks: [...]` or `n` to deploy several copies as
`<name>-1..N`. The brief is posted to the shared board automatically.

## Install

Agent Deck can copy this folder for you: Command Palette → **Agent Deck:
Install OpenCode Swarm Plugin**. The same command also installs the `/plan` and
`/teamwork` slash commands into `~/.config/opencode/commands/`. Or copy the
folder manually to:

- Windows: `%USERPROFILE%\.config\opencode\plugins\agent-deck-swarm\`
- macOS / Linux: `~/.config/opencode/plugins/agent-deck-swarm/`

The slash-command templates live in `commands/plan.md` and `commands/teamwork.md`
at the root of the Agent Deck project; copy them to `commands/` under the same
OpenCode config folder.

OpenCode loads plugins and commands for new sessions (restart the OpenCode background
service / your OpenCode session if the tools or `/plan` + `/teamwork` do not show up yet).
Make sure the Agent Deck extension is installed and activated in VS Code so the bridge file
and loopback server exist.

## Typical coordinator flow

1. `swarm { action: "status" }` — see what is already running.
2. `swarm { action: "title", title: "..." }` — name the swarm after the goal.
3. `swarm { action: "add", name: "parser", role: "feature", brief: "...", isolate: true }` — deploy only the workers this job needs.
4. `swarm_wait { since: <head> }` — wait for their reports.
5. `post_message { text: "@parser please also handle ..." }` — wake a worker with a follow-up.
6. `swarm { action: "kill", name: "parser" }` — retire a worker when done.

## Bridge requirements

- Agent Deck extension running in VS Code, bridge file at
  `~/.agent-deck/bridge.json` (or `AGENT_DECK_BRIDGE_FILE`).
- Protocol `2`; all bridge requests send the token in `x-agent-deck-token` and
  talk to `127.0.0.1:<port>` only.
- Context usage is read from the local OpenCode service API
  (`GET /api/experimental/session/{id}/context/usage`, Basic auth
  `opencode:<password>` from `~/.local/state/opencode/service.json`) when
  available; otherwise the feed falls back to the model's context limit and
  step tokens and the sidebar shows an `est.` tag.
