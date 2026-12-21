'use strict';

/**
 * Authoritative room/game state machine.
 *
 * The server owns everything that matters: who is in a room, their card,
 * the draw order, called numbers, marks, balances and win validation.
 * Clients only render state and send intents (join / mark / claim / leave).
 *
 * Money is fake demo points only. There is no deposit, withdrawal or
 * real-money payout anywhere in this code.
 */

const game = require('./game');

const ROOM_DEFS = [
  { id: 'room-10-1', label: '10 № 1', stake: 10 },
  { id: 'room-10-2', label: '10 № 2', stake: 10 },
  { id: 'room-20-3', label: '20 № 3', stake: 20 },
];

function fail(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

class RoomManager {
  constructor({ store, config = {}, onChange = () => {} }) {
    this.store = store;
    this.onChange = onChange;
    this.config = {
      minPlayers: 2,        // players needed before the countdown starts
      countdownMs: 10000,   // waiting-room countdown once minPlayers joined
      callIntervalMs: 4000, // time between called numbers
      resetMs: 8000,        // pause on the result screen before reset
      topupAmount: 1000,    // free demo points when balance is low
      topupThreshold: 100,  // "low" means below this
      rng: Math.random,
      ...config,
    };
    this.rooms = new Map();
    for (const def of ROOM_DEFS) {
      this.rooms.set(def.id, {
        ...def,
        phase: 'waiting', // waiting | countdown | playing | finished
        gameId: 0,
        players: new Map(), // current game: id -> entry (boardNumber may be null until chosen)
        waiting: new Map(), // queued for next game: id -> {id, name, boardNumber}
        called: [],
        draw: [],
        pot: 0,
        winner: null,
        message: null,
        countdownEndsAt: null,
        timers: [],
      });
    }
  }

  _room(roomId) {
    const room = this.rooms.get(roomId);
    if (!room) throw fail(404, 'Room not found');
    return room;
  }

  _later(room, ms, fn) {
    const t = setTimeout(fn, ms);
    if (t.unref) t.unref();
    room.timers.push(t);
    return t;
  }

  _clearTimers(room) {
    for (const t of room.timers) clearTimeout(t);
    room.timers = [];
  }

  close() {
    for (const room of this.rooms.values()) this._clearTimers(room);
  }

  // ---- player-facing actions -------------------------------------------

  join(roomId, playerId, name) {
    const room = this._room(roomId);
    const player = this.store.getPlayer(playerId, name);

    if (room.players.has(playerId) || room.waiting.has(playerId)) {
      return { alreadyIn: true };
    }

    if (room.phase === 'playing' || room.phase === 'finished') {
      // Game already running: queue for the next one, stake taken then.
      // They choose their board for the next game while they wait.
      room.waiting.set(playerId, { id: playerId, name: player.name, boardNumber: null });
      this.onChange(roomId);
      return { queued: true };
    }

    this._enterCurrentGame(room, player);
    this._maybeStartCountdown(room);
    this.onChange(roomId);
    return { joined: true };
  }

  _enterCurrentGame(room, player, boardNumber = null) {
    if (room.players.has(player.id)) return; // never charge twice
    if (player.balance < room.stake) {
      throw fail(
        402,
        `Not enough demo points. You need ${room.stake}, you have ${player.balance}. ` +
          'Use the free top-up in your Wallet.'
      );
    }
    player.balance -= room.stake;
    room.pot += room.stake;
    room.players.set(player.id, {
      id: player.id,
      name: player.name,
      boardNumber,
      card: boardNumber ? game.boardCard(boardNumber) : null,
      marked: new Set(),
    });
    this.store.save();
  }

  _confirmedCount(room) {
    let n = 0;
    for (const e of room.players.values()) if (e.boardNumber) n++;
    return n;
  }

  _takenBoards(entries, exceptId = null) {
    const taken = [];
    for (const e of entries.values()) {
      if (e.boardNumber && e.id !== exceptId) taken.push(e.boardNumber);
    }
    return taken;
  }

  /**
   * Choose (or change, before the game starts) your board, 1-600.
   * Works for the current game while waiting/countdown, and for the
   * next game while queued. One player per board per game; the server
   * is authoritative, so a race for the same board rejects the second.
   */
  chooseBoard(roomId, playerId, boardNumber) {
    const room = this._room(roomId);
    if (!game.isValidBoardNumber(boardNumber)) {
      throw fail(400, `Board number must be a whole number from 1 to ${game.BOARD_COUNT}.`);
    }
    const entry = room.players.get(playerId);
    const queued = room.waiting.get(playerId);
    if (!entry && !queued) throw fail(403, 'Join the room before choosing a board.');

    if (entry) {
      if (room.phase !== 'waiting' && room.phase !== 'countdown') {
        throw fail(409, 'The game has already started — boards are locked.');
      }
      if (this._takenBoards(room.players, playerId).includes(boardNumber)) {
        throw fail(409, `Board № ${boardNumber} is already taken. Please choose another board.`);
      }
      entry.boardNumber = boardNumber;
      entry.card = game.boardCard(boardNumber);
      entry.marked = new Set();
      this._maybeStartCountdown(room);
    } else {
      if (this._takenBoards(room.waiting, playerId).includes(boardNumber)) {
        throw fail(409, `Board № ${boardNumber} is already taken for the next game. Please choose another board.`);
      }
      queued.boardNumber = boardNumber;
    }
    this.onChange(roomId);
    return { boardNumber };
  }

  leave(roomId, playerId) {
    const room = this._room(roomId);
    const player = this.store.peekPlayer(playerId);

    if (room.waiting.delete(playerId)) {
      this.onChange(roomId);
      return { left: true };
    }
    const entry = room.players.get(playerId);
    if (!entry) return { left: false };
    room.players.delete(playerId);

    if (room.phase === 'waiting' || room.phase === 'countdown') {
      // Game has not started: stake refunded in full.
      if (player) player.balance += room.stake;
      room.pot -= room.stake;
      if (room.phase === 'countdown' && this._confirmedCount(room) < this.config.minPlayers) {
        this._clearTimers(room);
        room.phase = 'waiting';
        room.countdownEndsAt = null;
      }
    } else if (room.phase === 'playing') {
      // Leaving mid-game forfeits the stake; it stays in the prize pot.
      if (player) {
        player.games += 1;
        this.store.addHistory(player, {
          at: new Date().toISOString(),
          room: room.label,
          stake: room.stake,
          result: 'left',
          delta: -room.stake,
        });
      }
    }
    this.store.save();
    this.onChange(roomId);
    return { left: true };
  }

  mark(roomId, playerId, number) {
    const room = this._room(roomId);
    const entry = room.players.get(playerId);
    if (!entry || !entry.card) throw fail(403, 'You are not in this game');
    if (room.phase !== 'playing') throw fail(409, 'The game is not running yet');
    if (!room.called.includes(number)) {
      throw fail(400, `${game.callLabel(number)} has not been called yet`);
    }
    const onCard = entry.card.some((row) => row.includes(number));
    if (!onCard) throw fail(400, `${game.callLabel(number)} is not on your card`);
    entry.marked.add(number);
    this.onChange(roomId);
    return { marked: [...entry.marked] };
  }

  claim(roomId, playerId) {
    const room = this._room(roomId);
    const entry = room.players.get(playerId);
    if (!entry || !entry.card) throw fail(403, 'You are not in this game');
    if (room.phase !== 'playing') throw fail(409, 'The game is not running');
    const called = new Set(room.called);
    const line = game.findWinningLine(entry.card, called, entry.marked);
    if (!line) {
      const missing = game.numbersToBingo(entry.card, called, entry.marked);
      throw fail(
        400,
        `Not bingo yet — your closest line still needs ${missing} number${missing === 1 ? '' : 's'} marked.`
      );
    }
    this._endGame(room, entry, line);
    return { winner: room.winner };
  }

  topup(playerId, name) {
    const player = this.store.getPlayer(playerId, name);
    if (player.balance >= this.config.topupThreshold) {
      throw fail(
        400,
        `Free top-up is for when your balance is below ${this.config.topupThreshold} demo points.`
      );
    }
    player.balance += this.config.topupAmount;
    this.store.save();
    return { balance: player.balance };
  }

  // ---- game flow --------------------------------------------------------

  _maybeStartCountdown(room) {
    if (room.phase !== 'waiting') return;
    // Only players who have confirmed a board count towards starting.
    if (this._confirmedCount(room) < this.config.minPlayers) return;
    room.phase = 'countdown';
    room.countdownEndsAt = Date.now() + this.config.countdownMs;
    this._later(room, this.config.countdownMs, () => this._startGame(room));
  }

  _startGame(room) {
    // Anyone who never chose a board sits this game out, stake refunded.
    for (const entry of [...room.players.values()]) {
      if (!entry.boardNumber) {
        room.players.delete(entry.id);
        room.pot -= room.stake;
        const p = this.store.peekPlayer(entry.id);
        if (p) p.balance += room.stake;
      }
    }
    this.store.save();
    if (room.players.size === 0) {
      room.phase = 'waiting';
      room.countdownEndsAt = null;
      this.onChange(room.id);
      return;
    }
    room.phase = 'playing';
    room.gameId += 1;
    room.called = [];
    room.draw = game.drawOrder(this.config.rng);
    room.winner = null;
    room.message = null;
    room.countdownEndsAt = null;
    this.onChange(room.id);
    // First ball quickly, then a steady interval.
    this._later(room, Math.min(1000, this.config.callIntervalMs), () => this._callNext(room));
  }

  _callNext(room) {
    if (room.phase !== 'playing') return;
    if (room.draw.length === 0) {
      this._endNoWinner(room);
      return;
    }
    room.called.push(room.draw.shift());
    this.onChange(room.id);
    this._later(room, this.config.callIntervalMs, () => this._callNext(room));
  }

  _recordResult(room, entry, result, delta) {
    const player = this.store.peekPlayer(entry.id);
    if (!player) return;
    player.games += 1;
    if (result === 'win') player.wins += 1;
    this.store.addHistory(player, {
      at: new Date().toISOString(),
      room: room.label,
      stake: room.stake,
      boardNumber: entry.boardNumber || null,
      result,
      delta,
    });
  }

  _endGame(room, winnerEntry, line) {
    this._clearTimers(room);
    const prize = room.pot;
    const winner = this.store.peekPlayer(winnerEntry.id);
    if (winner) winner.balance += prize;
    for (const entry of room.players.values()) {
      if (entry.id === winnerEntry.id) {
        this._recordResult(room, entry, 'win', prize - room.stake);
      } else {
        this._recordResult(room, entry, 'lose', -room.stake);
      }
    }
    room.phase = 'finished';
    room.winner = {
      id: winnerEntry.id,
      name: winnerEntry.name,
      boardNumber: winnerEntry.boardNumber,
      prize,
      line,
      card: winnerEntry.card,
    };
    room.message = `🎉 ${winnerEntry.name} wins with Board № ${winnerEntry.boardNumber}! Prize: ${prize} demo points.`;
    this.store.save();
    this.onChange(room.id);
    this._later(room, this.config.resetMs, () => this._reset(room));
  }

  _endNoWinner(room) {
    this._clearTimers(room);
    for (const entry of room.players.values()) {
      const player = this.store.peekPlayer(entry.id);
      if (player) player.balance += room.stake;
      this._recordResult(room, entry, 'refund', 0);
    }
    room.phase = 'finished';
    room.winner = null;
    room.message = 'All 75 numbers called with no bingo — stakes refunded.';
    this.store.save();
    this.onChange(room.id);
    this._later(room, this.config.resetMs, () => this._reset(room));
  }

  _reset(room) {
    this._clearTimers(room);
    room.phase = 'waiting';
    room.players = new Map();
    room.called = [];
    room.draw = [];
    room.pot = 0;
    room.winner = null;
    room.message = null;
    room.countdownEndsAt = null;
    // Queued players enter the next game now (stake taken here).
    const queued = [...room.waiting.values()];
    room.waiting = new Map();
    for (const q of queued) {
      const player = this.store.getPlayer(q.id, q.name);
      try {
        this._enterCurrentGame(room, player, q.boardNumber || null);
      } catch (_) {
        // Not enough demo points: they simply don't enter this game.
      }
    }
    this._maybeStartCountdown(room);
    this.onChange(room.id);
  }

  // ---- state views ------------------------------------------------------

  lobbyState(playerId, name) {
    const player = this.store.getPlayer(playerId, name);
    return {
      balance: player.balance,
      profile: {
        id: player.id,
        name: player.name,
        games: player.games,
        wins: player.wins,
      },
      history: player.history,
      rooms: [...this.rooms.values()].map((r) => ({
        id: r.id,
        label: r.label,
        stake: r.stake,
        phase: r.phase,
        players: r.players.size,
        waiting: r.waiting.size,
        pot: r.pot,
      })),
      minPlayers: this.config.minPlayers,
      topupThreshold: this.config.topupThreshold,
      topupAmount: this.config.topupAmount,
    };
  }

  roomState(roomId, playerId) {
    const room = this._room(roomId);
    const called = new Set(room.called);
    const entry = room.players.get(playerId);
    const player = this.store.peekPlayer(playerId);
    return {
      id: room.id,
      label: room.label,
      stake: room.stake,
      phase: room.phase,
      gameId: room.gameId,
      pot: room.pot,
      called: room.called,
      currentCall: room.called.length ? room.called[room.called.length - 1] : null,
      countdownEndsAt: room.countdownEndsAt,
      minPlayers: this.config.minPlayers,
      message: room.message,
      winner: room.winner
        ? { id: room.winner.id, name: room.winner.name, boardNumber: room.winner.boardNumber, prize: room.winner.prize, line: room.winner.line, card: room.winner.card }
        : null,
      players: [...room.players.values()].map((e) => ({
        id: e.id,
        name: e.name,
        boardNumber: e.boardNumber || null,
        isYou: e.id === playerId,
        toBingo:
          room.phase === 'playing' && e.card
            ? game.numbersToBingo(e.card, called, e.marked)
            : null,
      })),
      boardCount: game.BOARD_COUNT,
      confirmedPlayers: this._confirmedCount(room),
      takenBoards: this._takenBoards(room.players),
      nextTakenBoards: this._takenBoards(room.waiting),
      waitingCount: room.waiting.size,
      you: {
        inGame: Boolean(entry),
        inWaiting: room.waiting.has(playerId),
        boardNumber: entry
          ? entry.boardNumber || null
          : room.waiting.has(playerId)
            ? room.waiting.get(playerId).boardNumber || null
            : null,
        needsBoard: Boolean(
          (entry && !entry.boardNumber && (room.phase === 'waiting' || room.phase === 'countdown')) ||
          (!entry && room.waiting.has(playerId) && !room.waiting.get(playerId).boardNumber)
        ),
        card: entry ? entry.card : null,
        marked: entry ? [...entry.marked] : [],
        balance: player ? player.balance : null,
      },
    };
  }
}

module.exports = { RoomManager, ROOM_DEFS };
