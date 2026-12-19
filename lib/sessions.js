'use strict';

/**
 * Pure helpers for the OpenCode session feed that the swarm plugin pushes over
 * the bridge (`POST /api/bridge/sessions`) and for deriving the grouped
 * sections shown in the Agent Deck sidebar. No `vscode` import, so it can be
 * unit-tested with plain Node.
 */

function toInt(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function str(v, max) {
  const s = String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  if (!max || s.length <= max) return s;
  return s.slice(0, max - 1) + '…';
}

function normDir(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

/**
 * True when `dir` is the same folder as `root` or nested inside it.
 * Used to keep each OpenCode project / worktree's Agent Deck state separate.
 */
function dirInScope(dir, root) {
  const d = normDir(dir);
  const r = normDir(root);
  if (!d || !r) return false;
  return d === r || d.startsWith(r + '/');
}

/**
 * True when two folders overlap: same folder, or one is nested inside the
 * other (a project folder and a session started in a subfolder / worktree of it).
 */
function dirsOverlap(a, b) {
  const x = normDir(a);
  const y = normDir(b);
  if (!x || !y) return false;
  return x === y || x.startsWith(y + '/') || y.startsWith(x + '/');
}

function normalizeTokens(raw) {
  const t = raw && typeof raw === 'object' ? raw : {};
  const cache = t.cache && typeof t.cache === 'object' ? t.cache : {};
  const pick = (flat, nested) => (flat !== undefined && flat !== null ? flat : nested);
  return {
    input: toInt(t.input),
    output: toInt(t.output),
    reasoning: toInt(t.reasoning),
    cacheRead: toInt(pick(t.cacheRead, cache.read)),
    cacheWrite: toInt(pick(t.cacheWrite, cache.write)),
  };
}

/**
 * Tokens occupying the model's context window after a step: the provider
 * delta (fresh input + cache read + cache write). Output is reported
 * separately and is not part of the measured occupancy.
 */
function contextUsed(tokens) {
  const t = normalizeTokens(tokens);
  return t.input + t.cacheRead + t.cacheWrite;
}

/**
 * Turn raw context numbers into the "counting down" gauge model.
 * `remaining` counts down to 0 as the session fills the window;
 * `remainingToTrigger` counts down to the compaction threshold.
 */
function contextMeter(input) {
  const src = input && typeof input === 'object' ? input : {};
  const rawUsed = Number(src.used);
  const used = Number.isFinite(rawUsed) && rawUsed > 0 ? Math.floor(rawUsed) : 0;
  const limit = toInt(src.limit);
  const reserve = toInt(src.reserve);
  const trigger = toInt(src.trigger) || (limit > 0 ? Math.max(0, limit - reserve) : 0);
  const remaining = limit > 0 ? Math.max(0, limit - used) : null;
  const remainingToTrigger = trigger > 0 ? Math.max(0, trigger - used) : null;
  const percent = limit > 0 ? Math.max(0, Math.min(100, Math.round((used / limit) * 100))) : 0;
  const leftPercent = limit > 0 ? Math.max(0, 100 - percent) : null;
  let level = 'unknown';
  if (limit > 0) {
    if (remainingToTrigger !== null && remainingToTrigger <= 0) level = 'crit';
    else if (leftPercent <= 25) level = 'warn';
    else level = 'ok';
  }
  return {
    used,
    limit,
    reserve,
    trigger,
    remaining,
    remainingToTrigger,
    percent,
    leftPercent,
    level,
    steps: toInt(src.steps),
    estimated: Boolean(src.estimated),
    compacted: Boolean(src.compacted),
    model:
      src.model && typeof src.model === 'object'
        ? {
            providerID: str(src.model.providerID, 60),
            id: str(src.model.id, 80),
            variant: str(src.model.variant, 24),
          }
        : null,
  };
}

/** Sanitize one session record received from the plugin before it reaches the UI. */
function normalizeSession(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const tokens = normalizeTokens(s.tokens);
  const files = [];
  const fileSeen = new Set();
  if (Array.isArray(s.files)) {
    for (const f of s.files) {
      const p = typeof f === 'string' ? f : f && f.path;
      const clean = str(String(p || '').replace(/\\/g, '/'), 400);
      if (!clean || fileSeen.has(clean.toLowerCase())) continue;
      fileSeen.add(clean.toLowerCase());
      files.push({ path: clean });
      if (files.length >= 60) break;
    }
  }
  const links = [];
  const linkSeen = new Set();
  if (Array.isArray(s.links)) {
    for (const l of s.links) {
      const u = String(l || '').trim();
      if (!/^https?:\/\//i.test(u) || u.length > 500 || linkSeen.has(u.toLowerCase())) continue;
      linkSeen.add(u.toLowerCase());
      links.push(u);
      if (links.length >= 16) break;
    }
  }
  const skills = [];
  const skillSeen = new Set();
  if (Array.isArray(s.skills)) {
    for (const k of s.skills) {
      const name = str(typeof k === 'string' ? k : k && k.name, 80);
      if (!name || skillSeen.has(name.toLowerCase())) continue;
      skillSeen.add(name.toLowerCase());
      skills.push({ name });
      if (skills.length >= 12) break;
    }
  }
  const questions = [];
  if (Array.isArray(s.questions)) {
    for (const q of s.questions) {
      const text = str(typeof q === 'string' ? q : q && q.text, 200);
      if (!text) continue;
      questions.push({ text, ts: toInt(q && q.ts) || null });
      if (questions.length >= 6) break;
    }
  }
  const act = s.activity && typeof s.activity === 'object' ? s.activity : null;
  const context =
    s.context && typeof s.context === 'object' && toInt(s.context.limit) > 0 ? contextMeter(s.context) : null;
  const m = s.model;
  const model = Array.isArray(m)
    ? m.filter(Boolean).join('/')
    : typeof m === 'string'
      ? str(m, 120)
      : m && typeof m === 'object'
        ? [m.providerID, m.id].filter(Boolean).join('/')
        : '';
  return {
    sessionID: str(s.sessionID, 80),
    title: str(s.title, 120) || 'Untitled session',
    directory: str(s.directory, 400),
    parentID: s.parentID ? str(s.parentID, 80) : null,
    agent: str(s.agent, 40),
    model,
    modelName: str(s.modelName, 80),
    status: s.status === 'busy' || s.status === 'retry' ? s.status : 'idle',
    outcome: s.outcome === 'succeeded' || s.outcome === 'failed' || s.outcome === 'interrupted' ? s.outcome : null,
    error: str(s.error, 400) || null,
    createdAt: toInt(s.createdAt),
    startedAt: toInt(s.startedAt) || null,
    endedAt: toInt(s.endedAt) || null,
    updatedAt: toInt(s.updatedAt),
    tokens,
    cost: s.cost === undefined || s.cost === null || !Number.isFinite(Number(s.cost)) ? null : Number(s.cost),
    context,
    steps: toInt(s.steps),
    compacted: Boolean(s.compacted),
    activity: act
      ? {
          kind: str(act.kind, 24) || 'working',
          tool: str(act.tool, 40),
          detail: str(act.detail, 160),
          since: toInt(act.since) || null,
        }
      : null,
    lastText: str(s.lastText, 400),
    files,
    links,
    skills,
    questions,
    usedSwarm: Boolean(s.usedSwarm),
  };
}

/**
 * Choose the orchestrator (the operator's main OpenCode session) among the
 * observed sessions. Agent Deck agents are excluded by the caller through
 * `excludeSessionIDs`. Preference order: an explicit coordinator session,
 * a session that used the swarm tools, a session in the workspace, a busy
 * session, the most recently updated one.
 */
function pickOrchestrator(sessions, opts) {
  const list = (Array.isArray(sessions) ? sessions : []).filter((s) => s && s.sessionID);
  const o = opts && typeof opts === 'object' ? opts : {};
  const skip =
    o.excludeSessionIDs instanceof Set
      ? o.excludeSessionIDs
      : new Set(Array.isArray(o.excludeSessionIDs) ? o.excludeSessionIDs : []);
  const dirs = new Set((Array.isArray(o.directories) ? o.directories : []).map(normDir).filter(Boolean));
  const cands = list.filter((s) => !skip.has(s.sessionID));
  if (!cands.length) return null;
  if (o.preferredId) {
    const preferred = cands.find((s) => s.sessionID === o.preferredId);
    if (preferred) return preferred;
  }
  const top = cands.filter((s) => !s.parentID);
  const pool = top.length ? top : cands;
  let maxUpd = 0;
  for (const s of pool) if ((s.updatedAt || 0) > maxUpd) maxUpd = s.updatedAt || 0;
  let best = null;
  let bestScore = -Infinity;
  for (const s of pool) {
    let score = 0;
    if (s.usedSwarm) score += 1e6;
    if (dirs.has(normDir(s.directory))) score += 1e4;
    if (s.status === 'busy') score += 500;
    if (maxUpd > 0) score += 300 * ((s.updatedAt || 0) / maxUpd);
    if (score > bestScore) {
      best = s;
      bestScore = score;
    }
  }
  return best;
}

/** Parse `git status --porcelain=v1` output into [{ path, status }]. */
function parseGitStatus(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const code = line.slice(0, 2);
    let file = line.slice(3).trim();
    if (file.includes(' -> ')) file = file.split(' -> ').pop();
    if (file.startsWith('"') && file.endsWith('"')) {
      try {
        file = JSON.parse(file);
      } catch (e) {
        /* keep the quoted name */
      }
    }
    out.push({ path: file.replace(/\\/g, '/'), status: code.trim() || '?' });
  }
  return out;
}

// ------------------------------------------------------------ panel sections

const DOC_RE = /\.(md|mdx|markdown|txt|rst|adoc)$/i;
const UPLOAD_RE = /\.(png|jpe?g|gif|webp|svg|bmp|ico|pdf|zip|gz|tar|mp4|mov|webm|mp3|wav|csv|xlsx|docx|pptx)$/i;
const PR_RE =
  /^https?:\/\/(?:www\.)?(?:github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+|gitlab\.com\/.+\/merge_requests\/\d+|bitbucket\.org\/.+\/pull-requests\/\d+)/i;

function firstLine(text, max) {
  const line = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^#+\s*/, '').replace(/\s+/g, ' ').trim())
    .find(Boolean) || '';
  return str(line, max || 90);
}

function basenameOf(p) {
  const s = String(p || '').replace(/\\/g, '/');
  const parts = s.split('/').filter(Boolean);
  return parts.length ? parts[parts.length - 1] : s;
}

function isDocumentPath(p) {
  return DOC_RE.test(String(p || ''));
}

function isUploadPath(p) {
  return UPLOAD_RE.test(String(p || ''));
}

function isPullRequestUrl(u) {
  return PR_RE.test(String(u || ''));
}

/** Coarse state used by the sidebar rows (✓ / ○ / ✕). */
function agentState(a) {
  if (!a) return 'stopped';
  if (a.swarm && a.swarm.killed) return 'killed';
  if (a.status === 'running') return 'active';
  if (a.status === 'queued') return 'queued';
  if (a.status === 'done') return 'done';
  if (a.status === 'failed' || a.status === 'interrupted') return 'failed';
  return 'stopped';
}

function stateRank(state) {
  return { active: 0, queued: 1, done: 2, stopped: 3, failed: 4, killed: 5 }[state] === undefined
    ? 9
    : { active: 0, queued: 1, done: 2, stopped: 3, failed: 4, killed: 5 }[state];
}

/**
 * Derive the grouped sidebar sections from the orchestrator, the observed
 * sessions and the Agent Deck agents.
 *
 * input: {
 *   orchestrator: normalized session | null,
 *   sessions: normalized sessions (orchestrator, agent sessions, other sessions),
 *   agents: snapshot agent summaries,
 *   boardTitle: string,
 * }
 */
function deriveSections(input) {
  const o = input && typeof input === 'object' ? input : {};
  const orchestrator = o.orchestrator || null;
  const orchestratorId = orchestrator ? orchestrator.sessionID : '';
  const sessions = (Array.isArray(o.sessions) ? o.sessions : []).filter((s) => s && s.sessionID);
  const agents = Array.isArray(o.agents) ? o.agents : [];
  const agentSessionIds = new Set(agents.map((a) => a && a.sessionID).filter(Boolean));
  const sessionForAgent = (a) => {
    if (!a || !a.sessionID) return null;
    return sessions.find((s) => s.sessionID === a.sessionID) || null;
  };

  const sources = [];
  if (orchestrator) sources.push({ s: orchestrator, source: 'orchestrator' });
  for (const a of agents) {
    if (!a || !a.sessionID) continue;
    const match = sessions.find((s) => s.sessionID === a.sessionID);
    if (match) sources.push({ s: match, source: a.swarm && a.swarm.name ? '@' + a.swarm.name : a.title || 'agent' });
  }
  for (const s of sessions) {
    if (s.sessionID === orchestratorId || agentSessionIds.has(s.sessionID)) continue;
    sources.push({ s, source: s.title || 'session' });
  }

  // ---- files: artifacts / documents / uploads
  const artifacts = [];
  const fileSeen = new Set();
  for (const { s, source } of sources) {
    for (const f of s.files || []) {
      const p = typeof f === 'string' ? f : f && f.path;
      if (!p) continue;
      const key = String(p).replace(/\\/g, '/').toLowerCase();
      if (fileSeen.has(key)) continue;
      fileSeen.add(key);
      const kind = isUploadPath(p) ? 'upload' : isDocumentPath(p) ? 'document' : 'artifact';
      artifacts.push({ path: String(p), name: basenameOf(p), source, kind });
      if (artifacts.length >= 80) break;
    }
    if (artifacts.length >= 80) break;
  }
  const documents = artifacts.filter((a) => a.kind === 'document');
  const uploads = artifacts.filter((a) => a.kind === 'upload');

  // ---- links / pull requests
  const links = [];
  const linkSeen = new Set();
  for (const { s, source } of sources) {
    for (const u of s.links || []) {
      const key = String(u).toLowerCase();
      if (linkSeen.has(key)) continue;
      linkSeen.add(key);
      links.push({ url: String(u), source, pr: isPullRequestUrl(u) });
      if (links.length >= 24) break;
    }
    if (links.length >= 24) break;
  }
  const pullRequests = links.filter((l) => l.pr).map((l) => ({ url: l.url, source: l.source }));

  // ---- skills used
  const skills = [];
  const skillSeen = new Set();
  for (const { s, source } of sources) {
    for (const k of s.skills || []) {
      const name = typeof k === 'string' ? k : k && k.name;
      if (!name) continue;
      const key = String(name).toLowerCase();
      if (skillSeen.has(key)) continue;
      skillSeen.add(key);
      skills.push({ name: String(name), source });
      if (skills.length >= 16) break;
    }
  }

  // ---- side questions (from the orchestrator first)
  const questions = [];
  for (const { s, source } of sources) {
    for (const q of s.questions || []) {
      const text = typeof q === 'string' ? q : q && q.text;
      if (!text) continue;
      questions.push({ text: String(text), source, ts: (q && q.ts) || null });
      if (questions.length >= 10) break;
    }
    if (questions.length >= 10) break;
  }

  // ---- goals: swarm goal + each worker's brief headline
  const goals = [];
  const goalSeen = new Set();
  const pushGoal = (text, source) => {
    const t = firstLine(text, 90);
    if (!t || goalSeen.has(t.toLowerCase())) return;
    goalSeen.add(t.toLowerCase());
    goals.push({ text: t, source });
  };
  if (o.boardTitle) pushGoal(String(o.boardTitle), 'swarm');
  else if (orchestrator && orchestrator.title) pushGoal(orchestrator.title, 'session');
  for (const a of agents) {
    if (!a) continue;
    if (a.swarm && a.swarm.name) pushGoal(a.task || a.title, '@' + a.swarm.name);
    else if (a.task) pushGoal(a.task, 'agent');
    if (goals.length >= 12) break;
  }

  // ---- subagents: Agent Deck agents + observed child sessions
  const subagents = [];
  for (const a of agents) {
    if (!a) continue;
    const ms = sessionForAgent(a);
    subagents.push({
      kind: 'agent',
      id: a.id,
      label: a.swarm && a.swarm.name ? '@' + a.swarm.name : a.title,
      title: a.title,
      state: agentState(a),
      status: a.status,
      roleGlyph: a.roleGlyph || '',
      roleLabel: a.roleLabel || '',
      roleColor: a.roleColor || '',
      model: a.model || '',
      context: a.context || (ms && ms.context) || null,
      queuedCount: a.queuedCount || 0,
      parentId: a.parentId || null,
      isSwarm: Boolean(a.swarm),
      startedAt: a.startedAt || null,
      endedAt: a.endedAt || null,
      createdAt: a.createdAt || 0,
      updatedAt: a.updatedAt || a.endedAt || a.startedAt || a.createdAt || 0,
      error: a.error || null,
    });
  }
  for (const s of sessions) {
    if (s.sessionID === orchestratorId || agentSessionIds.has(s.sessionID) || !s.parentID) continue;
    subagents.push({
      kind: 'session',
      sessionID: s.sessionID,
      label: s.title || 'Subagent',
      title: s.title || 'Subagent',
      state: s.status === 'busy' ? 'active' : s.outcome === 'failed' ? 'failed' : 'done',
      context: s.context || null,
      model: s.modelName || s.model || '',
      createdAt: s.createdAt || 0,
      updatedAt: s.updatedAt || 0,
    });
  }
  subagents.sort(
    (a, b) =>
      stateRank(a.state) - stateRank(b.state) ||
      (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0)
  );

  // ---- background tasks: active/queued agents + busy observed sessions
  const backgroundTasks = [];
  for (const a of agents) {
    if (!a) continue;
    const st = agentState(a);
    const label = a.swarm && a.swarm.name ? '@' + a.swarm.name : a.title;
    const ms = sessionForAgent(a);
    if (st === 'active') {
      backgroundTasks.push({
        kind: 'worker',
        id: a.id,
        label,
        state: 'active',
        activity: a.activity || (ms && ms.activity) || { kind: 'working' },
        since: a.startedAt || (ms && ms.startedAt) || a.createdAt || null,
        context: a.context || (ms && ms.context) || null,
      });
    } else if (st === 'queued') {
      backgroundTasks.push({
        kind: 'queued',
        id: a.id,
        label,
        state: 'queued',
        activity: { kind: 'queued', detail: 'Waiting for a free slot' },
        since: a.createdAt || null,
        queuedCount: a.queuedCount || 0,
        context: null,
      });
    }
  }
  for (const s of sessions) {
    if (s.sessionID === orchestratorId || agentSessionIds.has(s.sessionID)) continue;
    if (s.status !== 'busy') continue;
    backgroundTasks.push({
      kind: 'session',
      sessionID: s.sessionID,
      label: s.title || 'OpenCode session',
      state: 'active',
      activity: s.activity || { kind: 'working' },
      since: s.startedAt || s.updatedAt || null,
      context: s.context || null,
    });
  }

  return {
    artifacts,
    documents,
    uploads,
    links,
    pullRequests,
    skills,
    questions,
    goals,
    subagents,
    backgroundTasks,
  };
}

module.exports = {
  contextUsed,
  contextMeter,
  normalizeSession,
  normalizeTokens,
  pickOrchestrator,
  parseGitStatus,
  agentState,
  deriveSections,
  firstLine,
  basenameOf,
  isDocumentPath,
  isUploadPath,
  isPullRequestUrl,
  normDir,
  dirInScope,
  dirsOverlap,
  toInt,
  str,
};
