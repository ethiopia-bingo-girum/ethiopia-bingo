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
    countdownSeconds: 5,
    readyCountdownSeconds: 0.05,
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

test('recorded voice sprites exist and are served as audio/mpeg', async () => {
  // English (calls.mp3) and Amharic (calls-am.mp3, the default voice;
  // its last slot is still the English "Bingo!").
  const sprites = ['calls.mp3', 'calls-am.mp3'].map((name) => {
    const sprite = path.join(__dirname, '..', 'public', 'audio', name);
    const stat = fs.statSync(sprite);
    // 76 fixed 2.4s slots (75 calls + "Bingo!") at 48kbps mono.
    assert.ok(stat.size > 500_000 && stat.size < 2_000_000, `${name} size ${stat.size}`);
    return { name, stat };
  });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'girum-bingo-audio-'));
  const { server, manager } = createServer({ dataFile: path.join(dir, 'db.json') });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    for (const { name, stat } of sprites) {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/audio/${name}`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type'), /audio\/mpeg/);
      const bytes = await res.arrayBuffer();
      assert.equal(bytes.byteLength, stat.size);
    }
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
    countdownSeconds: 5,
    readyCountdownSeconds: 0.05,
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

test('cache headers: html/js/css never cached, mp3 cached, versioned assets', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'girum-bingo-cache-'));
  const { server, manager } = createServer({
    dataFile: path.join(dir, 'db.json'),
    minPlayers: 2,
    countdownSeconds: 30,
    callIntervalMs: 60000,
    resetSeconds: 5,
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const pageRes = await fetch(`${base}/`);
    assert.match(pageRes.headers.get('cache-control'), /no-store/);
    const page = await pageRes.text();
    // Version query busts Telegram web-view caches after updates.
    assert.match(page, /\/app\.js\?v=[^"]+/);
    assert.match(page, /\/styles\.css\?v=[^"]+/);
    assert.match(page, /id="action-bar"/);
    assert.match(page, /id="action-confirm"/);
    assert.match(page, /id="action-add"/);

    for (const p of ['/app.js?v=20261221b', '/styles.css?v=20261221b']) {
      const res = await fetch(`${base}${p}`);
      assert.equal(res.status, 200, p);
      assert.match(res.headers.get('cache-control'), /no-store/, p);
      await res.text();
    }
    const mp3 = await fetch(`${base}/audio/calls.mp3`, { method: 'HEAD' });
    assert.match(mp3.headers.get('cache-control'), /max-age=86400/);

    // Choosing-state flags the client uses to show picker / add button:
    // join -> needsBoard; confirm 1 -> canAddBoard; add 2nd -> full.
    const post = async (p, body) => {
      const res = await fetch(`${base}${p}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: await res.json() };
    };
    const join = await post('/api/join', { roomId: 'room-10-1', playerId: 'girum', name: 'Girum' });
    assert.equal(join.data.state.you.needsBoard, true);
    assert.equal(join.data.state.you.canAddBoard, false);
    assert.equal(join.data.state.you.canChooseBoards, true);
    await post('/api/join', { roomId: 'room-10-1', playerId: 'guest', name: 'Guest' });
    const one = await post('/api/choose-board', {
      roomId: 'room-10-1', playerId: 'girum', boardNumber: 46,
    });
    assert.equal(one.data.state.you.needsBoard, false);
    assert.equal(one.data.state.you.canAddBoard, true);
    assert.equal(one.data.state.you.canChooseBoards, true);
    assert.deepEqual(one.data.state.you.boardNumbers, [46]);
    const two = await post('/api/choose-board', {
      roomId: 'room-10-1', playerId: 'girum', boardNumber: 10, mode: 'add',
    });
    assert.equal(two.status, 200);
    assert.deepEqual(two.data.state.you.boardNumbers, [46, 10]);
    assert.equal(two.data.state.you.canAddBoard, false);
    assert.equal(two.data.state.maxBoards, 2);
  } finally {
    manager.close();
    await new Promise((r) => server.close(r));
  }
});

