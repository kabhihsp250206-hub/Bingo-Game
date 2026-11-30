'use strict';

/**
 * Bingo Online - zero-dependency Node.js game server.
 *
 *  - Serves the browser client from ./public
 *  - Keeps game rooms in memory (a room = exactly two players)
 *  - Pushes live updates to browsers with Server-Sent Events (SSE)
 *  - Player actions (create, join, ready, pick, ...) are plain JSON POSTs
 *  - The server is authoritative: it validates every move, decides whose
 *    turn it is, counts completed lines and declares the winner. A player
 *    never receives the opponent's board until the game is over.
 */

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

// ---------------------------------------------------------------- config
const PORT = process.env.PORT === undefined ? 3000 : Number(process.env.PORT);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');

const SIZE = 5; // 5 x 5 board
const CELLS = SIZE * SIZE; // numbers 1..25
const LINES_TO_WIN = 5; // complete 5 lines => B-I-N-G-O
const MAX_ROOMS = 2000;
const ROOM_IDLE_TTL_MS = 30 * 60 * 1000; // drop rooms nobody is connected to
const MAX_BODY_BYTES = 10 * 1024;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I

// ---------------------------------------------------------------- helpers
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** All 12 winning lines as arrays of cell indexes (rows, columns, 2 diagonals). */
const LINES = (() => {
  const idx = [...Array(SIZE).keys()];
  const lines = [];
  for (let r = 0; r < SIZE; r++) lines.push(idx.map((c) => r * SIZE + c));
  for (let c = 0; c < SIZE; c++) lines.push(idx.map((r) => r * SIZE + c));
  lines.push(idx.map((i) => i * SIZE + i));
  lines.push(idx.map((i) => i * SIZE + (SIZE - 1 - i)));
  return lines;
})();

function cleanName(raw) {
  const name = String(raw == null ? '' : raw)
    .replace(/[\u0000-\u001f\u007f<>]/g, '')
    .trim()
    .slice(0, 16);
  return name || 'Player';
}

function isValidBoard(board) {
  if (!Array.isArray(board) || board.length !== CELLS) return false;
  const seen = new Set();
  for (const v of board) {
    if (!Number.isInteger(v) || v < 1 || v > CELLS || seen.has(v)) return false;
    seen.add(v);
  }
  return true;
}

function completedLines(board, calledSet) {
  if (!board) return [];
  return LINES.filter((line) => line.every((i) => calledSet.has(board[i])));
}

function uniqueCells(lines) {
  return [...new Set(lines.flat())];
}

function randomCode() {
  let code = '';
  const bytes = crypto.randomBytes(5);
  for (let i = 0; i < 5; i++) code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return code;
}

// ---------------------------------------------------------------- rooms
/** @type {Map<string, any>} */
const rooms = new Map();

function createRoom() {
  let code;
  do code = randomCode();
  while (rooms.has(code));
  const room = {
    code,
    players: [],
    phase: 'lobby', // lobby -> setup -> playing -> finished -> (setup again on rematch)
    turn: 0,
    starter: Math.random() < 0.5 ? 0 : 1,
    called: [], // [{ n, by }]
    winner: null, // 0 | 1 | 'draw' | null
    rematch: [false, false],
    lastActivity: Date.now(),
  };
  rooms.set(code, room);
  return room;
}

function addPlayer(room, name) {
  const player = {
    token: crypto.randomBytes(16).toString('hex'),
    name: cleanName(name),
    board: null,
    ready: false,
    clients: new Set(), // open SSE responses (one per browser tab)
  };
  room.players.push(player);
  return player;
}

function touch(room) {
  room.lastActivity = Date.now();
}

