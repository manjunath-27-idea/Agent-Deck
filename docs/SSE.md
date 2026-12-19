# Agent Deck — Bridge & Interface Contract

| Field | Value |
| --- | --- |
| Product | Agent Deck — Orchestrator & Swarm Sidebar |
| Version | 2.0 (bridge protocol `2`) |
| Transport | HTTP/1.1 on `127.0.0.1:<ephemeral>`, JSON request/response; optional Server-Sent Events (`text/event-stream`) for observers |
| UI transport | VS Code webview `postMessage` between `AgentDeckProvider` and `media/main.js` |
| Verified | 2026-12-19 against `agent-deck-0.2.0.vsix` (live bridge + real worker smoke test) |
| Related | `docs/SRS.md`, `docs/SDD.md`, `README.md` |

This document is the contract between:

- the **engine** (VS Code extension host: `AgentManager` + `MissionServer`),
- the **OpenCode `agent-deck-swarm` plugin** (the orchestrator/worker tools and the
  live session feed),
- and the **sidebar webview** (`media/main.js`), which is the only Agent Deck UI.

The loopback HTTP server is a **bridge only**: it serves no HTML, JavaScript or CSS and
has no browser routes. The old Mission Control SPA and its static assets are gone; `GET /`
returns `404`.

## 1. Startup and discovery

- The server starts on extension activation (`AgentManager.ensureMissionServer()`) and
  stays up until deactivation. It listens on an ephemeral port bound to `127.0.0.1`.
- `MissionServer.start()` returns:

```json
{
  "port": 51234,
  "token": "<64 hex chars>",
  "url": "http://127.0.0.1:51234",
  "protocol": 2
}
```

- The extension writes the discovery file `~/.agent-deck/bridge.json` (override with
  `AGENT_DECK_BRIDGE_FILE`):

```json
{
  "port": 51234,
  "token": "<64 hex chars>",
  "url": "http://127.0.0.1:51234",
  "pid": 12345,
  "startedAt": 1766000000000
}
```

- The file is removed on shutdown only when it still points at the stopping server
  (`port` + `token` match). A stale file makes the plugin report *“Agent Deck is not
  running”* or *“stale bridge.json”* with a request to reopen Agent Deck.
- The plugin sends the token in the `x-agent-deck-token` header (preferred) or the
  `token` query parameter. Comparison is constant-time.

## 2. Security

- Bind address is always `127.0.0.1`; no `Access-Control-Allow-Origin` header is sent.
- **Every route requires the token.** Missing/wrong token → `403 Forbidden` (text).
- All JSON responses use `Cache-Control: no-store` and
  `X-Content-Type-Options: nosniff`.
- Request bodies are JSON objects with size limits: bridge session feed ≤ 768 KB, other
  posts ≤ 64 KB. Oversized bodies → `413`; invalid JSON / non-object → `400`.
- Agent/session/board text is never executed as HTML. The sidebar escapes all dynamic
  text; external links are restricted to `http(s)` before `vscode.env.openExternal`.

## 3. HTTP endpoints

All routes below require the token.

| Method | Route | Purpose |
| --- | --- | --- |
| `GET` | `/api/bridge/ping` | Liveness + protocol version (`/api/swarm/ping` is the legacy alias). |
| `GET` | `/api/bridge/state` | Last merged session feeds + orchestrator + git summary. |
| `GET` | `/api/bridge/sidebar` | Compact snapshot polled by the OpenCode TUI sidebar (sections, orchestrator, modified files, agents, presets, folders). |
| `GET` | `/api/bridge/log?id=` | Agent log tail for the OpenCode TUI log dialog (404 when the agent is unknown). |
| `POST` | `/api/bridge/open` | Open `{ path, base }` in VS Code beside the editor, or `{ url }` (http/https) in the OS browser. |
| `POST` | `/api/bridge/sessions` | Live session snapshot pushed by the plugin. |
| `GET` | `/api/agent?id=` | Agent detail: summary + timeline events + queued messages + children. |
| `GET` | `/api/diff?id=` | Read-only git status + diff for the agent's folder/worktree. |
| `GET` | `/api/events` | SSE mirror of manager events (optional observers/tests). |
| `GET` | `/api/board` | Read the shared swarm board (`since`, `limit`, `sessionID`, `hint`). |
| `POST` | `/api/board` | Post to the shared board (`text`, optional `sessionID`/`hint`). |
| `POST` | `/api/swarm` | Swarm actions (`status`, `title`, `add`, `kill`, `model`; `models` is plugin-local). |
| `POST` | `/api/swarm/wait` | Coordinator long-poll (`since`, `mentions_only`, `timeout_ms`). |
| `POST` | `/api/action` | Manager action vocabulary used by the sidebar/tests. |
| `GET` | everything else, including `/` | `404 { "error": "Not found" }` — there is no browser UI. |

