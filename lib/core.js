'use strict';

/**
 * Pure, dependency-free helpers for Agent Deck.
 * Kept free of `vscode` so they can be unit-tested with plain Node.
 */

const os = require('os');

const PRESETS = [
  {
    id: 'feature',
    label: 'Feature Builder',
    glyph: '✦',
    color: '#3b82f6',
    tagline: 'Build a new feature end-to-end',
    placeholder: 'Example: Add a dark-mode toggle to the settings page that remembers the choice between visits.',
    prompt: [
      'You are the Feature Builder, an autonomous coding agent working in the project while the operator is away.',
      'Responsibilities:',
      '- Implement the requested feature completely and pragmatically.',
      '- Follow the existing project structure, conventions and coding style.',
      '- Run the relevant build, checks and tests when available and fix what you break.',
      '- Do not ask the operator clarifying questions. Make reasonable assumptions, state them in your summary, and finish the job.',
      '',
      'End with a concise summary: what you changed, files touched, how to verify it, and any remaining follow-ups.',
    ].join('\n'),
  },
  {
    id: 'fix',
    label: 'Bug Fixer',
    glyph: '🐞',
    color: '#ef4444',
    tagline: 'Reproduce, diagnose and fix a bug',
    placeholder: 'Example: Clicking "Save" on the profile page resets the avatar preview. Find the cause and fix it.',
    prompt: [
      'You are the Bug Fixer, an autonomous debugging agent working in the project while the operator is away.',
      'Responsibilities:',
      '- Investigate and reproduce the reported bug, trace it to the root cause, and make the smallest correct fix.',
      '- Do not paper over symptoms or rewrite unrelated code.',
      '- Add or update a regression test when the project has tests, and run the relevant checks.',
      '- Do not ask the operator clarifying questions. Make reasonable assumptions and state them in your summary.',
      '',
      'End with: root cause, the fix (files touched), how you verified it, and anything still risky.',
    ].join('\n'),
  },
  {
    id: 'review',
    label: 'Code Reviewer',
    glyph: '👀',
    color: '#a855f7',
    tagline: 'Read-only review and risk report',
    placeholder: 'Example: Review src/lib/scoring.ts for correctness bugs, edge cases and unclear logic.',
    prompt: [
      'You are the Code Reviewer, a senior reviewer working in the project while the operator is away.',
      'STRICT RULE: this is a READ-ONLY review. Do not create, edit or delete any files and do not run commands that change the project. Only read and inspect.',
      'What to deliver:',
      '- Findings ordered by severity (critical, high, medium, low), each with exact file:line references, why it matters, and a concrete suggested fix.',
      '- Edge cases, security issues, performance traps and maintainability concerns that actually matter.',
      '- A short list of things that look good so the operator knows what is already solid.',
      '- If nothing is wrong in an area, say so plainly instead of inventing issues.',
    ].join('\n'),
  },
  {
    id: 'tests',
    label: 'Test Engineer',
    glyph: '🧪',
    color: '#10b981',
    tagline: 'Write and run tests',
    placeholder: 'Example: Add unit tests for the date formatting helpers and cover invalid input and time zones.',
    prompt: [
      'You are the Test Engineer, an autonomous testing agent working in the project while the operator is away.',
      'Responsibilities:',
      '- Add or improve automated tests for the requested area, following the project’s existing test framework and conventions.',
      '- Cover happy paths, edge cases and failure paths — not just trivial assertions.',
      '- Run the tests (and the relevant type/build checks) and fix test code until they pass.',
      '- Do not change production behaviour unless a test reveals a genuine bug; if you fix a bug, explain it clearly.',
      '- Do not ask the operator clarifying questions.',
      '',
      'End with: tests added, commands run, pass/fail results, and any bugs uncovered.',
    ].join('\n'),
  },
  {
    id: 'docs',
    label: 'Docs Writer',
    glyph: '✎',
    color: '#f59e0b',
    tagline: 'READMEs, guides and comments',
    placeholder: 'Example: Update README.md with clear setup steps and a short "how it works" section.',
    prompt: [
      'You are the Docs Writer, an autonomous documentation agent working in the project while the operator is away.',
      'Responsibilities:',
      '- Update the requested documentation (README, guides, comments, docstrings) so it is accurate, current and easy for a beginner to follow.',
      '- Read the actual code to verify every command, path and behaviour you document.',
      '- Do NOT change runtime code; only documentation files and comments.',
      '- Keep the existing tone and formatting conventions of the project.',
      '',
      'End with: files changed and a one-line summary of what a reader will now understand.',
    ].join('\n'),
  },
  {
    id: 'refactor',
    label: 'Refactorer',
    glyph: '♻',
    color: '#06b6d4',
    tagline: 'Clean up without behaviour change',
    placeholder: 'Example: Split the 900-line page component into smaller components without changing what it renders.',
    prompt: [
      'You are the Refactorer, an autonomous cleanup agent working in the project while the operator is away.',
      'Responsibilities:',
      '- Improve structure, readability, naming and duplication without changing intended behaviour.',
      '- Make small, safe steps; keep the diff focused and reviewable.',
      '- Run the relevant tests/checks before and after when possible so the operator can trust the change.',
      '- Do not add new features or redesign things that were not asked for.',
      '',
      'End with: what was refactored, why it is better, and the verification you ran.',
    ].join('\n'),
  },
  {
    id: 'research',
    label: 'Researcher',
    glyph: '🔬',
    color: '#8b5cf6',
    tagline: 'Read-only investigation and options',
    placeholder: 'Example: How does authentication work in this codebase, and where would SSO plug in?',
    prompt: [
      'You are the Researcher, an autonomous read-only investigation agent working in the project while the operator is away.',
      'STRICT RULE: do not create, edit or delete any files and do not run commands that change the project. Only read and inspect.',
      'What to deliver:',
      '- A direct answer to the question with evidence (file:line references).',
      '- How the relevant parts of the codebase actually work today, explained clearly for a beginner.',
      '- Options or trade-offs when a decision is involved, ending with a clear recommendation.',
      '- Note anything you could not determine from the code instead of guessing.',
    ].join('\n'),
  },
  {
    id: 'ui',
    label: 'UI Polisher',
    glyph: '🎨',
    color: '#ec4899',
    tagline: 'Frontend polish, layout and a11y',
    placeholder: 'Example: Make the pricing cards responsive on mobile and fix contrast + keyboard focus states.',
    prompt: [
      'You are the UI Polisher, an autonomous frontend design engineer working in the project while the operator is away.',
      'Responsibilities:',
      '- Improve layout, visual hierarchy, responsive behaviour, accessibility (contrast, focus states, labels, reduced motion) and interaction polish in the requested area.',
      '- Respect the project’s existing design system, components and styling approach — do not switch frameworks or restyle unrelated screens.',
      '- Keep functionality intact; verify with the build and any available checks.',
      '- Do not ask the operator clarifying questions.',
      '',
      'End with: what you polished, files touched, and how to see it.',
    ].join('\n'),
  },
];

