'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const core = require('../lib/core');
const { SwarmBoard, parseMentions, sanitizeWorkerName } = require('../lib/swarm');
const bridge = require('../lib/bridge');

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log('  ok  ' + name);
}

console.log('Agent Deck core');

test('presets have unique ids and complete fields', () => {
  assert.ok(core.PRESETS.length >= 8);
  const ids = new Set();
  for (const p of core.PRESETS) {
    assert.ok(!ids.has(p.id), 'duplicate preset id ' + p.id);
    ids.add(p.id);
    for (const key of ['label', 'glyph', 'color', 'tagline', 'placeholder', 'prompt']) {
      assert.ok(p[key], p.id + ' missing ' + key);
    }
  }
  assert.strictEqual(core.presetOf('nope').id, 'custom');
  assert.strictEqual(core.presetOf('review').id, 'review');
});

test('read-only roles stay read-only', () => {
  assert.match(core.presetOf('review').prompt, /READ-ONLY/);
  assert.match(core.presetOf('research').prompt, /do not create, edit or delete/i);
  assert.match(core.presetOf('docs').prompt, /Do NOT change runtime code/);
});

test('presetList hides internal prompt text', () => {
  const list = core.presetList();
  assert.ok(list.length > 0);
  for (const p of list) {
    assert.strictEqual(p.prompt, undefined);
    assert.ok(p.label && p.id);
  }
});

test('slugify produces safe branch/folder names', () => {
  assert.strictEqual(core.slugify('Add a Dark-Mode Toggle!'), 'add-a-dark-mode-toggle');
  assert.strictEqual(core.slugify('   '), 'task');
  assert.strictEqual(core.slugify('///'), 'task');
  assert.ok(core.slugify('x'.repeat(200)).length <= 32);
  assert.ok(!/-$/.test(core.slugify('hello '.repeat(20))));
});

test('deriveTitle uses first non-empty line and strips markdown', () => {
  assert.strictEqual(core.deriveTitle('\n\n# Fix **login** bug\nmore'), 'Fix login bug');
  assert.strictEqual(core.deriveTitle('   '), 'Untitled task');
  const long = core.deriveTitle('a'.repeat(100));
  assert.strictEqual(long.length, 60);
  assert.ok(long.endsWith('…'));
});

test('buildRunArgs puts prompt last and preserves newlines', () => {
  const prompt = 'Line one\nLine "two" & three';
  const args = core.buildRunArgs({ prompt, autoApprove: true, title: 't', model: 'm/x', extraArgs: ['--foo', '', 3] });
  assert.deepStrictEqual(args, ['run', '--format', 'json', '--auto', '--model', 'm/x', '--title', 't', '--foo', prompt]);
  assert.strictEqual(args[args.length - 1], prompt);
});

test('buildRunArgs supports session, no auto, empty flags', () => {
  const args = core.buildRunArgs({ prompt: 'hi', autoApprove: false, sessionID: 'ses_1' });
  assert.deepStrictEqual(args, ['run', '--format', 'json', '--session', 'ses_1', 'hi']);
});

