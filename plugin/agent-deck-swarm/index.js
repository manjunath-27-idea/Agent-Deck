/**
 * Agent Deck plugin for OpenCode — standalone (no VS Code extension needed).
 *
 * Starts automatically with OpenCode. The TUI sidebar reads OpenCode's agents,
 * sessions and delegation directly from the local OpenCode service API, plus a
 * live session feed this server plugin writes to ~/.agent-deck/native-feeds/.
 *
 *   swarm        status | models | title | add | kill | model
 *   post_message post to the shared board (wakes @mentioned workers)
 *   read_board   read board history
 *   swarm_wait   coordinator long-poll: block until someone @mentions you
 *
 * Besides the tool calls, the plugin observes the OpenCode event stream
 * (`ctx.event.subscribe`) and writes a live session feed (debounced, heartbeat
 * every 20 s): session status, cumulative tokens, exact context-window usage,
 * tool activity, touched files, links, skills and pending questions. The feed
 * is also mirrored to the optional legacy bridge when it exists
 * (`POST /api/bridge/sessions`).
 */

import { Plugin } from '@opencode/plugin';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const PROTOCOL = 2;

// ------------------------------------------------------------------ helpers

function toInt(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function str(v, max) {
  const s = String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  if (!max || s.length <= max) return s;
  return s.slice(0, max - 1) + '…';
}

function nowMs() {
  return Date.now();
}

function bridgeFile() {
  const override = String(process.env.AGENT_DECK_BRIDGE_FILE || '').trim();
  if (override) return override;
  return path.join(os.homedir(), '.agent-deck', 'bridge.json');
}

function readBridge() {
  const file = bridgeFile();
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(
      'Agent Deck bridge is offline (no bridge file at ' +
        file +
        '). The standalone sidebar does not need it; the shared board and swarm tools require the Agent Deck bridge.'
    );
  }
  if (!parsed || !parsed.port || !parsed.token) {
    throw new Error('Agent Deck bridge file is invalid.');
  }
  return parsed;
}

/** Native TUI feed file (no VS Code needed): ~/.agent-deck/native-feeds/feed-<hash>.json */
function writeNativeFeed(body) {
  try {
    const dir = path.join(os.homedir(), '.agent-deck', 'native-feeds');
    fs.mkdirSync(dir, { recursive: true });
    const key = normDir(body.directory);
    let h = 2166136261;
    for (let i = 0; i < key.length; i++) {
      h ^= key.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    const file = path.join(dir, 'feed-' + (h >>> 0).toString(16) + '.json');
    fs.writeFileSync(file, JSON.stringify(body));
  } catch (e) {
    /* best effort */
  }
}

function request(method, pathname, body, timeoutMs) {
  const info = readBridge();
  const payload = body === undefined || body === null ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    const req = http.request(
      {
        host: '127.0.0.1',
        port: Number(info.port),
        path: pathname,
        method,
        headers: {
          'x-agent-deck-token': String(info.token),
          ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let data = null;
          try {
            data = raw ? JSON.parse(raw) : null;
          } catch (e) {
            data = null;
          }
          if (res.statusCode === 403) {
            return done(reject, new Error('Agent Deck rejected the bridge token (stale bridge.json). Ask the operator to reopen Agent Deck.'));
          }
          if (res.statusCode >= 400) {
            const msg = (data && data.error) || raw || 'HTTP ' + res.statusCode;
            return done(reject, new Error(String(msg)));
          }
          if (!data || typeof data !== 'object') return done(reject, new Error('Unexpected response from Agent Deck bridge.'));
          done(resolve, data);
        });
      }
    );
    req.setTimeout(timeoutMs || 15000, () => {
      req.destroy(new Error('Agent Deck did not answer in time.'));
    });
    req.on('error', (err) => {
      const hint =
        err && (err.code === 'ECONNREFUSED' || err.code === 'ECONNRESET')
          ? 'Agent Deck is not running (bridge port closed). Ask the operator to open Agent Deck in VS Code.'
          : String((err && err.message) || err);
      done(reject, new Error(hint));
    });
    if (payload) req.write(payload);
    req.end();
  });
}

function clock(ts) {
  try {
    const d = new Date(ts);
    return d.toTimeString().slice(0, 5);
  } catch (e) {
    return '';
  }
}

function formatMessages(messages) {
  if (!messages || !messages.length) return '(no messages)';
  return messages
    .map((m) => {
      const who = m.kind === 'system' ? 'system' : '@' + m.from;
      return '#' + m.seq + ' ' + who + ' (' + clock(m.ts) + '):\n' + m.text;
    })
    .join('\n\n');
}

function formatStatus(data) {
  const lines = [];
  lines.push('Swarm' + (data.title ? ': ' + data.title : '') + ' — board head #' + data.head);
  if (!data.workers || !data.workers.length) {
    lines.push('Workers: none deployed yet. Use swarm{action:"add", name, role, brief} to deploy one for the job at hand.');
  } else {
    lines.push('Workers (' + data.workers.length + '):');
    for (const w of data.workers) {
      const bits = ['@' + w.name, '[' + w.state + ']', w.roleLabel || w.role];
      if (w.model) bits.push('model=' + w.model);
      bits.push('agent=' + w.agentId);
      if (w.isolated) bits.push('isolated');
      if (w.queued) bits.push('queued=' + w.queued);
      if (w.turns) bits.push('turns=' + w.turns);
      if (w.lastPost) bits.push('lastPost=#' + w.lastPost);
      if (w.error) bits.push('error=' + w.error);
      lines.push('  ' + bits.join(' · '));
    }
  }
  lines.push('Live view: the Agent Deck sidebar panel in VS Code (workers, token countdown, artifacts, board).');
  return lines.join('\n');
}

