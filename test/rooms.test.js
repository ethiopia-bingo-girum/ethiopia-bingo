'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../lib/store');
const { RoomManager } = require('../lib/rooms');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function setup(config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'girum-bingo-'));
  const store = new Store(path.join(dir, 'db.json'));
  const manager = new RoomManager({
    store,
    config: {
      minPlayers: 2,
      countdownMs: 20,
      callIntervalMs: 60000, // tests drive calls manually
      resetMs: 20,
      ...config,
    },
  });
  return { store, manager, dir };
}

test('joining deducts the stake; leaving before start refunds it', () => {
  const { store, manager } = setup();
  manager.join('room-10-1', 'alice', 'Alice');
  assert.equal(store.peekPlayer('alice').balance, 990);
  manager.leave('room-10-1', 'alice');
  assert.equal(store.peekPlayer('alice').balance, 1000);
  manager.close();
});

test('joining with too few demo points is rejected with guidance', () => {
  const { store, manager } = setup();
  store.getPlayer('poor', 'Poor').balance = 5;
  assert.throws(
    () => manager.join('room-20-3', 'poor', 'Poor'),
    (err) => err.status === 402 && /top-up/.test(err.message)
  );
  manager.close();
});

test('free top-up only works when balance is low', () => {
  const { store, manager } = setup();
  assert.throws(() => manager.topup('rich', 'Rich'), /below 100/);
  store.getPlayer('low', 'Low').balance = 40;
  assert.equal(manager.topup('low', 'Low').balance, 1040);
  manager.close();
});

test('full game: countdown, calls, invalid claim, valid claim, prize and history', async () => {
  const { store, manager } = setup({ countdownMs: 1000, readyCountdownMs: 30 });
  manager.join('room-10-1', 'alice', 'Alice');
  assert.equal(manager.roomState('room-10-1', 'alice').phase, 'waiting');
  manager.join('room-10-1', 'bob', 'Bob');
  // Room filled: the visible board-choosing countdown starts at once,
  // with a server-synced deadline both players can see.
  const choosing = manager.roomState('room-10-1', 'alice');
  assert.equal(choosing.phase, 'countdown');
  assert.ok(choosing.countdownEndsAt > Date.now());
  manager.chooseBoard('room-10-1', 'alice', 123);
  manager.chooseBoard('room-10-1', 'bob', 7);

  await sleep(60);
  const state = manager.roomState('room-10-1', 'alice');
  assert.equal(state.phase, 'playing');
  assert.equal(state.pot, 20);
  assert.ok(state.you.card);

  // Claim with nothing marked must be rejected.
  assert.throws(() => manager.claim('room-10-1', 'alice'), /Not bingo yet/);

  // Force Alice's top row to be called, then mark it manually.
  const room = manager.rooms.get('room-10-1');
  const aliceEntry = room.players.get('alice');
  const row = aliceEntry.boards[0].card[0].slice();
  room.called = row.slice();
  // Marking a number that was not called is rejected.
  const uncalled = aliceEntry.boards[0].card[1][0];
  assert.throws(() => manager.mark('room-10-1', 'alice', uncalled), /not been called/);
  for (const n of row) manager.mark('room-10-1', 'alice', n);

  const { winner } = manager.claim('room-10-1', 'alice');
  assert.equal(winner.id, 'alice');
  assert.equal(winner.boardNumber, 123);
  assert.match(manager.roomState('room-10-1', 'bob').message, /Alice wins with Board № 123/);
  assert.equal(manager.roomState('room-10-1', 'alice').you.boardNumber, 123);
  assert.equal(winner.prize, 20);
  assert.equal(store.peekPlayer('alice').balance, 1010); // 1000 - 10 stake + 20 pot
  assert.equal(store.peekPlayer('bob').balance, 990);
  assert.equal(store.peekPlayer('alice').wins, 1);
  assert.equal(store.peekPlayer('alice').history[0].result, 'win');
  assert.equal(store.peekPlayer('alice').history[0].delta, 10);
  assert.equal(store.peekPlayer('bob').history[0].result, 'lose');

  // Winner display state: EVERY player (not just the winner) gets the
  // winning board in front — name, board number, full card, winning
  // line, marked/called numbers, prize, and display timing.
  const bobView = manager.roomState('room-10-1', 'bob');
  assert.equal(bobView.phase, 'finished');
  assert.equal(bobView.winner.name, 'Alice');
  assert.equal(bobView.winner.boardNumber, 123);
  assert.equal(bobView.winner.prize, 20);
  assert.deepEqual(bobView.winner.card, aliceEntry.boards[0].card);
  assert.deepEqual(bobView.winner.line, [[0, 0], [0, 1], [0, 2], [0, 3], [0, 4]]);
  assert.deepEqual(bobView.winner.marked.slice().sort((a, b) => a - b),
    row.slice().sort((a, b) => a - b));
  assert.deepEqual(bobView.winner.called, row);
  assert.ok(bobView.winner.displayEndsAt > Date.now());
  assert.equal(bobView.winner.displaySeconds, 0); // test resetMs is 20ms
  // The winning line cells hold exactly the called/marked row numbers.
  for (const [r, c] of bobView.winner.line) {
    assert.ok(bobView.winner.called.includes(bobView.winner.card[r][c]));
  }

  // After the winner display, BOTH players are carried into the next
  // round automatically: fresh stake deducted, boards chosen again,
  // choosing countdown running — nobody is dropped or stuck.
  await sleep(80); // reset (20ms) done, choosing (1000ms) still running
  const after = manager.roomState('room-10-1', 'alice');
  assert.equal(after.phase, 'countdown');
  assert.equal(after.players.length, 2);
  assert.equal(after.you.inGame, true);
  assert.equal(after.you.needsBoard, true);
  assert.deepEqual(after.you.boardNumbers, []);
  assert.equal(after.pot, 20);
  assert.equal(store.peekPlayer('alice').balance, 1000); // 1010 - 10 next stake
  assert.equal(store.peekPlayer('bob').balance, 980);    // 990 - 10 next stake
  manager.close();
});