### 3.1 `GET /api/bridge/ping`

```json
{ "ok": true, "app": "agent-deck", "pid": 12345, "protocol": 2, "hasPlugin": true }
```

`hasPlugin` is true when the last session feed arrived within 60 seconds.

### 3.2 `POST /api/bridge/sessions`

The plugin sends a **complete snapshot of the sessions that instance observes**; each
feed replaces its previous snapshot, so removed sessions disappear.

```jsonc
{
  "feedId": "12345:C:\\work\\app",      // plugin: <pid>:<workspaceDir>
  "protocol": 2,
  "directory": "C:\\work\\app",
  "pid": 23456,
  "at": 1766000000000,
  "sessions": [ /* SessionSnapshot[] — section 4 */ ]
}
```

Response:

```json
{ "ok": true, "accepted": 10, "feeds": 1 }
```

Behaviour:

- `feedId` (string) identifies the plugin process/session group. The plugin sends
  `<pid>:<workspaceDir>`; when omitted the extension derives `feed:<pid>:<directory>`.
  `sessions` must be an array, otherwise `400`; the plugin sends up to 40 sessions (newest
  first) and the extension normalizes up to 60 per feed. `protocol` is recorded on the feed
  descriptor but is advisory.
- Each feed keeps its own `Map<sessionID, normalizedSession>`. The merged view takes the
  **newest `updatedAt` per session** across feeds (`newest-wins`).
- Feeds not updated for 15 minutes are pruned. `bridge.alive` is true while the newest
  feed is < 60 seconds old.
- A valid feed triggers a debounced state push to the sidebar and a git-status refresh.

### 3.3 `GET /api/bridge/state`

Optional query parameter `dir=<folder>`: when present, `sessions`, `orchestrator` and `git`
are scoped to that project folder (sessions/agents in the same folder or nested inside it;
the orchestrator is tracked per scope, sticky and preferring a session that ran the swarm
tools).

```jsonc
{
  "ok": true,
  "protocol": 2,
  "alive": true,
  "lastFeedAt": 1766000000000,
  "feeds": [ { "feedId": "…", "directory": "…", "pid": 23456, "at": 1766000000000, "receivedAt": 1766000000100 } ],
  "orchestrator": { /* SessionSnapshot | null */ },
  "sessions": [ /* merged SessionSnapshot[], newest first, capped at 60 */ ],
  "git": { "files": [ { "path": "src/auth.ts", "status": "M" } ], "dir": "C:\\work\\app", "at": 1766000000000 }
}
```

### 3.3.1 `GET /api/bridge/sidebar`