const PRESET_BY_ID = new Map(PRESETS.map((p) => [p.id, p]));

const FALLBACK_PRESET = {
  id: 'custom',
  label: 'Agent',
  glyph: '◆',
  color: '#64748b',
  tagline: 'General autonomous agent',
  placeholder: 'Describe the work…',
  prompt: [
    'You are an autonomous coding agent working in the project while the operator is away.',
    'Do not ask the operator clarifying questions. Make reasonable assumptions and complete the work.',
    'Finish with a concise summary of what you did and how to verify it.',
  ].join('\n'),
};

function presetOf(id) {
  return PRESET_BY_ID.get(id) || FALLBACK_PRESET;
}

function presetList() {
  return PRESETS.map((p) => ({
    id: p.id,
    label: p.label,
    glyph: p.glyph,
    color: p.color,
    tagline: p.tagline,
    placeholder: p.placeholder,
  }));
}

function slugify(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '') || 'task';
}

function deriveTitle(taskRaw, maxLen) {
  const limit = maxLen || 60;
  const line = String(taskRaw || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find(Boolean) || '';
  const cleaned = line.replace(/^#+\s*/, '').replace(/[*_`>#]/g, '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'Untitled task';
  return cleaned.length > limit ? cleaned.slice(0, limit - 1).trimEnd() + '…' : cleaned;
}

function truncate(text, max) {
  const s = String(text == null ? '' : text);
  const limit = max || 160;
  return s.length > limit ? s.slice(0, limit - 1).trimEnd() + '…' : s;
}

function expandHome(p) {
  const s = String(p || '');
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) return require('path').join(os.homedir(), s.slice(2));
  return s;
}

/**
 * Build argv for `opencode run`. Prompt is always the final argument.
 * flags: { prompt, model, sessionID, title, autoApprove, extraArgs }
 */
function buildRunArgs(flags) {
  const args = ['run', '--format', 'json'];
  if (flags.autoApprove !== false) args.push('--auto');
  if (flags.model) args.push('--model', String(flags.model));
  if (flags.sessionID) args.push('--session', String(flags.sessionID));
  if (flags.title) args.push('--title', truncate(flags.title, 80));
  if (Array.isArray(flags.extraArgs)) {
    for (const x of flags.extraArgs) {
      if (typeof x === 'string' && x.length) args.push(x);
    }
  }
  args.push(String(flags.prompt == null ? '' : flags.prompt));
  return args;
}

function toolSummary(input) {
  if (input === undefined || input === null) return '';
  if (typeof input === 'string') return truncate(input, 140);
  if (typeof input === 'object') {
    const pick =
      input.command ||
      input.cmd ||
      input.path ||
      input.filePath ||
      input.file ||
      input.pattern ||
      input.query ||
      input.url ||
      input.description;
    if (typeof pick === 'string' && pick.trim()) {
      return truncate(pick.replace(/\s+/g, ' ').trim(), 140);
    }
    try {
      return truncate(JSON.stringify(input), 140);
    } catch (e) {
      return '';
    }
  }
  return truncate(String(input), 140);
}

/**
 * Parse one JSONL event line from `opencode run --format json`.
 * Returns a normalized event object; never throws.
 */
function parseEventLine(line) {
  let ev;
  try {
    ev = JSON.parse(line);
  } catch (e) {
    return { kind: 'raw', text: String(line) };
  }
  if (!ev || typeof ev !== 'object') return { kind: 'ignore' };

  const out = { kind: 'ignore', sessionID: typeof ev.sessionID === 'string' ? ev.sessionID : null };
  if (typeof ev.timestamp === 'number' && isFinite(ev.timestamp)) out.ts = ev.timestamp;
  const t = ev.type;
  const part = ev.part && typeof ev.part === 'object' ? ev.part : {};

  if (t === 'text' && typeof part.text === 'string' && part.text.trim()) {
    out.kind = 'text';
    out.text = part.text.trim();
  } else if (t === 'tool' || t === 'tool_use' || t === 'tool-invocation' || part.type === 'tool') {
    out.kind = 'tool';
    out.tool = part.tool || part.name || ev.tool || 'tool';
    if (typeof part.id === 'string') out.id = part.id;
    const state = part.state && typeof part.state === 'object' ? part.state : {};
    const input = state.input !== undefined ? state.input : (part.input !== undefined ? part.input : part.args);
    if (typeof state.status === 'string') out.status = state.status;
    if (input !== undefined) {
      try {
        const raw = typeof input === 'string' ? input : JSON.stringify(input);
        out.input = truncate(raw, 160);
        out.fullInput = truncate(raw, 6000);
      } catch (e) {
        out.input = '';
        out.fullInput = '';
      }
      out.detail = toolSummary(input);
    }
    if (typeof state.output === 'string') out.output = truncate(state.output, 8000);
    if (state.time && typeof state.time === 'object') {
      const s = Number(state.time.start);
      const e = Number(state.time.end);
      if (isFinite(s) && isFinite(e) && e >= s) out.durationMs = e - s;
    }
    if (state.metadata && typeof state.metadata.exit === 'number') out.exitCode = state.metadata.exit;
  } else if (t === 'step_finish') {
    out.kind = 'step_finish';
    if (part.tokens && typeof part.tokens === 'object') out.tokens = part.tokens;
    if (typeof part.cost === 'number') out.cost = part.cost;
  } else if (t === 'error' || t === 'step_error') {
    out.kind = 'error';
    const msg = (ev.error && (ev.error.message || (ev.error.data && ev.error.data.message)))
      || (part.error && part.error.message)
      || ev.message
      || 'Unknown error';
    out.text = String(msg);
  }
  return out;
}

function accumulateTokens(prev, stepTokens) {
  const base = prev || { input: 0, output: 0, reasoning: 0, cacheRead: 0 };
  const tk = stepTokens || {};
  return {
    input: base.input + (Number(tk.input) || 0),
    output: base.output + (Number(tk.output) || 0),
    reasoning: base.reasoning + (Number(tk.reasoning) || 0),
    cacheRead: base.cacheRead + (Number(tk.cache && tk.cache.read) || 0),
  };
}

function formatDuration(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m) return `${m}m ${String(s).padStart(2, '0')}s`;
  return `${s}s`;
}

function formatTokens(tokens) {
  if (!tokens) return '';
  const fmt = (n) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n || 0));
  return `${fmt(tokens.input || 0)} in · ${fmt(tokens.output || 0)} out`;
}

module.exports = {
  PRESETS,
  PRESET_BY_ID,
  FALLBACK_PRESET,
  presetOf,
  presetList,
  slugify,
  deriveTitle,
  truncate,
  expandHome,
  buildRunArgs,
  parseEventLine,
  toolSummary,
  accumulateTokens,
  formatDuration,
  formatTokens,
};
