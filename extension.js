'use strict';

const vscode = require('vscode');
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { StringDecoder } = require('string_decoder');

const core = require('./lib/core');
const { MissionServer } = require('./lib/mission-server');
const { SwarmBoard, sanitizeWorkerName, sanitizeFrom } = require('./lib/swarm');
const bridge = require('./lib/bridge');
const sessionsLib = require('./lib/sessions');

const STATE_KEY = 'agentDeck.state.v1';
const MAX_LOG_CHARS = 160000;
const MAX_EVENTS = 1000;
const MAX_EVENT_AGENTS = 30;
const MAX_DIFF_CHARS = 300000;
const MAX_UNTRACKED_FILES = 40;
const STATUS_LABEL = {
  queued: 'Queued',
  running: 'Running',
  done: 'Done',
  failed: 'Failed',
  stopped: 'Stopped',
  interrupted: 'Interrupted',
};

function fmtK(n) {
  const v = Math.max(0, Math.floor(Number(n) || 0));
  if (v >= 1000000) return (v / 1000000).toFixed(1) + 'M';
  if (v >= 10000) return Math.round(v / 1000) + 'k';
  if (v >= 1000) return (v / 1000).toFixed(1) + 'k';
  return String(v);
}

function gitExec(args, opts) {
  return new Promise((resolve) => {
    cp.execFile(
      'git',
      args,
      { windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: 20000 },
      (err, stdout, stderr) => {
        const out = String(stdout || '');
        resolve({
          ok: !err,
          // Porcelain status lines carry meaningful leading spaces, so callers that need them pass { raw: true }.
          stdout: opts && opts.raw ? out.replace(/\s+$/, '') : out.trim(),
          stderr: String(stderr || '').trim() || (err ? String(err.message || err) : ''),
        });
      }
    );
  });
}

async function isGitRepo(folder) {
  if (!folder || !fs.existsSync(folder)) return false;
  const r = await gitExec(['-C', folder, 'rev-parse', '--is-inside-work-tree']);
  return r.ok && r.stdout === 'true';
}

function resolveShim(cmdPath) {
  if (!cmdPath || !/\.(cmd|bat)$/i.test(cmdPath)) return null;
  try {
    const txt = fs.readFileSync(cmdPath, 'utf8');
    const m = txt.match(/"([^"]*?\.exe)"/i);
    if (!m) return null;
    const dir = path.dirname(cmdPath);
    const p = m[1].replace(/%dp0%\\?/gi, dir + path.sep);
    if (fs.existsSync(p)) return p;
  } catch (e) {
    /* ignore unreadable shim */
  }
  return null;
}

function findInPath(name) {
  try {
    const lookup = process.platform === 'win32' ? 'where.exe' : 'which';
    const out = cp.execFileSync(lookup, [name], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const lines = String(out).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    for (const line of lines) {
      if (line.toLowerCase().endsWith('.exe') && fs.existsSync(line)) return line;
      if (process.platform !== 'win32' && fs.existsSync(line)) return line;
    }
    for (const line of lines) {
      if (/\.(cmd|bat)$/i.test(line) && fs.existsSync(line)) {
        const real = resolveShim(line);
        if (real) return real;
      }
    }
  } catch (e) {
    /* not on PATH */
  }
  return null;
}

/**
 * Find an opencode executable that can be spawned directly with an argv array
 * (no shell, so prompts with newlines / quotes survive intact).
 */
function resolveExecutable() {
  const cfg = vscode.workspace.getConfiguration('agentDeck');
  const configured = core.expandHome(String(cfg.get('executable', '') || '').trim());
  if (configured) {
    if (fs.existsSync(configured)) {
      const real = resolveShim(configured) || configured;
      return { cmd: real, display: real };
    }
    if (!/[\\/]/.test(configured)) {
      const found = findInPath(configured);
      if (found) return { cmd: found, display: found };
    }
    return { cmd: configured, display: configured, missing: true };
  }

  const candidates = [];
  if (process.env.APPDATA) {
    candidates.push(path.join(process.env.APPDATA, 'npm', 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe'));
  }
  if (process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, 'opencode', 'bin', 'opencode.exe'));
  }
  candidates.push(path.join(os.homedir(), '.opencode', 'bin', 'opencode.exe'));
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return { cmd: c, display: c };
  }

  const found = findInPath('opencode');
  if (found) return { cmd: found, display: found };

  return {
    cmd: process.platform === 'win32' ? 'opencode.exe' : 'opencode',
    display: 'opencode',
    missing: true,
  };
}

