/**
 * Agent Deck — OpenCode TUI plugin (the `./tui` part beside `index.js`).
 *
 * Renders the Agent Deck sections inside OpenCode's own session sidebar
 * (`sidebar.content` slot), right below OpenCode's built-in sections:
 *   Subagents, Background Tasks, Goals, Artifacts, Modified Files, Documents,
 *   Links, Pull Requests, Side Questions, Skills Used, Uploads.
 *
 * Data comes from the Agent Deck VS Code extension over the same loopback
 * bridge (protocol 2, ~/.agent-deck/bridge.json):
 *   GET  /api/bridge/sidebar   compact state + derived sections (polled every 2 s)
 *   GET  /api/bridge/log       agent log for the log viewer dialog
 *   POST /api/bridge/open      open a file beside the VS Code editor or a URL
 *   POST /api/action           spawnAgent / postBoard
 *
 * Every section stays visible with its count (0 when empty), has a `⋯` menu
 * (Hide section / See all / Customize sections…) and rows that open the agent
 * log, the OpenCode subagent session, the file in VS Code, or the link.
 */

import { Plugin } from "@opencode/plugin/tui"
import { createEffect, createMemo, createSignal, For, Show } from "solid-js"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"

const PROTOCOL = 2
const POLL_MS = 2000

const SECTION_DEFS = [
  { id: "subagents", title: "Subagents", glyph: "◈", empty: "No subagents yet — workers the orchestrator deploys appear here" },
  { id: "background", title: "Background Tasks", glyph: "◷", empty: "No background tasks" },
  { id: "goals", title: "Goals", glyph: "◎", empty: "No goals yet" },
  { id: "artifacts", title: "Artifacts", glyph: "▣", empty: "No artifacts yet" },
  { id: "modifiedFiles", title: "Modified Files", glyph: "✎", empty: "No modified files" },
  { id: "documents", title: "Documents", glyph: "▤", empty: "No documents yet" },
  { id: "links", title: "Links", glyph: "↗", empty: "No links yet" },
  { id: "pullRequests", title: "Pull Requests", glyph: "⑂", empty: "No pull requests yet" },
  { id: "sideQuestions", title: "Side Questions", glyph: "?", empty: "No side questions" },
  { id: "skills", title: "Skills Used", glyph: "✦", empty: "No skills used yet" },
  { id: "uploads", title: "Uploads", glyph: "⇧", empty: "No uploads yet" },
]

// Checklist order mirrors the "Customize Sections" list in the VS Code sidebar.
const CHECKLIST_ORDER = [
  "pullRequests",
  "subagents",
  "sideQuestions",
  "background",
  "goals",
  "documents",
  "artifacts",
  "links",
  "modifiedFiles",
  "uploads",
  "skills",
]

const SECTION_BY_ID: Record<string, any> = {}
for (const def of SECTION_DEFS) SECTION_BY_ID[def.id] = def

// ------------------------------------------------------------------ debug log

function debugEnabled() {
  if (process.env.AGENT_DECK_TUI_DEBUG === "1") return true
  try {
    return fs.existsSync(path.join(os.homedir(), ".agent-deck", "tui-debug.flag"))
  } catch {
    return false
  }
}

function debug(message: string) {
  if (!debugEnabled()) return
  try {
    const file = path.join(os.homedir(), ".agent-deck", "tui-debug.log")
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, new Date().toISOString() + " " + message + "\n")
  } catch {
    /* ignore */
  }
}

// ------------------------------------------------------------------ bridge io

function bridgeFile() {
  const override = String(process.env.AGENT_DECK_BRIDGE_FILE || "").trim()
  if (override) return override
  return path.join(os.homedir(), ".agent-deck", "bridge.json")
}

function readBridgeInfo(): any {
  try {
    const parsed = JSON.parse(fs.readFileSync(bridgeFile(), "utf8"))
    if (parsed && parsed.port && parsed.token) return parsed
  } catch {
    /* not running */
  }
  return null
}

function bridgeRequest(method: string, pathname: string, body?: any, timeoutMs?: number): Promise<any> {
  const info = readBridgeInfo()
  if (!info) return Promise.reject(new Error("Agent Deck is not running (no bridge file). Open the Agent Deck sidebar in VS Code."))
  const payload = body === undefined || body === null ? null : JSON.stringify(body)
  const limit = timeoutMs || 3000
  return new Promise((resolve, reject) => {
    let settled = false
    const done = (fn: (value: any) => void, value: any) => {
      if (settled) return
      settled = true
      fn(value)
    }
    const req = http.request(
      {
        host: "127.0.0.1",
        port: Number(info.port),
        path: pathname,
        method,
        headers: {
          "x-agent-deck-token": String(info.token),
          ...(payload
            ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }
            : {}),
        },
      },
      (res) => {
        const chunks: any[] = []
        res.on("data", (chunk) => chunks.push(chunk))
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8")
          let data: any = null
          try {
            data = raw ? JSON.parse(raw) : null
          } catch {
            data = null
          }
          if (res.statusCode && res.statusCode >= 400) {
            return done(reject, new Error((data && data.error) || raw || "HTTP " + res.statusCode))
          }
          done(resolve, data)
        })
      },
    )
    req.setTimeout(limit, () => req.destroy(new Error("Agent Deck bridge timed out.")))
    req.on("error", (err: any) => {
      const code = err && err.code
      const msg =
        code === "ECONNREFUSED" || code === "ECONNRESET"
          ? "Agent Deck is not running (bridge port closed). Open the Agent Deck sidebar in VS Code."
          : String((err && err.message) || err)
      done(reject, new Error(msg))
    })
    if (payload) req.write(payload)
    req.end()
  })
}

// ------------------------------------------------------------------- helpers

function arr(value: any): any[] {
  return Array.isArray(value) ? value : []
}

function capOf(id: string) {
  return id === "subagents" ? 5 : 4
}

