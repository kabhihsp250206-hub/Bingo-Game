'use strict';

/**
 * End-to-end test: starts the real server, then plays full games with two
 * simulated players over HTTP + SSE and checks the rules independently.
 *
 *   node test/simulate.js
 */

const { spawn } = require('child_process');
const path = require('path');
const assert = require('assert');

const PORT = 4600 + Math.floor(Math.random() * 300);
const BASE = `http://127.0.0.1:${PORT}`;

async function post(action, body) {
  const res = await fetch(`${BASE}/api/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

/** Minimal SSE client: keeps the latest "state" event and any "closed" event. */
function listen(code, token) {
  const client = { state: null, closed: null, status: null, abort: new AbortController() };
  (async () => {
    const res = await fetch(`${BASE}/api/events?code=${code}&token=${token}`, { signal: client.abort.signal });
    client.status = res.status;
    if (!res.ok) return;
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const ev = /^event: (.*)$/m.exec(chunk);
        const data = /^data: (.*)$/m.exec(chunk);
        if (!ev || !data) continue;
        if (ev[1] === 'state') client.state = JSON.parse(data[1]);
        if (ev[1] === 'closed') client.closed = JSON.parse(data[1]);
      }
    }
  })().catch(() => {});
  return client;
}

async function waitFor(fn, label, ms = 3000) {
  const t = Date.now();
  while (Date.now() - t < ms) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for: ' + label);
}

/** Independent re-implementation of the rules, to cross-check the server. */
function countLines(board, called) {
  const set = new Set(called);
  const m = (r, c) => set.has(board[r * 5 + c]);
  let lines = 0;
  for (let i = 0; i < 5; i++) {
    if ([0, 1, 2, 3, 4].every((j) => m(i, j))) lines++;
    if ([0, 1, 2, 3, 4].every((j) => m(j, i))) lines++;
  }
  if ([0, 1, 2, 3, 4].every((j) => m(j, j))) lines++;
  if ([0, 1, 2, 3, 4].every((j) => m(j, 4 - j))) lines++;
  return lines;
}

const asc = Array.from({ length: 25 }, (_, i) => i + 1);
const desc = asc.slice().reverse(); // Bob's preferred calling order
const bobBoard = Array.from({ length: 25 }, (_, i) => ((i * 7) % 25) + 1); // a different permutation

async function playOneGame(room, A, B, label) {
  // both players lock in boards (Alice ascending, Bob descending)
  assert.strictEqual((await post('ready', { code: room.code, token: A.token, board: asc })).status, 200);
  assert.strictEqual((await post('ready', { code: room.code, token: B.token, board: bobBoard })).status, 200);
  await waitFor(() => A.sse.state && A.sse.state.phase === 'playing', label + ': playing phase');

  const first = A.sse.state.turn; // 0 = Alice, 1 = Bob
  const players = [A, B];
  const second = players[1 - first];

  // out-of-turn pick is rejected
  const bad = await post('pick', { code: room.code, token: second.token, number: 5 });
  assert.strictEqual(bad.status, 400, label + ': out-of-turn pick must fail');

  const prefs = [asc, desc];
  const calledOrder = [];
  while (A.sse.state.phase === 'playing') {
    const turn = A.sse.state.turn;
    const p = players[turn];
    const n = prefs[turn].find((x) => !calledOrder.includes(x));
    const r = await post('pick', { code: room.code, token: p.token, number: n });
    assert.strictEqual(r.status, 200, label + ': pick should succeed: ' + JSON.stringify(r.data));
    calledOrder.push(n);
    await waitFor(() => A.sse.state.called.length === calledOrder.length, label + ': state sync');
    assert.ok(calledOrder.length <= 25);
  }

  // duplicate pick after the game ended is rejected
  const late = await post('pick', { code: room.code, token: A.token, number: 25 });
  assert.strictEqual(late.status, 400);

  await waitFor(() => B.sse.state.phase === 'finished', label + ': B sees finish');
  const finalA = A.sse.state;
  const finalB = B.sse.state;
  const lines = [countLines(asc, calledOrder), countLines(bobBoard, calledOrder)];

  // winner must match an independent recount
  const expected = lines[0] >= 5 && lines[1] >= 5 ? 'draw' : lines[0] >= 5 ? 0 : 1;
  assert.strictEqual(finalA.winner, expected, label + ': winner mismatch');
  assert.strictEqual(finalA.me.lines, lines[0], label + ': Alice line count');
  assert.strictEqual(finalB.me.lines, lines[1], label + ': Bob line count');
  assert.strictEqual(finalA.opp.lines, lines[1], label + ': Alice sees Bob lines');
  assert.deepStrictEqual(finalA.opp.board, bobBoard, label + ': opponent board revealed after game');
  console.log(`  ${label}: ${calledOrder.length} numbers called, lines A=${lines[0]} B=${lines[1]}, winner=${finalA.winner}`);
  return finalA;
}

async function main() {
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: Object.assign({}, process.env, { PORT: String(PORT) }),
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((resolve, reject) => {
    server.stdout.on('data', (d) => String(d).includes('listening') && resolve());
    server.on('exit', (c) => reject(new Error('server exited early: ' + c)));
    setTimeout(() => reject(new Error('server start timeout')), 5000);
  });

  try {
    // ---- static files
    const html = await fetch(BASE + '/');
    assert.strictEqual(html.status, 200);
    assert.ok((await html.text()).includes('Bingo'));
    assert.strictEqual((await fetch(BASE + '/app.js')).status, 200);
    assert.strictEqual((await fetch(BASE + '/style.css')).status, 200);
    assert.strictEqual((await fetch(BASE + '/..%2fserver.js')).status === 200, false, 'path traversal blocked');
    console.log('  static files OK');

    // ---- rooms
    const created = await post('create', { name: 'Alice' });
    assert.strictEqual(created.status, 200);
    const code = created.data.code;
    assert.match(code, /^[A-Z0-9]{5}$/);
    const A = { token: created.data.token };
    A.sse = listen(code, A.token);
    await waitFor(() => A.sse.state && A.sse.state.phase === 'lobby', 'lobby');

    assert.strictEqual((await post('join', { code: 'ZZZZZ', name: 'x' })).status, 404);
    const joined = await post('join', { code: code.toLowerCase(), name: 'Bob' });
    assert.strictEqual(joined.status, 200);
    const B = { token: joined.data.token };
    B.sse = listen(code, B.token);
    assert.strictEqual((await post('join', { code, name: 'Eve' })).status, 409, 'third player rejected');
    await waitFor(() => A.sse.state.phase === 'setup' && B.sse.state && B.sse.state.phase === 'setup', 'setup phase');
    assert.strictEqual(A.sse.state.opp.name, 'Bob');
    assert.strictEqual(B.sse.state.opp.board, null, 'opponent board hidden during setup');
    console.log('  create / join / full-room OK');

    // ---- validation
    assert.strictEqual((await post('ready', { code, token: A.token, board: [1, 2, 3] })).status, 400);
    const dup = asc.slice();
    dup[0] = 2;
    assert.strictEqual((await post('ready', { code, token: A.token, board: dup })).status, 400);
    assert.strictEqual((await post('ready', { code, token: 'bad-token', board: asc })).status, 403);
    assert.strictEqual((await post('pick', { code, token: A.token, number: 1 })).status, 400, 'cannot pick before game starts');
    console.log('  validation OK');

    // ---- full game, hidden boards while playing
    A.name = 'Alice';
    B.name = 'Bob';
    const g1 = await playOneGame({ code }, A, B, 'game 1');
    assert.ok([0, 1, 'draw'].includes(g1.winner));

    // ---- rematch swaps the starter and resets state
    const starter1 = A.sse.state.turn;
    await post('rematch', { code, token: A.token });
    await waitFor(() => B.sse.state.rematch.opp === true, 'rematch request visible');
    await post('rematch', { code, token: B.token });
    await waitFor(() => A.sse.state.phase === 'setup' && B.sse.state.phase === 'setup', 'rematch -> setup');
    assert.strictEqual(A.sse.state.called.length, 0);
    assert.strictEqual(A.sse.state.me.board, null);
    const g2 = await playOneGame({ code }, A, B, 'game 2');
    assert.notStrictEqual(g2.called[0].by, starter1, 'starter alternates on rematch');
    console.log('  rematch OK');

    // ---- disconnect / reconnect
    B.sse.abort.abort();
    await waitFor(() => A.sse.state.opp.connected === false, 'A sees B disconnect');
    B.sse = listen(code, B.token);
    await waitFor(() => A.sse.state.opp.connected === true, 'A sees B reconnect');
    await waitFor(() => B.sse.state && B.sse.state.phase === 'finished', 'B resumes state after reconnect');
    console.log('  disconnect / reconnect OK');

    // ---- leave closes the room for everyone
    assert.strictEqual((await post('leave', { code, token: A.token })).status, 200);
    await waitFor(() => B.sse.closed, 'B told the room closed');
    assert.match(B.sse.closed.reason, /Alice left/);
    const gone = listen(code, B.token);
    await waitFor(() => gone.status === 404, 'room removed');
    console.log('  leave OK');

    console.log('\nAll tests passed ✅');
  } finally {
    server.kill();
  }
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error('\nTEST FAILED ❌\n', err);
    process.exit(1);
  }
);
