'use strict';

/**
 * Engine + MissionServer integration test with a compiled fake `opencode.exe`.
 * Covers: structured timeline events, git diffs (root + worktree base), queued chat
 * auto follow-up in FIFO order, cancelling queued messages, dropping on failure/stop,
 * tree kill on stop, cancel queued agent, subagent hierarchy + depth limit + effective
 * folder + parent notices, subtree delete rules, interrupted-on-restart, SSE stream
 * + auth + bridge-only routes (no browser UI) + action dispatch, bridge session feed
 * → orchestrator / context countdown / derived sections / git status / openFile.
 *
 * Run: node test/integration.js
 */

const assert = require('assert');
const Module = require('module');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const sessionsLib = require('../lib/sessions');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-int-'));
process.env.AGENT_DECK_BRIDGE_FILE = path.join(tmpRoot, 'bridge.json');
const storageDir = path.join(tmpRoot, 'storage');
const projectDir = path.join(tmpRoot, 'plain-project');
const repoDir = path.join(tmpRoot, 'git-project');
const browsedDir = path.join(tmpRoot, 'browsed-folder');
for (const d of [storageDir, projectDir, repoDir, browsedDir]) fs.mkdirSync(d, { recursive: true });

// ------------------------------------------------------- compile fake opencode

const fakeExe = path.join(tmpRoot, 'fake-opencode.exe');
const cscCandidates = [
  process.env.CSC_PATH,
  path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
  path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
].filter(Boolean);
const csc = cscCandidates.find((p) => fs.existsSync(p));
if (!csc) {
  console.error('Cannot find csc.exe to compile the fake opencode test double.');
  process.exit(2);
}
cp.execFileSync(csc, ['/nologo', '/out:' + fakeExe, path.join(__dirname, 'fake-opencode.cs')], {
  stdio: ['ignore', 'pipe', 'pipe'],
});
assert.ok(fs.existsSync(fakeExe), 'fake opencode exe not built');

const fakeLog = path.join(tmpRoot, 'fake-invocations.log');
const pidFile = path.join(tmpRoot, 'fake-pids.log');
process.env.FAKE_OPENCODE_LOG = fakeLog;
process.env.FAKE_OPENCODE_PIDFILE = pidFile;

// ----------------------------------------------------------- mock `vscode`

const disposables = [];
const disposable = () => ({ dispose() {} });
const listeners = {};
const memento = new Map();
const providerMsgs = [];
const openExternalCalls = [];
const shownDocs = [];
const shownDocOptions = [];
const dialogQueue = [];

const configValues = {
  executable: fakeExe,
  defaultModel: '',
  maxParallel: 1,
  isolateByDefault: true,
  worktreeRoot: '',
  autoApprove: true,
  extraArgs: [],
  notifyOnFinish: false,
};

function cfgGet(key, def) {
  return Object.prototype.hasOwnProperty.call(configValues, key) ? configValues[key] : def;
}

const vscodeMock = {
  StatusBarAlignment: { Left: 1, Right: 2 },
  ViewColumn: { Active: 1, Beside: -2 },
  Uri: {
    file: (p) => ({ fsPath: p, scheme: 'file' }),
    parse: (u) => ({ toString: () => u, scheme: 'http' }),
    joinPath: (base, ...parts) => ({ fsPath: path.join(base.fsPath, ...parts), scheme: 'file' }),
  },
  env: {
    openExternal: (u) => {
      openExternalCalls.push(u);
      return Promise.resolve(true);
    },
    clipboard: { writeText: () => Promise.resolve() },
  },
  workspace: {
    workspaceFolders: [
      { uri: { fsPath: projectDir }, name: 'plain-project' },
      { uri: { fsPath: repoDir }, name: 'git-project' },
    ],
    getConfiguration: () => ({ get: cfgGet }),
    onDidChangeConfiguration: (fn) => {
      listeners.config = fn;
      return disposable();
    },
    onDidChangeWorkspaceFolders: (fn) => {
      listeners.folders = fn;
      return disposable();
    },
  },
  window: {
    createStatusBarItem: () => ({ show() {}, dispose() {} }),
    showInformationMessage: () => Promise.resolve(undefined),
    showWarningMessage: () => Promise.resolve(undefined),
    showErrorMessage: () => Promise.resolve(undefined),
    showOpenDialog: () => Promise.resolve(dialogQueue.length ? dialogQueue.shift() : undefined),
    showTextDocument: (uri, options) => {
      shownDocs.push(uri);
      shownDocOptions.push(options || {});
      return Promise.resolve({});
    },
  },
  commands: {
    registerCommand: (id, fn) => {
      listeners['cmd:' + id] = fn;
      return disposable();
    },
    executeCommand: () => Promise.resolve(undefined),
  },
};

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return vscodeMock;
  return originalLoad.call(this, request, parent, isMain);
};

const ext = require('../extension.js');

const context = {
  globalStorageUri: { fsPath: storageDir },
  extensionUri: { fsPath: path.resolve(__dirname, '..') },
  subscriptions: [],
  globalState: {
    get: (k, def) => (memento.has(k) ? JSON.parse(JSON.stringify(memento.get(k))) : def),
    update: (k, v) => {
      memento.set(k, JSON.parse(JSON.stringify(v)));
      return Promise.resolve();
    },
  },
};

// ------------------------------------------------------------------ helpers

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, label, timeoutMs) {
  const limit = timeoutMs || 15000;
  const t0 = Date.now();
  let lastErr = null;
  while (Date.now() - t0 < limit) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      lastErr = e;
    }
    await sleep(50);
  }
  throw new Error('Timed out waiting for ' + label + (lastErr ? ' (' + lastErr.message + ')' : ''));
}

