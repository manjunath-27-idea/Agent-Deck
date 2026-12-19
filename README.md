# Agent Deck — Orchestrator & Swarm Sidebar for VS Code

Agent Deck turns **your main OpenCode session into an orchestrator** that deploys, steers
and retires worker agents for the job at hand — and shows everything both in a **right-side
VS Code sidebar panel** (Activity Bar → Agent Deck) and **inside OpenCode's own TUI
sidebar** (the plugin's `tui.tsx` part renders the same sections below OpenCode's built-in
sections). There is no browser UI and no separate Agent Deck window.

A small OpenCode plugin (`plugin/agent-deck-swarm`) gives the orchestrator four tools —
`swarm`, `post_message`, `read_board`, `swarm_wait` — and pushes a live session feed to
the extension over a loopback **bridge protocol** (`~/.agent-deck/bridge.json`, HTTP on
`127.0.0.1`). The extension ships two OpenCode slash commands, **`/plan`** and
**`/teamwork`**, so you can activate Agent Deck from inside OpenCode. The extension
spawns and manages the workers the orchestrator asks for; the orchestrator maintains
them (assigns work, wakes them with `@name` mentions, reads their reports, retires them).
Workers are never created by hand.

```
/plan <goal>       →  plan-only breakdown: worker briefs, risks, next prompt (no workers yet)
/teamwork <goal>   →  activate Agent Deck: the session becomes the orchestrator and deploys the swarm
```

## Requirements

- **VS Code** 1.85 or newer (desktop).
- **OpenCode CLI** 2.5.1 or newer, installed and authenticated (`opencode` on `PATH`, or
  set `agentDeck.executable`). The CLI is what runs every worker process.
- **Node.js 22+** on your `PATH` only if you package the VSIX from source (VS Code bundles
  its own Node for the extension host). `git` is recommended for worktree isolation and the
  *Modified Files* section.
- **Windows 10/11** is the reference platform; macOS/Linux paths are handled where
  practical.

## Install from GitHub

### 1. Get the project

```powershell
git clone https://github.com/manjunath-27-idea/Agent-Deck.git
cd Agent-Deck
```

### 2. Build and install the VS Code extension (VSIX)

No `npm install` is needed — the extension has no runtime dependencies.

```powershell
npx --yes @vscode/vsce package --no-dependencies
code --install-extension agent-deck-0.2.0.vsix
```

(or in VS Code: **Extensions → `…` → Install from VSIX…**, then reload the window when
prompted). The VSIX bundles the extension, the OpenCode plugin and the `/plan` +
`/teamwork` command templates, so the next step can install everything from inside VS
Code.

### 3. Install the OpenCode plugin and slash commands

In VS Code, open the Command Palette (`Ctrl+Shift+P`) and run:

> **Agent Deck: Install OpenCode Swarm Plugin**

That single command copies:

| Files | Installed to (global OpenCode config) |
| --- | --- |
| `plugin/agent-deck-swarm/index.js`, `tui.tsx`, `README.md` | `~/.config/opencode/plugins/agent-deck-swarm/` |
| `commands/plan.md`, `commands/teamwork.md` | `~/.config/opencode/commands/` |

`index.js` is the orchestrator tool/session-feed part; `tui.tsx` is the OpenCode TUI part
that renders Agent Deck inside OpenCode's own sidebar (`sidebar.content` slot). OpenCode
hot-reloads local plugin sources, so adding `tui.tsx` to an already-running TUI normally
takes effect within a second or two; if not, restart OpenCode.

On Windows `~` is `%USERPROFILE%` (so `%USERPROFILE%\.config\opencode\…`); on macOS/Linux
it is `~/.config/opencode/…`.

#### Manual install (without the Command Palette)

**PowerShell (Windows)**

```powershell
$cfg = "$env:USERPROFILE\.config\opencode"
New-Item -ItemType Directory -Force "$cfg\plugins\agent-deck-swarm", "$cfg\commands" | Out-Null
Copy-Item "plugin\agent-deck-swarm\*" "$cfg\plugins\agent-deck-swarm" -Recurse -Force
Copy-Item "commands\plan.md", "commands\teamwork.md" "$cfg\commands" -Force
```

**bash / zsh (macOS, Linux, Git Bash)**

