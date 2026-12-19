'use strict';

/**
 * SwarmBoard — pure, dependency-free state for the Agent Deck swarm board.
 *
 * The board is the shared message log that an external coordinator (for example the
 * OpenCode `swarm` tools) and the deployed workers use to talk to each other. It has no
 * `vscode` import so it can be unit-tested with plain Node.
 */

const fs = require('fs');
const path = require('path');

const MAX_MESSAGES = 500;
const MAX_TEXT = 8000;
const MAX_TITLE = 80;

function cleanText(raw) {
  return String(raw == null ? '' : raw)
    .replace(/\u0000/g, '')
    .replace(/\r\n?/g, '\n')
    .trim();
}

function excerpt(text, n) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > n ? flat.slice(0, n - 1) + '…' : flat;
}

/** Worker names are used as @mentions, so keep them to a safe identifier alphabet. */
function sanitizeWorkerName(raw) {
  const s = String(raw == null ? '' : raw).trim().replace(/^@+/, '');
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,23}$/.test(s)) return '';
  return s;
}

/** Author names on the board may be a worker name, "coordinator", "operator" or "system". */
function sanitizeFrom(raw) {
  const s = cleanText(raw).replace(/\s+/g, ' ');
  if (!s) return '';
  if (!/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,39}$/.test(s)) return '';
  return s;
}

/** Find `@name` mentions in board text. `@all` is intentionally not special. */
function parseMentions(text) {
  const out = [];
  const seen = new Set();
  const re = /(^|[^A-Za-z0-9_])@([A-Za-z0-9][A-Za-z0-9_-]{0,23})\b/g;
  let m;
  while ((m = re.exec(String(text || '')))) {
    const name = m[2];
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

class SwarmBoard {
  constructor(data) {
    data = data && typeof data === 'object' ? data : {};
    this.title = cleanText(data.title).slice(0, MAX_TITLE);
    this.head = Number.isFinite(Number(data.head)) ? Math.max(0, Math.floor(Number(data.head))) : 0;
    this.messages = Array.isArray(data.messages)
      ? data.messages.filter((m) => m && typeof m === 'object' && Number.isFinite(Number(m.seq)))
      : [];
    if (this.messages.length > MAX_MESSAGES) this.messages = this.messages.slice(this.messages.length - MAX_MESSAGES);
    for (const m of this.messages) {
      if (Number(m.seq) > this.head) this.head = Number(m.seq);
    }
  }

  static fromFile(file) {
    try {
      const raw = fs.readFileSync(file, 'utf8');
      return new SwarmBoard(JSON.parse(raw));
    } catch (e) {
      return new SwarmBoard();
    }
  }

  save(file) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ title: this.title, head: this.head, messages: this.messages }));
      fs.renameSync(tmp, file);
      return true;
    } catch (e) {
      return false;
    }
  }

  setTitle(raw) {
    this.title = cleanText(raw).replace(/\s+/g, ' ').slice(0, MAX_TITLE);
    return this.title;
  }

  post(input) {
    input = input || {};
    const text = cleanText(input.text);
    if (!text) throw new Error('Message text is required.');
    if (text.length > MAX_TEXT) throw new Error(`Message is too long (${text.length} chars, max ${MAX_TEXT}).`);
    const from = sanitizeFrom(input.from) || 'coordinator';
    const kind = input.kind === 'status' || input.kind === 'system' ? input.kind : 'post';
    const mentions = kind === 'post' ? parseMentions(text).filter((n) => n.toLowerCase() !== from.toLowerCase()) : [];
    const message = {
      seq: this.head + 1,
      ts: Date.now(),
      from,
      kind,
      text,
      mentions,
    };
    if (input.agentId) message.agentId = String(input.agentId);
    this.head = message.seq;
    this.messages.push(message);
    if (this.messages.length > MAX_MESSAGES) this.messages = this.messages.slice(this.messages.length - MAX_MESSAGES);
    return message;
  }

  read(options) {
    const opts = options || {};
    const hasSince = opts.since !== undefined && opts.since !== null && opts.since !== '';
    const since = hasSince ? Math.max(0, Math.floor(Number(opts.since) || 0)) : 0;
    const rawLimit = Number(opts.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(MAX_MESSAGES, Math.floor(rawLimit)) : 100;
    let list = this.messages.filter((m) => m.seq > since);
    if (list.length > limit) list = list.slice(list.length - limit);
    return {
      title: this.title,
      head: this.head,
      since,
      messages: list.map((m) => ({ ...m, mentions: Array.isArray(m.mentions) ? m.mentions.slice() : [] })),
    };
  }

  /** Compact view pushed with every board SSE event and used by the UI bar. */
  summary() {
    const last = this.messages.length ? this.messages[this.messages.length - 1] : null;
    return {
      title: this.title,
      head: this.head,
      count: this.messages.length,
      last: last ? { seq: last.seq, ts: last.ts, from: last.from, kind: last.kind, preview: excerpt(last.text, 120) } : null,
    };
  }
}

module.exports = {
  SwarmBoard,
  parseMentions,
  sanitizeWorkerName,
  sanitizeFrom,
  excerpt,
  MAX_MESSAGES,
  MAX_TEXT,
  MAX_TITLE,
};