class AgentManager {
  constructor(context) {
    this.context = context;
    this.storageDir = context.globalStorageUri.fsPath;
    this.logDir = path.join(this.storageDir, 'logs');
    fs.mkdirSync(this.logDir, { recursive: true });

    this.agents = this.loadAgents();
    this.children = new Map(); // id -> { child, stopRequested, finalized }
    this.logCache = new Map(); // id -> pretty log text
    this.eventCache = new Map(); // id -> TimelineEvent[]
    this.watchers = new Set(); // ids whose logs are being viewed
    this.logPushTimers = new Map();
    this.pendingPrompts = new Map(); // id -> { text, isFollowUp, auto? }
    this.followUpPrev = new Map(); // id -> snapshot before a queued follow-up
    this.foldersInfo = [];
    this.customFolders = [];
    this.statePushTimer = null;
    this.saveTimer = null;

    this.pendingNewAgent = false;
    this.pendingOpenLog = null;
    this.provider = null;
    this.boardFile = path.join(this.storageDir, 'swarm-board.json');
    this.board = SwarmBoard.fromFile(this.boardFile);
    this.waiters = new Set(); // long-poll swarm_wait requests from coordinators
    this.missionServer = null;
    this.missionInfo = null;
    this.missionStartPromise = null;

    // Bridge session feed (pushed by the OpenCode swarm plugin over the loopback bridge).
    this.bridgeFeeds = new Map(); // feedId -> { feed, receivedAt, sessions: Map<sessionID, normalized> }
    this.bridgeFeedAt = 0;
    this.coordinatorSessionID = '';
    this.orchestratorSessionID = '';
    this.orchestratorByScope = new Map(); // scope key -> sticky orchestrator session id

    // Workspace git status for the "Modified Files" section.
    this.gitFiles = [];
    this.gitDir = '';
    this.gitAt = 0;
    this.gitHash = '';
    this.gitTimer = null;
    this.gitBusy = false;
    this.maintenanceTimer = null;

    this.exe = resolveExecutable();

    this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 40);
    this.statusBar.command = 'agentDeck.focus';
    this.statusBar.tooltip = 'Agent Deck — click to focus the sidebar panel';
    this.statusBar.show();
    this.updateStatusBar();
  }

  // ---------------------------------------------------------------- storage

  loadAgents() {
    let raw;
    try {
      raw = this.context.globalState.get(STATE_KEY, []);
    } catch (e) {
      raw = [];
    }
    if (!Array.isArray(raw)) return [];
    const now = Date.now();
    let changed = false;
    for (const a of raw) {
      if (a && (a.status === 'running' || a.status === 'queued')) {
        a.status = 'interrupted';
        a.error = a.error || 'VS Code was closed before this agent finished.';
        a.endedAt = a.endedAt || now;
        a.pid = null;
        a.queuedMessages = [];
        changed = true;
      }
    }
    if (changed) {
      try {
        Promise.resolve(this.context.globalState.update(STATE_KEY, raw)).catch(() => {});
      } catch (e) {
        /* ignore */
      }
    }
    return raw;
  }

  save() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    const data = this.agents.slice(0, 100).map((a) => ({ ...a, pid: null }));
    try {
      Promise.resolve(this.context.globalState.update(STATE_KEY, data)).catch(() => {});
    } catch (e) {
      /* ignore */
    }
  }

  scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.save();
    }, 500);
  }

  // ----------------------------------------------------------------- config

  cfg() {
    return vscode.workspace.getConfiguration('agentDeck');
  }

  maxParallel() {
    const n = Number(this.cfg().get('maxParallel', 1));
    return Math.max(1, Math.min(8, Number.isFinite(n) ? Math.floor(n) : 1));
  }

  refreshExecutable() {
    this.exe = resolveExecutable();
  }

  executableOk() {
    if (!this.exe || !this.exe.cmd) return false;
    if (this.exe.missing) return false;
    return path.isAbsolute(this.exe.cmd) ? fs.existsSync(this.exe.cmd) : true;
  }

  async refreshFolders() {
    const ws = vscode.workspace.workspaceFolders || [];
    const infos = [];
    for (const f of ws) {
      const p = f.uri.fsPath;
      infos.push({ name: f.name, path: p, isGit: await isGitRepo(p) });
    }
    this.foldersInfo = infos;
    this.pushState();
  }

  // ------------------------------------------------------------ project scope

  /**
   * Directories that make up the active project scope. An explicit scope (the
   * OpenCode TUI passes its project folder as `?dir=`) wins; otherwise the
   * VS Code workspace folders plus operator-browsed folders form the scope.
   * An empty list means "unscoped" (no folder open).
   */
  scopeDirsFor(scopeDir) {
    const explicit = String(scopeDir || '').trim();
    if (explicit) return [explicit];
    const dirs = [];
    for (const f of this.foldersInfo) if (f && f.path) dirs.push(f.path);
    for (const f of this.customFolders) if (f && f.path) dirs.push(f.path);
    return dirs;
  }

  scopeKey(scopeDirs) {
    return (scopeDirs || []).map(sessionsLib.normDir).filter(Boolean).sort().join('|') || '*';
  }

  /** Every folder an agent belongs to: its own folder, its worktree, and its parents'. */
  agentScopeDirs(agent) {
    const out = [];
    const seen = new Set();
    let cur = agent;
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.folder) out.push(cur.folder);
      if (cur.worktree) {
        if (cur.worktree.path) out.push(cur.worktree.path);
        if (cur.worktree.repoRoot) out.push(cur.worktree.repoRoot);
      }
      if (!cur.parentId) break;
      cur = this.agents.find((a) => a.id === cur.parentId);
    }
    return out;
  }

  agentsForScope(scopeDirs) {
    if (!scopeDirs.length) return this.agents.slice();
    return this.agents.filter((a) =>
      this.agentScopeDirs(a).some((dir) => scopeDirs.some((root) => sessionsLib.dirsOverlap(dir, root)))
    );
  }

  // ----------------------------------------------------------- state / view

  getSnapshot(scopeDir) {
    const scopeDirs = this.scopeDirsFor(scopeDir);
    const scopedAgents = this.agentsForScope(scopeDirs);
    const childCounts = new Map();
    for (const a of scopedAgents) {
      if (a.parentId) childCounts.set(a.parentId, (childCounts.get(a.parentId) || 0) + 1);
    }
    const agents = scopedAgents.map((a) => {
      const p = core.presetOf(a.role);
      const q = Array.isArray(a.queuedMessages) ? a.queuedMessages : [];
      return {
        id: a.id,
        title: a.title,
        role: a.role,
        roleLabel: p.label,
        roleGlyph: p.glyph,
        roleColor: p.color,
        task: a.task,
        folder: a.folder,
        folderName: a.folderName || path.basename(a.folder || '') || a.folder,
        isolate: Boolean(a.isolate),
        worktree: a.worktree || null,
        model: a.model || '',
        status: a.status,
        sessionID: a.sessionID || null,
        createdAt: a.createdAt,
        startedAt: a.startedAt || null,
        endedAt: a.endedAt || null,
        tokens: a.tokens || null,
        cost: typeof a.cost === 'number' ? a.cost : null,
        error: a.error || null,
        exitCode: typeof a.exitCode === 'number' ? a.exitCode : null,
        turns: a.turns || 0,
        parentId: a.parentId || null,
        depth: typeof a.depth === 'number' ? a.depth : 0,
        queuedCount: q.length,
        childrenCount: childCounts.get(a.id) || 0,
        hasLog: fs.existsSync(path.join(this.logDir, a.id + '.log')),
        swarm: a.swarm
          ? {
              name: a.swarm.name,
              owner: a.swarm.owner || 'coordinator',
              killed: Boolean(a.swarm.killed),
              waiting: a.status === 'done' && !a.swarm.killed,
            }
          : null,
      };
    });

    const folders = [...this.foldersInfo];
    for (const c of this.customFolders) {
      if (!folders.some((f) => f.path === c.path)) folders.push(c);
    }
    // An OpenCode TUI running in a project that is not a VS Code workspace folder
    // still gets that project as a folder option in the New agent flow.
    const explicitScope = String(scopeDir || '').trim();
    if (explicitScope && !folders.some((f) => sessionsLib.normDir(f.path) === sessionsLib.normDir(explicitScope))) {
      let isGit = false;
      try {
        isGit = fs.existsSync(path.join(explicitScope, '.git'));
      } catch (e) {
        /* ignore */
      }
      folders.push({ name: path.basename(explicitScope) || explicitScope, path: explicitScope, isGit });
    }

    const running = scopedAgents.filter((a) => a.status === 'running').length;
    const queued = scopedAgents.filter((a) => a.status === 'queued').length;
    const c = this.cfg();

    const allSessions = this.mergedSessions(scopeDir);
    const orchestrator = this.computeOrchestrator(allSessions, scopeDir);
    const sections = sessionsLib.deriveSections({
      orchestrator,
      sessions: allSessions,
      agents,
      boardTitle: this.board.title || '',
    });
    const gitVisible =
      !scopeDirs.length || !this.gitDir || scopeDirs.some((dir) => sessionsLib.dirsOverlap(this.gitDir, dir));

    return {
      agents,
      presets: core.presetList(),
      folders,
      counts: {
        running,
        queued,
        done: scopedAgents.filter((a) => a.status === 'done').length,
        failed: scopedAgents.filter((a) => a.status === 'failed' || a.status === 'interrupted').length,
      },
      config: {
        maxParallel: this.maxParallel(),
        defaultModel: String(c.get('defaultModel', '') || '').trim(),
        isolateByDefault: c.get('isolateByDefault', true) !== false,
        autoApprove: c.get('autoApprove', true) !== false,
        executableOk: this.executableOk(),
        executable: this.exe ? this.exe.display : 'opencode',
      },
      swarm: this.swarmSummary(),
      board: {
        title: this.board.title || '',
        head: this.board.head || 0,
        count: (this.board.messages || []).length,
        messages: (this.board.messages || []).slice(-60).map((m) => ({
          seq: m.seq,
          from: m.from,
          kind: m.kind,
          text: m.text,
          ts: m.ts,
          mentions: m.mentions || [],
        })),
      },
      // Live OpenCode session feed pushed by the swarm plugin over the bridge.
      orchestrator,
      sessions: allSessions,
      sections,
      bridge: {
        alive: this.isBridgeAlive(),
        lastFeedAt: this.bridgeFeedAt || null,
        protocol: 2,
        feeds: this.bridgeFeedList(),
      },
      git: {
        files: gitVisible ? this.gitFiles : [],
        dir: gitVisible ? this.gitDir : '',
        at: this.gitAt || null,
      },
    };
  }

  // ------------------------------------------------------------ bridge feed

  isBridgeAlive() {
    return this.bridgeFeedAt > 0 && Date.now() - this.bridgeFeedAt < 60000;
  }

  /**
   * `POST /api/bridge/sessions` — live snapshot of the OpenCode sessions one
   * plugin instance observes. Each feed replaces its own session map (the
   * plugin sends a complete snapshot each time); feeds are merged newest-wins.
   */
  handleBridgeSessions(body) {
    if (!body || typeof body !== 'object' || !Array.isArray(body.sessions)) {
      throw new Error('Expected { sessions: [...] }');
    }
    const now = Date.now();
    const directory = sessionsLib.str(body.directory, 400);
    const pid = Number(body.pid) || 0;
    const feedId = sessionsLib.str(body.feedId, 140) || 'feed:' + pid + ':' + directory;
    const map = new Map();
    for (const raw of body.sessions.slice(0, 60)) {
      const s = sessionsLib.normalizeSession(raw);
      if (!s.sessionID) continue;
      if (!s.directory && directory) s.directory = directory;
      map.set(s.sessionID, s);
    }
    this.bridgeFeeds.set(feedId, {
      feed: {
        feedId,
        directory,
        pid,
        protocol: Number(body.protocol) || 0,
        at: Number(body.at) || now,
      },
      receivedAt: now,
      sessions: map,
    });
    for (const [id, entry] of this.bridgeFeeds) {
      if (now - entry.receivedAt > 15 * 60 * 1000) this.bridgeFeeds.delete(id);
    }
    this.bridgeFeedAt = now;
    this.scheduleGitRefresh(false);
    this.scheduleState();
    return { ok: true, accepted: map.size, feeds: this.bridgeFeeds.size };
  }

  bridgeFeedList() {
    return Array.from(this.bridgeFeeds.values()).map((e) => ({ ...e.feed, receivedAt: e.receivedAt }));
  }

  /**
   * Union of the live feeds' sessions for the active project scope, newest
   * first, capped. Sessions from other projects are ignored so a new OpenCode
   * project starts empty; sessions of scoped agents are always kept so worker
   * telemetry (worktree sessions) stays visible.
   */
  mergedSessions(scopeDir) {
    const scopeDirs = this.scopeDirsFor(scopeDir);
    const scopedAgentSessions = new Set();
    if (scopeDirs.length) {
      for (const a of this.agentsForScope(scopeDirs)) if (a.sessionID) scopedAgentSessions.add(a.sessionID);
    }
    const byId = new Map();
    for (const entry of this.bridgeFeeds.values()) {
      for (const [sid, s] of entry.sessions) {
        if (scopeDirs.length) {
          const dir = s.directory || entry.feed.directory || '';
          const inScope = scopeDirs.some((root) => sessionsLib.dirsOverlap(dir, root));
          if (!inScope && !scopedAgentSessions.has(sid)) continue;
        }
        byId.set(sid, s);
      }
    }
    return Array.from(byId.values())
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, 60);
  }

  /** The operator's main OpenCode session: never an Agent Deck–managed agent session. */
  computeOrchestrator(list, scopeDir) {
    const scopeDirs = this.scopeDirsFor(scopeDir);
    const dirs = scopeDirs.length ? scopeDirs.slice() : [];
    if (!scopeDirs.length) {
      for (const f of this.customFolders) if (f && f.path) dirs.push(f.path);
      for (const a of this.agents) if (a.folder) dirs.push(a.folder);
    }
    const exclude = new Set();
    for (const a of this.agents) if (a.sessionID) exclude.add(a.sessionID);
    const key = this.scopeKey(scopeDirs);
    const sticky = this.orchestratorByScope.get(key) || '';
    const pinned = this.coordinatorSessionID;
    const candidates = (list || []).filter((s) => s && s.sessionID && !exclude.has(s.sessionID));
    const tops = candidates.filter((s) => !s.parentID);
    const swarmTop = (tops.length ? tops : candidates).some((s) => s.usedSwarm);
    const stickyRec = sticky ? candidates.find((s) => s.sessionID === sticky) : null;
    // An explicit coordinator wins; otherwise keep the sticky session picked for
    // this project unless it has never run a swarm and another session has.
    const preferred =
      pinned && candidates.some((s) => s.sessionID === pinned)
        ? pinned
        : stickyRec && (stickyRec.usedSwarm || !swarmTop)
          ? sticky
          : '';
    const picked =
      sessionsLib.pickOrchestrator(list, {
        excludeSessionIDs: exclude,
        directories: dirs,
        preferredId: preferred,
      }) || null;
    if (picked) {
      this.orchestratorByScope.set(key, picked.sessionID);
      this.orchestratorSessionID = picked.sessionID;
    }
    return picked;
  }

  /** `GET /api/bridge/state` — debug / test view of the merged feed. */
  bridgeState(scopeDir) {
    const list = this.mergedSessions(scopeDir);
    const orchestrator = this.computeOrchestrator(list, scopeDir);
    return {
      ok: true,
      protocol: 2,
      alive: this.isBridgeAlive(),
      lastFeedAt: this.bridgeFeedAt || null,
      feeds: this.bridgeFeedList(),
      orchestrator: orchestrator || null,
      sessions: list,
      git: { files: this.gitFiles, dir: this.gitDir, at: this.gitAt || null },
    };
  }

  /**
   * `GET /api/bridge/sidebar` — compact state rendered inside the OpenCode TUI
   * sidebar by the plugin's `tui.tsx` part. Same derived sections as the VS Code
   * sidebar, without the bulky session/board payloads.
   */
  bridgeSidebar(scopeDir) {
    const snap = this.getSnapshot(scopeDir);
    const cut = (value, max) => String(value == null ? '' : value).slice(0, max);
    const o = snap.orchestrator;
    const agents = snap.agents.map((a) => ({
      id: a.id,
      title: cut(a.title, 120),
      role: a.role,
      roleLabel: a.roleLabel,
      roleGlyph: a.roleGlyph,
      roleColor: a.roleColor,
      status: a.status,
      state: sessionsLib.agentState(a),
      model: a.model,
      swarm: a.swarm ? a.swarm.name : null,
      hasLog: a.hasLog,
      sessionID: a.sessionID || null,
      context: a.context || null,
    }));
    return {
      ok: true,
      protocol: 2,
      alive: snap.bridge.alive,
      lastFeedAt: snap.bridge.lastFeedAt,
      at: Date.now(),
      hasContent: Boolean(o) || agents.length > 0 || (Array.isArray(snap.sessions) && snap.sessions.length > 0),
      orchestrator: o
        ? {
            sessionID: o.sessionID,
            title: o.title,
            directory: o.directory,
            status: o.status,
            outcome: o.outcome,
            model: o.model,
            modelName: o.modelName,
            context: o.context || null,
            steps: o.steps || 0,
            compacted: Boolean(o.compacted),
            usedSwarm: Boolean(o.usedSwarm),
            updatedAt: o.updatedAt || null,
          }
        : null,
      sections: snap.sections,
      modifiedFiles: (snap.git.files || []).map((f) => ({
        path: f.path,
        name: sessionsLib.basenameOf(f.path),
        status: f.status || '?',
        base: snap.git.dir || '',
      })),
      git: { dir: snap.git.dir || '', at: snap.git.at || null },
      agents,
      counts: snap.counts,
      swarm: {
        title: snap.swarm.title,
        head: snap.swarm.head,
        count: snap.swarm.count,
        activeWorkers: snap.swarm.activeWorkers,
        waitingWorkers: snap.swarm.waitingWorkers,
      },
      folders: (snap.folders || []).map((f) => ({ name: f.name, path: f.path, isGit: Boolean(f.isGit) })),
      presets: (snap.presets || []).map((p) => ({
        id: p.id,
        label: p.label,
        glyph: p.glyph,
        color: p.color,
        tagline: p.tagline,
      })),
      config: {
        defaultModel: snap.config.defaultModel,
        isolateByDefault: snap.config.isolateByDefault,
        maxParallel: snap.config.maxParallel,
      },
    };
  }

  /** `GET /api/bridge/log` — agent log text for the OpenCode TUI log viewer. */
  bridgeLog(id) {
    const aid = String(id || '');
    const agent = this.agents.find((a) => a.id === aid);
    if (!agent) return null;
    const raw = this.readLog(aid);
    const log = raw.length > 120000 ? raw.slice(raw.length - 120000) : raw;
    return {
      ok: true,
      id: aid,
      title: agent.title || aid,
      status: agent.status || '',
      truncated: raw.length > log.length,
      log,
    };
  }

  /**
   * `POST /api/bridge/open` — open a workspace file beside the editor or an
   * external http(s) URL, triggered from the OpenCode TUI sidebar.
   */
  async bridgeOpen(body) {
    const b = body && typeof body === 'object' ? body : {};
    const url = typeof b.url === 'string' ? b.url.trim() : '';
    if (url) {
      const res = await this.openExternalUrl(url);
      if (res && res.ok === false) return res;
      return { ok: true, url };
    }
    const raw = typeof b.path === 'string' ? b.path.trim() : '';
    if (!raw) return { ok: false, error: 'Missing file path.' };
    return this.openFile(raw, typeof b.base === 'string' ? b.base : '');
  }

  scheduleGitRefresh(force) {
    if (this.gitTimer || this.gitBusy) return;
    const wait = force ? 0 : Math.max(800, 5000 - (Date.now() - this.gitAt));
    this.gitTimer = setTimeout(() => {
      this.gitTimer = null;
      void this.refreshGitStatus();
    }, wait);
    if (this.gitTimer.unref) this.gitTimer.unref();
  }

  async refreshGitStatus() {
    if (this.gitBusy) return;
    let dir = '';
    for (const f of this.foldersInfo) {
      if (f && f.isGit && f.path) {
        dir = f.path;
        break;
      }
    }
    if (!dir) {
      const o = this.computeOrchestrator(this.mergedSessions());
      if (o && o.directory) {
        const d = sessionsLib.normDir(o.directory);
        for (const f of this.foldersInfo) {
          const fp = sessionsLib.normDir(f && f.path);
          if (fp && d && (d === fp || d.startsWith(fp + '/'))) {
            dir = f.path;
            break;
          }
        }
      }
    }
    if (!dir) {
      if (this.gitHash !== '') {
        this.gitHash = '';
        this.gitFiles = [];
        this.gitDir = '';
        this.gitAt = Date.now();
        this.scheduleState();
      }
      return;
    }
    this.gitBusy = true;
    try {
      const res = await gitExec(['-C', dir, 'status', '--porcelain=v1', '-uall'], { raw: true });
      const files = res.ok ? sessionsLib.parseGitStatus(res.stdout).slice(0, 120) : [];
      const hash = dir + '\n' + JSON.stringify(files);
      this.gitAt = Date.now();
      if (hash !== this.gitHash) {
        this.gitHash = hash;
        this.gitFiles = files;
        this.gitDir = dir;
        this.scheduleState();
      }
    } finally {
      this.gitBusy = false;
    }
  }

  swarmSummary() {
    const s = this.board.summary();
    const workers = this.agents.filter((a) => a.swarm && a.swarm.name);
    return {
      title: s.title,
      head: s.head,
      count: s.count,
      last: s.last,
      hasWorkers: workers.length > 0,
      activeWorkers: workers.filter((a) => !a.swarm.killed && (a.status === 'running' || a.status === 'queued')).length,
      waitingWorkers: workers.filter((a) => !a.swarm.killed && a.status === 'done').length,
    };
  }

  // -------------------------------------------------------- events / detail

  eventsPath(id) {
    return path.join(this.logDir, id + '.events.jsonl');
  }

  readEventsFromDisk(id) {
    let raw = '';
    try {
      raw = fs.readFileSync(this.eventsPath(id), 'utf8');
    } catch (e) {
      return [];
    }
    const out = [];
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      try {
        const e = JSON.parse(t);
        if (e && typeof e === 'object') out.push(e);
      } catch (err) {
        /* skip corrupt line */
      }
    }
    return out.length > MAX_EVENTS ? out.slice(out.length - MAX_EVENTS) : out;
  }

  getEvents(id) {
    if (!id) return [];
    let arr = this.eventCache.get(id);
    if (!arr) {
      arr = this.readEventsFromDisk(id);
      if (arr.length) {
        this.eventCache.set(id, arr);
        while (this.eventCache.size > MAX_EVENT_AGENTS) {
          const first = this.eventCache.keys().next().value;
          if (first === id) break;
          this.eventCache.delete(first);
        }
      }
    }
    return arr || [];
  }

  appendEvent(agentOrId, event) {
    const id = typeof agentOrId === 'string' ? agentOrId : agentOrId && agentOrId.id;
    if (!id || !event || typeof event !== 'object') return null;
    let arr = this.eventCache.get(id);
    if (!arr) arr = this.readEventsFromDisk(id);
    const e = { ...event };
    e.ts = typeof event.ts === 'number' && isFinite(event.ts) ? event.ts : Date.now();
    arr.push(e);
    if (arr.length > MAX_EVENTS) arr = arr.slice(arr.length - MAX_EVENTS);
    this.eventCache.delete(id);
    this.eventCache.set(id, arr);
    while (this.eventCache.size > MAX_EVENT_AGENTS) {
      const first = this.eventCache.keys().next().value;
      if (first === id) break;
      this.eventCache.delete(first);
    }
    try {
      fs.appendFileSync(this.eventsPath(id), JSON.stringify(e) + '\n');
    } catch (err) {
      /* ignore disk errors */
    }
    if (this.missionServer) {
      try {
        this.missionServer.broadcast('agentEvent', { agentId: id, event: e });
      } catch (err) {
        /* ignore */
      }
    }
    return e;
  }

  getAgentDetail(id) {
    const agent = this.agents.find((a) => a.id === id);
    if (!agent) return null;
    const snap = this.getSnapshot();
    const summary = snap.agents.find((a) => a.id === id);
    if (!summary) return null;
    const parent = agent.parentId ? this.agents.find((a) => a.id === agent.parentId) : null;
    const queued = Array.isArray(agent.queuedMessages) ? agent.queuedMessages : [];
    return {
      ...summary,
      events: this.getEvents(id).map((e) => ({ ...e })),
      queuedMessages: queued.map((m) => ({ ...m })),
      parentTitle: parent ? parent.title : null,
      children: snap.agents
        .filter((a) => a.parentId === id)
        .reverse()
        .map((a) => ({
          id: a.id,
          title: a.title,
          status: a.status,
          role: a.role,
          glyph: a.roleGlyph,
          color: a.roleColor,
        })),
    };
  }

  async getAgentDiff(id) {
    const agent = this.agents.find((a) => a.id === id);
    if (!agent) return null;
    const inWorktree = Boolean(agent.worktree && agent.worktree.path && fs.existsSync(agent.worktree.path));
    const dir = inWorktree ? agent.worktree.path : agent.folder;
    if (!dir || !fs.existsSync(dir)) {
      return { isGit: false, dir: dir || '', diff: '', files: [], truncated: false, error: 'Folder not found.' };
    }
    const inside = await gitExec(['-C', dir, 'rev-parse', '--is-inside-work-tree']);
    if (!inside.ok || inside.stdout !== 'true') {
      return { isGit: false, dir, diff: '', files: [], truncated: false, error: 'Not a git repository.' };
    }

    let base = 'HEAD';
    if (inWorktree) {
      if (agent.worktree.base) base = agent.worktree.base;
      else if (agent.worktree.repoRoot) {
        const rootHead = await gitExec(['-C', agent.worktree.repoRoot, 'rev-parse', 'HEAD']);
        if (rootHead.ok && rootHead.stdout) base = rootHead.stdout;
      }
    }

    let diffRes = await gitExec(['-C', dir, 'diff', '--no-ext-diff', '--no-color', base, '--']);
    if (!diffRes.ok) {
      // Repository without a HEAD commit yet: combine staged + working tree diffs.
      const cached = await gitExec(['-C', dir, 'diff', '--no-ext-diff', '--no-color', '--cached', '--']);
      const work = await gitExec(['-C', dir, 'diff', '--no-ext-diff', '--no-color', '--']);
      diffRes = {
        ok: cached.ok || work.ok,
        stdout: [cached.stdout, work.stdout].filter(Boolean).join('\n'),
        stderr: cached.stderr || work.stderr,
      };
    }
    let diff = diffRes.stdout || '';

    const statusRes = await gitExec(['-C', dir, 'status', '--porcelain=v1', '-uall'], { raw: true });
    const files = [];
    const untracked = [];
    if (statusRes.ok && statusRes.stdout) {
      for (const line of statusRes.stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const code = line.slice(0, 2);
        let file = line.slice(3).trim();
        if (file.includes(' -> ')) file = file.split(' -> ').pop();
        if (file.startsWith('"') && file.endsWith('"')) {
          try {
            file = JSON.parse(file);
          } catch (e) {
            /* keep quoted name */
          }
        }
        files.push({ path: file.replace(/\\/g, '/'), status: code.trim() || '?' });
        if (code === '??') untracked.push(file);
      }
    }

    let shownUntracked = 0;
    for (const rel of untracked) {
      if (shownUntracked >= MAX_UNTRACKED_FILES) break;
      const abs = path.join(dir, rel);
      const relF = rel.replace(/\\/g, '/');
      try {
        const st = fs.lstatSync(abs);
        if (!st.isFile()) continue;
        shownUntracked++;
        diff += `\ndiff --git a/${relF} b/${relF}\nnew file mode 100644\n--- /dev/null\n+++ b/${relF}\n`;
        if (st.size > 200000) {
          diff += '@@ untracked file too large to preview @@\n';
          continue;
        }
        const buf = fs.readFileSync(abs);
        if (buf.includes(0)) {
          diff += 'Binary file not shown\n';
          continue;
        }
        const lines = buf.toString('utf8').split(/\r?\n/);
        if (lines.length && lines[lines.length - 1] === '') lines.pop();
        diff += `@@ -0,0 +1,${lines.length} @@\n` + lines.map((l) => '+' + l).join('\n') + '\n';
      } catch (e) {
        /* ignore unreadable untracked file */
      }
    }

    if (!files.length && diff) {
      const re = /^diff --git a\/(.+?) b\/(.+)$/gm;
      let m;
      while ((m = re.exec(diff))) files.push({ path: m[2], status: 'M' });
    }

    let truncated = false;
    if (diff.length > MAX_DIFF_CHARS) {
      diff = diff.slice(0, MAX_DIFF_CHARS);
      truncated = true;
    }
    return { isGit: true, dir, diff, files, truncated, error: null };
  }

  updateStatusBar() {
    if (!this.statusBar) return;
    const running = this.agents.filter((a) => a.status === 'running').length;
    const queued = this.agents.filter((a) => a.status === 'queued').length;
    const o = this.computeOrchestrator(this.mergedSessions());
    const meter = o && o.context ? sessionsLib.contextMeter(o.context) : null;
    const left = meter && meter.remaining !== null ? ` · ${fmtK(meter.remaining)} left` : '';
    if (running > 0) {
      this.statusBar.text = `$(sync~spin) Agent Deck · ${running} running${queued ? ` · ${queued} queued` : ''}${left}`;
    } else if (queued > 0) {
      this.statusBar.text = `$(clock) Agent Deck · ${queued} queued${left}`;
    } else if (left) {
      this.statusBar.text = `$(broadcast) Agent Deck${left}`;
    } else {
      this.statusBar.text = '$(broadcast) Agent Deck';
    }
  }

  hubBroadcast(event, data) {
    if (!this.missionServer) return;
    try {
      this.missionServer.broadcast(event, data);
    } catch (e) {
      /* ignore */
    }
  }

  pushState() {
    this.updateStatusBar();
    const state = this.getSnapshot();
    if (this.provider) this.provider.post({ type: 'state', state });
    this.hubBroadcast('state', { state });
  }

  emit(name, data) {
    if (this.provider) this.provider.post({ type: name, ...data });
    this.hubBroadcast(name, data);
  }

  async ensureMissionServer() {
    if (!this.missionServer) {
      this.missionServer = new MissionServer(this, path.join(this.context.extensionUri.fsPath, 'media'));
    }
    if (!this.missionInfo) {
      if (!this.missionStartPromise) {
        this.missionStartPromise = this.missionServer.start().then(
          (info) => {
            this.missionInfo = info;
            this.missionStartPromise = null;
            try {
              bridge.writeBridge({ port: info.port, token: info.token, url: info.url });
            } catch (e) {
              /* discovery file is best-effort */
            }
            return info;
          },
          (err) => {
            this.missionStartPromise = null;
            throw err;
          }
        );
      }
      await this.missionStartPromise;
    }
    return this.missionInfo;
  }

  /**
   * Focus the Agent Deck sidebar panel — the only Agent Deck UI. Kept under the
   * historical `openMissionControl` name for keybindings / commands that call it.
   */
  async openMissionControl() {
    try {
      await vscode.commands.executeCommand('agentDeck.view.focus');
    } catch (e) {
      /* ignore */
    }
    this.pushState();
    this.flushPending();
  }

  /** Open a workspace-relative (or absolute) file from the sidebar sections. */
  async openFile(relPath, baseDir) {
    const raw = String(relPath || '').trim();
    if (!raw) return { ok: false, error: 'Missing file path.' };
    const candidates = [];
    if (path.isAbsolute(raw)) candidates.push(raw);
    const bases = [];
    if (baseDir) bases.push(baseDir);
    for (const f of this.foldersInfo) if (f && f.path) bases.push(f.path);
    for (const f of this.customFolders) if (f && f.path) bases.push(f.path);
    const o = this.computeOrchestrator(this.mergedSessions());
    if (o && o.directory) bases.push(o.directory);
    for (const b of bases) candidates.push(path.join(b, raw));
    const abs = candidates.find((p) => {
      try {
        return fs.existsSync(p) && fs.statSync(p).isFile();
      } catch (e) {
        return false;
      }
    });
    if (!abs) {
      const error = `File not found: ${raw}`;
      this.toast('error', error);
      return { ok: false, error };
    }
    // Open beside the current editor group so the Agent Deck sidebar stays in view.
    const options = { preview: true };
    const beside = vscode.ViewColumn && vscode.ViewColumn.Beside;
    if (beside !== undefined) options.viewColumn = beside;
    try {
      await vscode.window.showTextDocument(vscode.Uri.file(abs), options);
      return { ok: true, path: abs };
    } catch (err) {
      const error = String((err && err.message) || err);
      this.toast('error', error);
      return { ok: false, error };
    }
  }

  async openExternalUrl(url) {
    const u = String(url || '').trim();
    if (!/^https?:\/\//i.test(u)) return { ok: false, error: 'Only http(s) URLs can be opened.' };
    try {
      await vscode.env.openExternal(vscode.Uri.parse(u));
      return { ok: true, url: u };
    } catch (err) {
      const error = String((err && err.message) || err);
      this.toast('error', error);
      return { ok: false, error };
    }
  }

  stopMissionServer() {
    const info = this.missionInfo;
    if (this.missionServer) {
      try {
        this.missionServer.stop();
      } catch (e) {
        /* ignore */
      }
    }
    if (info) {
      try {
        bridge.removeBridge({ port: info.port, token: info.token });
      } catch (e) {
        /* ignore */
      }
    }
    this.missionServer = null;
    this.missionInfo = null;
    this.missionStartPromise = null;
  }

  scheduleState() {
    if (this.statePushTimer) return;
    this.statePushTimer = setTimeout(() => {
      this.statePushTimer = null;
      this.pushState();
    }, 300);
  }

  toast(kind, message) {
    if (this.provider) this.provider.post({ type: 'toast', kind, message: String(message || '') });
    this.hubBroadcast('toast', { kind, message: String(message || '') });
  }

  flushPending() {
    if (!this.provider || !this.provider.view || !this.provider.ready) return;
    if (this.pendingNewAgent) {
      this.pendingNewAgent = false;
      this.provider.post({ type: 'openNewAgent' });
    }
    if (this.pendingOpenLog) {
      const id = this.pendingOpenLog;
      this.pendingOpenLog = null;
      this.watch(id);
      this.provider.post({ type: 'openLog', id });
    }
  }

  onViewDisposed() {
    this.watchers.clear();
  }

  // ------------------------------------------------------------------ logs

  readLog(id) {
    if (this.logCache.has(id)) return this.logCache.get(id);
    let text = '';
    try {
      text = fs.readFileSync(path.join(this.logDir, id + '.log'), 'utf8');
    } catch (e) {
      text = '';
    }
    if (text.length > MAX_LOG_CHARS) text = text.slice(text.length - MAX_LOG_CHARS);
    this.logCache.set(id, text);
    if (this.logCache.size > 30) {
      const first = this.logCache.keys().next().value;
      if (first !== id) this.logCache.delete(first);
    }
    return text;
  }

  writeLogLine(id, text) {
    let cur = this.logCache.get(id);
    if (cur === undefined) {
      try {
        cur = fs.readFileSync(path.join(this.logDir, id + '.log'), 'utf8');
      } catch (e) {
        cur = '';
      }
    }
    cur += text + '\n';
    if (cur.length > MAX_LOG_CHARS) cur = cur.slice(cur.length - MAX_LOG_CHARS);
    this.logCache.set(id, cur);
    try {
      fs.appendFileSync(path.join(this.logDir, id + '.log'), text + '\n');
    } catch (e) {
      /* ignore disk errors */
    }
    this.scheduleLogPush(id);
  }

  scheduleLogPush(id) {
    if (!this.watchers.has(id) || this.logPushTimers.has(id)) return;
    const timer = setTimeout(() => {
      this.logPushTimers.delete(id);
      if (this.watchers.has(id) && this.provider) {
        this.provider.post({ type: 'log', id, text: this.readLog(id) });
      }
    }, 180);
    this.logPushTimers.set(id, timer);
  }

  watch(id) {
    if (!id) return;
    this.watchers.add(id);
    if (this.provider) this.provider.post({ type: 'log', id, text: this.readLog(id) });
  }

  unwatch(id) {
    this.watchers.delete(id);
    const t = this.logPushTimers.get(id);
    if (t) {
      clearTimeout(t);
      this.logPushTimers.delete(id);
    }
  }

  // -------------------------------------------------------------- spawning

  effectiveParentFolder(parent) {
    if (!parent) return '';
    if (parent.worktree && parent.worktree.path && fs.existsSync(parent.worktree.path)) return parent.worktree.path;
    return parent.folder;
  }

  spawnAgent(payload) {
    payload = payload || {};
    const role = core.PRESET_BY_ID.has(payload.role) ? payload.role : 'feature';
    const task = String(payload.task || '').trim();
    if (!task) return this.toast('error', 'Describe what the agent should do first.');

    let parent = null;
    let parentId = null;
    let depth = 0;
    let folder = '';
    let folderName = '';
    let isolate = false;

    if (payload.parentId) {
      parent = this.agents.find((a) => a.id === String(payload.parentId));
      if (!parent) return this.toast('error', 'The parent agent no longer exists. Deploy a new root agent instead.');
      depth = (parent.depth || 0) + 1;
      if (depth > 2) {
        return this.toast('error', 'Subagents can only be nested three levels deep (root → subagent → sub-subagent).');
      }
      parentId = parent.id;
      folder = this.effectiveParentFolder(parent);
      folderName = parent.folderName || path.basename(parent.folder || folder) || folder;
      isolate = false;
    } else {
      folder = String(payload.folder || '').trim();
      if (!folder) return this.toast('error', 'Choose a project folder first.');
      folderName = path.basename(folder) || folder;
      isolate = Boolean(payload.isolate);
    }
    if (!folder) return this.toast('error', 'Choose a project folder first.');
    if (!fs.existsSync(folder)) return this.toast('error', `Folder not found: ${folder}`);

    const title = String(payload.title || '').trim() || core.deriveTitle(task);
    const inheritedModel = parent && parent.model ? parent.model : '';
    const model = String(payload.model || '').trim() || inheritedModel || String(this.cfg().get('defaultModel', '') || '').trim();
    const agent = {
      id: 'ag_' + Date.now().toString(36) + crypto.randomBytes(2).toString('hex'),
      title: core.truncate(title, 80),
      role,
      task,
      folder,
      folderName,
      isolate,
      worktree: null,
      model,
      status: 'queued',
      sessionID: null,
      createdAt: Date.now(),
      startedAt: null,
      endedAt: null,
      tokens: null,
      cost: null,
      error: null,
      exitCode: null,
      pid: null,
      turns: 0,
      parentId,
      depth,
      queuedMessages: [],
    };
    if (payload.swarm && typeof payload.swarm === 'object') {
      const sname = sanitizeWorkerName(payload.swarm.name);
      if (sname) {
        agent.swarm = {
          name: sname,
          owner: String(payload.swarm.owner || 'coordinator'),
          killed: false,
          sleeping: false,
          addedAt: Date.now(),
        };
      }
    }

    this.agents.unshift(agent);
    const preset = core.presetOf(role);
    this.writeLogLine(
      agent.id,
      `${parent ? '🕒 Subagent queued' : '🕒 Queued'} · ${preset.label} · ${folder}${agent.isolate ? ' · isolate: yes' : ''}`
    );
    this.appendEvent(agent, { kind: 'user', text: task });
    this.appendEvent(agent, {
      kind: 'notice',
      tone: 'info',
      text: parent
        ? `Subagent of ${parent.title} · ${preset.label} · ${folderName}`
        : `Deployed · ${preset.label} · ${folderName}`,
    });
    if (parent) {
      this.writeLogLine(parent.id, `＋ Subagent deployed: ${agent.title}`);
      this.appendEvent(parent, { kind: 'notice', tone: 'info', text: `＋ Subagent deployed: ${agent.title}` });
    }
    this.save();
    this.pushState();
    this.pump();
    return agent;
  }

  pump() {
    const max = this.maxParallel();
    let running = this.agents.filter((a) => a.status === 'running').length;
    for (let i = this.agents.length - 1; i >= 0 && running < max; i--) {
      const a = this.agents[i];
      if (a.status === 'queued') {
        running++;
        this.startAgent(a);
      }
    }
  }

  composePrompt(preset, agent, cwd) {
    const where = agent.worktree
      ? `${agent.worktree.path} (isolated git worktree, branch ${agent.worktree.branch})`
      : cwd;
    const swarm = agent.swarm ? `${this.swarmWorkerPreamble(agent)}\n` : '';
    return `${preset.prompt}\n\n${swarm}---\n\nWorkspace: ${where}\n\nTask:\n${agent.task}`;
  }

  swarmWorkerPreamble(agent) {
    const name = agent.swarm.name;
    const title = this.board.title ? ` "${this.board.title}"` : '';
    return [
      `SWARM WORKER — you are @${name}, a worker in the Agent Deck swarm${title}.`,
      'You have your own conversation and workspace. The coordinator and the other workers talk to you ONLY through the shared swarm board.',
      'Your board tools: post_message{text} posts to the board; read_board{since?, limit?} reads earlier posts. Do not call swarm_wait, and never kill other workers.',
      'How to work:',
      '- Your brief is the Task below; it is already public on the board.',
      '- Do the work in your workspace. When you reach a useful checkpoint or finish, post a concise report with post_message.',
      `- Mention who should act next: start your final report with "@coordinator [done] ..."; use @coordinator for blockers or decisions, and @<peer> for a handoff. Use [checkpoint] for an intermediate result that needs integration.`,
      `- End your turn after posting your report. You then sleep at zero cost and Agent Deck wakes you automatically when a board post @mentions you (@${name} or @all).`,
      '- When woken, the new board post is in your message: act on it, post your reply, and end your turn again.',
      '- Stay inside your brief; do not edit files owned by another worker unless the coordinator tells you to.',
      `- The board is at head #${this.board.head}; call read_board{since:0} if you need the history.`,
      '',
    ].join('\n');
  }

  async ensureWorktree(agent) {
    const probe = await gitExec(['-C', agent.folder, 'rev-parse', '--is-inside-work-tree']);
    if (!probe.ok || probe.stdout !== 'true') {
      throw new Error('Isolation was requested, but this folder is not a git repository. Uncheck "Isolate in a git worktree" or run git init first.');
    }
    const top = await gitExec(['-C', agent.folder, 'rev-parse', '--show-toplevel']);
    const repoRoot = top.ok && top.stdout ? top.stdout : agent.folder;
    const slug = core.slugify(agent.title) || 'task';
    const suffix = agent.id.slice(-4);
    const branch = `agent/${slug}-${suffix}`;
    let root = String(this.cfg().get('worktreeRoot', '') || '').trim();
    root = root ? core.expandHome(root) : path.join(this.storageDir, 'worktrees');
    const repoName = path.basename(repoRoot) || 'repo';
    const wtPath = path.join(root, repoName, `${slug}-${suffix}`);
    fs.mkdirSync(path.dirname(wtPath), { recursive: true });
    const added = await gitExec(['-C', repoRoot, 'worktree', 'add', '-b', branch, wtPath, 'HEAD']);
    if (!added.ok) {
      throw new Error(`Could not create git worktree: ${added.stderr || added.stdout || 'git worktree add failed'}`);
    }
    const head = await gitExec(['-C', repoRoot, 'rev-parse', 'HEAD']);
    agent.worktree = { path: wtPath, branch, repoRoot, base: head.ok && head.stdout ? head.stdout : null };
    this.writeLogLine(agent.id, `🌿 Worktree ${wtPath} (branch ${branch})`);
    this.appendEvent(agent, { kind: 'notice', tone: 'info', text: `🌿 Worktree created · ${branch}` });
    return wtPath;
  }

  async startAgent(agent) {
    if (agent.status !== 'queued') return;

    const pending = this.pendingPrompts.get(agent.id);
    this.pendingPrompts.delete(agent.id);

    if (pending && pending.isFollowUp && !agent.sessionID) {
      this.followUpPrev.delete(agent.id);
      agent.status = 'failed';
      agent.error = 'This agent has no session to continue. Use "Run again" instead.';
      agent.endedAt = Date.now();
      this.dropQueuedMessages(agent, 'no session was available for the follow-up');
      this.writeLogLine(agent.id, `❌ ${agent.error}`);
      this.announceTerminal(agent);
      this.save();
      this.pushState();
      this.pump();
      return;
    }

    agent.status = 'running';
    agent.startedAt = Date.now();
    agent.endedAt = null;
    agent.error = null;
    agent.exitCode = null;
    agent.turns = (agent.turns || 0) + 1;

    // A subagent follows its parent's effective folder once the parent has a worktree.
    if (agent.parentId && !agent.worktree) {
      const parent = this.agents.find((a) => a.id === agent.parentId);
      if (parent) {
        const eff = this.effectiveParentFolder(parent);
        if (eff && fs.existsSync(eff)) {
          agent.folder = eff;
          if (parent.folderName) agent.folderName = parent.folderName;
        }
      }
    }

    this.save();
    this.pushState();

    try {
      let cwd = agent.folder;
      if (agent.isolate && !agent.worktree) {
        cwd = await this.ensureWorktree(agent);
      }
      if (agent.status !== 'running') return; // stopped while preparing
      if (agent.worktree) cwd = agent.worktree.path;

      const isFollowUp = Boolean(pending && pending.isFollowUp);
      if (isFollowUp) this.followUpPrev.delete(agent.id);

      const preset = core.presetOf(agent.role);
      const prompt = isFollowUp
        ? `${agent.swarm ? 'New message from the swarm board' : 'Follow-up from the operator'}:\n${pending.text}`
        : this.composePrompt(preset, agent, cwd);

      if (agent.swarm) agent.swarm.sleeping = false;

      if (isFollowUp) {
        this.writeLogLine(agent.id, `↪ ${agent.swarm ? 'Woken by board post' : 'Follow-up'} · ${core.truncate(pending.text.replace(/\s+/g, ' '), 120)}`);
        this.appendEvent(agent, { kind: 'user', text: pending.text });
      } else {
        this.writeLogLine(agent.id, `▶ Starting · ${preset.label}${agent.swarm ? ` · @${agent.swarm.name}` : ''} · ${cwd}`);
      }
      this.launch(agent, prompt, isFollowUp, cwd);
    } catch (err) {
      this.followUpPrev.delete(agent.id);
      agent.status = 'failed';
      agent.error = String((err && err.message) || err);
      agent.endedAt = Date.now();
      this.dropQueuedMessages(agent, 'the agent failed before the next turn started');
      this.writeLogLine(agent.id, `❌ ${agent.error}`);
      this.announceTerminal(agent);
      this.save();
      this.pushState();
      this.pump();
      this.notifyFinished(agent, false);
    }
  }

  launch(agent, prompt, isFollowUp, cwd) {
    const c = this.cfg();
    const args = core.buildRunArgs({
      prompt,
      model: agent.model,
      sessionID: isFollowUp ? agent.sessionID : null,
      title: agent.title,
      autoApprove: c.get('autoApprove', true) !== false,
      extraArgs: c.get('extraArgs', []),
    });

    this.refreshExecutable();
    const exe = this.exe.cmd;
    let child;
    try {
      const env = { ...process.env };
      if (agent.swarm && agent.swarm.name) env.AGENT_DECK_SWARM_WORKER = agent.swarm.name;
      child = cp.spawn(exe, args, {
        cwd,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'], // stdin MUST be ignored: opencode waits on an open pipe
      });
    } catch (err) {
      agent.status = 'failed';
      agent.error = `Could not start opencode (${exe}): ${err.message}`;
      agent.endedAt = Date.now();
      this.dropQueuedMessages(agent, 'the agent failed to start');
      this.writeLogLine(agent.id, `❌ ${agent.error}`);
      this.announceTerminal(agent);
      this.save();
      this.pushState();
      this.pump();
      this.notifyFinished(agent, false);
      return;
    }

    const entry = { child, stopRequested: false, finalized: false };
    this.children.set(agent.id, entry);
    agent.pid = child.pid || null;

    let rawStream = null;
    try {
      rawStream = fs.createWriteStream(path.join(this.logDir, agent.id + '.jsonl'), { flags: 'a' });
      rawStream.on('error', () => {
        rawStream = null;
      });
    } catch (e) {
      rawStream = null;
    }
    const closeRaw = () => {
      if (rawStream) {
        try {
          rawStream.end();
        } catch (e) {
          /* ignore */
        }
        rawStream = null;
      }
    };

    let buf = '';
    const decoder = new StringDecoder('utf8');
    child.stdout.on('data', (chunk) => {
      buf += decoder.write(chunk);
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        if (rawStream) rawStream.write(line + '\n');
        this.handleEvent(agent, line);
      }
    });

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      for (const l of text.split(/\r?\n/)) {
        if (l.trim()) this.writeLogLine(agent.id, `! ${l.trim()}`);
      }
    });

    child.on('error', (err) => {
      if (entry.finalized) return;
      entry.finalized = true;
      closeRaw();
      if (this.children.get(agent.id) === entry) this.children.delete(agent.id);
      agent.pid = null;
      const stopped = Boolean(entry.stopRequested || agent.status === 'stopped');
      if (stopped) {
        agent.status = 'stopped';
        agent.endedAt = agent.endedAt || Date.now();
        this.writeLogLine(agent.id, '■ Stopped by user');
      } else {
        agent.status = 'failed';
        agent.error = `Failed to start opencode (${exe}): ${err.message}`;
        agent.endedAt = Date.now();
        this.writeLogLine(agent.id, `❌ ${agent.error}`);
      }
      this.dropQueuedMessages(agent, stopped ? 'the agent was stopped' : 'the agent failed to start');
      this.announceTerminal(agent);
      if (agent.swarm && !stopped) {
        agent.swarm.sleeping = false;
        this.postSystemBoard(`@coordinator worker @${agent.swarm.name} failed to start: ${agent.error}`, { mention: true });
      }
      this.save();
      this.pushState();
      this.pump();
      if (!stopped) this.notifyFinished(agent, false);
    });

    child.on('close', (code, signal) => {
      try {
        buf += decoder.end();
        if (buf.trim()) {
          if (rawStream) rawStream.write(buf + '\n');
          this.handleEvent(agent, buf.trim());
        }
      } catch (e) {
        /* ignore */
      }
      buf = '';
      closeRaw();
      if (entry.finalized) return;
      entry.finalized = true;

      const stopped = Boolean(entry.stopRequested || agent.status === 'stopped');
      this.children.delete(agent.id);
      agent.pid = null;
      agent.exitCode = typeof code === 'number' ? code : null;
      const endedAt = Date.now();
      let shouldNotify = true;

      if (agent.swarm) agent.swarm.sleeping = false;

      if (stopped) {
        agent.status = 'stopped';
        agent.endedAt = agent.endedAt || endedAt;
        this.writeLogLine(agent.id, '■ Stopped by user');
        this.dropQueuedMessages(agent, 'the agent was stopped');
        this.announceTerminal(agent);
        if (agent.swarm && !agent.swarm.killed) {
          this.postSystemBoard(`@coordinator worker @${agent.swarm.name} was stopped by the operator.`, { mention: true });
        }
      } else if (code === 0) {
        const queued = Array.isArray(agent.queuedMessages) ? agent.queuedMessages : [];
        if (queued.length > 0 && agent.sessionID) {
          // Queue the oldest waiting message as the next turn on the same session.
          const next = queued.shift();
          this.followUpPrev.set(agent.id, {
            status: 'done',
            endedAt,
            tokens: agent.tokens,
            cost: agent.cost,
            error: agent.error,
            exitCode: agent.exitCode,
            sessionID: agent.sessionID,
          });
          this.pendingPrompts.set(agent.id, { text: next.text, isFollowUp: true, auto: true });
          agent.status = 'queued';
          agent.endedAt = null;
          agent.error = null;
          agent.exitCode = null;
          this.writeLogLine(agent.id, `✔ Turn complete · ${queued.length} more queued message(s)`);
          shouldNotify = false;
        } else {
          agent.status = 'done';
          agent.error = null;
          agent.endedAt = endedAt;
          const tok = agent.tokens ? ` · ${core.formatTokens(agent.tokens)}` : '';
          const cost = typeof agent.cost === 'number' ? ` · $${agent.cost.toFixed(4)}` : '';
          this.writeLogLine(
            agent.id,
            `✔ Done · ${core.formatDuration(endedAt - (agent.startedAt || endedAt))}${tok}${cost}`
          );
          if (queued.length > 0) {
            this.dropQueuedMessages(agent, 'no session was available for the follow-up');
          }
          if (agent.swarm && !agent.swarm.killed) {
            agent.swarm.sleeping = true;
            this.writeLogLine(agent.id, `💤 @${agent.swarm.name} is waiting on the board — mention @${agent.swarm.name} to wake it`);
          }
          this.announceTerminal(agent);
        }
      } else {
        agent.status = 'failed';
        agent.error = agent.error || `opencode exited with code ${code}${signal ? ` (${signal})` : ''}`;
        agent.endedAt = endedAt;
        this.writeLogLine(agent.id, `❌ ${agent.error}`);
        this.dropQueuedMessages(agent, 'the agent failed');
        this.announceTerminal(agent);
        if (agent.swarm && !agent.swarm.killed) {
          this.postSystemBoard(`@coordinator worker @${agent.swarm.name} failed: ${agent.error}`, { mention: true });
        }
      }

      this.save();
      this.pushState();
      this.pump();
      if (shouldNotify) this.notifyFinished(agent, stopped);
    });
  }

  handleEvent(agent, line) {
    const ev = core.parseEventLine(line);
    if (ev.sessionID && !agent.sessionID) {
      agent.sessionID = ev.sessionID;
      this.scheduleSave();
    }
    if (ev.kind === 'text') {
      this.writeLogLine(agent.id, ev.text);
      this.appendEvent(agent, { kind: 'text', text: ev.text, ts: ev.ts });
    } else if (ev.kind === 'tool') {
      this.writeLogLine(agent.id, `⚙ ${ev.tool}${ev.detail ? ' ' + ev.detail : ev.input ? ' ' + ev.input : ''}`);
      const toolEvent = {
        kind: 'tool',
        tool: ev.tool,
        ts: ev.ts,
      };
      if (ev.id) toolEvent.id = ev.id;
      if (ev.detail) toolEvent.detail = ev.detail;
      if (ev.input) toolEvent.input = ev.input;
      if (ev.fullInput) toolEvent.input = ev.fullInput;
      if (typeof ev.output === 'string') toolEvent.output = ev.output;
      if (ev.status) toolEvent.status = ev.status;
      if (typeof ev.durationMs === 'number') toolEvent.durationMs = ev.durationMs;
      if (typeof ev.exitCode === 'number') toolEvent.exitCode = ev.exitCode;
      if (typeof ev.ts === 'number') toolEvent.ts = ev.ts;
      this.appendEvent(agent, toolEvent);
      this.scheduleState();
    } else if (ev.kind === 'step_finish') {
      if (ev.tokens) agent.tokens = core.accumulateTokens(agent.tokens, ev.tokens);
      if (typeof ev.cost === 'number') agent.cost = (agent.cost || 0) + ev.cost;
      const stepEvent = { kind: 'step', ts: ev.ts };
      if (ev.tokens) stepEvent.tokens = ev.tokens;
      if (typeof ev.cost === 'number') stepEvent.cost = ev.cost;
      this.appendEvent(agent, stepEvent);
      this.scheduleSave();
      this.pushState();
    } else if (ev.kind === 'error') {
      agent.error = ev.text;
      this.writeLogLine(agent.id, `⚠ ${ev.text}`);
      this.appendEvent(agent, { kind: 'error', text: ev.text, ts: ev.ts });
      this.scheduleState();
    } else if (ev.kind === 'raw') {
      this.writeLogLine(agent.id, ev.text);
      this.appendEvent(agent, { kind: 'raw', text: ev.text });
    }
  }

  dropQueuedMessages(agent, reason) {
    if (!agent || !Array.isArray(agent.queuedMessages) || !agent.queuedMessages.length) return 0;
    const count = agent.queuedMessages.length;
    agent.queuedMessages = [];
    const why = reason || 'the agent ended';
    this.writeLogLine(agent.id, `⚠ Dropped ${count} queued message(s): ${why}`);
    this.appendEvent(agent, {
      kind: 'notice',
      tone: 'warn',
      text: `✉ ${count} queued message${count === 1 ? '' : 's'} dropped — ${why}.`,
    });
    return count;
  }

  announceTerminal(agent) {
    if (!agent || !agent.parentId) return;
    const parent = this.agents.find((a) => a.id === agent.parentId);
    if (!parent) return;
    const status = agent.status;
    const tone = status === 'done' ? 'success' : status === 'stopped' ? 'warn' : 'error';
    const text = `↳ Subagent ${status}: ${agent.title}`;
    this.writeLogLine(parent.id, text);
    this.appendEvent(parent, { kind: 'notice', tone, text });
  }

  notifyFinished(agent, stopped) {
    if (stopped) return;
    if (agent && agent.swarm) return; // swarm workers report on the board; waking them fires notifications on every turn
    if (this.cfg().get('notifyOnFinish', true) === false) return;
    const p = core.presetOf(agent.role);
    const ok = agent.status === 'done';
    const msg = `${p.glyph} ${agent.title} — ${ok ? 'finished' : 'failed'}`;
    const thenable = ok
      ? vscode.window.showInformationMessage(msg, 'View log')
      : vscode.window.showWarningMessage(msg, 'View log');
    Promise.resolve(thenable).then((choice) => {
      if (choice === 'View log') this.openLogInView(agent.id);
    }, () => {});
  }

  // -------------------------------------------------------------- controls

  killTree(child) {
    if (!child) return;
    if (!child.pid) {
      try {
        child.kill();
      } catch (e) {
        /* ignore */
      }
      return;
    }
    if (process.platform === 'win32') {
      try {
        cp.spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } catch (e) {
        try {
          child.kill();
        } catch (e2) {
          /* ignore */
        }
      }
    } else {
      try {
        child.kill('SIGTERM');
      } catch (e) {
        /* ignore */
      }
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch (e) {
          /* ignore */
        }
      }, 3000);
    }
  }

  stopAgent(id) {
    const agent = this.agents.find((a) => a.id === id);
    if (!agent) return;
    if (agent.swarm) agent.swarm.sleeping = false;

    if (agent.status === 'queued') {
      const pending = this.pendingPrompts.get(id);
      const prev = this.followUpPrev.get(id);
      this.pendingPrompts.delete(id);
      this.followUpPrev.delete(id);

      if (pending && pending.isFollowUp && pending.auto) {
        // A queued auto follow-up is part of the agent's duty: stopping it ends the duty.
        agent.status = 'stopped';
        agent.endedAt = Date.now();
        agent.error = null;
        this.writeLogLine(id, '■ Stopped by user');
        this.dropQueuedMessages(agent, 'the agent was stopped before the next turn');
        this.announceTerminal(agent);
      } else if (pending && pending.isFollowUp) {
        // Legacy manual follow-up: restore the terminal state the agent had before it.
        agent.status = (prev && prev.status) || 'done';
        if (prev) {
          agent.endedAt = prev.endedAt || Date.now();
          agent.tokens = prev.tokens;
          agent.cost = prev.cost;
          agent.error = prev.error || null;
          agent.exitCode = prev.exitCode;
          if (prev.sessionID) agent.sessionID = prev.sessionID;
        }
        this.writeLogLine(id, '■ Queued follow-up cancelled');
        this.dropQueuedMessages(agent, 'the queued follow-up was cancelled');
      } else {
        agent.status = 'stopped';
        agent.endedAt = Date.now();
        this.writeLogLine(id, '■ Cancelled while queued');
        this.dropQueuedMessages(agent, 'the agent was cancelled while queued');
        this.announceTerminal(agent);
      }
      this.save();
      this.pushState();
      this.pump();
      return;
    }

    if (agent.status !== 'running') return;
    const entry = this.children.get(id);
    agent.status = 'stopped';
    agent.endedAt = Date.now();
    agent.error = null;
    // Drop queued chat as soon as the stop is requested so the UI and disk state agree immediately;
    // the exit handler's later drop is a no-op once the queue is empty.
    this.dropQueuedMessages(agent, 'the agent was stopped');
    if (entry) {
      entry.stopRequested = true;
      this.killTree(entry.child);
    } else {
      // Stopped during worktree preparation, before a child process was registered.
      this.writeLogLine(id, '■ Stopped by user');
      this.announceTerminal(agent);
    }
    this.save();
    this.pushState();
  }

  sendMessage(id, text) {
    const agent = this.agents.find((a) => a.id === id);
    const msg = String(text == null ? '' : text).trim();
    if (!agent) return false;
    if (!msg) {
      this.toast('error', 'Write a message first.');
      return false;
    }
    if (agent.status !== 'queued' && agent.status !== 'running') {
      this.toast('error', 'This agent has finished its duty. Use "Run again" to start a fresh agent.');
      return false;
    }
    if (!Array.isArray(agent.queuedMessages)) agent.queuedMessages = [];
    if (agent.queuedMessages.length >= 20) {
      this.toast('error', 'This agent already has 20 queued messages. Wait for a turn to finish first.');
      return false;
    }
    agent.queuedMessages.push({
      id: 'm_' + Date.now().toString(36) + crypto.randomBytes(2).toString('hex'),
      text: msg,
      at: Date.now(),
    });
    this.writeLogLine(agent.id, `✉ Queued message: ${core.truncate(msg.replace(/\s+/g, ' '), 120)}`);
    this.save();
    this.pushState();
    return true;
  }

  cancelQueuedMessage(id, messageId) {
    const agent = this.agents.find((a) => a.id === id);
    if (!agent || !Array.isArray(agent.queuedMessages)) return false;
    const before = agent.queuedMessages.length;
    agent.queuedMessages = agent.queuedMessages.filter((m) => m.id !== messageId);
    if (agent.queuedMessages.length === before) return false;
    this.save();
    this.pushState();
    return true;
  }

  stopAll() {
    for (const a of [...this.agents]) {
      if (a.status === 'running' || a.status === 'queued') this.stopAgent(a.id);
    }
  }

  followUp(id, message) {
    const agent = this.agents.find((a) => a.id === id);
    const text = String(message || '').trim();
    if (!agent) return;
    if (!text) return this.toast('error', 'Write a follow-up message first.');
    if (agent.status === 'running' || agent.status === 'queued') {
      return this.toast('error', 'This agent is still busy. Wait for it to finish or stop it first.');
    }
    if (!agent.sessionID) {
      return this.toast('error', 'No session to continue for this agent. Use "Run again" instead.');
    }
    this.followUpPrev.set(id, {
      status: agent.status,
      endedAt: agent.endedAt,
      tokens: agent.tokens,
      cost: agent.cost,
      error: agent.error,
      exitCode: agent.exitCode,
      sessionID: agent.sessionID,
    });
    this.pendingPrompts.set(id, { text, isFollowUp: true });
    agent.status = 'queued';
    agent.endedAt = null;
    agent.error = null;
    this.writeLogLine(id, `↪ Follow-up queued: ${core.truncate(text.replace(/\s+/g, ' '), 120)}`);
    this.save();
    this.pushState();
    this.pump();
  }

  cloneAgent(id) {
    const a = this.agents.find((x) => x.id === id);
    if (!a) return;
    let parentId = null;
    if (a.parentId) {
      const parent = this.agents.find((x) => x.id === a.parentId);
      if (parent && (parent.depth || 0) + 1 <= 2) parentId = parent.id;
    }
    if (!parentId && !fs.existsSync(a.folder)) return this.toast('error', `Folder not found: ${a.folder}`);
    this.spawnAgent({
      role: a.role,
      task: a.task,
      folder: a.folder,
      isolate: Boolean(a.isolate),
      model: a.model || '',
      title: a.title,
      parentId,
    });
  }

  deleteAgent(id) {
    const root = this.agents.find((a) => a.id === id);
    if (!root) return;
    const ids = new Set([root.id]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const a of this.agents) {
        if (a.parentId && ids.has(a.parentId) && !ids.has(a.id)) {
          ids.add(a.id);
          grew = true;
        }
      }
    }
    for (const a of this.agents) {
      if (ids.has(a.id) && (a.status === 'running' || a.status === 'queued')) {
        return this.toast('error', 'Stop every active agent in this subagent tree before deleting it.');
      }
    }
    for (const aid of ids) {
      this.pendingPrompts.delete(aid);
      this.followUpPrev.delete(aid);
      const timer = this.logPushTimers.get(aid);
      if (timer) {
        clearTimeout(timer);
        this.logPushTimers.delete(aid);
      }
      this.logCache.delete(aid);
      this.eventCache.delete(aid);
      this.unwatch(aid);
      for (const ext of ['.log', '.jsonl', '.events.jsonl']) {
        try {
          fs.rmSync(path.join(this.logDir, aid + ext), { force: true });
        } catch (e) {
          /* ignore */
        }
      }
    }
    this.agents = this.agents.filter((a) => !ids.has(a.id));
    this.save();
    this.pushState();
  }

  revealFolder(id) {
    const a = this.agents.find((x) => x.id === id);
    if (!a) return;
    const dir = a.worktree && a.worktree.path && fs.existsSync(a.worktree.path) ? a.worktree.path : a.folder;
    vscode.env.openExternal(vscode.Uri.file(dir));
  }

  openWorktree(id) {
    const a = this.agents.find((x) => x.id === id);
    if (!a || !a.worktree || !a.worktree.path) return this.toast('error', 'This agent has no worktree.');
    if (!fs.existsSync(a.worktree.path)) return this.toast('error', 'Worktree folder no longer exists.');
    vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(a.worktree.path), true);
  }

  openLogInView(id) {
    this.pendingOpenLog = id;
    Promise.resolve(vscode.commands.executeCommand('agentDeck.view.focus')).then(
      () => this.flushPending(),
      () => {}
    );
  }

  // -------------------------------------------------------------- swarm bridge

  saveBoard() {
    this.board.save(this.boardFile);
  }

  /**
   * Work out who is calling the bridge: a swarm worker session, an Agent Deck
   * agent acting as coordinator, or the operator's own OpenCode session.
   */
  resolveCaller(input) {
    input = input && typeof input === 'object' ? input : {};
    const sid = String(input.sessionID || '').trim();
    const hint = sanitizeWorkerName(input.hint || '');
    if (sid) {
      const worker = this.agents.find((a) => a.sessionID === sid && a.swarm && a.swarm.name);
      if (worker) return { from: worker.swarm.name, agent: worker, isWorker: true };
      const plain = this.agents.find((a) => a.sessionID === sid);
      if (plain) return { from: 'coordinator', agent: null, isWorker: false, coordinatorAgentId: plain.id };
    }
    if (hint) {
      const worker = this.agents.find((a) => a.swarm && a.swarm.name && a.swarm.name.toLowerCase() === hint.toLowerCase());
      if (worker) return { from: worker.swarm.name, agent: worker, isWorker: true };
    }
    // An unknown session using the swarm tools is the operator's own OpenCode session: the orchestrator.
    if (sid) this.coordinatorSessionID = sid;
    return { from: 'coordinator', agent: null, isWorker: false };
  }

  findSwarmTargets(name) {
    const wanted = sanitizeWorkerName(name);
    if (!wanted) return { wanted: '', targets: [] };
    const live = this.agents.filter((a) => a.swarm && a.swarm.name && !a.swarm.killed);
    const lower = wanted.toLowerCase();
    let targets = live.filter((a) => a.swarm.name.toLowerCase() === lower);
    if (!targets.length) {
      targets = live.filter((a) => a.swarm.name.toLowerCase().startsWith(lower + '-'));
    }
    return { wanted, targets };
  }

  readBoard(input) {
    input = input && typeof input === 'object' ? input : {};
    const out = this.board.read({ since: input.since, limit: input.limit });
    const caller = this.resolveCaller({ sessionID: input.sessionID, hint: input.hint });
    return { ...out, summary: this.board.summary(), caller: { from: caller.from, isWorker: caller.isWorker } };
  }

  /**
   * Post to the shared board (validates and attributes the author), persist it,
   * wake mentioned workers and coordinator waiters, and push the update to the sidebar panel.
   */
  postBoardMessage(input) {
    input = input && typeof input === 'object' ? input : {};
    let from;
    if (input.from !== undefined && input.from !== null && String(input.from).trim()) {
      from = sanitizeFrom(input.from);
      if (!from) throw new Error('Invalid author name for a board post.');
    } else {
      from = this.resolveCaller(input).from;
    }
    const kind = input.kind === 'status' || input.kind === 'system' ? input.kind : 'post';
    let message;
    try {
      message = this.board.post({ text: input.text, from, kind });
    } catch (err) {
      throw new Error(String((err && err.message) || err));
    }
    this.saveBoard();
    let delivered = [];
    let undelivered = [];
    if (message.kind === 'post' && message.mentions.length) {
      const targets = new Set();
      for (const raw of message.mentions) {
        const m = String(raw || '').toLowerCase();
        if (m === 'all') {
          for (const a of this.agents) {
            if (a.swarm && a.swarm.name && !a.swarm.killed) targets.add(a);
          }
        } else {
          for (const a of this.agents) {
            if (!a.swarm || !a.swarm.name || a.swarm.killed) continue;
            const n = a.swarm.name.toLowerCase();
            if (n === m || n.startsWith(m + '-')) targets.add(a);
          }
        }
      }
      const wakeText = this.formatWakePost(message);
      for (const agent of targets) {
        if (this.wakeWorker(agent, wakeText)) delivered.push(agent.swarm.name);
        else undelivered.push(agent.swarm.name);
      }
    }
    this.notifyWaiters();
    this.hubBroadcast('swarm', { board: this.board.summary(), message });
    this.scheduleState();
    return { message, head: this.board.head, title: this.board.title, delivered, undelivered };
  }

  /** Internal system note on the board. `mention:true` lets it wake the coordinator. */
  postSystemBoard(text, opts) {
    try {
      return this.postBoardMessage({
        text,
        from: 'system',
        kind: opts && opts.mention ? 'post' : 'system',
      });
    } catch (e) {
      return null;
    }
  }

  formatWakePost(message) {
    return `#${message.seq} — ${message.from} posted on the swarm board:\n${message.text}`;
  }

  /**
   * Wake a swarm worker: a working/queued worker gets the post queued for its
   * next turn; a sleeping (or stopped) worker with a session is started again on
   * its existing session. Returns false when the worker cannot be reached yet.
   */
  wakeWorker(agent, text) {
    if (!agent || !agent.swarm || agent.swarm.killed) return false;
    if (agent.status === 'running' || agent.status === 'queued') {
      if (!Array.isArray(agent.queuedMessages)) agent.queuedMessages = [];
      if (agent.queuedMessages.length >= 20) return false;
      agent.queuedMessages.push({
        id: 'm_' + Date.now().toString(36) + crypto.randomBytes(2).toString('hex'),
        text,
        at: Date.now(),
      });
      this.writeLogLine(agent.id, `✉ Board post queued: ${core.truncate(text.replace(/\s+/g, ' '), 120)}`);
      this.appendEvent(agent, { kind: 'notice', tone: 'info', text: '✉ A board post mentioning this worker was queued for its next turn.' });
      this.save();
      this.pushState();
      return true;
    }
    if (!agent.sessionID) return false;
    this.followUpPrev.set(agent.id, {
      status: agent.status,
      endedAt: agent.endedAt,
      tokens: agent.tokens,
      cost: agent.cost,
      error: agent.error,
      exitCode: agent.exitCode,
      sessionID: agent.sessionID,
    });
    this.pendingPrompts.set(agent.id, { text, isFollowUp: true, auto: true });
    agent.status = 'queued';
    agent.endedAt = null;
    agent.error = null;
    agent.exitCode = null;
    agent.swarm.sleeping = false;
    this.writeLogLine(agent.id, `🔔 Woken by board post · ${core.truncate(text.replace(/\s+/g, ' '), 100)}`);
    this.appendEvent(agent, { kind: 'notice', tone: 'info', text: '🔔 Woken by a board post that mentioned this worker.' });
    this.save();
    this.pushState();
    this.pump();
    return true;
  }

  /**
   * Long-poll for the coordinator: resolves when a new relevant board post
   * arrives or after timeout_ms. Workers never park here — they are woken
   * between turns — so a worker caller gets an immediate `{worker:true}`.
   */
  waitForBoard(input, signal) {
    input = input && typeof input === 'object' ? input : {};
    const caller = this.resolveCaller(input);
    if (caller.isWorker) {
      return Promise.resolve({ worker: true, name: caller.from, head: this.board.head, title: this.board.title, messages: [] });
    }
    const mentionsOnly = input.mentions_only !== false;
    const hasSince = input.since !== undefined && input.since !== null && input.since !== '';
    const since = hasSince ? Math.max(0, Math.floor(Number(input.since) || 0)) : this.board.head;
    const rawTimeout = Number(input.timeout_ms);
    const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.min(120000, Math.max(500, Math.floor(rawTimeout))) : 45000;
    const selfName = caller.from.toLowerCase();
    const pick = () => {
      const r = this.board.read({ since, limit: 200 });
      const fresh = r.messages.filter((m) => String(m.from || '').toLowerCase() !== selfName);
      if (mentionsOnly) {
        return fresh.filter(
          (m) => m.kind === 'post' && (m.mentions || []).some((n) => {
            const l = String(n || '').toLowerCase();
            return l === selfName || l === 'all';
          })
        );
      }
      return fresh.filter((m) => m.kind !== 'system');
    };
    const base = () => ({ title: this.board.title, head: this.board.head, since, mentions_only: mentionsOnly, timeout_ms: timeoutMs });
    const immediate = pick();
    if (immediate.length) return Promise.resolve({ ...base(), messages: immediate, timed_out: false });
    return new Promise((resolve) => {
      const waiter = { since, mentionsOnly, selfName, pick, resolve, timer: null, done: false, finish: null };
      const finish = (result) => {
        if (waiter.done) return;
        waiter.done = true;
        if (waiter.timer) clearTimeout(waiter.timer);
        this.waiters.delete(waiter);
        if (signal && signal.removeEventListener) {
          try {
            signal.removeEventListener('abort', onAbort);
          } catch (e) {
            /* ignore */
          }
        }
        resolve(result);
      };
      const onAbort = () => finish(null);
      waiter.finish = finish;
      if (signal) {
        if (signal.aborted) {
          waiter.done = true;
          resolve(null);
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      waiter.timer = setTimeout(() => finish({ ...base(), messages: [], timed_out: true }), timeoutMs);
      if (waiter.timer && waiter.timer.unref) waiter.timer.unref();
      this.waiters.add(waiter);
    });
  }

  notifyWaiters() {
    for (const w of Array.from(this.waiters)) {
      if (w.done) continue;
      const msgs = w.pick();
      if (msgs.length) {
        w.finish({ title: this.board.title, head: this.board.head, since: w.since, mentions_only: w.mentionsOnly, messages: msgs, timed_out: false });
      }
    }
  }

  swarmWorkerState(agent) {
    if (agent.swarm && agent.swarm.killed) return 'killed';
    if (agent.status === 'running' || agent.status === 'queued') return 'working';
    if (agent.status === 'done') return 'waiting';
    return 'stopped';
  }

  swarmStatusData(openBoard) {
    const workers = this.agents
      .filter((a) => a.swarm && a.swarm.name)
      .slice()
      .reverse()
      .map((a) => {
        const p = core.presetOf(a.role);
        let lastPost = null;
        for (let i = this.board.messages.length - 1; i >= 0; i--) {
          const m = this.board.messages[i];
          if (String(m.from || '').toLowerCase() === a.swarm.name.toLowerCase()) {
            lastPost = m.seq;
            break;
          }
        }
        return {
          name: a.swarm.name,
          agentId: a.id,
          state: this.swarmWorkerState(a),
          role: a.role,
          roleLabel: p.label,
          model: a.model || '',
          owner: a.swarm.owner || 'coordinator',
          isolated: Boolean(a.isolate || a.worktree),
          queued: Array.isArray(a.queuedMessages) ? a.queuedMessages.length : 0,
          turns: a.turns || 0,
          lastPost,
          error: a.error || null,
        };
      });
    return {
      ok: true,
      title: this.board.title,
      head: this.board.head,
      workers,
      open_board: openBoard,
    };
  }

  handleSwarm(input) {
    input = input && typeof input === 'object' ? input : {};
    const action = String(input.action || 'status').toLowerCase();
    const caller = this.resolveCaller(input);
    const openBoard = ''; // the board lives in the Agent Deck sidebar panel now, not a browser URL
    switch (action) {
      case 'status':
        return this.swarmStatusData(openBoard);
      case 'title': {
        if (caller.isWorker) throw new Error('Only the coordinator can name the swarm.');
        const title = String(input.title == null ? '' : input.title).replace(/\s+/g, ' ').trim();
        if (!title) throw new Error('Pass a title: swarm{action:"title", title:"..."}');
        this.board.setTitle(title);
        this.saveBoard();
        this.hubBroadcast('swarm', { board: this.board.summary(), message: null });
        this.scheduleState();
        return { ok: true, title: this.board.title, head: this.board.head, open_board: openBoard };
      }
      case 'add':
        return this.swarmAdd(input, caller, openBoard);
      case 'kill':
        return this.swarmKill(input, caller, openBoard);
      case 'model':
        return this.swarmModel(input, caller, openBoard);
      default:
        throw new Error(`Unknown swarm action "${action}". Use status, models, title, add, kill or model.`);
    }
  }

  swarmAdd(input, caller, openBoard) {
    const adder = caller.isWorker ? caller.from : 'coordinator';
    const rawName = sanitizeWorkerName(input.name);
    if (!rawName) {
      throw new Error('Worker name is required: short letters/digits with "-" or "_" (max 24 chars), named for the job, e.g. "parser" or "verifier".');
    }
    const lower = rawName.toLowerCase();
    if (lower === 'all' || lower === 'coordinator') throw new Error('"all" and "coordinator" are reserved names.');
    const baseBrief = String(input.brief == null ? '' : input.brief).trim();
    const tasks = Array.isArray(input.tasks) ? input.tasks.map((t) => String(t == null ? '' : t).trim()).filter(Boolean) : [];
    const nRaw = Number(input.n);
    const copies = Number.isFinite(nRaw) && nRaw > 1 ? Math.min(12, Math.floor(nRaw)) : 0;
    let specs = [];
    if (tasks.length) {
      specs = tasks.map((t, i) => ({ name: `${rawName}-${i + 1}`, brief: [baseBrief, t].filter(Boolean).join('\n\n') }));
    } else if (copies > 1) {
      for (let i = 0; i < copies; i++) specs.push({ name: `${rawName}-${i + 1}`, brief: baseBrief });
    } else {
      specs = [{ name: rawName, brief: baseBrief }];
    }
    if (specs.length > 12) throw new Error('Too many workers in one add call (max 12).');
    if (specs.some((s) => !s.brief)) {
      throw new Error('A brief is required: what the worker owns, what it must not touch, and what done looks like. A worker starts fresh and sees only its brief.');
    }
    const existing = new Set(this.agents.filter((a) => a.swarm && a.swarm.name).map((a) => a.swarm.name.toLowerCase()));
    for (const spec of specs) {
      const l = spec.name.toLowerCase();
      if (l === 'all' || l === 'coordinator') throw new Error(`"${spec.name}" is a reserved name.`);
      if (existing.has(l)) {
        throw new Error(`A worker named @${spec.name} already exists. Killed names cannot be reused — pick a fresh name (e.g. ${spec.name}-2).`);
      }
    }
    const roleInput = String(input.role == null ? '' : input.role).trim();
    if (roleInput && !core.PRESET_BY_ID.has(roleInput)) {
      throw new Error(`Unknown role "${roleInput}". Available roles: ${core.PRESETS.map((p) => p.id).join(', ')}.`);
    }
    const role = roleInput || 'feature';

    let folder = '';
    let parentId = null;
    if (caller.isWorker && caller.agent) {
      const parent = this.agents.find((a) => a.id === caller.agent.id);
      if (!parent) throw new Error('The worker adding this helper no longer exists.');
      if ((parent.depth || 0) + 1 > 2) {
        throw new Error('Helpers can only be nested three levels deep (root → subagent → sub-subagent).');
      }
      folder = this.effectiveParentFolder(parent);
      parentId = parent.id;
    } else {
      folder = core.expandHome(String(input.folder || input.directory || '').trim());
    }
    if (!folder) throw new Error('Could not determine the project folder. Call swarm add from the project session, or pass folder.');
    if (!fs.existsSync(folder)) throw new Error(`Folder not found: ${folder}`);
    const isolate = Boolean(input.isolate) && !parentId;

    const added = [];
    for (const spec of specs) {
      // The brief is public: post it to the board first, then deploy the worker with the same text as its Task.
      this.postBoardMessage({ text: `@${spec.name} ${spec.brief}`, from: adder, kind: 'post' });
      const agent = this.spawnAgent({
        role,
        task: spec.brief,
        folder,
        parentId,
        isolate,
        model: String(input.model || '').trim(),
        title: '@' + spec.name,
        swarm: { name: spec.name, owner: adder },
      });
      if (!agent) continue;
      added.push({
        name: spec.name,
        agentId: agent.id,
        role: agent.role,
        roleLabel: core.presetOf(agent.role).label,
        model: agent.model || '',
        status: agent.status,
      });
    }
    if (!added.length) throw new Error('Could not add a worker.');
    this.save();
    this.pushState();
    return {
      ok: true,
      added,
      head: this.board.head,
      title: this.board.title,
      open_board: openBoard,
      note: 'Workers run through the Agent Deck queue; they post to the board and @mention you. Use swarm_wait with since set to the head above to wait for their posts.',
    };
  }

  swarmKill(input, caller, openBoard) {
    const { wanted, targets } = this.findSwarmTargets(input.name);
    if (!wanted) throw new Error('Pass name of the worker to kill.');
    if (!targets.length) throw new Error(`No live worker named @${wanted}.`);
    if (caller.isWorker) {
      const foreign = targets.find((a) => (a.swarm.owner || 'coordinator') !== caller.from);
      if (foreign) {
        throw new Error(`Worker @${caller.from} may only kill helpers it added (owner: ${foreign.swarm.owner || 'coordinator'}).`);
      }
    }
    const killed = [];
    for (const agent of targets) {
      if (agent.status === 'running' || agent.status === 'queued') this.stopAgent(agent.id);
      agent.swarm.killed = true;
      agent.swarm.sleeping = false;
      this.writeLogLine(agent.id, `☠ Killed by ${caller.isWorker ? '@' + caller.from : 'coordinator'}`);
      this.appendEvent(agent, { kind: 'notice', tone: 'warn', text: `☠ Killed by ${caller.isWorker ? '@' + caller.from : 'coordinator'}.` });
      killed.push(agent.swarm.name);
    }
    this.postSystemBoard(`${killed.map((n) => '@' + n).join(', ')} killed by ${caller.isWorker ? '@' + caller.from : 'coordinator'}.`);
    this.save();
    this.pushState();
    return { ok: true, killed, head: this.board.head, title: this.board.title, open_board: openBoard };
  }

  swarmModel(input, caller, openBoard) {
    const { wanted, targets } = this.findSwarmTargets(input.name);
    if (!wanted) throw new Error('Pass the name of the worker whose model should change.');
    if (!targets.length) throw new Error(`No live worker named @${wanted}.`);
    if (caller.isWorker) {
      const foreign = targets.find((a) => a.swarm.name.toLowerCase() !== caller.from.toLowerCase() && (a.swarm.owner || 'coordinator') !== caller.from);
      if (foreign) throw new Error(`Worker @${caller.from} may only switch its own model or a helper it added.`);
    }
    const model = String(input.model == null ? '' : input.model).trim();
    if (!model) throw new Error('Pass the model to switch to (provider/model). Leave model off on add to use the default model.');
    for (const agent of targets) {
      agent.model = model;
      this.writeLogLine(agent.id, `⚙ Model switched to ${model} for the next wake`);
      this.appendEvent(agent, { kind: 'notice', tone: 'info', text: `⚙ Model switched to ${model}` });
    }
    this.save();
    this.pushState();
    return {
      ok: true,
      updated: targets.map((a) => a.swarm.name),
      model,
      head: this.board.head,
      open_board: openBoard,
      note: 'The new model applies from the worker\'s next wake; a turn that is already running keeps the model it started with.',
    };
  }

  async onMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    try {
      switch (msg.type) {
        case 'ready':
          if (this.provider) this.provider.ready = true;
          this.pushState();
          this.flushPending();
          break;
        case 'spawnAgent':
          this.spawnAgent(msg.payload || {});
          break;
        case 'stopAgent':
          this.stopAgent(String(msg.id || ''));
          break;
        case 'stopAll':
          this.stopAll();
          break;
        case 'deleteAgent':
          this.deleteAgent(String(msg.id || ''));
          break;
        case 'followUp':
          this.followUp(String(msg.id || ''), msg.message);
          break;
        case 'sendMessage':
          this.sendMessage(String(msg.id || ''), msg.text);
          break;
        case 'postBoard': {
          const text = String(msg.text == null ? '' : msg.text).trim();
          if (text) this.postBoardMessage({ text, from: 'operator', kind: 'post' });
          break;
        }
        case 'cancelQueuedMessage':
          this.cancelQueuedMessage(String(msg.id || ''), String(msg.messageId || ''));
          break;
        case 'openMissionControl':
          await this.openMissionControl();
          break;
        case 'openFile':
          await this.openFile(String(msg.path || ''), String(msg.base || ''));
          break;
        case 'openExternal':
          await this.openExternalUrl(String(msg.url || ''));
          break;
        case 'installPlugin':
          await vscode.commands.executeCommand('agentDeck.installSwarmPlugin');
          break;
        case 'refresh':
          this.scheduleGitRefresh(true);
          this.pushState();
          break;
        case 'cloneAgent':
          this.cloneAgent(String(msg.id || ''));
          break;
        case 'watchLog':
          this.watch(String(msg.id || ''));
          break;
        case 'unwatchLog':
          this.unwatch(String(msg.id || ''));
          break;
        case 'revealFolder':
          this.revealFolder(String(msg.id || ''));
          break;
        case 'openWorktree':
          this.openWorktree(String(msg.id || ''));
          break;
        case 'browseFolder': {
          const picked = await vscode.window.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            openLabel: 'Use this folder',
            title: 'Choose a project folder for the agent',
          });
          if (picked && picked[0]) {
            const p = picked[0].fsPath;
            const isGit = await isGitRepo(p);
            const info = { name: path.basename(p) || p, path: p, isGit };
            if (!this.customFolders.some((f) => f.path === p)) this.customFolders.push(info);
            this.emit('folderPicked', { folder: info });
            this.pushState();
          }
          break;
        }
        case 'copyLog': {
          const agent = this.agents.find((a) => a.id === String(msg.id || ''));
          if (agent) {
            await vscode.env.clipboard.writeText(this.readLog(agent.id));
            this.toast('info', 'Log copied to clipboard');
          }
          break;
        }
        case 'openSettings':
          vscode.commands.executeCommand('workbench.action.openSettings', '@ext:local.agent-deck');
          break;
        default:
          break;
      }
    } catch (err) {
      this.toast('error', String((err && err.message) || err));
    }
  }

  shutdown() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.statePushTimer) {
      clearTimeout(this.statePushTimer);
      this.statePushTimer = null;
    }
    if (this.gitTimer) {
      clearTimeout(this.gitTimer);
      this.gitTimer = null;
    }
    if (this.maintenanceTimer) {
      clearInterval(this.maintenanceTimer);
      this.maintenanceTimer = null;
    }
    for (const w of Array.from(this.waiters)) {
      try {
        if (w.finish) w.finish(null);
      } catch (e) {
        /* ignore */
      }
    }
    this.waiters.clear();
    this.stopMissionServer();
    for (const [, entry] of this.children) {
      try {
        if (process.platform === 'win32' && entry.child.pid) {
          cp.spawnSync('taskkill', ['/pid', String(entry.child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          });
        } else {
          entry.child.kill('SIGKILL');
        }
      } catch (e) {
        /* ignore */
      }
    }
    this.children.clear();
    if (this.statusBar) this.statusBar.dispose();
  }
}