function formatAdd(data) {
  const lines = [];
  lines.push('Deployed ' + data.added.length + ' worker(s). Board head is now #' + data.head + '.');
  for (const a of data.added) {
    lines.push('  @' + a.name + ' · ' + (a.roleLabel || a.role) + ' · agent ' + a.agentId + (a.model ? ' · ' + a.model : ''));
  }
  lines.push('The brief was posted on the board. Call swarm_wait{since:' + data.head + '} to wait for their reports; @mention a worker with post_message to wake it.');
  lines.push('Workers appear live under Subagents in the Agent Deck sidebar panel.');
  return lines.join('\n');
}

// ------------------------------------------------------- session feed tracker

function normTokens(t) {
  const s = t && typeof t === 'object' ? t : {};
  const cache = s.cache && typeof s.cache === 'object' ? s.cache : {};
  return {
    input: toInt(s.input),
    output: toInt(s.output),
    reasoning: toInt(s.reasoning),
    cache: { read: toInt(cache.read), write: toInt(cache.write) },
  };
}

function stepOccupancy(t) {
  const k = normTokens(t);
  return k.input + k.output + k.reasoning + k.cache.read + k.cache.write;
}

/** Read the local OpenCode service descriptor (URL + Basic password) for exact context usage. */
function serviceInfo() {
  const home = os.homedir();
  const files = [];
  if (process.env.XDG_STATE_HOME) files.push(path.join(process.env.XDG_STATE_HOME, 'opencode', 'service.json'));
  files.push(path.join(home, '.local', 'state', 'opencode', 'service.json'));
  if (process.env.LOCALAPPDATA) files.push(path.join(process.env.LOCALAPPDATA, 'opencode', 'service.json'));
  for (const f of files) {
    try {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (j && j.url && j.password) return { url: String(j.url).replace(/\/+$/, ''), password: String(j.password) };
    } catch (e) {
      /* try next */
    }
  }
  return null;
}

function fetchContextUsage(sessionID) {
  let svc;
  try {
    svc = serviceInfo();
  } catch (e) {
    svc = null;
  }
  if (!svc) return Promise.resolve(null);
  const auth = 'Basic ' + Buffer.from('opencode:' + svc.password).toString('base64');
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    let req;
    try {
      req = http.get(
        svc.url + '/api/experimental/session/' + encodeURIComponent(sessionID) + '/context/usage',
        { headers: { authorization: auth } },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            if (res.statusCode !== 200) return finish(null);
            try {
              const j = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              const d = j && j.data;
              const w = d && d.window;
              if (!w || !toInt(w.limit)) return finish(null);
              finish({
                used: toInt(w.measured),
                limit: toInt(w.limit),
                reserve: toInt(w.reserve),
                trigger: toInt(w.compactionTrigger),
                steps: typeof d.steps === 'number' ? d.steps : 0,
                compacted: Boolean(d.compacted),
                model:
                  w.model && typeof w.model === 'object'
                    ? { providerID: String(w.model.providerID || ''), id: String(w.model.id || w.model.modelID || ''), variant: String(w.model.variant || '') }
                    : null,
              });
            } catch (e) {
              finish(null);
            }
          });
        }
      );
    } catch (e) {
      return finish(null);
    }
    req.on('error', () => finish(null));
    req.setTimeout(4000, () => {
      try {
        req.destroy();
      } catch (e) {
        /* ignore */
      }
      finish(null);
    });
  });
}

