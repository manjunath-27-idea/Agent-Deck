# Agent Deck — Software Design Document (SDD)

| Field | Value |
| --- | --- |
| Product | Agent Deck — Orchestrator & Swarm Sidebar |
| Version | 2.0 |
| Verified | 2026-12-19 against `agent-deck-0.2.0.vsix` (live bridge + real worker smoke test) |
| Related | `docs/SRS.md`, `docs/SSE.md`, `README.md` |
| Runtime | VS Code extension host (Node.js 22), opencode CLI + `agent-deck-swarm` plugin, sidebar webview |

## 1. Architecture overview

```
┌──────────────────────────── opencode (main session = orchestrator) ────────────────────────────┐
│  agent-deck-swarm plugin                                                                       │
│   • tools: swarm · post_message · read_board · swarm_wait                                      │
│   • observes ctx.event / ctx.session, measures context usage, pushes a live session feed       │
└───────────────┬───────────────────────────────────────────────────────────────▲─────────────────┘
                │ POST /api/bridge/sessions (token, ~/.agent-deck/bridge.json)   │ POST /api/swarm,
                │                                                                │ /api/board, /api/swarm/wait
                ▼                                                                │
┌──────────────────────────────── VS Code extension host ────────────────────────────────────────┐
│  MissionServer (loopback bridge only: no HTML/JS/CSS, no browser routes)                         │
│   • /api/bridge/*  /api/swarm*  /api/board  /api/action  /api/agent  /api/diff  /api/events       │
│                                                                                                 │
│  AgentManager                                                                                   │
│   • agents: queue, worktrees, process lifecycle, logs, subagent hierarchy                        │
│   • bridgeFeeds: Map<feedId, { feed, receivedAt, sessions: Map<sessionID, normalized> }>         │
│   • mergedSessions → pickOrchestrator → deriveSections → getSnapshot()                           │
│   • SwarmBoard (title, posts, mentions, waiters), bridge discovery file                          │
│                                                                                                 │
│  AgentDeckProvider                                                                              │
│   • agentDeck.view webview (right-side Activity Bar panel)                                      │
│   • postMessage state / log / toast / openLog / openNewAgent                                    │
└─────────────────────────────────────────────────────────────────────────────────────────────────┘
                ▲
                │ postMessage
                ▼
   media/main.js + media/style.css  (the only Agent Deck UI)
   orchestrator card · token countdown · quick actions · sections · board/log/new-agent modals
```

Key decisions:

- **The sidebar webview is the only UI.** The old Mission Control SPA and all static/browser
  routes were removed; the loopback server exists solely so the OpenCode plugin can reach
  the running extension.
- **The main OpenCode session is the orchestrator.** Workers are created by the
  orchestrator's `swarm add` tool (or, as a fallback, the New agent modal), never by a
  separate server or dashboard.
- **The extension host is the single source of truth.** The webview renders snapshots and
  posts actions; the manager owns agents, the board, feeds, git status and section
  derivation.
- **The bridge is a versioned protocol.** `protocol: 2`, token-gated, loopback-only;
  discovery through `~/.agent-deck/bridge.json`.

## 2. Module responsibilities

| File | Responsibility |
| --- | --- |
| `extension.js` | Activation, `AgentManager` (queue, worktrees, process lifecycle, logs, board, bridge feeds, orchestrator selection, sections, git status), plugin + slash-command installer, maintenance timer, commands/status bar. |
| `lib/core.js` | Pure helpers (no `vscode`): presets, titles/slugs, argv builder, JSONL parser, token accumulation, formatting. |
| `lib/swarm.js` | Pure `SwarmBoard` (title, head, posts with `seq`/`mentions`, summaries, persistence; caps: 500 messages, 8,000-char posts, 80-char title) and name/author sanitizers (`sanitizeWorkerName`, `sanitizeFrom`). |
| `lib/sessions.js` | Pure session/section helpers: `contextUsed`, `contextMeter`, `normalizeSession`, `pickOrchestrator`, `parseGitStatus`, `agentState`, `deriveSections`. |
| `lib/bridge.js` | Bridge discovery file (`~/.agent-deck/bridge.json`) read/write/remove. |
| `lib/mission-server.js` | Dependency-free loopback HTTP server for the bridge, board, swarm, action and optional SSE routes. No `vscode` import. |
| `plugin/agent-deck-swarm/index.js` | OpenCode server plugin part: four tools, bridge client, session/event observation, context-usage measurement, debounced session feed. |
| `plugin/agent-deck-swarm/tui.tsx` | OpenCode TUI plugin part: renders the Agent Deck block and sections inside OpenCode's own sidebar (`sidebar.content` slot), log/board dialogs, new-agent flow, command palette entries. |
| `commands/plan.md`, `commands/teamwork.md` | OpenCode slash-command templates copied to `~/.config/opencode/commands/` by `installSwarmPlugin` (`/plan` plans only; `/teamwork` activates the swarm). |
| `media/main.js`, `media/style.css` | Sidebar webview: orchestrator card, countdown, quick actions, grouped sections, idle screen, board/log/new-agent/customize modals, toast, timers. |
| `docs/SRS.md`, `docs/SDD.md`, `docs/SSE.md` | Requirements, design, bridge/UI contract. |
| `test/core.test.js` | Unit checks for the helper layer. |
| `test/smoke.js` | Real-opencode smoke test against a mocked VS Code API. |
| `test/integration.js` | Engine + `MissionServer` integration against a compiled fake opencode. |
| `test/ui.js` | Sidebar webview harness in headless Chrome (CDP); writes screenshots. |