class AgentDeckProvider {
  constructor(manager) {
    this.manager = manager;
    this.view = null;
    this.ready = false;
  }

  resolveWebviewView(view) {
    this.view = view;
    this.ready = false;
    const mediaRoot = vscode.Uri.joinPath(this.manager.context.extensionUri, 'media');
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [mediaRoot],
    };
    view.webview.html = this.html(view.webview, mediaRoot);
    view.webview.onDidReceiveMessage((msg) => {
      this.manager.onMessage(msg);
    });
    view.onDidDispose(() => {
      this.view = null;
      this.ready = false;
      this.manager.onViewDisposed();
    });
  }

  post(msg) {
    if (!this.view) return;
    try {
      const result = this.view.webview.postMessage(msg);
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch (e) {
      /* webview disposed */
    }
  }

  html(webview, mediaRoot) {
    const nonce = crypto.randomBytes(16).toString('hex');
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'style.css'));
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'main.js'));
    const csp = [
      "default-src 'none'",
      `img-src ${webview.cspSource} data:`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `font-src ${webview.cspSource}`,
      `script-src 'nonce-${nonce}'`,
    ].join('; ');

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="stylesheet" href="${styleUri}" />
  <title>Agent Deck</title>
</head>
<body>
  <div id="app">
    <header class="top">
      <div class="brand">
        <div class="logo" aria-hidden="true">◈</div>
        <div class="brand-text">
          <h1>Agent Deck</h1>
          <p id="subtitle" class="sub">Connecting…</p>
        </div>
      </div>
      <div class="top-actions">
        <button class="icon-btn" data-action="board" title="Swarm board" aria-label="Swarm board">▤</button>
        <button class="btn primary" data-action="new" title="Deploy a new agent">＋ New</button>
      </div>
    </header>
    <div id="warning"></div>
    <section id="orchestrator" class="orchestrator" aria-label="Orchestrator"></section>
    <nav id="quick-actions" class="quick-actions" aria-label="Quick actions"></nav>
    <div id="body">
      <main id="sections" class="sections" aria-live="polite"></main>
      <section id="idle" class="idle" hidden aria-label="Idle"></section>
    </div>
  </div>
  <div id="modal-root"></div>
  <div id="toast-root" aria-live="polite"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