function normDir(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

function relPath(p, base) {
  const raw = String(p || '').replace(/\\/g, '/').trim();
  if (!raw) return '';
  const b = String(base || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (b && raw.toLowerCase().startsWith(b.toLowerCase() + '/')) return raw.slice(b.length + 1);
  return raw;
}

function extractPaths(name, input) {
  const out = [];
  if (!input || typeof input !== 'object') return out;
  const tool = String(name || '').toLowerCase();
  if (!/edit|write|patch|create|replace|delete/.test(tool)) return out;
  for (const k of ['filePath', 'file_path', 'path', 'file', 'target_file', 'filename']) {
    if (typeof input[k] === 'string' && input[k].trim()) out.push(input[k].trim());
  }
  if (Array.isArray(input.files)) {
    for (const f of input.files) {
      if (typeof f === 'string') out.push(f);
      else if (f && typeof f === 'object' && (f.path || f.filePath)) out.push(f.path || f.filePath);
    }
  }
  const patch = [input.patch, input.patchText, input.diff, input.input].find((x) => typeof x === 'string' && x.length);
  if (patch) {
    const re = /^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$/gm;
    let m;
    while ((m = re.exec(patch))) out.push(m[1].trim());
    const re2 = /^(?:\+\+\+|---) [ab]\/(.+)$/gm;
    while ((m = re2.exec(patch))) out.push(m[1].trim());
  }
  return out;
}

function summarizeInput(name, input) {
  if (!input || typeof input !== 'object') return '';
  const tool = String(name || '').toLowerCase();
  const pick =
    input.filePath ||
    input.file_path ||
    input.path ||
    input.file ||
    input.command ||
    input.cmd ||
    input.url ||
    input.query ||
    input.pattern ||
    input.description ||
    input.name ||
    (input.action ? String(input.action) : '');
  let s = typeof pick === 'string' ? pick : '';
  if (!s && tool === 'question' && Array.isArray(input.questions) && input.questions[0]) {
    s = String(input.questions[0].question || input.questions[0].header || '');
  }
  if (!s && tool === 'swarm') {
    s = [input.action, input.name || input.title || ''].filter(Boolean).join(' ');
  }
  if (!s) {
    try {
      s = JSON.stringify(input);
    } catch (e) {
      s = '';
    }
  }
  return str(s, 120);
}

const URL_RE = /https?:\/\/[^\s<>"'`)\]]+/g;

/**
 * Create the session tracker for one plugin instance (one OpenCode location).
 * It observes `ctx.event.subscribe`, merges with `ctx.session.list` on boot and
 * pushes the serialized feed to the Agent Deck bridge.
 */
function createSessionFeed({ ctx, workspaceDir }) {
  const sessions = new Map();
  const modelMap = new Map();
  let modelsAt = 0;
  let modelsLoading = null;
  let pushTimer = null;
  let lastPushAt = 0;
  let lastHash = '';
  let stopped = false;
  let ctxTimer = null;
  const ctxQueue = new Set();
  const ctxLast = new Map();
  const feedId = process.pid + ':' + (workspaceDir || '');
  const wsRoot = normDir(workspaceDir);

  /** True when `dir` belongs to this OpenCode project (same folder or a subfolder). */
  function inWorkspace(dir) {
    if (!wsRoot) return true;
    const d = normDir(dir);
    if (!d) return false;
    return d === wsRoot || d.startsWith(wsRoot + '/');
  }

  function ensure(sessionID) {
    let rec = sessions.get(sessionID);
    if (!rec) {
      rec = {
        sessionID,
        title: '',
        directory: workspaceDir || '',
        parentID: null,
        agent: '',
        model: null,
        modelName: '',
        status: 'idle',
        outcome: null,
        error: null,
        createdAt: 0,
        startedAt: null,
        endedAt: null,
        updatedAt: 0,
        tokens: null,
        cost: null,
        context: null,
        steps: 0,
        compacted: false,
        activity: null,
        lastText: '',
        files: [],
        links: [],
        skills: [],
        questions: [],
        usedSwarm: false,
        metadata: null,
        _live: false,
        _stepUsed: 0,
        _stepCount: 0,
      };
      sessions.set(sessionID, rec);
    }
    return rec;
  }

  function modelKey(m) {
    return m ? String(m.providerID || '') + '/' + String(m.id || m.modelID || '') : '';
  }

  function applyModelLimit(rec) {
    if (rec.context && rec.context.limit) return false;
    const info = modelMap.get(modelKey(rec.model));
    if (!info || !info.context) return false;
    const reserve = Math.min(30000, Math.round(info.context * 0.15));
    rec.context = {
      used: rec._stepUsed || 0,
      limit: info.context,
      reserve,
      trigger: Math.max(0, info.context - reserve),
      steps: rec._stepCount || 0,
      model: rec.model || null,
      estimated: true,
    };
    return true;
  }

  async function loadModels(force) {
    if (!force && modelMap.size && nowMs() - modelsAt < 5 * 60 * 1000) return;
    if (modelsLoading) return modelsLoading;
    modelsLoading = (async () => {
      try {
        const res = await ctx.model.list();
        const list = Array.isArray(res && res.data) ? res.data : Array.isArray(res) ? res : [];
        for (const m of list) {
          if (!m) continue;
          const lim = m.limit && typeof m.limit === 'object' ? m.limit : null;
          const info = { context: toInt(lim && lim.context), output: toInt(lim && lim.output), name: String(m.name || '') };
          for (const id of [m.id, m.modelID]) {
            if (id) modelMap.set(String(m.providerID || '') + '/' + String(id), info);
          }
        }
        modelsAt = nowMs();
        let changed = false;
        for (const rec of sessions.values()) {
          const info = modelMap.get(modelKey(rec.model));
          if (info) {
            if (info.name && rec.modelName !== info.name) {
              rec.modelName = info.name;
              changed = true;
            }
            if (!rec.context && applyModelLimit(rec)) changed = true;
          }
        }
        if (changed) schedulePush();
      } catch (e) {
        /* model list is best-effort */
      } finally {
        modelsLoading = null;
      }
    })();
    return modelsLoading;
  }

  function scheduleContextRefresh(sessionID, force) {
    if (stopped || !sessionID) return;
    const last = ctxLast.get(sessionID) || 0;
    if (!force && nowMs() - last < 1200) return;
    ctxQueue.add(sessionID);
    if (ctxTimer) return;
    ctxTimer = setTimeout(async () => {
      ctxTimer = null;
      const ids = Array.from(ctxQueue);
      ctxQueue.clear();
      let changed = false;
      for (const id of ids) {
        ctxLast.set(id, nowMs());
        const u = await fetchContextUsage(id);
        const rec = sessions.get(id);
        if (!rec) continue;
        if (!u) {
          // REST unavailable: fall back to the estimate from step tokens + model limits.
          if (applyModelLimit(rec)) changed = true;
          continue;
        }
        // Ignore a usage response computed for a previous model after a switch.
        if (rec.model && u.model && modelKey(u.model) && modelKey(u.model) !== modelKey(rec.model)) {
          if (applyModelLimit(rec)) changed = true;
          continue;
        }
        rec.context = {
          used: u.used,
          limit: u.limit,
          reserve: u.reserve,
          trigger: u.trigger,
          steps: u.steps || rec._stepCount || 0,
          compacted: u.compacted || rec.compacted,
          model: u.model || rec.model || null,
        };
        if (u.steps) rec.steps = Math.max(rec.steps || 0, u.steps);
        changed = true;
      }
      if (changed) schedulePush();
    }, 250);
    if (ctxTimer.unref) ctxTimer.unref();
  }

  function serialize(rec) {
    return {
      sessionID: rec.sessionID,
      title: rec.title,
      directory: rec.directory,
      parentID: rec.parentID,
      agent: rec.agent,
      model: rec.model,
      modelName: rec.modelName,
      status: rec.status,
      outcome: rec.outcome,
      error: rec.error,
      createdAt: rec.createdAt,
      startedAt: rec.startedAt,
      endedAt: rec.endedAt,
      updatedAt: rec.updatedAt,
      tokens: rec.tokens,
      cost: rec.cost,
      context: rec.context && rec.context.limit ? rec.context : null,
      steps: rec.steps || 0,
      compacted: rec.compacted,
      activity: rec.activity,
      lastText: rec.lastText,
      files: rec.files.slice(0, 40),
      links: rec.links.slice(0, 12),
      skills: rec.skills.slice(0, 10),
      questions: rec.questions.slice(0, 6),
      usedSwarm: rec.usedSwarm,
      metadata: rec.metadata || null,
    };
  }

  function snapshot() {
    return Array.from(sessions.values())
      .filter((r) => r.updatedAt || r.directory || r.title)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, 40)
      .map(serialize);
  }

  function schedulePush() {
    if (stopped || pushTimer) return;
    const wait = Math.max(40, 450 - (nowMs() - lastPushAt));
    pushTimer = setTimeout(() => {
      pushTimer = null;
      void doPush(false);
    }, wait);
    if (pushTimer.unref) pushTimer.unref();
  }

  async function doPush(heartbeat) {
    if (stopped) return;
    lastPushAt = nowMs();
    const list = snapshot();
    if (!list.length && !heartbeat) return;
    const body = {
      protocol: PROTOCOL,
      feedId,
      directory: workspaceDir || '',
      pid: process.pid,
      at: nowMs(),
      sessions: list,
    };
    const hash = JSON.stringify(list);
    if (!heartbeat && hash === lastHash) return;
    lastHash = hash;
    writeNativeFeed(body);
    try {
      await request('POST', '/api/bridge/sessions', body, 8000);
    } catch (e) {
      /* Agent Deck is not running — the native TUI sidebar reads the feed file instead */
    }
  }

  function addFile(rec, p) {
    const clean = relPath(p, rec.directory || workspaceDir);
    if (!clean || clean.length > 300) return;
    if (rec.files.some((f) => f.toLowerCase() === clean.toLowerCase())) return;
    rec.files.push(clean);
    if (rec.files.length > 40) rec.files.shift();
  }

  function addLink(rec, raw) {
    const u = String(raw || '').replace(/[.,;:]+$/, '');
    if (!/^https?:\/\//i.test(u) || u.length > 400) return;
    if (rec.links.some((l) => l.toLowerCase() === u.toLowerCase())) return;
    rec.links.push(u);
    if (rec.links.length > 12) rec.links.shift();
  }

  function addSkill(rec, name) {
    const clean = str(name, 80);
    if (!clean) return;
    if (rec.skills.some((s) => s.toLowerCase() === clean.toLowerCase())) return;
    rec.skills.push(clean);
    if (rec.skills.length > 10) rec.skills.shift();
  }

  function addQuestion(rec, text) {
    const clean = str(text, 200);
    if (!clean) return;
    if (rec.questions.some((q) => q.toLowerCase() === clean.toLowerCase())) return;
    rec.questions.push(clean);
    if (rec.questions.length > 6) rec.questions.shift();
  }

  function recordTool(rec, name, input, ts) {
    const tool = String(name || '').toLowerCase();
    if (tool === 'swarm') rec.usedSwarm = true;
    if (tool === 'skill' && input && typeof input === 'object' && input.name) addSkill(rec, input.name);
    if (tool === 'webfetch' && input && typeof input === 'object' && input.url) addLink(rec, input.url);
    if (tool === 'question' && input && typeof input === 'object' && Array.isArray(input.questions)) {
      for (const q of input.questions) {
        if (q && (q.question || q.header)) addQuestion(rec, q.question || q.header);
      }
    }
    for (const p of extractPaths(name, input)) addFile(rec, p);
  }

  function errorText(d) {
    if (!d || typeof d !== 'object') return '';
    const e = d.error || d;
    if (typeof e === 'string') return str(e, 300);
    if (e && typeof e === 'object') {
      const msg = e.message || (e.data && e.data.message) || (e.error && e.error.message) || '';
      return str(msg || 'Execution failed', 300);
    }
    return 'Execution failed';
  }

  function onEvent(ev) {
    if (!ev || !ev.type) return;
    const d = ev.data && typeof ev.data === 'object' ? ev.data : {};
    const sid = d.sessionID || d.id || '';
    const type = ev.type;
    const t = nowMs();
    try {
      if (type === 'session.created') {
        if (!sid) return;
        const dir = (d.location && d.location.directory) || d.directory || workspaceDir || '';
        if (!inWorkspace(dir)) {
          if (sessions.delete(sid)) schedulePush();
          return;
        }
        const rec = ensure(sid);
        rec._live = true;
        if (dir) rec.directory = String(dir);
        if (d.title) rec.title = str(d.title, 120);
        if (d.metadata && typeof d.metadata === 'object') rec.metadata = d.metadata;
        if (!rec.createdAt) rec.createdAt = t;
        rec.updatedAt = Math.max(rec.updatedAt, t);
        schedulePush();
        return;
      }
      if (type === 'session.deleted') {
        if (sid && sessions.delete(sid)) schedulePush();
        return;
      }
      if (!sid) return;
      const existing = sessions.get(sid);
      if (!existing && wsRoot) {
        // Only sessions that belong to this project may enter the feed. A
        // session moved into the project from elsewhere is picked up lazily.
        if (type !== 'session.moved') return;
        const movedDir = (d.location && d.location.directory) || d.directory || '';
        if (!inWorkspace(movedDir)) return;
        const movedRec = ensure(sid);
        movedRec._live = true;
        if (movedDir) movedRec.directory = String(movedDir);
        movedRec.updatedAt = t;
        scheduleContextRefresh(sid, true);
        schedulePush();
        return;
      }
      const rec = existing || ensure(sid);
      rec._live = true;
      switch (type) {
        case 'session.renamed':
          if (d.title) rec.title = str(d.title, 120);
          rec.updatedAt = t;
          break;
        case 'session.model.selected':
          if (d.model && typeof d.model === 'object') {
            const prevKey = modelKey(rec.model);
            rec.model = {
              providerID: String(d.model.providerID || ''),
              id: String(d.model.id || d.model.modelID || ''),
              variant: String(d.model.variant || ''),
            };
            if (modelKey(rec.model) !== prevKey) {
              // A different model has a different context window: drop the old
              // meter immediately and rebuild it from the new model's limits.
              rec.context = null;
              rec.modelName = '';
              const info = modelMap.get(modelKey(rec.model));
              if (info) {
                rec.modelName = info.name || '';
                applyModelLimit(rec);
              } else {
                loadModels(true)
                  .then(() => {
                    const found = modelMap.get(modelKey(rec.model));
                    if (!found) return;
                    rec.modelName = found.name || rec.modelName;
                    applyModelLimit(rec);
                    schedulePush();
                  })
                  .catch(() => {});
              }
            } else {
              rec.modelName = (modelMap.get(modelKey(rec.model)) || {}).name || rec.modelName;
            }
          }
          rec.updatedAt = t;
          scheduleContextRefresh(sid, true);
          break;
        case 'session.moved': {
          const dir = (d.location && d.location.directory) || d.directory || '';
          if (dir && !inWorkspace(dir)) {
            // Session moved to another project: drop it from this feed.
            sessions.delete(sid);
            schedulePush();
            return;
          }
          if (dir) rec.directory = String(dir);
          rec.updatedAt = t;
          break;
        }
        case 'session.execution.started':
          rec.status = 'busy';
          rec.outcome = null;
          rec.error = null;
          rec.startedAt = t;
          rec.endedAt = null;
          rec.updatedAt = t;
          if (!rec.activity) rec.activity = { kind: 'thinking', since: t };
          break;
        case 'session.execution.succeeded':
          rec.status = 'idle';
          rec.outcome = 'succeeded';
          rec.endedAt = t;
          rec.updatedAt = t;
          rec.activity = null;
          scheduleContextRefresh(sid);
          break;
        case 'session.execution.failed':
          rec.status = 'idle';
          rec.outcome = 'failed';
          rec.error = errorText(d) || 'Execution failed';
          rec.endedAt = t;
          rec.updatedAt = t;
          rec.activity = null;
          scheduleContextRefresh(sid);
          break;
        case 'session.execution.interrupted':
          rec.status = 'idle';
          rec.outcome = 'interrupted';
          rec.endedAt = t;
          rec.updatedAt = t;
          rec.activity = null;
          break;
        case 'session.usage.updated':
          if (d.tokens) rec.tokens = normTokens(d.tokens);
          if (typeof d.cost === 'number') rec.cost = d.cost;
          rec.updatedAt = t;
          scheduleContextRefresh(sid);
          break;
        case 'session.step.started':
          if (!rec.activity || rec.activity.kind === 'compacting') rec.activity = { kind: 'thinking', since: t };
          rec.updatedAt = t;
          break;
        case 'session.step.ended': {
          if (d.tokens) {
            rec._stepUsed = stepOccupancy(d.tokens);
            rec._stepCount = (rec._stepCount || 0) + 1;
            rec.steps = Math.max(rec.steps || 0, rec._stepCount);
            if (!rec.context) applyModelLimit(rec);
            else if (rec.context.estimated) rec.context = { ...rec.context, used: rec._stepUsed, steps: rec.steps };
          }
          rec.activity = { kind: 'thinking', since: t };
          rec.updatedAt = t;
          schedulePush();
          break;
        }
        case 'session.tool.input.started':
          rec.activity = { kind: 'tool', tool: str(d.name, 40), detail: '', running: true, since: t };
          if (String(d.name || '').toLowerCase() === 'swarm') rec.usedSwarm = true;
          rec.updatedAt = t;
          schedulePush();
          break;
        case 'session.tool.called': {
          const input = d.input && typeof d.input === 'object' ? d.input : {};
          const name = str(d.name || 'tool', 40);
          recordTool(rec, name, input, t);
          rec.activity = { kind: 'tool', tool: name, detail: summarizeInput(name, input), running: true, since: t };
          rec.updatedAt = t;
          schedulePush();
          break;
        }
        case 'session.tool.success':
        case 'session.tool.failed': {
          const prev = rec.activity && rec.activity.kind === 'tool' ? rec.activity : {};
          rec.activity = {
            kind: 'thinking',
            tool: prev.tool || '',
            detail: prev.detail || '',
            lastFailed: type === 'session.tool.failed',
            since: t,
          };
          rec.updatedAt = t;
          if (type === 'session.tool.failed' && d.error) {
            const msg = typeof d.error === 'string' ? d.error : d.error.message || '';
            if (msg) rec.error = null; // tool failures are recoverable; keep the session error slot for execution failures
          }
          schedulePush();
          break;
        }
        case 'session.text.ended':
          if (typeof d.text === 'string' && d.text.trim()) {
            rec.lastText = str(d.text, 400);
            let m;
            URL_RE.lastIndex = 0;
            while ((m = URL_RE.exec(d.text))) addLink(rec, m[0]);
            rec.updatedAt = t;
            schedulePush();
          }
          break;
        case 'session.skill.activated':
          addSkill(rec, d.name || d.id);
          rec.updatedAt = t;
          schedulePush();
          break;
        case 'session.compaction.started':
          rec.activity = { kind: 'compacting', since: t };
          rec.updatedAt = t;
          schedulePush();
          break;
        case 'session.compaction.ended':
          rec.compacted = true;
          rec.activity = { kind: 'thinking', since: t };
          rec.updatedAt = t;
          scheduleContextRefresh(sid, true);
          break;
        case 'session.compaction.failed':
          rec.activity = null;
          rec.updatedAt = t;
          break;
        case 'session.idle':
          rec.status = 'idle';
          rec.activity = null;
          rec.updatedAt = t;
          scheduleContextRefresh(sid);
          break;
        case 'session.retry.scheduled':
          rec.status = 'retry';
          rec.activity = { kind: 'retry', detail: str(d.message || d.reason || 'retrying', 120), since: t };
          rec.updatedAt = t;
          break;
        case 'permission.asked':
          rec.activity = {
            kind: 'permission',
            detail: str([d.action, ...(Array.isArray(d.resources) ? d.resources : [])].filter(Boolean).join(' '), 120),
            since: t,
          };
          rec.updatedAt = t;
          break;
        case 'session.error':
          rec.error = errorText(d) || 'Session error';
          rec.updatedAt = t;
          break;
        default:
          return;
      }
      schedulePush();
    } catch (e) {
      /* never let a feed bug break OpenCode */
    }
  }

  async function hydrate() {
    let res;
    try {
      res = await ctx.session.list({ limit: 40 });
    } catch (e) {
      return;
    }
    const list = res && Array.isArray(res.data) ? res.data : Array.isArray(res) ? res : [];
    if (!list.length) return;
    const recent = [];
    for (const item of list) {
      if (!item || !item.id) continue;
      const itemDir = (item.location && item.location.directory) || item.directory || '';
      // `session.list` is global: keep only sessions of this OpenCode project
      // (+ its subfolders) so a fresh project starts with an empty deck.
      if (wsRoot && !inWorkspace(itemDir)) continue;
      const prev = sessions.get(item.id);
      const rec = ensure(item.id);
      const live = prev && prev._live;
      const dir = itemDir || rec.directory || workspaceDir || '';
      if (dir) rec.directory = String(dir);
      if (!live) {
        if (item.title) rec.title = str(item.title, 120);
        if (item.parentID) rec.parentID = String(item.parentID);
        if (item.metadata && typeof item.metadata === 'object') rec.metadata = item.metadata;
        if (item.agent) rec.agent = str(item.agent, 40);
        if (item.model && typeof item.model === 'object') {
          rec.model = {
            providerID: String(item.model.providerID || ''),
            id: String(item.model.id || item.model.modelID || ''),
            variant: String(item.model.variant || ''),
          };
        }
        const outcome = item.outcome === 'succeeded' || item.outcome === 'failed' || item.outcome === 'interrupted' ? item.outcome : null;
        const tm = item.time && typeof item.time === 'object' ? item.time : {};
        rec.createdAt = rec.createdAt || toInt(tm.created);
        rec.updatedAt = Math.max(rec.updatedAt, toInt(tm.updated));
        rec.outcome = outcome;
        if (outcome === 'failed') rec.error = rec.error || str(item.error || 'Execution failed', 300);
        rec.status = outcome || tm.idle ? 'idle' : tm.busy ? 'busy' : 'idle';
        if (item.tokens && typeof item.tokens === 'object') rec.tokens = normTokens(item.tokens);
        if (typeof item.cost === 'number') rec.cost = item.cost;
      }
      const modelInfo = modelMap.get(modelKey(rec.model));
      const mappedName = (modelInfo && modelInfo.name) || '';
      if (mappedName) rec.modelName = mappedName;
      if (!rec.modelName) rec.modelName = rec.modelName || '';
      applyModelLimit(rec);
      const upd = rec.updatedAt || 0;
      if (upd > nowMs() - 2 * 3600 * 1000) recent.push(rec);
    }
    // Exact context-window numbers for the most relevant recent sessions.
    recent.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    const picks = recent.filter((r) => r.status === 'busy' || (wsRoot && inWorkspace(r.directory))).slice(0, 8);
    for (const r of picks.length ? picks : recent.slice(0, 3)) scheduleContextRefresh(r.sessionID, true);
    schedulePush();
  }

  async function start() {
    await loadModels(true).catch(() => {});
    void hydrate().catch(() => {});
    const controller = new AbortController();
    const types = [
      'session.created',
      'session.renamed',
      'session.model.selected',
      'session.agent.selected',
      'session.deleted',
      'session.moved',
      'session.execution.started',
      'session.execution.succeeded',
      'session.execution.failed',
      'session.execution.interrupted',
      'session.usage.updated',
      'session.step.started',
      'session.step.ended',
      'session.step.failed',
      'session.tool.input.started',
      'session.tool.input.ended',
      'session.tool.called',
      'session.tool.success',
      'session.tool.failed',
      'session.text.ended',
      'session.skill.activated',
      'session.compaction.started',
      'session.compaction.ended',
      'session.compaction.failed',
      'session.idle',
      'session.retry.scheduled',
      'permission.asked',
      'session.error',
    ];
    void (async () => {
      try {
        for await (const ev of ctx.event.subscribe({ types, signal: controller.signal })) {
          onEvent(ev);
        }
      } catch (e) {
        /* stream closed */
      }
    })();
    const beat = setInterval(() => void doPush(true), 20000);
    if (beat.unref) beat.unref();
    return () => {
      stopped = true;
      try {
        controller.abort();
      } catch (e) {
        /* ignore */
      }
      clearInterval(beat);
      if (pushTimer) clearTimeout(pushTimer);
      if (ctxTimer) clearTimeout(ctxTimer);
    };
  }

  return { start, onEvent, snapshot, ensure };
}

// ------------------------------------------------------------------ the plugin

const SWARM_DESCRIPTION = [
  'Operate an Agent Deck swarm — the coordinator (your main OpenCode session) deploys opencode workers that appear live in the Agent Deck sidebar inside OpenCode.',
  'Workers are NOT a fixed team: create only the roles this job needs, one role per worker, unused roles are never deployed. Each worker has its own fresh conversation + workspace, sees only its brief, and talks to you ONLY through the shared board (post_message / read_board / swarm_wait).',
  'Actions:',
  '- status: list workers (working / waiting / stopped / killed), board head. Call this first to see what already exists.',
  '- models: list the model ids you can pass to add/model (provider/id). Optional query filters the list.',
  '- title: name the swarm after its goal, e.g. title:"Fix auth redirect loop".',
  '- add: deploy worker(s). Required: name (short job-specific, e.g. "parser"), brief (what it owns, what NOT to touch, what done looks like — it starts fresh and sees only this). Optional: role (feature|fix|review|tests|docs|refactor|research|ui, default feature), model (provider/model), isolate (true = own git worktree for parallel edits), folder, n or tasks[{brief}] to deploy several copies at once. The brief is posted to the board automatically.',
  '- kill: stop and retire a worker by name (its record stays visible).',
  '- model: switch a worker\'s model for its next wake.',
  'Coordinator protocol:',
  '1. Do a quick recon yourself, set a title, then add only the workers the job needs. Give each a narrow, non-overlapping brief.',
  '2. Workers post checkpoints/final reports to the board and @mention you. Do not poll in a loop: post extra context with post_message, then call swarm_wait{since:<head>} — it returns as soon as a post mentions you or the timeout ends. If it times out, check status, read_board, or keep doing your own work.',
  '3. Integrate results yourself, verify their claims (read files / tests), and post follow-ups (post_message "@worker ...") to wake a sleeping worker or queue a message for a busy one.',
  '4. Keep the worker count minimal for the machine; the operator\'s parallel limit is enforced by Agent Deck.',
  'The operator watches everything in the Agent Deck sidebar panel: your token countdown, each worker, background tasks, artifacts, modified files, links, skills and the shared board.',
  'If you are yourself a worker (see the SWARM WORKER note in your prompt), never call swarm_wait: post your report and end your turn; you are woken automatically when mentioned.',
].join('\n');

export default Plugin.define({
  id: 'agent-deck-swarm',
  async setup(ctx) {
    const workspaceDir = (ctx.location && ctx.location.directory) || '';
    const caller = (context, extra) => {
      const sid = context && context.sessionID ? String(context.sessionID) : '';
      const hint = String(process.env.AGENT_DECK_SWARM_WORKER || '');
      return { ...(extra || {}), sessionID: sid, hint, directory: workspaceDir };
    };

    // Live session feed over the bridge (never throws into OpenCode).
    try {
      const feed = createSessionFeed({ ctx, workspaceDir });
      await feed.start().catch(() => {});
    } catch (e) {
      /* feed is best-effort */
    }

    await ctx.tool.transform((editor) => {
      editor.add({
        name: 'swarm',
        description: SWARM_DESCRIPTION,
        input: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['status', 'models', 'title', 'add', 'kill', 'model'], description: 'What to do.' },
            name: { type: 'string', description: 'Worker name (add/kill/model): short letters, digits, "-" or "_", named for its job.' },
            title: { type: 'string', description: 'Swarm title (action=title).' },
            role: { type: 'string', description: 'Role preset for the worker (action=add): feature, fix, review, tests, docs, refactor, research, ui. Default feature.' },
            brief: { type: 'string', description: 'What the worker owns, what it must not touch, and what done looks like (action=add).' },
            tasks: { type: 'array', items: { type: 'string' }, description: 'Optional list of briefs (action=add): deploys one worker per brief named <name>-1, <name>-2, ...' },
            n: { type: 'integer', description: 'Optional number of identical workers to deploy as <name>-1..N (action=add).' },
            folder: { type: 'string', description: 'Project folder override (action=add). Usually omit: the coordinator session folder is used.' },
            isolate: { type: 'boolean', description: 'Give each worker its own git worktree (action=add). Use when workers edit files in parallel.' },
            model: { type: 'string', description: 'Model as provider/model (action=add/model). Omit on add to inherit the default model.' },
            query: { type: 'string', description: 'Optional filter for action=models.' },
          },
          required: ['action'],
          additionalProperties: false,
        },
        execute: async (input, context) => {
          const action = String((input && input.action) || 'status').toLowerCase();
          try {
            if (action === 'models') {
              const res = await ctx.model.list();
              const list = Array.isArray(res && res.data) ? res.data : Array.isArray(res) ? res : [];
              const q = String(input.query || '').toLowerCase().trim();
              const rows = list
                .filter((m) => m && (m.enabled !== false) && m.type !== 'embedding')
                .map((m) => ({
                  key: (m.providerID ? m.providerID + '/' : '') + (m.modelID || m.id),
                  name: m.name || '',
                  provider: m.providerID || '',
                  status: m.status || '',
                }))
                .filter((m) => !q || (m.key + ' ' + m.name + ' ' + m.provider).toLowerCase().includes(q))
                .slice(0, 60);
              const defaultM = await ctx.model.default().catch(() => null);
              const defId = defaultM && defaultM.data ? (defaultM.data.providerID ? defaultM.data.providerID + '/' : '') + (defaultM.data.modelID || defaultM.data.id) : '';
              const lines = rows.map((m) => m.key + (m.name ? '  — ' + m.name : '') + (m.status && m.status !== 'active' ? ' [' + m.status + ']' : ''));
              const out = [
                (defId ? 'Default model here: ' + defId : 'Default model: (unknown)') +
                  (q ? ' · filter "' + q + '"' : ' · showing up to 60 models; pass query to narrow'),
                ...lines,
              ];
              return { content: out.join('\n') };
            }
            const data = await request('POST', '/api/swarm', caller(context, { ...input, action }), 20000);
            if (action === 'status') return { content: formatStatus(data) };
            if (action === 'add') return { content: formatAdd(data) };
            if (action === 'title') return { content: 'Swarm titled "' + data.title + '". Board head #' + data.head + '.' };
            if (action === 'kill') return { content: 'Killed: ' + (data.killed || []).map((n) => '@' + n).join(', ') + '. Board head #' + data.head + '.' };
            if (action === 'model') {
              return {
                content:
                  'Model for ' + (data.updated || []).map((n) => '@' + n).join(', ') + ' set to ' + data.model + ' for the next wake.' +
                  (data.note ? '\n' + data.note : ''),
              };
            }
            return { content: JSON.stringify(data).slice(0, 4000) };
          } catch (err) {
            throw new Error(String((err && err.message) || err));
          }
        },
      });

      editor.add({
        name: 'post_message',
        description:
          'Post a message to the shared Agent Deck swarm board (visible in the Agent Deck sidebar panel). Start with @worker (or @all, or @coordinator) to wake/notify: a sleeping worker is woken automatically and a busy worker gets it queued for its next turn. Use [checkpoint] or [done] tags so the coordinator can scan quickly. Returns the post number and which workers were woken/queued.',
        input: {
          type: 'object',
          properties: {
            text: { type: 'string', description: 'Message text. Mention people as @name; use @all to broadcast to every live worker and @coordinator to reach the coordinator.' },
          },
          required: ['text'],
          additionalProperties: false,
        },
        execute: async (input, context) => {
          try {
            const data = await request('POST', '/api/board', caller(context, { text: input && input.text }), 20000);
            const m = data.message || {};
            const bits = ['Posted #' + m.seq + ' as @' + m.from + '. Board head #' + data.head + '.'];
            if (data.delivered && data.delivered.length) bits.push('Woken/queued: ' + data.delivered.map((n) => '@' + n).join(', '));
            if (data.undelivered && data.undelivered.length) bits.push('Not reachable yet (no session): ' + data.undelivered.map((n) => '@' + n).join(', '));
            return { content: bits.join(' ') };
          } catch (err) {
            throw new Error(String((err && err.message) || err));
          }
        },
      });

      editor.add({
        name: 'read_board',
        description:
          'Read the shared Agent Deck swarm board (oldest first among the returned messages). Use since:<seq> to read only posts after a position you already saw, and limit to cap how many recent messages come back. Works for both the coordinator and workers.',
        input: {
          type: 'object',
          properties: {
            since: { type: 'integer', description: 'Only return posts with seq greater than this (0 = from the start).' },
            limit: { type: 'integer', description: 'Maximum number of most-recent matching posts to return (default 50).' },
          },
          additionalProperties: false,
        },
        execute: async (input, context) => {
          try {
            const qs = new URLSearchParams();
            if (input && input.since !== undefined && input.since !== null) qs.set('since', String(input.since));
            if (input && input.limit !== undefined && input.limit !== null) qs.set('limit', String(input.limit));
            const c = caller(context, {});
            if (c.sessionID) qs.set('sessionID', c.sessionID);
            if (c.hint) qs.set('hint', c.hint);
            const data = await request('GET', '/api/board' + (qs.toString() ? '?' + qs.toString() : ''), null, 20000);
            const head = 'Swarm' + (data.title ? ': ' + data.title : '') + ' — board head #' + data.head + ' · you are @' + ((data.caller && data.caller.from) || 'coordinator');
            return { content: head + '\n\n' + formatMessages(data.messages) };
          } catch (err) {
            throw new Error(String((err && err.message) || err));
          }
        },
      });

      editor.add({
        name: 'swarm_wait',
        description:
          'Coordinator long-poll on the swarm board. Blocks until a new post @mentions you (or anyone, with mentions_only:false), or until timeout_ms (~45s default, max 120s). Returns the new posts; if it times out, returns "timed out" — then check swarm{action:"status"} or continue your own work and call it again. Always pass since:<board head you last saw>. Workers must NOT call this: if you are a worker it returns immediately and you should just end your turn.',
        input: {
          type: 'object',
          properties: {
            since: { type: 'integer', description: 'Last board head you have seen; only newer posts are returned. Defaults to the current head (waits for the next post).' },
            timeout_ms: { type: 'integer', description: 'How long to wait in milliseconds (default 45000, max 120000).' },
            mentions_only: { type: 'boolean', description: 'Default true: wake only for posts that @mention you (or @all). false = any new post.' },
          },
          additionalProperties: false,
        },
        execute: async (input, context) => {
          try {
            const timeout = Number(input && input.timeout_ms);
            const waitMs = Number.isFinite(timeout) && timeout > 0 ? Math.min(120000, Math.max(500, Math.floor(timeout))) : 45000;
            const body = caller(context, {
              since: input && input.since !== undefined && input.since !== null ? input.since : undefined,
              timeout_ms: waitMs,
              mentions_only: !(input && input.mentions_only === false),
            });
            const data = await request('POST', '/api/swarm/wait', body, waitMs + 20000);
            if (data.worker) {
              return {
                content:
                  'You are @' + data.name + ', a worker — do not wait on the board. Post your result with post_message and end your turn; Agent Deck wakes you when someone @mentions you.',
              };
            }
            const head = 'Swarm' + (data.title ? ': ' + data.title : '') + ' — head #' + data.head;
            if (data.timed_out || !data.messages || !data.messages.length) {
              return {
                content:
                  head + ' · no new relevant posts within ' + Math.round(waitMs / 100) / 10 + 's (timed out). Check swarm{action:"status"}, read_board{since:' + body.since + '}, do useful work yourself, or call swarm_wait again with since:' + data.head + '.',
              };
            }
            return {
              content:
                head + ' · ' + data.messages.length + ' new post(s):\n\n' + formatMessages(data.messages) + '\n\n(Reply with post_message, or swarm_wait again with since:' + data.head + ')',
            };
          } catch (err) {
            throw new Error(String((err && err.message) || err));
          }
        },
      });
    });
  },
});