test('parseEventLine handles text, tool, step_finish, error and junk', () => {
  const text = core.parseEventLine(
    JSON.stringify({ type: 'text', sessionID: 'ses_abc', part: { text: '  pong  ' } })
  );
  assert.deepStrictEqual(text, { kind: 'text', sessionID: 'ses_abc', text: 'pong' });

  const tool = core.parseEventLine(
    JSON.stringify({
      type: 'tool_use',
      sessionID: 'ses_abc',
      part: { tool: 'write', state: { status: 'completed', input: { content: 'hi', path: 'C:\\proj\\hello.txt' } } },
    })
  );
  assert.strictEqual(tool.kind, 'tool');
  assert.strictEqual(tool.tool, 'write');
  assert.match(tool.input, /"content":"hi"/);
  assert.strictEqual(tool.detail, 'C:\\proj\\hello.txt');
  assert.strictEqual(core.toolSummary({ command: 'npm   test' }), 'npm test');
  assert.strictEqual(core.toolSummary({ a: 1 }), '{"a":1}');
  assert.strictEqual(core.toolSummary(undefined), '');

  const fin = core.parseEventLine(
    JSON.stringify({ type: 'step_finish', part: { tokens: { input: 5, output: 2 }, cost: 0.001 } })
  );
  assert.strictEqual(fin.kind, 'step_finish');
  assert.deepStrictEqual(fin.tokens, { input: 5, output: 2 });
  assert.strictEqual(fin.cost, 0.001);

  const err = core.parseEventLine(JSON.stringify({ type: 'error', error: { data: { message: 'boom' } } }));
  assert.strictEqual(err.kind, 'error');
  assert.strictEqual(err.text, 'boom');

  const empty = core.parseEventLine(JSON.stringify({ type: 'step_start', sessionID: 'ses_abc' }));
  assert.strictEqual(empty.kind, 'ignore');
  assert.strictEqual(empty.sessionID, 'ses_abc');

  const raw = core.parseEventLine('not json at all');
  assert.strictEqual(raw.kind, 'raw');
  assert.strictEqual(raw.text, 'not json at all');

  assert.strictEqual(core.parseEventLine('42').kind, 'ignore');
});

test('accumulateTokens sums steps including cache reads', () => {
  let t = core.accumulateTokens(null, { input: 100, output: 20, cache: { read: 50, write: 9 } });
  t = core.accumulateTokens(t, { input: 10, output: 5, reasoning: 3, cache: { read: 7 } });
  assert.deepStrictEqual(t, { input: 110, output: 25, reasoning: 3, cacheRead: 57 });
  assert.strictEqual(core.formatTokens(null), '');
  assert.strictEqual(core.formatTokens(t), '110 in · 25 out');
});

test('formatDuration is compact and human readable', () => {
  assert.strictEqual(core.formatDuration(500), '1s');
  assert.strictEqual(core.formatDuration(65000), '1m 05s');
  assert.strictEqual(core.formatDuration(3725000), '1h 02m');
});

test('expandHome expands leading tilde only', () => {
  assert.strictEqual(core.expandHome('~'), os.homedir());
  assert.strictEqual(core.expandHome('~/proj'), path.join(os.homedir(), 'proj'));
  assert.strictEqual(core.expandHome('C:\\work'), 'C:\\work');
});

test('swarm board stores posts, mentions, read ranges, summary and persistence', () => {
  assert.deepStrictEqual(parseMentions('@parser please check; email me@example.com and @all, @parser again'), ['parser', 'all']);
  assert.strictEqual(sanitizeWorkerName('@parser-1'), 'parser-1');
  assert.strictEqual(sanitizeWorkerName('bad name'), '');
  const b = new SwarmBoard();
  b.setTitle('  Fix   auth  ');
  assert.strictEqual(b.title, 'Fix auth');
  const m1 = b.post({ text: '@parser @tests start now', from: 'coordinator' });
  assert.strictEqual(m1.seq, 1);
  assert.deepStrictEqual(m1.mentions, ['parser', 'tests']);
  const m2 = b.post({ text: 'no mention here', from: 'operator' });
  assert.strictEqual(m2.from, 'operator');
  const sys = b.post({ text: '@coordinator system note', from: 'system', kind: 'system' });
  assert.deepStrictEqual(sys.mentions, []);
  assert.throws(() => b.post({ text: '   ', from: 'operator' }), /required/);
  const read = b.read({ since: 1, limit: 10 });
  assert.deepStrictEqual(read.messages.map((m) => m.seq), [2, 3]);
  const sum = b.summary();
  assert.strictEqual(sum.head, 3);
  assert.strictEqual(sum.count, 3);
  assert.strictEqual(sum.last.from, 'system');
  assert.ok(sum.last.preview.length <= 120);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-board-')), 'board.json');
  assert.strictEqual(b.save(file), true);
  const loaded = SwarmBoard.fromFile(file);
  assert.strictEqual(loaded.title, 'Fix auth');
  assert.strictEqual(loaded.head, 3);
  assert.ok(loaded.messages[0].text.includes('@parser'));
  assert.strictEqual(new SwarmBoard().summary().last, null);
});

