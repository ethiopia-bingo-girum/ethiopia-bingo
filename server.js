'use strict';

/**
 * Girum Bingo — Telegram Mini App server.
 *
 * Zero dependencies: Node's built-in http server, Server-Sent Events for
 * real-time room sync, and a JSON file store for balances/history.
 * Fake demo points only — no deposit, withdrawal or real-money payout.
 *
 * Run:  node server.js        (see README.md for environment variables)
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { Store } = require('./lib/store');
const { RoomManager } = require('./lib/rooms');
const game = require('./lib/game');

const PUBLIC_DIR = path.join(__dirname, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg',
};

function cleanId(v) {
  return typeof v === 'string' && v.length >= 1 && v.length <= 80 ? v : null;
}
function cleanName(v) {
  if (typeof v !== 'string') return 'Player';
  const name = v.replace(/\s+/g, ' ').trim().slice(0, 40);
  return name || 'Player';
}

function createServer(options = {}) {
  const dataFile =
    options.dataFile ||
    process.env.DATA_FILE ||
    path.join(__dirname, 'data', 'db.json');
  const store = new Store(dataFile);

  // SSE connections: { res, roomId, playerId }
  const connections = new Set();

  const manager = new RoomManager({
    store,
    config: {
      minPlayers: intEnv('MIN_PLAYERS', 2, options.minPlayers),
      // Board-choosing countdown is 30s by design. A stray short env
      // value (e.g. COUNTDOWN_SECONDS=5 left on the host) must not
      // shrink it into a looping 5s countdown, so clamp env to >=30.
      // Explicit options (tests) still win.
      countdownMs: (options.countdownSeconds !== undefined
        ? options.countdownSeconds
        : Math.max(30, intEnv('COUNTDOWN_SECONDS', 30))) * 1000,
      // Once everyone confirmed, choosing shortens to this (5s) so
      // the game starts quickly; explicit options (tests) win.
      readyCountdownMs: (options.readyCountdownSeconds !== undefined
        ? options.readyCountdownSeconds
        : intEnv('READY_COUNTDOWN_SECONDS', 5)) * 1000,
      callIntervalMs: intEnv('CALL_INTERVAL_MS', 4000, options.callIntervalMs),
      resetMs: intEnv('RESET_SECONDS', 5, options.resetSeconds) * 1000,
      ...(options.rng ? { rng: options.rng } : {}),
    },
    onChange(roomId) {
      for (const conn of connections) {
        if (conn.roomId !== roomId) continue;
        try {
          const state = manager.roomState(roomId, conn.playerId);
          conn.res.write(`event: state\ndata: ${JSON.stringify(state)}\n\n`);
        } catch (_) {
          connections.delete(conn);
        }
      }
    },
  });

  function intEnv(name, fallback, override) {
    if (override !== undefined) return override;
    const v = parseInt(process.env[name], 10);
    return Number.isFinite(v) && v >= 0 ? v : fallback;
  }

  function sendJson(res, status, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
    });
    res.end(body);
  }

  function readJsonBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > 16384) {
          reject(Object.assign(new Error('Body too large'), { status: 413 }));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (!chunks.length) return resolve({});
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (_) {
          reject(Object.assign(new Error('Invalid JSON'), { status: 400 }));
        }
      });
      req.on('error', reject);
    });
  }

  function serveStatic(req, res, urlPath) {
    const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
    const file = path.join(PUBLIC_DIR, rel);
    if (!file.startsWith(PUBLIC_DIR)) {
      res.writeHead(403); return res.end('Forbidden');
    }
    fs.readFile(file, (err, content) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        return res.end('Not found');
      }
      const ext = path.extname(file);
      // The recorded voice sprite never changes; let phones cache it.
      // Everything else (html/js/css) must never be cached: Telegram's
      // web view otherwise keeps running an old app.js after updates.
      // index.html also references app.js/styles.css with a ?v= query.
      const headers = {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Content-Length': content.length,
        'X-Content-Type-Options': 'nosniff',
      };
      if (ext === '.mp3') {
        headers['Cache-Control'] = 'public, max-age=86400';
      } else {
        headers['Cache-Control'] = 'no-store, no-cache, must-revalidate, max-age=0';
        headers.Pragma = 'no-cache';
        headers.Expires = '0';
      }
      res.writeHead(200, headers);
      res.end(req.method === 'HEAD' ? undefined : content);
    });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (req.method === 'GET' && url.pathname === '/healthz') {
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'GET' && url.pathname === '/api/lobby') {
        const playerId = cleanId(url.searchParams.get('playerId'));
        if (!playerId) return sendJson(res, 400, { error: 'playerId required' });
        const name = cleanName(url.searchParams.get('name'));
        return sendJson(res, 200, manager.lobbyState(playerId, name));
      }

      if (req.method === 'GET' && url.pathname === '/api/board') {
        const boardNumber = Number(url.searchParams.get('boardNumber'));
        if (!game.isValidBoardNumber(boardNumber)) {
          return sendJson(res, 400, { error: `boardNumber must be 1-${game.BOARD_COUNT}` });
        }
        return sendJson(res, 200, { boardNumber, card: game.boardCard(boardNumber) });
      }

      if (req.method === 'GET' && url.pathname === '/api/room') {
        const playerId = cleanId(url.searchParams.get('playerId'));
        const roomId = url.searchParams.get('roomId');
        if (!playerId || !roomId) {
          return sendJson(res, 400, { error: 'roomId and playerId required' });
        }
        return sendJson(res, 200, manager.roomState(roomId, playerId));
      }

      if (req.method === 'GET' && url.pathname === '/api/events') {
        const playerId = cleanId(url.searchParams.get('playerId'));
        const roomId = url.searchParams.get('roomId');
        if (!playerId || !roomId) {
          return sendJson(res, 400, { error: 'roomId and playerId required' });
        }
        // Validate the room exists before opening the stream.
        const initial = manager.roomState(roomId, playerId);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.write(`event: state\ndata: ${JSON.stringify(initial)}\n\n`);
        const conn = { res, roomId, playerId };
        connections.add(conn);
        const heartbeat = setInterval(() => {
          try { res.write(': ping\n\n'); } catch (_) { /* closed */ }
        }, 25000);
        if (heartbeat.unref) heartbeat.unref();
        req.on('close', () => {
          clearInterval(heartbeat);
          connections.delete(conn);
        });
        return;
      }

      if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
        const body = await readJsonBody(req);
        const playerId = cleanId(body.playerId);
        if (!playerId) return sendJson(res, 400, { error: 'playerId required' });
        const name = cleanName(body.name);
        const roomId = body.roomId;

        switch (url.pathname) {
          case '/api/join': {
            const result = manager.join(roomId, playerId, name);
            return sendJson(res, 200, { ...result, state: manager.roomState(roomId, playerId) });
          }
          case '/api/choose-board': {
            const result = manager.chooseBoard(
              roomId, playerId,
              typeof body.boardNumber === 'number' ? body.boardNumber : NaN,
              {
                mode: body.mode === 'add' || body.mode === 'replace' ? body.mode : null,
                slot: Number.isInteger(body.slot) ? body.slot : null,
              }
            );
            return sendJson(res, 200, { ...result, state: manager.roomState(roomId, playerId) });
          }
          case '/api/choose-boards': {
            // Atomic multi-select confirm: tap two boards, confirm both.
            const result = manager.chooseBoards(
              roomId, playerId,
              Array.isArray(body.boardNumbers) ? body.boardNumbers : null,
              { mode: body.mode === 'add' || body.mode === 'change' ? body.mode : null }
            );
            return sendJson(res, 200, { ...result, state: manager.roomState(roomId, playerId) });
          }
          case '/api/remove-board': {
            const result = manager.removeBoard(
              roomId, playerId,
              typeof body.boardNumber === 'number' ? body.boardNumber : NaN
            );
            return sendJson(res, 200, { ...result, state: manager.roomState(roomId, playerId) });
          }
          case '/api/leave': {
            const result = manager.leave(roomId, playerId);
            return sendJson(res, 200, { ...result, state: manager.roomState(roomId, playerId) });
          }
          case '/api/mark': {
            const number = Number(body.number);
            if (!Number.isInteger(number) || number < 1 || number > 75) {
              return sendJson(res, 400, { error: 'number must be 1-75' });
            }
            const result = manager.mark(roomId, playerId, number);
            return sendJson(res, 200, result);
          }
          case '/api/claim': {
            const result = manager.claim(roomId, playerId);
            return sendJson(res, 200, { ...result, state: manager.roomState(roomId, playerId) });
          }
          case '/api/topup': {
            const result = manager.topup(playerId, name);
            return sendJson(res, 200, result);
          }
          default:
            return sendJson(res, 404, { error: 'Unknown endpoint' });
        }
      }

      if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, url.pathname);
      res.writeHead(405); res.end('Method not allowed');
    } catch (err) {
      const status = err.status || 500;
      if (status >= 500) console.error(err);
      if (!res.headersSent) sendJson(res, status, { error: err.message || 'Server error' });
      else res.end();
    }
  });

  return { server, manager, store };
}

if (require.main === module) {
  const port = parseInt(process.env.PORT, 10) || 3000;
  const host = process.env.HOST || '0.0.0.0';
  const { server, store } = createServer();
  server.listen(port, host, () => {
    console.log(`Girum Bingo listening on http://${host}:${port}`);
    console.log('Fake demo points only — no real money.');
  });
  const shutdown = () => {
    store.flush();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { createServer };
