'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('../server');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('server serves the page and runs a real two-player room over HTTP + SSE', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'girum-bingo-srv-'));
  const { server, manager } = createServer({
    dataFile: path.join(dir, 'db.json'),
    minPlayers: 2,
    countdownSeconds: 0.05,
    callIntervalMs: 25,
    resetSeconds: 0.05,
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // Page loads and is Girum Bingo, demo-labelled.
    const page = await (await fetch(`${base}/`)).text();
    assert.match(page, /Girum Bingo/);
    assert.match(page, /Choose Your Stake/);
    assert.match(page, /telegram-web-app\.js/);

    const post = async (p, body) => {
      const res = await fetch(`${base}${p}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: await res.json() };
    };

    // Two real players join the same room.
    const a = await post('/api/join', { roomId: 'room-10-1', playerId: 'alice', name: 'Alice' });
    assert.equal(a.status, 200);
    assert.equal(a.data.state.you.balance, 990);
    const b = await post('/api/join', { roomId: 'room-10-1', playerId: 'bob', name: 'Bob' });
    assert.equal(b.status, 200);
    assert.equal(b.data.state.players.length, 2);
    // Both must choose a board before the game can start.
    assert.equal(a.data.state.you.needsBoard, true);
    assert.equal(a.data.state.you.card, null);

    // Board preview endpoint returns the fixed card for that board.
    const preview = await (await fetch(`${base}/api/board?boardNumber=123`)).json();
    assert.equal(preview.boardNumber, 123);
    const badPreview = await fetch(`${base}/api/board?boardNumber=601`);
    assert.equal(badPreview.status, 400);

    const ca = await post('/api/choose-board', { roomId: 'room-10-1', playerId: 'alice', boardNumber: 123 });
    assert.equal(ca.status, 200);
    assert.deepEqual(ca.data.state.you.card, preview.card);
    // Bob racing for the same board is rejected by the server.
    const race = await post('/api/choose-board', { roomId: 'room-10-1', playerId: 'bob', boardNumber: 123 });
    assert.equal(race.status, 409);
    assert.match(race.data.error, /already taken/);
    const cb = await post('/api/choose-board', { roomId: 'room-10-1', playerId: 'bob', boardNumber: 7 });
    assert.equal(cb.status, 200);
    assert.notDeepEqual(ca.data.state.you.card, cb.data.state.you.card);

    // SSE stream delivers live state.
    const ac = new AbortController();
    const sse = await fetch(`${base}/api/events?roomId=room-10-1&playerId=alice`, {
      signal: ac.signal,
    });
    assert.match(sse.headers.get('content-type'), /text\/event-stream/);
    const reader = sse.body.getReader();
    const first = await reader.read();
    const firstText = new TextDecoder().decode(first.value);
    assert.match(firstText, /event: state/);
    ac.abort();

    // Numbers get called for everyone in the room.
    let state;
    for (let i = 0; i < 50; i++) {
      await sleep(50);
      state = await (await fetch(`${base}/api/room?roomId=room-10-1&playerId=bob`)).json();
      if (state.phase === 'playing' && state.called.length >= 3) break;
    }
    assert.equal(state.phase, 'playing');
    assert.ok(state.called.length >= 3);
    assert.equal(state.currentCall, state.called[state.called.length - 1]);

    // A premature bingo claim is rejected by the server.
    const claim = await post('/api/claim', { roomId: 'room-10-1', playerId: 'bob' });
    assert.equal(claim.status, 400);
    assert.match(claim.data.error, /Not bingo yet/);

    // Lobby reflects balances and rooms.
    const lobby = await (await fetch(`${base}/api/lobby?playerId=alice&name=Alice`)).json();
    assert.equal(lobby.balance, 990);
    assert.equal(lobby.rooms.length, 3);
  } finally {
    manager.close();
    await new Promise((r) => server.close(r));
  }
});

test('recorded voice sprite exists and is served as audio/mpeg', async () => {
  const sprite = path.join(__dirname, '..', 'public', 'audio', 'calls.mp3');
  const stat = fs.statSync(sprite);
  // 76 fixed 2.4s slots (75 calls + "Bingo!") at 48kbps mono.
  assert.ok(stat.size > 500_000 && stat.size < 2_000_000, `sprite size ${stat.size}`);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'girum-bingo-audio-'));
  const { server, manager } = createServer({ dataFile: path.join(dir, 'db.json') });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/audio/calls.mp3`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /audio\/mpeg/);
    const bytes = await res.arrayBuffer();
    assert.equal(bytes.byteLength, stat.size);
  } finally {
    manager.close();
    await new Promise((r) => server.close(r));
  }
});

test('HTTP: second board, remove-board refund, and claim endpoints', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'girum-bingo-two-'));
  const { server, manager } = createServer({
    dataFile: path.join(dir, 'db.json'),
    minPlayers: 2,
    countdownSeconds: 0.05,
    callIntervalMs: 60000,
    resetSeconds: 0.05,
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (p, body) => {
    const res = await fetch(`${base}${p}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: await res.json() };
  };
  try {
    await post('/api/join', { roomId: 'room-10-1', playerId: 'alice', name: 'Alice' });
    await post('/api/join', { roomId: 'room-10-1', playerId: 'bob', name: 'Bob' });
    await post('/api/choose-board', { roomId: 'room-10-1', playerId: 'alice', boardNumber: 10 });
    const add = await post('/api/choose-board', {
      roomId: 'room-10-1', playerId: 'alice', boardNumber: 46, mode: 'add',
    });
    assert.equal(add.status, 200);
    assert.deepEqual(add.data.state.you.boardNumbers, [10, 46]);
    assert.equal(add.data.state.you.balance, 980);
    assert.equal(add.data.state.you.boards.length, 2);
    // Bob racing for Alice's second board is rejected.
    const race = await post('/api/choose-board', { roomId: 'room-10-1', playerId: 'bob', boardNumber: 46 });
    assert.equal(race.status, 409);
    // Removing the second board refunds its stake over HTTP too.
    const removed = await post('/api/remove-board', { roomId: 'room-10-1', playerId: 'alice', boardNumber: 46 });
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.data.state.you.boardNumbers, [10]);
    assert.equal(removed.data.state.you.balance, 990);
    // Re-add, Bob chooses, game starts; claim endpoint validates.
    await post('/api/choose-board', { roomId: 'room-10-1', playerId: 'alice', boardNumber: 46, mode: 'add' });
    await post('/api/choose-board', { roomId: 'room-10-1', playerId: 'bob', boardNumber: 11 });
    await sleep(150);
    const state = await (await fetch(`${base}/api/room?roomId=room-10-1&playerId=alice`)).json();
    assert.equal(state.phase, 'playing');
    assert.deepEqual(state.you.boardNumbers, [10, 46]);
    const claim = await post('/api/claim', { roomId: 'room-10-1', playerId: 'alice' });
    assert.equal(claim.status, 400); // nothing marked yet: not bingo
  } finally {
    manager.close();
    await new Promise((r) => server.close(r));
  }
});
