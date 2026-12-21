'use strict';

/**
 * Tiny durable JSON store for player balances, stats and history.
 * Suitable for a small single-instance deployment (one server process).
 * Writes are atomic (write temp file, then rename) and debounced.
 *
 * For a bigger deployment, swap this for SQLite/Postgres behind the
 * same interface: getPlayer / save / all.
 */

const fs = require('node:fs');
const path = require('node:path');

const STARTING_BALANCE = 1000;
const MAX_HISTORY = 50;

class Store {
  constructor(file) {
    this.file = file;
    this.data = { players: {} };
    this._timer = null;
    this._load();
  }

  _load() {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.players) {
        this.data = parsed;
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        // Corrupt file: keep a copy for inspection, start fresh rather
        // than crash the game for everyone.
        try {
          fs.renameSync(this.file, `${this.file}.corrupt-${Date.now()}`);
        } catch (_) { /* ignore */ }
      }
    }
  }

  /** Get a player record, creating it with the starting balance if new. */
  getPlayer(id, name) {
    let p = this.data.players[id];
    if (!p) {
      p = {
        id,
        name: name || 'Player',
        balance: STARTING_BALANCE,
        games: 0,
        wins: 0,
        history: [],
        createdAt: new Date().toISOString(),
      };
      this.data.players[id] = p;
      this.save();
    } else if (name && p.name !== name) {
      p.name = name;
      this.save();
    }
    return p;
  }

  peekPlayer(id) {
    return this.data.players[id] || null;
  }

  addHistory(player, entry) {
    player.history.unshift(entry);
    if (player.history.length > MAX_HISTORY) {
      player.history.length = MAX_HISTORY;
    }
    this.save();
  }

  /** Schedule a debounced atomic write. */
  save() {
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this.flush();
    }, 100);
    if (this._timer.unref) this._timer.unref();
  }

  flush() {
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file);
  }
}

module.exports = { Store, STARTING_BALANCE, MAX_HISTORY };
