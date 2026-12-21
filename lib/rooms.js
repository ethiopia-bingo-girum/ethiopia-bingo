'use strict';

/**
 * Authoritative room/game state machine.
 *
 * The server owns everything that matters: who is in a room, their
 * board(s), the draw order, called numbers, marks, balances and win
 * validation. Clients only render state and send intents
 * (join / choose-board / remove-board / mark / claim / leave).
 *
 * A player may play ONE or TWO boards in the same game; each board
 * costs one stake. After a round finishes, everyone still in the room
 * is carried into the next round automatically: a fresh stake is
 * deducted and they choose their board(s) again. Nobody is dropped
 * into a dead state — a player who cannot afford the next stake sits
 * out with a clear flag (free top-up, then rejoin), and a lone player
 * simply waits with their board(s) until someone else enters. The
 * choosing countdown never loops: with 2+ players present it always
 * starts the game at expiry (auto-assigning a random free board to
 * anyone who did not choose), and once everyone has confirmed it
 * shortens to a few seconds.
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

const MAX_BOARDS = 2;

function fail(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function makeBoard(boardNumber) {
  return { boardNumber, card: game.boardCard(boardNumber), marked: new Set() };
}

class RoomManager {
  constructor({ store, config = {}, onChange = () => {} }) {
    this.store = store;
    this.onChange = onChange;
    this.config = {
      minPlayers: 2,        // confirmed players needed before countdown
      countdownMs: 30000,   // visible board-choosing countdown (30s)
      readyCountdownMs: 5000, // shortened countdown once everyone confirmed
      callIntervalMs: 4000, // time between called numbers
      resetMs: 5000,        // winner display before next choosing opens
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
        // Current round: id -> {id, name, boards: [{boardNumber, card, marked}],
        //                       stakePaid, sitOut}
        players: new Map(),
        // Queued for next round: id -> {id, name, boardNumbers: []}
        waiting: new Map(),
        called: [],
        draw: [],
        pot: 0,
        winner: null,
        message: null,
        countdownEndsAt: null,
        countdownTimer: null,
        countdownShortenedSeq: null, // entry seq when countdown was shortened
        entrySeq: 0,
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
    room.countdownTimer = null;
  }

  close() {
    for (const room of this.rooms.values()) this._clearTimers(room);
  }

  // ---- helpers ----------------------------------------------------------

  /** Players in the room for this round (not sitting out). */
  _activeCount(room) {
    let n = 0;
    for (const e of room.players.values()) if (!e.sitOut) n++;
    return n;
  }

  _confirmedCount(room) {
    let n = 0;
    for (const e of room.players.values()) if (!e.sitOut && e.boards.length > 0) n++;
    return n;
  }

  /** All board numbers held in a map of entries (players or waiting). */
  _takenBoards(entries, exceptId = null) {
    const taken = [];
    for (const e of entries.values()) {
      if (e.id === exceptId) continue;
      const numbers = e.boards ? e.boards.map((b) => b.boardNumber) : e.boardNumbers || [];
      taken.push(...numbers);
    }
    return taken;
  }

  _insufficient(room, player, needed) {
    return fail(
      402,
      `Not enough demo points. You need ${needed}, you have ${player.balance}. ` +
        'Use the free top-up in your Wallet.'
    );
  }

  /**
   * Put a player into the current (not yet started) round, charging
   * `chargeBoards` stakes (at least one). `boardNumbers` are boards
   * they already chose (queued players); they are kept. If the player
   * cannot afford even one stake they sit out instead of erroring when
   * `sitOutIfPoor` is set (round carry-over); otherwise this throws.
   */
  _enterCurrentGame(room, player, boardNumbers = [], { sitOutIfPoor = false } = {}) {
    const existing = room.players.get(player.id);
    if (existing && !existing.sitOut) return existing; // never charge twice

    const wanted = Math.max(1, boardNumbers.length);
    let boards = boardNumbers.slice(0, MAX_BOARDS);
    let charge = room.stake * wanted;
    if (player.balance < charge) {
      if (boards.length === 2 && player.balance >= room.stake) {
        // Can afford one of the two pre-chosen boards: play that one.
        boards = boards.slice(0, 1);
        charge = room.stake;
      } else if (sitOutIfPoor) {
        const entry = {
          id: player.id, name: player.name, boards: [], stakePaid: 0, sitOut: true,
          enteredSeq: ++room.entrySeq,
        };
        room.players.set(player.id, entry);
        return entry;
      } else {
        throw this._insufficient(room, player, charge);
      }
    }
    player.balance -= charge;
    room.pot += charge;
    const entry = {
      id: player.id,
      name: player.name,
      boards: boards.map(makeBoard),
      stakePaid: charge,
      sitOut: false,
      enteredSeq: ++room.entrySeq,
      autoAssigned: false,
    };
    room.players.set(player.id, entry);
    this.store.save();
    return entry;
  }

  // ---- player-facing actions -------------------------------------------

  join(roomId, playerId, name) {
    const room = this._room(roomId);
    const player = this.store.getPlayer(playerId, name);
    const entry = room.players.get(playerId);

    if (entry && !entry.sitOut) return { alreadyIn: true };
    if (room.waiting.has(playerId)) return { alreadyIn: true, queued: true };

    if (room.phase === 'playing' || room.phase === 'finished') {
      // Game already running: queue for the next one, stake taken then.
      // They choose their board(s) for the next game while they wait.
      room.players.delete(playerId); // clear any sit-out entry
      room.waiting.set(playerId, { id: playerId, name: player.name, boardNumbers: [] });
      this.onChange(roomId);
      return { queued: true };
    }

    // Waiting / countdown: enter now (also the rejoin path after a
    // sit-out + top-up).
    this._enterCurrentGame(room, player);
    this._maybeStartCountdown(room);
    this.onChange(roomId);
    return { joined: true };
  }

  /**
   * Choose a board, 1-600. Modes:
   *  - default: first board if none yet, otherwise replace the first
   *    board (changing your mind before the start is free).
   *  - 'add': add a SECOND board (charges one more stake).
   *  - 'replace' with `slot`: replace the board at that index.
   * Works for the current round while waiting/countdown, and for the
   * next round while queued. One player per board per game; the
   * server is authoritative, so a race rejects the second player.
   */
  chooseBoard(roomId, playerId, boardNumber, { mode = null, slot = null } = {}) {
    const room = this._room(roomId);
    if (!game.isValidBoardNumber(boardNumber)) {
      throw fail(400, `Board number must be a whole number from 1 to ${game.BOARD_COUNT}.`);
    }
    const entry = room.players.get(playerId);
    const queued = room.waiting.get(playerId);
    if ((!entry || entry.sitOut) && !queued) {
      throw fail(403, 'Join the room before choosing a board.');
    }

    if (entry && !entry.sitOut) {
      if (room.phase !== 'waiting' && room.phase !== 'countdown') {
        throw fail(409, 'The game has already started — boards are locked.');
      }
      if (this._takenBoards(room.players, playerId).includes(boardNumber)) {
        throw fail(409, `Board № ${boardNumber} is already taken. Please choose another board.`);
      }
      if (entry.boards.some((b) => b.boardNumber === boardNumber)) {
        return { boardNumber, boardNumbers: entry.boards.map((b) => b.boardNumber) };
      }
      const player = this.store.getPlayer(playerId, entry.name);
      if (mode === 'add' || (mode === null && entry.boards.length === 0 && entry.stakePaid >= 2 * room.stake)) {
        if (entry.boards.length >= MAX_BOARDS) {
          throw fail(409, `You already have ${MAX_BOARDS} boards — that is the maximum.`);
        }
        // A second board costs a second stake (unless already paid for,
        // e.g. it was removed and is being re-added after a refund… in
        // which case stakePaid was reduced, so this charges again).
        if (entry.stakePaid < room.stake * (entry.boards.length + 1)) {
          if (player.balance < room.stake) throw this._insufficient(room, player, room.stake);
          player.balance -= room.stake;
          room.pot += room.stake;
          entry.stakePaid += room.stake;
        }
        entry.boards.push(makeBoard(boardNumber));
      } else if (entry.boards.length === 0) {
        entry.boards.push(makeBoard(boardNumber)); // first board: stake already paid
      } else {
        const idx = Number.isInteger(slot) && entry.boards[slot] ? slot : 0;
        entry.boards[idx] = makeBoard(boardNumber);
      }
      this.store.save();
      this._maybeStartCountdown(room);
      this._maybeShortenCountdown(room);
      this.onChange(roomId);
      return { boardNumber, boardNumbers: entry.boards.map((b) => b.boardNumber) };
    }

    // Queued for the next round: no stake yet, charged at round start.
    if (this._takenBoards(room.waiting, playerId).includes(boardNumber)) {
      throw fail(409, `Board № ${boardNumber} is already taken for the next game. Please choose another board.`);
    }
    if (!queued.boardNumbers.includes(boardNumber)) {
      if (mode === 'add' || queued.boardNumbers.length === 0) {
        if (queued.boardNumbers.length >= MAX_BOARDS) {
          throw fail(409, `You already have ${MAX_BOARDS} boards — that is the maximum.`);
        }
        queued.boardNumbers.push(boardNumber);
      } else {
        const idx = Number.isInteger(slot) && queued.boardNumbers[slot] !== undefined ? slot : 0;
        queued.boardNumbers[idx] = boardNumber;
      }
    }
    this.onChange(roomId);
    return { boardNumber, boardNumbers: queued.boardNumbers.slice() };
  }

  /**
   * Choose several boards at once, atomically: the picker lets a
   * player tap up to two board numbers (both stay selected) and
   * confirm them together. Either every selected board is taken and
   * charged, or nothing changes and nothing is charged (e.g. one of
   * them was just taken by another player). Modes mirror chooseBoard:
   * default/add appends to any boards already confirmed; 'change'
   * replaces the first confirmed board with the single selected one.
   */
  chooseBoards(roomId, playerId, boardNumbers, { mode = null } = {}) {
    const room = this._room(roomId);
    if (!Array.isArray(boardNumbers) || boardNumbers.length < 1 ||
        boardNumbers.length > MAX_BOARDS ||
        boardNumbers.some((n) => !game.isValidBoardNumber(n)) ||
        new Set(boardNumbers).size !== boardNumbers.length) {
      throw fail(400, `Choose 1 or ${MAX_BOARDS} different board numbers from 1 to ${game.BOARD_COUNT}.`);
    }
    const entry = room.players.get(playerId);
    const queued = room.waiting.get(playerId);
    if ((!entry || entry.sitOut) && !queued) {
      throw fail(403, 'Join the room before choosing a board.');
    }
    const changing = mode === 'change' || mode === 'replace';
    if (changing && boardNumbers.length !== 1) {
      throw fail(400, 'Choose one board number to change to.');
    }

    if (entry && !entry.sitOut) {
      if (room.phase !== 'waiting' && room.phase !== 'countdown') {
        throw fail(409, 'The game has already started — boards are locked.');
      }
      const existing = entry.boards.map((b) => b.boardNumber);
      const final = changing
        ? [boardNumbers[0], ...existing.slice(1)]
        : [...existing, ...boardNumbers];
      // Validate EVERYTHING before mutating or charging (atomic).
      if (final.length > MAX_BOARDS || new Set(final).size !== final.length) {
        throw fail(409, `You can choose ${MAX_BOARDS} boards — that is the maximum.`);
      }
      const takenByOthers = this._takenBoards(room.players, playerId);
      for (const n of boardNumbers) {
        if (takenByOthers.includes(n)) {
          throw fail(409, `Board № ${n} is already taken. Please choose another board.`);
        }
      }
      const player = this.store.getPlayer(playerId, entry.name);
      const charge = Math.max(0, room.stake * final.length - entry.stakePaid);
      if (player.balance < charge) throw this._insufficient(room, player, charge);
      // All checks passed: apply.
      player.balance -= charge;
      room.pot += charge;
      entry.stakePaid += charge;
      const keep = new Map(entry.boards.map((b) => [b.boardNumber, b]));
      entry.boards = final.map((n) => keep.get(n) || makeBoard(n));
      this.store.save();
      this._maybeStartCountdown(room);
      this._maybeShortenCountdown(room);
      this.onChange(roomId);
      return { boardNumbers: final.slice() };
    }

    // Queued for the next round: no stake yet, charged at round start.
    const existing = queued.boardNumbers.slice();
    const final = changing
      ? [boardNumbers[0], ...existing.slice(1)]
      : [...existing, ...boardNumbers];
    if (final.length > MAX_BOARDS || new Set(final).size !== final.length) {
      throw fail(409, `You can choose ${MAX_BOARDS} boards — that is the maximum.`);
    }
    const takenByOthers = this._takenBoards(room.waiting, playerId);
    for (const n of boardNumbers) {
      if (takenByOthers.includes(n)) {
        throw fail(409, `Board № ${n} is already taken for the next game. Please choose another board.`);
      }
    }
    queued.boardNumbers = final;
    this.onChange(roomId);
    return { boardNumbers: final.slice() };
  }

  /**
   * Remove one of your boards before the game starts. Removing the
   * second board refunds its stake; removing your only board keeps
   * the stake as credit for choosing another (leave to get it back).
   */
  removeBoard(roomId, playerId, boardNumber) {
    const room = this._room(roomId);
    const entry = room.players.get(playerId);
    const queued = room.waiting.get(playerId);

    if (entry && !entry.sitOut) {
      if (room.phase !== 'waiting' && room.phase !== 'countdown') {
        throw fail(409, 'The game has already started — boards are locked.');
      }
      const idx = entry.boards.findIndex((b) => b.boardNumber === boardNumber);
      if (idx === -1) throw fail(404, `Board № ${boardNumber} is not one of your boards.`);
      entry.boards.splice(idx, 1);
      if (entry.boards.length >= 1 && entry.stakePaid > room.stake * entry.boards.length) {
        // Refund the removed second board's stake.
        const player = this.store.peekPlayer(playerId);
        if (player) player.balance += room.stake;
        room.pot -= room.stake;
        entry.stakePaid -= room.stake;
      }
      this.store.save();
      this._maybeCancelCountdown(room);
      this._maybeShortenCountdown(room);
      this.onChange(roomId);
      return { boardNumbers: entry.boards.map((b) => b.boardNumber) };
    }
    if (queued) {
      queued.boardNumbers = queued.boardNumbers.filter((n) => n !== boardNumber);
      this.onChange(roomId);
      return { boardNumbers: queued.boardNumbers.slice() };
    }
    throw fail(403, 'Join the room before removing a board.');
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

    if (!entry.sitOut && (room.phase === 'waiting' || room.phase === 'countdown')) {
      // Game has not started: every stake paid is refunded in full.
      if (player) player.balance += entry.stakePaid;
      room.pot -= entry.stakePaid;
      this._maybeCancelCountdown(room);
    } else if (!entry.sitOut && room.phase === 'playing') {
      // Leaving mid-game forfeits the stake(s); they stay in the pot.
      if (player) {
        player.games += 1;
        this.store.addHistory(player, {
          at: new Date().toISOString(),
          room: room.label,
          stake: entry.stakePaid,
          boardNumbers: entry.boards.map((b) => b.boardNumber),
          result: 'left',
          delta: -entry.stakePaid,
        });
      }
    }
    // Leaving during 'finished' just means not carried into next round;
    // the result was already recorded.
    this.store.save();
    this.onChange(roomId);
    return { left: true };
  }

  mark(roomId, playerId, number) {
    const room = this._room(roomId);
    const entry = room.players.get(playerId);
    if (!entry || entry.sitOut || entry.boards.length === 0) {
      throw fail(403, 'You are not in this game');
    }
    if (room.phase !== 'playing') throw fail(409, 'The game is not running yet');
    if (!room.called.includes(number)) {
      throw fail(400, `${game.callLabel(number)} has not been called yet`);
    }
    // Mark on every board that contains the number.
    let onAny = false;
    for (const board of entry.boards) {
      if (board.card.some((row) => row.includes(number))) {
        board.marked.add(number);
        onAny = true;
      }
    }
    if (!onAny) throw fail(400, `${game.callLabel(number)} is not on your card`);
    this.onChange(roomId);
    return {
      marked: [...new Set(entry.boards.flatMap((b) => [...b.marked]))],
      boards: entry.boards.map((b) => ({ boardNumber: b.boardNumber, marked: [...b.marked] })),
    };
  }

  claim(roomId, playerId) {
    const room = this._room(roomId);
    const entry = room.players.get(playerId);
    if (!entry || entry.sitOut || entry.boards.length === 0) {
      throw fail(403, 'You are not in this game');
    }
    if (room.phase !== 'playing') throw fail(409, 'The game is not running');
    const called = new Set(room.called);
    let bestMissing = Infinity;
    for (const board of entry.boards) {
      const line = game.findWinningLine(board.card, called, board.marked);
      if (line) {
        this._endGame(room, entry, board, line);
        return { winner: room.winner };
      }
      bestMissing = Math.min(bestMissing, game.numbersToBingo(board.card, called, board.marked));
    }
    throw fail(
      400,
      `Not bingo yet — your closest line still needs ${bestMissing} number${bestMissing === 1 ? '' : 's'} marked.`
    );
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

  /**
   * The visible board-choosing countdown: starts once at least
   * minPlayers players are in the room choosing (first fill or after
   * a round reset), runs the full countdownMs so latecomers can pick
   * boards, then starts the game with everyone who confirmed.
   */
  _scheduleCountdown(room, ms) {
    if (room.countdownTimer) clearTimeout(room.countdownTimer);
    room.countdownEndsAt = Date.now() + ms;
    room.countdownTimer = this._later(room, ms, () => this._startGame(room));
  }

  _maybeStartCountdown(room) {
    if (room.phase !== 'waiting') return;
    if (this._activeCount(room) < this.config.minPlayers) return;
    room.phase = 'countdown';
    room.countdownShortenedSeq = null;
    this._scheduleCountdown(room, this.config.countdownMs);
    // Everyone already confirmed (e.g. queued players who pre-chose):
    // no need to wait the full choosing time.
    this._maybeShortenCountdown(room);
  }

  /**
   * Once every present player has confirmed board(s), cut the
   * remaining choosing time to at most readyCountdownMs (5s) so the
   * game starts quickly instead of counting the full 30s. The new
   * deadline goes out in state, so every screen shows the same
   * shortened countdown. Only ever shortens, never extends.
   */
  _maybeShortenCountdown(room) {
    if (room.phase !== 'countdown' || !room.countdownEndsAt) return;
    const active = [...room.players.values()].filter((e) => !e.sitOut);
    if (active.length < this.config.minPlayers) return;
    if (!active.every((e) => e.boards.length > 0)) return;
    const remaining = room.countdownEndsAt - Date.now();
    if (remaining <= this.config.readyCountdownMs) return;
    room.countdownShortenedSeq = room.entrySeq;
    this._scheduleCountdown(room, this.config.readyCountdownMs);
  }

  _maybeCancelCountdown(room) {
    if (room.phase === 'countdown' && this._activeCount(room) < this.config.minPlayers) {
      this._clearTimers(room);
      room.phase = 'waiting';
      room.countdownEndsAt = null;
      room.countdownShortenedSeq = null;
    }
  }

  /** Move an entry to the next-round queue, refunding stakes paid. */
  _queueForNextGame(room, entry) {
    room.players.delete(entry.id);
    if (!entry.sitOut && entry.stakePaid > 0) {
      room.pot -= entry.stakePaid;
      const p = this.store.peekPlayer(entry.id);
      if (p) p.balance += entry.stakePaid;
    }
    if (!room.waiting.has(entry.id)) {
      room.waiting.set(entry.id, { id: entry.id, name: entry.name, boardNumbers: [] });
    }
  }

  /**
   * Give a present player who never chose a board one random free
   * board so the game can start instead of the choosing countdown
   * looping forever. Their first stake is normally already paid on
   * entry; charge any shortfall, and only if they can afford it.
   * Returns false when they cannot afford it (caller queues them).
   */
  _autoAssignBoard(room, entry) {
    const needed = Math.max(0, room.stake - entry.stakePaid);
    const player = this.store.peekPlayer(entry.id);
    if (!player || player.balance < needed) return false;
    const taken = new Set(this._takenBoards(room.players));
    const free = [];
    for (let n = 1; n <= game.BOARD_COUNT; n++) if (!taken.has(n)) free.push(n);
    if (!free.length) return false;
    const idx = Math.min(free.length - 1, Math.floor(this.config.rng() * free.length));
    player.balance -= needed;
    room.pot += needed;
    entry.stakePaid += needed;
    entry.boards.push(makeBoard(free[idx]));
    entry.autoAssigned = true;
    return true;
  }

  _startGame(room) {
    room.countdownEndsAt = null;
    room.countdownTimer = null;
    const shortenedSeq = room.countdownShortenedSeq;
    room.countdownShortenedSeq = null;

    if (this._activeCount(room) < this.config.minPlayers) {
      // Fewer than minPlayers present: simply wait (no countdown
      // loop). When another player enters, choosing begins again.
      room.phase = 'waiting';
      this.onChange(room.id);
      return;
    }

    // Present players who never chose a board get one random free
    // board auto-assigned (charged one stake if not already paid),
    // so with 2+ players present the game always starts at expiry
    // instead of the 30s countdown restarting again and again.
    // Exceptions queue for the next game with a refund, as before:
    // players who cannot afford the stake, sit-outs, and late
    // joiners who entered during the shortened final seconds and
    // did not confirm in time.
    for (const entry of [...room.players.values()]) {
      if (entry.sitOut) {
        this._queueForNextGame(room, entry);
      } else if (entry.boards.length === 0) {
        const lateJoiner = shortenedSeq !== null && entry.enteredSeq > shortenedSeq;
        if (lateJoiner || !this._autoAssignBoard(room, entry)) {
          this._queueForNextGame(room, entry);
        }
      }
    }

    if (this._confirmedCount(room) < this.config.minPlayers) {
      // Still not enough confirmed (e.g. the other player could not
      // afford a stake and queued): wait for more players rather
      // than looping the countdown. Chosen boards are kept.
      room.phase = 'waiting';
      this.store.save();
      this.onChange(room.id);
      return;
    }
    this.store.save();
    room.phase = 'playing';
    room.gameId += 1;
    room.called = [];
    room.draw = game.drawOrder(this.config.rng);
    room.winner = null;
    room.message = null;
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

  _recordResult(room, entry, result, delta, winningBoardNumber = null) {
    const player = this.store.peekPlayer(entry.id);
    if (!player) return;
    player.games += 1;
    if (result === 'win') player.wins += 1;
    this.store.addHistory(player, {
      at: new Date().toISOString(),
      room: room.label,
      stake: entry.stakePaid,
      boardNumber: winningBoardNumber,
      boardNumbers: entry.boards.map((b) => b.boardNumber),
      result,
      delta,
    });
  }

  _endGame(room, winnerEntry, winningBoard, line) {
    this._clearTimers(room);
    const prize = room.pot;
    const winner = this.store.peekPlayer(winnerEntry.id);
    if (winner) winner.balance += prize;
    for (const entry of room.players.values()) {
      if (entry.sitOut) continue;
      if (entry.id === winnerEntry.id) {
        this._recordResult(room, entry, 'win', prize - entry.stakePaid, winningBoard.boardNumber);
      } else {
        this._recordResult(room, entry, 'lose', -entry.stakePaid);
      }
    }
    room.phase = 'finished';
    room.winner = {
      id: winnerEntry.id,
      name: winnerEntry.name,
      boardNumber: winningBoard.boardNumber,
      prize,
      line,
      card: winningBoard.card,
      // Everything the front winner display needs, for every player:
      marked: [...winningBoard.marked],
      called: [...room.called],
      displayEndsAt: Date.now() + this.config.resetMs,
    };
    room.message = `🎉 ${winnerEntry.name} wins with Board № ${winningBoard.boardNumber}! Prize: ${prize} demo points.`;
    this.store.save();
    this.onChange(room.id);
    this._later(room, this.config.resetMs, () => this._reset(room));
  }

  _endNoWinner(room) {
    this._clearTimers(room);
    for (const entry of room.players.values()) {
      if (entry.sitOut) continue;
      const player = this.store.peekPlayer(entry.id);
      if (player) player.balance += entry.stakePaid;
      this._recordResult(room, entry, 'refund', 0);
    }
    room.phase = 'finished';
    room.winner = null;
    room.message = 'All 75 numbers called with no bingo — stakes refunded.';
    this.store.save();
    this.onChange(room.id);
    this._later(room, this.config.resetMs, () => this._reset(room));
  }

  /**
   * Move everyone still in the room into the next round: previous
   * players and queued players alike. A fresh stake is deducted and
   * boards are chosen again (queued players keep boards they already
   * picked for this round and pay per board). Anyone who cannot
   * afford a stake sits out with a clear flag instead of vanishing.
   */
  _reset(room) {
    this._clearTimers(room);
    const carry = [];
    for (const entry of room.players.values()) {
      carry.push({ id: entry.id, name: entry.name, boardNumbers: [] });
    }
    for (const q of room.waiting.values()) {
      if (!carry.some((c) => c.id === q.id)) {
        carry.push({ id: q.id, name: q.name, boardNumbers: q.boardNumbers || [] });
      }
    }
    room.phase = 'waiting';
    room.players = new Map();
    room.waiting = new Map();
    room.called = [];
    room.draw = [];
    room.pot = 0;
    room.winner = null;
    room.message = null;
    room.countdownEndsAt = null;
    room.countdownShortenedSeq = null;
    for (const c of carry) {
      const player = this.store.getPlayer(c.id, c.name);
      this._enterCurrentGame(room, player, c.boardNumbers, { sitOutIfPoor: true });
    }
    this.store.save();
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
        players: [...r.players.values()].filter((e) => !e.sitOut).length,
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
    const queued = room.waiting.get(playerId);
    const player = this.store.peekPlayer(playerId);
    const inGame = Boolean(entry && !entry.sitOut);
    const choosingPhase = room.phase === 'waiting' || room.phase === 'countdown';

    const myBoards = inGame
      ? entry.boards.map((b) => ({
          boardNumber: b.boardNumber,
          card: b.card,
          marked: [...b.marked],
        }))
      : queued
        ? queued.boardNumbers.map((n) => ({
            boardNumber: n,
            card: game.boardCard(n),
            marked: [],
          }))
        : [];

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
      countdownSeconds: Math.round(this.config.countdownMs / 1000),
      serverNow: Date.now(),
      minPlayers: this.config.minPlayers,
      maxBoards: MAX_BOARDS,
      message: room.message,
      winner: room.winner
        ? {
            id: room.winner.id,
            name: room.winner.name,
            boardNumber: room.winner.boardNumber,
            prize: room.winner.prize,
            line: room.winner.line,
            card: room.winner.card,
            marked: room.winner.marked || [],
            called: room.winner.called || room.called,
            displayEndsAt: room.winner.displayEndsAt || null,
            displaySeconds: Math.round(this.config.resetMs / 1000),
          }
        : null,
      players: [...room.players.values()].map((e) => ({
        id: e.id,
        name: e.name,
        boardNumber: e.boards.length ? e.boards[0].boardNumber : null,
        boardNumbers: e.boards.map((b) => b.boardNumber),
        autoAssigned: Boolean(e.autoAssigned),
        sitOut: Boolean(e.sitOut),
        isYou: e.id === playerId,
        toBingo:
          room.phase === 'playing' && e.boards.length
            ? Math.min(...e.boards.map((b) => game.numbersToBingo(b.card, called, b.marked)))
            : null,
      })),
      boardCount: game.BOARD_COUNT,
      confirmedPlayers: this._confirmedCount(room),
      activePlayers: this._activeCount(room),
      takenBoards: this._takenBoards(room.players),
      nextTakenBoards: this._takenBoards(room.waiting),
      waitingCount: room.waiting.size,
      you: {
        inGame,
        inWaiting: Boolean(queued),
        sitOut: Boolean(entry && entry.sitOut),
        boards: myBoards,
        boardNumbers: myBoards.map((b) => b.boardNumber),
        boardNumber: myBoards.length ? myBoards[0].boardNumber : null,
        card: myBoards.length ? myBoards[0].card : null,
        marked: [...new Set(myBoards.flatMap((b) => b.marked))],
        stakePaid: inGame ? entry.stakePaid : 0,
        autoAssigned: Boolean(inGame && entry.autoAssigned),
        needsBoard: Boolean(
          (inGame && entry.boards.length === 0 && choosingPhase) ||
          (queued && queued.boardNumbers.length === 0)
        ),
        canAddBoard: Boolean(
          myBoards.length === 1 &&
          ((inGame && choosingPhase) || queued)
        ),
        canChooseBoards: Boolean((inGame && choosingPhase) || queued),
        balance: player ? player.balance : null,
      },
    };
  }
}

module.exports = { RoomManager, ROOM_DEFS, MAX_BOARDS };