## 3. Data model

### 3.1 Agent record (persisted in `globalState` key `agentDeck.state.v1`)

```jsonc
{
  "id": "ag_<base36 time><4 hex>",
  "title": "Auth parser",
  "role": "feature",                    // preset id
  "task": "full brief text",
  "folder": "C:\\work\\app",            // effective folder; subagent = parent's worktree or folder
  "folderName": "app",
  "isolate": true,                      // root agents only
  "worktree": { "path": "…", "branch": "agent/auth-parser-ab12", "repoRoot": "…" } | null,
  "model": "",
  "status": "queued",                   // queued | running | done | failed | stopped | interrupted
  "sessionID": "ses_…" | null,
  "createdAt": 0, "startedAt": null, "endedAt": null,
  "tokens": { "input": 0, "output": 0, "reasoning": 0, "cacheRead": 0 } | null,
  "cost": 0.0 | null,
  "error": null, "exitCode": null, "pid": null,
  "turns": 0,
  "parentId": null, "depth": 0,          // hierarchy (max depth 2)
  "queuedMessages": [ { "id": "m_…", "text": "…", "at": 0 } ],
  "swarm": { "name": "parser", "owner": "coordinator", "killed": false, "sleeping": false } | null
}
```

`pid` is stripped on save. On load, any `running`/`queued` agent becomes `interrupted`,
and `queuedMessages` is cleared for it. The swarm board (title, posts, head) is persisted
separately in the extension's global storage.

### 3.2 Session snapshot (bridge feed → `normalizeSession`)

See `docs/SSE.md` §4 for the full schema. In short:

- identity: `sessionID`, `title`, `directory`, `parentID`, `model`, `status`
  (`busy`/`retry`/`idle`), `outcome`, timestamps;
- usage: `tokens` (flat/nested cache normalized), `cost`, `steps`, `context` (a
  `contextMeter`: `used`, `limit`, `reserve`, `trigger`, `remaining`,
  `remainingToTrigger`, `percent`, `leftPercent`, `level`, `estimated`, `compacted`);
- activity: `{ kind, tool, detail, since }`, `lastText`;
- artifacts: `files[{path}]`, `links[]` (http(s) only), `skills[{name}]`,
  `questions[{text,ts}]`, `usedSwarm`.

`normalizeSession` trims/caps strings and drops unsafe/oversized entries.

### 3.3 Snapshot pushed to the sidebar

`AgentManager.getSnapshot()` returns:

- `agents[]` — summaries for cards/rows (all agent fields needed by the UI, including
  `queuedCount`, `childrenCount`, `hasLog`, `swarm`);
- `presets`, `folders`, `counts`, `config`;
- `swarm` summary and `board` (`title`, `head`, `count`, last 60 messages);
- `orchestrator` and `sessions[]` — merged bridge feed;
- `sections` — `deriveSections(...)`;
- `bridge` — `{ alive, lastFeedAt, protocol: 2, feeds[] }`;
- `git` — `{ files, dir, at }` from the workspace repo.

### 3.4 Section derivation (`deriveSections`)

Sources, in order: the orchestrator, each Agent Deck agent's matching session, then every
other observed session. Files are classified with `isDocumentPath` (`.md`, `.txt`, …),
`isUploadPath` (images/PDF/archives), otherwise Artifacts. Links are deduplicated and
`isPullRequestUrl` splits Pull Requests. Skills and questions are deduplicated in source
order. Goals are the board title followed by each worker's brief headline. Subagents are
Agent Deck agents plus observed child sessions (`parentID`), sorted by state rank then
`updatedAt` (agents use `endedAt` as a fallback so completed workers sort by completion
time). Background Tasks are active/queued agents plus busy non-agent sessions.