function sectionItems(data: any, id: string): any[] {
  if (!data) return []
  const sec = data.sections || {}
  switch (id) {
    case "subagents":
      return arr(sec.subagents)
    case "background":
      return arr(sec.backgroundTasks)
    case "goals":
      return arr(sec.goals)
    case "artifacts":
      return arr(sec.artifacts)
    case "documents":
      return arr(sec.documents)
    case "uploads":
      return arr(sec.uploads)
    case "links":
      return arr(sec.links)
    case "pullRequests":
      return arr(sec.pullRequests)
    case "sideQuestions":
      return arr(sec.questions)
    case "skills":
      return arr(sec.skills)
    case "modifiedFiles":
      return arr(data.modifiedFiles)
    default:
      return []
  }
}

function isHidden(view: any, id: string) {
  return arr(view && view.hidden).includes(id)
}

function isSeeAll(view: any, id: string) {
  return arr(view && view.seeAll).includes(id)
}

function baseName(p: any) {
  const s = String(p || "").replace(/\\/g, "/")
  const parts = s.split("/").filter(Boolean)
  return parts.length ? parts[parts.length - 1] : s
}

function fmtK(n: any) {
  const value = Math.max(0, Math.floor(Number(n) || 0))
  if (value >= 1000000) return (value / 1000000).toFixed(value >= 10000000 ? 0 : 1) + "M"
  if (value >= 10000) return Math.round(value / 1000) + "k"
  if (value >= 1000) return (value / 1000).toFixed(1) + "k"
  return String(value)
}

function stripAnsi(text: any) {
  return String(text == null ? "" : text).replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
}

function baseDirOf(data: any) {
  return String((data && data.git && data.git.dir) || (data && data.orchestrator && data.orchestrator.directory) || "")
}

function stateColor(theme: any, state: string) {
  if (state === "active") return theme.text.feedback.success.base
  if (state === "failed" || state === "killed") return theme.text.feedback.error.base
  if (state === "queued") return theme.text.feedback.warning.base
  return theme.text.muted
}

function statusToState(status: string) {
  if (status === "running") return "active"
  if (status === "queued") return "queued"
  if (status === "failed" || status === "interrupted") return "failed"
  if (status === "done") return "done"
  return "stopped"
}

function statusLabel(state: string) {
  if (state === "active") return "working"
  return state || "idle"
}

function activityLabel(activity: any) {
  if (!activity) return "working"
  if (typeof activity === "string") return activity
  const detail = activity.detail || activity.label || activity.name || ""
  const kind = activity.kind || ""
  if (detail) return String(detail)
  if (kind === "thinking") return "thinking"
  if (kind === "tool" || kind === "tool_use") return "using a tool"
  return String(kind || "working")
}

/**
 * Resolve the OpenCode project folder the sidebar should show Agent Deck state
 * for. The slot's session location wins (so switching sessions/tabs/projects
 * switches the deck), then the TUI process location, then the cwd.
 */
function resolveScopeDir(context: any, sessionID?: string): string {
  try {
    if (sessionID && context.data && context.data.session && typeof context.data.session.get === "function") {
      const info = context.data.session.get(sessionID)
      const dir = info && info.location && info.location.directory
      if (dir) return String(dir)
    }
  } catch {
    /* fall back to the process location */
  }
  try {
    const loc = context.location
    if (loc && loc.directory) return String(loc.directory)
  } catch {
    /* fall back to cwd */
  }
  try {
    return process.cwd()
  } catch {
    return ""
  }
}

function orchestratorMeta(o: any) {
  if (!o) return ""
  const bits: string[] = []
  const model = o.modelName || (o.model && (o.model.id || o.model.modelID)) || (typeof o.model === "string" ? o.model : "")
  if (model) bits.push(String(model))
  const ctx = o.context
  if (ctx && typeof ctx === "object") {
    if (ctx.remaining !== null && ctx.remaining !== undefined) bits.push(fmtK(ctx.remaining) + " tokens left")
    else if (ctx.limit) bits.push(fmtK(ctx.limit) + " window")
  }
  return bits.join(" · ")
}

function toast(context: any, message: string, variant?: string) {
  try {
    context.ui.toast.show({ title: "Agent Deck", message, variant: variant || "info", duration: 3000 })
  } catch {
    /* ignore */
  }
}

// ----------------------------------------------------------- view (storage)

async function writeView(updateView: any, mutate: (draft: any) => void) {
  try {
    await updateView((draft: any) => {
      if (!Array.isArray(draft.hidden)) draft.hidden = []
      if (!Array.isArray(draft.seeAll)) draft.seeAll = []
      mutate(draft)
    })
  } catch (err: any) {
    debug("view write failed " + String((err && err.message) || err))
  }
}

function setHidden(updateView: any, hidden: string[]) {
  return writeView(updateView, (draft) => {
    draft.hidden = hidden
  })
}

function setSeeAll(updateView: any, seeAll: string[]) {
  return writeView(updateView, (draft) => {
    draft.seeAll = seeAll
  })
}

// ------------------------------------------------------------------ actions

async function openViaBridge(context: any, payload: any) {
  try {
    const res = await bridgeRequest("POST", "/api/bridge/open", payload, 5000)
    if (res && res.ok) {
      if (payload.url) toast(context, "Opened link in the browser", "success")
      else toast(context, "Opened " + baseName(res.path || payload.path) + " in VS Code", "success")
      return
    }
    toast(context, (res && res.error) || "Could not open in VS Code.", "error")
  } catch (err: any) {
    toast(context, String((err && err.message) || err), "error")
  }
}

function openSession(context: any, sessionID: string) {
  if (!sessionID) return
  try {
    const tabs = context.ui.tabs
    if (tabs && tabs.enabled && tabs.enabled() && tabs.focus(sessionID)) return
    context.ui.router.navigate({ type: "session", sessionID })
  } catch (err: any) {
    toast(context, "Could not open session: " + String((err && err.message) || err), "error")
  }
}

