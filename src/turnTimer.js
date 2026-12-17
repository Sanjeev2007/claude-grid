'use strict';
// How long each agent's current turn has been running, so quick turns can stay
// silent. Keys are terminals, but nothing here touches vscode, so it
// unit-tests in plain node.
//
// The start comes from the best source available:
//   1. Claude's UserPromptSubmit hook (prompt()).
//   2. Codex's turn id in its notify payload, a UUIDv7 that embeds the start.
//   3. The title spinner starting up (spinner()), for agents without hooks.
// With none of them the length is unknown (null) and callers should alert.

class TurnTimer {
  constructor() {
    this.prompts = new WeakMap();
    this.spins = new WeakMap(); // key → { on, at }
  }

  /** A prompt was submitted. A newer prompt restarts the clock. */
  prompt(key, at) {
    this.prompts.set(key, at);
  }

  /** The title's spinner state; only an off → on change starts the clock. */
  spinner(key, on, now) {
    const s = this.spins.get(key);
    if (on && !(s && s.on)) this.spins.set(key, { on: true, at: now });
    else if (!on && s) s.on = false;
  }

  /** When the current turn started (ms epoch), or null if unknown. */
  startedAt(key) {
    if (this.prompts.has(key)) return this.prompts.get(key);
    const s = this.spins.get(key);
    return s ? s.at : null;
  }

  /** The turn ended: the next one must not inherit its start. */
  end(key) {
    this.prompts.delete(key);
  }
}

/** Start time (ms epoch) embedded in a UUIDv7, or null for anything else. */
function uuidV7Time(id) {
  const m = /^([0-9a-f]{8})-([0-9a-f]{4})-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/i.exec(
    String(id || '')
  );
  return m ? parseInt(m[1] + m[2], 16) : null;
}

/** Ms left until a turn is long enough to alert about; 0 = alert now. */
function msUntilAlert(startedAt, now, minMs) {
  if (startedAt == null || !(minMs > 0)) return 0;
  return Math.max(0, startedAt + minMs - now);
}

module.exports = { TurnTimer, uuidV7Time, msUntilAlert };
