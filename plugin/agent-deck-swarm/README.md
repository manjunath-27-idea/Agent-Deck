# Agent Deck plugin for OpenCode

Standalone, auto-starting Agent Deck deck for OpenCode. There is **no VS Code
extension or bridge required** — when OpenCode starts it loads this plugin and
the deck appears in OpenCode's own sidebar (`sidebar.content` slot). Nothing
needs to be opened or enabled in VS Code.

The plugin folder has two OpenCode parts:

- `index.js` — server part:
  1. **Session feed.** It observes the OpenCode event stream, measures the exact
     context-window usage of each session, and writes a live snapshot (debounced,
     heartbeat every 20 s) to `~/.agent-deck/native-feeds/feed-<hash>.json`
     (one feed per project folder). The TUI sidebar reads it for session status,
     the orchestrator card, token countdown, tool activity, touched files,
     links, skills and side questions. It also mirrors the feed to the legacy
     Agent Deck bridge if one exists, but that is optional.
  2. **Orchestrator tools** (board + swarm helper): `swarm`, `post_message`,
     `read_board`, `swarm_wait`. These use the optional bridge when it is
     available; the standalone deck does not depend on them.
- `tui.tsx` — TUI part: renders Agent Deck inside OpenCode's sidebar. Every 2 s it
  - polls the local OpenCode service API (descriptor in
    `~/.local/state/opencode/service.json`, Basic auth) for agents, sessions
    and active status, and creates/delegates sessions natively;
  - reads the live feed written by `index.js`;
  - falls back to direct filesystem discovery of agents if the service API is
    not reachable.

  The sidebar shows header (`◈ Agent Deck`, status, `+ New`, `▾`), orchestrator
  line, and the sections with counts, zero-count empty lines, per-section `▾`
  (Hide section / See all N / Customize sections…), and clickable rows (agent
  dialog, worker/subagent session, artifacts/documents/uploads, links and PRs,
  modified files, skills, questions). Command palette entries: **Agent Deck: New
  agent**, **Customize sections**, **Swarm board**.

## Agents come from OpenCode

There are no Agent Deck role presets. The **Agents** section is the real list of
OpenCode agents, discovered from the running OpenCode service and merged with a
local scan of custom agent files:

- `~/.config/opencode/agents/**/*.md` (global custom agents)
- `<project>/.opencode/agents/**/*.md` (project custom agents)
- built-in OpenCode agents (`build`, `plan`, `general`, `explore`, …)

Items are tagged `custom` (amber ◆) vs `default` (◇) with origin, mode, file
path and description in the agent dialog. The **Agents** section stays live even
if the local service is still starting.

## Delegating work (`+ New` or an agent's dialog)

1. Pick an OpenCode agent (custom agents first, then built-ins) — or press
   **+ Delegate a task** in an agent's dialog.
2. Enter the task. The plugin creates a real OpenCode session with
   `POST /api/session` (`agent`, `title`, project folder, metadata
   `agentDeck.worker = true`) and starts it with
   `POST /api/session/{id}/prompt`.
3. The worker immediately appears under **Subagents** (and its task under
   **Goals**) in the deck. Click it to jump to its session; it behaves like any
   other OpenCode session.

## Install

The live copy is at:

- Windows: `%USERPROFILE%\.config\opencode\plugins\agent-deck-swarm\`
- macOS / Linux: `~/.config/opencode/plugins/agent-deck-swarm/`

OpenCode loads plugins for new sessions and watches local plugin sources, so the
deck normally hot-loads into a running OpenCode TUI within a second or two. If
the sidebar block does not show up, start a new OpenCode session or restart the
OpenCode service. For a TUI debug trace, set `AGENT_DECK_TUI_DEBUG=1` or create
`~/.agent-deck/tui-debug.flag`; the plugin then appends to
`~/.agent-deck/tui-debug.log`.

The `/plan` and `/teamwork` slash commands live in
`~/.config/opencode/commands/` (templates in the Agent Deck repo `commands/`).

## Tools

| Tool | Who uses it | What it does |
| --- | --- | --- |
| `swarm` | coordinator (and workers, to add helpers) | `status`, `models`, `title`, `add`, `kill`, `model` |
| `post_message` | everyone | post to the shared board; `@name` wakes a sleeping worker or queues for a busy one; `@all`, `@coordinator` |
| `read_board` | everyone | read board history (`since`, `limit`) |
| `swarm_wait` | coordinator only | long-poll until a post mentions you (or the timeout ends) |

## Optional bridge

Only needed for the shared board, agent logs and `swarm` tools: the legacy
Agent Deck bridge at `~/.agent-deck/bridge.json` (or `AGENT_DECK_BRIDGE_FILE`).
Without it the deck still starts, lists agents/sessions/subagents/goals/files,
and can create and delegate new agent sessions natively.

## Debug / data files

- `~/.agent-deck/native-feeds/` — live per-project feeds written by `index.js`.
- `~/.agent-deck/tui-debug.log` — trace when `AGENT_DECK_TUI_DEBUG=1` or
  `~/.agent-deck/tui-debug.flag` exists.
- `~/.local/state/opencode/service.json` — local OpenCode service URL + password
  used by the TUI plugin.