function itemClick(context: any, data: any, sectionId: string, item: any) {
  if (!item) return
  switch (sectionId) {
    case "subagents":
      if (item.kind === "session" && item.sessionID) return openSession(context, item.sessionID)
      if (item.id) return openLogDialog(context, item.id, item.title || item.label || "Agent log")
      return
    case "background":
      if (item.kind === "session" && item.sessionID) return openSession(context, item.sessionID)
      if (item.id) return openLogDialog(context, item.id, item.label || "Agent log")
      return
    case "artifacts":
    case "documents":
    case "uploads":
      if (item.path) return openViaBridge(context, { path: item.path, base: baseDirOf(data) })
      return
    case "modifiedFiles":
      if (item.path)
        return openViaBridge(context, {
          path: item.path,
          base: item.base || (data && data.git && data.git.dir) || baseDirOf(data),
        })
      return
    case "links":
    case "pullRequests":
      if (item.url) return openViaBridge(context, { url: item.url })
      return
    default:
      return
  }
}

// --------------------------------------------------------------- log dialog

function openLogDialog(context: any, id: string, title: string) {
  try {
    context.ui.dialog.show(() => <LogDialog context={context} id={id} title={title || "Agent log"} />)
    context.ui.dialog.set({ size: "xlarge" })
  } catch (err: any) {
    toast(context, "Could not open log: " + String((err && err.message) || err), "error")
  }
}

function LogDialog(props: { context: any; id: string; title: string }) {
  const context = props.context
  const theme = context.theme
  const [info, setInfo] = createSignal<any>({
    loading: true,
    error: "",
    text: "",
    title: props.title || "Agent log",
    status: "",
    truncated: false,
  })
  let scroll: any

  try {
    context.keymap.layer(() => ({
      mode: "modal",
      commands: [
        { bind: "up", title: "Scroll up", group: "Dialog", run: () => scroll && scroll.scrollBy(-1) },
        { bind: "down", title: "Scroll down", group: "Dialog", run: () => scroll && scroll.scrollBy(1) },
        { bind: "pageup", title: "Scroll page up", group: "Dialog", run: () => scroll && scroll.scrollBy(-16) },
        { bind: "pagedown", title: "Scroll page down", group: "Dialog", run: () => scroll && scroll.scrollBy(16) },
        { bind: "home", title: "Scroll to top", group: "Dialog", run: () => scroll && scroll.scrollTo(0) },
        { bind: "end", title: "Scroll to bottom", group: "Dialog", run: () => scroll && scroll.scrollTo(scroll.scrollHeight || 0) },
      ],
    }))
  } catch (err: any) {
    debug("log dialog keymap error " + String((err && err.message) || err))
  }

  void bridgeRequest("GET", "/api/bridge/log?id=" + encodeURIComponent(props.id), undefined, 3000)
    .then((data) => {
      if (data && data.ok) {
        setInfo({
          loading: false,
          error: "",
          text: stripAnsi(data.log || ""),
          title: data.title || props.title || "Agent log",
          status: data.status || "",
          truncated: Boolean(data.truncated),
        })
        debug("log dialog loaded " + props.id + " bytes=" + String((data.log || "").length))
      } else {
        setInfo({
          loading: false,
          error: (data && data.error) || "Agent not found.",
          text: "",
          title: props.title || "Agent log",
          status: "",
          truncated: false,
        })
      }
    })
    .catch((err: any) => {
      setInfo({
        loading: false,
        error: String((err && err.message) || err),
        text: "",
        title: props.title || "Agent log",
        status: "",
        truncated: false,
      })
    })

  return (
    <box paddingLeft={3} paddingRight={3} paddingBottom={1} gap={1}>
      <box flexDirection="row" gap={1}>
        <text fg={theme.text.base} flexGrow={1} minWidth={0} wrapMode="none" truncate>
          <b>{info().title}</b>
        </text>
        <Show when={info().status}>
          <text fg={stateColor(theme, statusToState(info().status))} flexShrink={0}>
            {statusLabel(statusToState(info().status))}
          </text>
        </Show>
        <text fg={theme.text.muted} flexShrink={0} onMouseUp={() => context.ui.dialog.clear()}>
          esc
        </text>
      </box>
      <Show
        when={!info().loading}
        fallback={<text fg={theme.text.muted}>Loading log…</text>}
      >
        <Show
          when={!info().error}
          fallback={
            <text fg={theme.text.feedback.error.base} wrapMode="word">
              {info().error}
            </text>
          }
        >
          <Show
            when={info().text}
            fallback={<text fg={theme.text.muted}>No log output yet.</text>}
          >
            <scrollbox
              ref={(element: any) => {
                scroll = element
              }}
              maxHeight={22}
              contentOptions={{ minHeight: 0 }}
            >
              <text fg={theme.text.base} wrapMode="word">
                {info().text}
              </text>
            </scrollbox>
            <Show when={info().truncated}>
              <text fg={theme.text.faint}>Showing the latest 120,000 characters.</text>
            </Show>
          </Show>
        </Show>
      </Show>
      <text fg={theme.text.muted}>↑/↓ scroll · PgUp/PgDn · esc close</text>
    </box>
  )
}

// --------------------------------------------------------------- board dialog

function openBoardDialog(context: any, refresh?: () => void) {
  try {
    context.ui.dialog.show(() => <BoardDialog context={context} refresh={refresh} />)
    context.ui.dialog.set({ size: "xlarge" })
  } catch (err: any) {
    toast(context, "Could not open board: " + String((err && err.message) || err), "error")
  }
}