## 4. Agent state machine

```
                 spawnAgent / swarm add / queued follow-up
      ┌────────┐ ───────────────────────────────► ┌─────────┐
      │ (new)  │                                  │ queued  │
      └────────┘                                  └────┬────┘
                                                     │ pump() when running < maxParallel
                                                     ▼
                                                ┌─────────┐
             ┌─────────────────────────────────►│ running │◄──────────────┐
             │                                  └────┬────┘               │
             │                                       │                    │
   turn exits 0 AND queuedMessages non-empty        │ close/error        │ next turn starts
             │                                       │                    │
             └── continueWithQueued() ──────────────┤                    │
                                                     ├─ stopAgent() ───► stopped  (terminal)
                                                     ├─ exit 0 + empty ─► done     (terminal)
                                                     └─ exit ≠ 0 ──────► failed   (terminal)
   VS Code restarts while queued/running ──────────────────────────────► interrupted (terminal)
```

- `queued → running`: `startAgent` sets `startedAt`, increments `turns`, prepares the
  worktree if needed, then launches opencode. A preparation error marks the agent failed.
- `running → queued` (auto follow-up): only when a turn exited 0 and `queuedMessages` is
  non-empty. A pending follow-up is registered and `pump()` starts it if a slot is free.
- Terminal states never return to active. The sidebar derives row glyphs/actions from
  `status`/`agentState`.

## 5. Process, queue and worktrees

### 5.1 Launch

```
<executable> run --format json --auto [--model M] [--session S] [--title T] [extraArgs…] <prompt>
```

- Executable resolution: configured path (with `.cmd` shim parsing) → npm global
  `…\@opencode\cli\bin\opencode.exe` → `%LOCALAPPDATA%\opencode\bin` → `~/.opencode/bin` →
  `PATH` lookup (`where.exe`/`which`). Spawned with `shell:false` and an argv array.
- `stdio: ['ignore', 'pipe', 'pipe']`; stdin is ignored because opencode waits on an open
  pipe.
- First-turn prompt = preset instructions + workspace context + brief. Follow-ups send
  only `Follow-up from the operator:\n<text>` with `--session <agent.sessionID>`.
- stdout is decoded with `StringDecoder('utf8')`, split on newlines, appended raw to
  `.jsonl`, then normalized by `lib/core.js`.
- `child.on('error')` and `child.on('close')` share a single `entry.finalized` guard so a
  failure is finalized and notified exactly once.
- Stop: mark `entry.stopRequested`, `taskkill /pid <pid> /T /F` (Windows) or
  SIGTERM→SIGKILL. The close handler promotes the queue.

### 5.2 Queue

- `agents[]` is newest-first. `pump()` scans from the **end** (oldest queued first) and
  starts agents while `running < maxParallel`.
- Snapshot counts are computed on demand; the status bar reads them.
- Queued chat is capped at 20 pending messages per agent; dropping the queue writes one
  log line and one `warn` notice.

### 5.3 Worktrees

- `ensureWorktree` resolves the git top-level, branch `agent/<slug(title)>-<id suffix>`,
  path `<worktreeRoot || globalStorage/worktrees>/<repoName>/<slug>-<suffix>`, then
  `git worktree add -b <branch> <path> HEAD`.
- Failures mark the agent failed with git's message. Deleting an agent never deletes a
  worktree or branch.

## 6. Bridge feeds and orchestrator selection

### 6.1 Feed ingestion

`handleBridgeSessions(body)`:

1. Validate `{ sessions: [] }` (else `400`); `feedId` defaults from
   `directory|pid`; `protocol` is advisory.
2. Normalize each session with `normalizeSession`, keyed by `sessionID`; a feed replaces
   its own map (complete snapshot semantics).
3. Merge views are newest-wins per `sessionID`; feeds older than 15 min are pruned.
4. Update `bridgeFeedAt`, schedule a git refresh and a debounced state push; return
   `{ ok, accepted, feeds }`.
5. `isBridgeAlive()` is `lastFeedAt > 0 && now - lastFeedAt < 60_000`.

The maintenance timer (8 s) keeps git status fresh while the bridge or agents are active,
and pushes state when the bridge goes stale.

### 6.2 Orchestrator

`computeOrchestrator(mergedSessions())` calls `pickOrchestrator` with:

- `excludeSessionIDs` = every Agent Deck agent `sessionID`;
- `preferredId` = the remembered coordinator session (`coordinatorSessionID`) or the last
  chosen orchestrator;
- `directories` = workspace/custom folder paths.

Scoring: `usedSwarm` (huge) → workspace directory → `busy` → recency; top-level sessions
are preferred over child sessions. If the selection changes, the sidebar re-renders the
orchestrator card; agent sessions are never selected.

### 6.3 Context countdown

The plugin reads the exact usage from the local OpenCode service
(`GET /api/experimental/session/{id}/context/usage`, Basic auth
`opencode:<password>` from `~/.local/state/opencode/service.json`). On failure it falls
back to `step` tokens and the model's `limit.context` with a 15 % reserve estimate and
sets `estimated: true`. `contextMeter` computes `remaining`/`remainingToTrigger` and
`level`:

- `crit` when `remainingToTrigger <= 0`;
- `warn` when `leftPercent <= 25`;
- `ok` otherwise; `unknown` when no limit is known.

The sidebar renders `tokens left`, window/trigger, gauge fill and trigger tick, and the
foot line from these numbers; `estimated` adds the `est.` tag.

## 7. Swarm board and tools

- `SwarmBoard` (in `lib/swarm.js`) stores `{ title, head, messages[] }`; messages have
  `{ seq, from, kind, text, ts, mentions[] }`. It supports read ranges (`since`, `limit`),
  summaries, persistence and waiter wakeups.
- `AgentManager.postBoardMessage` sanitizes the author, attributes the caller from
  `sessionID` (coordinator/worker/operator), persists, wakes mentioned workers and
  coordinator waiters, and pushes a sidebar state.
- `AgentManager.handleSwarm` implements `status`, `title`, `add`, `kill`,
  `model` (`models` is handled inside the plugin); `swarmAdd` creates Agent Deck agents
  with `swarm.name` and posts the brief.
  Workers may add helpers; only the coordinator may set the title.
- `waitForBoard` implements the coordinator long-poll used by `swarm_wait` and
  `POST /api/swarm/wait`, with `mentions_only`, `since`, `timeout_ms` and abort support.

## 8. MissionServer (bridge-only)

`lib/mission-server.js` — class `MissionServer(manager)`:

- `start()` creates `http.createServer`, listens on `127.0.0.1:0` (ephemeral port),
  generates a 32-byte hex token at construction, returns
  `{ port, token, url: "http://127.0.0.1:<port>", protocol: 2 }`, and starts a 15 s SSE
  heartbeat.
- **Every route** requires the token (`x-agent-deck-token` header or `?token=`, constant
  time); missing/wrong → `403`. There are no static assets; unknown routes and `/` → `404`.
- Routes: `/api/bridge/ping` (and legacy `/api/swarm/ping`), `/api/bridge/state`,
  `/api/bridge/sidebar`, `/api/bridge/log?id=`, `POST /api/bridge/open`,
  `POST /api/bridge/sessions`, `/api/events`, `/api/agent`, `/api/diff`, `/api/board`
  GET/POST, `POST /api/swarm`, `POST /api/swarm/wait`, `POST /api/action`.
  `/api/bridge/sidebar` returns the compact `bridgeSidebar()` snapshot (orchestrator,
  derived sections, modified files with base, agents, counts, swarm/folders/presets/
  config, `hasContent`); `/api/bridge/log` returns the agent's log tail (≤ 120,000 chars)
  or 404; `/api/bridge/open` calls `openFile({path, base})` (opens beside the editor) or
  `openExternalUrl({url})` (http/https only) and returns `{ok, path|url}` or
  `{ok:false, error}`.
- JSON body limits: 768 KB for the session feed, 64 KB for other posts. `400` invalid
  JSON/non-object, `413` too large, `500` unexpected.
- `/api/action` responds `{ok:true}` immediately and lets the manager report results
  through state pushes/SSE.
- `/api/diff` runs git asynchronously; base is `HEAD` or the worktree's recorded base;
  untracked files become synthetic `new file` diffs; the diff is capped.
- `/api/events` writes `retry: 2000`, an initial `state`, then `state`/`agentEvent`/
  `toast`/`folderPicked` events. The sidebar does not use it.
- `stop()` clears the heartbeat, ends SSE clients, closes the server, and the manager
  removes the bridge file when it still matches.

## 9. Sidebar UI

### 9.1 Shell

`AgentDeckProvider` renders a small HTML shell with a nonce and VS Code theme CSS
variables:

```html
<header> mark · title · #subtitle · board button · ＋ New </header>
<div id="warning"></div>
<div id="orchestrator"></div>
<div id="quick-actions"></div>
<div id="sections"></div>
<div id="idle" hidden></div>
<div id="modal-root"></div>
<div id="toast-root"></div>
```

`media/main.js` owns all rendering; `media/style.css` uses `--vscode-*` variables so the
panel matches any VS Code theme. The layout is single-column and must not overflow at
280 px sidebar width.

### 9.2 Orchestrator card

`orchestratorHtml()` renders:

- kicker + title + status pill (`busy` → Working, `idle` → Idle, `retry` → Retrying);
- metadata chips: model, folder, steps, cost;
- `.context.level-<ok|warn|crit|unknown>`:
  - `.countdown` → `<num>` + `tokens left`;
  - `.context-side` → `of <limit> · compacts at <trigger>` / `compacting soon` /
    `context window pending usage`;
  - `.gauge` (`role=progressbar`, `aria-valuenow/max`) with `.gauge-fill` (used %) and
    `.gauge-trigger` (trigger %);
  - `.context-foot` → `used · % of window · until compaction` / token totals / `compacted`;
  - `.est-tag` when estimated;
- `.orch-live` activity line: tool/thinking/retry/permission or last reply (quiet), a
  pulse for active states, and a ticking elapsed time.

When no orchestrator exists, `orchestratorMissingHtml()` shows the install-plugin card and
bridge liveness.

### 9.3 Sections and rows

`SECTION_DEFS` fixes the order, glyphs and empty-state lines. `renderSections()` skips
only sections hidden by the operator (`ui.sections[id] === false`); every visible section
renders even with `0` items (`.sec-count.zero` + `.sec-empty` line). It caps rows at 5
(subagents) or 4, and adds `See all N` / `Show less` when there are more. Each
`.sec-head` also has a `⋯` button (`.sec-more`, `data-action="section-menu"`) that opens
`.sec-menu` with **Hide section**, **See all N** / **Show less** (when overflowing) and
**Customize sections…**; outside click or Escape closes it, and **Hide section** sets
`ui.sections[id] = false`, persists via `vscode.setState`, re-renders and updates the
`N hidden` badge. Row builders:

- `subagentRowHtml` — glyph by state, label (`@name` for swarm workers), role tag, activity
  subline, elapsed time, token chip, Stop/Log mini actions; observed child sessions render
  as session rows with model + Done/Working.
- `backgroundRowHtml` — active/queued activity + elapsed.
- `simpleTextRowHtml` — goals, questions, skills.
- `fileRowHtml` / `modifiedFileRowHtml` — clickable `openFile` rows; modified files show
  `M/U/A/D/R` chips from real git status. `AgentManager.openFile` resolves the path against
  the base/workspace/orchestrator folders and opens it with
  `showTextDocument(uri, { preview: true, viewColumn: ViewColumn.Beside })` so the file
  appears beside the current editor; a missing file toasts `File not found: <path>`.
- `linkRowHtml` — external links/PRs with `↗`; only `http(s)` are actionable.

All dynamic text goes through `esc()`; URLs are validated again before posting
`openExternal`.

### 9.4 Idle screen

When there are no agents, sessions or orchestrator, `renderSections()` hides the
orchestrator/sections and shows `#idle` with the brand mark, opencode-style copy, **Swarm
board**, **Install swarm plugin**, **Refresh**, and a bridge dot/line
(`Bridge idle/live — …`). Quick actions remain available but `Stop all` is disabled. As
soon as a session is observed, the idle screen is replaced by the orchestrator card and
all visible sections — including empty ones at count `0`.

### 9.5 Modals and drawers

- **Customize Sections** — 11 checklist rows in fixed order with live counts; toggling
  updates `ui.sections` and persists via `vscode.setState({sections})`; `Reset to
  defaults` clears the map. A hidden count appears on the quick action.
- **Swarm board** — title + `#head`, message list, textarea (draft kept in `ui.boardDraft`
  across state pushes), Send posts `{type:'postBoard', text}`; Escape closes.
- **New agent** — role grid (8 presets), folder select + Browse, isolate checkbox
  (disabled for non-git), task/title/model; empty task → error toast; Deploy posts
  `{type:'spawnAgent', payload:{role, task, folder, isolate, title, model}}`; `Ctrl+Enter`
  deploys; `openNewAgent` from the extension opens it.
- **Log drawer** — opens on row click / `openLog`, posts `watchLog`/`unwatchLog`/`copyLog`,
  renders `log` text in `#log-pre`, shows Reveal/Run again/Delete/Copy/Stop based on
  status, and closes with Escape or the ✕ button.