Compact state for the OpenCode TUI plugin (`plugin/agent-deck-swarm/tui.tsx`), polled every
2 s as `GET /api/bridge/sidebar?dir=<session folder>`; the optional `dir` scopes the
snapshot to that project (a new project returns `hasContent: false`, `orchestrator: null`,
`agents: []`, and lists only that project's sessions, agents and git status). The folder
itself is added to `folders` so the New agent flow can target it. Derived from the same
snapshot as the VS Code sidebar:

```jsonc
{
  "ok": true,
  "protocol": 2,
  "alive": true,
  "lastFeedAt": 1766000000000,
  "at": 1766000002000,
  "hasContent": true,
  "orchestrator": { "sessionID": "ses_…", "title": "…", "directory": "C:\\work\\app", "status": "busy",
                    "outcome": null, "model": { /* … */ }, "modelName": "…", "context": { /* contextMeter */ },
                    "steps": 12, "compacted": false, "usedSwarm": true, "updatedAt": 1766000000000 },
  "sections": {
    "artifacts": [ /* file rows */ ], "documents": [ /* … */ ], "uploads": [ /* … */ ],
    "links": [ /* { url, source } */ ], "pullRequests": [ /* … */ ], "skills": [ /* … */ ],
    "questions": [ /* { text, source } */ ], "goals": [ /* { text, source } */ ],
    "subagents": [ /* workers + observed child sessions */ ], "backgroundTasks": [ /* … */ ]
  },
  "modifiedFiles": [ { "path": "README.md", "name": "README.md", "status": "M", "base": "C:\\work\\app" } ],
  "git": { "dir": "C:\\work\\app", "at": 1766000000000 },
  "agents": [ { "id": "…", "title": "…", "role": "feature", "roleLabel": "…", "roleGlyph": "…",
                "roleColor": "…", "status": "running", "state": "active", "model": "…",
                "swarm": "swarm", "hasLog": true, "sessionID": "ses_…", "context": { /* … */ } } ],
  "counts": { "running": 1, "queued": 0, "total": 2 },
  "swarm": { "title": "…", "head": 4, "count": 3, "activeWorkers": 1, "waitingWorkers": 0 },
  "folders": [ { "name": "app", "path": "C:\\work\\app", "isGit": true } ],
  "presets": [ { "id": "feature", "label": "Feature Builder", "glyph": "…", "color": "…", "tagline": "…" } ],
  "config": { "defaultModel": "", "isolateByDefault": true, "maxParallel": 1 }
}
```

Long strings in agent titles are capped at 120 characters. Unknown fields are ignored by
the TUI plugin.

### 3.3.2 `GET /api/bridge/log?id=<agentId>`

Returns `{ ok: true, id, title, status, truncated, log }` where `log` is the agent's raw
log text (latest 120,000 characters; `truncated` is true when older text was dropped).
Unknown agents return `404 { "error": "Agent not found" }`.

### 3.3.3 `POST /api/bridge/open`

Body (≤ 16 KB):

- `{ "url": "https://github.com/…" }` — only `http(s)` URLs; opens in the OS browser.
- `{ "path": "src/auth.ts", "base": "C:\\work\\app" }` — resolves like the VS Code sidebar
  (`base`, then workspace/orchestrator folders) and opens the file in VS Code **beside the
  active editor** (`preview: true`, `ViewColumn.Beside`).

Response: `{ "ok": true, "path": "<absolute path>" }` or `{ "ok": true, "url": "…" }`;
`{ "ok": false, "error": "…" }` for missing/escaping files or rejected URLs; `400` for
invalid JSON; `413` for an oversized body.

### 3.4 `POST /api/swarm`

Body is the `swarm` tool input plus caller hints (`sessionID`, `hint`, `directory`).
Responses are the JSON objects the plugin formats into tool results. Actions:

| Action | Required | Effect |
| --- | --- | --- |
| `status` | — | Board title/head + deployed workers (name, state, role, model, agent id, isolation, queued count, turns, last post, error). |
| `title` | `title` | Set the swarm/board title (coordinator only). |
| `add` | `name`, `brief` (+ optional `role`, `model`, `isolate`, `folder`, `tasks[]`, `n`) | Deploy Agent Deck worker(s); posts the brief to the board. |
| `kill` | `name` | Stop and retire a worker (coordinator or its owner). |
| `model` | `name`, `model` | Change a worker's model for its next turn. |

`swarm { action: "models" }` is answered inside the plugin from OpenCode's model list
(`ctx.model.list()` / `ctx.model.default()`) and never calls the bridge; sending `models`
to `POST /api/swarm` returns `400 Unknown swarm action "models"`.

`sessionID` / `hint` identify the caller (coordinator vs worker, `@name`). Workers may
add helpers; only the coordinator may `title` the swarm. A successful `add` returns
`{ ok, added: [{ name, agentId, role, roleLabel, model, status }], head, title, open_board, note }`;
`kill` returns `{ ok, killed[], head, title, open_board }`.

### 3.5 Board and long-poll

`GET /api/board` accepts `since`, `limit` (default 100, max 500) and caller hints and
returns `{ title, head, since, messages[], summary, caller }` — there is no top-level
`count`; `summary` is `{ title, head, count, last }` and `caller` is `{ from, isWorker }`.
`messages[]` is `{ seq, from, kind: "post"|"status"|"system", text, ts, mentions[] }` (plus
`agentId` on agent posts).

`POST /api/board` validates non-empty text (max 8,000 chars), attributes the author from
`sessionID` / `hint` (an arbitrary `from` is not accepted over HTTP), persists the board,
wakes or queues mentioned workers and the coordinator waiter, pushes a sidebar state, and
returns `{ message, head, title, delivered[], undelivered[] }`.

`POST /api/swarm/wait` accepts `{ since, mentions_only, timeout_ms, sessionID, hint }`
and resolves when a newer post mentions the caller (`mentions_only` default true) or the
timeout (default 45 s, max 120 s) ends. The HTTP connection stays open; if the client
disconnects the wait is aborted.

### 3.6 `POST /api/action`

The same action vocabulary as the sidebar's `postMessage` API (section 7). The server
answers immediately:

```json
{ "ok": true }
```

Long-running side effects (native folder dialog, deployment) report later through the
sidebar state push or the SSE mirror. Invalid JSON/non-object → `400`, oversized → `413`.

### 3.7 `GET /api/events` (optional SSE mirror)

Response headers:

```
Content-Type: text/event-stream; charset=utf-8
Cache-Control: no-store
Connection: keep-alive
X-Accel-Buffering: no
```

On connect the server writes `retry: 2000`, then a `state` event with the current
snapshot. A heartbeat comment `: ping` is written every 15 seconds. Events:

| Event | Data |
| --- | --- |
| `state` | `{ state: Snapshot }` (section 6) |
| `agentEvent` | `{ agentId, event: TimelineEvent }` |
| `toast` | `{ kind: "info"\|"error", message }` |
| `folderPicked` | `{ folder: { name, path, isGit } }` |
| `swarm` | `{ board: { title, head, count, last }, message: BoardMessage\|null }` |

The sidebar does not use SSE; this stream exists for debugging, tests and optional
observers.

## 4. Session snapshot schema

`normalizeSession()` in `lib/sessions.js` sanitizes each feed entry. Unknown fields are
ignored; strings are trimmed and capped; only `http(s)` links survive.

```jsonc
{
  "sessionID": "ses_…",
  "title": "Ship the auth fix",
  "directory": "C:\\work\\app",
  "parentID": null,                     // child sessions are shown as subagents
  "agent": "",
  "model": "opencode/big-model",        // provider/model string
  "modelName": "",
  "status": "busy",                     // busy | retry | idle
  "outcome": "succeeded",               // succeeded | failed | interrupted | null
  "error": null,
  "createdAt": 0, "startedAt": 0, "endedAt": null, "updatedAt": 0,
  "tokens": { "input": 1000, "output": 400, "reasoning": 100, "cacheRead": 20000, "cacheWrite": 0 },
  "cost": 0.0142,
  "context": {
    "used": 52000, "limit": 200000, "reserve": 30000, "trigger": 170000,
    "remaining": 148000, "remainingToTrigger": 118000,
    "percent": 26, "leftPercent": 74,
    "level": "ok",                      // ok | warn | crit | unknown
    "steps": 3,
    "estimated": false, "compacted": false,
    "model": { "providerID": "opencode", "id": "big-model", "variant": "" }
  },
  "steps": 3,
  "compacted": false,
  "activity": { "kind": "tool", "tool": "edit", "detail": "README.md", "since": 1766000000000 },
  "lastText": "Delegating the parser work",
  "files": [ { "path": "src/auth.ts" } ],
  "links": [ "https://github.com/acme/repo/pull/42" ],
  "skills": [ { "name": "frontend-design" } ],
  "questions": [ { "text": "OAuth or magic link?", "ts": 1766000000000 } ],
  "usedSwarm": true
}
```

`normalizeSession` caps text: `title` 120, `lastText` 400, `files` 60, `links` 16
(`http(s)` only), `skills` 12, `questions` 6; `activity.kind` defaults to `"working"`.
`context` is `null` unless a positive `limit` is known (so token totals still render but no
fake countdown). `tokens` is always present with integer fields (zero when unknown);
`cacheRead`/`cacheWrite` accept flat or nested `cache.read`/`cache.write` input.

### 4.1 Context meter

- `used` = measured context tokens (OpenCode context-usage endpoint) or a fallback
  estimate; `limit` = model context window; `trigger` = `compactionTrigger` or
  `limit - reserve`.
- `remaining = max(0, limit - used)` — this is the **tokens left** number in the
  sidebar.
- `level`:
  - `crit` when `remainingToTrigger <= 0` (compaction due);
  - else `warn` when `leftPercent <= 25`;
  - else `ok`;
  - `unknown` when no context window is known.
- `estimated: true` means the OpenCode usage endpoint was unavailable and the plugin
  derived `used` from step tokens + model limit; the sidebar shows an `est.` tag.
- `compacted: true` means OpenCode compacted the session.

## 5. Orchestrator selection

`pickOrchestrator(sessions, opts)` chooses the operator's main session:

- Candidates exclude every Agent Deck agent `sessionID` (workers created by `swarm add` or
  the New agent modal). When present, `opts.preferredId` — the remembered
  `coordinatorSessionID`, else the last chosen orchestrator — wins immediately if still
  among the candidates.
- Top-level sessions (`!parentID`) are preferred over child sessions.
- Score: `usedSwarm` (+1,000,000) → directory is one of the workspace, custom or agent
  folders (+10,000) → `status === "busy"` (+500) → recency proportional to the newest
  `updatedAt` (up to +300).
- If no candidate exists, the sidebar shows the missing-orchestrator card with
  *Install plugin* and the bridge liveness line.

## 6. Sidebar snapshot (`state` message)

The sidebar receives the full snapshot over `postMessage`; the same shape is used by
`GET /api/events`:

```jsonc
{
  "agents": [ /* AgentSummary[] */ ],
  "presets": [ { "id": "feature", "label": "Feature Builder", "glyph": "✦", "color": "#3b82f6", "tagline": "…", "placeholder": "…" } ],
  "folders": [ { "name": "app", "path": "C:\\work\\app", "isGit": true } ],
  "counts": { "running": 1, "queued": 1, "done": 2, "failed": 0 },
  "config": { "maxParallel": 1, "defaultModel": "", "isolateByDefault": true, "autoApprove": true, "executableOk": true, "executable": "…" },
  "swarm": { /* swarm summary */ },
  "board": { "title": "Auth fix swarm", "head": 3, "count": 3, "messages": [ /* last 60 */ ] },
  "orchestrator": { /* normalized SessionSnapshot | null */ },
  "sessions": [ /* merged SessionSnapshot[] */ ],
  "sections": {
    "artifacts": [ { "path": "src/auth.ts", "name": "auth.ts", "source": "orchestrator", "kind": "artifact" } ],
    "documents": [ … ], "uploads": [ … ],
    "links": [ { "url": "https://…", "source": "orchestrator", "pr": true } ],
    "pullRequests": [ { "url": "https://…", "source": "orchestrator" } ],
    "skills": [ { "name": "frontend-design", "source": "orchestrator" } ],
    "questions": [ { "text": "…", "source": "orchestrator", "ts": 0 } ],
    "goals": [ { "text": "Auth fix swarm", "source": "swarm" } ],
    "subagents": [ /* Agent Deck agents + observed child sessions */ ],
    "backgroundTasks": [ /* active/queued workers + busy sessions */ ]
  },
  "bridge": { "alive": true, "lastFeedAt": 0, "protocol": 2, "feeds": [ … ] },
  "git": { "files": [ { "path": "README.md", "status": "M" } ], "dir": "C:\\work\\app", "at": 0 }
}
```

`orchestrator.status` is `busy | retry | idle`; the sidebar pill reads Working / Retrying /
Idle, or Failed when idle with `outcome === "failed"`. `counts.failed` counts both `failed`
and `interrupted` agents. The board `messages[]` array in the snapshot is the last 60
posts.

`AgentSummary` (sidebar cards): `id`, `title`, `role`, `roleLabel`, `roleGlyph`,
`roleColor`, `task`, `folder`, `folderName`, `isolate`, `worktree`, `model`, `status`,
`sessionID`, timestamps, `tokens`, `cost`, `error`, `exitCode`, `turns`, `parentId`,
`depth`, `queuedCount`, `childrenCount`, `hasLog`, `swarm` (`name`, `owner`, `killed`,
`waiting`).

Section order rendered by the sidebar:
`subagents, background, goals, artifacts, modifiedFiles, documents, links,
pullRequests, sideQuestions, skills, uploads`. Once a session is observed, every visible
section renders even at count `0` (with an empty-state line); sections are hidden only by
the operator — via **Customize Sections** (11 checklist rows) or a section's `⋯` menu
(**Hide section**); both persist in the webview state (`vscode.setState({sections})`) and
show the `N hidden` badge. File rows (`openFile`) open beside the active editor
(`ViewColumn.Beside`, preview) or toast `File not found: …`.

## 7. Sidebar `postMessage` protocol

The extension and webview exchange messages through VS Code:

**Extension → webview:** `state`, `log {id, text}`, `openLog {id}`, `openNewAgent`,
`toast {kind, message}`, `folderPicked {folder}`.

**Webview → extension:** `ready`, `spawnAgent {payload:{role, task, folder, isolate,
title, model, parentId?}}`, `stopAgent {id}`, `stopAll`, `deleteAgent {id}`,
`cloneAgent {id}`, `followUp {id, message}`, `sendMessage {id, text}`,
`cancelQueuedMessage {id, messageId}`, `revealFolder {id}`, `openWorktree {id}`,
`openFile {path, base}`, `openExternal {url}`, `postBoard {text}`, `watchLog {id}`,
`unwatchLog {id}`, `browseFolder`, `copyLog {id}`, `refresh`, `installPlugin`,
`openSettings`, `openMissionControl` (legacy name — focuses the sidebar).

The bundled sidebar (`media/main.js`) posts every message above except `followUp`,
`sendMessage`, `cancelQueuedMessage` and `openMissionControl`; those four are still
accepted from the bridge's `POST /api/action`, tests and legacy callers.

The webview only renders; `AgentManager` remains the single source of truth. Actions
that change state cause the extension to push a fresh `state` snapshot.

## 8. Sequence diagrams

### 8.1 Orchestrator deploys a worker

```
Operator          OpenCode (orchestrator + plugin)        MissionServer        AgentManager        Sidebar
   │                          │                                │                   │                 │
   ├─ "use the swarm…" ──────►│ swarm add {name, brief}        │                   │                 │
   │                          ├─ POST /api/swarm ─────────────►│                   │                 │
   │                          │                                ├─ handleSwarm ────►│ create agent    │
   │                          │                                │                   ├─ queue/worktree│
   │                          │◄─ {ok, worker} ────────────────┤                   │                 │
   │                          │                                │◄─ pushState ──────┤                 │
   │                          │                                ├─ postMessage(state) ────────────────►│
   │                          │                                │                   │                 │ Subagents +
   │                          │                                │                   │                 │ Background
```

### 8.2 Live session feed → tokens-left countdown

```
OpenCode session/events          Plugin                          MissionServer               Sidebar
        │                           │                                  │                        │
        ├─ session updated ───────►│ update in-memory snapshot        │                        │
        │                           ├─ GET /context/usage (service) ──►│ (opencode service API) │
        │                           │◄─ {window:{measured,limit,…}} ───┤                        │
        │                           ├─ POST /api/bridge/sessions ─────►│                        │
        │                           │                                  ├─ handleBridgeSessions │
        │                           │                                  ├─ merge/prune feeds    │
        │                           │                                  ├─ derive orchestrator  │
        │                           │                                  ├─ deriveSections       │
        │                           │                                  ├─ postMessage(state) ─►│ orchestrator card
        │                           │                                  │                        │ 148k tokens left
        │                           │                                  │                        │ gauge 26 %
```

## 9. OpenCode TUI sidebar (plugin `tui.tsx`)

OpenCode 2.5.1+ loads `tui.tsx` beside `index.js` as the plugin's TUI part. It uses
`Plugin.define({ id: "agent-deck.tui", setup(context) })` and:

- polls `GET /api/bridge/sidebar?dir=<session folder>` every 2 s (token from
  `~/.agent-deck/bridge.json`, `x-agent-deck-token`), showing an offline line when the
  bridge is missing/closed. The folder comes from the sidebar slot's `sessionID`
  (`context.data.session.get(sessionID).location.directory`), falling back to the process
  location then `cwd`; when the user switches to a session of another project the scope
  updates immediately and stale in-flight responses are dropped;
- appends a `<box>` to the `sidebar.content` slot (rendered under OpenCode's built-in
  sidebar sections and before `sidebar.footer`): header `◈ Agent Deck ● live + New ⋯`,
  orchestrator line (title, status dot, model, tokens left), then each non-hidden
  section in the same order/glyphs/caps/empty-state text as the VS Code sidebar;
- per-section `⋯` opens `context.ui.dialog.select` with **Hide section**, **See all N /
  Show less** (when overflowing) and **Customize sections…** (toggle list + reset);
  visibility and expansion persist via `context.storage.store("agent-deck", { initial:
  { hidden: [], seeAll: [] } })`;
- subagent/background rows open the agent log dialog (`GET /api/bridge/log`, scrollbox)
  or navigate to the observed child session; artifact/document/upload/modified-file rows
  call `POST /api/bridge/open` (`{path, base}`); links/PRs call `POST /api/bridge/open`
  (`{url}`); goals/questions/skills are text rows;
- `+ New` and the palette command **Agent Deck: New agent** run prompt (task) → select
  (role preset) → select (folder) → confirm (worktree on git folders), then
  `POST /api/action { type: "spawnAgent", payload: { title: "", task, role, folder, isolate } }`;
- **Agent Deck: Swarm board** / `/swarm-board` opens a board dialog (`GET /api/board`,
  `p` posts via `POST /api/action { type: "postBoard", text }`); **Customize sections**
  opens the checklist;
- while a session panel (file/diff viewer) or the full-screen diff route is active, an
  `app` slot bar shows `◈ Agent Deck  Back to deck  + New`. **Back to deck** closes the
  panel (dispatches `session.sidebar.toggle` or navigates to the diff route's `returnRoute`)
  and reveals the Agent Deck sidebar; **+ New** does the same and starts the new-agent flow.

## 10. Versioning and compatibility

- Contract version is **2.0** (`protocol: 2`). The plugin and extension both send
  `protocol: 2`; `/api/bridge/ping` and `/api/swarm/ping` report it.
- Unknown JSON fields, unknown session `activity.kind` values and unknown section ids
  must be ignored by the sidebar.
- Legacy compatibility kept for existing keybindings/tests: the command
  `agentDeck.openMissionControl` now focuses the Agent Deck sidebar; `/api/swarm/ping`
  aliases `/api/bridge/ping`; `/api/action` and `followUp` remain available for tests
  and back-compat.
- The browser Mission Control document and static assets (`mission.html`, `mission.js`,
  `mission.css`) were removed; requesting them returns `404`.
- The OpenCode TUI plugin part (`tui.tsx`) is additive: it only consumes the routes in
  section 3 plus `/api/action` and `/api/board`; removing it leaves the VS Code sidebar and
  the orchestrator tools unaffected.
