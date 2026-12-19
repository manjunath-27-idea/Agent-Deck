'use strict';

/**
 * BridgeServer (class MissionServer) — loopback HTTP transport for the Agent Deck
 * bridge protocol. No `vscode` import and no third-party dependencies, so it can
 * be unit-tested with plain Node.
 *
 * There is no browser UI served here: the sidebar webview inside VS Code is the
 * only Agent Deck UI. This loopback listener exists so external OpenCode plugin
 * processes can talk to the running extension (discovery: ~/.agent-deck/bridge.json,
 * token-gated):
 *
 *   POST /api/bridge/sessions   live session feed pushed by the swarm plugin
 *   GET  /api/bridge/state      last merged feed state (debug / tests)
 *   GET  /api/bridge/sidebar    compact state rendered inside the OpenCode TUI sidebar
 *   GET  /api/bridge/log        agent log text for the OpenCode TUI log viewer
 *   POST /api/bridge/open       open a file (beside the editor) or URL from the OpenCode TUI
 *   GET  /api/bridge/ping       liveness + protocol version
 *   POST /api/swarm             coordinator/worker swarm actions
 *   GET|POST /api/board         shared swarm board
 *   POST /api/swarm/wait        coordinator long-poll
 *   GET  /api/events            SSE mirror of manager events (optional observers)
 *   GET  /api/agent, /api/diff  agent detail / git diff
 *   POST /api/action            manager actions (spawn, stop, follow-up, ...)
 */

const http = require('http');
const crypto = require('crypto');

const PROTOCOL = 2;
const MAX_ACTION_BODY = 64 * 1024;
const MAX_BRIDGE_BODY = 768 * 1024;

class MissionServer {
  constructor(manager) {
    this.manager = manager;
    this.token = crypto.randomBytes(32).toString('hex');
    this.server = null;
    this.clients = new Set();
    this.heartbeat = null;
    this.info = null;
    this._handler = this._handle.bind(this);
  }

