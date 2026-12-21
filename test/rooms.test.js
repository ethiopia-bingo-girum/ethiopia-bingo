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