function git(args, cwd) {
  return cp.execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function norm(p) {
  return path.resolve(String(p || '')).replace(/\\/g, '/').toLowerCase();
}

function findAgent(mgr, title) {
  const a = mgr.agents.find((x) => x.title === title);
  if (!a) throw new Error('Agent not found: ' + title + ' (have: ' + mgr.agents.map((x) => x.title).join(', ') + ')');
  return a;
}

function invocations() {
  try {
    return fs.readFileSync(fakeLog, 'utf8').split(/\r?\n/).filter(Boolean);
  } catch (e) {
    return [];
  }
}

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

let failed = false;
let sse = null;
let baseUrl = '';
let serverInfo = null;

async function httpGet(pathname, opts) {
  const res = await fetch(baseUrl + pathname, opts);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (e) {
    /* not json */
  }
  return { status: res.status, headers: res.headers, text, json };
}

async function action(body, token) {
  const t = token === undefined ? serverInfo.token : token;
  const res = await fetch(baseUrl + '/api/action?token=' + encodeURIComponent(t), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  let json = null;
  try {
    json = await res.json();
  } catch (e) {
    /* ignore */
  }
  return { status: res.status, json };
}

function openSSE() {
  const ctrl = new AbortController();
  const stream = { text: '', status: 0, ctrl };
  fetch(baseUrl + '/api/events?token=' + encodeURIComponent(serverInfo.token), { signal: ctrl.signal })
    .then(async (res) => {
      stream.status = res.status;
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        stream.text += dec.decode(value, { stream: true });
      }
    })
    .catch(() => {});
  return stream;
}

function eventTexts(detail, kind) {
  return (detail.events || []).filter((e) => e.kind === kind).map((e) => e.text);
}

function parseAgentEventBlocks(sseText) {
  const blocks = sseText.split('\n\n');
  const out = [];
  for (const b of blocks) {
    const m = /^event: (\S+)\ndata: (.*)$/m.exec(b.trim());
    if (!m) continue;
    try {
      out.push({ event: m[1], data: JSON.parse(m[2]) });
    } catch (e) {
      /* partial block while streaming */
    }
  }
  return out;
}

// -------------------------------------------------------------------- tests

async function main() {
  console.log('Temp workspace:', tmpRoot);
  console.log('Fake opencode:', fakeExe);

  // git repo setup
  git(['init', '-q'], repoDir);
  git(['config', 'user.email', 'int@example.test'], repoDir);
  git(['config', 'user.name', 'Agent Deck Test'], repoDir);
  git(['config', 'commit.gpgsign', 'false'], repoDir);
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# integration repo\n');
  git(['add', 'README.md'], repoDir);
  git(['commit', '-q', '-m', 'init'], repoDir);
  const repoHead = git(['rev-parse', 'HEAD'], repoDir).trim();

  const mgr = new ext.AgentManager(context);
  mgr.provider = {
    ready: true,
    view: {},
    post(m) {
      providerMsgs.push(m);
    },
  };
  await mgr.refreshFolders();
  assert.deepStrictEqual(
    mgr.foldersInfo.map((f) => [f.name, f.isGit]),
    [['plain-project', false], ['git-project', true]]
  );

  serverInfo = await mgr.ensureMissionServer();
  baseUrl = 'http://127.0.0.1:' + serverInfo.port;
  assert.ok(/^[0-9a-f]{64}$/.test(serverInfo.token), 'token should be 64 hex chars');
  assert.strictEqual(serverInfo.url, baseUrl, 'serverInfo.url is the bridge base URL (no browser URL)');
  assert.strictEqual(serverInfo.protocol, 2);
  const same = await mgr.ensureMissionServer();
  assert.strictEqual(same.port, serverInfo.port, 'ensureMissionServer must be idempotent');

  // ---------------- 1. MissionServer security + bridge protocol routes
  {
    const tok = serverInfo.token;
    let r = await httpGet('/');
    assert.strictEqual(r.status, 403, 'requests without token must be 403');
    r = await httpGet('/?token=wrong');
    assert.strictEqual(r.status, 403);
    r = await httpGet('/api/agent?id=x');
    assert.strictEqual(r.status, 403);
    r = await httpGet('/api/events?token=wrong');
    assert.strictEqual(r.status, 403);
    r = await httpGet('/api/bridge/ping');
    assert.strictEqual(r.status, 403, 'bridge routes are token-gated too');
    r = await httpGet('/api/agent?id=x&token=' + tok);
    assert.strictEqual(r.status, 404);
    r = await httpGet('/api/diff?id=missing&token=' + tok);
    assert.strictEqual(r.status, 404);
    r = await httpGet('/constructor');
    assert.strictEqual(r.status, 403, 'prototype keys must not bypass routing');
    r = await httpGet('/nope?token=' + tok);
    assert.strictEqual(r.status, 404);

    // No browser UI is served any more — the VS Code sidebar webview is the only Agent Deck UI.
    r = await httpGet('/?token=' + tok);
    assert.strictEqual(r.status, 404, 'Mission Control HTML must be gone');
    r = await httpGet('/mission.js?token=' + tok);
    assert.strictEqual(r.status, 404);
    r = await httpGet('/mission.css');
    assert.strictEqual(r.status, 403, 'static assets are not served without a token either');
    r = await httpGet('/mission.css?token=' + tok);
    assert.strictEqual(r.status, 404);
    r = await httpGet('/icon.svg');
    assert.strictEqual(r.status, 403);

    // Bridge ping advertises the protocol version the plugin needs.
    r = await httpGet('/api/bridge/ping?token=' + tok);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.ok, true);
    assert.strictEqual(r.json.app, 'agent-deck');
    assert.strictEqual(r.json.protocol, 2);
    assert.strictEqual(r.json.hasPlugin, false);
    r = await httpGet('/api/swarm/ping?token=' + tok);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.protocol, 2, 'legacy ping alias reports the same protocol');

    // Bridge state before any feed.
    r = await httpGet('/api/bridge/state?token=' + tok);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.protocol, 2);
    assert.strictEqual(r.json.alive, false);
    assert.deepStrictEqual(r.json.feeds, []);
    assert.deepStrictEqual(r.json.sessions, []);
    assert.strictEqual(r.json.orchestrator, null);

    // POST /api/bridge/sessions validation
    const post = async (body, token) => {
      const res = await fetch(baseUrl + '/api/bridge/sessions?token=' + encodeURIComponent(token === undefined ? tok : token), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      });
      let json = null;
      try {
        json = await res.json();
      } catch (e) {
        /* ignore */
      }
      return { status: res.status, json };
    };
    let b = await post({ sessions: [] }, 'bad');
    assert.strictEqual(b.status, 403);
    b = await post('{not json');
    assert.strictEqual(b.status, 400);
    b = await post({ nope: true });
    assert.strictEqual(b.status, 400);
    assert.match(b.json.error, /sessions/);
    b = await post(JSON.stringify({ sessions: [{ sessionID: 'x', pad: 'x'.repeat(800 * 1024) }] }));
    assert.strictEqual(b.status, 413, 'oversized bridge body must be rejected');
    r = await httpGet('/api/bridge/state?token=' + tok);
    assert.deepStrictEqual(r.json.feeds, [], 'rejected posts must not register a feed');

    // POST /api/action validation (unchanged)
    let a = await action('{not json');
    assert.strictEqual(a.status, 400);
    a = await action({ type: 'ready' }, 'bad');
    assert.strictEqual(a.status, 403);
    a = await action(JSON.stringify({ type: 'spawnAgent', payload: { task: 'x'.repeat(70000) } }));
    assert.strictEqual(a.status, 413);
    a = await action({ type: 'unknownAction' });
    assert.strictEqual(a.status, 200);
    assert.deepStrictEqual(a.json, { ok: true });
    console.log('  ok  MissionServer auth, bridge-only routes (no browser UI), ping/state, POST validation');
  }

  // ---------------- 1b. Bridge session feed → orchestrator, token countdown, sections, git, openFile
  {
    const tok = serverInfo.token;
    const now = Date.now();
    const postSessions = async (body) => {
      const res = await fetch(baseUrl + '/api/bridge/sessions?token=' + encodeURIComponent(tok), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: await res.json() };
    };
    // stage a real modified file in the git repo so the Modified Files section and openFile have something to point at
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# integration repo\n\nedited by orchestrator\n');
    fs.writeFileSync(path.join(repoDir, 'notes.md'), 'plan\n');
    const feed = {
      feedId: 'feed:test:1',
      protocol: 2,
      directory: repoDir,
      pid: process.pid,
      at: now,
      sessions: [
        {
          sessionID: 'ses_orch',
          title: 'Ship the auth fix',
          directory: repoDir,
          status: 'busy',
          model: { providerID: 'opencode', id: 'big-model' },
          tokens: { input: 1000, output: 400, cache: { read: 20000, write: 0 } },
          context: { used: 52000, limit: 200000, reserve: 30000, trigger: 170000, steps: 3, measured: true },
          files: ['src/auth.ts', 'docs/plan.md', 'assets/diagram.png'],
          links: ['https://github.com/acme/repo/pull/42', 'https://opencode.ai/docs'],
          skills: ['frontend-design'],
          questions: [{ text: 'OAuth or magic link?', ts: now }],
          activity: { kind: 'tool', tool: 'edit', detail: 'README.md', since: now - 5000 },
          lastText: 'Delegating the parser work',
          updatedAt: now,
        },
        {
          sessionID: 'ses_child',
          title: 'Research auth libraries',
          parentID: 'ses_orch',
          directory: repoDir,
          status: 'idle',
          outcome: 'succeeded',
          updatedAt: now - 1000,
        },
        {
          sessionID: 'ses_bg',
          title: 'Indexing repository',
          directory: repoDir,
          status: 'busy',
          activity: { kind: 'thinking', since: now - 2000 },
          updatedAt: now - 500,
        },
      ],
    };
    let res = await postSessions(feed);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.json.ok, true);
    assert.strictEqual(res.json.accepted, 3);
    assert.strictEqual(res.json.feeds, 1);

    // bridge state reflects the merged snapshot immediately
    let st = (await httpGet('/api/bridge/state?token=' + tok)).json;
    assert.strictEqual(st.alive, true);
    assert.strictEqual(st.feeds.length, 1);
    assert.strictEqual(st.feeds[0].feedId, 'feed:test:1');
    assert.strictEqual(st.orchestrator.sessionID, 'ses_orch');
    assert.strictEqual(st.orchestrator.context.remaining, 148000);
    assert.strictEqual(st.orchestrator.context.level, 'ok');
    assert.strictEqual(st.sessions.length, 3);

    // snapshot pushed to the sidebar webview carries orchestrator, sections and bridge info
    const snap = await waitFor(() => {
      for (let i = providerMsgs.length - 1; i >= 0; i--) {
        const m = providerMsgs[i];
        if (m && m.type === 'state' && m.state && m.state.orchestrator) return m.state;
      }
      return null;
    }, 'state push with orchestrator');
    assert.strictEqual(snap.orchestrator.sessionID, 'ses_orch');
    assert.strictEqual(snap.orchestrator.title, 'Ship the auth fix');
    assert.strictEqual(snap.orchestrator.context.remaining, 148000);
    assert.strictEqual(snap.bridge.alive, true);
    assert.strictEqual(snap.bridge.protocol, 2);
    assert.strictEqual(snap.bridge.feeds.length, 1);
    assert.strictEqual(snap.bridge.feeds[0].feedId, 'feed:test:1');
    assert.ok(snap.sections, 'snapshot must carry derived sections');
    assert.ok(snap.sections.artifacts.some((x) => x.path === 'src/auth.ts' && x.kind === 'artifact'));
    assert.ok(snap.sections.documents.some((x) => x.name === 'plan.md'));
    assert.ok(snap.sections.uploads.some((x) => x.name === 'diagram.png'));
    assert.deepStrictEqual(snap.sections.pullRequests.map((p) => p.url), ['https://github.com/acme/repo/pull/42']);
    assert.ok(snap.sections.links.some((l) => l.url === 'https://opencode.ai/docs'));
    assert.strictEqual(snap.sections.skills[0].name, 'frontend-design');
    assert.strictEqual(snap.sections.questions[0].text, 'OAuth or magic link?');
    assert.ok(snap.sections.subagents.some((s) => s.kind === 'session' && s.sessionID === 'ses_child' && s.state === 'done'));
    assert.ok(snap.sections.backgroundTasks.some((b) => b.sessionID === 'ses_bg' && b.state === 'active'));

    // git status feeds the Modified Files section (README.md modified + notes.md untracked)
    const gitState = await waitFor(() => {
      const s = snap && mgr.getSnapshot();
      return s.git && s.git.files && s.git.files.length >= 2 ? s.git : null;
    }, 'git status refresh after bridge feed');
    assert.strictEqual(sessionsLib.normDir(gitState.dir), sessionsLib.normDir(repoDir));
    const byPath = Object.fromEntries(gitState.files.map((f) => [f.path.replace(/\\/g, '/'), f.status]));
    assert.strictEqual(byPath['README.md'], 'M');
    assert.strictEqual(byPath['notes.md'], '??');

    // A second feed replaces its own snapshot without dropping the first feed.
    res = await postSessions({
      feedId: 'feed:test:2',
      protocol: 2,
      directory: projectDir,
      pid: process.pid + 1,
      sessions: [{ sessionID: 'ses_other', title: 'Other project', directory: projectDir, status: 'idle', updatedAt: now - 9000 }],
    });
    assert.strictEqual(res.json.feeds, 2);
    st = (await httpGet('/api/bridge/state?token=' + tok)).json;
    assert.strictEqual(st.feeds.length, 2);
    assert.strictEqual(st.sessions.length, 4);
    assert.strictEqual(st.orchestrator.sessionID, 'ses_orch', 'busy workspace session stays orchestrator');
    // Replacing feed:test:1 updates its sessions (and removes sessions no longer reported by that feed).
    res = await postSessions({
      feedId: 'feed:test:1',
      protocol: 2,
      directory: repoDir,
      pid: process.pid,
      sessions: [
        {
          sessionID: 'ses_orch',
          title: 'Ship the auth fix',
          directory: repoDir,
          status: 'idle',
          context: { used: 175000, limit: 200000, reserve: 30000, trigger: 170000, steps: 9 },
          updatedAt: now + 10,
        },
      ],
    });
    assert.strictEqual(res.json.accepted, 1);
    st = (await httpGet('/api/bridge/state?token=' + tok)).json;
    assert.strictEqual(st.sessions.length, 2, 'feed replacement must drop sessions removed by that feed');
    assert.strictEqual(st.orchestrator.sessionID, 'ses_orch', 'orchestrator is sticky');
    assert.strictEqual(st.orchestrator.context.level, 'crit');
    assert.strictEqual(st.orchestrator.context.remaining, 25000);
    assert.strictEqual(st.orchestrator.context.remainingToTrigger, 0);

    // Status bar shows the remaining-tokens countdown for the orchestrator.
    mgr.updateStatusBar();
    assert.match(String(mgr.statusBar.text || ''), /25k left/);

    // Per-project scope (?dir= from the OpenCode TUI): every project gets its own deck.
    {
      const freshDir = path.join(tmpRoot, 'fresh-project');
      fs.mkdirSync(freshDir, { recursive: true });
      const getJson = async (pathname) => (await httpGet(pathname, { headers: { 'x-agent-deck-token': tok } })).json;

      // A brand-new project starts with an empty deck (no sessions borrowed from other projects).
      let scoped = await getJson('/api/bridge/state?dir=' + encodeURIComponent(freshDir));
      assert.strictEqual(scoped.sessions.length, 0, 'new project must not see other projects\u2019 sessions');
      assert.strictEqual(scoped.orchestrator, null);
      let scopedSb = await getJson('/api/bridge/sidebar?dir=' + encodeURIComponent(freshDir));
      assert.strictEqual(scopedSb.hasContent, false);
      assert.strictEqual(scopedSb.orchestrator, null);
      assert.deepStrictEqual(scopedSb.agents, []);
      assert.ok(
        scopedSb.folders.some((f) => sessionsLib.normDir(f.path) === sessionsLib.normDir(freshDir)),
        'the TUI project folder must be offered in the New agent flow'
      );

      // Existing projects only see their own sessions, in both /state and /sidebar.
      scoped = await getJson('/api/bridge/state?dir=' + encodeURIComponent(projectDir));
      assert.deepStrictEqual(scoped.sessions.map((s) => s.sessionID), ['ses_other']);
      assert.strictEqual(scoped.orchestrator.sessionID, 'ses_other');
      scoped = await getJson('/api/bridge/state?dir=' + encodeURIComponent(repoDir));
      assert.deepStrictEqual(scoped.sessions.map((s) => s.sessionID), ['ses_orch']);
      assert.strictEqual(scoped.orchestrator.sessionID, 'ses_orch');
      scopedSb = await getJson('/api/bridge/sidebar?dir=' + encodeURIComponent(projectDir));
      assert.strictEqual(scopedSb.hasContent, true);
      assert.strictEqual(scopedSb.orchestrator.sessionID, 'ses_other');
      assert.strictEqual(scopedSb.git.dir, '', 'git status of another project is hidden in this scope');

      // Orchestrator per scope: the session that actually ran a swarm wins, then stays sticky.
      const swarmDir = path.join(tmpRoot, 'swarm-project');
      fs.mkdirSync(swarmDir, { recursive: true });
      const swarmScope = 'dir=' + encodeURIComponent(swarmDir);
      const swarmFeed = (sessions) => ({
        feedId: 'feed:test:scope',
        protocol: 2,
        directory: swarmDir,
        pid: process.pid + 2,
        at: Date.now(),
        sessions: sessions.map((s) => ({ directory: swarmDir, status: 'idle', ...s })),
      });
      await postSessions(swarmFeed([{ sessionID: 'ses_a', title: 'A', updatedAt: now - 100 }, { sessionID: 'ses_b', title: 'B', updatedAt: now }]));
      scoped = await getJson('/api/bridge/state?' + swarmScope);
      assert.deepStrictEqual(scoped.sessions.map((s) => s.sessionID).sort(), ['ses_a', 'ses_b']);
      assert.strictEqual(scoped.orchestrator.sessionID, 'ses_b', 'newest session picked first');
      await postSessions(swarmFeed([{ sessionID: 'ses_a', title: 'A', usedSwarm: true, updatedAt: now - 5000 }, { sessionID: 'ses_b', title: 'B', updatedAt: now }]));
      scoped = await getJson('/api/bridge/state?' + swarmScope);
      assert.strictEqual(scoped.orchestrator.sessionID, 'ses_a', 'a session that ran a swarm becomes orchestrator');
      await postSessions(swarmFeed([{ sessionID: 'ses_a', title: 'A', usedSwarm: true, updatedAt: now - 5000 }, { sessionID: 'ses_b', title: 'B', status: 'busy', updatedAt: now + 100 }]));
      scoped = await getJson('/api/bridge/state?' + swarmScope);
      assert.strictEqual(scoped.orchestrator.sessionID, 'ses_a', 'swarm orchestrator stays sticky while other sessions are busy');
      await postSessions(swarmFeed([{ sessionID: 'ses_b', title: 'B', updatedAt: now + 200 }]));
      scoped = await getJson('/api/bridge/state?' + swarmScope);
      assert.strictEqual(scoped.orchestrator.sessionID, 'ses_b', 'sticky orchestrator falls back when its session is gone');
      // This scope's sessions stay out of the VS Code workspace snapshot (different project folder).
      assert.ok(!mgr.getSnapshot().sessions.some((s) => s.sessionID === 'ses_a' || s.sessionID === 'ses_b'));
    }

    // openFile opens workspace-relative files and rejects missing/escaping paths with a toast.
    const beforeDocs = shownDocs.length;
    await mgr.onMessage({ type: 'openFile', path: 'notes.md', base: repoDir });
    assert.strictEqual(shownDocs.length, beforeDocs + 1);
    assert.strictEqual(shownDocs[shownDocs.length - 1].fsPath, path.join(repoDir, 'notes.md'));
    assert.deepStrictEqual(shownDocOptions[shownDocOptions.length - 1], { preview: true, viewColumn: -2 }, 'files open beside the active editor');
    await mgr.onMessage({ type: 'openFile', path: 'does-not-exist.md', base: repoDir });
    assert.strictEqual(shownDocs.length, beforeDocs + 1, 'missing files must not open');
    assert.ok(providerMsgs.some((m) => m && m.type === 'toast' && m.kind === 'error' && /File not found/.test(m.message)));

    // openExternal only allows http(s) links.
    const beforeExt = openExternalCalls.length;
    await mgr.onMessage({ type: 'openExternal', url: 'javascript:alert(1)' });
    await mgr.onMessage({ type: 'openExternal', url: 'https://github.com/acme/repo/pull/42' });
    assert.strictEqual(openExternalCalls.length, beforeExt + 1);
    assert.strictEqual(openExternalCalls[openExternalCalls.length - 1].toString(), 'https://github.com/acme/repo/pull/42');

    // ---------------- 1c. Bridge routes used by the OpenCode TUI sidebar (plugin tui.tsx)
    {
      const unauth = await httpGet('/api/bridge/sidebar');
      assert.strictEqual(unauth.status, 403, 'bridge sidebar route requires the token');
      const sbRes = await httpGet('/api/bridge/sidebar', { headers: { 'x-agent-deck-token': tok } });
      assert.strictEqual(sbRes.status, 200);
      const sb = sbRes.json;
      assert.strictEqual(sb.ok, true);
      assert.strictEqual(sb.protocol, 2);
      assert.strictEqual(sb.alive, true);
      assert.strictEqual(sb.hasContent, true);
      assert.strictEqual(sb.orchestrator.sessionID, 'ses_orch');
      assert.strictEqual(sb.orchestrator.title, 'Ship the auth fix');
      assert.ok(sb.sections && typeof sb.sections === 'object');
      for (const key of ['artifacts', 'documents', 'uploads', 'links', 'pullRequests', 'skills', 'questions', 'goals', 'subagents', 'backgroundTasks']) {
        assert.ok(Array.isArray(sb.sections[key]), 'sidebar sections.' + key + ' must be an array');
      }
      assert.ok(Array.isArray(sb.agents));
      assert.ok(sb.modifiedFiles.some((f) => f.path === 'README.md' && f.status === 'M' && f.name === 'README.md' && typeof f.base === 'string'));
      assert.ok(Array.isArray(sb.presets) && sb.presets.length >= 8 && sb.presets[0].id && sb.presets[0].label);
      assert.ok(Array.isArray(sb.folders) && sb.folders.some((f) => sessionsLib.normDir(f.path) === sessionsLib.normDir(repoDir)));
      assert.ok(sb.config && typeof sb.config.isolateByDefault === 'boolean' && typeof sb.config.maxParallel === 'number');
      assert.strictEqual((await httpGet('/api/bridge/log?id=missing&token=' + tok)).status, 404);

      // POST /api/bridge/open — file beside the editor, URL in browser, invalid input rejected.
      const postOpen = async (body) => {
        const r = await fetch(baseUrl + '/api/bridge/open', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-agent-deck-token': tok },
          body: JSON.stringify(body),
        });
        return { status: r.status, json: await r.json() };
      };
      const beforeOpenDocs = shownDocs.length;
      const openDoc = await postOpen({ path: 'notes.md', base: repoDir });
      assert.strictEqual(openDoc.status, 200);
      assert.strictEqual(openDoc.json.ok, true);
      assert.strictEqual(openDoc.json.path, path.join(repoDir, 'notes.md'));
      assert.strictEqual(shownDocs.length, beforeOpenDocs + 1);
      assert.deepStrictEqual(shownDocOptions[shownDocOptions.length - 1], { preview: true, viewColumn: -2 });
      const openMissing = await postOpen({ path: 'nope.md', base: repoDir });
      assert.strictEqual(openMissing.json.ok, false);
      assert.match(openMissing.json.error, /File not found/);
      assert.strictEqual(shownDocs.length, beforeOpenDocs + 1);
      const beforeOpenExt = openExternalCalls.length;
      const openBadUrl = await postOpen({ url: 'javascript:alert(1)' });
      assert.strictEqual(openBadUrl.json.ok, false);
      assert.strictEqual(openExternalCalls.length, beforeOpenExt);
      const openUrl = await postOpen({ url: 'https://opencode.ai/docs' });
      assert.strictEqual(openUrl.json.ok, true);
      assert.strictEqual(openExternalCalls.length, beforeOpenExt + 1);
      assert.strictEqual(openExternalCalls[openExternalCalls.length - 1].toString(), 'https://opencode.ai/docs');
      const openEmpty = await postOpen({});
      assert.strictEqual(openEmpty.json.ok, false);
    }

    console.log('  ok  bridge session feed → orchestrator, token countdown, sections, git, openFile/openExternal');
    console.log('  ok  bridge TUI routes → sidebar snapshot, log, open file beside editor / URL');
  }

  // ---------------- 2. SSE stream
  sse = openSSE();
  await waitFor(() => sse.text.includes('event: state') && sse.text.includes('"presets"'), 'initial SSE state');
  assert.strictEqual(sse.status, 200);
  {
    const blocks = parseAgentEventBlocks(sse.text);
    assert.ok(blocks.some((b) => b.event === 'state' && Array.isArray(b.data.state.agents)));
  }
  console.log('  ok  SSE connects and sends initial state snapshot');

  // ---------------- 3. root agent timeline + diff + sidebar messages
  {
    const task = 'WRITE WEB FAILTOOL root task';
    await action({
      type: 'spawnAgent',
      payload: { role: 'feature', task, folder: repoDir, isolate: false, title: 'root-write' },
    });
    const agent = await waitFor(() => mgr.agents.find((a) => a.title === 'root-write'), 'root-write agent');
    await waitFor(() => agent.status === 'done', 'root-write done');
    {
      // Agents are scoped by folder too: an agent in git-project is not listed for plain-project.
      const otherScope = mgr.getSnapshot(projectDir);
      assert.ok(!otherScope.agents.some((a) => a.id === agent.id), 'other project\u2019s agents are hidden');
      assert.ok(mgr.getSnapshot(repoDir).agents.some((a) => a.id === agent.id), 'own project lists the agent');
    }
    assert.strictEqual(agent.error, null);
    assert.strictEqual(agent.exitCode, 0);
    assert.match(agent.sessionID || '', /^ses_fake_/);
    assert.strictEqual(agent.turns, 1);
    assert.deepStrictEqual(agent.tokens, { input: 1200, output: 300, reasoning: 40, cacheRead: 800 });
    assert.ok(Math.abs(agent.cost - 0.0123) < 1e-9, 'cost not accumulated: ' + agent.cost);

    // GET /api/bridge/log — log tail for the OpenCode TUI log dialog.
    {
      const logRes = await httpGet('/api/bridge/log?id=' + encodeURIComponent(agent.id) + '&token=' + serverInfo.token);
      assert.strictEqual(logRes.status, 200);
      assert.strictEqual(logRes.json.ok, true);
      assert.strictEqual(logRes.json.id, agent.id);
      assert.strictEqual(logRes.json.title, 'root-write');
      assert.strictEqual(logRes.json.truncated, false);
      assert.ok(logRes.json.log.length > 0, 'agent log must not be empty');
      assert.strictEqual((await httpGet('/api/bridge/log?id=' + encodeURIComponent(agent.id))).status, 403);
    }

    const d = (await httpGet('/api/agent?id=' + agent.id + '&token=' + serverInfo.token)).json;
    assert.strictEqual(d.id, agent.id);
    assert.strictEqual(d.title, 'root-write');
    assert.strictEqual(d.parentId, null);
    assert.strictEqual(d.depth, 1 - 1);
    assert.strictEqual(d.queuedCount, 0);
    assert.strictEqual(d.childrenCount, 0);
    assert.ok(Array.isArray(d.queuedMessages) && d.queuedMessages.length === 0);
    assert.ok(Array.isArray(d.children) && d.children.length === 0);
    const kinds = d.events.map((e) => e.kind);
    assert.strictEqual(kinds[0], 'user');
    assert.strictEqual(d.events[0].text, task);
    assert.strictEqual(kinds[1], 'notice');
    assert.ok(kinds.includes('tool') && kinds.includes('text') && kinds.includes('step'));
    assert.ok(d.events.every((e) => typeof e.ts === 'number' && e.ts > 0), 'every event needs ts');

    const tools = d.events.filter((e) => e.kind === 'tool');
    const shell = tools.find((t) => t.tool === 'shell');
    assert.ok(shell, 'missing shell tool event');
    assert.strictEqual(shell.detail, 'echo fake-ok');
    assert.strictEqual(shell.status, 'completed');
    assert.strictEqual(shell.exitCode, 0);
    assert.strictEqual(shell.durationMs, 203);
    assert.strictEqual(shell.input, '{"command":"echo fake-ok"}');
    assert.match(shell.output, /fake-ok/);
    assert.ok(shell.id && shell.id.startsWith('call_fake_shell_'));
    const web = tools.find((t) => t.tool === 'webfetch');
    assert.ok(web, 'missing webfetch tool event');
    assert.strictEqual(web.detail, 'https://example.com');
    assert.match(web.output, /Example Domain/);
    assert.strictEqual(web.durationMs, 350);
    const bad = tools.find((t) => t.exitCode === 3);
    assert.ok(bad, 'missing failing-exit tool event');
    assert.strictEqual(bad.status, 'completed');
    assert.strictEqual(bad.exitCode, 3);

    const textEv = d.events.find((e) => e.kind === 'text');
    assert.match(textEv.text, /Fake reply for: You are the Feature Builder/);
    assert.match(textEv.text, /<script>window\.__pwned = 1;<\/script>/, 'raw text is stored; the UI must escape it');
    const stepEv = d.events.find((e) => e.kind === 'step');
    assert.strictEqual(stepEv.tokens.input, 1200);
    assert.strictEqual(stepEv.tokens.cache.read, 800);
    assert.strictEqual(stepEv.cost, 0.0123);

    // Persisted timeline survives a cold cache (reload / reopen).
    const onDisk = mgr.readEventsFromDisk(agent.id);
    assert.strictEqual(onDisk.length, d.events.length);
    const lines = fs.readFileSync(mgr.eventsPath(agent.id), 'utf8').trim().split(/\r?\n/);
    assert.strictEqual(lines.length, d.events.length);
    mgr.eventCache.clear();
    const d2 = (await httpGet('/api/agent?id=' + agent.id + '&token=' + serverInfo.token)).json;
    assert.strictEqual(d2.events.length, d.events.length);
    assert.deepStrictEqual(d2.events.map((e) => e.kind), kinds);

    // provider (sidebar) received state + log messages too
    assert.ok(providerMsgs.some((m) => m.type === 'state' && Array.isArray(m.state.agents)));

    // Diff: tracked modification + synthetic untracked file.
    const diff = (await httpGet('/api/diff?id=' + agent.id + '&token=' + serverInfo.token)).json;
    assert.strictEqual(diff.isGit, true);
    assert.strictEqual(norm(diff.dir), norm(repoDir));
    assert.strictEqual(diff.truncated, false);
    assert.match(diff.diff, /\+agent edit line/);
    assert.match(diff.diff, /\+fresh note from the agent/);
    assert.ok(diff.files.some((f) => f.path === 'agent-note.txt' && f.status === '??'), 'untracked file missing: ' + JSON.stringify(diff.files));
    assert.ok(diff.files.some((f) => f.path === 'README.md' && f.status === 'M'), 'modified file missing: ' + JSON.stringify(diff.files));

    // SSE delivered live events
    await waitFor(() => sse.text.includes('"webfetch"') && sse.text.includes('event: agentEvent'), 'SSE agentEvent');
    assert.match(sse.text, /event: agentEvent\ndata: \{"agentId":"/);
    console.log('  ok  timeline events, tokens, persisted reload and git diff (root)');

    // Non-git folder diff
    await action({ type: 'spawnAgent', payload: { role: 'docs', task: 'PLAIN quick', folder: projectDir, isolate: false, title: 'plain-quick' } });
    const plain = await waitFor(() => mgr.agents.find((a) => a.title === 'plain-quick'), 'plain-quick');
    await waitFor(() => plain.status === 'done', 'plain-quick done');
    const pd = (await httpGet('/api/diff?id=' + plain.id + '&token=' + serverInfo.token)).json;
    assert.strictEqual(pd.isGit, false);
    assert.ok(pd.error);
  }

  // ---------------- 4. browseFolder + toast over SSE
  {
    dialogQueue.push([{ fsPath: browsedDir }]);
    const a = await action({ type: 'browseFolder' });
    assert.strictEqual(a.status, 200);
    await waitFor(() => sse.text.includes('event: folderPicked') && sse.text.includes('browsed-folder'), 'folderPicked SSE');
    const snap = mgr.getSnapshot();
    assert.ok(snap.folders.some((f) => f.path === browsedDir && f.name === 'browsed-folder' && f.isGit === false));
    assert.ok(
      providerMsgs.some((m) => m.type === 'folderPicked' && m.folder && m.folder.path === browsedDir),
      'sidebar provider must also receive folderPicked'
    );
    mgr.toast('info', 'hello-sse');
    await waitFor(() => sse.text.includes('event: toast') && sse.text.includes('hello-sse'), 'toast SSE');
    assert.ok(providerMsgs.some((m) => m.type === 'toast' && m.message === 'hello-sse'));
    console.log('  ok  browseFolder round-trip + toast broadcast over SSE and sidebar bridge');
  }

  // ---------------- 5. worktree isolation + diff against stored base
  {
    await action({
      type: 'spawnAgent',
      payload: { role: 'research', task: 'WRITE worktree-edit', folder: repoDir, isolate: true, title: 'root-worktree' },
    });
    const wtAgent = await waitFor(() => mgr.agents.find((a) => a.title === 'root-worktree'), 'root-worktree');
    await waitFor(() => wtAgent.status === 'done', 'root-worktree done');
    assert.ok(wtAgent.worktree && wtAgent.worktree.path && wtAgent.worktree.branch);
    assert.strictEqual(wtAgent.worktree.base, repoHead, 'worktree.base must be the HEAD commit it branched from');
    assert.strictEqual(wtAgent.isolate, true);
    assert.ok(fs.existsSync(path.join(wtAgent.worktree.path, 'README.md')));
    // The agent's edits happened inside the worktree, not the operator's repo.
    assert.ok(!fs.existsSync(path.join(repoDir, 'agent-note.txt')) || fs.readFileSync(path.join(repoDir, 'agent-note.txt'), 'utf8').includes('fresh note'));
    assert.match(fs.readFileSync(path.join(wtAgent.worktree.path, 'README.md'), 'utf8'), /agent edit line/);
    assert.ok(wtAgent.worktree.branch.startsWith('agent/root-worktree-'));

    const diff = (await httpGet('/api/diff?id=' + wtAgent.id + '&token=' + serverInfo.token)).json;
    assert.strictEqual(diff.isGit, true);
    assert.strictEqual(norm(diff.dir), norm(wtAgent.worktree.path));
    assert.match(diff.diff, /\+agent edit line/);
    assert.match(diff.diff, /\+fresh note from the agent/);

    // Even after the agent commits inside its worktree, the diff against base still shows the work.
    git(['add', '-A'], wtAgent.worktree.path);
    git(['commit', '-q', '-m', 'agent work'], wtAgent.worktree.path);
    const diff2 = (await httpGet('/api/diff?id=' + wtAgent.id + '&token=' + serverInfo.token)).json;
    assert.match(diff2.diff, /\+agent edit line/, 'diff after commit should use worktree.base, not HEAD');
    assert.match(diff2.diff, /\+fresh note from the agent/);

    const branches = git(['branch', '--list', 'agent/*'], repoDir);
    assert.ok(branches.includes(wtAgent.worktree.branch));
    mgr.openWorktree(wtAgent.id); // mocked command is a no-op but must not throw
    console.log('  ok  worktree isolation + diff against stored base (even after agent commits)');
  }

  // ---------------- 6. queued chat: FIFO auto follow-up + cancel queued message
  {
    await action({
      type: 'spawnAgent',
      payload: { role: 'feature', task: 'SLOW SLOW_MS=900 first turn', folder: projectDir, isolate: false, title: 'queue-chat' },
    });
    const a = await waitFor(() => mgr.agents.find((x) => x.title === 'queue-chat'), 'queue-chat');
    await waitFor(() => a.status === 'running', 'queue-chat running');
    await action({
      type: 'spawnAgent',
      payload: { role: 'docs', task: 'SLOW SLOW_MS=300 second agent', folder: projectDir, isolate: false, title: 'queue-next' },
    });
    const b = await waitFor(() => mgr.agents.find((x) => x.title === 'queue-next'), 'queue-next');
    assert.strictEqual(b.status, 'queued');

    for (const text of ['Queued message one', 'Queued message two', 'Queued message three']) {
      const r = await action({ type: 'sendMessage', id: a.id, text });
      assert.strictEqual(r.status, 200);
    }
    let detail = await waitFor(async () => {
      const dd = (await httpGet('/api/agent?id=' + a.id + '&token=' + serverInfo.token)).json;
      return dd.queuedMessages.length === 3 ? dd : null;
    }, '3 queued messages');
    assert.strictEqual(detail.queuedCount, 3);
    assert.deepStrictEqual(detail.queuedMessages.map((m) => m.text), ['Queued message one', 'Queued message two', 'Queued message three']);
    assert.ok(detail.queuedMessages.every((m) => m.id && typeof m.at === 'number'));
    const snapMid = mgr.getSnapshot();
    assert.strictEqual(snapMid.agents.find((x) => x.id === a.id).queuedCount, 3);

    await action({ type: 'cancelQueuedMessage', id: a.id, messageId: detail.queuedMessages[1].id });
    await waitFor(() => (mgr.agents.find((x) => x.id === a.id).queuedMessages || []).length === 2, 'queued message cancelled');

    // First turn ends -> status briefly queued for the auto follow-up -> runs M1 -> runs M3 -> done.
    await waitFor(() => a.status === 'queued' || a.turns >= 2, 'auto follow-up queued', 8000);
    await waitFor(() => a.status === 'done' && a.turns === 3, 'queue-chat all 3 turns done', 15000);
    assert.strictEqual(a.error, null);
    assert.strictEqual((a.queuedMessages || []).length, 0);
    assert.strictEqual(a.tokens.input, 1200 + 500 + 500);
    assert.ok(Math.abs(a.cost - (0.0123 + 0.002 + 0.002)) < 1e-9);

    detail = (await httpGet('/api/agent?id=' + a.id + '&token=' + serverInfo.token)).json;
    const userTexts = eventTexts(detail, 'user');
    assert.deepStrictEqual(userTexts, ['SLOW SLOW_MS=900 first turn', 'Queued message one', 'Queued message three']);
    assert.strictEqual(detail.turns, 3);
    assert.ok(!detail.events.some((e) => e.kind === 'user' && /Queued message two/.test(e.text || '')));

    // Same session resumed for each follow-up, in FIFO order.
    const log = invocations();
    const puts = log.filter((l) => l.startsWith('FOLLOWUP') && /Queued message/.test(l));
    assert.strictEqual(puts.length, 2, 'expected exactly 2 follow-up invocations, got: ' + JSON.stringify(puts));
    assert.match(puts[0], /op=Queued message one$/);
    assert.match(puts[1], /op=Queued message three$/);
    assert.match(puts[0], new RegExp('session=' + a.sessionID));
    assert.match(puts[1], new RegExp('session=' + a.sessionID));

    // The second agent waited until all turns of the first agent finished.
    await waitFor(() => b.status === 'done', 'queue-next done', 10000);
    assert.ok(b.startedAt >= a.endedAt - 50, `queue-next started (${b.startedAt}) before queue-chat finished (${a.endedAt})`);

    // Terminal agent rejects new messages with an explanatory toast.
    const before = providerMsgs.length;
    assert.strictEqual(mgr.sendMessage(a.id, 'too late'), false);
    assert.ok(
      providerMsgs.slice(before).some((m) => m.type === 'toast' && m.kind === 'error' && /finished its duty/i.test(m.message)),
      'missing terminal toast'
    );
    assert.ok(providerMsgs.slice(before).some((m) => m.type === 'toast' && m.kind === 'error'));
    await waitFor(() => sse.text.includes('finished its duty'), 'terminal toast over SSE');
    console.log('  ok  queued chat auto follow-up FIFO (M1, M3), cancel M2, same session, queue slot held');
  }

  // ---------------- 7. failure drops queued messages
  {
    await action({
      type: 'spawnAgent',
      payload: { role: 'feature', task: 'SLOW_MS=500 FAILNOW broken turn', folder: projectDir, isolate: false, title: 'fail-drop' },
    });
    const f = await waitFor(() => mgr.agents.find((x) => x.title === 'fail-drop'), 'fail-drop');
    await waitFor(() => f.status === 'running', 'fail-drop running');
    mgr.sendMessage(f.id, 'will be dropped 1');
    mgr.sendMessage(f.id, 'will be dropped 2');
    await waitFor(() => f.queuedMessages.length === 2, 'fail-drop queued');
    await waitFor(() => f.status === 'failed', 'fail-drop failed');
    assert.strictEqual(f.error, 'fake task failed on purpose');
    assert.strictEqual(f.exitCode, 2);
    assert.strictEqual(f.queuedMessages.length, 0);
    const d = (await httpGet('/api/agent?id=' + f.id + '&token=' + serverInfo.token)).json;
    assert.strictEqual(d.queuedCount, 0);
    assert.strictEqual(d.queuedMessages.length, 0);
    const notices = d.events.filter((e) => e.kind === 'notice');
    assert.ok(notices.some((n) => n.tone === 'warn' && /2 queued messages dropped/.test(n.text)), 'missing dropped notice: ' + JSON.stringify(notices));
    assert.ok(d.events.some((e) => e.kind === 'error' && /fake task failed on purpose/.test(e.text)));
    assert.deepStrictEqual(eventTexts(d, 'user'), ['SLOW_MS=500 FAILNOW broken turn'], 'dropped messages must never become user events');
    const log = mgr.readLog(f.id);
    assert.match(log, /Dropped 2 queued message/);
    assert.match(log, /■|❌/);
    console.log('  ok  failed turn drops queued messages with notice, error kept, no user events');
  }

  // ---------------- 8. failed follow-up drops remaining queued messages
  {
    await action({
      type: 'spawnAgent',
      payload: { role: 'feature', task: 'SLOW_MS=400 base turn', folder: projectDir, isolate: false, title: 'followup-fail' },
    });
    const g = await waitFor(() => mgr.agents.find((x) => x.title === 'followup-fail'), 'followup-fail');
    await waitFor(() => g.status === 'running', 'followup-fail running');
    mgr.sendMessage(g.id, 'FOLLOWUP_FAIL please');
    mgr.sendMessage(g.id, 'never sent');
    await waitFor(() => g.status === 'failed', 'followup-fail failed', 15000);
    assert.strictEqual(g.turns, 2);
    assert.strictEqual(g.error, 'fake follow-up failed on purpose');
    assert.strictEqual(g.exitCode, 1);
    assert.strictEqual(g.queuedMessages.length, 0);
    const d = (await httpGet('/api/agent?id=' + g.id + '&token=' + serverInfo.token)).json;
    assert.strictEqual(d.queuedCount, 0);
    assert.deepStrictEqual(eventTexts(d, 'user'), ['SLOW_MS=400 base turn', 'FOLLOWUP_FAIL please']);
    assert.ok(d.events.some((e) => e.kind === 'notice' && e.tone === 'warn' && /1 queued message dropped/.test(e.text)));
    const log = invocations();
    assert.ok(!log.some((l) => l.startsWith('FOLLOWUP') && /never sent/.test(l)), 'dropped follow-up must not be invoked');
    console.log('  ok  failed follow-up turn drops remaining queued message with notice');
  }

  // ---------------- 9. stop kills the process tree and drops queued chat
  {
    await action({
      type: 'spawnAgent',
      payload: { role: 'feature', task: 'HOLD long job', folder: projectDir, isolate: false, title: 'stop-hold' },
    });
    const s = await waitFor(() => mgr.agents.find((x) => x.title === 'stop-hold'), 'stop-hold');
    await waitFor(() => s.status === 'running', 'stop-hold running');
    await waitFor(() => {
      try {
        return /HOLD pid=\d+ child=\d+/.test(fs.readFileSync(pidFile, 'utf8'));
      } catch (e) {
        return false;
      }
    }, 'fake HOLD pidfile');
    const holdLine = fs.readFileSync(pidFile, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).find((l) => l.startsWith('HOLD pid='));
    const m = /^HOLD pid=(\d+) child=(\d+)$/.exec(holdLine);
    assert.ok(m, 'bad pidfile line: ' + holdLine);
    const fakePid = Number(m[1]);
    const childPid = Number(m[2]);
    assert.ok(isAlive(fakePid), 'fake process should be alive before stop');
    assert.ok(isAlive(childPid), 'fake child process should be alive before stop');

    await action({ type: 'sendMessage', id: s.id, text: 'queued before stop' });
    await waitFor(() => s.queuedMessages.length === 1, 'stop-hold queued message');

    await action({ type: 'stopAgent', id: s.id });
    await waitFor(() => s.status === 'stopped', 'stop-hold stopped', 8000);
    await waitFor(() => !isAlive(fakePid) && !isAlive(childPid), 'fake process tree killed', 8000).catch(() => {
      throw new Error(`process tree still alive: fake=${isAlive(fakePid)} child=${isAlive(childPid)}`);
    });
    assert.strictEqual(s.queuedMessages.length, 0);
    assert.ok(s.endedAt);
    const d = (await httpGet('/api/agent?id=' + s.id + '&token=' + serverInfo.token)).json;
    assert.strictEqual(d.queuedCount, 0);
    assert.strictEqual(d.status, 'stopped');
    assert.deepStrictEqual(eventTexts(d, 'user'), ['HOLD long job']);
    assert.ok(d.events.some((e) => e.kind === 'notice' && e.tone === 'warn' && /1 queued message dropped/.test(e.text)));
    assert.ok(!d.events.some((e) => e.kind === 'user' && /queued before stop/.test(e.text)));
    // The stop request marks the agent stopped immediately; the exit handler appends the
    // "Stopped by user" line once the killed process actually closes.
    await waitFor(() => /Stopped by user/.test(mgr.readLog(s.id)), 'stopped-by-user log line', 8000);
    const log = mgr.readLog(s.id);
    assert.match(log, /Stopped by user/);
    assert.match(log, /Dropped 1 queued message/);
    console.log('  ok  stop kills fake process tree, drops queued chat, status stopped');
  }

  // ---------------- 10. stop a queued agent (never starts) + queue moves on
  {
    await action({
      type: 'spawnAgent',
      payload: { role: 'feature', task: 'SLOW_MS=800 blocker', folder: projectDir, isolate: false, title: 'cancel-blocker' },
    });
    const c1 = await waitFor(() => mgr.agents.find((x) => x.title === 'cancel-blocker'), 'cancel-blocker');
    await waitFor(() => c1.status === 'running', 'cancel-blocker running');
    await action({
      type: 'spawnAgent',
      payload: { role: 'docs', task: 'SLOW_MS=100 victim', folder: projectDir, isolate: false, title: 'cancel-target' },
    });
    const c2 = await waitFor(() => mgr.agents.find((x) => x.title === 'cancel-target'), 'cancel-target');
    assert.strictEqual(c2.status, 'queued');
    await action({ type: 'stopAgent', id: c2.id });
    await waitFor(() => c2.status === 'stopped', 'cancel-target stopped');
    assert.strictEqual(c2.turns, 0);
    assert.strictEqual(c2.startedAt, null);
    await waitFor(() => c1.status === 'done', 'cancel-blocker done');
    await sleep(250);
    assert.ok(!invocations().some((l) => /title=cancel-target\b/.test(l)), 'cancelled queued agent must never launch');
    const d = (await httpGet('/api/agent?id=' + c2.id + '&token=' + serverInfo.token)).json;
    assert.strictEqual(d.events.filter((e) => e.kind === 'tool' || e.kind === 'text').length, 0);

    await action({ type: 'spawnAgent', payload: { role: 'docs', task: 'after cancel', folder: projectDir, isolate: false, title: 'after-cancel' } });
    const c3 = await waitFor(() => mgr.agents.find((x) => x.title === 'after-cancel'), 'after-cancel');
    await waitFor(() => c3.status === 'done', 'after-cancel done');
    console.log('  ok  queued agent cancel never launches and frees the queue');
  }

  // ---------------- 11. subagents: hierarchy, folder/model inheritance, notices, depth, clone, delete
  {
    await action({
      type: 'spawnAgent',
      payload: { role: 'feature', task: 'SLOW_MS=500 parent work', folder: repoDir, isolate: true, model: 'fake/model-x', title: 'parent-sub' },
    });
    const parent = await waitFor(() => mgr.agents.find((x) => x.title === 'parent-sub'), 'parent-sub');
    await waitFor(() => parent.status === 'running' && parent.worktree && parent.worktree.path, 'parent-sub running in worktree');
    assert.ok(fs.existsSync(parent.worktree.path));

    // Spawn child while parent is still running (queued behind it); bogus folder/isolate must be ignored.
    await action({
      type: 'spawnAgent',
      payload: {
        role: 'tests',
        task: 'child work WRITE',
        folder: 'C:\\definitely\\not\\a\\folder',
        isolate: true,
        parentId: parent.id,
        title: 'child-sub',
      },
    });
    const child = await waitFor(() => mgr.agents.find((x) => x.title === 'child-sub'), 'child-sub');
    assert.strictEqual(child.parentId, parent.id);
    assert.strictEqual(child.depth, 1);
    assert.strictEqual(child.isolate, false);
    assert.strictEqual(child.worktree, null);
    assert.strictEqual(norm(child.folder), norm(parent.worktree.path));
    assert.strictEqual(child.folderName, parent.folderName);
    assert.strictEqual(child.model, 'fake/model-x', 'subagent inherits parent model');
    await waitFor(() => child.status === 'done', 'child-sub done', 20000);

    // Child ran inside the parent worktree.
    const childInv = invocations().filter((l) => /title=child-sub\b/.test(l));
    assert.strictEqual(childInv.length, 1);
    assert.ok(childInv[0].includes('cwd=') && norm(childInv[0].replace(/^.* cwd=/, '')) === norm(parent.worktree.path), 'child cwd wrong: ' + childInv[0]);
    assert.match(fs.readFileSync(path.join(parent.worktree.path, 'README.md'), 'utf8'), /agent edit/);

    // Parent notices (deploy + done), parent session untouched.
    await waitFor(async () => {
      const pd = (await httpGet('/api/agent?id=' + parent.id + '&token=' + serverInfo.token)).json;
      const ns = pd.events.filter((e) => e.kind === 'notice').map((e) => e.text);
      return ns.some((t) => /Subagent deployed: child-sub/.test(t)) && ns.some((t) => /Subagent done: child-sub/.test(t));
    }, 'parent subagent notices');
    assert.strictEqual(parent.turns, 1, 'parent session must be untouched by child');
    assert.strictEqual(parent.sessionID, child.sessionID === parent.sessionID ? null : parent.sessionID);
    const parentDetail = (await httpGet('/api/agent?id=' + parent.id + '&token=' + serverInfo.token)).json;
    assert.strictEqual(parentDetail.childrenCount, 1);
    assert.strictEqual(parentDetail.children.length, 1);
    assert.strictEqual(parentDetail.children[0].id, child.id);
    assert.strictEqual(parentDetail.children[0].status, 'done');
    assert.ok(parentDetail.children[0].glyph && parentDetail.children[0].color);
    assert.ok(!parentDetail.events.some((e) => e.kind === 'tool' && /child work/.test(e.input || '')), 'parent timeline must not get child events');

    // Grandchild (depth 2) inherits model + folder.
    mgr.spawnAgent({ role: 'research', task: 'grandchild work', parentId: child.id, title: 'grandchild-sub' });
    const grand = await waitFor(() => mgr.agents.find((x) => x.title === 'grandchild-sub'), 'grandchild-sub');
    assert.strictEqual(grand.depth, 2);
    assert.strictEqual(grand.parentId, child.id);
    assert.strictEqual(grand.model, 'fake/model-x');
    assert.strictEqual(norm(grand.folder), norm(parent.worktree.path));
    await waitFor(() => grand.status === 'done', 'grandchild-sub done');
    const childDetail = (await httpGet('/api/agent?id=' + child.id + '&token=' + serverInfo.token)).json;
    const childNotices = childDetail.events.filter((e) => e.kind === 'notice').map((e) => e.text);
    assert.ok(childNotices.some((t) => /Subagent deployed: grandchild-sub/.test(t)));
    assert.ok(childNotices.some((t) => /Subagent done: grandchild-sub/.test(t)));
    assert.strictEqual(childDetail.childrenCount, 1);

    // Depth limit: depth 3 rejected with toast; agent count unchanged.
    const countBefore = mgr.agents.length;
    const msgBefore = providerMsgs.length;
    mgr.spawnAgent({ role: 'docs', task: 'too deep', parentId: grand.id, title: 'great-grandchild' });
    assert.strictEqual(mgr.agents.length, countBefore, 'depth 3 must be rejected');
    assert.ok(!mgr.agents.find((a) => a.title === 'great-grandchild'));
    assert.ok(providerMsgs.slice(msgBefore).some((m) => m.type === 'toast' && m.kind === 'error' && /three levels deep/i.test(m.message)));
    mgr.spawnAgent({ role: 'docs', task: 'orphan', parentId: 'ag_missing', title: 'orphan' });
    assert.strictEqual(mgr.agents.length, countBefore);
    assert.ok(providerMsgs.slice(msgBefore).some((m) => m.type === 'toast' && m.kind === 'error' && /parent agent no longer exists/i.test(m.message)));

    // Clone a subagent: stays under its parent, keeps role/task/title/model and parent worktree folder.
    mgr.cloneAgent(child.id);
    const clone = await waitFor(() => mgr.agents.find((a) => a.title === 'child-sub' && a.id !== child.id), 'cloned child');
    assert.strictEqual(clone.parentId, parent.id);
    assert.strictEqual(clone.depth, 1);
    assert.strictEqual(clone.role, 'tests');
    assert.strictEqual(clone.task, 'child work WRITE');
    assert.strictEqual(clone.model, 'fake/model-x');
    assert.strictEqual(norm(clone.folder), norm(parent.worktree.path));
    await waitFor(() => clone.status === 'done', 'cloned child done', 20000);

    // Rerun a terminal root agent: fresh copy with same fields.
    mgr.cloneAgent(parent.id);
    const parent2 = await waitFor(() => mgr.agents.find((a) => a.title === 'parent-sub' && a.id !== parent.id), 'cloned parent');
    assert.strictEqual(parent2.role, parent.role);
    assert.strictEqual(parent2.task, parent.task);
    assert.strictEqual(parent2.parentId, null);
    assert.strictEqual(parent2.depth, 0);
    await waitFor(() => parent2.status === 'done', 'cloned parent done', 20000);

    // Delete refusal while any descendant is active.
    mgr.spawnAgent({ role: 'feature', task: 'HOLD active child', parentId: parent.id, title: 'child-active' });
    const active = await waitFor(() => mgr.agents.find((a) => a.title === 'child-active'), 'child-active');
    await waitFor(() => active.status === 'running', 'child-active running');
    const idsBefore = mgr.agents.length;
    const msgBefore2 = providerMsgs.length;
    mgr.deleteAgent(parent.id);
    assert.strictEqual(mgr.agents.length, idsBefore, 'delete must refuse while a descendant is active');
    assert.ok(providerMsgs.slice(msgBefore2).some((m) => m.type === 'toast' && m.kind === 'error' && /Stop every active agent in this subagent tree/i.test(m.message)));
    assert.ok(mgr.agents.some((a) => a.id === parent.id));

    mgr.stopAgent(active.id);
    await waitFor(() => active.status === 'stopped', 'child-active stopped');
    // Delete the whole subtree.
    const idsToDelete = [parent.id, child.id, grand.id, clone.id, active.id, parent2.id];
    // parent2 is a separate root (clone of a root) so it is NOT part of parent's subtree.
    const keepParent2 = parent2.id;
    mgr.deleteAgent(parent.id);
    for (const id of [parent.id, child.id, grand.id, clone.id, active.id]) {
      assert.ok(!mgr.agents.some((a) => a.id === id), 'agent should be deleted: ' + id);
      assert.ok(!fs.existsSync(path.join(storageDir, 'logs', id + '.log')), 'log should be deleted: ' + id);
      assert.ok(!fs.existsSync(mgr.eventsPath(id)), 'events file should be deleted: ' + id);
      assert.ok(!fs.existsSync(path.join(storageDir, 'logs', id + '.jsonl')));
    }
    assert.ok(mgr.agents.some((a) => a.id === keepParent2), 'unrelated root must survive');
    assert.ok(fs.existsSync(parent.worktree.path), 'deleting agents must keep the worktree on disk');
    assert.ok(git(['branch', '--list', 'agent/*'], repoDir).includes(parent.worktree.branch), 'deleting agents must keep the branch');
    assert.ok(!fs.existsSync(mgr.eventsPath(parent.id)));
    console.log('  ok  subagents: nesting, effective worktree folder, model inherit, notices, depth limit, clone, subtree delete');
  }

  // ---------------- 12. worktree diff after agent commits is done; interrupted-on-restart
  await sleep(150);
  if (sse) sse.ctrl.abort();
  await sleep(80);
  mgr.shutdown();

  {
    const stale = [
      {
        id: 'ag_stale_running',
        title: 'stale running',
        role: 'feature',
        task: 'x',
        folder: projectDir,
        folderName: 'plain-project',
        isolate: false,
        worktree: null,
        model: '',
        status: 'running',
        sessionID: 'ses_stale',
        createdAt: 1,
        startedAt: 2,
        endedAt: null,
        tokens: null,
        cost: null,
        error: null,
        exitCode: null,
        pid: 99999,
        turns: 1,
        parentId: null,
        depth: 0,
        queuedMessages: [{ id: 'm_1', text: 'unsent', at: 3 }],
      },
      {
        id: 'ag_stale_queued',
        title: 'stale queued',
        role: 'docs',
        task: 'y',
        folder: projectDir,
        folderName: 'plain-project',
        isolate: false,
        worktree: null,
        model: '',
        status: 'queued',
        sessionID: null,
        createdAt: 4,
        startedAt: null,
        endedAt: null,
        tokens: null,
        cost: null,
        error: null,
        exitCode: null,
        pid: null,
        turns: 0,
        parentId: null,
        depth: 0,
        queuedMessages: [{ id: 'm_2', text: 'unsent 2', at: 5 }],
      },
    ];
    const staleContext = {
      globalStorageUri: { fsPath: path.join(tmpRoot, 'storage2') },
      extensionUri: context.extensionUri,
      subscriptions: [],
      globalState: {
        get: (k, def) => (k === 'agentDeck.state.v1' ? JSON.parse(JSON.stringify(stale)) : def),
        update: () => Promise.resolve(),
      },
    };
    const mgr2 = new ext.AgentManager(staleContext);
    assert.strictEqual(mgr2.agents.length, 2);
    for (const a of mgr2.agents) {
      assert.strictEqual(a.status, 'interrupted');
      assert.deepStrictEqual(a.queuedMessages, []);
      assert.match(a.error, /VS Code was closed before this agent finished/);
      assert.ok(a.endedAt > 0);
    }
    const snap = mgr2.getSnapshot();
    assert.strictEqual(snap.agents.find((a) => a.id === 'ag_stale_running').queuedCount, 0);
    mgr2.shutdown();
    console.log('  ok  persisted running/queued agents become interrupted and queued chat is dropped');
  }

  console.log('\nINTEGRATION TEST PASSED');
}

main()
  .then(() => {
    /* success */
  })
  .catch((err) => {
    failed = true;
    console.error('\nINTEGRATION TEST FAILED:', err && err.stack ? err.stack : err);
  })
  .finally(async () => {
    try {
      if (sse) sse.ctrl.abort();
    } catch (e) {
      /* ignore */
    }
    await sleep(300);
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch (e) {
      /* ignore locks */
    }
    process.exit(failed ? 1 : 0);
  });