/** What a given player is allowed to see. */
function view(room, idx) {
  const me = room.players[idx];
  const opp = room.players[1 - idx] || null;
  const calledSet = new Set(room.called.map((c) => c.n));
  const myDone = completedLines(me.board, calledSet);
  const oppDone = opp ? completedLines(opp.board, calledSet) : [];
  return {
    code: room.code,
    phase: room.phase,
    you: idx,
    turn: room.turn,
    winner: room.winner,
    linesToWin: LINES_TO_WIN,
    called: room.called,
    me: {
      name: me.name,
      ready: me.ready,
      board: me.board,
      lines: myDone.length,
      lineCells: uniqueCells(myDone),
    },
    opp: opp
      ? {
        name: opp.name,
        ready: opp.ready,
        connected: opp.clients.size > 0,
        lines: oppDone.length,
        // the opponent's board is revealed only once the game is over
        board: room.phase === 'finished' ? opp.board : null,
      }
      : null,
    rematch: { me: room.rematch[idx], opp: room.rematch[1 - idx] },
  };
}

function sse(res, event, data) {
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch (_) {
    /* connection already gone */
  }
}

function broadcast(room) {
  room.players.forEach((player, idx) => {
    if (!player.clients.size) return;
    const v = view(room, idx);
    for (const res of player.clients) sse(res, 'state', v);
  });
}

function closeRoom(room, reason, exceptPlayer) {
  for (const player of room.players) {
    for (const res of player.clients) {
      if (player !== exceptPlayer) sse(res, 'closed', { reason });
      try {
        res.end();
      } catch (_) {
        /* ignore */
      }
    }
    player.clients.clear();
  }
  rooms.delete(room.code);
}

// ---------------------------------------------------------------- actions
function auth(body) {
  const code = String(body.code || '').trim().toUpperCase();
  const room = rooms.get(code);
  if (!room) throw new HttpError(404, 'Room not found.');
  const idx = room.players.findIndex((p) => p.token === body.token);
  if (idx < 0) throw new HttpError(403, 'You are not part of this room.');
  touch(room);
  return { room, idx, player: room.players[idx] };
}

function finishGame(room, winner) {
  room.phase = 'finished';
  room.winner = winner;
  room.rematch = [false, false];
}

const actions = {
  create(body) {
    if (rooms.size >= MAX_ROOMS) throw new HttpError(503, 'Server is busy. Try again in a minute.');
    const room = createRoom();
    const player = addPlayer(room, body.name);
    return { code: room.code, token: player.token };
  },

  join(body) {
    const code = String(body.code || '').trim().toUpperCase();
    const room = rooms.get(code);
    if (!room) throw new HttpError(404, 'Room not found. Check the code and try again.');
    if (room.players.length >= 2) throw new HttpError(409, 'This room is already full.');
    const player = addPlayer(room, body.name);
    room.phase = 'setup';
    touch(room);
    broadcast(room);
    return { code: room.code, token: player.token };
  },

  ready(body) {
    const { room, player } = auth(body);
    if (room.phase !== 'setup') throw new HttpError(400, 'The game is not in the board setup stage.');
    if (!isValidBoard(body.board)) throw new HttpError(400, 'Invalid board. Use every number from 1 to 25 exactly once.');
    player.board = body.board.slice();
    player.ready = true;
    if (room.players.length === 2 && room.players.every((p) => p.ready)) {
      room.phase = 'playing';
      room.called = [];
      room.winner = null;
      room.turn = room.starter;
    }
    broadcast(room);
    return { ok: true };
  },

  unready(body) {
    const { room, player } = auth(body);
    if (room.phase !== 'setup') throw new HttpError(400, 'Too late to change your board.');
    player.ready = false;
    player.board = null;
    broadcast(room);
    return { ok: true };
  },

  pick(body) {
    const { room, idx } = auth(body);
    if (room.phase !== 'playing') throw new HttpError(400, 'The game is not in progress.');
    if (room.turn !== idx) throw new HttpError(400, "It's not your turn.");
    const n = body.number;
    if (!Number.isInteger(n) || n < 1 || n > CELLS) throw new HttpError(400, 'Invalid number.');
    if (room.called.some((c) => c.n === n)) throw new HttpError(400, 'That number was already called.');

    room.called.push({ n, by: idx });
    const calledSet = new Set(room.called.map((c) => c.n));
    const reached = room.players.map((p) => completedLines(p.board, calledSet).length >= LINES_TO_WIN);

    if (reached[0] && reached[1]) finishGame(room, 'draw');
    else if (reached[0]) finishGame(room, 0);
    else if (reached[1]) finishGame(room, 1);
    else room.turn = 1 - room.turn;

    broadcast(room);
    return { ok: true };
  },

  rematch(body) {
    const { room, idx } = auth(body);
    if (room.phase !== 'finished') throw new HttpError(400, 'The game is not over yet.');
    room.rematch[idx] = true;
    if (room.rematch[0] && room.rematch[1]) {
      room.phase = 'setup';
      room.called = [];
      room.winner = null;
      room.turn = 0;
      room.starter = 1 - room.starter;
      room.rematch = [false, false];
      for (const p of room.players) {
        p.board = null;
        p.ready = false;
      }
    }
    broadcast(room);
    return { ok: true };
  },

  leave(body) {
    const { room, player } = auth(body);
    closeRoom(room, `${player.name} left the room.`, player);
    return { ok: true };
  },
};

