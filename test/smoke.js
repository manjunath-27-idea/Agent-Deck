'use strict';

/**
 * End-to-end smoke test for Agent Deck.
 * Boots the real extension.js against a mocked `vscode` module and drives the
 * real opencode CLI: single run, FIFO queue (maxParallel=1), follow-up on the
 * same session, and git-worktree isolation.
 *
 * Run: node test/smoke.js
 */

const assert = require('assert');
const Module = require('module');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const tmpRoot = fs.mkdtempSync(path.join(path.join(os.tmpdir()), 'agent-deck-smoke-'));
const storageDir = path.join(tmpRoot, 'storage');
const workDir = path.join(tmpRoot, 'plain-project');
const repoDir = path.join(tmpRoot, 'git-project');
fs.mkdirSync(storageDir, { recursive: true });
fs.mkdirSync(workDir, { recursive: true });
fs.mkdirSync(repoDir, { recursive: true });

// ----------------------------------------------------------- mock `vscode`

const disposables = [];
const disposable = () => ({ dispose() {} });
const listeners = {};
const memento = new Map();

const configValues = {
  executable: '',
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
  Uri: {
    file: (p) => ({ fsPath: p, scheme: 'file' }),
    joinPath: (base, ...parts) => ({ fsPath: path.join(base.fsPath, ...parts), scheme: 'file' }),
  },
  env: { openExternal: () => Promise.resolve(true) },
  workspace: {
    workspaceFolders: [{ uri: { fsPath: workDir }, name: 'plain-project' }, { uri: { fsPath: repoDir }, name: 'git-project' }],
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
    showOpenDialog: () => Promise.resolve(undefined),
  },
  commands: {
    registerCommand: (id, fn) => {
      listeners['cmd:' + id] = fn;
      return disposable();
    },
    executeCommand: () => Promise.resolve(undefined),
  },
  window2: null,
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
  const limit = timeoutMs || 120000;
  const t0 = Date.now();
  while (Date.now() - t0 < limit) {
    const v = await fn();
    if (v) return v;
    await sleep(150);
  }
  throw new Error('Timed out waiting for ' + label);
}