- **Toast** — info/error messages; error toasts use `.toast.err` and auto-hide.

### 9.6 Rendering and timers

- The webview receives `state` pushes, stores the snapshot, and re-renders the shell,
  quick actions, orchestrator and sections. The customize/board/log modals re-render from
  the new state while preserving drafts.
- Elapsed times use `data-since`/`data-elapsed` attributes and a single 1 s timer that
  mutates only text nodes — no full re-render, no input focus loss.
- `postMessage` is the only transport. In the UI test harness a tiny
  `acquireVsCodeApi` shim records posted messages and `window.__deliver(msg)` simulates
  extension pushes.
- Reduced-motion and narrow-width media queries are included; focus rings and aria labels
  are provided for interactive controls.

## 10. Plugin design

`plugin/agent-deck-swarm/index.js`:

- `Plugin.define({ id, async setup(ctx) { … } })`.
- **Bridge client** — reads `~/.agent-deck/bridge.json` (or `AGENT_DECK_BRIDGE_FILE`),
  sends `x-agent-deck-token`, reports friendly errors for missing/stale files and
  timeouts.
- **Tools** — registered through `ctx.tool.transform(editor => editor.add({...}))`:
  - `swarm` (`status|title|add|kill|model`) → `POST /api/swarm`; `action=models` is answered
    locally from `ctx.model.list()` / `ctx.model.default()` without calling the bridge;
  - `post_message` → `POST /api/board`;
  - `read_board` → `GET /api/board`;
  - `swarm_wait` → `POST /api/swarm/wait`.
- **Feed** — tracks sessions from `ctx.session.list({limit:40})` and `ctx.event`
  (status/outcome, tokens, steps, activity, files, links, skills, questions, last text,
  `usedSwarm`), fetches context usage, and debounces `POST /api/bridge/sessions` (~450 ms
  trailing; a push is skipped when the snapshot hash is unchanged); a 20 s heartbeat
  re-pushes the snapshot so the bridge stays alive. Feed `feedId` is `<pid>:<workspaceDir>`
  so multiple plugin instances do not overwrite each other. The feed snapshots at most 40
  sessions (`files` 40, `links` 12, `skills` 10, `questions` 6). **Scope:** `ctx.session.list`
  is global, so both hydration and live events keep only sessions whose directory is the
  plugin's `workspaceDir` or a subfolder of it (`session.created` outside is ignored;
  `session.moved` out drops the session, into the project picks it up lazily). **Model
  switch:** `session.model.selected` with a different model key clears `rec.context`,
  rebuilds an estimated meter from the new model's `limit.context` (reloading the model
  list when the id is unknown) and schedules an exact context-usage refresh, ignoring stale
  usage answers computed for the previous model.

