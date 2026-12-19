# Agent Deck — Software Requirements Specification (SRS)

| Field | Value |
| --- | --- |
| Product | Agent Deck — Orchestrator & Swarm Sidebar |
| Version | 2.0 |
| Date | 2026-12-19 |
| Platform | Windows 10/11, VS Code ≥ 1.85, Node.js 22 (extension host), opencode CLI 2.5.1 |
| Status | Implemented; verified 2026-12-19 against `agent-deck-0.2.0.vsix` (live bridge + real worker smoke test) |

## 1. Purpose

Agent Deck lets one operator run a **swarm of coding agents** from VS Code. The operator's
main OpenCode session is the **orchestrator**: an OpenCode plugin gives it tools to deploy,
steer and retire workers, and Agent Deck's engine runs those workers as local `opencode`
processes with a RAM-aware queue, role presets, optional git worktrees and a shared message
board.

Everything is shown in the extension's **right-side sidebar webview** (Activity Bar →
Agent Deck). There is no browser UI and no separate Mission Control window. A loopback
**bridge protocol** connects the OpenCode plugin to the extension; the sidebar is driven by
the extension's own state pushes.

This document states **what** the product must do. Companion documents:

- `docs/SDD.md` — Software Design Document: how the requirements are realised.
- `docs/SSE.md` — bridge/HTTP and sidebar message contract.

## 2. Glossary

| Term | Meaning |
| --- | --- |
| Orchestrator | The operator's main OpenCode session, selected automatically among live sessions; it calls the swarm tools and owns the goal. |
| Worker / subagent | An Agent Deck agent created by `swarm add` or the New agent modal. It has its own session, role, brief, log and (optionally) worktree. Workers are shown under **Subagents**; observed OpenCode child sessions are also listed there. |
| Swarm | The set of workers deployed for the current job, named by `swarm title`, plus the shared board. |
| Brief | The task text a worker receives; it starts fresh and sees only its brief. |
| Board | The shared swarm message board. `@name` wakes/queues for a worker; `@coordinator` reaches the orchestrator; `@all` broadcasts. |
| Session feed | The plugin's complete snapshot of observed OpenCode sessions (`POST /api/bridge/sessions`), used for the orchestrator card, token countdown and section data. |
| Bridge | The token-gated loopback HTTP server in the extension (`~/.agent-deck/bridge.json` discovery). It serves no browser UI. |
| Tokens left | `context.limit - context.used` for the orchestrator, with a compaction trigger marker and warn/crit levels. |
| Section | A grouped sidebar card: Subagents, Background Tasks, Goals, Artifacts, Modified Files, Documents, Links, Pull Requests, Side Questions, Skills Used, Uploads. |
| Duty / turn | The life of an agent / one `opencode run` invocation. A duty may contain several turns when queued messages are delivered. |

## 3. Product context and assumptions

- **AS-1** opencode CLI is installed and authenticated locally; the Agent Deck plugin
  (`agent-deck-swarm`) and its `/plan` + `/teamwork` slash commands are installed in the
  global OpenCode config (`~/.config/opencode/plugins/agent-deck-swarm/` and
  `~/.config/opencode/commands/`) and loaded by new sessions.
- **AS-2** The host machine may have as little as 4 GB RAM. Default concurrency is **1**;
  extra workers wait in a FIFO queue.
- **AS-3** Git projects can isolate workers in worktrees. Non-git folders run directly.
- **AS-4** The operator stays in control: `--auto` is explicit, worktrees are kept on
  delete, and the UI never executes raw HTML from agent output.
- **AS-5** VS Code is the only UI runtime; no Electron app, browser tab or extra server
  runtime is installed.

## 4. User roles and stories

| ID | Story |
| --- | --- |
| US-01 | As an operator I want my main OpenCode session to act as an orchestrator that deploys the workers a job needs, without me creating them by hand. |
| US-02 | As an operator I want all agents, sections, board posts and token usage in the VS Code right-side sidebar — not a separate browser window. |
| US-03 | As an operator I want to see how much context the orchestrator has left, counting down, and when compaction is due. |
| US-04 | As an operator I want grouped, scannable sections (subagents, background tasks, goals, artifacts, modified files, links, documents, uploads, skills, side questions, pull requests) that I can customize. |
| US-05 | As an operator I want workers to report through a shared board and to wake on `@name` mentions, so the orchestrator can coordinate without polling. |
| US-06 | As an operator I want extra agents to queue instead of exhausting RAM, and to stop or retire workers safely. |
| US-07 | As an operator I want a minimal idle screen that tells me whether the bridge/plugin is connected. |
| US-08 | As an operator I want optional manual deployment of an ad-hoc root agent, without that being the normal path. |

