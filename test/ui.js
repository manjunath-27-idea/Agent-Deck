'use strict';

/**
 * Headless-Chrome harness for the Agent Deck sidebar webview — the only Agent Deck UI.
 *
 * Boots the real AgentManager + AgentDeckProvider from extension.js against a mocked
 * `vscode` module, captures the exact HTML the provider hands to VS Code
 * (`AgentDeckProvider.html`), inlines the real media/style.css and media/main.js behind a
 * tiny `acquireVsCodeApi` shim (with a dark-theme variable set), and drives it through
 * Chrome DevTools Protocol. Snapshots come from the real manager after bridge-protocol
 * session feeds (`POST /api/bridge/sessions`) and real `git status` refreshes.
 *
 * Covers: idle screen, orchestrator header + token countdown (ok / warn / crit / estimated /
 * unknown), quick actions, grouped sections (Subagents ✓/○/✕ + See all, Background Tasks,
 * Goals, Artifacts, Modified Files, Documents, Links, Pull Requests, Side Questions, Skills
 * Used, Uploads), Customize Sections checklist + persisted visibility, swarm board drawer,
 * new-agent modal, agent log drawer, openFile / openExternal round-trips, warning banner,
 * hostile-string escaping, missing-orchestrator card, narrow sidebar widths, screenshots.
 *
 * Run: node test/ui.js
 * Screenshots are written to test/screenshots/sidebar-*.png for inspection.
 */

const assert = require('assert');
const Module = require('module');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { pathToFileURL } = require('url');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-ui-'));
process.env.AGENT_DECK_BRIDGE_FILE = path.join(tmpRoot, 'bridge.json');
const storageDir = path.join(tmpRoot, 'storage');
const plainDir = path.join(tmpRoot, 'plain-project');
const repoDir = path.join(tmpRoot, 'git-project');
for (const d of [storageDir, plainDir, repoDir]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(plainDir, 'notes.md'), '# plain project\n');

const chromePath = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
if (!fs.existsSync(chromePath)) {
  console.error('Chrome not found at ' + chromePath + ' (set CHROME_PATH).');
  process.exit(2);
}

const shotDir = path.join(__dirname, 'screenshots');
fs.mkdirSync(shotDir, { recursive: true });

// ----------------------------------------------------------- mock `vscode`

const disposables = [];
const disposable = () => ({ dispose() {} });
const listeners = {};
const memento = new Map();
const openExternalCalls = [];
const shownDocs = [];
const shownDocOptions = [];
const executedCommands = [];
const clipboardWrites = [];
const dialogQueue = [];

const configValues = {
  executable: process.execPath, // exists, so executableOk is true
  defaultModel: '',
  maxParallel: 2,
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
    file: (p) => ({ fsPath: p, scheme: 'file', toString: () => 'file://' + p }),
    parse: (u) => ({ toString: () => u, scheme: 'http' }),
    joinPath: (base, ...parts) => ({ fsPath: path.join(base.fsPath, ...parts), scheme: 'file' }),
  },
  env: {
    openExternal: (u) => {
      openExternalCalls.push(String(u && u.toString ? u.toString() : u));
      return Promise.resolve(true);
    },
    clipboard: {
      writeText: (t) => {
        clipboardWrites.push(String(t));
        return Promise.resolve();
      },
    },
  },
  workspace: {
    workspaceFolders: [
      { uri: { fsPath: plainDir }, name: 'plain-project' },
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
    executeCommand: (id, ...args) => {
      executedCommands.push({ id, args });
      return Promise.resolve(undefined);
    },
  },
};

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return vscodeMock;
  return originalLoad.call(this, request, parent, isMain);
};

const ext = require('../extension.js');
const sessionsLib = require('../lib/sessions');
const core = require('../lib/core');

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
    await sleep(40);
  }
  throw new Error('Timed out waiting for ' + label + (lastErr ? ' (' + lastErr.message + ')' : ''));
}

function git(args, cwd) {
  return cp.execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

const checks = [];
function ok(name, cond, detail) {
  if (arguments.length < 2) cond = true;
  if (!cond) throw new Error('CHECK FAILED: ' + name + (detail !== undefined ? ' — ' + detail : ''));
  checks.push(name);
  console.log('  ok  ' + name);
}

// ------------------------------------------------------------------ CDP

class CDP {
  constructor(url) {
    this.url = url;
    this.ws = new WebSocket(url);
    this.seq = 0;
    this.pending = new Map();
    this.pageErrors = [];
    this.consoleErrors = [];
  }

  connect() {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP websocket open timeout')), 10000);
      this.ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      this.ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('CDP websocket error'));
      });
      this.ws.addEventListener('message', (ev) => {
        let msg;
        try {
          msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
        } catch (e) {
          return;
        }
        if (msg.id) {
          const p = this.pending.get(msg.id);
          if (!p) return;
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else p.resolve(msg.result);
          return;
        }
        if (msg.method === 'Runtime.exceptionThrown') {
          const d = msg.params.exceptionDetails || {};
          const ex = d.exception || {};
          this.pageErrors.push(String(ex.description || d.text || 'exception'));
        } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
          this.consoleErrors.push((msg.params.args || []).map((a) => a.value || a.description || '').join(' '));
        } else if (msg.method === 'Log.entryAdded' && msg.params.entry && msg.params.entry.level === 'error') {
          this.consoleErrors.push(String(msg.params.entry.text || ''));
        }
      });
    });
  }

  send(method, params) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.ws.send(JSON.stringify({ id, method, params: params || {} }));
      } catch (e) {
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(
        'Page evaluate failed: ' + ((d.exception && d.exception.description) || d.text) + ' :: ' + expression.slice(0, 180)
      );
    }
    return r.result.value;
  }
}

let cdp = null;

async function waitPage(expr, label, timeoutMs) {
  const limit = timeoutMs || 8000;
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < limit) {
    try {
      last = await cdp.eval(expr);
      if (last) return last;
    } catch (e) {
      last = e.message;
    }
    await sleep(40);
  }
  throw new Error('Timed out waiting in page for ' + label + ' (last=' + JSON.stringify(last) + ')');
}

async function shot(name) {
  const r = await cdp.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(shotDir, name + '.png');
  fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
  return file;
}

async function setViewport(width, height) {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  await sleep(240);
}

async function pressKey(k) {
  const info = { Escape: { code: 'Escape', vk: 27 }, Enter: { code: 'Enter', vk: 13 } }[k] || { code: k, vk: 0 };
  const params = { key: k, code: info.code, windowsVirtualKeyCode: info.vk, nativeVirtualKeyCode: info.vk };
  await cdp.send('Input.dispatchKeyEvent', Object.assign({ type: 'keyDown' }, params));
  await cdp.send('Input.dispatchKeyEvent', Object.assign({ type: 'keyUp' }, params));
  await sleep(60);
}

// ------------------------------------------------------- page-side shortcuts

const js = (expr) => cdp.eval(expr);

function qText(sel) {
  return js(
    '(function(){var e=document.querySelector(' +
      JSON.stringify(sel) +
      ');return e?e.textContent.replace(/\\s+/g," ").trim():null;})()'
  );
}

const qCount = (sel) => js('document.querySelectorAll(' + JSON.stringify(sel) + ').length');
const qExists = (sel) => js('!!document.querySelector(' + JSON.stringify(sel) + ')');
const qClass = (sel) =>
  js('(function(){var e=document.querySelector(' + JSON.stringify(sel) + ');return e?String(e.className):null;})()');
const qAttr = (sel, name) =>
  js(
    '(function(){var e=document.querySelector(' +
      JSON.stringify(sel) +
      ');return e?e.getAttribute(' +
      JSON.stringify(name) +
      '):null;})()'
  );

async function clickSel(sel) {
  const clicked = await js(
    '(function(){var e=document.querySelector(' +
      JSON.stringify(sel) +
      ');if(!e)return false;e.click();return true;})()'
  );
  if (!clicked) throw new Error('Click target not found: ' + sel);
  await sleep(50);
}

async function setVal(sel, value) {
  const done = await js(
    '(function(){var e=document.querySelector(' +
      JSON.stringify(sel) +
      ');if(!e)return false;e.focus();e.value=' +
      JSON.stringify(value) +
      ';e.dispatchEvent(new Event("input",{bubbles:true}));return true;})()'
  );
  if (!done) throw new Error('Input not found: ' + sel);
  await sleep(30);
}

async function selectOption(sel, value) {
  const done = await js(
    '(function(){var e=document.querySelector(' +
      JSON.stringify(sel) +
      ');if(!e)return false;e.value=' +
      JSON.stringify(value) +
      ';e.dispatchEvent(new Event("change",{bubbles:true}));return true;})()'
  );
  if (!done) throw new Error('Select not found: ' + sel);
  await sleep(40);
}

// ------------------------------------------------- vscode <-> page transport

async function deliver(msg) {
  await js('window.__deliver(' + JSON.stringify(msg) + ')');
  await sleep(55);
}

async function takePosted() {
  return js('window.__takePosted()');
}

function findPosted(list, type) {
  return list.find((m) => m && m.type === type);
}

async function forwardPosted(list) {
  const msgs = list || (await takePosted());
  for (const m of msgs) {
    try {
      await viewReceiver(m);
    } catch (e) {
      /* manager reports its own errors */
    }
  }
  return msgs;
}

let mgr = null;
let provider = null;
let viewHtml = '';
let viewReceiver = null;
const viewMessages = [];
let serverInfo = null;
let baseUrl = '';
let chromeProc = null;

async function syncState() {
  const state = mgr.getSnapshot();
  await deliver({ type: 'state', state });
  return state;
}