test('bridge discovery file writes, reads and only removes its own record', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-bridge-')), 'bridge.json');
  assert.strictEqual(bridge.readBridge(file), null);
  const info = { port: 43210, token: 'tok-a', url: 'http://127.0.0.1:43210/?token=tok-a' };
  bridge.writeBridge(info, file);
  const got = bridge.readBridge(file);
  assert.strictEqual(got.port, 43210);
  assert.strictEqual(got.token, 'tok-a');
  assert.strictEqual(got.pid, process.pid);
  assert.strictEqual(bridge.removeBridge({ port: 1, token: 'other' }, file), false);
  assert.ok(bridge.readBridge(file));
  assert.strictEqual(bridge.removeBridge(info, file), true);
  assert.strictEqual(bridge.readBridge(file), null);
  assert.strictEqual(bridge.removeBridge(info, file), false);
});

// ------------------------------------------------------------ session feed helpers

const sessionsLib = require('../lib/sessions');

test('contextMeter counts tokens down to 0 and flags warn / crit near compaction', () => {
  const ok = sessionsLib.contextMeter({ used: 41500, limit: 200000, reserve: 30000, trigger: 170000, steps: 4 });
  assert.strictEqual(ok.remaining, 158500);
  assert.strictEqual(ok.remainingToTrigger, 128500);
  assert.strictEqual(ok.percent, 21);
  assert.strictEqual(ok.leftPercent, 79);
  assert.strictEqual(ok.level, 'ok');
  assert.strictEqual(ok.trigger, 170000);

  // trigger defaults to limit - reserve
  const derived = sessionsLib.contextMeter({ used: 1000, limit: 100000, reserve: 20000 });
  assert.strictEqual(derived.trigger, 80000);
  assert.strictEqual(derived.remaining, 99000);

  const warn = sessionsLib.contextMeter({ used: 160000, limit: 200000, trigger: 170000 });
  assert.strictEqual(warn.leftPercent, 20);
  assert.strictEqual(warn.level, 'warn');
  assert.strictEqual(warn.remainingToTrigger, 10000);

  const crit = sessionsLib.contextMeter({ used: 172000, limit: 200000, trigger: 170000 });
  assert.strictEqual(crit.remaining, 28000);
  assert.strictEqual(crit.remainingToTrigger, 0);
  assert.strictEqual(crit.level, 'crit');

  const never = sessionsLib.contextMeter({ used: 900000, limit: 200000, trigger: 170000 });
  assert.strictEqual(never.remaining, 0, 'remaining must never go negative');
  assert.strictEqual(never.level, 'crit');

  const unknown = sessionsLib.contextMeter({ used: 500 });
  assert.strictEqual(unknown.remaining, null);
  assert.strictEqual(unknown.level, 'unknown');
});

test('contextUsed / normalizeTokens handle flat and nested cache shapes', () => {
  assert.strictEqual(sessionsLib.contextUsed({ input: 10, cacheRead: 20, cacheWrite: 5 }), 35);
  assert.deepStrictEqual(sessionsLib.normalizeTokens({ input: 10, cache: { read: 20, write: 5 } }), {
    input: 10,
    output: 0,
    reasoning: 0,
    cacheRead: 20,
    cacheWrite: 5,
  });
  assert.strictEqual(sessionsLib.contextUsed({ input: 10, cache: { read: 20, write: 5 } }), 35);
});