## 5. Functional requirements

### 5.1 Orchestrator and plugin

- **FR-01** The system shall ship an OpenCode plugin (`agent-deck-swarm`) registering the
  tools `swarm` (`status`, `models`, `title`, `add`, `kill`, `model` — `models` answered
  locally from OpenCode's model list, the rest over the bridge), `post_message`,
  `read_board` and `swarm_wait`.
- **FR-02** The orchestrator shall be selected automatically among live OpenCode sessions,
  excluding every Agent Deck agent session. Preference: remembered coordinator session (or
  last chosen orchestrator), session that used the swarm tools, session in a
  workspace/custom/agent folder, busy session, most recent update; top-level sessions beat
  child sessions.
- **FR-03** The plugin shall push a complete session-feed snapshot over the bridge
  (debounced, at least a heartbeat every 20 s) containing status, model, cumulative tokens,
  context-window usage, activity, files, links, skills, side questions, last reply and
  `usedSwarm`.
- **FR-04** The extension shall merge feeds newest-wins, prune feeds older than 15 minutes,
  and consider the bridge alive for 60 s after the newest feed.
- **FR-05** The orchestrator shall be able to deploy workers with `swarm add` (name, brief,
  optional role/model/isolate/folder, `tasks[]`/`n` for several), set the swarm title,
  change a worker's model, and kill a worker. Only the coordinator may title the swarm.
- **FR-06** Workers shall report to the orchestrator through the shared board; the
  orchestrator can `swarm_wait` for mentions or new posts (default 45 s, max 120 s).
- **FR-07** Workers may add helpers, but the sidebar must never require the operator to
  create workers manually for the orchestrator to function.
- **FR-08** The extension shall ship OpenCode slash commands `/plan` (plan-only job
  breakdown, `agent: plan`, no workers deployed) and `/teamwork` (activate Agent Deck:
  deploy and coordinate the swarm for `$ARGUMENTS`); **Agent Deck: Install OpenCode Swarm
  Plugin** shall copy both to `~/.config/opencode/commands/` next to the plugin folder.
- **FR-09** The plugin folder shall include a TUI part (`tui.tsx`) that renders Agent Deck
  **inside OpenCode's own TUI sidebar** (`sidebar.content` slot) — header (`◈ Agent Deck`,
  status dot, `+ New`, `⋯`), orchestrator line, and all 11 sections with counts, empty-state
  lines, per-section `⋯` menu, clickable rows and See all/Show less. It polls
  `GET /api/bridge/sidebar?dir=<session folder>` every 2 s (the scope follows the session on
  screen, so sessions of one project share a deck and a new project starts empty), opens
  agent logs via `GET /api/bridge/log?id=` in a TUI dialog, opens files via
  `POST /api/bridge/open` (beside the VS Code editor) and URLs in the browser, deploys
  agents via `POST /api/action {type:"spawnAgent"}`, posts/reads the board via `/api/board`,
  persists hidden/see-all state in the TUI plugin store, and registers command palette
  entries **Agent Deck: New agent**, **Customize sections** and **Swarm board** plus the
  global slash commands `/agent-deck` and `/swarm-board`. While a file/diff panel or the
  full-screen diff route is open, the `app` slot shows a bar with **Back to deck** and
  **+ New** (closes the panel, reveals the sidebar, and for `+ New` starts the new-agent
  flow). When the bridge is offline it shows an offline line instead of data.

- **FR-09a** The plugin session feed and the extension snapshot shall be scoped per project
  folder: the plugin keeps only sessions whose directory is the OpenCode project folder or a
  subfolder of it, the extension filters merged sessions and agents by folder overlap for
  the requested `dir` (or the VS Code workspace folders / browsed folders when no `dir` is
  given), tracks the orchestrator per scope (sticky, preferring a session that used the
  swarm tools), and hides git status from other projects. When a session switches model,
  the plugin shall drop the old context meter and rebuild it from the new model's limits
  (and refresh exact usage).

### 5.2 Sidebar shell and idle state

- **FR-10** The Agent Deck UI shall consist of the `agentDeck.view` webview in the VS Code
  Activity Bar and the Agent Deck block inside OpenCode's own TUI sidebar (FR-09). The
  loopback server shall serve no HTML/JS/CSS and `GET /` shall return 404.