```bash
cfg="$HOME/.config/opencode"
mkdir -p "$cfg/plugins/agent-deck-swarm" "$cfg/commands"
cp plugin/agent-deck-swarm/* "$cfg/plugins/agent-deck-swarm/"
cp commands/plan.md commands/teamwork.md "$cfg/commands/"
```

OpenCode loads plugins and commands for **new sessions**. If the `swarm` tools or
`/plan` + `/teamwork` do not show up, start a new OpenCode session or restart the
OpenCode background service (`opencode` service — e.g. end the `opencode` process or
restart the OpenCode app).

### 4. Open the Agent Deck sidebar

Click the **Agent Deck** icon in the VS Code Activity Bar (left rail), or run
**Agent Deck: Focus Agent Deck Sidebar** from the Command Palette. On activation the
extension starts its loopback bridge and writes `~/.agent-deck/bridge.json`. The sidebar
shows its idle screen with a bridge liveness line (`Bridge idle` until the plugin pushes
its first feed).

> Installed the VSIX while VS Code was already open? Run **Developer: Reload Window** so
> the new extension activates and writes the bridge file.

### 5. Connect OpenCode

Open a terminal in the **project folder you want to work on** and start OpenCode (or
reuse a session in that folder):

```powershell
opencode
```

Keep the VS Code window with the Agent Deck sidebar open. With the plugin loaded, the
session feed reaches the bridge and the sidebar replaces the idle screen with the
**orchestrator card** (title, status pill, model, folder, live **tokens-left countdown**).
That's the full connection: VS Code extension ⇄ `~/.agent-deck/bridge.json` ⇄ OpenCode
plugin.

The same state now also renders **inside OpenCode itself**: the TUI sidebar shows an
**Agent Deck** block (status dot, orchestrator line, `+ New`, `⋯`) followed by all 11
sections (zero-count sections included) below OpenCode's built-in sidebar sections. Click
a row to open the agent log in a TUI dialog, open a file in VS Code beside the editor, or
open a link in the browser. Commands available from the OpenCode command palette:
**Agent Deck: New agent**, **Agent Deck: Customize sections**, **Agent Deck: Swarm board**;
the plugin also registers the global slash commands `/agent-deck` and `/swarm-board`.

The deck is **scoped to the project folder of the session on screen**: opening another
session in the same project shows the same deck, opening a session in a new project starts
with an empty deck, and switching back restores that project's state. Changing the model
of a session rebuilds its context meter from the new model's window. While a file or diff
panel is open in OpenCode, a slim **◈ Agent Deck  Back to deck  + New** bar appears at the
bottom of the main pane: **Back to deck** closes the panel and reveals the Agent Deck
sidebar, **+ New** does that and starts the new-agent flow.

## Activate Agent Deck in OpenCode (`/plan` and `/teamwork`)

Agent Deck activates when **your OpenCode session uses the swarm tools** — and the two
slash commands are the easiest way to trigger that. They run inside OpenCode's prompt box
(not a terminal shell).

### `/plan <goal>` — plan the swarm first (optional)

```text
/plan add rate limiting to the public API with tests and docs
```

- Runs with OpenCode's `plan` agent and is **planning only** — it does not deploy workers,
  edit project files, or post to the board.
- If the `swarm` tool is available it reads `swarm status` to see the current board.
- Returns: the goal and definition of done, one self-contained brief per worker (`name`,
  `role`, `brief`, `isolate`), shared files / ordering constraints / risks, and the exact
  `/teamwork <goal>` prompt to run next.

### `/teamwork <goal>` — activate Agent Deck

```text
/teamwork add rate limiting to the public API with tests and docs
```

- Runs in your current primary OpenCode session, which becomes the **Agent Deck
  orchestrator**. With no argument it uses the current conversation as the goal.
- If the `swarm` tool is missing (plugin not loaded), it stops and tells you to install
  the VSIX, run **Agent Deck: Install OpenCode Swarm Plugin**, open the sidebar, then start
  a new OpenCode session and run `/teamwork` again.