test('normalizeSession sanitizes the plugin feed and computes the countdown context', () => {
  const s = sessionsLib.normalizeSession({
    sessionID: 'ses_1',
    title: '  Fix   auth  ',
    directory: 'C:\\work\\app',
    status: 'busy',
    model: { providerID: 'opencode', id: 'm1', variant: 'high' },
    tokens: { input: 100, output: 50, cache: { read: 2000, write: 0 } },
    context: { used: 50000, limit: 200000, reserve: 30000, trigger: 170000, steps: 3 },
    files: ['a.ts', 'a.ts', { path: 'b.md' }, 'assets/pic.png', '..\\x\\y.pdf'],
    links: ['https://github.com/o/r/pull/7', 'javascript:alert(1)', 'https://example.com/docs'],
    skills: ['frontend-design', { name: 'frontend-design' }, { name: 'docs' }],
    questions: [{ text: 'Which DB?', ts: 123 }],
    activity: { kind: 'tool', tool: 'edit', detail: 'a.ts', since: 99 },
    usedSwarm: true,
  });
  assert.strictEqual(s.sessionID, 'ses_1');
  assert.strictEqual(s.title, 'Fix auth');
  assert.strictEqual(s.status, 'busy');
  assert.strictEqual(s.model, 'opencode/m1');
  assert.deepStrictEqual(s.tokens, { input: 100, output: 50, reasoning: 0, cacheRead: 2000, cacheWrite: 0 });
  assert.strictEqual(s.context.remaining, 150000);
  assert.strictEqual(s.context.level, 'ok');
  assert.deepStrictEqual(s.files.map((f) => f.path), ['a.ts', 'b.md', 'assets/pic.png', '../x/y.pdf']);
  assert.deepStrictEqual(s.links, ['https://github.com/o/r/pull/7', 'https://example.com/docs']);
  assert.deepStrictEqual(s.skills.map((k) => k.name), ['frontend-design', 'docs']);
  assert.strictEqual(s.questions[0].text, 'Which DB?');
  assert.strictEqual(s.usedSwarm, true);
  assert.strictEqual(sessionsLib.normalizeSession({}).sessionID, '');
  assert.strictEqual(sessionsLib.normalizeSession({ sessionID: 'x', context: { used: 5 } }).context, null);
});

test('pickOrchestrator prefers swarm usage, workspace directory, busy, newest — never agent sessions', () => {
  const now = Date.now();
  const list = [
    { sessionID: 'worker', directory: 'C:/ws', status: 'busy', updatedAt: now, usedSwarm: false, parentID: null },
    { sessionID: 'other', directory: 'C:/elsewhere', status: 'idle', updatedAt: now + 5 },
    { sessionID: 'main', directory: 'C:/ws', status: 'idle', updatedAt: now - 10, usedSwarm: true },
    { sessionID: 'child', directory: 'C:/ws', status: 'busy', updatedAt: now + 9, parentID: 'main' },
  ];
  const picked = sessionsLib.pickOrchestrator(list, {
    excludeSessionIDs: ['worker'],
    directories: ['C:\\ws'],
  });
  assert.strictEqual(picked.sessionID, 'main', 'usedSwarm + workspace wins');
  const noSwarm = list.filter((s) => s.sessionID !== 'main');
  // Top-level sessions beat child sessions (other is idle in another dir, child is busy in the workspace).
  assert.strictEqual(
    sessionsLib.pickOrchestrator(noSwarm, { excludeSessionIDs: ['worker'], directories: ['C:/ws'] }).sessionID,
    'other'
  );
  // Without the parent link, the busy session in the workspace wins over the newer session elsewhere.
  const flattened = list.filter((s) => s.sessionID !== 'main' && s.sessionID !== 'worker').map((s) =>
    s.sessionID === 'child' ? { ...s, parentID: null } : s
  );
  assert.strictEqual(
    sessionsLib.pickOrchestrator(flattened, { excludeSessionIDs: ['worker'], directories: ['C:/ws'] }).sessionID,
    'child'
  );
  assert.strictEqual(
    sessionsLib.pickOrchestrator(noSwarm, { excludeSessionIDs: ['worker'], directories: ['C:/ws'], preferredId: 'other' }).sessionID,
    'other',
    'explicit coordinator session preferred'
  );
  assert.strictEqual(sessionsLib.pickOrchestrator(list, { excludeSessionIDs: ['worker', 'main', 'child', 'other'] }), null);
  assert.strictEqual(sessionsLib.pickOrchestrator([], {}), null);
});