  start() {
    return new Promise((resolve, reject) => {
      if (this.server && this.info) return resolve(this.info);
      const server = http.createServer(this._handler);
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => {
        this.server = server;
        const port = server.address().port;
        this.info = {
          port,
          token: this.token,
          url: `http://127.0.0.1:${port}`,
          protocol: PROTOCOL,
        };
        this.heartbeat = setInterval(() => {
          for (const res of this.clients) {
            try {
              res.write(': ping\n\n');
            } catch (e) {
              this.clients.delete(res);
            }
          }
        }, 15000);
        if (this.heartbeat.unref) this.heartbeat.unref();
        resolve(this.info);
      });
    });
  }

  stop() {
    if (this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
    for (const res of this.clients) {
      try {
        res.end();
      } catch (e) {
        /* ignore */
      }
    }
    this.clients.clear();
    if (this.server) {
      try {
        this.server.close();
      } catch (e) {
        /* ignore */
      }
      this.server = null;
    }
    this.info = null;
  }

  broadcast(event, data) {
    if (!this.clients.size) return;
    for (const res of Array.from(this.clients)) {
      try {
        this._writeEvent(res, event, data);
      } catch (e) {
        this.clients.delete(res);
      }
    }
  }

  _writeEvent(res, event, data) {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  _tokenOk(url, req) {
    const header = req && req.headers ? req.headers['x-agent-deck-token'] : '';
    const got = String(header || url.searchParams.get('token') || '');
    const a = Buffer.from(got);
    const b = Buffer.from(this.token);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  _send(res, status, body, type) {
    res.writeHead(status, {
      'Content-Type': type || 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(body);
  }

  _json(res, status, value) {
    this._send(res, status, JSON.stringify(value));
  }

  _readBody(req, max) {
    const limit = max || MAX_ACTION_BODY;
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      let done = false;
      req.on('data', (c) => {
        if (done) return;
        size += c.length;
        if (size > limit) {
          done = true;
          reject(new Error('too-large'));
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        if (done) return;
        done = true;
        resolve(Buffer.concat(chunks).toString('utf8'));
      });
      req.on('error', (err) => {
        if (done) return;
        done = true;
        reject(err);
      });
    });
  }

  _handle(req, res) {
    let url;
    try {
      url = new URL(req.url, 'http://127.0.0.1');
    } catch (e) {
      return this._send(res, 400, 'Bad request', 'text/plain; charset=utf-8');
    }

    if (!this._tokenOk(url, req)) {
      return this._send(res, 403, 'Forbidden: missing or invalid token.', 'text/plain; charset=utf-8');
    }

    // ---------------------------------------------------------- bridge protocol (OpenCode plugin)
    if (req.method === 'GET' && (url.pathname === '/api/bridge/ping' || url.pathname === '/api/swarm/ping')) {
      return this._json(res, 200, {
        ok: true,
        app: 'agent-deck',
        pid: process.pid,
        protocol: PROTOCOL,
        hasPlugin: Boolean(this.manager && this.manager.isBridgeAlive && this.manager.isBridgeAlive()),
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/bridge/state') {
      return this._json(res, 200, this.manager.bridgeState(url.searchParams.get('dir') || ''));
    }

    if (req.method === 'GET' && url.pathname === '/api/bridge/sidebar') {
      return this._json(res, 200, this.manager.bridgeSidebar(url.searchParams.get('dir') || ''));
    }

    if (req.method === 'GET' && url.pathname === '/api/bridge/log') {
      const id = String(url.searchParams.get('id') || '');
      const out = this.manager.bridgeLog(id);
      if (!out) return this._json(res, 404, { error: 'Agent not found' });
      return this._json(res, 200, out);
    }

    if (req.method === 'POST' && url.pathname === '/api/bridge/open') {
      this._jsonBody(req, 16 * 1024)
        .then((body) => this.manager.bridgeOpen(body))
        .then((out) => this._json(res, 200, out))
        .catch((err) => {
          if (err && err.status === 400) return this._json(res, 400, { error: err.message });
          if (err && err.message === 'too-large') return this._json(res, 413, { error: 'Body too large' });
          return this._json(res, 500, { error: String((err && err.message) || err) });
        });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/bridge/sessions') {
      return this._handleJsonPost(req, res, (body) => this.manager.handleBridgeSessions(body), MAX_BRIDGE_BODY);
    }

    // ------------------------------------------------------------------ observation
    if (req.method === 'GET' && url.pathname === '/api/events') {
      return this._handleEvents(req, res);
    }

    if (req.method === 'GET' && url.pathname === '/api/agent') {
      const id = String(url.searchParams.get('id') || '');
      const detail = this.manager.getAgentDetail(id);
      if (!detail) return this._json(res, 404, { error: 'Agent not found' });
      return this._json(res, 200, detail);
    }

    if (req.method === 'GET' && url.pathname === '/api/diff') {
      const id = String(url.searchParams.get('id') || '');
      Promise.resolve()
        .then(() => this.manager.getAgentDiff(id))
        .then((diff) => {
          if (!diff) return this._json(res, 404, { error: 'Agent not found' });
          return this._json(res, 200, diff);
        })
        .catch((err) => {
          this._json(res, 500, { error: String((err && err.message) || err) });
        });
      return;
    }

    // ---------------------------------------------------------- swarm bridge (OpenCode plugin)
    if (req.method === 'GET' && url.pathname === '/api/board') {
      const result = this.manager.readBoard({
        since: url.searchParams.get('since'),
        limit: url.searchParams.get('limit'),
        sessionID: url.searchParams.get('sessionID') || '',
        hint: url.searchParams.get('hint') || '',
      });
      return this._json(res, 200, result);
    }

    if (req.method === 'POST' && url.pathname === '/api/board') {
      return this._handleJsonPost(req, res, (body) =>
        this.manager.postBoardMessage({
          text: body.text,
          sessionID: body.sessionID || '',
          hint: body.hint || '',
        })
      );
    }

    if (req.method === 'POST' && url.pathname === '/api/swarm') {
      return this._handleJsonPost(req, res, (body) => this.manager.handleSwarm(body));
    }

    if (req.method === 'POST' && url.pathname === '/api/swarm/wait') {
      return this._handleSwarmWait(req, res);
    }

    if (req.method === 'POST' && url.pathname === '/api/action') {
      this._readBody(req, MAX_ACTION_BODY)
        .then((raw) => {
          let body;
          try {
            body = JSON.parse(raw);
          } catch (e) {
            return this._json(res, 400, { error: 'Invalid JSON' });
          }
          if (!body || typeof body !== 'object') {
            return this._json(res, 400, { error: 'Action must be an object' });
          }
          // Respond immediately; long-running side effects (dialogs, deploys) report over SSE / state pushes.
          Promise.resolve(this.manager.onMessage(body)).catch(() => {});
          return this._json(res, 200, { ok: true });
        })
        .catch((err) => {
          if (err && err.message === 'too-large') {
            return this._json(res, 413, { error: 'Body too large' });
          }
          return this._json(res, 400, { error: 'Bad request' });
        });
      return;
    }

    return this._json(res, 404, { error: 'Not found' });
  }

  _jsonBody(req, max) {
    return this._readBody(req, max).then((raw) => {
      let body;
      try {
        body = JSON.parse(raw || '{}');
      } catch (e) {
        const err = new Error('Invalid JSON');
        err.status = 400;
        throw err;
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        const err = new Error('Body must be a JSON object');
        err.status = 400;
        throw err;
      }
      return body;
    });
  }

  _handleJsonPost(req, res, fn, max) {
    this._jsonBody(req, max)
      .then((body) => {
        let out;
        try {
          out = fn(body);
        } catch (err) {
          return this._json(res, 400, { error: String((err && err.message) || err) });
        }
        return this._json(res, 200, out);
      })
      .catch((err) => {
        if (err && err.message === 'too-large') return this._json(res, 413, { error: 'Body too large' });
        if (err && err.status === 400) return this._json(res, 400, { error: err.message });
        return this._json(res, 500, { error: String((err && err.message) || err) });
      });
  }

  /** Long-poll: stays open until the coordinator is mentioned, another post arrives, or the timeout ends. */
  _handleSwarmWait(req, res) {
    this._jsonBody(req)
      .then(async (body) => {
        const controller = new AbortController();
        const onClose = () => controller.abort();
        res.on('close', onClose);
        let result = null;
        try {
          result = await this.manager.waitForBoard(
            {
              since: body.since,
              mentions_only: body.mentions_only,
              timeout_ms: body.timeout_ms,
              sessionID: body.sessionID || '',
              hint: body.hint || '',
            },
            controller.signal
          );
        } catch (err) {
          res.removeListener('close', onClose);
          return this._json(res, 500, { error: String((err && err.message) || err) });
        }
        res.removeListener('close', onClose);
        if (!result || res.writableEnded || res.destroyed) {
          try {
            if (!res.writableEnded) res.end();
          } catch (e) {
            /* ignore */
          }
          return;
        }
        return this._json(res, 200, result);
      })
      .catch((err) => {
        if (err && err.message === 'too-large') return this._json(res, 413, { error: 'Body too large' });
        if (err && err.status === 400) return this._json(res, 400, { error: err.message });
        return this._json(res, 500, { error: String((err && err.message) || err) });
      });
  }

  _handleEvents(req, res) {
    req.socket.setTimeout(0);
    req.socket.setNoDelay(true);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    });
    res.write('retry: 2000\n\n');
    try {
      this._writeEvent(res, 'state', { state: this.manager.getSnapshot() });
    } catch (e) {
      /* ignore */
    }
    this.clients.add(res);
    const cleanup = () => {
      this.clients.delete(res);
    };
    req.on('close', cleanup);
    req.on('error', cleanup);
    res.on('error', cleanup);
  }
}

module.exports = { MissionServer, PROTOCOL };