- Otherwise it activates the swarm:
  1. `swarm { action: "status" }` — inspect the existing board and workers.
  2. `swarm { action: "title", title: "…" }` — name the swarm.
  3. `swarm { action: "add", name, role, brief, isolate }` — deploy only the workers the
     job needs (`isolate: true` for parallel edits or a git repo; `tasks: [...]` or `n`
     for several copies).
  4. Reports that the swarm is live — everything is visible in the Agent Deck sidebar
     (orchestrator card, tokens-left countdown, Subagents, Background Tasks, Goals, board).
  5. Coordinates through `swarm_wait`, `read_board`, `post_message` (`@name` wakes a
     worker, `@coordinator` reaches the orchestrator) and `swarm { action: "kill", name }`.
  6. Verifies the combined result when workers report, runs the relevant tests, and gives
     you a short final report with files changed and follow-ups.

### Typical first run

1. Open your project folder in VS Code; open the **Agent Deck** sidebar.
2. Start `opencode` in the same folder (with the plugin installed).
3. Run `/plan <goal>` to break the job into worker briefs, then `/teamwork <goal>`.
4. Watch the sidebar: the orchestrator card's **tokens-left countdown** ticks down as the
   session fills; each worker appears under **Subagents** / **Background Tasks** with its
   role, live activity, token chip and log.
5. Open **Swarm board** to read the orchestrator ↔ worker conversation, or post as
   `@operator` to steer them.

You can also skip `/plan` and use `/teamwork <goal>` directly, or simply ask your session
in plain language to use the swarm tools.

## What the sidebar shows

- **Idle screen** — minimal, opencode-style welcome with *Swarm board*, *Install swarm
  plugin*, *Refresh* and a bridge liveness line. The header stays compact.