test('multi-select: confirm two boards atomically; race fails without charging', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'girum-bingo-multi-'));
  const { server, manager } = createServer({
    dataFile: path.join(dir, 'db.json'),
    minPlayers: 2,
    countdownSeconds: 30,
    callIntervalMs: 60000,
    resetSeconds: 5,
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
    await post('/api/join', { roomId: 'room-10-1', playerId: 'girum', name: 'Girum' });
    await post('/api/join', { roomId: 'room-10-1', playerId: 'bob', name: 'Bob' });

    // Tap two boards, confirm both together: double stake, both taken.
    const both = await post('/api/choose-boards', {
      roomId: 'room-10-1', playerId: 'girum', boardNumbers: [46, 10],
    });
    assert.equal(both.status, 200);
    assert.deepEqual(both.data.state.you.boardNumbers, [46, 10]);
    assert.equal(both.data.state.you.balance, 980); // 1000 - 2x10
    assert.equal(both.data.state.pot, 30); // girum 20 + bob join stake 10
    assert.deepEqual(both.data.state.takenBoards.slice().sort((x, y) => x - y), [10, 46]);

    // Bob multi-selects one free + one taken: whole batch rejected,
    // no board kept, no extra charge.
    const race = await post('/api/choose-boards', {
      roomId: 'room-10-1', playerId: 'bob', boardNumbers: [11, 46],
    });
    assert.equal(race.status, 409);
    assert.match(race.data.error, /Board № 46 is already taken/);
    const bobState = await (await fetch(`${base}/api/room?roomId=room-10-1&playerId=bob`)).json();
    assert.deepEqual(bobState.you.boardNumbers, []);
    assert.equal(bobState.you.balance, 990); // only the join stake
    assert.equal(bobState.pot, 30);

    // Invalid batches are rejected cleanly.
    for (const bad of [[], [11, 11], [11, 12, 13], [0], [601], '11']) {
      const res = await post('/api/choose-boards', {
        roomId: 'room-10-1', playerId: 'bob', boardNumbers: bad,
      });
      assert.equal(res.status, 400, JSON.stringify(bad));
    }
    // Bob then confirms two free boards in one go.
    const bobBoth = await post('/api/choose-boards', {
      roomId: 'room-10-1', playerId: 'bob', boardNumbers: [11, 12],
    });
    assert.equal(bobBoth.status, 200);
    assert.deepEqual(bobBoth.data.state.you.boardNumbers, [11, 12]);
    assert.equal(bobBoth.data.state.you.balance, 980);
    assert.equal(bobBoth.data.state.pot, 40);
  } finally {
    manager.close();
    await new Promise((r) => server.close(r));
  }
});

test('choosing countdown is 30s (env clamped), server-synced, auto-starts at expiry', async () => {
  // A stray COUNTDOWN_SECONDS=5 on the host must not shrink it.
  const prev = process.env.COUNTDOWN_SECONDS;
  process.env.COUNTDOWN_SECONDS = '5';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'girum-bingo-count-'));
  let ctx;
  try {
    ctx = createServer({ dataFile: path.join(dir, 'db.json'), minPlayers: 2 });
    assert.equal(ctx.manager.config.countdownMs, 30000);
    await new Promise((r) => ctx.server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${ctx.server.address().port}`;
    const post = async (p, body) => {
      const res = await fetch(`${base}${p}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return res.json();
    };
    await post('/api/join', { roomId: 'room-10-1', playerId: 'a', name: 'A' });
    const joined = await post('/api/join', { roomId: 'room-10-1', playerId: 'b', name: 'B' });
    assert.equal(joined.state.phase, 'countdown');
    assert.equal(joined.state.countdownSeconds, 30);
    assert.ok(Math.abs(joined.state.serverNow - Date.now()) < 5000);
    const remaining = joined.state.countdownEndsAt - joined.state.serverNow;
    assert.ok(remaining > 29000 && remaining <= 30000, `remaining ${remaining}`);
  } finally {
    if (prev === undefined) delete process.env.COUNTDOWN_SECONDS;
    else process.env.COUNTDOWN_SECONDS = prev;
    if (ctx) {
      ctx.manager.close();
      await new Promise((r) => ctx.server.close(r));
    }
  }

  // Expiry with only 1 of 2 confirmed auto-assigns a board to the
  // other present player and starts — the countdown never loops.
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'girum-bingo-count2-'));
  const { server, manager } = createServer({
    dataFile: path.join(dir2, 'db.json'),
    minPlayers: 2,
    countdownSeconds: 0.25,
    callIntervalMs: 60000,
    resetSeconds: 5,
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base2 = `http://127.0.0.1:${server.address().port}`;
  const post2 = async (p, body) => {
    const res = await fetch(`${base2}${p}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return res.json();
  };
  try {
    await post2('/api/join', { roomId: 'room-10-1', playerId: 'a', name: 'A' });
    await post2('/api/join', { roomId: 'room-10-1', playerId: 'b', name: 'B' });
    await post2('/api/choose-boards', { roomId: 'room-10-1', playerId: 'a', boardNumbers: [46, 10] });
    // Only 1 of 2 confirmed: after expiry the game has started and
    // player b holds an auto-assigned board instead of looping.
    await sleep(400);
    const state = await (await fetch(`${base2}/api/room?roomId=room-10-1&playerId=a`)).json();
    assert.equal(state.phase, 'playing');
    assert.equal(state.confirmedPlayers, 2);
    assert.deepEqual(state.you.boardNumbers, [46, 10]);
    const bBoards = state.players.find((pl) => pl.id === 'b').boardNumbers;
    assert.equal(bBoards.length, 1);
    assert.ok(![46, 10].includes(bBoards[0]));
    assert.equal(state.pot, 30);
  } finally {
    manager.close();
    await new Promise((r) => server.close(r));
  }
});