- **OpenCode TUI plugin part** — `plugin/agent-deck-swarm/tui.tsx` is auto-loaded beside
  `index.js` as the TUI part (`Plugin.define({ id: "agent-deck.tui", setup(context) })`).
  - **Polling + project scope** — every 2 s reads `~/.agent-deck/bridge.json` (or
    `AGENT_DECK_BRIDGE_FILE`) and calls `GET /api/bridge/sidebar?dir=<dir>` with
    `x-agent-deck-token`; keeps `data` and `error` Solid signals. `<dir>` is resolved from
    the sidebar slot's `sessionID` via `context.data.session.get(sessionID).location.directory`
    (falling back to `context.location.directory`, then `cwd`); a `syncScope` callback from
    `AgentDeckSidebar` immediately refreshes when the session/project on screen changes, and
    a request sequence number drops stale responses. Errors show `Offline — open the Agent
    Deck sidebar in VS Code to connect.` instead of stale data. The extension scopes
    sessions, agents, orchestrator and git info to that folder (same folder or nested), so
    every session of one project shares the deck and a new project starts empty.
  - **Slot** — `context.ui.slot({ append: "sidebar.content", render })` renders
    `AgentDeckSidebar` below OpenCode's built-in sidebar sections: header (title, status
    dot, `live`/`offline`, `+ New`, `⋯`), orchestrator line (title, status dot, model and
    remaining tokens), then each visible section (same order, glyphs, caps 5/4 and
    empty-state lines as the VS Code sidebar) with zero-count rows, rows and
    `See all N`/`Show less`.
  - **Panel bar** — a second slot contribution, `append: "app"` (`AgentDeckPanelBar`),
    renders a one-row `◈ Agent Deck · Back to deck · + New` bar at the bottom of the main
    column while a session panel (`context.ui.panel.current()`, e.g. the diff viewer) or the
    plugin `diff` route is active. `Back to deck` closes the panel (dispatches
    `session.sidebar.toggle` for panels, navigates to `returnRoute` for the diff route) and
    reveals the sidebar; `+ New` also starts the new-agent flow. Hidden otherwise.
  - **State** — `context.storage.store("agent-deck", { initial: { hidden: [], seeAll: [] } })`
    persists hidden sections and expanded sections across TUI restarts.
  - **Menus** — `context.ui.dialog.select` drives the per-section `⋯` menu (Hide section /
    See all N / Show less / Customize sections…); Customize loops over all 11 sections in
    checklist order plus Reset to defaults.
  - **Rows** — subagent/background rows open the agent log dialog (`GET /api/bridge/log`,
    scrollbox with ↑/↓/PgUp/PgDn/Home/End) or navigate to an observed child session;
    artifact/document/upload/modified-file rows call `POST /api/bridge/open` with the
    workspace base so VS Code opens the file beside the editor; links/PRs call
    `/api/bridge/open {url}`; goals/questions/skills render as text rows.
  - **New agent** — `+ New` runs prompt (task) → select (role preset) → select (folder) →
    confirm (worktree for git folders) and calls `POST /api/action {type:"spawnAgent"}`;
    the bridge's `spawnAgent` validates and queues the worker.
  - **Board dialog** — `context.ui.dialog.show` with `GET /api/board?limit=60`; `p` prompts
    and posts through `POST /api/action {type:"postBoard"}`.
  - **Commands** — `context.keymap.layer` registers palette entries **Agent Deck: New
    agent**, **Agent Deck: Customize sections**, **Agent Deck: Swarm board** (plus slash
    `/agent-deck`, `/swarm-board`).
  - **Debug** — with `AGENT_DECK_TUI_DEBUG=1` or `~/.agent-deck/tui-debug.flag`, traces go
    to `~/.agent-deck/tui-debug.log`.

### 10.1 OpenCode slash commands