function BoardDialog(props: { context: any; refresh?: () => void }) {
  const context = props.context
  const theme = context.theme
  const [board, setBoard] = createSignal<any>({ loading: true, error: "", title: "Swarm board", head: 0, messages: [] })
  let scroll: any

  const load = () => {
    bridgeRequest("GET", "/api/board?limit=60", undefined, 3000)
      .then((data) => {
        if (data) {
          setBoard({
            loading: false,
            error: "",
            title: data.title || "Shared board",
            head: data.head || 0,
            messages: arr(data.messages),
          })
        } else {
          setBoard({ loading: false, error: "Unexpected board response.", title: "Swarm board", head: 0, messages: [] })
        }
      })
      .catch((err: any) =>
        setBoard({
          loading: false,
          error: String((err && err.message) || err),
          title: "Swarm board",
          head: 0,
          messages: [],
        }),
      )
  }
  load()

  try {
    context.keymap.layer(() => ({
      mode: "modal",
      commands: [
        { bind: "up", title: "Scroll up", group: "Dialog", run: () => scroll && scroll.scrollBy(-1) },
        { bind: "down", title: "Scroll down", group: "Dialog", run: () => scroll && scroll.scrollBy(1) },
        { bind: "pageup", title: "Scroll page up", group: "Dialog", run: () => scroll && scroll.scrollBy(-16) },
        { bind: "pagedown", title: "Scroll page down", group: "Dialog", run: () => scroll && scroll.scrollBy(16) },
        { bind: "end", title: "Scroll to bottom", group: "Dialog", run: () => scroll && scroll.scrollTo(scroll.scrollHeight || 0) },
        {
          bind: "p",
          title: "Post to the board",
          group: "Dialog",
          run: () => {
            void (async () => {
              const text = await context.ui.dialog.prompt({
                title: "Post to the swarm board",
                description: "Mention @worker to wake it, @coordinator to reach the orchestrator",
                placeholder: "Message…",
              })
              if (text === undefined || !String(text).trim()) return
              try {
                await bridgeRequest("POST", "/api/action", { type: "postBoard", text: String(text).trim() }, 4000)
                toast(props.context, "Posted to the board", "success")
                if (props.refresh) props.refresh()
              } catch (err: any) {
                toast(props.context, String((err && err.message) || err), "error")
              }
              openBoardDialog(props.context, props.refresh)
            })()
          },
        },
      ],
    }))
  } catch (err: any) {
    debug("board dialog keymap error " + String((err && err.message) || err))
  }

  return (
    <box paddingLeft={3} paddingRight={3} paddingBottom={1} gap={1}>
      <box flexDirection="row" gap={1}>
        <text fg={theme.text.base} flexGrow={1} minWidth={0} wrapMode="none" truncate>
          <b>Swarm board · {board().title}</b>
        </text>
        <text fg={theme.text.muted} flexShrink={0}>#{String(board().head || 0)}</text>
        <text fg={theme.text.muted} flexShrink={0} onMouseUp={() => context.ui.dialog.clear()}>
          esc
        </text>
      </box>
      <Show when={!board().loading} fallback={<text fg={theme.text.muted}>Loading board…</text>}>
        <Show
          when={!board().error}
          fallback={
            <text fg={theme.text.feedback.error.base} wrapMode="word">
              {board().error}
            </text>
          }
        >
          <Show
            when={board().messages.length > 0}
            fallback={<text fg={theme.text.muted}>No posts yet. Press p to post to the board.</text>}
          >
            <scrollbox
              ref={(element: any) => {
                scroll = element
              }}
              maxHeight={22}
              contentOptions={{ minHeight: 0 }}
            >
              <box gap={0}>
                <For each={board().messages}>
                  {(m: any) => (
                    <box gap={0} marginBottom={1}>
                      <text fg={theme.text.muted} wrapMode="none" truncate>
                        #{String(m.seq)} @{String(m.from || "coordinator")}
                        {m.kind && m.kind !== "post" ? " · " + String(m.kind) : ""}
                      </text>
                      <text fg={theme.text.base} wrapMode="word">
                        {String(m.text || "")}
                      </text>
                    </box>
                  )}
                </For>
              </box>
            </scrollbox>
          </Show>
        </Show>
      </Show>
      <text fg={theme.text.muted}>p post · ↑/↓ scroll · esc close</text>
    </box>
  )
}

// --------------------------------------------------------------- new agent

async function newAgentFlow(context: any, data: any, refresh?: () => void) {
  if (!data || data.ok !== true) {
    toast(context, "Agent Deck is offline — open the Agent Deck sidebar in VS Code first.", "error")
    return
  }
  try {
    const task = await context.ui.dialog.prompt({
      title: "New agent · Task",
      description: "What should the worker do?",
      placeholder: "Describe the task…",
    })
    if (task === undefined || !String(task).trim()) return

    let role = "feature"
    const presets = arr(data.presets)
    if (presets.length) {
      const picked = await context.ui.dialog.select({
        title: "New agent · Role",
        options: presets.map((p: any) => ({
          title: [p.glyph || "", p.label || p.id || "Agent"].join(" ").trim(),
          value: p.id || p.label || "feature",
          description: p.tagline || "",
        })),
        current: presets.some((p: any) => p.id === "feature") ? "feature" : undefined,
      })
      if (picked === undefined) return
      role = String(picked)
    }

    const folders = arr(data.folders).filter((f: any) => f && f.path)
    if (!folders.length) {
      toast(context, "No project folder available. Open a folder in VS Code first.", "error")
      return
    }
    const orchDir = String((data.orchestrator && data.orchestrator.directory) || "").toLowerCase()
    const current =
      folders.find((f: any) => String(f.path).toLowerCase() === orchDir) ||
      folders.find((f: any) => f.isGit) ||
      folders[0]
    const folder = await context.ui.dialog.select({
      title: "New agent · Folder",
      options: folders.map((f: any) => ({
        title: f.name || baseName(f.path),
        value: f.path,
        description: f.path,
      })),
      current: current && current.path,
    })
    if (folder === undefined) return
    const selected = folders.find((f: any) => f.path === folder)

    let isolate = Boolean(data.config && data.config.isolateByDefault && selected && selected.isGit)
    if (selected && selected.isGit) {
      const answer = await context.ui.dialog.confirm({
        title: "New agent · Worktree",
        message: "Run this agent in an isolated git worktree?",
        label: { confirm: "Isolated worktree", cancel: "Shared folder" },
      })
      if (answer === undefined) return
      isolate = Boolean(answer)
    }

    await bridgeRequest(
      "POST",
      "/api/action",
      {
        type: "spawnAgent",
        payload: {
          title: "",
          task: String(task).trim(),
          role,
          folder: String(folder),
          isolate,
        },
      },
      5000,
    )
    toast(context, "Agent queued · " + String(task).trim().split(/\r?\n/)[0].slice(0, 80), "success")
    if (refresh) setTimeout(() => void refresh(), 350)
  } catch (err: any) {
    toast(context, String((err && err.message) || err), "error")
  }
}