function git(args, cwd) {
  return cp.execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function findAgent(mgr, title) {
  const a = mgr.agents.find((x) => x.title === title);
  if (!a) throw new Error('Agent not found: ' + title + ' (have: ' + mgr.agents.map((x) => x.title).join(', ') + ')');
  return a;
}

const settled = (a) => a.status !== 'running' && a.status !== 'queued';

function dump(a) {
  return JSON.stringify(
    { title: a.title, status: a.status, error: a.error, exitCode: a.exitCode, turns: a.turns, log: a._logDump },
    null,
    2
  );
}

let failed = false;

async function main() {
  console.log('Temp workspace:', tmpRoot);
  console.log('Resolved executable:', JSON.stringify(ext.resolveExecutable()));
  assert.ok(ext.resolveExecutable().cmd.toLowerCase().endsWith('opencode.exe'), 'opencode.exe not resolved');

  const mgr = new ext.AgentManager(context);
  mgr.provider = { ready: true, view: {}, post() {} };
  await mgr.refreshFolders();
  assert.deepStrictEqual(
    mgr.foldersInfo.map((f) => [f.name, f.isGit]),
    [['plain-project', false], ['git-project', false]]
  );

  // --- 1. single run -------------------------------------------------------
  const t0 = Date.now();
  mgr.spawnAgent({ role: 'review', task: 'Reply with exactly: pong', folder: workDir, isolate: false, title: 'smoke-single' });
  const one = findAgent(mgr, 'smoke-single');
  await waitFor(() => settled(one), 'smoke-single');
  if (one.status !== 'done') throw new Error('single run failed: ' + dump(one));
  const logOne = mgr.readLog(one.id);
  assert.match(one.sessionID || '', /^ses_/);
  assert.match(logOne, /pong/);
  assert.ok(one.tokens && one.tokens.input > 0 && one.tokens.output > 0, 'tokens not captured');
  console.log(`  ok  single run finished in ${((Date.now() - t0) / 1000).toFixed(1)}s, session ${one.sessionID}, tokens in=${one.tokens.input}`);

  // --- 2. follow-up resumes the same session -------------------------------
  const followStart = Date.now();
  mgr.followUp(one.id, 'Reply with exactly: pong-again');
  assert.ok(one.turns >= 1 && (one.status === 'running' || one.status === 'queued'), 'follow-up should start or queue');
  await waitFor(() => settled(one) && one.turns === 2, 'follow-up');
  if (one.status !== 'done') throw new Error('follow-up failed: ' + dump(one));
  assert.match(mgr.readLog(one.id), /pong-again/);
  assert.strictEqual(one.sessionID && one.sessionID.length > 4, true);
  console.log(`  ok  follow-up finished in ${((Date.now() - followStart) / 1000).toFixed(1)}s, turns=${one.turns}`);

  // --- 3. FIFO queue with maxParallel = 1 ----------------------------------
  configValues.maxParallel = 1;
  mgr.spawnAgent({ role: 'docs', task: 'Reply with exactly: alpha', folder: workDir, isolate: false, title: 'queue-A' });
  mgr.spawnAgent({ role: 'docs', task: 'Reply with exactly: beta', folder: workDir, isolate: false, title: 'queue-B' });
  const a = findAgent(mgr, 'queue-A');
  const b = findAgent(mgr, 'queue-B');
  await sleep(600);
  assert.strictEqual(a.status, 'running', 'A should hold the single slot');
  assert.strictEqual(b.status, 'queued', 'B should wait in the queue');
  const snapQueued = mgr.getSnapshot();
  assert.strictEqual(snapQueued.counts.running, 1);
  assert.strictEqual(snapQueued.counts.queued, 1);
  await waitFor(() => settled(a) && settled(b), 'queue drain');
  if (a.status !== 'done' || b.status !== 'done') throw new Error('queue run failed: ' + dump(a) + ' ' + dump(b));
  assert.ok(a.startedAt <= b.startedAt, 'FIFO order violated: A should have started first');
  assert.ok(b.startedAt >= a.endedAt - 50, 'B started before A finished (maxParallel=1 violated)');
  assert.match(mgr.readLog(a.id), /alpha/);
  assert.match(mgr.readLog(b.id), /beta/);
  console.log(`  ok  queue: A ran first, B waited then finished (maxParallel=1 respected)`);

  // --- 4. git worktree isolation -------------------------------------------
  git(['init', '-q'], repoDir);
  git(['config', 'user.email', 'smoke@example.test'], repoDir);
  git(['config', 'user.name', 'Agent Deck Smoke'], repoDir);
  git(['config', 'commit.gpgsign', 'false'], repoDir);
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# smoke repo\n');
  git(['add', 'README.md'], repoDir);
  git(['commit', '-q', '-m', 'init'], repoDir);
  await mgr.refreshFolders();
  assert.strictEqual(mgr.foldersInfo.find((f) => f.name === 'git-project').isGit, true);

  mgr.spawnAgent({ role: 'research', task: 'Reply with exactly: worktree-ok', folder: repoDir, isolate: true, title: 'smoke-worktree' });
  const wtAgent = findAgent(mgr, 'smoke-worktree');
  await waitFor(() => settled(wtAgent), 'worktree run');
  if (wtAgent.status !== 'done') throw new Error('worktree run failed: ' + dump(wtAgent));
  assert.ok(wtAgent.worktree && wtAgent.worktree.path && wtAgent.worktree.branch);
  assert.ok(fs.existsSync(wtAgent.worktree.path), 'worktree folder missing');
  assert.ok(fs.existsSync(path.join(wtAgent.worktree.path, 'README.md')), 'worktree is missing repo files');
  assert.match(wtAgent.worktree.branch, /^agent\/smoke-worktree-[a-z0-9]+$/);
  const wl = git(['worktree', 'list', '--porcelain'], repoDir).replace(/\\/g, '/').toLowerCase();
  const normWt = wtAgent.worktree.path.replace(/\\/g, '/').toLowerCase();
  assert.ok(wl.includes(normWt), 'git worktree list missing worktree:\n' + wl + '\nwant path: ' + normWt);
  const branches = git(['branch', '--list', 'agent/*'], repoDir);
  assert.ok(branches.includes(wtAgent.worktree.branch), 'branch not created');
  assert.ok(!fs.existsSync(path.join(repoDir, 'SOMETHING_AGENT_CREATED')), 'sanity');
  console.log(`  ok  worktree isolation: ${wtAgent.worktree.branch} -> ${wtAgent.worktree.path}`);

  // --- 5. delete + state snapshot ------------------------------------------
  const before = mgr.getSnapshot().agents.length;
  mgr.deleteAgent(wtAgent.id);
  assert.strictEqual(mgr.getSnapshot().agents.length, before - 1);
  assert.ok(!fs.existsSync(path.join(storageDir, 'logs', wtAgent.id + '.log')));
  assert.ok(fs.existsSync(wtAgent.worktree.path), 'deleting a card must not delete the worktree');
  console.log('  ok  delete removes card + logs but keeps worktree on disk');

  mgr.shutdown();
}

main()
  .then(() => {
    console.log('\nSMOKE TEST PASSED');
  })
  .catch((err) => {
    failed = true;
    console.error('\nSMOKE TEST FAILED:', err && err.stack ? err.stack : err);
  })
  .finally(async () => {
    await sleep(300);
    for (const dir of [workDir, repoDir, path.join(storageDir, 'worktrees')]) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (e) {
        /* ignore cleanup locks */
      }
    }
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch (e) {
      /* ignore cleanup locks */
    }
    process.exit(failed ? 1 : 0);
  });