`commands/plan.md` and `commands/teamwork.md` are OpenCode command templates (Markdown with
YAML frontmatter; body is the prompt, `$ARGUMENTS` is the operator's text).
`installSwarmPlugin(context)` copies `plugin/agent-deck-swarm/{index.js,tui.tsx,README.md}`
to `~/.config/opencode/plugins/agent-deck-swarm/` and `commands/{plan,teamwork}.md` to
`~/.config/opencode/commands/`, returning `{ pluginDir, commandsDir, commands }`.

- `/plan <goal>` — `agent: plan`; may read `swarm status` if the tool exists, then returns a
  goal/definition-of-done, per-worker briefs (`name`, `role`, `brief`, `isolate`), shared
  files/risks, and the exact `/teamwork` prompt to run. It does not add workers or post.
- `/teamwork <goal>` — runs in the current primary agent; if the `swarm` tool is missing it
  tells the operator how to install/reload, otherwise it calls `swarm status`, `swarm title`,
  `swarm add` for only the needed workers, reports that the swarm is live in the sidebar,
  then coordinates with `swarm_wait`, `read_board`, `post_message`, `swarm kill`, verifies
  the result and reports back.

## 11. Error handling and edge cases

| Situation | Behaviour |
| --- | --- |
| `opencode` executable missing | Warning banner in the sidebar, `executableOk:false`; deploy marks the agent failed with the CLI error. |
| Spawn `error` then `close` | `entry.finalized` guard finalizes once. |
| Stop during worktree creation | `startAgent` checks `agent.status === 'running'` after await; returns without launching. |
| Stop running agent with queued chat | On `stopAgent` the queue is dropped immediately (one notice/log); the exit handler's later drop is a no-op. |
| Turn fails with queued chat | Queue dropped and logged in the close handler before status becomes `failed`. |
| Stale `running`/`queued` agent after restart | Loaded as `interrupted` with an error message; `queuedMessages` cleared. |
| Bridge file missing/stale | Plugin reports a clear message; reopening Agent Deck rewrites it. Invalid token → `403`. The TUI sidebar shows `Offline — open the Agent Deck sidebar in VS Code to connect.` and keeps polling. |
| TUI sidebar row opened but VS Code rejects file/URL | `/api/bridge/open` returns `{ok:false, error}`; the TUI shows an error toast. `openFile` still toasts in VS Code for local sidebar clicks. |
| Feed with invalid JSON/oversized body | `400`/`413`; previous feed snapshot remains. |
| Feed disappears | Pruned after 15 min; `bridge.alive` false after 60 s; maintenance push updates the UI. |
| No orchestrator observed | Missing-orchestrator card with Install plugin; agent sessions still render. |
| Agent deleted while the log drawer is open | State push removes the row; the drawer can be closed; actions fail with a toast. |
| Missing file row click | Toast `File not found: <path>`; nothing opens. |
| Hostile agent/board/link text | Escaped before insertion; only `http(s)` links reach `vscode.env.openExternal`. |
| Corrupt line in `.jsonl`/`.events.jsonl` | Ignored for events; raw log still written. |
| Disk append fails | Logging helper swallows errors; the UI still receives live state. |
| Webview reloads | It posts `ready`; the extension answers with a fresh `state`; section preferences are restored from `vscode.getState()`. |

## 12. Testing strategy

- **Unit (`test/core.test.js`)** — presets, argv builder, JSONL parser/tool metadata,
  token accumulation, formatting, `SwarmBoard`, bridge discovery, `contextMeter`,
  `normalizeSession`, `pickOrchestrator`, `deriveSections`, `parseGitStatus`.
- **Engine smoke (`test/smoke.js`)** — real `opencode.exe` against a mocked `vscode` API:
  deploy, follow-up resume, FIFO queue at `maxParallel=1`, worktree isolation, delete
  semantics.
- **Fake opencode (`test/fake-opencode.cs`)** — a C# test double compiled on the fly with
  the .NET Framework `csc.exe`. Emits realistic JSONL (`tool_use` with metadata/output,
  `webfetch`, failing exit tool, Markdown + raw HTML reply, `step_finish` tokens/cost) and
  understands task markers (`FAILNOW`, `FOLLOWUP_FAIL`, `FOLLOWUP_MS`, `HOLD`, `SLOW_MS`,
  `WRITE`); `HOLD` spawns a child `cmd ping` so kill-tree semantics can be asserted, and
  it logs invocations/cwd/pids for the tests.
- **Integration (`test/integration.js`)** — real `AgentManager` + `MissionServer` + fake
  opencode: bridge-only route assertions (`403`, `/` 404, `/mission.*` gone, ping protocol
  2, feed validation), bridge session feed → orchestrator/context/sections/git status,
  `/api/bridge/sidebar` compact snapshot (sections, modified files, presets, folders),
  `/api/bridge/log` + 404, `POST /api/bridge/open` (file beside editor + URL + validation),
  feed replacement/merge, timeline/diff endpoints, folder browse round-trip, queued chat
  FIFO auto follow-up on the same session, cancel, queue promotion, queued-chat drops,
  stop kills the process tree, cancel queued agent, subagent nesting/inheritance/depth
  limit/parent notices, clone, subtree delete, and stale-agent recovery.
- **Sidebar UI (`test/ui.js`)** — boots the real `AgentManager` + `AgentDeckProvider` with
  a mocked `vscode`, captures the provider HTML, inlines `media/style.css` and
  `media/main.js` behind an `acquireVsCodeApi` shim, and drives it in headless Chrome over
  the DevTools Protocol (Node 22 built-in `WebSocket`/`fetch`). Checks: idle screen, bridge
  feed → orchestrator + countdown (ok/warn/crit/estimated/unknown), quick actions, section
  order/counts/rows (✓/○/✕/◌, See all), background tasks, goals, artifacts/documents/
  uploads, real git Modified Files, links/PRs/questions/skills, 280 px width, live timers,
  customize checklist/persistence/reset, board draft/post/`@operator`, new-agent modal
  payload/validation, log drawer watch/copy/unwatch, openFile/openExternal round-trips,
  missing-CLI banner, hostile-string escaping, missing-orchestrator card. Screenshots go
  to `test/screenshots/`.
- **Manual acceptance** — start a real OpenCode session with the plugin, ask the
  orchestrator to deploy a worker, watch the countdown/activity, post to the board, stop
  the worker, and verify the worktree isolation.

## 13. Extension points / roadmap

1. **Richer orchestrator control** — expose more swarm actions (pause/resume, worker
   follow-up with structured reports) without changing the bridge version.
2. **Configurable sections** — allow custom ordering, not just visibility.
3. **Native mid-turn steering** — replace `opencode run` with the opencode server API/ACP
   once its session-prompt semantics are proven; the bridge and sidebar contracts stay
   unchanged.
4. **Rust pack / more presets** — add presets to `PRESETS` in `lib/core.js`.
5. **Persisted custom folders, worktree cleanup, model-initiated helpers, web search tool.**