// -------------------------------------------------------- customize sections

async function customizeSections(context: any, data: any, view: any, updateView: any) {
  try {
    while (true) {
      const options: any[] = []
      const allShown = SECTION_DEFS.every((def) => !isHidden(view, def.id))
      if (!allShown) {
        options.push({
          title: "Reset to defaults",
          value: "__reset__",
          description: "Show every section again",
        })
      }
      for (const id of CHECKLIST_ORDER) {
        const def = SECTION_BY_ID[id]
        if (!def) continue
        const hidden = isHidden(view, id)
        const count = sectionItems(data, id).length
        options.push({
          title: (hidden ? "○ " : "● ") + def.title,
          value: id,
          description: hidden ? "Hidden" : "Shown · " + count + (count === 1 ? " item" : " items"),
        })
      }
      const choice = await context.ui.dialog.select({
        title: "Agent Deck · Customize sections",
        placeholder: "Toggle a section…",
        options,
      })
      if (choice === undefined) return
      if (choice === "__reset__") {
        await setHidden(updateView, [])
        continue
      }
      const hiddenNow = arr(view.hidden)
      const nextHidden = hiddenNow.includes(choice)
        ? hiddenNow.filter((id: string) => id !== choice)
        : [...hiddenNow, choice]
      await setHidden(updateView, nextHidden)
      debug("customize hidden=" + nextHidden.join("|"))
    }
  } catch (err: any) {
    debug("customize error " + String((err && err.message) || err))
  }
}

async function openSectionMenu(context: any, data: any, view: any, updateView: any, def: any) {
  try {
    const items = sectionItems(data, def.id)
    const cap = capOf(def.id)
    const showAll = isSeeAll(view, def.id)
    const options: any[] = [
      { title: "Hide section", value: "hide", description: "Hide " + def.title + " from the sidebar" },
    ]
    if (items.length > cap) {
      options.push({
        title: showAll ? "Show less" : "See all " + items.length,
        value: "seeall",
        description: showAll ? "Collapse to " + cap + " rows" : "Expand every row in the sidebar",
      })
    }
    options.push({
      title: "Customize sections…",
      value: "customize",
      description: "Show or hide sidebar sections",
    })
    const choice = await context.ui.dialog.select({ title: def.title + " · " + items.length, options })
    if (choice === "hide") {
      const hiddenNow = arr(view.hidden)
      if (!hiddenNow.includes(def.id)) await setHidden(updateView, [...hiddenNow, def.id])
      debug("hide " + def.id)
      toast(context, def.title + " hidden — re-enable it from Customize sections", "info")
    } else if (choice === "seeall") {
      const current = arr(view.seeAll)
      await setSeeAll(
        updateView,
        showAll ? current.filter((id: string) => id !== def.id) : current.includes(def.id) ? current : [...current, def.id],
      )
    } else if (choice === "customize") {
      await customizeSections(context, data, view, updateView)
    }
  } catch (err: any) {
    debug("section menu error " + String((err && err.message) || err))
  }
}

// ------------------------------------------------------------- row renderers

function fileRow(theme: any, context: any, data: any, def: any, item: any, glyph: string) {
  const name = item.name || baseName(item.path)
  const bits: string[] = []
  if (item.source) bits.push(String(item.source))
  if (item.path && item.path !== name) bits.push(String(item.path))
  return (
    <box gap={0} onMouseUp={() => itemClick(context, data, def.id, item)}>
      <box flexDirection="row" gap={1}>
        <text fg={theme.text.muted} flexShrink={0}>
          {glyph}
        </text>
        <text fg={theme.text.base} wrapMode="none" truncate flexGrow={1} flexShrink={1} minWidth={0}>
          {name}
        </text>
      </box>
      <Show when={bits.length > 0}>
        <box paddingLeft={2}>
          <text fg={theme.text.faint} wrapMode="none" truncate>
            {bits.join(" · ")}
          </text>
        </box>
      </Show>
    </box>
  )
}