- **Orchestrator card** — the main OpenCode session that is running the swarm:
  - title, `Working` / `Idle` / `Retrying` pill, model, folder, steps, cost;
  - **token countdown** — `148k tokens left · of 200k · compacts at 170k`, a gauge with a
    compaction-trigger tick, `used / % of window / until compaction`, color-coded
    `ok → warn → crit`, an `est.` tag when the OpenCode context-usage endpoint was not
    available, and an explicit unknown state until the first measurement;
  - a live activity line (`Running edit · README.md`, `Thinking…`, `Waiting for
    permission · …`, `Retrying · …`, or the orchestrator's last reply when idle) with a
    ticking elapsed time.
- **Quick actions** — `＋ New agent`, `Swarm board` (with board-head badge),
  `■ Stop all`, `☰ Customize sections` (shows `N hidden` when sections are unchecked).
- **Grouped sections** (cards, each with a count, a `⋯` options button, and `See all N` /
  `Show less` when overflowing). Once an OpenCode session is connected, every section stays
  visible even when empty — count `0` plus an empty-state line — until you hide it. The
  `⋯` menu offers **Hide section**, **See all N / Show less** and **Customize sections…**;
  hiding from it persists and shows `N hidden` on the quick action.
  - **Subagents** — Agent Deck workers and observed child sessions, sorted active →
    queued → done → failed, with ✓ / ○ / ✕ / ◌ glyphs, role tag, activity line, elapsed
    time, and a per-agent token-spend `left` chip; inline `Stop` / `Log` actions.
  - **Background Tasks** — running/queued workers and busy observed sessions with live
    activity and elapsed timers.
  - **Goals** — the swarm title plus each worker's brief headline.
  - **Artifacts** — files touched by the orchestrator and its workers.
  - **Modified Files** — real `git status` of the active workspace repo (`M`, `U`, `A`,
    `D`, `R`); clicking a row opens the file in VS Code.
  - **Documents**, **Links** (external links open in the browser; only `http(s)`),
    **Pull Requests**, **Side Questions**, **Skills Used**, **Uploads**.
  - Clicking an agent row opens its raw **log drawer**; artifacts/modified files open in
    the editor **beside** the current editor group (`ViewColumn.Beside`, preview tab).
- **Customize Sections** — an 11-row checklist (Pull Requests, Subagents, Side
  Questions, Background Tasks, Goals, Documents, Artifacts, Links, Modified Files,
  Uploads, Skills Used) with live counts, persisted per webview, plus *Reset to
  defaults*.
- **Swarm board drawer** — the shared message board (`#seq`, author, time, `STATUS`
  tag). The operator can post as `@operator`; mention `@name` to wake a worker,
  `@coordinator` to reach the orchestrator. Drafts survive state pushes; Escape closes.
- **New agent modal** — the manual fallback for ad-hoc root agents: eight role presets,
  folder picker, worktree isolation toggle, task/title/model, `Ctrl+Enter` to deploy.
- **Agent log drawer** — live raw log of a worker, with *Reveal folder*, *Run again*,
  *Delete*, *Copy* and *Stop* depending on status.
- **Status bar** — running/queued counts plus the orchestrator's remaining tokens
  (`· 148k left`).
- **Warning / toast banner** — missing CLI, missing file, copy confirmation, errors.

## How it works

```
┌──────────────────────────── opencode (main session) ───────────────────────────┐
│  agent-deck-swarm plugin · /plan · /teamwork                                   │
│   • index.js: tools swarm · post_message · read_board · swarm_wait              │
│   • index.js: observes sessions/events, measures context usage, pushes a feed  │
│   • tui.tsx: Agent Deck sections inside OpenCode's own TUI sidebar             │
└───────────────┬─────────────────────────────────────────────▲──────────────────┘
                │ HTTP + token (bridge.json)                   │ POST /api/swarm, /api/board, /api/bridge/sessions
                ▼                                              │ GET /api/bridge/sidebar, /api/bridge/log, /api/board
┌──────────────────────────── VS Code extension host ───────────────────────────┐
│  MissionServer (loopback bridge only — no browser routes)                     │
│  AgentManager — queue, worktrees, logs, swarm board, bridge feeds, orchestrator │
│  AgentDeckProvider — right-side sidebar webview (media/main.js + style.css)     │
└────────────────────────────────────────────────────────────────────────────────┘
```

- **OpenCode TUI sidebar** — `tui.tsx` polls `GET /api/bridge/sidebar?dir=<session folder>`
  every 2 s and renders the Agent Deck block into `sidebar.content`, so the features appear
  inside OpenCode's own interface without a separate window. The scope follows the session
  on screen, so every session of the same project shares one deck and a new project starts
  empty. Section visibility and "see all" expansion persist in the TUI plugin store.
  Clicking a subagent opens its log in a TUI dialog (or the child session); files call
  `POST /api/bridge/open` to open in VS Code beside the editor; links/PRs open in the
  browser; `+ New` walks through task → role → folder → worktree and calls
  `POST /api/action { type: "spawnAgent" }`; `⋯` opens Hide section / See all / Customize
  sections… (same choices as the VS Code sidebar). While a file/diff panel (or the
  full-screen diff route) is open, an `app` slot bar shows **Back to deck** and **+ New**:
  both close the panel and reveal the sidebar, `+ New` also starts the new-agent flow.

- **Orchestrator selection** — tracked per project scope: an explicit coordinator wins;
  otherwise the scope keeps its sticky orchestrator. If the sticky session has run a swarm
  it stays pinned until it disappears; if it has not, a session that runs a swarm takes
  over, and without any swarm user it stays pinned while other sessions get busy. A fresh
  pick prefers the session that used the swarm tools, then one in the workspace directory,
  then busy, then most recent. Top-level sessions beat child
  sessions. Agent Deck workers (created via `swarm add` or the modal) are excluded.
- **Session feed** — the plugin hydrates recent sessions via `ctx.session.list`, enriches
  each session with context-window usage from the OpenCode service API
  (`GET /api/experimental/session/{id}/context/usage`, Basic auth
  `opencode:<password>` from `~/.local/state/opencode/service.json`) with a model-limit
  estimate as fallback, tracks activity, touched files, links, skills and pending
  questions, and debounces `POST /api/bridge/sessions` (complete snapshot per feed,
  heartbeat every 20 s). The extension merges feeds newest-wins, prunes feeds older than
  15 minutes, and treats the bridge as alive for 60 s after the last feed.
- **Workers** — `swarm add` from the orchestrator creates Agent Deck agents (role preset,
  brief, own worktree when requested, optional model). They run as local `opencode run`
  processes under the queue/worktree engine; their reports go to the shared board, not
  into the orchestrator's context.

## Use it

### Let the orchestrator run the swarm (default)

The orchestrator drives everything through four tools:

| Tool | Who calls it | What it does |
| --- | --- | --- |
| `swarm` | coordinator (workers may add helpers) | `status`, `models`, `title`, `add`, `kill`, `model` |
| `post_message` | everyone | post to the shared board; `@name` wakes a sleeping worker or queues for a busy one; `@all`, `@coordinator` |
| `read_board` | everyone | read board history (`since`, `limit`) |
| `swarm_wait` | coordinator only | long-poll until a post mentions you (or any post with `mentions_only:false`), up to the timeout |

`swarm add` accepts `name`, `brief` (required), plus optional `role`
(`feature|fix|review|tests|docs|refactor|research|ui`), `model`, `isolate` (own git
worktree), `folder` (omit for the coordinator's folder), and `tasks: [...]` or `n` to
deploy several copies (`<name>-1`, `<name>-2`, …).

Typical coordinator flow:

1. `swarm { action: "status" }` — see what is already running.
2. `swarm { action: "title", title: "Auth fix swarm" }` — name the swarm (shows as the
   board title and top Goal).
3. `swarm { action: "add", name: "parser", role: "feature", brief: "...", isolate: true }`
   — deploy only the workers this job needs.
4. `swarm_wait { since: <head> }` — wait for worker reports on the board.
5. `post_message { text: "@parser please also handle ..." }` — steer or wake a worker.
6. `swarm { action: "kill", name: "parser" }` — retire a worker when done.

Every worker the orchestrator adds appears in **Subagents** / **Background Tasks** with
its own role tag, live activity, token countdown chip and log; the orchestrator's card
shows the live **tokens left** countdown as its context fills.

### Operator controls in the sidebar

- **Swarm board** — read the conversation between the orchestrator and workers; post to
  the board as `@operator` (mention `@coordinator` to wake the orchestrator, `@name` for
  a worker).
- **Subagent row → Log** — read a worker's raw log; **Stop** stops it; terminal workers
  can be **Run again** or **Delete**d from the log drawer.
- **Modified Files / Artifacts / Documents / Uploads** — click to open the file in VS
  Code beside the current editor; **Links / Pull Requests** open in the system browser.
- **Customize sections** — hide sections you don't care about; reset restores all 11.
- **＋ New agent** — optional manual deploy of an ad-hoc root agent (role, folder,
  worktree isolation, task, title, model). You do not need this for swarm workers.
- **Stop all** — stop every running/queued Agent Deck agent.

## Settings (`agentDeck.*`)

| Setting | Default | Meaning |
| --- | --- | --- |
| `agentDeck.executable` | `""` | Path to `opencode`. Empty = auto-detect (npm global install, `%LOCALAPPDATA%\opencode\bin`, `~/.opencode/bin`, then `PATH`). |
| `agentDeck.defaultModel` | `""` | Passed as `--model provider/model` when a worker/model leaves Model empty. |
| `agentDeck.maxParallel` | `1` | How many Agent Deck agents may run at once (1–8). 1–2 recommended on 4 GB RAM — each worker is a full opencode process. |
| `agentDeck.isolateByDefault` | `true` | Pre-check the git worktree option for git repos in the New agent modal. |
| `agentDeck.worktreeRoot` | `""` | Where worktrees live. Empty = the extension's global storage folder. |
| `agentDeck.autoApprove` | `true` | Passes `--auto` so unattended workers don't stall on permission prompts. |
| `agentDeck.extraArgs` | `[]` | Extra arguments appended before the prompt on every run. |
| `agentDeck.notifyOnFinish` | `true` | Show a VS Code notification when an agent finishes or fails (stopped agents never notify). |

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Sidebar stays on `Bridge idle` | Open a terminal in the project folder and start `opencode` (a session must be running for the plugin to push a feed). Confirm `%USERPROFILE%\.config\opencode\plugins\agent-deck-swarm\index.js` exists and restart OpenCode / start a new session. |
| Agent Deck block missing from OpenCode's TUI sidebar | Confirm `%USERPROFILE%\.config\opencode\plugins\agent-deck-swarm\tui.tsx` exists (run **Agent Deck: Install OpenCode Swarm Plugin** again) and restart OpenCode. If the block says `Offline`, open the Agent Deck sidebar in VS Code so the bridge runs. Set `AGENT_DECK_TUI_DEBUG=1` or create `~/.agent-deck/tui-debug.flag` for a trace at `~/.agent-deck/tui-debug.log`. |
| `/plan` and `/teamwork` do not appear in OpenCode | Check that `plan.md` and `teamwork.md` are in `%USERPROFILE%\.config\opencode\commands\` (or `~/.config/opencode/commands/`). Restart the OpenCode background service or start a new session. |
| `/teamwork` says the `swarm` tool is missing | Run **Agent Deck: Install OpenCode Swarm Plugin** again, reload VS Code, then start a **new** OpenCode session (plugins load per session). |
| Sidebar still looks like the old version | **Developer: Reload Window** in VS Code; the extension activates on startup and the old window keeps the previous code. |
| `opencode` executable not found | Set `agentDeck.executable` to the full path of your `opencode` binary (e.g. `C:\Users\<you>\AppData\Roaming\npm\opencode.cmd`) or add it to `PATH`. |
| `~/.agent-deck/bridge.json` missing | It exists only while VS Code with the Agent Deck extension is running. Reload the VS Code window. |

## Bridge protocol (v2, loopback only)

The loopback server in `lib/mission-server.js` exists only so the OpenCode plugin can
talk to the running extension. It serves no HTML/JS/CSS and has no browser routes; every
request needs the per-session token (`x-agent-deck-token` header or `?token=`), compared
in constant time; anything else gets `403`. All responses are `Cache-Control: no-store`.

| Route | Purpose |
| --- | --- |
| `POST /api/bridge/sessions` | Session feed pushed by the plugin: `{ feedId, protocol: 2, directory, pid, at, sessions[] }` (≤ 768 KB). Replaces that feed's snapshot. |
| `GET /api/bridge/state` | Merged feeds, orchestrator and current git summary (debug / tests). Optional `?dir=<folder>` scopes sessions, agents and orchestrator to that project. |
| `GET /api/bridge/sidebar` | Compact state for the OpenCode TUI sidebar: orchestrator, derived sections, modified files, agents, folders, presets, counts. The TUI passes `?dir=<session folder>` so each project gets its own deck. |
| `GET /api/bridge/log?id=` | Agent log text (latest 120,000 chars) for the TUI log dialog. |
| `POST /api/bridge/open` | Open `{ path, base }` in VS Code beside the editor or `{ url }` (http/https) in the browser, triggered from the TUI sidebar. |
| `GET /api/bridge/ping`, `GET /api/swarm/ping` | `{ ok, app, pid, protocol: 2, hasPlugin }`. |
| `POST /api/swarm` | Swarm actions from the plugin tools (`status`, `title`, `add`, `kill`, `model`; `models` is answered locally by the plugin and never reaches the bridge). |
| `GET\|POST /api/board` | Shared swarm board read/post. |
| `POST /api/swarm/wait` | Coordinator long-poll (`since`, `mentions_only`, `timeout_ms`). |
| `GET /api/agent?id=`, `GET /api/diff?id=` | Agent detail (timeline, queued messages, children) / git diff. |
| `POST /api/action` | Same action vocabulary as the sidebar `postMessage` API (≤ 64 KB JSON). |
| `GET /api/events` | Optional SSE mirror of manager events (`state`, `agentEvent`, `toast`, `folderPicked`, `swarm`). |

The sidebar itself never uses HTTP: the extension and the webview communicate with
VS Code `postMessage` (`ready`, `state`, `log`, `openLog`, `openNewAgent`, `toast`,
`folderPicked`, … upward `spawnAgent`, `stopAgent`, `postBoard`, `watchLog`, `openFile`,
`openExternal`, `refresh`, `installPlugin`, …).

## Safety notes

- `--auto` lets agents edit files and run commands in their working folder without asking.
  Only point workers at folders you trust, and prefer worktree isolation for parallel
  edits. Reviewer and Researcher presets are instructed to be read-only, but the OS-level
  guarantee comes from the worktree and your own review of the diff.
- Deleting an agent removes its card, logs and descendant agents; its worktree and branch
  remain on disk (remove them with `git worktree remove <path>` and `git branch -D <branch>`
  when done). Stopping, failing or killing a worker never deletes anything.
- Closing VS Code stops running Agent Deck agents (each process tree is terminated);
  closing or hiding the sidebar does not.
- Bridge server binds `127.0.0.1` only, requires the random 256-bit token, sends no CORS
  headers, and serves no browser UI. Worker/session text is HTML-escaped in the sidebar;
  external links are restricted to `http(s)` and checked before opening in the OS browser.
- Worktree isolation keeps workers off your main checkout; `isolate` is requested per
  worker by the orchestrator's `swarm add` call or the New agent modal.

## Documentation

- `docs/SRS.md` — requirements: what Agent Deck must do.
- `docs/SDD.md` — design: how it is built (engine, bridge, sidebar UI, plugin, commands, state machine).
- `docs/SSE.md` — bridge/HTTP interface contract, session feed schema, sidebar protocol.
- `plugin/agent-deck-swarm/README.md` — plugin tools and install reference.

## Develop

- `extension.js` — activation, `AgentManager` (engine, queue, worktrees, logs, swarm
  board, bridge feeds, orchestrator selection, sections), `AgentDeckProvider` (sidebar
  webview), plugin + slash-command installer, maintenance timer.
- `commands/plan.md`, `commands/teamwork.md` — OpenCode slash-command templates copied to
  `~/.config/opencode/commands/` by the installer.
- `lib/core.js` — pure helpers (presets, argv builder, JSONL event parser, formatting); no
  `vscode` import, unit-testable with plain Node.
- `lib/swarm.js` — pure `SwarmBoard` (title, posts, mentions, summaries, persistence) and
  worker-name / author sanitizers; no `vscode` import.
- `lib/sessions.js` — pure session/section derivation (`normalizeSession`, `contextMeter`,
  `pickOrchestrator`, `parseGitStatus`, `agentState`, `deriveSections`).
- `lib/bridge.js` — bridge discovery file read/write/remove (`~/.agent-deck/bridge.json`).
- `lib/mission-server.js` — dependency-free loopback bridge/HTTP server (no browser
  routes).
- `plugin/agent-deck-swarm/index.js` — OpenCode plugin: tools + live session feed +
  context-usage measurement.
- `plugin/agent-deck-swarm/tui.tsx` — OpenCode TUI plugin part: Agent Deck inside OpenCode's
  own sidebar (`sidebar.content` slot), per-session project scope, file/diff panel bar in
  the `app` slot + command palette entries.
- `media/` — sidebar webview (`main.js`, `style.css`, `icon.svg`).
- Tests:
  - `node test/core.test.js` — unit checks for helpers (argv, parser, board, bridge,
    `contextMeter`, `normalizeSession`, `pickOrchestrator`, `deriveSections`,
    `parseGitStatus`, `dirInScope`/`dirsOverlap`).
  - `node test/plugin-feed.test.js` — loads `plugin/agent-deck-swarm/index.js` against a
    stub OpenCode context: project filtering of the session feed (hydrate/create/move) and
    context-meter rebuild on model switch (known and newly listed models).
  - `node test/smoke.js` — boots the real extension against a mocked VS Code API and drives
    the real opencode CLI through a run, a session follow-up, the FIFO queue at
    `maxParallel=1`, and git worktree isolation (needs `git` and an authenticated opencode;
    about 20 s).
  - `node test/integration.js` — engine + `MissionServer` integration against a compiled
    fake opencode (`test/fake-opencode.cs`, built on the fly with the .NET Framework
    `csc.exe`): bridge-only route assertions, bridge session feed → orchestrator +
    sections + git status, timeline/diff, browse folder, queued chat FIFO and drops,
    stop/kill tree, cancel, subagents, subtree delete, stale-agent recovery.
  - `node test/ui.js` — real sidebar webview harness: boots `AgentManager` +
    `AgentDeckProvider` with mocked `vscode`, captures the provider HTML, inlines
    `media/style.css` + `media/main.js` behind a tiny `acquireVsCodeApi` shim, and drives
    it in headless Chrome over the DevTools Protocol (Node 22 built-in
    `WebSocket`/`fetch`). Checks the idle screen, orchestrator card + token countdown
    (ok/warn/crit/estimated/unknown), grouped sections and signs, See all, customize
    checklist + persistence, board drawer and `@operator` posting, new-agent modal,
    log drawer, openFile/openExternal round-trips, missing-CLI banner, hostile-string
    escaping, 280 px sidebar width, live timers, and writes screenshots to
    `test/screenshots/`. Needs Chrome at
    `C:\Program Files\Google\Chrome\Application\chrome.exe` (override with `CHROME_PATH`).
  - `npm test` runs the unit tests; `npm run integration`, `npm run smoke`, `npm run ui`
    run the other suites.

Package with `npx --yes @vscode/vsce package --no-dependencies`; the result is
`agent-deck-<version>.vsix` in this folder (install via VS Code → Extensions → `…` →
*Install from VSIX…*, or `code --install-extension agent-deck-<version>.vsix`).

## License

MIT — see [LICENSE](LICENSE).