- **FR-11** The header shall show the Agent Deck mark, title, a status subtitle
  (idle / orchestrator working / counts) and the top actions `＋ New` and the board button.
- **FR-12** With no agents, no observed sessions and no feed, the sidebar shall show the
  minimal idle screen: short opencode-style copy, **Swarm board**, **Install swarm
  plugin**, **Refresh**, and a bridge line (`Bridge idle/live — …`).
- **FR-13** The status bar item shall show running/queued counts and, when the orchestrator
  context is known, `· <tokens> left`.
- **FR-14** A missing `opencode` executable shall show a warning banner with a Settings
  action; errors (missing file, failed copy) shall surface as toasts.

### 5.3 Orchestrator card and token countdown

- **FR-20** When an orchestrator is observed, the sidebar shall show its card: title,
  status pill (`Working` / `Idle` / `Retrying`, or `Failed` when idle after a failed run),
  model, folder, steps, cost, and the swarm/folder metadata.
- **FR-21** The card shall show a **token countdown**: remaining tokens as `<n>k tokens
  left`, the window size, the compaction trigger, a gauge of used context with a trigger
  tick, and a foot line with used tokens, percentage and tokens until compaction.
- **FR-22** The countdown level shall be `ok`, `warn` (≤ 25 % left) or `crit` (trigger
  reached / compacting soon), with distinct styling; an `est.` tag shall mark estimated
  usage when the OpenCode context-usage endpoint was unavailable.
- **FR-23** Until a context window is known, the card shall show an explicit unknown state
  (no fake countdown), falling back to token totals (`N in · N out`).
- **FR-24** The card shall show a live activity line (tool/edit/thinking/retry/permission)
  or the last reply when idle, with elapsed time ticking every second.
- **FR-25** If no orchestrator is observed while agents/sessions exist, the card shall be
  replaced by a missing-orchestrator notice with **Install plugin** and bridge liveness.

### 5.4 Grouped sections

- **FR-30** Sections shall render in this order: Subagents, Background Tasks, Goals,
  Artifacts, Modified Files, Documents, Links, Pull Requests, Side Questions, Skills Used,
  Uploads. Once a session is observed, every section not hidden by the operator shall
  render even when empty — count `0` plus a short empty-state line (e.g. `No artifacts yet`).
- **FR-31** Each section shall show a glyph, title, item count, a `⋯` options button, up
  to 5 (subagents) or 4 (others) rows, and **See all N** / **Show less** when there are
  more.
- **FR-32** Subagent rows shall combine Agent Deck workers and observed child sessions,
  sorted active → queued → done → failed, with state glyphs (✓ done, ○ active, ◌ queued,
  ✕ failed), role tag, activity/subline, elapsed time, a tokens-left chip when known, and
  inline **Stop** / **Log** actions.
- **FR-33** Background Tasks shall list active/queued workers and busy observed sessions
  with activity and elapsed timers.
- **FR-34** Goals shall list the swarm title and each worker brief; Artifacts/Documents/
  Uploads shall list files by source; Links/Pull Requests shall open externally (http(s)
  only); Side Questions and Skills Used shall list the orchestrator/worker entries.
- **FR-35** Modified Files shall come from real `git status --porcelain=v1` for the active
  workspace repo, showing `M`, `U`/`??`, `A`, `D`, `R` states; clicking opens the file.
- **FR-36** Clicking an agent row shall open its raw log drawer; clicking a file row
  (artifact, document, upload, modified file) shall open the file in VS Code **beside the
  current editor** (`ViewColumn.Beside`, preview), or toast `File not found: …` when
  missing.
- **FR-37** Each section's `⋯` options button shall open a menu with **Hide section**,
  **See all N** / **Show less** when the section overflows its row cap, and **Customize
  sections…**. Hiding from the menu shall persist like Customize Sections, show the
  `N hidden` badge, and the menu shall close on outside click or Escape.

### 5.5 Customize Sections

- **FR-40** A **Customize Sections** modal shall list all 11 sections in a fixed order
  with glyphs, names and live counts, each with a checkbox.
- **FR-41** Unchecking a section shall hide it immediately, show `N hidden` on the quick
  action, and persist the preference in the webview state (`vscode.setState`).
- **FR-42** **Reset to defaults** shall re-enable every section; **Done** shall close the
  modal. Preferences shall survive state pushes while the sidebar stays open.

### 5.6 Swarm board