test('joining during a running game queues for the next game', async () => {
  const { store, manager } = setup();
  manager.join('room-10-1', 'alice', 'Alice');
  manager.join('room-10-1', 'bob', 'Bob');
  manager.chooseBoard('room-10-1', 'alice', 123);
  manager.chooseBoard('room-10-1', 'bob', 7);
  await sleep(60);
  const res = manager.join('room-10-1', 'carol', 'Carol');
  assert.equal(res.queued, true);
  assert.equal(store.peekPlayer('carol').balance, 1000); // not charged yet
  const state = manager.roomState('room-10-1', 'carol');
  assert.equal(state.you.inWaiting, true);
  assert.equal(state.you.inGame, false);
  manager.close();
});

test('leaving mid-game forfeits the stake to the pot', async () => {
  const { store, manager } = setup();
  manager.join('room-10-1', 'alice', 'Alice');
  manager.join('room-10-1', 'bob', 'Bob');
  manager.chooseBoard('room-10-1', 'alice', 123);
  manager.chooseBoard('room-10-1', 'bob', 7);
  await sleep(60);
  manager.leave('room-10-1', 'bob');
  assert.equal(store.peekPlayer('bob').balance, 990);
  assert.equal(store.peekPlayer('bob').history[0].result, 'left');
  assert.equal(manager.roomState('room-10-1', 'alice').pot, 20);
  manager.close();
});

test('balances and history persist across store reloads', () => {
  const { store, manager, dir } = setup();
  manager.join('room-20-3', 'alice', 'Alice');
  store.flush();
  const reloaded = new Store(path.join(dir, 'db.json'));
  assert.equal(reloaded.peekPlayer('alice').balance, 980);
  manager.close();
});

test('choosing a board: card matches the fixed board, taken boards are rejected', () => {
  const game = require('../lib/game');
  const { manager } = setup();
  manager.join('room-10-1', 'alice', 'Alice');
  manager.join('room-10-1', 'bob', 'Bob');
  let state = manager.roomState('room-10-1', 'alice');
  assert.equal(state.you.needsBoard, true);
  assert.equal(state.you.card, null);

  manager.chooseBoard('room-10-1', 'alice', 123);
  state = manager.roomState('room-10-1', 'alice');
  assert.equal(state.you.boardNumber, 123);
  assert.deepEqual(state.you.card, game.boardCard(123));
  assert.deepEqual(state.takenBoards, [123]);
  assert.equal(state.players.find((p) => p.id === 'alice').boardNumber, 123);

  // Bob cannot take Alice's board; the error tells him to pick another.
  assert.throws(
    () => manager.chooseBoard('room-10-1', 'bob', 123),
    (err) => err.status === 409 && /already taken/.test(err.message)
  );
  // Invalid numbers are rejected.
  for (const bad of [0, 601, 2.5, '9']) {
    assert.throws(() => manager.chooseBoard('room-10-1', 'bob', bad), /1 to 600/);
  }
  // Changing your mind before the start frees the old board.
  manager.chooseBoard('room-10-1', 'alice', 124);
  manager.chooseBoard('room-10-1', 'bob', 123);
  assert.equal(manager.roomState('room-10-1', 'bob').you.boardNumber, 123);
  manager.close();
});