function latestPushedState(pred) {
  for (let i = viewMessages.length - 1; i >= 0; i--) {
    const m = viewMessages[i];
    if (m && m.type === 'state' && m.state && (!pred || pred(m.state))) return m;
  }
  return null;
}

async function postFeed(sessions, feedId) {
  const res = await fetch(baseUrl + '/api/bridge/sessions?token=' + encodeURIComponent(serverInfo.token), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      feedId: feedId || 'feed:ui:1',
      protocol: 2,
      directory: repoDir,
      pid: process.pid,
      at: Date.now(),
      sessions,
    }),
  });
  const json = await res.json();
  assert.strictEqual(res.status, 200, 'bridge feed rejected: ' + JSON.stringify(json));
  return json;
}

/** Post a feed, wait for the extension to push a state matching `pred`, deliver that push to the page, return it. */
async function feedAndShow(sessions, pred, label, feedId) {
  const json = await postFeed(sessions, feedId);
  const pushed = await waitFor(() => latestPushedState(pred), label || 'state push');
  await deliver({ type: 'state', state: pushed.state });
  return { json, state: pushed.state };
}

// ------------------------------------------------------------ harness HTML

const THEME_VARS = `
:root {
  color-scheme: dark;
  --vscode-font-family: 'Segoe UI', 'Segoe UI Variable Text', system-ui, sans-serif;
  --vscode-font-size: 13px;
  --vscode-foreground: #cccccc;
  --vscode-descriptionForeground: #9d9d9d;
  --vscode-sideBar-background: #181818;
  --vscode-editor-background: #1f1f1f;
  --vscode-editor-foreground: #d4d4d4;
  --vscode-editorWidget-background: #202020;
  --vscode-input-background: #313131;
  --vscode-input-foreground: #cccccc;
  --vscode-input-border: #3c3c3c;
  --vscode-input-placeholderForeground: #989898;
  --vscode-button-background: #0078d4;
  --vscode-button-foreground: #ffffff;
  --vscode-button-hoverBackground: #026ec1;
  --vscode-button-secondaryBackground: #313131;
  --vscode-button-secondaryForeground: #cccccc;
  --vscode-button-secondaryHoverBackground: #3c3c3c;
  --vscode-widget-border: #2b2b2b;
  --vscode-textLink-foreground: #4daafc;
  --vscode-textCodeBlock-background: #2b2b2b;
  --vscode-focusBorder: #0078d4;
  --vscode-errorForeground: #f88070;
  --vscode-notifications-background: #252526;
  --vscode-notifications-foreground: #cccccc;
  --vscode-checkbox-background: #0078d4;
  --vscode-dropdown-background: #313131;
  --vscode-dropdown-foreground: #cccccc;
  --vscode-editor-font-family: Consolas, 'Cascadia Mono', monospace;
  --vscode-editor-font-size: 12px;
}
body { background: var(--vscode-sideBar-background); }
`;

const PRELUDE = `
(function () {
  window.__posted = [];
  window.__vscodeState = undefined;
  window.__takePosted = function () { var p = window.__posted.slice(); window.__posted.length = 0; return p; };
  window.acquireVsCodeApi = function () {
    return {
      postMessage: function (m) { window.__posted.push(JSON.parse(JSON.stringify(m === undefined ? null : m))); },
      getState: function () { return window.__vscodeState === undefined ? undefined : JSON.parse(JSON.stringify(window.__vscodeState)); },
      setState: function (s) { window.__vscodeState = JSON.parse(JSON.stringify(s)); }
    };
  };
  window.__deliver = function (m) { window.postMessage(m, '*'); };
  window.addEventListener('error', function (e) { window.__err = String(e.message) + ' @' + e.lineno + ':' + e.colno; });
  window.addEventListener('unhandledrejection', function (e) { window.__err = 'unhandledrejection: ' + String(e.reason); });
})();
`;

function buildHarnessHtml(html, mainJs, css) {
  let out = html.replace(/<link rel="stylesheet" href="[^"]*"\s*\/?>/, () => '<style>' + THEME_VARS + '\n' + css + '\n</style>');
  const m = /<script nonce="([^"]+)" src="[^"]*"><\/script>/.exec(out);
  if (!m) throw new Error('provider HTML has no nonce script tag');
  out = out.replace(m[0], () => '<script nonce="' + m[1] + '">\n' + PRELUDE + '\n' + mainJs + '\n</script>');
  return out;
}

// ---------------------------------------------------------- fixture builders

const now0 = Date.now();

function seedAgents() {
  mgr.agents.push(
    {
      id: 'ag_parser',
      title: 'Parser worker',
      role: 'feature',
      task: 'Build the auth parser',
      folder: repoDir,
      folderName: 'git-project',
      isolate: false,
      worktree: null,
      model: '',
      status: 'running',
      sessionID: 'ses_worker',
      createdAt: now0 - 66000,
      startedAt: now0 - 65000,
      endedAt: null,
      tokens: null,
      cost: null,
      error: null,
      pid: null,
      turns: 0,
      parentId: null,
      depth: 0,
      queuedMessages: [],
      swarm: { name: 'parser', owner: 'coordinator', killed: false },
    },
    {
      id: 'ag_tests',
      title: 'Tests worker',
      role: 'tests',
      task: 'Write auth tests',
      folder: repoDir,
      folderName: 'git-project',
      isolate: false,
      worktree: null,
      model: '',
      status: 'done',
      sessionID: 'ses_tests',
      createdAt: now0 - 130000,
      startedAt: now0 - 120000,
      endedAt: now0 - 30000,
      tokens: { input: 2000, output: 500, reasoning: 0, cacheRead: 0 },
      cost: 0.004,
      error: null,
      pid: null,
      turns: 2,
      parentId: null,
      depth: 0,
      queuedMessages: [],
      swarm: { name: 'tests', owner: 'coordinator', killed: false },
    },
    {
      id: 'ag_queued',
      title: 'Docs follow-up',
      role: 'docs',
      task: 'Document the auth flow',
      folder: repoDir,
      folderName: 'git-project',
      isolate: false,
      worktree: null,
      model: '',
      status: 'queued',
      sessionID: null,
      createdAt: now0 - 2000,
      startedAt: null,
      endedAt: null,
      tokens: null,
      cost: null,
      error: null,
      pid: null,
      turns: 0,
      parentId: null,
      depth: 0,
      queuedMessages: [{ id: 'm_seed', text: 'Please start now', at: now0 - 1000 }],
      swarm: null,
    },
    {
      id: 'ag_failed',
      title: 'Lint worker',
      role: 'fix',
      task: 'Fix lint errors',
      folder: repoDir,
      folderName: 'git-project',
      isolate: false,
      worktree: null,
      model: '',
      status: 'failed',
      sessionID: 'ses_failed',
      createdAt: now0 - 200000,
      startedAt: now0 - 199000,
      endedAt: now0 - 150000,
      tokens: null,
      cost: null,
      error: 'exit code 1',
      pid: null,
      turns: 1,
      parentId: null,
      depth: 0,
      queuedMessages: [],
      swarm: { name: 'lint', owner: 'coordinator', killed: false },
    }
  );
}

function makeSessions(t, orchPatch) {
  const orch = Object.assign(
    {
      sessionID: 'ses_orch',
      title: 'Ship the auth fix',
      directory: repoDir,
      status: 'busy',
      model: { providerID: 'opencode', id: 'big-model' },
      tokens: { input: 1000, output: 400, reasoning: 100, cache: { read: 20000, write: 0 } },
      cost: 0.0142,
      steps: 3,
      context: { used: 52000, limit: 200000, reserve: 30000, trigger: 170000, steps: 3, measured: true },
      files: ['src/auth.ts', 'README.md', 'docs/plan.md', 'assets/diagram.png'],
      links: ['https://github.com/acme/repo/pull/42', 'https://opencode.ai/docs'],
      skills: ['frontend-design'],
      questions: [{ text: 'OAuth or magic link?', ts: t }],
      activity: { kind: 'tool', tool: 'edit', detail: 'README.md', since: t - 5000 },
      lastText: 'Delegating the parser work',
      usedSwarm: true,
      updatedAt: t,
    },
    orchPatch || {}
  );
  // `null` patches remove a key (e.g. context: null) instead of keeping the default.
  for (const k of Object.keys(orchPatch || {})) {
    if (orchPatch[k] === null) delete orch[k];
  }
  return [
    orch,
    {
      sessionID: 'ses_worker',
      title: 'Parser worker session',
      directory: repoDir,
      status: 'busy',
      activity: { kind: 'tool', tool: 'write', detail: 'src/parser.ts', since: t - 3000 },
      context: { used: 30000, limit: 100000, reserve: 15000, trigger: 85000 },
      files: ['src/parser.ts'],
      skills: ['code-review'],
      links: ['https://nodejs.org/api/fs.html'],
      updatedAt: t - 10,
    },
    { sessionID: 'ses_tests', title: 'Tests worker session', directory: repoDir, status: 'idle', outcome: 'succeeded', files: ['test/auth.test.ts'], updatedAt: t - 31000 },
    { sessionID: 'ses_failed', title: 'Lint worker session', directory: repoDir, status: 'idle', outcome: 'failed', updatedAt: t - 151000 },
    {
      sessionID: 'ses_child',
      title: 'Research auth libraries',
      parentID: 'ses_orch',
      directory: repoDir,
      status: 'idle',
      outcome: 'succeeded',
      model: { providerID: 'opencode', id: 'fast-model' },
      updatedAt: t - 40000,
    },
    { sessionID: 'ses_qa1', title: 'QA review 1', parentID: 'ses_orch', status: 'idle', outcome: 'succeeded', updatedAt: t - 50000 },
    { sessionID: 'ses_qa2', title: 'QA review 2', parentID: 'ses_orch', status: 'idle', outcome: 'succeeded', updatedAt: t - 51000 },
    { sessionID: 'ses_qa3', title: 'QA review 3', parentID: 'ses_orch', status: 'idle', outcome: 'succeeded', updatedAt: t - 52000 },
    { sessionID: 'ses_qa4', title: 'QA review 4', parentID: 'ses_orch', status: 'idle', outcome: 'succeeded', updatedAt: t - 53000 },
    {
      sessionID: 'ses_bg',
      title: 'Indexing repository',
      directory: repoDir,
      status: 'busy',
      activity: { kind: 'thinking', since: t - 2000 },
      context: { used: 12000, limit: 200000, reserve: 30000 },
      updatedAt: t - 500,
    },
  ];
}