let activeManager = null;

function activate(context) {
  const manager = new AgentManager(context);
  const provider = new AgentDeckProvider(manager);
  manager.provider = provider;
  activeManager = manager;

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('agentDeck.view', provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand('agentDeck.openMissionControl', () =>
      Promise.resolve(manager.openMissionControl()).catch((err) =>
        manager.toast('error', `Could not focus Agent Deck: ${(err && err.message) || err}`)
      )
    ),
    vscode.commands.registerCommand('agentDeck.focus', async () => {
      try {
        await vscode.commands.executeCommand('agentDeck.view.focus');
      } catch (e) {
        /* ignore */
      }
      manager.flushPending();
    }),
    vscode.commands.registerCommand('agentDeck.newAgent', async () => {
      manager.pendingNewAgent = true;
      try {
        await vscode.commands.executeCommand('agentDeck.view.focus');
      } catch (e) {
        /* ignore */
      }
      manager.flushPending();
    }),
    vscode.commands.registerCommand('agentDeck.stopAll', () => manager.stopAll()),
    vscode.commands.registerCommand('agentDeck.openSettings', () =>
      vscode.commands.executeCommand('workbench.action.openSettings', '@ext:local.agent-deck')
    ),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('agentDeck')) {
        manager.refreshExecutable();
        manager.pushState();
        manager.pump();
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      manager.refreshFolders();
    }),
    vscode.commands.registerCommand('agentDeck.installSwarmPlugin', async () => {
      try {
        const dest = installSwarmPlugin(context);
        manager.toast('info', 'Swarm plugin installed for OpenCode');
        if (vscode.window.showInformationMessage) {
          const commandsNote = dest.commands && dest.commands.length
            ? ` Commands ${dest.commands.join(', ')} installed to ${dest.commandsDir}.`
            : '';
          Promise.resolve(
            vscode.window.showInformationMessage(
              `Agent Deck swarm plugin installed to ${dest.pluginDir}.${commandsNote} OpenCode picks it up for new sessions; restart the OpenCode background service if the swarm tools or commands are not visible yet.`
            )
          ).catch(() => {});
        }
      } catch (err) {
        manager.toast('error', `Could not install the swarm plugin: ${(err && err.message) || err}`);
      }
    })
  );

  // The loopback bridge lives in MissionServer; keep it (and ~/.agent-deck/bridge.json) up from activation
  // so the OpenCode swarm plugin can push its session feed and reach the swarm tools.
  Promise.resolve(manager.ensureMissionServer()).catch(() => {});
  manager.refreshFolders();
  manager.updateStatusBar();
  manager.pump();

  // Keep git status (Modified Files) and bridge liveness fresh while the panel is in use.
  manager.maintenanceTimer = setInterval(() => {
    const busy = manager.isBridgeAlive() || manager.agents.some((a) => a.status === 'running' || a.status === 'queued');
    if (busy) manager.scheduleGitRefresh(false);
    if (manager.bridgeFeedAt && !manager.isBridgeAlive()) manager.scheduleState();
  }, 8000);
  if (manager.maintenanceTimer.unref) manager.maintenanceTimer.unref();
}