test('leaving before the start refunds and frees the board', () => {
  const { store, manager } = setup();
  manager.join('room-10-1', 'alice', 'Alice');
  manager.chooseBoard('room-10-1', 'alice', 55);
  manager.leave('room-10-1', 'alice');
  assert.equal(store.peekPlayer('alice').balance, 1000);
  manager.join('room-10-1', 'bob', 'Bob');
  manager.chooseBoard('room-10-1', 'bob', 55); // free again: no throw
  assert.deepEqual(manager.roomState('room-10-1', 'bob').takenBoards, [55]);
  manager.close();
});

test('queued players choose a board for the next game; boards reset after', async () => {
  const { manager } = setup();
  manager.join('room-10-1', 'alice', 'Alice');
  manager.join('room-10-1', 'bob', 'Bob');
  manager.chooseBoard('room-10-1', 'alice', 10);
  manager.chooseBoard('room-10-1', 'bob', 11);
  await sleep(60);
  assert.equal(manager.roomState('room-10-1', 'alice').phase, 'playing');

  // Carol queues and picks board 10 for the NEXT game (same number as a
  // current player is fine — it is a different game).
  manager.join('room-10-1', 'carol', 'Carol');
  let carol = manager.roomState('room-10-1', 'carol');
  assert.equal(carol.you.inWaiting, true);
  assert.equal(carol.you.needsBoard, true);
  manager.chooseBoard('room-10-1', 'carol', 10);
  carol = manager.roomState('room-10-1', 'carol');
  assert.equal(carol.you.boardNumber, 10);
  assert.deepEqual(carol.nextTakenBoards, [10]);

  // Dave queues too and cannot take Carol's next-game board.
  manager.join('room-10-1', 'dave', 'Dave');
  assert.throws(() => manager.chooseBoard('room-10-1', 'dave', 10), /already taken/);
  manager.chooseBoard('room-10-1', 'dave', 12);

  // Alice wins; after reset Carol and Dave enter with their chosen boards
  // and the countdown starts because both confirmed.
  const room = manager.rooms.get('room-10-1');
  const row = room.players.get('alice').boards[0].card[0].slice();
  room.called = row.slice();
  for (const n of row) manager.mark('room-10-1', 'alice', n);
  manager.claim('room-10-1', 'alice');
  await sleep(60);
  carol = manager.roomState('room-10-1', 'carol');
  assert.equal(carol.you.inGame, true);
  assert.equal(carol.you.boardNumber, 10);
  // Both confirmed, so the next game counts down / starts on its own.
  assert.ok(['countdown', 'playing'].includes(carol.phase));
  manager.close();
});

test('a present player who never chooses gets an auto-assigned board', async () => {
  const { store, manager } = setup();
  manager.join('room-10-1', 'alice', 'Alice');
  manager.join('room-10-1', 'bob', 'Bob');
  manager.join('room-10-1', 'carol', 'Carol');
  manager.chooseBoard('room-10-1', 'alice', 1);
  manager.chooseBoard('room-10-1', 'bob', 2);
  await sleep(60);
  const state = manager.roomState('room-10-1', 'carol');
  assert.equal(state.phase, 'playing');
  assert.equal(state.players.length, 3);
  // Carol is in the game with one random free board, stake kept.
  assert.equal(state.you.inGame, true);
  assert.equal(state.you.boardNumbers.length, 1);
  assert.ok(![1, 2].includes(state.you.boardNumbers[0]));
  assert.equal(state.you.autoAssigned, true);
  assert.equal(state.players.find((pl) => pl.id === 'carol').boardNumbers.length, 1);
  assert.equal(store.peekPlayer('carol').balance, 990);
  assert.equal(state.pot, 30);
  manager.close();
});