// ---------------------------------------------------------------- http
function json(res, status, payload) {
  const text = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new HttpError(413, 'Request too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(parsed && typeof parsed === 'object' ? parsed : {});
      } catch (_) {
        reject(new HttpError(400, 'Invalid JSON.'));
      }
    });
    req.on('error', reject);
  });
}

function handleEvents(req, res, url) {
  const code = (url.searchParams.get('code') || '').trim().toUpperCase();
  const token = url.searchParams.get('token') || '';
  const room = rooms.get(code);
  const idx = room ? room.players.findIndex((p) => p.token === token) : -1;
  if (idx < 0) return json(res, 404, { error: 'Session not found.' });

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no', // tell nginx-style proxies not to buffer
  });
  res.write('retry: 2000\n\n');

  const player = room.players[idx];
  player.clients.add(res);
  touch(room);
  broadcast(room); // sends the fresh state to this client and tells the opponent we're online

  req.on('close', () => {
    player.clients.delete(res);
    if (rooms.get(code) === room) {
      touch(room);
      broadcast(room);
    }
  });
}

async function handleApi(req, res, url) {
  if (req.method === 'GET' && url.pathname === '/api/events') return handleEvents(req, res, url);
  if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
  const action = url.pathname.slice('/api/'.length);
  if (!Object.prototype.hasOwnProperty.call(actions, action)) throw new HttpError(404, 'Unknown action.');
  const body = await readJson(req);
  json(res, 200, actions[action](body));
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function serveStatic(req, res, url) {
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch (_) {
    return json(res, 400, { error: 'Bad request.' });
  }
  if (pathname.endsWith('/')) pathname += 'index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, pathname));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return json(res, 403, { error: 'Forbidden.' });

  fs.readFile(file, (err, data) => {
    if (err) return json(res, 404, { error: 'Not found.' });
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/healthz') return json(res, 200, { ok: true, rooms: rooms.size });
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed.');
    serveStatic(req, res, url);
  } catch (err) {
    if (err instanceof HttpError) {
      if (!res.headersSent) json(res, err.status, { error: err.message });
      return;
    }
    console.error(err);
    if (!res.headersSent) json(res, 500, { error: 'Server error.' });
    else res.end();
  }
});

// keep SSE connections alive through proxies
setInterval(() => {
  for (const room of rooms.values()) {
    for (const player of room.players) {
      for (const res of player.clients) {
        try {
          res.write(': ping\n\n');
        } catch (_) {
          /* ignore */
        }
      }
    }
  }
}, 15000).unref();

// forget abandoned rooms
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    const anyoneOnline = room.players.some((p) => p.clients.size > 0);
    if (!anyoneOnline && now - room.lastActivity > ROOM_IDLE_TTL_MS) rooms.delete(code);
  }
}, 60000).unref();

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) out.push(i.address);
  }
  return out;
}

server.listen(PORT, HOST, () => {
  const port = server.address().port;
  console.log(`Bingo Online listening on port ${port}`);
  console.log(`  This computer : http://localhost:${port}`);
  for (const ip of lanAddresses()) console.log(`  Same Wi-Fi    : http://${ip}:${port}`);
});
