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
  const { store, manager } = setup();
  manager.join('room-10-1', 'alice', 'Alice');
  manager.join('room-10-1', 'bob', 'Bob');
  // No countdown until both have chosen a board.
  assert.equal(manager.roomState('room-10-1', 'alice').phase, 'waiting');
  manager.chooseBoard('room-10-1', 'alice', 123);
  assert.equal(manager.roomState('room-10-1', 'alice').phase, 'waiting');
  manager.chooseBoard('room-10-1', 'bob', 7);
  assert.equal(manager.roomState('room-10-1', 'alice').phase, 'countdown');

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
  const row = aliceEntry.card[0].slice();
  room.called = row.slice();
  // Marking a number that was not called is rejected.
  const uncalled = aliceEntry.card[1][0];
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

  // Room resets and is ready for the next game.
  await sleep(60);
  const after = manager.roomState('room-10-1', 'alice');
  assert.equal(after.phase, 'waiting');
  assert.equal(after.players.length, 0);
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
  const row = room.players.get('alice').card[0].slice();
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

test('a player who never chooses a board is refunded when the game starts', async () => {
  const { store, manager } = setup();
  manager.join('room-10-1', 'alice', 'Alice');
  manager.join('room-10-1', 'bob', 'Bob');
  manager.join('room-10-1', 'carol', 'Carol');
  manager.chooseBoard('room-10-1', 'alice', 1);
  manager.chooseBoard('room-10-1', 'bob', 2);
  await sleep(60);
  const state = manager.roomState('room-10-1', 'alice');
  assert.equal(state.phase, 'playing');
  assert.equal(state.players.length, 2);
  assert.equal(store.peekPlayer('carol').balance, 1000); // refunded
  assert.equal(state.pot, 20);
  manager.close();
});