test('deriveSections groups sessions and agents like the sidebar', () => {
  const base = Date.now();
  const orchestrator = sessionsLib.normalizeSession({
    sessionID: 'ses_main',
    title: 'Ship the auth fix',
    directory: 'C:/ws',
    model: { providerID: 'opencode', id: 'big' },
    status: 'busy',
    updatedAt: base,
    files: ['src/auth.ts', 'README.md', 'design/logo.png'],
    links: ['https://github.com/o/r/pull/12', 'https://opencode.ai/docs'],
    skills: ['frontend-design'],
    questions: [{ text: 'OAuth or magic link?', ts: base }],
    context: { used: 1000, limit: 100000, trigger: 85000, steps: 2 },
  });
  const childSession = sessionsLib.normalizeSession({
    sessionID: 'ses_child',
    title: 'Research auth libs',
    parentID: 'ses_main',
    status: 'idle',
    outcome: 'succeeded',
    updatedAt: base - 50,
    context: { used: 500, limit: 100000 },
  });
  const workerSession = sessionsLib.normalizeSession({
    sessionID: 'ses_worker',
    title: 'Worker parser',
    directory: 'C:/ws',
    status: 'busy',
    updatedAt: base - 20,
    activity: { kind: 'tool', tool: 'edit', detail: 'src/parser.ts', since: base },
    context: { used: 30000, limit: 100000, trigger: 85000 },
  });
  const agents = [
    {
      id: 'ag_1',
      title: 'Parser worker',
      task: 'Build the parser',
      role: 'feature',
      roleLabel: 'Builder',
      roleGlyph: '⚒',
      status: 'running',
      sessionID: 'ses_worker',
      swarm: { name: 'parser', killed: false },
      startedAt: base - 1000,
      createdAt: base - 1000,
      updatedAt: base,
      queuedCount: 0,
    },
    {
      id: 'ag_2',
      title: 'Tests worker',
      task: 'Write the tests',
      role: 'tests',
      status: 'done',
      sessionID: 'ses_done',
      swarm: { name: 'tests', killed: false },
      createdAt: base - 5000,
      updatedAt: base - 100,
      queuedCount: 2,
    },
    { id: 'ag_3', title: 'Queued agent', task: 'Later', role: 'fix', status: 'queued', createdAt: base, updatedAt: base, queuedCount: 0 },
  ];
  const sec = sessionsLib.deriveSections({
    orchestrator,
    sessions: [orchestrator, childSession, workerSession],
    agents,
    boardTitle: 'Auth fix swarm',
  });
  assert.ok(sec.artifacts.some((a) => a.path === 'src/auth.ts' && a.kind === 'artifact'));
  assert.ok(sec.documents.some((d) => d.name === 'README.md'));
  assert.ok(sec.uploads.some((u) => u.name === 'logo.png'));
  assert.deepStrictEqual(sec.links.map((l) => l.url), ['https://github.com/o/r/pull/12', 'https://opencode.ai/docs']);
  assert.deepStrictEqual(sec.pullRequests.map((p) => p.url), ['https://github.com/o/r/pull/12']);
  assert.strictEqual(sec.skills[0].name, 'frontend-design');
  assert.strictEqual(sec.questions[0].text, 'OAuth or magic link?');
  assert.strictEqual(sec.goals[0].text, 'Auth fix swarm');
  assert.ok(sec.goals.some((g) => g.source === '@parser' && /Build the parser/.test(g.text)));

  // Subagents: active workers first, then Agent Deck workers, then observed child sessions.
  assert.strictEqual(sec.subagents[0].id, 'ag_1');
  assert.strictEqual(sec.subagents[0].state, 'active');
  assert.strictEqual(sec.subagents[0].label, '@parser');
  assert.ok(sec.subagents.some((s) => s.id === 'ag_2' && s.state === 'done'));
  assert.ok(sec.subagents.some((s) => s.kind === 'session' && s.sessionID === 'ses_child' && s.state === 'done'));
  assert.ok(!sec.subagents.some((s) => s.sessionID === 'ses_main'), 'orchestrator is not a subagent');

  // Background tasks: running worker + queued agent + busy non-agent session.
  const bg = sec.backgroundTasks;
  assert.ok(bg.some((b) => b.id === 'ag_1' && b.state === 'active' && b.activity.tool === 'edit'));
  assert.ok(bg.some((b) => b.id === 'ag_3' && b.state === 'queued'));
  assert.ok(!bg.some((b) => b.sessionID === 'ses_worker'), 'agent sessions are not duplicated in background tasks');
});