test('two boards: double stake, both taken, win on second board', async () => {
  const { store, manager } = setup();
  manager.join('room-10-1', 'alice', 'Alice');
  manager.join('room-10-1', 'bob', 'Bob');
  manager.chooseBoard('room-10-1', 'alice', 10);
  const res = manager.chooseBoard('room-10-1', 'alice', 46, { mode: 'add' });
  assert.deepEqual(res.boardNumbers, [10, 46]);
  assert.equal(store.peekPlayer('alice').balance, 980); // 2 x 10 stake
  let state = manager.roomState('room-10-1', 'alice');
  assert.equal(state.pot, 30); // alice 20 + bob 10
  assert.deepEqual(state.takenBoards.sort((a, b) => a - b), [10, 46]);
  assert.equal(state.you.boards.length, 2);
  assert.equal(state.players.find((p) => p.id === 'alice').boardNumbers.length, 2);
  // A third board is refused; Bob cannot take either of Alice's boards.
  assert.throws(() => manager.chooseBoard('room-10-1', 'alice', 47, { mode: 'add' }), /maximum/);
  assert.throws(() => manager.chooseBoard('room-10-1', 'bob', 46), /already taken/);
  assert.throws(() => manager.chooseBoard('room-10-1', 'bob', 10), /already taken/);
  manager.chooseBoard('room-10-1', 'bob', 7);
  await sleep(60);
  state = manager.roomState('room-10-1', 'alice');
  assert.equal(state.phase, 'playing');

  // Win on the SECOND board; announcement names that board.
  const room = manager.rooms.get('room-10-1');
  const second = room.players.get('alice').boards[1];
  const row = second.card[0].slice();
  room.called = row.slice();
  for (const n of row) manager.mark('room-10-1', 'alice', n);
  const { winner } = manager.claim('room-10-1', 'alice');
  assert.equal(winner.boardNumber, 46);
  assert.match(manager.roomState('room-10-1', 'bob').message, /Alice wins with Board № 46/);
  assert.equal(winner.prize, 30);
  assert.equal(store.peekPlayer('alice').balance, 1010); // 980 + 30 pot
  assert.equal(store.peekPlayer('alice').history[0].stake, 20);
  assert.deepEqual(store.peekPlayer('alice').history[0].boardNumbers, [10, 46]);
  manager.close();
});

test('removing the second board refunds its stake; leaving refunds both', () => {
  const { store, manager } = setup();
  manager.join('room-10-1', 'alice', 'Alice');
  manager.chooseBoard('room-10-1', 'alice', 10);
  manager.chooseBoard('room-10-1', 'alice', 46, { mode: 'add' });
  assert.equal(store.peekPlayer('alice').balance, 980);
  manager.removeBoard('room-10-1', 'alice', 46);
  assert.equal(store.peekPlayer('alice').balance, 990); // second stake back
  assert.deepEqual(manager.roomState('room-10-1', 'alice').takenBoards, [10]);
  // Re-adding charges again; leaving before start refunds everything.
  manager.chooseBoard('room-10-1', 'alice', 46, { mode: 'add' });
  assert.equal(store.peekPlayer('alice').balance, 980);
  manager.leave('room-10-1', 'alice');
  assert.equal(store.peekPlayer('alice').balance, 1000);
  manager.close();
});

test('next round flow: finished -> choosing -> playing without rejoining', async () => {
  const { manager } = setup({ countdownMs: 1000, readyCountdownMs: 30 });
  manager.join('room-10-1', 'alice', 'Alice');
  manager.join('room-10-1', 'bob', 'Bob');
  manager.chooseBoard('room-10-1', 'alice', 10);
  manager.chooseBoard('room-10-1', 'bob', 11);
  await sleep(60);
  const room = manager.rooms.get('room-10-1');
  const row = room.players.get('alice').boards[0].card[0].slice();
  room.called = row.slice();
  for (const n of row) manager.mark('room-10-1', 'alice', n);
  manager.claim('room-10-1', 'alice');
  assert.equal(manager.roomState('room-10-1', 'bob').phase, 'finished');

  await sleep(60); // winner display (20ms), then choosing opens automatically
  let state = manager.roomState('room-10-1', 'bob');
  assert.equal(state.phase, 'countdown'); // choosing countdown running
  assert.equal(state.you.inGame, true);
  assert.equal(state.you.needsBoard, true);
  assert.ok(state.countdownEndsAt > Date.now() - 1000);

  // Both choose again (Bob takes two boards this time); game starts
  // on its own when the choosing countdown ends.
  manager.chooseBoard('room-10-1', 'alice', 20);
  manager.chooseBoard('room-10-1', 'bob', 21);
  manager.chooseBoard('room-10-1', 'bob', 22, { mode: 'add' });
  await sleep(80);
  state = manager.roomState('room-10-1', 'bob');
  assert.equal(state.phase, 'playing');
  assert.equal(state.gameId, 2);
  assert.deepEqual(state.you.boardNumbers, [21, 22]);
  assert.equal(state.pot, 30);
  manager.close();
});

