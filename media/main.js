(function () {
  'use strict';

  const vscode = acquireVsCodeApi();

  // ------------------------------------------------------------------ state

  const saved = vscode.getState() || {};
  const ui = {
    role: 'feature',
    folder: '',
    task: '',
    title: '',
    model: '',
    isolate: null,
    seeAll: new Set(), // section ids currently showing every row
    menuSection: null, // section id whose "⋯" options menu is open
    sections: saved.sections && typeof saved.sections === 'object' ? saved.sections : {},
    boardDraft: '',
  };

  let state = {
    agents: [],
    presets: [],
    folders: [],
    counts: {},
    config: {},
    swarm: {},
    board: { messages: [] },
    bridge: {},
    orchestrator: null,
    sessions: [],
    sections: {},
    git: { files: [] },
  };
  let modal = null; // { type: 'new' } | { type: 'log', id } | { type: 'board' } | { type: 'customize' }
  let logText = '';
  let toastTimer = null;

  // Screenshot-style section inventory. Display order differs from the checklist order below.
  const SECTION_DEFS = [
    { id: 'subagents', title: 'Subagents', glyph: '◈', empty: 'No subagents yet — workers the orchestrator deploys appear here' },
    { id: 'background', title: 'Background Tasks', glyph: '◷', empty: 'No background tasks' },
    { id: 'goals', title: 'Goals', glyph: '◎', empty: 'No goals yet' },
    { id: 'artifacts', title: 'Artifacts', glyph: '▣', empty: 'No artifacts yet' },
    { id: 'modifiedFiles', title: 'Modified Files', glyph: '✎', empty: 'No modified files' },
    { id: 'documents', title: 'Documents', glyph: '▤', empty: 'No documents yet' },
    { id: 'links', title: 'Links', glyph: '↗', empty: 'No links yet' },
    { id: 'pullRequests', title: 'Pull Requests', glyph: '⑂', empty: 'No pull requests yet' },
    { id: 'sideQuestions', title: 'Side Questions', glyph: '?', empty: 'No side questions' },
    { id: 'skills', title: 'Skills Used', glyph: '✦', empty: 'No skills used yet' },
    { id: 'uploads', title: 'Uploads', glyph: '⇧', empty: 'No uploads yet' },
  ];
  // Checklist order mirrors the "Customize Sections" reference list.
  const CHECKLIST_ORDER = [
    'pullRequests',
    'subagents',
    'sideQuestions',
    'background',
    'goals',
    'documents',
    'artifacts',
    'links',
    'modifiedFiles',
    'uploads',
    'skills',
  ];
  const SECTION_BY_ID = {};
  SECTION_DEFS.forEach(function (d) {
    SECTION_BY_ID[d.id] = d;
  });

  // ------------------------------------------------------------------ utils

  function $(sel, root) {
    return (root || document).querySelector(sel);
  }

  function $$(sel, root) {
    return Array.from((root || document).querySelectorAll(sel));
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function toInt(v) {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  }

  function fmtK(n) {
    const v = Math.max(0, Math.floor(Number(n) || 0));
    if (v >= 1000000) return (v / 1000000).toFixed(v >= 10000000 ? 0 : 1) + 'M';
    if (v >= 10000) return Math.round(v / 1000) + 'k';
    if (v >= 1000) return (v / 1000).toFixed(1) + 'k';
    return String(v);
  }

  function fmtElapsed(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const m = Math.floor(total / 60);
    const h = Math.floor(m / 60);
    if (h) return h + 'h ' + (m % 60) + 'm';
    if (m) return m + 'm ' + String(total % 60).padStart(2, '0') + 's';
    return total + 's';
  }

  function fmtAgo(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    if (s < 10) return 'just now';
    if (s < 60) return s + 's ago';
    const m = Math.floor(s / 60);
    if (m < 60) return m + 'm ago';
    const h = Math.floor(m / 60);
    if (h < 24) return h + 'h ago';
    return Math.floor(h / 24) + 'd ago';
  }

  function clock(ts) {
    const d = new Date(Number(ts) || Date.now());
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  function baseName(p) {
    const s = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
    const parts = s.split('/').filter(Boolean);
    return parts.length ? parts[parts.length - 1] : s;
  }

  function presetOf(id) {
    const list = state.presets || [];
    for (let i = 0; i < list.length; i++) {
      if (list[i].id === id) return list[i];
    }
    return { id: id, label: 'Agent', glyph: '◆', color: '#64748b', tagline: '', placeholder: 'Describe the work…' };
  }

  function agentById(id) {
    const list = state.agents || [];
    for (let i = 0; i < list.length; i++) {
      if (list[i].id === id) return list[i];
    }
    return null;
  }

  function sessionBySessionId(sid) {
    if (!sid) return null;
    const list = state.sessions || [];
    for (let i = 0; i < list.length; i++) {
      if (list[i].sessionID === sid) return list[i];
    }
    return null;
  }

  function currentFolder() {
    const list = state.folders || [];
    for (let i = 0; i < list.length; i++) {
      if (list[i].path === ui.folder) return list[i];
    }
    return null;
  }

  function sectionVisible(id) {
    return ui.sections[id] !== false;
  }

  // ---------------------------------------------------------- context meter

  /** Mirror of lib/sessions.js contextMeter: the token countdown model. */
  function meterOf(ctx) {
    if (!ctx || typeof ctx !== 'object') return null;
    const limit = toInt(ctx.limit);
    if (!limit) return null;
    const used = toInt(ctx.used);
    const reserve = toInt(ctx.reserve);
    const trigger = toInt(ctx.trigger) || Math.max(0, limit - reserve);
    const remaining = Math.max(0, limit - used);
    const remainingToTrigger = trigger > 0 ? Math.max(0, trigger - used) : null;
    const percent = Math.max(0, Math.min(100, Math.round((used / limit) * 100)));
    const leftPercent = Math.max(0, 100 - percent);
    let level = 'ok';
    if (remainingToTrigger !== null && remainingToTrigger <= 0) level = 'crit';
    else if (leftPercent <= 25) level = 'warn';
    return {
      used: used,
      limit: limit,
      reserve: reserve,
      trigger: trigger,
      remaining: remaining,
      remainingToTrigger: remainingToTrigger,
      percent: percent,
      leftPercent: leftPercent,
      level: level,
      steps: toInt(ctx.steps),
      compacted: Boolean(ctx.compacted),
      estimated: Boolean(ctx.estimated),
    };
  }

  function leftChip(ctx) {
    const m = meterOf(ctx);
    if (!m) return '';
    const label = m.remainingToTrigger === 0 ? 'compact' : fmtK(m.remaining) + ' left';
    return (
      '<span class="left-chip ' +
      m.level +
      '" title="' +
      esc(m.used + ' used of ' + m.limit + ' · compacts at ' + m.trigger) +
      '">' +
      esc(label) +
      '</span>'
    );
  }

  // ------------------------------------------------------------ orchestration

  function modelLabel(o) {
    if (!o) return '';
    if (o.modelName) return o.modelName;
    if (o.model && typeof o.model === 'object') return [o.model.providerID, o.model.id].filter(Boolean).join('/');
    return String(o.model || '');
  }

  function activityText(a) {
    if (!a) return '';
    const kind = a.kind || 'working';
    if (kind === 'tool') {
      if (a.tool) return 'Running ' + a.tool + (a.detail ? ' · ' + a.detail : '');
      return a.detail || 'Running a tool';
    }
    if (kind === 'thinking') return 'Thinking' + (a.tool ? ' · after ' + a.tool : '…');
    if (kind === 'compacting') return 'Compacting context…';
    if (kind === 'permission') return 'Waiting for permission' + (a.detail ? ' · ' + a.detail : '');
    if (kind === 'retry') return 'Retrying' + (a.detail ? ' · ' + a.detail : '…');
    if (kind === 'queued') return a.detail || 'Queued';
    return a.detail || kind;
  }

  function subtitleText() {
    const o = state.orchestrator;
    const agents = state.agents || [];
    const running = agents.filter(function (a) { return a.status === 'running'; }).length;
    const queued = agents.filter(function (a) { return a.status === 'queued'; }).length;
    const bridge = state.bridge || {};
    if (o) {
      const bits = [];
      if (o.status === 'busy') bits.push('Orchestrator working');
      else if (o.status === 'retry') bits.push('Orchestrator retrying');
      else bits.push('Orchestrator idle');
      const subs = (state.sections && state.sections.subagents) || [];
      if (subs.length) bits.push(subs.length + ' subagent' + (subs.length === 1 ? '' : 's'));
      if (running) bits.push(running + ' running');
      if (queued) bits.push(queued + ' queued');
      return bits.join(' · ');
    }
    if (agents.length) return running + ' running · ' + queued + ' queued';
    return bridge.alive ? 'Bridge connected · waiting for an OpenCode session' : 'Idle';
  }

  // -------------------------------------------------------------- chrome bits

  function renderChrome() {
    const sub = $('#subtitle');
    if (sub) sub.textContent = subtitleText();

    const warn = $('#warning');
    if (warn) {
      const cfg = state.config || {};
      let html = '';
      if (cfg.executableOk === false) {
        html =
          '<div class="banner err"><span>opencode CLI was not found (<code>' +
          esc(cfg.executable || 'opencode') +
          '</code>). Install it or set <code>agentDeck.executable</code>.</span>' +
          '<button class="btn tiny" data-action="settings">Settings</button></div>';
      }
      warn.innerHTML = html;
    }

    renderQuickActions();
  }

  function renderQuickActions() {
    const host = $('#quick-actions');
    if (!host) return;
    const agents = state.agents || [];
    const hasActive = agents.some(function (a) { return a.status === 'running' || a.status === 'queued'; });
    const board = state.board || { head: 0, messages: [] };
    const head = board.head || 0;
    const hiddenCount = SECTION_DEFS.filter(function (d) { return !sectionVisible(d.id); }).length;
    host.innerHTML =
      '<button class="qa" data-action="new" title="Deploy a new opencode agent in the background">' +
      '<span class="qa-ic">＋</span><span>New agent</span></button>' +
      '<button class="qa" data-action="board" title="Open the shared swarm board">' +
      '<span class="qa-ic">▤</span><span>Swarm board</span>' +
      (head ? '<span class="qa-badge">' + esc(String(head)) + '</span>' : '') +
      '</button>' +
      '<button class="qa" data-action="stop-all"' +
      (hasActive ? '' : ' disabled') +
      ' title="Stop every running or queued agent"><span class="qa-ic">■</span><span>Stop all</span></button>' +
      '<button class="qa" data-action="customize" title="Choose which sections appear">' +
      '<span class="qa-ic">☰</span><span>Customize sections</span>' +
      (hiddenCount ? '<span class="qa-badge muted">' + hiddenCount + ' hidden</span>' : '') +
      '</button>';
  }

  // ------------------------------------------------------------ orchestrator

  function orchestratorHtml() {
    const o = state.orchestrator;
    if (!o) return '';
    const meter = meterOf(o.context);
    const status = o.status === 'busy' ? 'busy' : o.status === 'retry' ? 'retry' : 'idle';
    const statusLabel = status === 'busy' ? 'Working' : status === 'retry' ? 'Retrying' : o.outcome === 'failed' ? 'Failed' : 'Idle';
    const model = modelLabel(o);
    const bits = [];
    if (model) bits.push('<span class="meta-chip model">' + esc(model) + '</span>');
    if (o.directory) bits.push('<span class="meta-chip" title="' + esc(o.directory) + '">📁 ' + esc(baseName(o.directory)) + '</span>');
    if (o.steps) bits.push('<span class="meta-chip">' + esc(String(o.steps)) + ' step' + (o.steps === 1 ? '' : 's') + '</span>');
    if (o.cost !== null && o.cost !== undefined && Number(o.cost) > 0) bits.push('<span class="meta-chip">$' + esc(Number(o.cost).toFixed(4)) + '</span>');

    let gauge = '';
    if (meter) {
      const fillPct = Math.max(0, Math.min(100, (meter.used / meter.limit) * 100));
      const trigPct = meter.trigger > 0 ? Math.max(0, Math.min(100, (meter.trigger / meter.limit) * 100)) : 0;
      const leftText =
        meter.remainingToTrigger === 0
          ? 'compacting soon'
          : meter.estimated
            ? 'est. left to compaction: ' + fmtK(meter.remainingToTrigger === null ? 0 : meter.remainingToTrigger)
            : 'compacts at ' + fmtK(meter.trigger);
      const footBits = [fmtK(meter.used) + ' used', meter.percent + '% of window'];
      if (meter.remainingToTrigger !== null && meter.remainingToTrigger > 0) {
        footBits.push(fmtK(meter.remainingToTrigger) + ' until compaction');
      }
      if (meter.compacted) footBits.push('compacted');
      gauge =
        '<div class="context level-' +
        esc(meter.level) +
        '" data-level="' +
        esc(meter.level) +
        '">' +
        '<div class="context-top">' +
        '<div class="countdown"><span class="count-num" data-countdown>' +
        esc(fmtK(meter.remaining)) +
        '</span><span class="count-unit">tokens left</span></div>' +
        '<div class="context-side">of ' +
        esc(fmtK(meter.limit)) +
        ' · ' +
        esc(leftText) +
        (meter.estimated ? ' <span class="est-tag" title="OpenCode context usage endpoint unavailable — estimated from step tokens and the model limit">est.</span>' : '') +
        '</div>' +
        '</div>' +
        '<div class="gauge" role="progressbar" aria-valuemin="0" aria-valuemax="' +
        esc(String(meter.limit)) +
        '" aria-valuenow="' +
        esc(String(meter.used)) +
        '" aria-label="Context window remaining">' +
        '<div class="gauge-fill" style="width:' +
        fillPct.toFixed(1) +
        '%"></div>' +
        (trigPct > 0 ? '<div class="gauge-trigger" style="left:' + trigPct.toFixed(1) + '%" title="Compaction threshold"></div>' : '') +
        '</div>' +
        '<div class="context-foot">' +
        esc(footBits.join(' · ')) +
        '</div>' +
        '</div>';
    } else {
      const t = o.tokens || {};
      const tin = toInt(t.input) + toInt(t.cacheRead) + toInt(t.cacheWrite);
      const tout = toInt(t.output) + toInt(t.reasoning);
      const bitsT = [];
      if (tin) bitsT.push(fmtK(tin) + ' in');
      if (tout) bitsT.push(fmtK(tout) + ' out');
      gauge =
        '<div class="context level-unknown">' +
        '<div class="context-top"><div class="countdown"><span class="count-num">—</span><span class="count-unit">tokens left</span></div>' +
        '<div class="context-side">context window pending usage</div></div>' +
        '<div class="gauge"><div class="gauge-fill" style="width:0%"></div></div>' +
        '<div class="context-foot">' +
        esc(bitsT.length ? bitsT.join(' · ') : 'Waiting for the first model step') +
        '</div></div>';
    }

    let live = '';
    if (o.status === 'busy' || o.status === 'retry') {
      const act = o.activity ? activityText(o.activity) : 'Working…';
      const since = o.activity && o.activity.since ? o.activity.since : o.startedAt || o.updatedAt || 0;
      live =
        '<div class="orch-live"><span class="pulse" aria-hidden="true"></span><span class="live-text">' +
        esc(act) +
        '</span>' +
        (since ? '<span class="live-time" data-since="' + esc(String(since)) + '">' + esc(fmtElapsed(Date.now() - since)) + '</span>' : '') +
        '</div>';
    } else if (o.error) {
      live = '<div class="orch-live err"><span class="live-text">' + esc(o.error) + '</span></div>';
    } else if (o.lastText) {
      live = '<div class="orch-live quiet"><span class="live-text">' + esc(o.lastText) + '</span></div>';
    }
    if (o.activity && o.activity.kind === 'permission') {
      live =
        '<div class="orch-live warn"><span class="pulse" aria-hidden="true"></span><span class="live-text">' +
        esc(activityText(o.activity)) +
        '</span></div>';
    }

    return (
      '<div class="orch-card level-' +
      esc(meter ? meter.level : 'unknown') +
      '">' +
      '<div class="orch-head">' +
      '<div class="orch-mark" aria-hidden="true">◈</div>' +
      '<div class="orch-titles">' +
      '<div class="orch-kicker">Orchestrator</div>' +
      '<div class="orch-title" title="' +
      esc(o.title) +
      '">' +
      esc(o.title || 'OpenCode session') +
      '</div>' +
      '</div>' +
      '<span class="pill ' +
      status +
      '"><span class="dot"></span>' +
      esc(statusLabel) +
      '</span>' +
      '</div>' +
      (bits.length ? '<div class="orch-meta">' + bits.join('') + '</div>' : '') +
      gauge +
      live +
      '</div>'
    );
  }

  function orchestratorMissingHtml() {
    const bridge = state.bridge || {};
    const last = bridge.lastFeedAt ? 'last update ' + fmtAgo(Date.now() - bridge.lastFeedAt) : 'no feed yet';
    return (
      '<div class="orch-missing">' +
      '<div class="orch-missing-text"><b>No orchestrator session observed</b><span>Start a session in OpenCode with the swarm plugin installed — your main model becomes the orchestrator and its token countdown appears here. (' +
      esc(bridge.alive ? 'bridge live' : 'bridge idle') +
      ' · ' +
      esc(last) +
      ')</span></div>' +
      '<button class="btn tiny" data-action="install-plugin">Install plugin</button>' +
      '</div>'
    );
  }

  // ------------------------------------------------------------------ rows

  function stateGlyph(st) {
    if (st === 'active') return '<span class="glyph st-active" title="Working" aria-label="Working">○</span>';
    if (st === 'queued') return '<span class="glyph st-queued" title="Queued" aria-label="Queued">◌</span>';
    if (st === 'done') return '<span class="glyph st-done" title="Done" aria-label="Done">✓</span>';
    if (st === 'failed' || st === 'killed') return '<span class="glyph st-failed" title="Failed" aria-label="Failed">✕</span>';
    return '<span class="glyph st-stopped" title="Stopped" aria-label="Stopped">–</span>';
  }

  function rowSubForAgent(a) {
    const s = sessionBySessionId(a.sessionID);
    const bits = [];
    if (s && s.activity) bits.push(activityText(s.activity));
    else if (a.status === 'running') bits.push('Running');
    else if (a.status === 'queued') bits.push('Queued' + (a.queuedCount ? ' · ' + a.queuedCount + ' message' + (a.queuedCount === 1 ? '' : 's') + ' waiting' : ''));
    else if (a.status === 'done') bits.push('Done');
    else if (a.status === 'stopped') bits.push('Stopped');
    else if (a.status === 'interrupted') bits.push('Interrupted');
    else if (a.status === 'failed') bits.push(a.error || 'Failed');
    if (a.childrenCount > 0) bits.push(a.childrenCount + ' subagent' + (a.childrenCount === 1 ? '' : 's'));
    const preset = presetOf(a.role);
    return { text: bits.join(' · '), role: (a.roleLabel || preset.label || '') + ' ' + (a.roleGlyph || preset.glyph || '') };
  }

  function subagentRowHtml(item) {
    if (item.kind === 'session') {
      const m = meterOf(item.context);
      const sub = [item.model, item.state === 'active' ? 'Working…' : item.state === 'failed' ? 'Failed' : 'Done'].filter(Boolean).join(' · ');
      return (
        '<div class="srow" data-row-kind="session" data-session="' +
        esc(item.sessionID) +
        '">' +
        stateGlyph(item.state) +
        '<div class="srow-main"><div class="srow-title">' +
        esc(item.label) +
        '</div><div class="srow-sub">' +
        esc(sub) +
        '</div></div>' +
        (m ? '<div class="srow-side">' + leftChip(item.context) + '</div>' : '') +
        '</div>'
      );
    }
    const a = agentById(item.id);
    if (!a) return '';
    const s = sessionBySessionId(a.sessionID);
    const ctx = (s && s.context) || a.context || null;
    const sub = rowSubForAgent(a);
    const time =
      a.status === 'running' && a.startedAt
        ? '<span class="row-time" data-since="' + esc(String(a.startedAt)) + '">' + esc(fmtElapsed(Date.now() - a.startedAt)) + '</span>'
        : a.endedAt
          ? '<span class="row-time">' + esc(fmtAgo(Date.now() - a.endedAt)) + '</span>'
          : '';
    const actions = [];
    if (a.status === 'running' || a.status === 'queued') {
      actions.push('<button class="mini danger" data-action="stop" data-id="' + esc(a.id) + '" title="Stop this agent">Stop</button>');
    }
    actions.push('<button class="mini" data-action="log" data-id="' + esc(a.id) + '" title="Open the agent log">Log</button>');
    return (
      '<div class="srow clickable" data-action="log" data-id="' +
      esc(a.id) +
      '" title="' +
      esc(a.title + ' — ' + (a.task || '')) +
      '">' +
      stateGlyph(item.state) +
      '<div class="srow-main">' +
      '<div class="srow-title">' +
      esc(item.label) +
      (sub.role.trim() ? '<span class="row-role">' + esc(sub.role.trim()) + '</span>' : '') +
      '</div>' +
      '<div class="srow-sub">' +
      esc(sub.text) +
      (time ? ' · ' + time : '') +
      '</div>' +
      '</div>' +
      '<div class="srow-side">' +
      (ctx ? leftChip(ctx) : '') +
      actions.join('') +
      '</div>' +
      '</div>'
    );
  }

  function backgroundRowHtml(item) {
    const since = item.since || Date.now();
    const active = item.state === 'active';
    const act = activityText(item.activity);
    const m = meterOf(item.context);
    return (
      '<div class="srow">' +
      stateGlyph(item.state) +
      '<div class="srow-main"><div class="srow-title">' +
      esc(item.label) +
      '</div><div class="srow-sub">' +
      esc(act) +
      (active ? ' · <span class="row-time" data-since="' + esc(String(since)) + '">' + esc(fmtElapsed(Date.now() - since)) + '</span>' : '') +
      '</div></div>' +
      (m ? '<div class="srow-side">' + leftChip(item.context) + '</div>' : '') +
      '</div>'
    );
  }

  function linkRowHtml(item, glyph) {
    return (
      '<div class="srow clickable" data-action="open-external" data-url="' +
      esc(item.url) +
      '" title="' +
      esc(item.url) +
      '">' +
      '<span class="row-ic" aria-hidden="true">' +
      glyph +
      '</span>' +
      '<div class="srow-main"><div class="srow-title link">' +
      esc(item.url.replace(/^https?:\/\//i, '')) +
      '</div>' +
      (item.source ? '<div class="srow-sub">' + esc(item.source) + '</div>' : '') +
      '</div>' +
      '<span class="row-arrow" aria-hidden="true">↗</span>' +
      '</div>'
    );
  }

  function fileRowHtml(item, glyph, withKind) {
    const base = (state.git && state.git.dir) || (state.orchestrator && state.orchestrator.directory) || '';
    const subBits = [];
    if (withKind && item.kind) subBits.push(item.kind);
    if (item.source) subBits.push(item.source);
    if (item.path && item.path !== item.name) subBits.push(item.path);
    return (
      '<div class="srow clickable" data-action="open-file" data-path="' +
      esc(item.path) +
      '" data-base="' +
      esc(base) +
      '" title="' +
      esc(item.path) +
      '">' +
      '<span class="row-ic" aria-hidden="true">' +
      glyph +
      '</span>' +
      '<div class="srow-main"><div class="srow-title">' +
      esc(item.name || baseName(item.path)) +
      '</div>' +
      (subBits.length ? '<div class="srow-sub">' + esc(subBits.join(' · ')) + '</div>' : '') +
      '</div>' +
      '</div>'
    );
  }

  function modifiedFileRowHtml(f) {
    const base = (state.git && state.git.dir) || '';
    const code = String(f.status || '?');
    let cls = 'mod';
    let label = code;
    if (code === '??') {
      cls = 'new';
      label = 'U';
    } else if (code.indexOf('A') >= 0) {
      cls = 'new';
      label = 'A';
    } else if (code.indexOf('D') >= 0) {
      cls = 'del';
      label = 'D';
    } else if (code.indexOf('R') >= 0) {
      cls = 'ren';
      label = 'R';
    } else if (code.indexOf('M') >= 0) {
      label = 'M';
    }
    const name = baseName(f.path);
    return (
      '<div class="srow clickable" data-action="open-file" data-path="' +
      esc(f.path) +
      '" data-base="' +
      esc(base) +
      '" title="' +
      esc(f.path) +
      '">' +
      '<span class="file-state ' +
      cls +
      '" aria-label="' +
      esc(label) +
      '">' +
      esc(label) +
      '</span>' +
      '<div class="srow-main"><div class="srow-title">' +
      esc(name) +
      '</div>' +
      (f.path !== name ? '<div class="srow-sub">' + esc(f.path) + '</div>' : '') +
      '</div>' +
      '</div>'
    );
  }

  function simpleTextRowHtml(text, source, glyph) {
    return (
      '<div class="srow">' +
      '<span class="row-ic" aria-hidden="true">' +
      glyph +
      '</span>' +
      '<div class="srow-main"><div class="srow-title plain">' +
      esc(text) +
      '</div>' +
      (source ? '<div class="srow-sub">' + esc(source) + '</div>' : '') +
      '</div></div>'
    );
  }

  // ---------------------------------------------------------------- sections

  function sectionItems(id) {
    const sec = state.sections || {};
    switch (id) {
      case 'subagents':
        return Array.isArray(sec.subagents) ? sec.subagents : [];
      case 'background':
        return Array.isArray(sec.backgroundTasks) ? sec.backgroundTasks : [];
      case 'goals':
        return Array.isArray(sec.goals) ? sec.goals : [];
      case 'artifacts':
        return Array.isArray(sec.artifacts) ? sec.artifacts : [];
      case 'documents':
        return Array.isArray(sec.documents) ? sec.documents : [];
      case 'uploads':
        return Array.isArray(sec.uploads) ? sec.uploads : [];
      case 'links':
        return Array.isArray(sec.links) ? sec.links : [];
      case 'pullRequests':
        return Array.isArray(sec.pullRequests) ? sec.pullRequests : [];
      case 'sideQuestions':
        return Array.isArray(sec.questions) ? sec.questions : [];
      case 'skills':
        return Array.isArray(sec.skills) ? sec.skills : [];
      case 'modifiedFiles':
        return (state.git && Array.isArray(state.git.files) ? state.git.files : []).map(function (f) {
          return { path: f.path, status: f.status };
        });
      default:
        return [];
    }
  }

  function rowHtml(sectionId, item) {
    switch (sectionId) {
      case 'subagents':
        return subagentRowHtml(item);
      case 'background':
        return backgroundRowHtml(item);
      case 'goals':
        return simpleTextRowHtml(item.text, item.source ? 'from ' + item.source : '', '◎');
      case 'artifacts':
        return fileRowHtml(item, item.kind === 'upload' ? '⇧' : '▣', false);
      case 'documents':
        return fileRowHtml(item, '▤', false);
      case 'uploads':
        return fileRowHtml(item, '⇧', false);
      case 'links':
        return linkRowHtml(item, '↗');
      case 'pullRequests':
        return linkRowHtml(item, '⑂');
      case 'sideQuestions':
        return simpleTextRowHtml(item.text, item.source ? 'from ' + item.source : '', '?');
      case 'skills':
        return simpleTextRowHtml(item.name, item.source ? 'used by ' + item.source : '', '✦');
      case 'modifiedFiles':
        return modifiedFileRowHtml(item);
      default:
        return '';
    }
  }

  function renderSections() {
    const host = $('#sections');
    const idle = $('#idle');
    const orch = $('#orchestrator');
    const qa = $('#quick-actions');
    if (!host || !idle || !orch) return;

    const o = state.orchestrator;
    const agents = state.agents || [];
    const sessions = state.sessions || [];
    const hasContent = Boolean(o) || agents.length > 0 || sessions.length > 0;

    if (!hasContent) {
      orch.innerHTML = '';
      orch.hidden = true;
      host.innerHTML = '';
      host.hidden = true;
      idle.hidden = false;
      idle.innerHTML = idleHtml();
      if (qa) qa.hidden = false;
      return;
    }

    idle.hidden = true;
    idle.innerHTML = '';
    host.hidden = false;
    orch.hidden = false;
    orch.innerHTML = o ? orchestratorHtml() : orchestratorMissingHtml();
    if (qa) qa.hidden = false;

    const html = [];
    for (let s = 0; s < SECTION_DEFS.length; s++) {
      const def = SECTION_DEFS[s];
      if (!sectionVisible(def.id)) continue;
      const items = sectionItems(def.id);
      const showAll = ui.seeAll.has(def.id);
      const cap = def.id === 'subagents' ? 5 : 4;
      const shown = showAll ? items : items.slice(0, cap);
      const rows = shown
        .map(function (item) {
          return rowHtml(def.id, item);
        })
        .join('');
      const empty = items.length ? '' : '<div class="sec-empty">' + esc(def.empty || 'Nothing yet') + '</div>';
      const more =
        items.length > cap
          ? '<button class="see-all" data-action="see-all" data-section="' +
            esc(def.id) +
            '">' +
            (showAll ? 'Show less' : 'See all ' + items.length) +
            '</button>'
          : '';
      const menuOpen = ui.menuSection === def.id;
      const menuItems = [
        '<button class="sec-menu-item" role="menuitem" data-action="hide-section" data-section="' +
          esc(def.id) +
          '">Hide section</button>',
      ];
      if (items.length > cap) {
        menuItems.push(
          '<button class="sec-menu-item" role="menuitem" data-action="see-all" data-section="' +
            esc(def.id) +
            '">' +
            (showAll ? 'Show less' : 'See all ' + items.length) +
            '</button>'
        );
      }
      menuItems.push('<button class="sec-menu-item" role="menuitem" data-action="customize">Customize sections…</button>');
      const menu = menuOpen ? '<div class="sec-menu" role="menu">' + menuItems.join('') + '</div>' : '';
      html.push(
        '<section class="sec" data-section="' +
          esc(def.id) +
          '">' +
          '<header class="sec-head">' +
          '<span class="sec-glyph" aria-hidden="true">' +
          esc(def.glyph) +
          '</span>' +
          '<h2 class="sec-title">' +
          esc(def.title) +
          '</h2>' +
          '<span class="sec-count' +
          (items.length ? '' : ' zero') +
          '">' +
          esc(String(items.length)) +
          '</span>' +
          '<span class="spacer"></span>' +
          '<button class="icon-btn sec-more" data-action="section-menu" data-section="' +
          esc(def.id) +
          '" aria-label="Options for ' +
          esc(def.title) +
          '" aria-haspopup="menu" aria-expanded="' +
          (menuOpen ? 'true' : 'false') +
          '" title="Section options">⋯</button>' +
          menu +
          '</header>' +
          '<div class="sec-body">' +
          rows +
          empty +
          more +
          '</div>' +
          '</section>'
      );
    }
    host.innerHTML = html.join('');
  }

  function idleHtml() {
    const bridge = state.bridge || {};
    const live = Boolean(bridge.alive);
    return (
      '<div class="idle-inner">' +
      '<div class="idle-mark" aria-hidden="true">◈</div>' +
      '<h2 class="idle-title">Agent Deck</h2>' +
      '<p class="idle-sub">Open a session in OpenCode. Your main model is the orchestrator — it deploys workers with <code>swarm</code>, they report on the board, and everything shows up here.</p>' +
      '<div class="idle-actions">' +
      '<button class="btn" data-action="board">Swarm board</button>' +
      '<button class="btn" data-action="install-plugin">Install swarm plugin</button>' +
      '<button class="btn ghost" data-action="refresh">Refresh</button>' +
      '</div>' +
      '<div class="idle-bridge"><span class="bridge-dot ' +
      (live ? 'on' : 'off') +
      '"></span>' +
      (live ? 'Bridge connected — waiting for an OpenCode session' : 'Bridge idle — install the plugin, then start an OpenCode session in this workspace') +
      '</div>' +
      '</div>'
    );
  }

  // ------------------------------------------------------------------ modals

  function syncIsolateDefault() {
    const f = currentFolder();
    const def = (state.config && state.config.isolateByDefault) !== false;
    if (ui.isolate === null || ui.isolate === undefined || !f || !f.isGit) {
      ui.isolate = Boolean(f && f.isGit && def);
    }
  }

  function openNewModal() {
    if (!ui.role) ui.role = 'feature';
    const folders = state.folders || [];
    if (!ui.folder || !folders.some(function (f) { return f.path === ui.folder; })) {
      ui.folder = folders.length ? folders[0].path : '';
      ui.isolate = null;
    }
    syncIsolateDefault();
    modal = { type: 'new' };
    renderModal();
    const ta = $('#f-task');
    if (ta) setTimeout(function () { ta.focus(); }, 0);
  }

  function openLogModal(id) {
    const a = agentById(id);
    modal = { type: 'log', id: id };
    logText = a && a.hasLog === false && !a.startedAt ? '' : 'Loading log…';
    renderModal();
    vscode.postMessage({ type: 'watchLog', id: id });
    updateLogPre(true);
  }

  function openBoardModal() {
    modal = { type: 'board' };
    renderModal();
    const ta = $('#board-input');
    if (ta) {
      ta.value = ui.boardDraft || '';
      setTimeout(function () { ta.focus(); }, 0);
    }
    scrollBoardToEnd();
  }

  function openCustomizeModal() {
    if (ui.menuSection) {
      ui.menuSection = null;
      renderSections();
    }
    modal = { type: 'customize' };
    renderModal();
  }

  function closeModal() {
    if (modal && modal.type === 'log') {
      vscode.postMessage({ type: 'unwatchLog', id: modal.id });
    }
    modal = null;
    renderModal();
  }

  function renderModal() {
    const root = $('#modal-root');
    if (!root) return;
    if (!modal) {
      root.innerHTML = '';
      return;
    }
    if (modal.type === 'new') root.innerHTML = newModalHtml();
    else if (modal.type === 'log') root.innerHTML = logModalHtml(modal.id);
    else if (modal.type === 'board') root.innerHTML = boardModalHtml();
    else if (modal.type === 'customize') root.innerHTML = customizeModalHtml();
  }

  function boardModalHtml() {
    const board = state.board || { messages: [] };
    const messages = Array.isArray(board.messages) ? board.messages : [];
    const list = messages.length
      ? messages
          .map(function (m) {
            const kind = m.kind === 'system' ? 'system' : m.kind === 'status' ? 'status' : 'post';
            return (
              '<div class="board-msg ' +
              kind +
              '">' +
              '<div class="board-msg-head">' +
              '<b>@' +
              esc(m.from || 'coordinator') +
              '</b>' +
              '<span class="board-seq">#' +
              esc(String(m.seq)) +
              '</span>' +
              '<span class="board-time">' +
              esc(clock(m.ts)) +
              '</span>' +
              (kind !== 'post' ? '<span class="board-kind">' + esc(kind) + '</span>' : '') +
              '</div>' +
              '<div class="board-msg-text">' +
              esc(m.text || '') +
              '</div>' +
              '</div>'
            );
          })
          .join('')
      : '<div class="board-empty">No posts yet. The orchestrator and its workers talk here — mention <code>@name</code> to wake a worker.</div>';
    return (
      '<div class="overlay" id="board-overlay">' +
      '<div class="drawer wide" role="dialog" aria-modal="true" aria-label="Swarm board">' +
      '<header class="drawer-head">' +
      '<div class="log-head-info">' +
      '<span class="log-role">▤ Swarm board</span>' +
      '<h2 class="log-head-title">' +
      esc(board.title || 'Shared board') +
      ' <span class="board-head">#' +
      esc(String(board.head || 0)) +
      '</span></h2>' +
      '</div>' +
      '<span class="spacer"></span>' +
      '<button class="icon-btn" data-action="close-modal" aria-label="Close board">✕</button>' +
      '</header>' +
      '<div class="board-list" id="board-list">' +
      list +
      '</div>' +
      '<footer class="board-compose">' +
      '<textarea id="board-input" class="input textarea" rows="2" placeholder="Post to the board… mention @worker to wake it, @coordinator to reach the orchestrator">' +
      esc(ui.boardDraft || '') +
      '</textarea>' +
      '<button class="btn primary" data-action="post-board">Send</button>' +
      '</footer>' +
      '</div></div>'
    );
  }

  function customizeModalHtml() {
    const rows = CHECKLIST_ORDER.map(function (id) {
      const def = SECTION_BY_ID[id];
      if (!def) return '';
      const on = sectionVisible(id);
      const count = sectionItems(id).length;
      return (
        '<label class="check-row">' +
        '<input type="checkbox" data-section-toggle="' +
        esc(id) +
        '"' +
        (on ? ' checked' : '') +
        ' />' +
        '<span class="check-glyph" aria-hidden="true">' +
        esc(def.glyph) +
        '</span>' +
        '<span class="check-label">' +
        esc(def.title) +
        '</span>' +
        '<span class="check-count' +
        (count ? '' : ' zero') +
        '">' +
        esc(String(count)) +
        '</span>' +
        '</label>'
      );
    }).join('');
    return (
      '<div class="overlay" id="customize-overlay">' +
      '<div class="modal narrow" role="dialog" aria-modal="true" aria-label="Customize sections">' +
      '<header class="modal-head">' +
      '<div><h2>Customize Sections</h2><p class="muted">Choose which sections Agent Deck shows in the sidebar.</p></div>' +
      '<button class="icon-btn" data-action="close-modal" aria-label="Close">✕</button>' +
      '</header>' +
      '<div class="modal-body"><div class="check-list">' +
      rows +
      '</div></div>' +
      '<footer class="modal-foot">' +
      '<button class="btn tiny" data-action="reset-sections">Reset to defaults</button>' +
      '<span class="spacer"></span>' +
      '<button class="btn primary" data-action="close-modal">Done</button>' +
      '</footer>' +
      '</div></div>'
    );
  }

  function newModalHtml() {
    const preset = presetOf(ui.role);
    const folders = state.folders || [];
    const f = currentFolder();
    const cfg = state.config || {};

    const roles = (state.presets || [])
      .map(function (p) {
        const on = p.id === ui.role ? ' on' : '';
        return (
          '<button type="button" class="role' +
          on +
          '" data-action="pick-role" data-role="' +
          esc(p.id) +
          '" style="--accent:' +
          esc(p.color) +
          '">' +
          '<span class="role-glyph" aria-hidden="true">' +
          esc(p.glyph) +
          '</span>' +
          '<span class="role-name">' +
          esc(p.label) +
          '</span>' +
          '</button>'
        );
      })
      .join('');

    const options = folders
      .map(function (folder) {
        const sel = folder.path === ui.folder ? ' selected' : '';
        return (
          '<option value="' +
          esc(folder.path) +
          '"' +
          sel +
          '>' +
          esc(folder.name) +
          ' — ' +
          esc(folder.path) +
          '</option>'
        );
      })
      .join('');

    let folderBlock = '';
    if (f) {
      const disabled = f.isGit ? '' : ' disabled';
      const checked = ui.isolate && f.isGit ? ' checked' : '';
      const hint = f.isGit
        ? 'Creates branch <code>agent/&lt;name&gt;</code> in a separate worktree — your working copy stays untouched.'
        : 'Not a git repository — the agent will edit this folder directly.';
      folderBlock =
        '<label class="check' +
        (f.isGit ? '' : ' muted') +
        '"><input type="checkbox" id="f-isolate"' +
        disabled +
        checked +
        ' /><span>Isolate in a fresh git worktree + branch</span></label>' +
        '<p class="hint">' +
        hint +
        '</p>';
    } else {
      folderBlock = '<p class="hint">No project folder selected. Click Browse… to choose one.</p>';
    }

    const modelPlaceholder = 'Model (optional' + (cfg.defaultModel ? ' — default ' + cfg.defaultModel : '') + ')';

    return (
      '<div class="overlay" id="modal-overlay">' +
      '<div class="modal" role="dialog" aria-modal="true" aria-label="Deploy a new agent">' +
      '<header class="modal-head">' +
      '<div><h2>Deploy a new agent</h2><p class="muted">Runs locally with your opencode CLI in the background — keep working while it does.</p></div>' +
      '<button class="icon-btn" data-action="close-modal" aria-label="Close">✕</button>' +
      '</header>' +
      '<div class="modal-body">' +
      '<section>' +
      '<div class="step">1 · Pick the kind of work</div>' +
      '<div class="roles">' +
      roles +
      '</div>' +
      '<p class="role-hint" style="--accent:' +
      esc(preset.color) +
      '">' +
      esc(preset.tagline) +
      '</p>' +
      '</section>' +
      '<section>' +
      '<div class="step">2 · Project folder</div>' +
      '<div class="row">' +
      '<select id="f-folder" class="input"' +
      (folders.length ? '' : ' disabled') +
      '>' +
      (folders.length ? options : '<option value="">No folders found</option>') +
      '</select>' +
      '<button class="btn" data-action="browse">Browse…</button>' +
      '</div>' +
      folderBlock +
      '</section>' +
      '<section>' +
      '<div class="step">3 · What should it do?</div>' +
      '<textarea id="f-task" class="input textarea" rows="4" placeholder="' +
      esc(preset.placeholder) +
      '">' +
      esc(ui.task) +
      '</textarea>' +
      '<div class="row two">' +
      '<input id="f-title" class="input" autocomplete="off" placeholder="Agent name (optional)" value="' +
      esc(ui.title) +
      '" />' +
      '<input id="f-model" class="input" autocomplete="off" placeholder="' +
      esc(modelPlaceholder) +
      '" value="' +
      esc(ui.model) +
      '" />' +
      '</div>' +
      '</section>' +
      '</div>' +
      '<footer class="modal-foot">' +
      '<span class="hint">Runs unattended' +
      (cfg.autoApprove ? ' with <code>--auto</code> approval' : '') +
      ' · <kbd>Ctrl</kbd>+<kbd>Enter</kbd> to deploy</span>' +
      '<span class="spacer"></span>' +
      '<button class="btn" data-action="close-modal">Cancel</button>' +
      '<button class="btn primary" data-action="deploy">Deploy Agent</button>' +
      '</footer>' +
      '</div></div>'
    );
  }

  function logModalHtml(id) {
    const a = agentById(id);
    let head = '<span class="log-role">Agent</span><h2 class="log-head-title">' + esc(id) + '</h2>';
    if (a) {
      const preset = presetOf(a.role);
      head =
        '<span class="log-role">' +
        esc(preset.glyph) +
        ' ' +
        esc(preset.label) +
        '</span>' +
        '<h2 class="log-head-title">' +
        esc(a.title) +
        '</h2>';
    }
    const actions = [];
    if (a) {
      if (a.status === 'running' || a.status === 'queued') {
        actions.push('<button class="btn tiny danger" data-action="stop" data-id="' + esc(a.id) + '">Stop</button>');
      }
      actions.push('<button class="btn tiny" data-action="reveal" data-id="' + esc(a.id) + '">Reveal folder</button>');
      if (a.worktree) {
        actions.push('<button class="btn tiny" data-action="open-worktree" data-id="' + esc(a.id) + '">Open worktree</button>');
      }
      if (a.status !== 'running' && a.status !== 'queued') {
        actions.push('<button class="btn tiny" data-action="clone" data-id="' + esc(a.id) + '">Run again</button>');
        actions.push('<button class="btn tiny ghost-danger" data-action="delete" data-id="' + esc(a.id) + '">Delete</button>');
      }
    }
    return (
      '<div class="overlay" id="log-overlay">' +
      '<div class="drawer" role="dialog" aria-modal="true" aria-label="Agent log">' +
      '<header class="drawer-head">' +
      '<div class="log-head-info">' +
      head +
      '</div>' +
      '<span class="spacer"></span>' +
      actions.join('') +
      '<button class="btn tiny" data-action="copy-log">Copy</button>' +
      '<button class="icon-btn" data-action="close-modal" aria-label="Close log">✕</button>' +
      '</header>' +
      '<pre class="log-pre" id="log-pre"></pre>' +
      '</div></div>'
    );
  }

  function updateLogPre(forceBottom) {
    const pre = document.getElementById('log-pre');
    if (!pre) return;
    const wasBottom = forceBottom || pre.scrollHeight - pre.scrollTop - pre.clientHeight < 90;
    const text = logText || 'No output yet.';
    if (pre.textContent !== text) pre.textContent = text;
    if (wasBottom) pre.scrollTop = pre.scrollHeight;
  }

  function scrollBoardToEnd() {
    const list = document.getElementById('board-list');
    if (list) list.scrollTop = list.scrollHeight;
  }

  // --------------------------------------------------------------- actions

  function syncModalInputs() {
    const g = function (id) { return document.getElementById(id); };
    if (g('f-task')) ui.task = g('f-task').value;
    if (g('f-title')) ui.title = g('f-title').value;
    if (g('f-model')) ui.model = g('f-model').value;
    if (g('f-folder')) ui.folder = g('f-folder').value;
    if (g('f-isolate')) ui.isolate = g('f-isolate').checked;
    if (g('board-input')) ui.boardDraft = g('board-input').value;
  }

  function deploy() {
    syncModalInputs();
    const task = String(ui.task || '').trim();
    if (!ui.folder) {
      showToast('error', 'Choose a project folder.');
      return;
    }
    if (!task) {
      showToast('error', 'Describe what the agent should do.');
      const ta = $('#f-task');
      if (ta) ta.focus();
      return;
    }
    const f = currentFolder();
    const isolate = Boolean(f && f.isGit && ui.isolate);
    vscode.postMessage({
      type: 'spawnAgent',
      payload: {
        role: ui.role,
        task: task,
        folder: ui.folder,
        isolate: isolate,
        title: String(ui.title || '').trim(),
        model: String(ui.model || '').trim(),
      },
    });
    ui.task = '';
    ui.title = '';
    ui.model = '';
    closeModal();
  }

  function postBoard() {
    const ta = document.getElementById('board-input');
    const text = String((ta && ta.value) || ui.boardDraft || '').trim();
    if (!text) return;
    vscode.postMessage({ type: 'postBoard', text: text });
    ui.boardDraft = '';
    if (ta) ta.value = '';
  }

  function persistSections() {
    try {
      vscode.setState({ sections: ui.sections });
    } catch (e) {
      /* ignore */
    }
  }

  function showToast(kind, message) {
    const root = $('#toast-root');
    if (!root) return;
    const div = document.createElement('div');
    div.className = 'toast' + (kind === 'error' ? ' err' : '');
    div.textContent = String(message || '');
    root.innerHTML = '';
    root.appendChild(div);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      root.innerHTML = '';
    }, 4200);
  }

  function onState(next) {
    state = next || state;
    if (!Array.isArray(state.agents)) state.agents = [];
    if (!Array.isArray(state.presets)) state.presets = [];
    if (!Array.isArray(state.folders)) state.folders = [];
    if (!Array.isArray(state.sessions)) state.sessions = [];
    if (!state.config) state.config = {};
    if (!state.sections) state.sections = {};
    if (!state.board) state.board = { messages: [] };
    if (!state.git) state.git = { files: [] };
    if (modal && modal.type === 'log') {
      const a = agentById(modal.id);
      if (!a) {
        closeModal();
        return;
      }
    }
    renderChrome();
    renderSections();
    if (modal && modal.type === 'board') {
      // Keep the composer draft while re-rendering the list.
      const ta = document.getElementById('board-input');
      if (ta) ui.boardDraft = ta.value;
      renderModal();
      const ta2 = document.getElementById('board-input');
      if (ta2) {
        ta2.value = ui.boardDraft || '';
        ta2.focus();
      }
      scrollBoardToEnd();
    } else if (modal && modal.type === 'customize') {
      renderModal();
    } else if (modal && modal.type === 'log') {
      renderModal();
      updateLogPre(false);
    }
  }

  // ----------------------------------------------------------------- events

  document.addEventListener('click', function (e) {
    const target = e.target;
    if (target && target.classList && target.classList.contains('overlay')) {
      if (target.id === 'modal-overlay' || target.id === 'log-overlay' || target.id === 'board-overlay' || target.id === 'customize-overlay') {
        closeModal();
      }
      return;
    }
    const el = e.target.closest ? e.target.closest('[data-action]') : null;
    // Clicking anywhere outside an open section options menu closes it.
    const onMenuBtn = e.target.closest ? e.target.closest('[data-action="section-menu"]') : null;
    const inMenu = e.target.closest ? e.target.closest('.sec-menu') : null;
    if (ui.menuSection && !onMenuBtn && !inMenu) {
      ui.menuSection = null;
      renderSections();
    }
    if (!el) return;
    const action = el.getAttribute('data-action');
    const id = el.getAttribute('data-id');

    switch (action) {
      case 'new':
        openNewModal();
        break;
      case 'board':
        openBoardModal();
        break;
      case 'customize':
        openCustomizeModal();
        break;
      case 'section-menu': {
        const sec = el.getAttribute('data-section');
        ui.menuSection = ui.menuSection === sec ? null : sec;
        renderSections();
        break;
      }
      case 'hide-section': {
        const sec = el.getAttribute('data-section');
        if (sec && SECTION_BY_ID[sec]) {
          ui.sections[sec] = false;
          ui.menuSection = null;
          persistSections();
          renderChrome();
          renderSections();
        }
        break;
      }
      case 'stop-all':
        if (!el.disabled) vscode.postMessage({ type: 'stopAll' });
        break;
      case 'refresh':
        vscode.postMessage({ type: 'refresh' });
        break;
      case 'install-plugin':
        vscode.postMessage({ type: 'installPlugin' });
        break;
      case 'open-file':
        vscode.postMessage({
          type: 'openFile',
          path: el.getAttribute('data-path') || '',
          base: el.getAttribute('data-base') || '',
        });
        break;
      case 'open-external':
        vscode.postMessage({ type: 'openExternal', url: el.getAttribute('data-url') || '' });
        break;
      case 'stop':
        vscode.postMessage({ type: 'stopAgent', id: id });
        break;
      case 'log':
        openLogModal(id);
        break;
      case 'reveal':
        vscode.postMessage({ type: 'revealFolder', id: id });
        break;
      case 'open-worktree':
        vscode.postMessage({ type: 'openWorktree', id: id });
        break;
      case 'clone':
        vscode.postMessage({ type: 'cloneAgent', id: id });
        break;
      case 'delete':
        vscode.postMessage({ type: 'deleteAgent', id: id });
        break;
      case 'see-all': {
        const sec = el.getAttribute('data-section');
        if (ui.seeAll.has(sec)) ui.seeAll.delete(sec);
        else ui.seeAll.add(sec);
        ui.menuSection = null;
        renderSections();
        break;
      }
      case 'post-board':
        postBoard();
        break;
      case 'reset-sections':
        ui.sections = {};
        ui.menuSection = null;
        persistSections();
        renderChrome();
        renderSections();
        renderModal();
        break;
      case 'close-modal':
        closeModal();
        break;
      case 'pick-role':
        syncModalInputs();
        ui.role = el.getAttribute('data-role') || 'feature';
        renderModal();
        break;
      case 'browse':
        syncModalInputs();
        vscode.postMessage({ type: 'browseFolder' });
        break;
      case 'deploy':
        deploy();
        break;
      case 'copy-log':
        if (modal && modal.type === 'log') vscode.postMessage({ type: 'copyLog', id: modal.id });
        break;
      case 'settings':
        vscode.postMessage({ type: 'openSettings' });
        break;
      default:
        break;
    }
  });

  document.addEventListener('change', function (e) {
    const t = e.target;
    if (!t) return;
    const toggle = t.getAttribute && t.getAttribute('data-section-toggle');
    if (toggle) {
      ui.sections[toggle] = Boolean(t.checked);
      persistSections();
      renderChrome();
      renderSections();
      return;
    }
    if (t.id === 'f-folder') {
      syncModalInputs();
      ui.folder = t.value;
      ui.isolate = null;
      syncIsolateDefault();
      renderModal();
    } else if (t.id === 'f-isolate') {
      ui.isolate = t.checked;
    }
  });

  document.addEventListener('input', function (e) {
    const t = e.target;
    if (!t) return;
    if (t.id === 'f-task') ui.task = t.value;
    else if (t.id === 'f-title') ui.title = t.value;
    else if (t.id === 'f-model') ui.model = t.value;
    else if (t.id === 'board-input') ui.boardDraft = t.value;
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && ui.menuSection) {
      ui.menuSection = null;
      renderSections();
      return;
    }
    if (e.key === 'Escape' && modal) {
      closeModal();
      return;
    }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      if (modal && modal.type === 'new') {
        e.preventDefault();
        deploy();
      } else if (modal && modal.type === 'board') {
        e.preventDefault();
        postBoard();
      }
    }
  });

  // ---------------------------------------------------------- extension msgs

  window.addEventListener('message', function (event) {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'state') {
      onState(msg.state);
    } else if (msg.type === 'toast') {
      showToast(msg.kind === 'error' ? 'error' : 'info', msg.message);
    } else if (msg.type === 'openNewAgent') {
      openNewModal();
    } else if (msg.type === 'openLog') {
      openLogModal(msg.id);
    } else if (msg.type === 'log') {
      if (modal && modal.type === 'log' && modal.id === msg.id) {
        logText = msg.text || '';
        updateLogPre(false);
      }
    } else if (msg.type === 'folderPicked') {
      const f = msg.folder;
      if (f && f.path) {
        const exists = (state.folders || []).some(function (x) { return x.path === f.path; });
        if (!exists) {
          state.folders = state.folders || [];
          state.folders.push(f);
        }
        if (modal && modal.type === 'new') {
          ui.folder = f.path;
          ui.isolate = null;
          syncIsolateDefault();
          renderModal();
        }
      }
    }
  });

  // live elapsed timers
  setInterval(function () {
    const now = Date.now();
    $$('[data-since]').forEach(function (el) {
      const since = Number(el.getAttribute('data-since'));
      if (!Number.isFinite(since) || since <= 0) return;
      const t = fmtElapsed(now - since);
      if (el.textContent !== t) el.textContent = t;
    });
  }, 1000);

  vscode.postMessage({ type: 'ready' });
})();