/**
 * Copy the OpenCode swarm plugin and the /plan + /teamwork commands shipped with the extension
 * into the global OpenCode config (~/.config/opencode/plugins and ~/.config/opencode/commands).
 */
function installSwarmPlugin(context) {
  const extDir = context.extensionUri.fsPath;
  const srcDir = path.join(extDir, 'plugin', 'agent-deck-swarm');
  const destDir = path.join(os.homedir(), '.config', 'opencode', 'plugins', 'agent-deck-swarm');
  if (!fs.existsSync(path.join(srcDir, 'index.js'))) {
    throw new Error('Swarm plugin files are missing from this Agent Deck build.');
  }
  fs.mkdirSync(destDir, { recursive: true });
  for (const name of ['index.js', 'tui.tsx', 'README.md']) {
    const src = path.join(srcDir, name);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(destDir, name));
  }
  const commandsDir = path.join(os.homedir(), '.config', 'opencode', 'commands');
  const srcCommands = path.join(extDir, 'commands');
  const commands = [];
  for (const name of ['plan.md', 'teamwork.md']) {
    const src = path.join(srcCommands, name);
    if (!fs.existsSync(src)) continue;
    fs.mkdirSync(commandsDir, { recursive: true });
    fs.copyFileSync(src, path.join(commandsDir, name));
    commands.push('/' + name.replace(/\.md$/, ''));
  }
  return { pluginDir: destDir, commandsDir, commands };
}

function deactivate() {
  if (activeManager) {
    activeManager.shutdown();
    activeManager = null;
  }
}

module.exports = { activate, deactivate, AgentManager, AgentDeckProvider, resolveExecutable, installSwarmPlugin };