- **FR-50** The board drawer shall show the board title, head number and messages
  (`#seq`, `@author`, time, `STATUS` tag when kind is not `post`).
- **FR-51** The operator shall be able to type a post and send it as `@operator`; drafts
  shall survive state pushes; Escape shall close the drawer.
- **FR-52** Posts shall wake mentioned workers or the coordinator; the board head badge
  on the quick action and top button shall update.

### 5.7 Queue, workers and worktrees

- **FR-60** At most `agentDeck.maxParallel` agents (default 1, range 1–8) may be `running`;
  extras stay `queued` and start oldest-first.
- **FR-61** Workers shall support the eight role presets (Feature Builder, Bug Fixer, Code
  Reviewer, Test Engineer, Docs Writer, Refactorer, Researcher, UI Polisher); reviewers and
  researchers shall be instructed to stay read-only.
- **FR-62** `isolate` shall create branch `agent/<slug>-<suffix>` and a worktree under
  `<worktreeRoot or globalStorage>/worktrees/<repo>/…`; non-git folders reject isolation.
- **FR-63** Stopping a running worker shall kill its process tree; stopping a queued worker
  shall cancel it and free the slot; stopping/failing shall drop queued chat with one
  notice and log entry.
- **FR-64** Deleting an agent shall delete its card, logs and descendants only when none is
  active; worktrees and branches are never deleted by Agent Deck.
- **FR-65** The sidebar's New agent modal shall remain available as an optional manual
  fallback (role, folder, isolate, task, title, model, `Ctrl+Enter`), with an empty-task
  toast and a `spawnAgent` message.
- **FR-66** The agent log drawer shall show live raw logs, support copy, reveal folder, run
  again and delete; the extension may open it via `openLog`.

### 5.8 Persistence, logs and web access

- **FR-70** Raw JSONL (`<id>.jsonl`), readable log (`<id>.log`) and structured events
  (`<id>.events.jsonl`) shall live under `<globalStorage>/logs`.
- **FR-71** Agent records, queued messages, hierarchy, the swarm board and the swarm title
  shall persist across extension reloads; stale `running`/`queued` agents become
  `interrupted` with queued messages dropped.
- **FR-72** Workers shall be able to fetch web pages through opencode's built-in `webfetch`;
  links found in the session feed appear under Links/Pull Requests and open only via
  `http(s)` in the OS browser.
- **FR-73** The bridge shall write `~/.agent-deck/bridge.json` with port/token/url/pid and
  remove it on shutdown when it still belongs to that process.

## 6. Non-functional requirements

| ID | Requirement |
| --- | --- |
| NFR-01 | **Memory:** default `maxParallel` = 1; the only UI runtime is the VS Code webview; no browser window or Electron shell; bridge server has no third-party dependencies. |
| NFR-02 | **Responsiveness:** a valid session feed shall update the sidebar within 300 ms after debounce; activity/elapsed timers tick every second without full re-render. |
| NFR-03 | **Persistence:** logs, board, agents and section preferences survive reload; feeds older than 15 min are pruned. |
| NFR-04 | **Security:** bridge binds `127.0.0.1`, requires a random 256-bit token on every route, serves no browser UI, sends no CORS headers, and never passes user/agent text through a shell (`spawn` with argv array, `shell:false`). |
| NFR-05 | **Safety:** deleting agents keeps worktrees/branches; read-only roles rely on prompts with worktree isolation as the practical boundary; `--auto` is configurable. |
| NFR-06 | **Accessibility:** semantic buttons, visible focus rings, aria labels, keyboard Escape for modals/drawers, reduced-motion support, WCAG AA contrast target on the VS Code dark theme. |
| NFR-07 | **Compatibility:** Windows 10/11 reference; macOS/Linux paths handled where practical. |
| NFR-08 | **Maintainability:** `lib/*` helpers remain free of `vscode` imports and unit-testable with plain Node; no build step is required for runtime assets. |

## 7. Out of scope (v2.0)

- A browser Mission Control SPA or any static/browser routes on the loopback server.
- Re-implementing an editor, LSP client or terminal (VS Code remains the editor).
- An Electron desktop shell or VS Code fork.
- A fixed standing roster of agents; workers are deployed per job by the orchestrator.
- Live mid-turn steering inside a single opencode process (messages are queued for the
  next turn; board mentions wake sleeping workers).
- Cloud sync, multi-user access, authentication beyond the localhost token.
- Automatic cleanup of worktrees/branches.

