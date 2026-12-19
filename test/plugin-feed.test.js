'use strict';

/**
 * Plugin session-feed test (no OpenCode needed).
 *
 * Loads plugin/agent-deck-swarm/index.js with a stub `@opencode/plugin`,
 * points the bridge at a local HTTP server, and drives the event stream:
 *   - hydrate() keeps only sessions of this project (+ subfolders)
 *   - session.created / session.moved never pull foreign sessions in
 *   - model switches rebuild the context meter from the new model's limits
 *     (known model and a model only discovered after reloading the list)
 *
 * Run: node test/plugin-feed.test.js
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const pluginSrc = path.join(__dirname, '..', 'plugin', 'agent-deck-swarm', 'index.js');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(fn, label, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 4000);
  let last;
  while (Date.now() < deadline) {
    try {
      last = fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await sleep(40);
  }
  throw new Error('Timed out waiting for ' + label + (last instanceof Error ? ' (' + last.message + ')' : ''));
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-deck-plugin-'));
  const prevBridge = process.env.AGENT_DECK_BRIDGE_FILE;
  const prevXdg = process.env.XDG_STATE_HOME;
  const bodies = [];
  let server;
  let stop = null;

  try {
    // --- stub `@opencode/plugin`
    const stubDir = path.join(tmp, 'node_modules', '@opencode', 'plugin');
    fs.mkdirSync(stubDir, { recursive: true });
    fs.writeFileSync(path.join(stubDir, 'package.json'), JSON.stringify({ name: '@opencode/plugin', type: 'module', main: 'index.js' }));
    fs.writeFileSync(path.join(stubDir, 'index.js'), 'export const Plugin = { define: (x) => x }\n');
    const appDir = path.join(tmp, 'app');
    fs.mkdirSync(appDir, { recursive: true });
    fs.copyFileSync(pluginSrc, path.join(appDir, 'index.js'));

    // --- fake Agent Deck bridge recording POST /api/bridge/sessions
    server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.method === 'POST' && req.url === '/api/bridge/sessions') {
          try {
            bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch (e) {
            /* ignore malformed body */
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, accepted: 0 }));
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const bridgeFile = path.join(tmp, 'bridge.json');
    fs.writeFileSync(bridgeFile, JSON.stringify({ port, token: 'test-token' }));
    process.env.AGENT_DECK_BRIDGE_FILE = bridgeFile;
    process.env.XDG_STATE_HOME = path.join(tmp, 'xdg'); // no real OpenCode service lookup

    // --- fake OpenCode context
    const ws = path.join(tmp, 'project');
    const now = Date.now();
    const models = [
      { providerID: 'opencode', id: 'small', name: 'Small', limit: { context: 100000, output: 8000 } },
      { providerID: 'opencode', id: 'big', name: 'Big', limit: { context: 200000, output: 16000 } },
    ];
    let modelCalls = 0;
    const queue = [];
    let wake = null;
    const emit = (type, data) => {
      queue.push({ type, data });
      if (wake) wake();
    };
    const listSessions = [
      { id: 'ses_main', title: 'Main', location: { directory: ws }, time: { updated: now - 1000 }, model: { providerID: 'opencode', id: 'small' } },
      { id: 'ses_sub', title: 'Sub', location: { directory: path.join(ws, 'packages', 'a') }, time: { updated: now - 2000 } },
      { id: 'ses_sibling', title: 'Sibling', location: { directory: ws + '2' }, time: { updated: now - 500 } },
      { id: 'ses_other', title: 'Other', location: { directory: path.join(tmp, 'other-project') }, time: { updated: now - 100 } },
    ];
    const ctx = {
      location: { directory: ws },
      model: {
        list: async () => {
          modelCalls++;
          return { data: modelCalls === 1 ? models.slice() : models.concat([{ providerID: 'opencode', id: 'huge', name: 'Huge', limit: { context: 400000, output: 32000 } }]) };
        },
      },
      session: { list: async () => ({ data: listSessions }) },
      tool: { transform: async (fn) => fn({ add() {} }) },
      event: {
        subscribe: ({ signal }) =>
          (async function* () {
            while (!signal.aborted) {
              if (queue.length) {
                yield queue.shift();
                continue;
              }
              await new Promise((resolve) => {
                wake = resolve;
                signal.addEventListener('abort', resolve, { once: true });
              });
              wake = null;
            }
          })(),
      },
    };

    const mod = await import(pathToFileURL(path.join(appDir, 'index.js')).href);
    const plugin = mod.default;
    stop = await plugin.setup(ctx);

    const latest = () => bodies[bodies.length - 1];
    const sessionIn = (body, id) => (body && Array.isArray(body.sessions) ? body.sessions.find((s) => s.sessionID === id) : null);
    const waitSession = (id, pred, label) =>
      waitFor(() => {
        const s = sessionIn(latest(), id);
        return s && (!pred || pred(s)) ? s : null;
      }, label || ('session ' + id));

    // 1. hydrate keeps this project (+ nested subfolder) and drops sibling/other projects.
    const main = await waitSession('ses_main', (s) => s.modelName === 'Small' && s.context && s.context.limit === 100000, 'hydrated main session');
    assert.strictEqual(main.context.estimated, true);
    const body1 = latest();
    assert.strictEqual(body1.directory, ws);
    assert.ok(sessionIn(body1, 'ses_sub'), 'session in a subfolder belongs to the project');
    assert.ok(!sessionIn(body1, 'ses_sibling'), 'sibling folder with the same prefix must be excluded');
    assert.ok(!sessionIn(body1, 'ses_other'), 'other project must be excluded');

    // 2. Events for foreign sessions never enter this project's feed.
    emit('session.created', { sessionID: 'ses_foreign', title: 'Foreign', location: { directory: path.join(tmp, 'other-project', 'child') } });
    emit('session.renamed', { sessionID: 'ses_other', title: 'Renamed away' });
    emit('session.created', { sessionID: 'ses_new', title: 'New here', location: { directory: ws } });
    await waitSession('ses_new', null, 'session created in this project');
    assert.ok(!sessionIn(latest(), 'ses_foreign'), 'session.created outside the project is ignored');
    assert.ok(!sessionIn(latest(), 'ses_other'), 'events for excluded sessions are ignored');

    // 3. Moving a session: out of the project drops it, into the project picks it up.
    emit('session.moved', { sessionID: 'ses_new', location: { directory: path.join(tmp, 'other-project') } });
    await waitFor(() => !sessionIn(latest(), 'ses_new'), 'moved-out session dropped');
    emit('session.moved', { sessionID: 'ses_other', location: { directory: path.join(ws, 'moved') } });
    const movedIn = await waitSession('ses_other', null, 'moved-in session picked up');
    assert.strictEqual(movedIn.directory, path.join(ws, 'moved'));

    // 4. Model switch rebuilds the context meter from the new model's limits.
    emit('session.step.ended', { sessionID: 'ses_main', tokens: { input: 1000, output: 200, reasoning: 0, cache: { read: 300, write: 0 } } });
    await waitSession('ses_main', (s) => s.context && s.context.used === 1500, 'step tokens applied');
    emit('session.model.selected', { sessionID: 'ses_main', model: { providerID: 'opencode', id: 'big' } });
    const big = await waitSession('ses_main', (s) => s.modelName === 'Big' && s.context && s.context.limit === 200000, 'known model switch');
    assert.strictEqual(big.context.used, 1500);
    assert.strictEqual(big.context.estimated, true);
    assert.strictEqual(big.context.trigger, 170000);

    // Unknown model: the list is reloaded and the meter is rebuilt with the new window.
    const before = modelCalls;
    emit('session.model.selected', { sessionID: 'ses_main', model: { providerID: 'opencode', id: 'huge' } });
    const huge = await waitSession('ses_main', (s) => s.modelName === 'Huge' && s.context && s.context.limit === 400000, 'unknown model switch');
    assert.ok(modelCalls > before, 'model list reloaded for an unknown model');
    assert.strictEqual(huge.context.used, 1500);
    assert.strictEqual(huge.context.reserve, 30000);

    console.log('  ok  plugin feed: project filtering (hydrate, created, renamed, moved)');
    console.log('  ok  plugin feed: model switch rebuilds context meter (known + reloaded model)');
    console.log('\nPLUGIN FEED TEST PASSED');
  } finally {
    try {
      if (stop) stop();
    } catch (e) {
      /* ignore */
    }
    if (server) await new Promise((resolve) => server.close(resolve));
    if (prevBridge === undefined) delete process.env.AGENT_DECK_BRIDGE_FILE;
    else process.env.AGENT_DECK_BRIDGE_FILE = prevBridge;
    if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevXdg;
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch (e) {
      /* ignore */
    }
  }
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