test('lone player waits with their boards; second player starts the game', async () => {
  const { manager } = setup();
  manager.join('room-10-1', 'alice', 'Alice');
  manager.chooseBoard('room-10-1', 'alice', 10);
  manager.chooseBoard('room-10-1', 'alice', 46, { mode: 'add' });
  await sleep(60); // well past the choosing countdown length
  let state = manager.roomState('room-10-1', 'alice');
  assert.equal(state.phase, 'waiting'); // not stuck, just waiting
  assert.deepEqual(state.you.boardNumbers, [10, 46]); // boards kept
  manager.join('room-10-1', 'bob', 'Bob');
  manager.chooseBoard('room-10-1', 'bob', 11);
  await sleep(80);
  state = manager.roomState('room-10-1', 'alice');
  assert.equal(state.phase, 'playing');
  assert.deepEqual(state.you.boardNumbers, [10, 46]);
  manager.close();
});

test('countdown expiry: 1 confirmed + 1 unconfirmed starts with auto board', async () => {
  const { store, manager } = setup();
  manager.join('room-10-1', 'alice', 'Alice');
  manager.join('room-10-1', 'bob', 'Bob'); // countdown starts (20ms in tests)
  manager.chooseBoard('room-10-1', 'alice', 10);
  // Bob never chooses: at expiry the game starts anyway (no looping
  // countdown) and Bob gets a random free board.
  await sleep(80);
  const state = manager.roomState('room-10-1', 'bob');
  assert.equal(state.phase, 'playing');
  assert.equal(state.countdownEndsAt, null);
  assert.equal(state.you.boardNumbers.length, 1);
  assert.notEqual(state.you.boardNumbers[0], 10);
  assert.equal(state.you.autoAssigned, true);
  assert.equal(store.peekPlayer('bob').balance, 990); // one stake charged
  assert.equal(state.pot, 20);
  assert.deepEqual(manager.roomState('room-10-1', 'alice').you.boardNumbers, [10]);
  manager.close();
});

test('countdown expiry: both present but unconfirmed starts with auto boards', async () => {
  const { store, manager } = setup();
  manager.join('room-10-1', 'alice', 'Alice');
  manager.join('room-10-1', 'bob', 'Bob');
  // Simulate Bob's stake not yet paid, to prove auto-assign charges it.
  const room = manager.rooms.get('room-10-1');
  room.players.get('bob').stakePaid = 0;
  room.pot -= 10;
  store.peekPlayer('bob').balance += 10;
  await sleep(80); // nobody chooses anything
  const alice = manager.roomState('room-10-1', 'alice');
  const bob = manager.roomState('room-10-1', 'bob');
  assert.equal(alice.phase, 'playing');
  assert.equal(alice.you.boardNumbers.length, 1);
  assert.equal(bob.you.boardNumbers.length, 1);
  assert.notEqual(alice.you.boardNumbers[0], bob.you.boardNumbers[0]);
  assert.equal(store.peekPlayer('alice').balance, 990);
  assert.equal(store.peekPlayer('bob').balance, 990); // charged at auto-assign
  assert.equal(alice.pot, 20);
  manager.close();
});

test('all confirmed early: countdown shortens so game starts quickly', async () => {
  const { manager } = setup({ countdownMs: 5000, readyCountdownMs: 30 });
  manager.join('room-10-1', 'alice', 'Alice');
  manager.join('room-10-1', 'bob', 'Bob');
  let state = manager.roomState('room-10-1', 'alice');
  assert.equal(state.phase, 'countdown');
  assert.ok(state.countdownEndsAt - Date.now() > 4000); // full choosing time
  manager.chooseBoard('room-10-1', 'alice', 10);
  state = manager.roomState('room-10-1', 'alice');
  assert.ok(state.countdownEndsAt - Date.now() > 4000); // Bob not ready yet
  manager.chooseBoard('room-10-1', 'bob', 11);
  state = manager.roomState('room-10-1', 'alice');
  const remaining = state.countdownEndsAt - state.serverNow;
  assert.ok(remaining > 0 && remaining <= 5000, `remaining ${remaining}`);
  assert.ok(remaining <= 1000, `shortened remaining ${remaining}`); // ~30ms in tests
  await sleep(100);
  state = manager.roomState('room-10-1', 'alice');
  assert.equal(state.phase, 'playing'); // started quickly, not after 5s
  manager.close();
});