function linkRow(theme: any, context: any, data: any, def: any, item: any, glyph: string) {
  const url = String(item.url || "")
  const label = url.replace(/^https?:\/\//i, "")
  return (
    <box gap={0} onMouseUp={() => itemClick(context, data, def.id, item)}>
      <box flexDirection="row" gap={1}>
        <text fg={theme.text.muted} flexShrink={0}>
          {glyph}
        </text>
        <text fg={theme.text.base} wrapMode="none" truncate flexGrow={1} flexShrink={1} minWidth={0}>
          {label}
        </text>
        <text fg={theme.text.faint} flexShrink={0}>
          ↗
        </text>
      </box>
      <Show when={item.source}>
        <box paddingLeft={2}>
          <text fg={theme.text.faint} wrapMode="none" truncate>
            {String(item.source)}
          </text>
        </box>
      </Show>
    </box>
  )
}

function textRow(theme: any, glyph: string, text: string, sub: string) {
  return (
    <box gap={0}>
      <box flexDirection="row" gap={1}>
        <text fg={theme.text.muted} flexShrink={0}>
          {glyph}
        </text>
        <text fg={theme.text.base} wrapMode="none" truncate flexGrow={1} flexShrink={1} minWidth={0}>
          {text}
        </text>
      </box>
      <Show when={sub}>
        <box paddingLeft={2}>
          <text fg={theme.text.faint} wrapMode="none" truncate>
            {sub}
          </text>
        </box>
      </Show>
    </box>
  )
}

function subagentRow(theme: any, context: any, data: any, item: any) {
  const state = item.state || (item.kind === "session" ? "active" : "done")
  const label = item.label || item.title || "agent"
  const status =
    item.kind === "session"
      ? state === "active"
        ? "working"
        : state === "failed"
          ? "failed"
          : "done"
      : statusLabel(state)
  return (
    <box
      flexDirection="row"
      gap={1}
      minWidth={0}
      onMouseUp={() => itemClick(context, data, "subagents", item)}
    >
      <text fg={stateColor(theme, state)} flexShrink={0}>
        •
      </text>
      <text fg={theme.text.base} wrapMode="none" truncate flexGrow={1} flexShrink={1} minWidth={0}>
        {String(label)}
      </text>
      <text fg={stateColor(theme, state)} flexShrink={0}>
        {status}
      </text>
    </box>
  )
}

function backgroundRow(theme: any, context: any, data: any, item: any) {
  const state = item.state || "active"
  let detail = activityLabel(item.activity)
  if (state === "queued" && item.queuedCount) {
    detail = item.queuedCount + (item.queuedCount === 1 ? " message waiting" : " messages waiting")
  }
  return (
    <box gap={0} onMouseUp={() => itemClick(context, data, "background", item)}>
      <box flexDirection="row" gap={1} minWidth={0}>
        <text fg={stateColor(theme, state)} flexShrink={0}>
          •
        </text>
        <text fg={theme.text.base} wrapMode="none" truncate flexGrow={1} flexShrink={1} minWidth={0}>
          {String(item.label || "task")}
        </text>
        <text fg={stateColor(theme, state)} flexShrink={0}>
          {statusLabel(state)}
        </text>
      </box>
      <Show when={detail}>
        <box paddingLeft={2}>
          <text fg={theme.text.faint} wrapMode="none" truncate>
            {detail}
          </text>
        </box>
      </Show>
    </box>
  )
}

function modifiedRow(theme: any, context: any, data: any, item: any) {
  const code = String(item.status || "?")
  let label = code
  let color = theme.text.feedback.warning.base
  if (code === "??") {
    label = "U"
    color = theme.text.feedback.success.base
  } else if (code.indexOf("A") >= 0) {
    label = "A"
    color = theme.text.feedback.success.base
  } else if (code.indexOf("D") >= 0) {
    label = "D"
    color = theme.text.feedback.error.base
  } else if (code.indexOf("R") >= 0) {
    label = "R"
    color = theme.text.feedback.warning.base
  } else if (code.indexOf("M") >= 0) {
    label = "M"
    color = theme.text.feedback.warning.base
  }
  const name = item.name || baseName(item.path)
  return (
    <box gap={0} onMouseUp={() => itemClick(context, data, "modifiedFiles", item)}>
      <box flexDirection="row" gap={1}>
        <text fg={color} flexShrink={0}>
          {label}
        </text>
        <text fg={theme.text.base} wrapMode="none" truncate flexGrow={1} flexShrink={1} minWidth={0}>
          {name}
        </text>
      </box>
      <Show when={item.path && item.path !== name}>
        <box paddingLeft={2}>
          <text fg={theme.text.faint} wrapMode="none" truncate>
            {String(item.path)}
          </text>
        </box>
      </Show>
    </box>
  )
}

function renderRow(theme: any, context: any, data: any, def: any, item: any) {
  switch (def.id) {
    case "subagents":
      return subagentRow(theme, context, data, item)
    case "background":
      return backgroundRow(theme, context, data, item)
    case "goals":
      return textRow(theme, "◎", String(item.text || ""), item.source ? "from " + item.source : "")
    case "artifacts":
      return fileRow(theme, context, data, def, item, item.kind === "upload" ? "⇧" : "▣")
    case "documents":
      return fileRow(theme, context, data, def, item, "▤")
    case "uploads":
      return fileRow(theme, context, data, def, item, "⇧")
    case "links":
      return linkRow(theme, context, data, def, item, "↗")
    case "pullRequests":
      return linkRow(theme, context, data, def, item, "⑂")
    case "sideQuestions":
      return textRow(theme, "?", String(item.text || ""), item.source ? "from " + item.source : "")
    case "skills":
      return textRow(theme, "✦", String(item.name || ""), item.source ? "used by " + item.source : "")
    case "modifiedFiles":
      return modifiedRow(theme, context, data, item)
    default:
      return null
  }
}

// ------------------------------------------------------------------ sections

function Section(props: any) {
  const context = props.context
  const theme = context.theme
  const def = props.def
  const items = createMemo(() => sectionItems(props.data(), def.id))
  const all = createMemo(() => isSeeAll(props.view, def.id))
  const shown = createMemo(() => {
    const list = items()
    return all() ? list : list.slice(0, capOf(def.id))
  })

  return (
    <box gap={0}>
      <box flexDirection="row" gap={1}>
        <text fg={theme.text.muted} flexShrink={0}>
          {def.glyph}
        </text>
        <text fg={theme.text.base} flexShrink={0}>
          <b>{def.title}</b>
        </text>
        <text fg={items().length ? theme.text.muted : theme.text.faint} flexShrink={0}>
          {String(items().length)}
        </text>
        <box flexGrow={1} />
        <box
          onMouseUp={() => {
            void openSectionMenu(context, props.data(), props.view, props.updateView, def)
          }}
        >
          <text fg={theme.text.muted}>⋯</text>
        </box>
      </box>
      <Show when={items().length === 0}>
        <text fg={theme.text.faint} wrapMode="word">
          {def.empty}
        </text>
      </Show>
      <For each={shown()}>
        {(item: any) => renderRow(theme, context, props.data(), def, item)}
      </For>
      <Show when={items().length > capOf(def.id)}>
        <box
          onMouseUp={() => {
            const current = arr(props.view.seeAll)
            void setSeeAll(
              props.updateView,
              all()
                ? current.filter((id: string) => id !== def.id)
                : current.includes(def.id)
                  ? current
                  : [...current, def.id],
            )
          }}
        >
          <text fg={theme.text.muted}>{all() ? "Show less" : "See all " + items().length}</text>
        </box>
      </Show>
    </box>
  )
}

// ------------------------------------------------------------- sidebar block

function AgentDeckSidebar(props: any) {
  const context = props.context
  const theme = context.theme

  // Tell the shell which session (and therefore project folder) is on screen.
  createEffect(() => {
    const sid = String(props.sessionID || "")
    const dir = resolveScopeDir(context, sid)
    if (typeof props.onScope === "function") props.onScope(sid, dir)
  })

  const connected = createMemo(() => {
    const error = props.error()
    const data = props.data()
    return !error && Boolean(data) && data.ok === true
  })
  const offlineText = createMemo(() => {
    const error = props.error()
    if (error) return "Offline — open the Agent Deck sidebar in VS Code to connect."
    const data = props.data()
    if (!data) return "Connecting to Agent Deck…"
    return ""
  })
  const hasContent = createMemo(() => {
    const data = props.data()
    return Boolean(data && data.hasContent)
  })
  const orchestrator = createMemo(() => {
    const data = props.data()
    return (data && data.orchestrator) || null
  })
  const visibleDefs = createMemo(() => SECTION_DEFS.filter((def) => !isHidden(props.view, def.id)))

  // Keep a compact debug trace when ~/.agent-deck/tui-debug.flag exists.
  let lastStamp = ""
  createEffect(() => {
    const data = props.data()
    const error = props.error()
    const counts = SECTION_DEFS.map((def) => sectionItems(data, def.id).length).join(",")
    const stamp =
      (error ? "off:" + error : data ? "on:" + String(data.at || "") : "wait") +
      ":" +
      counts +
      ":hidden=" +
      arr(props.view.hidden).join("|")
    if (stamp !== lastStamp) {
      lastStamp = stamp
      debug("render " + String(props.sessionID || "") + " " + stamp)
    }
  })

  return (
    <box gap={1}>
      <box gap={0}>
        <box flexDirection="row" gap={1} alignItems="center">
          <text fg={theme.text.base} flexShrink={0}>
            <b>◈ Agent Deck</b>
          </text>
          <text fg={connected() ? theme.text.feedback.success.base : theme.text.muted} flexShrink={0}>
            ●
          </text>
          <text fg={theme.text.muted} flexShrink={0}>
            {connected() ? "live" : "offline"}
          </text>
          <box flexGrow={1} />
          <text
            fg={theme.text.base}
            flexShrink={0}
            onMouseUp={() => {
              void newAgentFlow(context, props.data(), props.refresh)
            }}
          >
            + New
          </text>
          <text
            fg={theme.text.muted}
            flexShrink={0}
            onMouseUp={() => {
              void customizeSections(context, props.data() || {}, props.view, props.updateView)
            }}
          >
            ⋯
          </text>
        </box>
        <Show when={connected() && orchestrator()}>
          <box gap={0} marginTop={0}>
            <box flexDirection="row" gap={1} minWidth={0}>
              <text
                fg={orchestrator().status === "busy" ? theme.text.feedback.success.base : theme.text.muted}
                flexShrink={0}
              >
                ●
              </text>
              <text fg={theme.text.muted} wrapMode="none" truncate flexGrow={1} flexShrink={1} minWidth={0}>
                {orchestrator().title || "OpenCode session"}
              </text>
            </box>
            <Show when={orchestratorMeta(orchestrator())}>
              <text fg={theme.text.faint} wrapMode="none" truncate>
                {orchestratorMeta(orchestrator())}
              </text>
            </Show>
          </box>
        </Show>
        <Show when={!connected()}>
          <text fg={theme.text.muted} wrapMode="word">
            {offlineText()}
          </text>
        </Show>
        <Show when={connected() && !hasContent()}>
          <text fg={theme.text.muted} wrapMode="word">
            Bridge connected — open a session in OpenCode or press + New to deploy a worker.
          </text>
        </Show>
      </box>
      <Show when={connected() && hasContent()}>
        <For each={visibleDefs()}>
          {(def: any) => (
            <Section
              context={context}
              def={def}
              data={props.data}
              view={props.view}
              updateView={props.updateView}
              refresh={props.refresh}
            />
          )}
        </For>
      </Show>
    </box>
  )
}

// ------------------------------------------------- panel + new (file/diff view)

function returnToDeck(context: any) {
  try {
    const route = context.ui.router && context.ui.router.current ? context.ui.router.current() : null
    if (route && route.type === "plugin" && route.name === "diff") {
      const data = (route && route.data) || {}
      if (data.returnRoute) context.ui.router.navigate(data.returnRoute)
      else if (data.sessionID) context.ui.router.navigate({ type: "session", sessionID: data.sessionID })
      else context.ui.router.navigate({ type: "home" })
      return
    }
  } catch (err: any) {
    debug("returnToDeck route failed " + String((err && err.message) || err))
  }
  try {
    const panel = context.ui.panel && context.ui.panel.current ? context.ui.panel.current() : null
    // While a session panel covers the right pane, toggling the sidebar closes
    // the panel and reveals the Agent Deck sidebar ("deck home") even on narrow
    // terminals.
    if (panel) context.keymap.dispatch("session.sidebar.toggle")
  } catch (err: any) {
    debug("returnToDeck panel failed " + String((err && err.message) || err))
  }
}

function AgentDeckPanelBar(props: any) {
  const context = props.context
  const theme = context.theme
  const active = createMemo(() => {
    try {
      const panel = context.ui.panel && context.ui.panel.current ? context.ui.panel.current() : null
      if (panel) return true
      const route = context.ui.router && context.ui.router.current ? context.ui.router.current() : null
      return Boolean(route && route.type === "plugin" && route.name === "diff")
    } catch {
      return false
    }
  })

  const onNew = (event?: any) => {
    try {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation()
    } catch {
      /* ignore */
    }
    debug("panel +new clicked")
    returnToDeck(context)
    void newAgentFlow(context, props.data(), props.refresh)
  }

  const onBack = (event?: any) => {
    try {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation()
    } catch {
      /* ignore */
    }
    debug("panel back-to-deck clicked")
    returnToDeck(context)
  }

  return (
    <Show when={active()}>
      <box flexDirection="row" gap={1} height={1} flexShrink={0} paddingLeft={1} paddingRight={1}>
        <text fg={theme.text.base} flexShrink={0}>
          <b>◈ Agent Deck</b>
        </text>
        <box flexGrow={1} />
        <text fg={theme.text.muted} flexShrink={0} onMouseUp={onBack}>
          Back to deck
        </text>
        <text fg={theme.text.base} flexShrink={0} onMouseUp={onNew}>
          + New
        </text>
      </box>
    </Show>
  )
}

// ------------------------------------------------------------------- plugin

export default Plugin.define({
  id: "agent-deck.tui",
  setup(context) {
    debug("setup " + String(context.app && context.app.version) + " protocol=" + PROTOCOL)

    const [data, setData] = createSignal<any>(null)
    const [error, setError] = createSignal<string>("")
    const [view, updateView] = context.storage.store("agent-deck", {
      initial: { hidden: [] as string[], seeAll: [] as string[] },
    })

    let stopped = false
    let timer: any = null
    let requestSeq = 0
    let activeSessionID = ""
    let scopeSession = ""
    let scopeDir = ""
    let lastSummary = ""

    const refresh = async (dirOverride?: string) => {
      if (stopped) return
      const seq = ++requestSeq
      const dir = typeof dirOverride === "string" ? dirOverride : resolveScopeDir(context, activeSessionID)
      try {
        const pathname = dir ? "/api/bridge/sidebar?dir=" + encodeURIComponent(dir) : "/api/bridge/sidebar"
        const next = await bridgeRequest("GET", pathname, undefined, 2500)
        if (stopped || seq !== requestSeq) return
        if (next && next.ok === true) {
          setData(next)
          setError("")
          const summary =
            "poll ok dir=" +
            (dir || "-") +
            " alive=" +
            String(next.alive) +
            " hasContent=" +
            String(next.hasContent) +
            " sections=" +
            SECTION_DEFS.map((def) => def.id + ":" + sectionItems(next, def.id).length).join(",")
          if (summary !== lastSummary) {
            lastSummary = summary
            debug(summary)
          }
        } else {
          setError("Invalid response from Agent Deck bridge.")
        }
      } catch (err: any) {
        if (stopped || seq !== requestSeq) return
        const message = String((err && err.message) || err)
        setError((prev) => {
          if (prev !== message) debug("poll error: " + message)
          return message
        })
        lastSummary = ""
      }
    }

    const syncScope = (sessionID: string, dir: string) => {
      const sid = String(sessionID || "")
      const nextDir = String(dir || "")
      if (sid === scopeSession && nextDir === scopeDir) return
      scopeSession = sid
      activeSessionID = sid
      scopeDir = nextDir
      debug("scope session=" + sid + " dir=" + nextDir)
      void refresh(nextDir)
    }

    const loop = () => {
      if (stopped) return
      timer = setTimeout(async () => {
        await refresh()
        loop()
      }, POLL_MS)
      if (timer && typeof timer.unref === "function") timer.unref()
    }
    void refresh()
    loop()

    context.ui.slot({
      append: "sidebar.content",
      render: (slot: any) => (
        <AgentDeckSidebar
          context={context}
          sessionID={slot.sessionID}
          data={data}
          error={error}
          view={view}
          updateView={updateView}
          refresh={refresh}
          onScope={syncScope}
        />
      ),
    })

    // Shown only while a session panel (diff / file view) or the full-screen
    // diff route is active: + New closes the panel and starts a new agent.
    context.ui.slot({
      append: "app",
      render: () => <AgentDeckPanelBar context={context} data={data} refresh={refresh} />,
    })

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "agent-deck.new-agent",
          title: "Agent Deck: New agent",
          description: "Deploy a worker through Agent Deck",
          group: "Agent Deck",
          palette: true,
          slash: { name: "agent-deck" },
          run: () => newAgentFlow(context, data(), refresh),
        },
        {
          id: "agent-deck.customize",
          title: "Agent Deck: Customize sections",
          description: "Show or hide the Agent Deck sections in the sidebar",
          group: "Agent Deck",
          palette: true,
          run: () => customizeSections(context, data() || {}, view, updateView),
        },
        {
          id: "agent-deck.board",
          title: "Agent Deck: Swarm board",
          description: "Read and post on the shared swarm board",
          group: "Agent Deck",
          palette: true,
          slash: { name: "swarm-board" },
          run: () => openBoardDialog(context, refresh),
        },
      ],
    }))

    debug("slot + keymap registered")

    return () => {
      stopped = true
      if (timer) clearTimeout(timer)
      debug("cleanup")
    }
  },
})