// -------------------------------------------------------------------- main

let failed = false;

async function main() {
  console.log('Temp workspace:', tmpRoot);

  // git repo fixture: commit the files first, then modify README.md + add notes.md so the
  // Modified Files section has exactly one M and one untracked file.
  git(['init', '-q'], repoDir);
  git(['config', 'user.email', 'ui@example.test'], repoDir);
  git(['config', 'user.name', 'Agent Deck UI Test'], repoDir);
  git(['config', 'commit.gpgsign', 'false'], repoDir);
  for (const rel of ['README.md', 'docs/plan.md', 'assets/diagram.png', 'src/auth.ts', 'src/parser.ts', 'test/auth.test.ts']) {
    const abs = path.join(repoDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, rel.endsWith('.png') ? 'PNG' : '// ' + rel + '\n');
  }
  git(['add', '-A'], repoDir);
  git(['commit', '-q', '-m', 'init'], repoDir);
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# UI fixture repo\n\nedited by the orchestrator\n');
  fs.writeFileSync(path.join(repoDir, 'notes.md'), 'operator notes\n');

  mgr = new ext.AgentManager(context);
  await mgr.refreshFolders();
  // Pristine snapshot (no agents, no bridge feed, empty board) for the idle-screen checks.
  const idleState = JSON.parse(JSON.stringify(mgr.getSnapshot()));
  assert.strictEqual(idleState.orchestrator, null);
  assert.strictEqual(idleState.agents.length, 0);
  seedAgents();
  fs.mkdirSync(mgr.logDir, { recursive: true });
  fs.writeFileSync(path.join(mgr.logDir, 'ag_tests.log'), 'tests worker line 1\nall tests passed\n');

  // Board seeded through the real manager API (title + two posts).
  mgr.handleSwarm({ action: 'title', title: 'Auth fix swarm', sessionID: 'ses_orch' });
  mgr.postBoardMessage({ text: 'Kickoff: fix the auth flow', from: 'coordinator' });
  mgr.postBoardMessage({ text: 'Parser worker online', from: 'parser', kind: 'status' });
  assert.strictEqual(mgr.board.head, 2);

  provider = new ext.AgentDeckProvider(mgr);
  mgr.provider = provider;

  const fakeWebview = {
    options: {},
    cspSource: 'vscode-webview:',
    asWebviewUri: (uri) => ({ toString: () => 'vscode-webview-resource://media/' + path.basename(uri.fsPath) }),
    onDidReceiveMessage: (fn) => {
      viewReceiver = fn;
      return disposable();
    },
    postMessage: (m) => {
      viewMessages.push(JSON.parse(JSON.stringify(m)));
      return Promise.resolve(true);
    },
  };
  Object.defineProperty(fakeWebview, 'html', {
    get: () => viewHtml,
    set: (v) => {
      viewHtml = v;
    },
  });
  provider.resolveWebviewView({ webview: fakeWebview, onDidDispose: () => disposable() });
  assert.ok(viewHtml.includes('id="app"'), 'provider produced the sidebar HTML');

  // MissionServer (bridge transport) — token + loopback only.
  serverInfo = await mgr.ensureMissionServer();
  baseUrl = 'http://127.0.0.1:' + serverInfo.port;

  // Build the harness page from the real provider HTML + real assets.
  const mainJs = fs.readFileSync(path.resolve(__dirname, '..', 'media', 'main.js'), 'utf8');
  const css = fs.readFileSync(path.resolve(__dirname, '..', 'media', 'style.css'), 'utf8');
  const harnessPath = path.join(tmpRoot, 'sidebar-harness.html');
  fs.writeFileSync(harnessPath, buildHarnessHtml(viewHtml, mainJs, css), 'utf8');

  // ---------------- Chrome
  const debugPort = 9411 + Math.floor(Math.random() * 400);
  const chromeProfile = path.join(tmpRoot, 'chrome-profile');
  chromeProc = cp.spawn(
    chromePath,
    [
      '--headless=new',
      '--remote-debugging-port=' + debugPort,
      '--user-data-dir=' + chromeProfile,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-extensions',
      '--disable-background-networking',
      '--hide-scrollbars',
      '--force-device-scale-factor=1',
      '--window-size=380,920',
      'about:blank',
    ],
    { stdio: 'ignore', windowsHide: true }
  );

  let pageTarget = null;
  await waitFor(async () => {
    try {
      const list = await (await fetch('http://127.0.0.1:' + debugPort + '/json/list')).json();
      pageTarget = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      return Boolean(pageTarget);
    } catch (e) {
      return false;
    }
  }, 'Chrome debugging endpoint', 20000);

  cdp = new CDP(pageTarget.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  await setViewport(360, 900);
  await cdp.send('Page.navigate', { url: pathToFileURL(harnessPath).href });

  await waitPage('document.readyState==="complete" && !!window.__takePosted', 'harness ready');
  const bootPosted = await takePosted();
  assert.deepStrictEqual(bootPosted[0], { type: 'ready' }, 'webview must announce ready on boot');

  // ============================================================ 1. idle screen
  {
    assert.strictEqual(await qText('#subtitle'), 'Connecting…', 'initial static subtitle before first snapshot');
    await deliver({ type: 'state', state: idleState });
    await waitPage('!document.querySelector("#idle").hidden', 'idle screen');

    assert.strictEqual(await qText('.idle-title'), 'Agent Deck');
    assert.ok(/orchestrator/.test(await qText('.idle-sub')), 'idle copy explains the orchestrator');
    assert.strictEqual(await qExists('#orchestrator .orch-card'), false);
    assert.strictEqual(await js('document.querySelector("#orchestrator").hidden'), true);
    assert.strictEqual(await js('document.querySelector("#sections").hidden'), true);
    assert.strictEqual(await qCount('#sections .sec'), 0);
    assert.ok((await qClass('.idle-bridge .bridge-dot')).includes('off'));
    assert.match(await qText('.idle-bridge'), /Bridge idle/);
    assert.strictEqual(await qText('#subtitle'), 'Idle');
    assert.strictEqual(await qText('#idle [data-action="board"]'), 'Swarm board');
    assert.strictEqual(await qText('#idle [data-action="install-plugin"]'), 'Install swarm plugin');
    assert.strictEqual(await js('document.querySelector("#quick-actions [data-action=\\"stop-all\\"]").disabled'), true);
    assert.strictEqual(await qText('.top-actions [data-action="new"]'), '＋ New');
    assert.strictEqual(await qText('.top-actions [data-action="board"]'), '▤');
    // quick actions present even when idle
    assert.strictEqual(await qCount('#quick-actions .qa'), 4);
    const idleQa = await js('Array.from(document.querySelectorAll("#quick-actions .qa")).map(function(b){return b.textContent.replace(/\\s+/g," ").trim();})');
    assert.deepStrictEqual(idleQa, ['＋New agent', '▤Swarm board', '■Stop all', '☰Customize sections']);
    await shot('sidebar-idle');

    // Refresh button round-trip
    await clickSel('#idle [data-action="refresh"]');
    let posted = await takePosted();
    assert.deepStrictEqual(posted, [{ type: 'refresh' }]);

    // Empty board drawer from the idle screen, closed with Escape
    await clickSel('#idle [data-action="board"]');
    assert.strictEqual(await qExists('#board-overlay'), true);
    assert.match(await qText('.board-empty'), /No posts yet/);
    assert.strictEqual(await qText('.board-head'), '#0');
    assert.strictEqual(await qCount('#board-list .board-msg'), 0);
    await pressKey('Escape');
    assert.strictEqual(await qExists('#board-overlay'), false, 'Escape closes the board drawer');

    // Connected session with nothing created yet: every section still lists with count 0.
    const zeroState = JSON.parse(JSON.stringify(idleState));
    zeroState.orchestrator = {
      sessionID: 'ses_fresh',
      title: 'Fresh session',
      directory: repoDir,
      status: 'idle',
      updatedAt: Date.now(),
      tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0 },
      steps: 0,
      context: null,
      files: [],
      links: [],
      skills: [],
      questions: [],
      activity: { kind: 'idle' },
    };
    zeroState.sessions = [];
    zeroState.agents = [];
    zeroState.git = { files: [], dir: repoDir };
    zeroState.sections = {
      artifacts: [],
      documents: [],
      uploads: [],
      links: [],
      pullRequests: [],
      skills: [],
      questions: [],
      goals: [],
      subagents: [],
      backgroundTasks: [],
    };
    await deliver({ type: 'state', state: zeroState });
    await waitPage('!document.querySelector("#sections").hidden && document.querySelectorAll("#sections .sec").length === 11', 'zero-count sections');
    const zeroSections = await js(
      'Array.from(document.querySelectorAll("#sections .sec")).map(function(s){return s.getAttribute("data-section")+"="+s.querySelector(".sec-count").textContent+"|"+((s.querySelector(".sec-empty")||{}).textContent||"");}).join(",")'
    );
    assert.strictEqual(
      zeroSections,
      'subagents=0|No subagents yet — workers the orchestrator deploys appear here,' +
        'background=0|No background tasks,goals=0|No goals yet,artifacts=0|No artifacts yet,' +
        'modifiedFiles=0|No modified files,documents=0|No documents yet,links=0|No links yet,' +
        'pullRequests=0|No pull requests yet,sideQuestions=0|No side questions,' +
        'skills=0|No skills used yet,uploads=0|No uploads yet'
    );
    assert.strictEqual(await qCount('#sections .sec .sec-more'), 11, 'every section has a ⋯ options button');
    assert.strictEqual(await qText('#sections .sec[data-section="artifacts"] .sec-more'), '⋯');
    assert.strictEqual(await qCount('#sections .sec .srow'), 0, 'no rows when nothing is created');
    ok('idle screen is clean, opencode-style, quick actions disabled/enabled, empty board opens + Escape closes, connected-with-nothing shows all 11 sections at count 0');
  }

  // ============================================================ 2. bridge feed → orchestrator + sections
  let pushed = null;
  {
    const t = Date.now();
    // Re-anchor the seeded agents relative to this feed's clock so sort order is deterministic
    // regardless of how long Chrome took to boot.
    const anchors = {
      ag_parser: { createdAt: t - 66000, startedAt: t - 65000, endedAt: null },
      ag_tests: { createdAt: t - 130000, startedAt: t - 120000, endedAt: t - 30000 },
      ag_queued: { createdAt: t - 2000, startedAt: null, endedAt: null },
      ag_failed: { createdAt: t - 200000, startedAt: t - 199000, endedAt: t - 150000 },
    };
    for (const a of mgr.agents) Object.assign(a, anchors[a.id] || {});
    const json = await postFeed(makeSessions(t, null));
    assert.strictEqual(json.ok, true);
    assert.strictEqual(json.accepted, 10);
    assert.strictEqual(json.feeds, 1);

    // The extension pushes state on its own (provider.post → fake webview) once the git refresh lands too.
    pushed = await waitFor(
      () =>
        latestPushedState(
          (s) =>
            s.bridge &&
            s.bridge.alive &&
            s.orchestrator &&
            s.orchestrator.sessionID === 'ses_orch' &&
            s.orchestrator.context &&
            s.orchestrator.context.remaining === 148000 &&
            s.git &&
            Array.isArray(s.git.files) &&
            s.git.files.length >= 2
        ),
      'pushed state with orchestrator + git status'
    );
    await deliver({ type: 'state', state: pushed.state });
    await waitPage('!!document.querySelector("#orchestrator .orch-card") && document.querySelector("#idle").hidden === true', 'orchestrator card');
    ok('bridge session feed drives the real extension → provider push → sidebar state');

    // ---- orchestrator card
    assert.ok((await qClass('#orchestrator .orch-card')).includes('level-ok'));
    assert.strictEqual(await qText('.orch-kicker'), 'Orchestrator');
    assert.strictEqual(await qText('.orch-title'), 'Ship the auth fix');
    assert.match(await qClass('.orch-head .pill'), /\bbusy\b/);
    assert.strictEqual(await qText('.orch-head .pill'), 'Working');
    assert.strictEqual(await qText('.meta-chip.model'), 'opencode/big-model');
    assert.match(await qText('.orch-meta .meta-chip[title]'), /📁 git-project/);
    assert.strictEqual(
      await js('Array.from(document.querySelectorAll(".orch-meta .meta-chip")).map(function(e){return e.textContent.trim();}).join(" | ")'),
      'opencode/big-model | 📁 git-project | 3 steps | $0.0142'
    );
    assert.strictEqual(await qText('.countdown .count-num'), '148k');
    assert.strictEqual(await qText('.countdown .count-unit'), 'tokens left');
    assert.strictEqual(await qText('.context-side'), 'of 200k · compacts at 170k');
    assert.match(await js('document.querySelector(".gauge-fill").style.width'), /^26(\.0)?%$/);
    assert.match(await js('document.querySelector(".gauge-trigger").style.left'), /^85(\.0)?%$/);
    assert.strictEqual(await qAttr('.gauge', 'aria-valuenow'), '52000');
    assert.strictEqual(await qAttr('.gauge', 'aria-valuemax'), '200000');
    assert.strictEqual(await qText('.context-foot'), '52k used · 26% of window · 118k until compaction');
    assert.strictEqual(await qExists('.est-tag'), false);
    assert.strictEqual(await qExists('.orch-live .pulse'), true);
    assert.strictEqual(await qText('.orch-live .live-text'), 'Running edit · README.md');
    assert.match(await qText('.orch-live .live-time'), /^\d+s$/);
    assert.strictEqual(await qText('#subtitle'), 'Orchestrator working · 9 subagents · 1 running · 1 queued');
    await shot('sidebar-orchestrator');

    // ---- quick actions reflect live state
    assert.strictEqual(await js('document.querySelector("#quick-actions [data-action=\\"stop-all\\"]").disabled'), false);
    assert.strictEqual(await qText('#quick-actions [data-action="board"] .qa-badge'), '2');
    assert.strictEqual(await qExists('#quick-actions .qa-badge.muted'), false);
    assert.strictEqual(await qText('#warning'), '');

    // ---- sections order + counts
    const order = await js(
      'Array.from(document.querySelectorAll("#sections .sec")).map(function(s){return s.getAttribute("data-section")+"="+s.querySelector(".sec-count").textContent;}).join(",")'
    );
    assert.strictEqual(
      order,
      'subagents=9,background=3,goals=5,artifacts=6,modifiedFiles=2,documents=2,links=3,pullRequests=1,sideQuestions=1,skills=2,uploads=1'
    );
    const titles = await js('Array.from(document.querySelectorAll("#sections .sec-title")).map(function(e){return e.textContent;}).join(" | ")');
    assert.strictEqual(
      titles,
      'Subagents | Background Tasks | Goals | Artifacts | Modified Files | Documents | Links | Pull Requests | Side Questions | Skills Used | Uploads'
    );

    // ---- Subagents: ✓ / ○ / ✕ glyphs, role tags, countdown chips, See all
    assert.strictEqual(await qCount('#sections .sec[data-section="subagents"] .srow'), 5, '5 rows before See all');
    assert.strictEqual(await qText('#sections .sec[data-section="subagents"] .see-all'), 'See all 9');
    const subRows = await js(
      'Array.from(document.querySelectorAll("#sections .sec[data-section=\\"subagents\\"] .srow")).map(function(r){return {id:r.getAttribute("data-id"), session:r.getAttribute("data-session"), glyph:(r.querySelector(".glyph")||{}).textContent, title:(r.querySelector(".srow-title")||{}).textContent, sub:(r.querySelector(".srow-sub")||{}).textContent, role:(r.querySelector(".row-role")||{}).textContent||"", chip:(r.querySelector(".left-chip")||{}).textContent||"", minis:Array.from(r.querySelectorAll(".mini")).map(function(b){return b.getAttribute("data-action");})};})'
    );
    assert.strictEqual(subRows[0].id, 'ag_parser', 'active worker first');
    assert.strictEqual(subRows[0].glyph, '○');
    assert.match(subRows[0].title, /^@parser/);
    assert.strictEqual(subRows[0].role, 'Feature Builder ✦');
    assert.match(subRows[0].sub, /^Running write · src\/parser\.ts · \d+m \d+s$/);
    assert.strictEqual(subRows[0].chip, '70k left');
    assert.deepStrictEqual(subRows[0].minis, ['stop', 'log']);
    assert.strictEqual(subRows[1].id, 'ag_queued');
    assert.strictEqual(subRows[1].glyph, '◌');
    assert.strictEqual(subRows[1].sub, 'Queued · 1 message waiting');
    assert.deepStrictEqual(subRows[1].minis, ['stop', 'log']);
    assert.strictEqual(subRows[2].id, 'ag_tests', JSON.stringify(subRows.map((r) => [r.id, r.session, r.title, r.sub])));
    assert.strictEqual(subRows[2].glyph, '✓');
    assert.strictEqual(subRows[2].title, '@testsTest Engineer 🧪');
    assert.deepStrictEqual(subRows[2].minis, ['log']);
    assert.ok(subRows.some((r) => r.session === 'ses_child' && r.glyph === '✓' && r.title === 'Research auth libraries'));
    assert.ok(!subRows.some((r) => r.session === 'ses_qa2'), '6th+ row hidden before See all');

    await clickSel('#sections .sec[data-section="subagents"] .see-all');
    assert.strictEqual(await qCount('#sections .sec[data-section="subagents"] .srow'), 9);
    assert.strictEqual(await qText('#sections .sec[data-section="subagents"] .see-all'), 'Show less');
    assert.strictEqual(await qText('#sections .sec[data-section="subagents"] .srow[data-id="ag_failed"] .glyph'), '✕');
    assert.match(await qText('#sections .sec[data-section="subagents"] .srow[data-id="ag_failed"] .srow-sub'), /exit code 1/);
    await clickSel('#sections .sec[data-section="subagents"] .see-all');
    assert.strictEqual(await qCount('#sections .sec[data-section="subagents"] .srow'), 5, 'Show less collapses back');

    // ---- Background Tasks: elapsed timer ticks
    const bg = await js(
      'Array.from(document.querySelectorAll("#sections .sec[data-section=\\"background\\"] .srow")).map(function(r){return r.querySelector(".srow-title").textContent+" | "+r.querySelector(".srow-sub").textContent.replace(/\\s+/g," ").trim()+" | glyph="+r.querySelector(".glyph").textContent;})'
    );
    assert.strictEqual(bg.length, 3);
    assert.ok(/^@parser \| Running write · src\/parser\.ts · \d+m \d+s \| glyph=○$/.test(bg[0]), 'bg[0]=' + bg[0]);
    assert.ok(/^Docs follow-up \| Waiting for a free slot \| glyph=◌$/.test(bg[1]), 'bg[1]=' + bg[1]);
    assert.ok(/^Indexing repository \| Thinking… · \d+s \| glyph=○$/.test(bg[2]), 'bg[2]=' + bg[2]);
    assert.deepStrictEqual(
      await js(
        'Array.from(document.querySelectorAll("#sections .sec[data-section=\\"background\\"] .srow")).map(function(r){var c=r.querySelector(".left-chip");return c?c.textContent:null;})'
      ),
      ['70k left', null, '188k left'],
      'queued background task without context has no countdown chip'
    );

    // ---- Goals
    const goals = await js(
      'Array.from(document.querySelectorAll("#sections .sec[data-section=\\"goals\\"] .srow")).map(function(r){return r.querySelector(".srow-title").textContent+" :: "+(r.querySelector(".srow-sub")||{}).textContent;})'
    );
    assert.deepStrictEqual(goals, [
      'Auth fix swarm :: from swarm',
      'Build the auth parser :: from @parser',
      'Write auth tests :: from @tests',
      'Document the auth flow :: from agent',
    ]);
    assert.strictEqual(await qText('#sections .sec[data-section="goals"] .see-all'), 'See all 5');

    // ---- Artifacts / Documents / Uploads
    const art = await js(
      'Array.from(document.querySelectorAll("#sections .sec[data-section=\\"artifacts\\"] .srow")).map(function(r){return r.querySelector(".srow-title").textContent+" :: "+(r.querySelector(".srow-sub")||{}).textContent;})'
    );
    assert.deepStrictEqual(art, [
      'auth.ts :: orchestrator · src/auth.ts',
      'README.md :: orchestrator',
      'plan.md :: orchestrator · docs/plan.md',
      'diagram.png :: orchestrator · assets/diagram.png',
    ]);
    assert.strictEqual(await qText('#sections .sec[data-section="artifacts"] .see-all'), 'See all 6');
    assert.strictEqual(await qText('#sections .sec[data-section="artifacts"] .srow[data-path="assets/diagram.png"] .row-ic'), '⇧');
    assert.strictEqual(await qText('#sections .sec[data-section="artifacts"] .srow[data-path="src/auth.ts"] .row-ic'), '▣');

    const docs = await js(
      'Array.from(document.querySelectorAll("#sections .sec[data-section=\\"documents\\"] .srow")).map(function(r){return r.querySelector(".srow-title").textContent+" :: "+(r.querySelector(".srow-sub")||{}).textContent;})'
    );
    assert.deepStrictEqual(docs, ['README.md :: orchestrator', 'plan.md :: orchestrator · docs/plan.md']);
    assert.strictEqual(await qText('#sections .sec[data-section="uploads"] .srow .srow-title'), 'diagram.png');

    // ---- Modified Files (real git status)
    const mods = await js(
      'Array.from(document.querySelectorAll("#sections .sec[data-section=\\"modifiedFiles\\"] .srow")).map(function(r){var s=r.querySelector(".file-state");return r.getAttribute("data-path")+" :: "+s.textContent+" :: "+s.className+" :: "+r.getAttribute("data-base");})'
    );
    assert.strictEqual(mods.length, 2, 'modified files: ' + JSON.stringify(mods));
    const readmeRow = mods.find((m) => m.startsWith('README.md '));
    const notesRow = mods.find((m) => m.startsWith('notes.md '));
    assert.ok(readmeRow && readmeRow.includes(':: M :: file-state mod ::'), 'README row: ' + readmeRow);
    assert.ok(notesRow && notesRow.includes(':: U :: file-state new ::'), 'notes row: ' + notesRow);
    assert.ok(notesRow.endsWith(repoDir), 'modified file rows carry the git base dir');

    // ---- Links / Pull Requests / Side Questions / Skills Used
    const linkRows = await js(
      'Array.from(document.querySelectorAll("#sections .sec[data-section=\\"links\\"] .srow")).map(function(r){return r.querySelector(".srow-title").textContent+" :: "+(r.querySelector(".srow-sub")||{}).textContent+" :: "+r.querySelector(".row-ic").textContent;})'
    );
    assert.deepStrictEqual(linkRows, [
      'github.com/acme/repo/pull/42 :: orchestrator :: ↗',
      'opencode.ai/docs :: orchestrator :: ↗',
      'nodejs.org/api/fs.html :: @parser :: ↗',
    ]);
    assert.strictEqual(await qCount('#sections .sec[data-section="pullRequests"] .srow'), 1);
    assert.strictEqual(await qText('#sections .sec[data-section="pullRequests"] .srow .srow-title'), 'github.com/acme/repo/pull/42');
    assert.strictEqual(await qText('#sections .sec[data-section="pullRequests"] .srow .row-ic'), '⑂');
    assert.strictEqual(await qText('#sections .sec[data-section="sideQuestions"] .srow .srow-title'), 'OAuth or magic link?');
    assert.strictEqual(await qText('#sections .sec[data-section="sideQuestions"] .srow .srow-sub'), 'from orchestrator');
    const skillRows = await js(
      'Array.from(document.querySelectorAll("#sections .sec[data-section=\\"skills\\"] .srow")).map(function(r){return r.querySelector(".srow-title").textContent+" :: "+r.querySelector(".srow-sub").textContent;})'
    );
    assert.deepStrictEqual(skillRows, ['frontend-design :: used by orchestrator', 'code-review :: used by @parser']);

    ok('orchestrator header + token countdown, grouped sections, ✓/○/✕ rows, See all, modified files');

    // ---- full-page screenshot (tall viewport)
    const scrollH = await js('document.documentElement.scrollHeight');
    await setViewport(360, Math.min(2600, scrollH + 16));
    await shot('sidebar-sections-full');
    await setViewport(360, 900);

    // ---- narrow sidebar width (280px): nothing overflows horizontally
    await setViewport(280, 900);
    const narrow = await js(
      '(function(){var d=document.documentElement;var over=[];document.querySelectorAll("#app *").forEach(function(e){var r=e.getBoundingClientRect();if(r.width>0&&r.right>281.5)over.push((e.className||e.tagName)+":"+Math.round(r.right));});return {sw:d.scrollWidth, iw:window.innerWidth, over:over.slice(0,6)};})()'
    );
    assert.ok(narrow.sw <= narrow.iw + 1, 'no horizontal scroll at 280px: ' + JSON.stringify(narrow));
    assert.deepStrictEqual(narrow.over, [], 'no element spills past 280px: ' + JSON.stringify(narrow.over));
    await shot('sidebar-narrow-280');
    await setViewport(360, 900);
    ok('layout holds at 280px sidebar width (no horizontal overflow)');

    // ---- elapsed timers tick once per second
    const t1 = await qText('#sections .srow[data-id="ag_parser"] .row-time');
    await sleep(1700);
    const t2 = await qText('#sections .srow[data-id="ag_parser"] .row-time');
    assert.notStrictEqual(t1, t2, 'elapsed timer must tick: ' + t1 + ' vs ' + t2);
    ok('live elapsed timers tick (' + t1 + ' → ' + t2 + ')');
  }

  // ============================================================ 3. Section ⋯ menu + Customize Sections
  {
    // Three-dot section options: Hide section, See all (when needed), Customize sections…
    await clickSel('#sections .sec[data-section="artifacts"] [data-action="section-menu"]');
    assert.strictEqual(await qExists('#sections .sec[data-section="artifacts"] .sec-menu'), true);
    assert.strictEqual(await js('document.querySelector("#sections .sec[data-section=\\"artifacts\\"] .sec-more").getAttribute("aria-expanded")'), 'true');
    assert.deepStrictEqual(
      await js('Array.from(document.querySelectorAll("#sections .sec[data-section=\\"artifacts\\"] .sec-menu-item")).map(function(b){return b.textContent;})'),
      ['Hide section', 'See all 6', 'Customize sections…']
    );
    await shot('sidebar-section-menu');
    // Clicking outside closes the menu without hiding anything.
    await clickSel('#subtitle');
    assert.strictEqual(await qExists('#sections .sec[data-section="artifacts"] .sec-menu'), false);
    // Open again, Escape closes it.
    await clickSel('#sections .sec[data-section="artifacts"] [data-action="section-menu"]');
    await pressKey('Escape');
    assert.strictEqual(await qExists('#sections .sec[data-section="artifacts"] .sec-menu'), false);
    // Open again and Hide the Artifacts section → gone, persisted, 1 hidden badge.
    await clickSel('#sections .sec[data-section="artifacts"] [data-action="section-menu"]');
    await clickSel('#sections .sec[data-section="artifacts"] [data-action="hide-section"]');
    assert.strictEqual(await qCount('#sections .sec[data-section="artifacts"]'), 0, 'Artifacts hidden from its ⋯ menu');
    assert.deepStrictEqual(await js('window.__vscodeState'), { sections: { artifacts: false } });
    assert.strictEqual(await qText('#quick-actions .qa-badge.muted'), '1 hidden');
    assert.strictEqual(await qCount('#sections .sec'), 10);
    // Restore it from the Customize checklist and reset preferences for the next checks.
    await clickSel('#quick-actions [data-action="customize"]');
    await clickSel('#customize-overlay input[data-section-toggle="artifacts"]');
    await clickSel('#customize-overlay [data-action="reset-sections"]');
    await clickSel('#customize-overlay .modal-foot [data-action="close-modal"]');
    assert.strictEqual(await qCount('#sections .sec[data-section="artifacts"]'), 1);
    assert.deepStrictEqual(await js('window.__vscodeState'), { sections: {} });
    assert.strictEqual(await qCount('#sections .sec'), 11);
    ok('section ⋯ menu: Hide section persists (1 hidden), outside click + Escape close it, Customize restores it');

    await clickSel('#quick-actions [data-action="customize"]');
    assert.strictEqual(await qExists('#customize-overlay'), true);
    assert.strictEqual(await qText('#customize-overlay .modal-head h2'), 'Customize Sections');
    const checklist = await js(
      'Array.from(document.querySelectorAll("#customize-overlay .check-row")).map(function(r){return r.querySelector(".check-label").textContent+":"+r.querySelector(".check-count").textContent+":"+r.querySelector("input").checked;})'
    );
    assert.deepStrictEqual(checklist, [
      'Pull Requests:1:true',
      'Subagents:9:true',
      'Side Questions:1:true',
      'Background Tasks:3:true',
      'Goals:5:true',
      'Documents:2:true',
      'Artifacts:6:true',
      'Links:3:true',
      'Modified Files:2:true',
      'Uploads:1:true',
      'Skills Used:2:true',
    ]);
    await shot('sidebar-customize');

    // Uncheck Goals → section hides, preference persists in vscode.setState, hidden badge appears.
    await clickSel('#customize-overlay input[data-section-toggle="goals"]');
    assert.strictEqual(await qCount('#sections .sec[data-section="goals"]'), 0, 'Goals section hidden');
    assert.strictEqual(await qCount('#customize-overlay .check-row input:checked'), 10);
    assert.deepStrictEqual(await js('window.__vscodeState'), { sections: { goals: false } });
    assert.strictEqual(await qText('#quick-actions .qa-badge.muted'), '1 hidden');
    assert.strictEqual(await qCount('#sections .sec'), 10);

    // Done closes the modal; reopening shows Goals unchecked.
    await clickSel('#customize-overlay .modal-foot [data-action="close-modal"]');
    assert.strictEqual(await qExists('#customize-overlay'), false);
    await clickSel('#quick-actions [data-action="customize"]');
    assert.strictEqual(await js('document.querySelector("#customize-overlay input[data-section-toggle=\\"goals\\"]").checked'), false);

    // Reset to defaults restores everything.
    await clickSel('#customize-overlay [data-action="reset-sections"]');
    assert.strictEqual(await js('document.querySelector("#customize-overlay input[data-section-toggle=\\"goals\\"]").checked'), true);
    assert.deepStrictEqual(await js('window.__vscodeState'), { sections: {} });
    assert.strictEqual(await qCount('#sections .sec[data-section="goals"]'), 1);
    assert.strictEqual(await qExists('#quick-actions .qa-badge.muted'), false);
    await clickSel('#customize-overlay .modal-foot [data-action="close-modal"]');
    assert.strictEqual(await qCount('#sections .sec'), 11);

    // Re-rendering after a state push keeps the hidden section hidden (persisted in ui.sections).
    await clickSel('#quick-actions [data-action="customize"]');
    await clickSel('#customize-overlay input[data-section-toggle="uploads"]');
    await clickSel('#customize-overlay [data-action="close-modal"]');
    await syncState();
    assert.strictEqual(await qCount('#sections .sec[data-section="uploads"]'), 0, 'hidden section stays hidden across state pushes');
    await clickSel('#quick-actions [data-action="customize"]');
    await clickSel('#customize-overlay [data-action="reset-sections"]');
    await clickSel('#customize-overlay [data-action="close-modal"]');
    assert.strictEqual(await qCount('#sections .sec'), 11);
    ok('Customize Sections checklist, hide/show, persistence via vscode.setState, reset to defaults');
  }

  // ============================================================ 4. Swarm board drawer
  {
    await takePosted();
    await clickSel('.top-actions [data-action="board"]');
    assert.strictEqual(await qExists('#board-overlay'), true);
    assert.strictEqual(await qText('#board-overlay .log-head-title'), 'Auth fix swarm #2');
    const msgs = await js(
      'Array.from(document.querySelectorAll("#board-list .board-msg")).map(function(m){return {cls:m.className, from:m.querySelector("b").textContent, seq:m.querySelector(".board-seq").textContent, text:m.querySelector(".board-msg-text").textContent, time:m.querySelector(".board-time").textContent};})'
    );
    assert.strictEqual(msgs.length, 2);
    assert.strictEqual(msgs[0].cls, 'board-msg post');
    assert.strictEqual(msgs[0].from, '@coordinator');
    assert.strictEqual(msgs[0].seq, '#1');
    assert.strictEqual(msgs[0].text, 'Kickoff: fix the auth flow');
    assert.match(msgs[0].time, /^\d\d:\d\d$/);
    assert.strictEqual(msgs[1].cls, 'board-msg status');
    assert.strictEqual(msgs[1].from, '@parser');
    assert.strictEqual(msgs[1].text, 'Parser worker online');

    // Draft survives a state push (board refresh) while typing.
    await setVal('#board-input', 'Operator: parser looks good');
    await syncState();
    assert.strictEqual(await js('document.querySelector("#board-input").value'), 'Operator: parser looks good');

    // Send → postBoard → manager.postBoardMessage → refreshed board
    await clickSel('#board-overlay [data-action="post-board"]');
    let posted = await takePosted();
    assert.deepStrictEqual(posted, [{ type: 'postBoard', text: 'Operator: parser looks good' }]);
    for (const m of posted) await viewReceiver(m);
    assert.strictEqual(await js('document.querySelector("#board-input").value'), '');
    await waitFor(() => mgr.board.head === 3, 'operator board post stored');
    assert.strictEqual(mgr.board.messages[2].from, 'operator');
    await syncState();
    assert.strictEqual(await qCount('#board-list .board-msg'), 3);
    assert.strictEqual(await qText('#board-list .board-msg:last-child b'), '@operator');
    assert.strictEqual(await qText('#board-list .board-msg:last-child .board-msg-text'), 'Operator: parser looks good');
    assert.strictEqual(await qText('.board-head'), '#3');
    await shot('sidebar-board');

    await pressKey('Escape');
    assert.strictEqual(await qExists('#board-overlay'), false);
    assert.strictEqual(await qText('#quick-actions [data-action="board"] .qa-badge'), '3');
    ok('swarm board drawer lists posts, keeps the draft, posts as @operator, updates head badge');
  }

  // ============================================================ 5. New agent modal
  {
    await takePosted();
    await clickSel('.top-actions [data-action="new"]');
    assert.strictEqual(await qExists('#modal-overlay'), true);
    assert.strictEqual(await qText('#modal-overlay .modal-head h2'), 'Deploy a new agent');
    assert.strictEqual(await qCount('#modal-overlay .role'), core.PRESETS.length);
    assert.strictEqual(await qText('#modal-overlay .role.on .role-name'), 'Feature Builder');
    assert.strictEqual(await qText('#modal-overlay .role-hint'), core.presetOf('feature').tagline);

    // Pick another role
    await clickSel('#modal-overlay .role[data-role="review"]');
    assert.strictEqual(await qText('#modal-overlay .role.on .role-name'), 'Code Reviewer');
    assert.strictEqual(await qText('#modal-overlay .role-hint'), core.presetOf('review').tagline);

    // Folder select: plain first (not git → isolate disabled), then the git repo → isolate checked
    const opts = await js('Array.from(document.querySelectorAll("#f-folder option")).map(function(o){return o.value;})');
    assert.deepStrictEqual(opts, [plainDir, repoDir]);
    assert.strictEqual(await js('document.querySelector("#f-folder").value'), plainDir);
    assert.strictEqual(await js('document.querySelector("#f-isolate").disabled'), true);
    assert.match(await qText('#modal-overlay .hint'), /Not a git repository/);
    await selectOption('#f-folder', repoDir);
    assert.strictEqual(await js('document.querySelector("#f-isolate").disabled'), false);
    assert.strictEqual(await js('document.querySelector("#f-isolate").checked'), true);
    assert.match(await qText('#modal-overlay .hint'), /worktree/);

    // Empty task → toast error, nothing posted
    await takePosted();
    await clickSel('#modal-overlay [data-action="deploy"]');
    assert.strictEqual(await qText('#toast-root .toast.err'), 'Describe what the agent should do.');
    assert.deepStrictEqual(await takePosted(), [], 'no spawnAgent without a task');

    // Fill + deploy
    await setVal('#f-task', 'Fix the auth redirect loop');
    await setVal('#f-title', 'auth-fix');
    await setVal('#f-model', 'opencode/fast-model');
    await shot('sidebar-new-agent');
    await clickSel('#modal-overlay [data-action="deploy"]');
    const posted = await takePosted();
    assert.deepStrictEqual(posted, [
      {
        type: 'spawnAgent',
        payload: {
          role: 'review',
          task: 'Fix the auth redirect loop',
          folder: repoDir,
          isolate: true,
          title: 'auth-fix',
          model: 'opencode/fast-model',
        },
      },
    ]);
    assert.strictEqual(await qExists('#modal-overlay'), false, 'modal closes after deploy');

    // Extension can also ask the webview to open the modal (command palette / toolbar)
    await deliver({ type: 'openNewAgent' });
    assert.strictEqual(await qExists('#modal-overlay'), true);
    assert.strictEqual(await qText('#modal-overlay .modal-head h2'), 'Deploy a new agent');
    assert.strictEqual(await js('document.querySelector("#f-task").value'), '', 'task field cleared after deploy');
    await clickSel('#modal-overlay .modal-head [data-action="close-modal"]');
    assert.strictEqual(await qExists('#modal-overlay'), false);
    ok('new-agent modal: roles, folder/isolate toggle, validation toast, spawnAgent payload, openNewAgent message');
  }

  // ============================================================ 6. Agent log drawer
  {
    await syncState();
    await takePosted();
    await clickSel('#sections .sec[data-section="subagents"] .srow[data-id="ag_tests"] .mini[data-action="log"]');
    let posted = await takePosted();
    assert.deepStrictEqual(posted, [{ type: 'watchLog', id: 'ag_tests' }]);
    assert.strictEqual(await qExists('#log-overlay'), true);
    assert.strictEqual(await qText('#log-overlay .log-head-title'), 'Tests worker');
    assert.match(await qText('#log-overlay .log-role'), /Test Engineer/);

    // Forward watchLog to the manager → it posts the log → deliver → drawer shows the text.
    await forwardPosted(posted);
    const logMsg = await waitFor(() => {
      for (let i = viewMessages.length - 1; i >= 0; i--) {
        const m = viewMessages[i];
        if (m && m.type === 'log' && m.id === 'ag_tests') return m;
      }
      return null;
    }, 'log message from manager');
    await deliver(logMsg);
    assert.strictEqual(await qText('#log-pre'), 'tests worker line 1 all tests passed');
    assert.strictEqual(await qExists('#log-overlay [data-action="clone"]'), true, 'done agents can be run again');
    assert.strictEqual(await qExists('#log-overlay [data-action="delete"]'), true);
    assert.strictEqual(await qExists('#log-overlay [data-action="stop"]'), false);
    await shot('sidebar-log');

    // Copy
    await takePosted();
    await clickSel('#log-overlay [data-action="copy-log"]');
    posted = await takePosted();
    assert.deepStrictEqual(posted, [{ type: 'copyLog', id: 'ag_tests' }]);
    await forwardPosted(posted);
    await waitFor(() => clipboardWrites.length > 0, 'clipboard write');
    assert.match(clipboardWrites[clipboardWrites.length - 1], /all tests passed/);
    const copyToast = await waitFor(() => {
      for (let i = viewMessages.length - 1; i >= 0; i--) {
        const m = viewMessages[i];
        if (m && m.type === 'toast' && /Log copied/.test(m.message || '')) return m;
      }
      return null;
    }, 'copy toast from manager');
    await deliver(copyToast);
    assert.strictEqual(await qText('#toast-root .toast'), 'Log copied to clipboard');

    // Close posts unwatchLog
    await takePosted();
    await clickSel('#log-overlay .drawer-head [data-action="close-modal"]');
    posted = await takePosted();
    assert.deepStrictEqual(posted, [{ type: 'unwatchLog', id: 'ag_tests' }]);
    await forwardPosted(posted);
    assert.strictEqual(await qExists('#log-overlay'), false);
    assert.strictEqual(mgr.watchers.has('ag_tests'), false);

    // Running agent log: Stop button present; extension openLog message opens it directly.
    await deliver({ type: 'openLog', id: 'ag_parser' });
    assert.strictEqual(await qExists('#log-overlay'), true);
    assert.strictEqual(await qText('#log-overlay .log-head-title'), 'Parser worker');
    assert.strictEqual(await qExists('#log-overlay [data-action="stop"]'), true);
    await takePosted();
    await clickSel('#log-overlay .drawer-head [data-action="close-modal"]');
    await forwardPosted();
    ok('agent log drawer: watch/unwatch round-trip, live log text, copy, openLog message');
  }

  // ============================================================ 7. openFile / openExternal / stop-all
  {
    await takePosted();
    // Artifact row → openFile (forwarded → real VS Code open)
    await clickSel('#sections .sec[data-section="artifacts"] .srow[data-path="src/auth.ts"]');
    let posted = await takePosted();
    assert.deepStrictEqual(posted, [{ type: 'openFile', path: 'src/auth.ts', base: repoDir }]);
    await forwardPosted(posted);
    await waitFor(() => shownDocs.some((d) => d.fsPath === path.join(repoDir, 'src/auth.ts')), 'src/auth.ts opened');
    const artifactOpen = shownDocOptions[shownDocOptions.length - 1];
    assert.strictEqual(artifactOpen.preview, true, 'artifact opens in preview mode');
    assert.strictEqual(artifactOpen.viewColumn, -2, 'artifact opens beside the current editor (ViewColumn.Beside)');

    // Modified file row → openFile notes.md
    await clickSel('#sections .sec[data-section="modifiedFiles"] .srow[data-path="notes.md"]');
    posted = await takePosted();
    assert.deepStrictEqual(posted, [{ type: 'openFile', path: 'notes.md', base: repoDir }]);
    await forwardPosted(posted);
    await waitFor(() => shownDocs.some((d) => d.fsPath === path.join(repoDir, 'notes.md')), 'notes.md opened');
    assert.strictEqual(shownDocOptions[shownDocOptions.length - 1].viewColumn, -2, 'modified file also opens beside');

    // Missing file (hostile feed path that doesn't exist) → toast error, nothing opened
    const docsBefore = shownDocs.length;
    await mgr.onMessage({ type: 'openFile', path: 'missing/ghost.ts', base: repoDir });
    assert.strictEqual(shownDocs.length, docsBefore);
    await deliver({ type: 'toast', kind: 'error', message: 'File not found: missing/ghost.ts' });
    assert.strictEqual(await qText('#toast-root .toast.err'), 'File not found: missing/ghost.ts');
    assert.strictEqual(await qExists('#toast-root .toast'), true);

    // Link row → openExternal (only http/https reach the OS)
    await clickSel('#sections .sec[data-section="links"] .srow[data-url="https://opencode.ai/docs"]');
    posted = await takePosted();
    assert.deepStrictEqual(posted, [{ type: 'openExternal', url: 'https://opencode.ai/docs' }]);
    await forwardPosted(posted);
    await waitFor(() => openExternalCalls.includes('https://opencode.ai/docs'), 'external link opened');

    // Stop all / row stop / reveal post the right messages
    await clickSel('#quick-actions [data-action="stop-all"]');
    assert.deepStrictEqual(await takePosted(), [{ type: 'stopAll' }]);
    await clickSel('#sections .sec[data-section="subagents"] .srow[data-id="ag_parser"] .mini[data-action="stop"]');
    assert.deepStrictEqual(await takePosted(), [{ type: 'stopAgent', id: 'ag_parser' }], 'mini Stop must not also open the log');
    assert.strictEqual(await qExists('#log-overlay'), false, 'clicking Stop inside a row must not bubble into Log');
    ok('artifact/modified-file rows open files beside the editor, links open externally, missing file toasts, stop buttons isolated');
  }

  // ============================================================ 8. warning banner
  {
    const bad = mgr.getSnapshot();
    bad.config.executableOk = false;
    bad.config.executable = 'opencode-missing';
    await deliver({ type: 'state', state: bad });
    assert.match(await qText('#warning .banner.err'), /opencode CLI was not found \(opencode-missing\)/);
    await takePosted();
    await clickSel('#warning [data-action="settings"]');
    assert.deepStrictEqual(await takePosted(), [{ type: 'openSettings' }]);
    await syncState();
    assert.strictEqual(await qText('#warning'), '');
    ok('missing-executable warning banner + settings action');
  }

  // ============================================================ 9. token countdown states (warn / crit / estimated / idle / retry / unknown)
  {
    const t = Date.now();
    // ---- warn: 160k of 200k used → 40k left, 20% left, 10k until compaction
    await feedAndShow(
      makeSessions(t, {
        steps: 7,
        context: { used: 160000, limit: 200000, reserve: 30000, trigger: 170000, steps: 7, measured: true },
      }),
      (s) => s.orchestrator && s.orchestrator.context && s.orchestrator.context.remaining === 40000,
      'warn countdown push'
    );
    assert.ok((await qClass('#orchestrator .orch-card')).includes('level-warn'));
    assert.ok((await qClass('.context')).includes('level-warn'));
    assert.strictEqual(await qText('.countdown .count-num'), '40k');
    assert.strictEqual(await qText('.context-side'), 'of 200k · compacts at 170k');
    assert.strictEqual(await qText('.context-foot'), '160k used · 80% of window · 10k until compaction');
    assert.match(await js('document.querySelector(".gauge-fill").style.width'), /^80(\.0)?%$/);
    assert.strictEqual(await qExists('.context .est-tag'), false);

    // ---- crit: 175k used, trigger reached → 25k left, "compacting soon"
    await feedAndShow(
      makeSessions(t + 1000, {
        steps: 9,
        context: { used: 175000, limit: 200000, reserve: 30000, trigger: 170000, steps: 9, measured: true, compacted: false },
      }),
      (s) => s.orchestrator && s.orchestrator.context && s.orchestrator.context.remaining === 25000,
      'crit countdown push'
    );
    assert.ok((await qClass('#orchestrator .orch-card')).includes('level-crit'));
    assert.ok((await qClass('.context')).includes('level-crit'));
    assert.strictEqual(await qText('.countdown .count-num'), '25k');
    assert.strictEqual(await qText('.context-side'), 'of 200k · compacting soon');
    assert.strictEqual(await qText('.context-foot'), '175k used · 88% of window');
    assert.match(await js('document.querySelector(".gauge-fill").style.width'), /^87\.5%$/);
    await shot('sidebar-countdown-critical');

    // ---- estimated: REST usage unavailable → est. tag + estimated remaining-to-compaction
    await feedAndShow(
      makeSessions(t + 2000, {
        context: { used: 52000, limit: 200000, reserve: 30000, trigger: 170000, steps: 3, estimated: true },
      }),
      (s) => s.orchestrator && s.orchestrator.context && s.orchestrator.context.estimated === true,
      'estimated countdown push'
    );
    assert.ok((await qClass('.context')).includes('level-ok'));
    assert.strictEqual(await qExists('.context .est-tag'), true);
    assert.match(await qText('.context-side'), /of 200k · est\. left to compaction: 118k/);
    assert.match(await qAttr('.est-tag', 'title'), /estimated/i);

    // ---- idle orchestrator with last reply
    await feedAndShow(
      makeSessions(t + 3000, {
        status: 'idle',
        outcome: 'succeeded',
        activity: null,
        lastText: 'Auth parser wired up. All tests pass.',
        updatedAt: t + 3000,
      }),
      (s) => s.orchestrator && s.orchestrator.status === 'idle' && s.orchestrator.outcome === 'succeeded',
      'idle orchestrator push'
    );
    assert.match(await qClass('.orch-head .pill'), /\bidle\b/);
    assert.match(await qText('.orch-head .pill'), /Idle/);
    assert.strictEqual(await qExists('.orch-live .pulse'), false);
    assert.ok((await qClass('.orch-live')).includes('quiet'));
    assert.strictEqual(await qText('.orch-live .live-text'), 'Auth parser wired up. All tests pass.');
    assert.strictEqual(await qText('#subtitle'), 'Orchestrator idle · 9 subagents · 1 running · 1 queued');

    // ---- retry state
    await feedAndShow(
      makeSessions(t + 4000, {
        status: 'retry',
        activity: { kind: 'retry', detail: 'rate limited', since: t + 2000 },
        updatedAt: t + 4000,
      }),
      (s) => s.orchestrator && s.orchestrator.status === 'retry',
      'retry orchestrator push'
    );
    assert.match(await qClass('.orch-head .pill'), /\bretry\b/);
    assert.strictEqual(await qText('.orch-head .pill'), 'Retrying');
    assert.strictEqual(await qText('.orch-live .live-text'), 'Retrying · rate limited');
    assert.strictEqual(await qExists('.orch-live .pulse'), true);

    // ---- permission activity overrides the line
    await feedAndShow(
      makeSessions(t + 5000, {
        activity: { kind: 'permission', detail: 'shell rm -rf', since: t + 3000 },
        updatedAt: t + 5000,
      }),
      (s) => s.orchestrator && s.orchestrator.activity && s.orchestrator.activity.kind === 'permission',
      'permission activity push'
    );
    assert.ok((await qClass('.orch-live')).includes('warn'));
    assert.strictEqual(await qText('.orch-live .live-text'), 'Waiting for permission · shell rm -rf');

    // ---- orchestrator without a context window → unknown meter, token totals fallback
    await feedAndShow(
      makeSessions(t + 6000, {
        steps: 0,
        context: null,
        tokens: { input: 800, output: 150, cache: { read: 0, write: 0 } },
        updatedAt: t + 6000,
      }),
      (s) => s.orchestrator && s.orchestrator.context === null,
      'no-context push'
    );
    assert.ok((await qClass('#orchestrator .orch-card')).includes('level-unknown'));
    assert.ok((await qClass('.context')).includes('level-unknown'));
    assert.strictEqual(await qText('.countdown .count-num'), '—');
    assert.strictEqual(await qText('.context-side'), 'context window pending usage');
    assert.strictEqual(await qText('.context-foot'), '800 in · 150 out');
    assert.strictEqual(await qExists('.meta-chip.model'), true);

    ok('token countdown: ok → warn → crit → estimated → idle → retry → permission → context-unknown');
  }

  // ============================================================ 10. hostile strings are escaped
  {
    const t = Date.now();
    const evilTitle = '<img src=x onerror="window.__xss=1"> Ship';
    const evilText = '<script>window.__xss=2</script> reply';
    const evilTool = '<b onmouseover="window.__xss=3">edit</b>';
    const evilDetail = '<svg onload="window.__xss=4">';
    const evilFile = 'src/<img src=x onerror="window.__xss=5">.ts';
    const evilLink = 'https://example.com/<script>window.__xss=6</script>';
    const evilQuestion = '<img src=x onerror="window.__xss=7"> which db?';
    mgr.board.setTitle('<img src=x onerror="window.__xss=8"> title');
    mgr.postBoardMessage({ text: '<img src=x onerror="window.__xss=9"> board post', from: 'coordinator' });
    await feedAndShow(
      makeSessions(t, {
        title: evilTitle,
        lastText: evilText,
        activity: { kind: 'tool', tool: evilTool, detail: evilDetail, since: t - 1000 },
        files: [evilFile, 'src/auth.ts'],
        links: [evilLink, 'https://github.com/acme/repo/pull/9'],
        questions: [{ text: evilQuestion, ts: t }],
        skills: ['<b>skill</b>'],
        updatedAt: t,
      }),
      (s) => s.orchestrator && /__xss=1/.test(s.orchestrator.title) && s.board && /__xss=8/.test(s.board.title || ''),
      'hostile feed push'
    );
    await sleep(120);
    assert.strictEqual(await js('typeof window.__xss'), 'undefined', 'no injected script executed');
    assert.strictEqual(await qCount('#app img'), 0, 'no <img> element may be injected into the sidebar');
    assert.strictEqual(await qCount('#app script'), 0, 'no <script> element may be injected into the sidebar');
    assert.strictEqual(await qCount('#app svg'), 0, 'no <svg> element may be injected into the sidebar');
    assert.strictEqual(await qCount('#app b'), 0, 'no <b> element may be injected into content rows');
    assert.strictEqual(await js('document.querySelectorAll("#app [onerror], #app [onload], #app [onmouseover]").length'), 0);
    assert.strictEqual(await qText('.orch-title'), evilTitle);
    assert.strictEqual(await qText('.orch-live .live-text'), 'Running ' + evilTool + ' · ' + evilDetail);
    assert.ok((await qText('#sections .sec[data-section="artifacts"]')).includes(evilFile), 'hostile file path rendered literally');
    assert.ok((await qText('#sections .sec[data-section="links"]')).includes('example.com/<script>window.__xss=6</script>'));
    assert.ok((await qText('#sections .sec[data-section="sideQuestions"]')).includes(evilQuestion));
    assert.ok(
      (await qText('#sections .sec[data-section="goals"]')).includes('<img src=x onerror="window.__xss=8"> title'),
      'hostile board title is rendered literally in Goals'
    );
    assert.match(await qText('#sections .sec[data-section="skills"]'), /<b>skill<\/b>/);

    // Board drawer escapes too
    await clickSel('.top-actions [data-action="board"]');
    assert.match(await qText('#board-overlay .log-head-title'), /<img src=x onerror="window\.__xss=8"> title #\d+/);
    const lastBoard = await qText('#board-list .board-msg:last-child .board-msg-text');
    assert.strictEqual(lastBoard, '<img src=x onerror="window.__xss=9"> board post');
    assert.strictEqual(await qCount('#board-overlay img'), 0);
    await pressKey('Escape');
    assert.strictEqual(await js('typeof window.__xss'), 'undefined');
    ok('hostile orchestrator/board/file/link/question strings are escaped everywhere (no HTML injection)');
  }

  // ============================================================ 11. no orchestrator observed → install plugin card
  {
    const t = Date.now();
    await feedAndShow(
      makeSessions(t, null).filter((s) => ['ses_worker', 'ses_tests', 'ses_failed'].includes(s.sessionID)),
      (s) => s.orchestrator === null && s.sessions && s.sessions.length === 3,
      'agent-sessions-only feed push'
    );
    assert.strictEqual(await qExists('#orchestrator .orch-missing'), true);
    assert.match(await qText('.orch-missing-text'), /No orchestrator session observed/);
    assert.match(await qText('.orch-missing-text'), /bridge live/);
    assert.strictEqual(await qText('.orch-missing [data-action="install-plugin"]'), 'Install plugin');
    assert.strictEqual(await qText('#subtitle'), '1 running · 1 queued');
    await takePosted();
    await clickSel('.orch-missing [data-action="install-plugin"]');
    const posted = await takePosted();
    assert.deepStrictEqual(posted, [{ type: 'installPlugin' }]);
    await forwardPosted(posted);
    assert.ok(executedCommands.some((c) => c.id === 'agentDeck.installSwarmPlugin'), 'install plugin command dispatched');
    ok('missing-orchestrator card appears for agent-only feeds; Install plugin dispatches the command');
  }

  // ============================================================ 12. page errors
  assert.deepStrictEqual(cdp.pageErrors, [], 'page must not throw: ' + JSON.stringify(cdp.pageErrors));
  const badConsole = cdp.consoleErrors.filter((e) => !/favicon/i.test(e));
  assert.deepStrictEqual(badConsole, [], 'console must stay clean: ' + JSON.stringify(badConsole));
  ok('no uncaught page errors or console errors');
}

console.log('Agent Deck sidebar UI');

main()
  .then(() => {
    console.log('\nUI TEST PASSED (' + checks.length + ' checks)');
  })
  .catch(async (err) => {
    failed = true;
    console.error('\nUI TEST FAILED: ' + (err && err.stack ? err.stack : err));
    if (cdp && cdp.pageErrors.length) console.error('page errors:', cdp.pageErrors);
    if (cdp && cdp.consoleErrors.length) console.error('console errors:', cdp.consoleErrors);
    if (cdp) {
      try {
        const diag = await cdp.eval(
          'JSON.stringify({err: window.__err || null, posted: window.__posted, sub: (document.querySelector("#subtitle") || {}).textContent, idleHidden: (document.querySelector("#idle") || {}).hidden, orchHtml: ((document.querySelector("#orchestrator") || {}).innerHTML || "").slice(0, 160), bodyStart: (document.body ? document.body.innerText : "").slice(0, 300)})'
        );
        console.error('page diag:', diag);
      } catch (e) {
        console.error('page diag failed:', e.message);
      }
    }
  })
  .finally(async () => {
    try {
      if (chromeProc) chromeProc.kill();
    } catch (e) {
      /* ignore */
    }
    try {
      if (mgr) mgr.shutdown();
    } catch (e) {
      /* ignore */
    }
    await sleep(150);
    process.exit(failed ? 1 : 0);
  });