test('late joiner in shortened seconds who does not confirm queues', async () => {
  const { store, manager } = setup({ countdownMs: 5000, readyCountdownMs: 40 });
  manager.join('room-10-1', 'alice', 'Alice');
  manager.join('room-10-1', 'bob', 'Bob');
  manager.chooseBoard('room-10-1', 'alice', 10);
  manager.chooseBoard('room-10-1', 'bob', 11); // countdown shortens
  manager.join('room-10-1', 'carol', 'Carol'); // joins, never confirms
  await sleep(120);
  const alice = manager.roomState('room-10-1', 'alice');
  assert.equal(alice.phase, 'playing');
  assert.equal(alice.players.length, 2);
  const carol = manager.roomState('room-10-1', 'carol');
  assert.equal(carol.you.inWaiting, true); // queued for next game
  assert.equal(store.peekPlayer('carol').balance, 1000); // stake refunded
  manager.close();
});

test('lone player: no countdown, no loop, waits for a second player', async () => {
  const { manager } = setup();
  manager.join('room-10-1', 'alice', 'Alice');
  await sleep(80); // well past the choosing countdown length
  let state = manager.roomState('room-10-1', 'alice');
  assert.equal(state.phase, 'waiting');
  assert.equal(state.countdownEndsAt, null);
  assert.equal(state.activePlayers, 1);
  // Second player enters: choosing countdown begins, then auto-starts.
  manager.join('room-10-1', 'bob', 'Bob');
  state = manager.roomState('room-10-1', 'alice');
  assert.equal(state.phase, 'countdown');
  await sleep(80);
  state = manager.roomState('room-10-1', 'alice');
  assert.equal(state.phase, 'playing');
  manager.close();
});

test('player who cannot afford next stake sits out, tops up, rejoins', async () => {
  const { store, manager } = setup();
  store.getPlayer('alice', 'Alice').balance = 15;
  manager.join('room-10-1', 'alice', 'Alice'); // balance 5
  manager.join('room-10-1', 'bob', 'Bob');
  manager.chooseBoard('room-10-1', 'alice', 10);
  manager.chooseBoard('room-10-1', 'bob', 11);
  await sleep(60);
  const room = manager.rooms.get('room-10-1');
  const row = room.players.get('bob').boards[0].card[0].slice();
  room.called = row.slice();
  for (const n of row) manager.mark('room-10-1', 'bob', n);
  manager.claim('room-10-1', 'bob'); // Alice balance stays 5
  await sleep(60);
  let state = manager.roomState('room-10-1', 'alice');
  assert.equal(state.you.sitOut, true); // clear state, not stuck/vanished
  assert.equal(state.you.inGame, false);
  manager.topup('alice', 'Alice');
  manager.join('room-10-1', 'alice', 'Alice');
  state = manager.roomState('room-10-1', 'alice');
  assert.equal(state.you.inGame, true);
  assert.equal(state.you.needsBoard, true);
  manager.close();
});

test('queued player chooses two boards for next game and pays both stakes', async () => {
  const { store, manager } = setup();
  manager.join('room-10-1', 'alice', 'Alice');
  manager.join('room-10-1', 'bob', 'Bob');
  manager.chooseBoard('room-10-1', 'alice', 10);
  manager.chooseBoard('room-10-1', 'bob', 11);
  await sleep(60);
  manager.join('room-10-1', 'carol', 'Carol');
  manager.chooseBoard('room-10-1', 'carol', 30);
  manager.chooseBoard('room-10-1', 'carol', 31, { mode: 'add' });
  assert.equal(store.peekPlayer('carol').balance, 1000); // not charged yet
  const room = manager.rooms.get('room-10-1');
  const row = room.players.get('alice').boards[0].card[0].slice();
  room.called = row.slice();
  for (const n of row) manager.mark('room-10-1', 'alice', n);
  manager.claim('room-10-1', 'alice');
  await sleep(60);
  const carol = manager.roomState('room-10-1', 'carol');
  assert.equal(carol.you.inGame, true);
  assert.deepEqual(carol.you.boardNumbers, [30, 31]);
  assert.equal(store.peekPlayer('carol').balance, 980); // both stakes paid
  manager.close();
});
