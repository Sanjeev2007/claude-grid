'use strict';
// Terminal title parsing for the Running view. Agents announce what they're
// doing by setting the terminal title with OSC 0 / OSC 2 escape sequences
// (ESC ] 0 ; <title> BEL, or ST = ESC \ instead of BEL). Claude Code sets it
// to a short summary of the current task, prefixed by a status glyph: a
// braille spinner frame while it works, "✳" when idle ("✳ Claude Code" before
// the first prompt). Pure functions, no vscode dependency, so they unit-test
// in plain node.

// Complete OSC 0/2 title sequences. Other OSC kinds (8 = hyperlink, 7 = cwd,
// 133 = shell integration, ...) are ignored.
const OSC_TITLE_RE = /\u001b\](?:0|2);([^\u0007\u001b]*)(?:\u0007|\u001b\\)/g;
// A partial OSC carried across chunks is capped so a stray ESC ] can't make us
// buffer a terminal's whole output.
const MAX_TAIL = 1024;

/**
 * Pull every complete title out of `data`, given the partial sequence left
 * over from the previous chunk (`tail`). Returns the titles in order and the
 * new tail (a trailing, still-unterminated OSC, or a lone trailing ESC).
 */
function parseOscTitles(tail, data) {
  const s = (tail || '') + (data || '');
  // Fast path: most chunks are plain output with no OSC at all.
  if (s.indexOf('\u001b]') === -1) {
    return { titles: [], tail: s.endsWith('\u001b') ? '\u001b' : '' };
  }
  const titles = [];
  let end = 0;
  OSC_TITLE_RE.lastIndex = 0;
  let m;
  while ((m = OSC_TITLE_RE.exec(s))) {
    titles.push(m[1]);
    end = OSC_TITLE_RE.lastIndex;
  }
  let next = '';
  const open = s.lastIndexOf('\u001b]');
  if (open >= end) {
    // Unterminated if no BEL / ST follows the last ESC ]. (A complete non-title
    // OSC after the last title also lands here; it's dropped by the check.)
    const rest = s.slice(open);
    if (!/[\u0007]|\u001b\\/.test(rest.slice(2))) next = rest;
  }
  if (!next && s.endsWith('\u001b')) next = '\u001b';
  if (next.length > MAX_TAIL) next = '';
  return { titles, tail: next };
}

// Titles that say nothing about the task: the agent / shell names, and the
// "user@host: ~/dir" or bare-path titles shells and prompt themes set.
const GENERIC_TITLES = new Set([
  'claude', 'claude code', 'codex', 'openai codex', 'zsh', 'bash', 'fish', 'sh',
  'node', 'pwsh', 'powershell', 'login', 'terminal',
]);

/**
 * Clean one raw title into { text, glyph }: `glyph` is "working" when it led
 * with a braille spinner frame, "idle" for "✳", else null; `text` is the title
 * with leading glyphs / punctuation stripped, whitespace collapsed and cut to
 * `max` chars, or null when the title is generic (see GENERIC_TITLES, plus any
 * extra names such as the terminal's own name).
 */
function cleanTitle(raw, extraGeneric, max = 80) {
  const str = String(raw == null ? '' : raw);
  const lead = (str.match(/^[^\p{L}\p{N}]*/u) || [''])[0];
  let glyph = null;
  if (/[⠀-⣿]/.test(lead)) glyph = 'working';
  else if (lead.indexOf('✳') !== -1) glyph = 'idle';
  let text = str
    .slice(lead.length)
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const lower = text.toLowerCase();
  const generic =
    !text ||
    GENERIC_TITLES.has(lower) ||
    (extraGeneric || []).some((n) => n && String(n).toLowerCase() === lower) ||
    /^[^\s@]+@[^\s:]+[: ]/.test(text) || // user@host: ~/dir
    /^[~/]/.test(str.trim()); // bare path (its "~/" reads as a leading glyph)
  if (generic) return { text: null, glyph };
  if (text.length > max) text = text.slice(0, max - 1) + '…';
  return { text, glyph };
}

// Titles a bare shell shows: its own name (a login shell's leading "-" too).
const SHELL_TITLES = new Set(['zsh', 'bash', 'fish', 'sh', 'login', 'dash', 'ksh', 'tcsh']);

/**
 * Whether a raw title / tab name means a shell is in the foreground rather than
 * an agent: a shell's name, or the "user@host: ~/dir" / bare-path titles shell
 * prompt themes set at the prompt.
 */
function isShellTitle(raw) {
  const str = String(raw == null ? '' : raw)
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim();
  if (!str) return false;
  const lower = str.toLowerCase().replace(/^-/, '');
  return (
    SHELL_TITLES.has(lower) ||
    /^[^\s@]+@[^\s:]+[: ]/.test(str) || // user@host: ~/dir
    /^[~/]/.test(str) // bare path
  );
}

/**
 * Whether a raw title is Claude Code's own: it leads with a braille spinner
 * frame (working) or "✳" (idle), or is exactly "Claude Code" (before the first
 * prompt). That signature is how we spot a `claude` we didn't launch — e.g. one
 * typed by hand into a restored "zsh" tab.
 */
function isClaudeTitle(raw) {
  const str = String(raw == null ? '' : raw).trim();
  if (!str) return false;
  if (/^[\u2800-\u28ff\u2733]/.test(str)) return true;
  return str.toLowerCase() === 'claude code';
}

module.exports = { parseOscTitles, cleanTitle, isShellTitle, isClaudeTitle };