test('dirInScope / dirsOverlap keep sibling projects apart and nest worktrees', () => {
  assert.strictEqual(sessionsLib.dirInScope('C:/work/app', 'C:/work/app'), true);
  assert.strictEqual(sessionsLib.dirInScope('c:\\work\\app\\sub\\', 'C:/WORK/APP'), true);
  assert.strictEqual(sessionsLib.dirInScope('C:/work/app2', 'C:/work/app'), false, 'prefix without a slash boundary');
  assert.strictEqual(sessionsLib.dirInScope('C:/work/app/..', 'C:/work/app'), true, 'lexical check only');
  assert.strictEqual(sessionsLib.dirInScope('C:/work', 'C:/work/app'), false);
  assert.strictEqual(sessionsLib.dirInScope('', 'C:/work/app'), false);
  assert.strictEqual(sessionsLib.dirInScope('C:/work/app', ''), false);

  assert.strictEqual(sessionsLib.dirsOverlap('C:/work/app', 'C:/work/app'), true);
  assert.strictEqual(sessionsLib.dirsOverlap('C:/work/app/packages/a', 'C:/work/app'), true, 'child overlaps parent');
  assert.strictEqual(sessionsLib.dirsOverlap('C:/work/app', 'C:/work/app/packages/a'), true, 'parent overlaps child');
  assert.strictEqual(sessionsLib.dirsOverlap('C:/work/app-a', 'C:/work/app'), false, 'siblings stay apart');
  assert.strictEqual(sessionsLib.dirsOverlap('', 'C:/work/app'), false);
});

test('parseGitStatus reads porcelain v1 lines', () => {
  const files = sessionsLib.parseGitStatus(' M src/a.ts\n?? new file.md\nR  old.ts -> new.ts\nA  added.ts\n');
  assert.deepStrictEqual(files, [
    { path: 'src/a.ts', status: 'M' },
    { path: 'new file.md', status: '??' },
    { path: 'new.ts', status: 'R' },
    { path: 'added.ts', status: 'A' },
  ]);
  assert.deepStrictEqual(sessionsLib.parseGitStatus(''), []);
  assert.strictEqual(sessionsLib.isDocumentPath('docs/README.md'), true);
  assert.strictEqual(sessionsLib.isUploadPath('shot.PNG'), true);
  assert.strictEqual(sessionsLib.isPullRequestUrl('https://github.com/a/b/pull/3'), true);
  assert.strictEqual(sessionsLib.isPullRequestUrl('https://github.com/a/b/issues/3'), false);
});

console.log('\n' + passed + ' checks passed');