## 8. Acceptance criteria

| AC | Given / When / Then |
| --- | --- |
| AC-01 | Given the extension is active and the plugin is installed, when an OpenCode session runs, then the plugin feed reaches the bridge and the sidebar replaces the idle screen with the orchestrator card and token countdown. |
| AC-02 | Given the orchestrator calls `swarm add`, then a worker appears under Subagents/Background Tasks, its brief is on the board, and its activity/log is reachable from the sidebar. |
| AC-03 | Given a context window of 200k with 52k used and trigger 170k, then the card shows `148k tokens left`, `of 200k · compacts at 170k`, a 26 % gauge and a trigger tick at 85 %. |
| AC-04 | Given 175k used with trigger 170k, then the countdown level is crit, the card says `compacting soon`, and the gauge/trigger reflect the numbers. |
| AC-05 | Given the OpenCode context-usage endpoint is unavailable, then the countdown is estimated and shows the `est.` tag instead of pretending to be exact. |
| AC-06 | Given the sidebar at 280 px width, then no horizontal overflow occurs and every section remains readable. |
| AC-07 | Given an operator unchecks Goals in Customize Sections, then the section disappears, `1 hidden` shows, and the preference persists across state pushes; Reset restores it. |
| AC-08 | Given the operator posts to the board, then the message is attributed to `@operator`, the board head increments, and the quick-action badge updates. |
| AC-09 | Given an agent row's Log action, then the drawer opens with the real log; Copy writes it to the clipboard; closing posts `unwatchLog`. |
| AC-10 | Given a hostile session/board/file/link string, then it is rendered literally (no `<img>`, `<script>`, `<svg>` or event handlers) and `javascript:` URLs are not opened. |
| AC-11 | Given a request to any bridge route without the token, then the server responds 403; `GET /` responds 404. |
| AC-12 | Given a running worker, when Stop is invoked, then the process tree is terminated, status becomes `stopped`, and the next queued worker starts. |
| AC-13 | Given a worker with `isolate=true` in a git repo, then a worktree and branch exist and the main checkout is untouched. |
| AC-14 | Given a missing `opencode` executable, then a warning banner with Settings appears and deploy attempts fail with the CLI error. |
| AC-15 | Given **Agent Deck: Install OpenCode Swarm Plugin** is run, then `plan.md` and `teamwork.md` exist in `~/.config/opencode/commands/` and OpenCode lists `/plan` and `/teamwork`; `/teamwork <goal>` tells the session to use the `swarm` tools, and `/plan <goal>` plans without deploying workers. |
| AC-16 | Given an observed session where nothing has been created yet, then all 11 sections render with count `0` and an empty-state line; opening Artifacts' `⋯` menu and choosing **Hide section** removes the section and shows `1 hidden`; with 2 artifacts, both list under Artifacts and clicking one opens the file beside the active editor (`ViewColumn.Beside`). |
| AC-17 | Given OpenCode 2.5.1+ with the plugin installed and the Agent Deck extension running, then OpenCode's own TUI sidebar shows the Agent Deck block with the orchestrator line and all 11 sections (zero-count ones included); clicking a subagent opens its log dialog, clicking a file opens it in VS Code beside the editor, `+ New` deploys a worker, and hiding a section from `⋯` persists across TUI restarts. |

## 9. Risks and mitigations

| Risk | Mitigation |
| --- | --- |
| 4 GB RAM thrash when multiple workers compile | Default concurrency 1; FIFO queue; each worker is a separate process the operator can stop. |
| Orchestrator context fills up | Tokens-left countdown with warn/crit levels and compaction trigger; workers report on the board instead of into the orchestrator's context. |
| opencode CLI/plugin API changes | Plugin tool surface isolated in `plugin/agent-deck-swarm/index.js`; TUI surface isolated in `plugin/agent-deck-swarm/tui.tsx`; raw JSONL retained for diagnosis; session feed fields are sanitized in `lib/sessions.js`. |
| Agent output contains HTML/scripts | All dynamic text escaped in the sidebar; links restricted to `http(s)`; no browser UI to inject into. |
| Localhost server exposure | Loopback bind, token on every route, no CORS headers, ephemeral port, no static assets. |
| Stale bridge file after a crash | The plugin reports a stale/invalid bridge file; reopening Agent Deck rewrites it; the file is removed on clean shutdown. |
| Worker collisions in one folder | Worktree isolation per worker when requested; orchestrator is instructed to use `isolate` for parallel edits. |
