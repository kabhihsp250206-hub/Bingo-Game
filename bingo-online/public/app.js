(() => {
  'use strict';

  const CELLS = 25;
  const $ = (sel) => document.querySelector(sel);
  const SCREENS = ['loading', 'home', 'lobby', 'setup', 'game'];

  // ------------------------------------------------------------ storage
  const store = {
    loadSession() {
      try { return JSON.parse(localStorage.getItem('bingo.session')); } catch (_) { return null; }
    },
    saveSession(s) {
      try { localStorage.setItem('bingo.session', JSON.stringify(s)); } catch (_) { /* private mode */ }
    },
    clearSession() {
      try { localStorage.removeItem('bingo.session'); } catch (_) { /* ignore */ }
    },
    loadName() {
      try { return localStorage.getItem('bingo.name') || ''; } catch (_) { return ''; }
    },
    saveName(n) {
      try { localStorage.setItem('bingo.name', n); } catch (_) { /* ignore */ }
    },
  };

  // ------------------------------------------------------------ state
  let session = store.loadSession(); // { code, token, name }
  let source = null; // EventSource
  let state = null; // latest view sent by the server
  let draft = new Array(CELLS).fill(0); // board being arranged in setup
  let lastPhase = null;
  let overlayDismissed = false;
  let busy = false;
  let toastTimer = null;

  // ------------------------------------------------------------ ui helpers
  function show(name) {
    for (const s of SCREENS) $('#screen-' + s).classList.toggle('hidden', s !== name);
  }

  function toast(message) {
    const el = $('#toast');
    el.textContent = message;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
  }

  function setConnected(ok) {
    $('#conn').classList.toggle('hidden', ok);
  }

  function ensureGrid(el) {
    if (el.children.length === CELLS) return;
    el.textContent = '';
    for (let i = 0; i < CELLS; i++) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'cell';
      b.dataset.i = String(i);
      el.appendChild(b);
    }
  }

  function shuffled() {
    const a = Array.from({ length: CELLS }, (_, i) => i + 1);
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function nextNumber() {
    const used = new Set(draft);
    for (let n = 1; n <= CELLS; n++) if (!used.has(n)) return n;
    return null;
  }

  // ------------------------------------------------------------ network
  async function api(action, extra) {
    const payload = Object.assign({ code: session && session.code, token: session && session.token }, extra || {});
    const res = await fetch('/api/' + action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    let data = {};
    try { data = await res.json(); } catch (_) { /* no body */ }
    if (!res.ok) throw new Error(data.error || 'Request failed (' + res.status + ')');
    return data;
  }

  /** api() that shows errors as a toast instead of throwing. */
  async function act(action, extra) {
    try {
      return await api(action, extra);
    } catch (e) {
      toast(e.message);
      return null;
    }
  }

  function closeSource() {
    if (source) {
      source.close();
      source = null;
    }
  }

  function connect() {
    closeSource();
    if (!session) return;
    const url = '/api/events?code=' + encodeURIComponent(session.code) + '&token=' + encodeURIComponent(session.token);
    const es = new EventSource(url);
    source = es;
    es.addEventListener('open', () => setConnected(true));
    es.addEventListener('state', (e) => {
      setConnected(true);
      state = JSON.parse(e.data);
      render();
    });
    es.addEventListener('closed', (e) => {
      let reason = 'The room was closed.';
      try { reason = JSON.parse(e.data).reason || reason; } catch (_) { /* keep default */ }
      resetToHome(reason);
    });
    es.onerror = () => {
      if (source !== es) return;
      if (es.readyState === EventSource.CLOSED) resetToHome('That game is no longer available.');
      else setConnected(false); // browser is retrying automatically
    };
  }

  function startSession(code, token, name) {
    session = { code, token, name };
    store.saveSession(session);
    state = null;
    lastPhase = null;
    show('loading');
    connect();
    try { history.replaceState(null, '', '/'); } catch (_) { /* ignore */ }
  }

  function resetToHome(message) {
    closeSource();
    session = null;
    state = null;
    lastPhase = null;
    overlayDismissed = false;
    store.clearSession();
    setConnected(true);
    $('#overlay').classList.add('hidden');
    show('home');
    if (message) toast(message);
  }

  // ------------------------------------------------------------ rendering
  function render() {
    if (!state) return;

    if (state.phase !== lastPhase) {
      if (state.phase === 'setup') draft = new Array(CELLS).fill(0);
      if (state.phase === 'finished') overlayDismissed = false;
      lastPhase = state.phase;
    }

    if (state.phase === 'lobby') {
      renderLobby();
      show('lobby');
    } else if (state.phase === 'setup') {
      renderSetup();
      show('setup');
    } else {
      renderGame();
      show('game');
    }
    renderOverlay();
  }

  function renderLobby() {
    $('#lobby-code').textContent = state.code;
  }

  function renderSetup() {
    const { me, opp } = state;
    const locked = me.ready;
    const values = locked ? me.board : draft;
    const placed = values.filter(Boolean).length;

    const grid = $('#setup-grid');
    ensureGrid(grid);
    Array.from(grid.children).forEach((btn, i) => {
      btn.textContent = values[i] || '';
      btn.classList.toggle('empty', !values[i]);
      btn.disabled = locked;
    });

    $('#setup-hint').textContent = locked
      ? 'Board locked in. Waiting for your opponent…'
      : placed === CELLS
        ? 'All set! Press "I\'m ready!" when you like your board.'
        : 'Tap a square to place ' + nextNumber() + ' (' + placed + '/' + CELLS + '). Tap a number to remove it.';

    $('#btn-random').classList.toggle('hidden', locked);
    $('#btn-clear').classList.toggle('hidden', locked);
    $('#btn-ready').classList.toggle('hidden', locked);
    $('#btn-ready').disabled = placed !== CELLS;
    $('#btn-unready').classList.toggle('hidden', !locked);

    $('#setup-opp').textContent = !opp
      ? ''
      : opp.ready
        ? opp.name + ' is ready.'
        : !opp.connected
          ? opp.name + ' is offline right now…'
          : opp.name + ' is arranging their board…';
  }

  function paintLetters(el, lines) {
    Array.from(el.children).forEach((span, i) => span.classList.toggle('on', i < lines));
  }

  function resultInfo() {
    const s = state;
    if (s.winner === 'draw') {
      return { title: "🤝 It's a draw!", sub: 'You both completed ' + s.linesToWin + ' lines on the same number.' };
    }
    if (s.winner === s.you) {
      return { title: '🎉 BINGO! You win!', sub: 'You completed ' + s.linesToWin + ' lines first. Nicely played!' };
    }
    return { title: s.opp.name + ' wins', sub: 'They completed ' + s.linesToWin + ' lines first. Better luck next round!' };
  }

  function renderGame() {
    const s = state;
    const calledNums = s.called.map((c) => c.n);
    const called = new Set(calledNums);
    const lastN = calledNums.length ? calledNums[calledNums.length - 1] : null;
    const lineSet = new Set(s.me.lineCells);
    const myTurn = s.phase === 'playing' && s.turn === s.you;

    // board
    const grid = $('#game-grid');
    ensureGrid(grid);
    Array.from(grid.children).forEach((btn, i) => {
      const n = s.me.board[i];
      const isCalled = called.has(n);
      const playable = myTurn && !isCalled;
      btn.textContent = n;
      btn.dataset.n = String(n);
      btn.classList.remove('empty');
      btn.classList.toggle('called', isCalled);
      btn.classList.toggle('line', lineSet.has(i));
      btn.classList.toggle('last', n === lastN);
      btn.classList.toggle('playable', playable);
      btn.disabled = !playable;
    });

    // header
    $('#my-name').textContent = s.me.name + ' (you)';
    $('#opp-name').textContent = s.opp.name;
    $('#opp-dot').classList.toggle('on', s.opp.connected);
    paintLetters($('#my-letters'), s.me.lines);
    paintLetters($('#opp-letters'), s.opp.lines);

    // banner
    const banner = $('#banner');
    banner.className = 'banner';
    if (s.phase === 'finished') {
      banner.textContent = resultInfo().title;
      banner.classList.add('done');
    } else if (myTurn) {
      banner.textContent = 'Your turn — tap a number on your board';
      banner.classList.add('mine');
    } else if (!s.opp.connected) {
      banner.textContent = s.opp.name + ' disconnected — waiting for them to come back…';
      banner.classList.add('warn');
    } else {
      banner.textContent = s.opp.name + ' is choosing a number…';
    }

    // history
    const hist = $('#history');
    hist.textContent = '';
    if (!s.called.length) {
      const note = document.createElement('span');
      note.className = 'empty-note';
      note.textContent = 'No numbers called yet.';
      hist.appendChild(note);
    }
    for (const c of s.called) {
      const chip = document.createElement('span');
      chip.className = 'chip ' + (c.by === s.you ? 'mine' : 'theirs');
      chip.title = (c.by === s.you ? 'You' : s.opp.name) + ' called ' + c.n;
      chip.textContent = c.n;
      hist.appendChild(chip);
    }

    $('#btn-show-result').classList.toggle('hidden', !(s.phase === 'finished' && overlayDismissed));
  }

  function renderOverlay() {
    const overlay = $('#overlay');
    const visible = !!state && state.phase === 'finished' && !overlayDismissed;
    overlay.classList.toggle('hidden', !visible);
    if (!visible) return;

    const info = resultInfo();
    $('#result-title').textContent = info.title;
    $('#result-sub').textContent = info.sub;

    const called = new Set(state.called.map((c) => c.n));
    const grid = $('#result-grid');
    grid.textContent = '';
    (state.opp.board || []).forEach((n) => {
      const cell = document.createElement('div');
      cell.className = 'cell' + (called.has(n) ? ' called' : '');
      cell.textContent = n;
      grid.appendChild(cell);
    });

    const btn = $('#btn-rematch');
    if (state.rematch.me) {
      btn.textContent = 'Waiting for ' + state.opp.name + '…';
      btn.disabled = true;
    } else if (state.rematch.opp) {
      btn.textContent = state.opp.name + ' wants a rematch — accept!';
      btn.disabled = false;
    } else {
      btn.textContent = 'Rematch';
      btn.disabled = false;
    }
  }

  // ------------------------------------------------------------ actions
  function playerName() {
    const name = $('#name-input').value.trim().slice(0, 16);
    store.saveName(name);
    return name;
  }

  async function createRoom() {
    if (busy) return;
    busy = true;
    try {
      const name = playerName();
      const d = await api('create', { name, code: undefined, token: undefined });
      startSession(d.code, d.token, name);
    } catch (e) {
      toast(e.message);
    } finally {
      busy = false;
    }
  }

  async function joinRoom() {
    if (busy) return;
    const code = $('#code-input').value.trim().toUpperCase();
    if (code.length !== 5) return toast('Enter the 5-letter room code.');
    busy = true;
    try {
      const name = playerName();
      const d = await api('join', { name, code, token: undefined });
      startSession(d.code, d.token, name);
    } catch (e) {
      toast(e.message);
    } finally {
      busy = false;
    }
  }

  async function leave() {
    if (state && state.phase === 'playing' && !window.confirm('Leave the game? Your opponent will be sent home.')) return;
    if (session) await act('leave');
    resetToHome();
  }

  async function pickNumber(n) {
    if (busy) return;
    busy = true;
    try {
      await act('pick', { number: n });
    } finally {
      busy = false;
    }
  }

  async function copyInvite() {
    if (!state) return;
    const link = location.origin + '/?room=' + state.code;
    try {
      await navigator.clipboard.writeText(link);
      toast('Invite link copied!');
    } catch (_) {
      window.prompt('Copy this invite link:', link);
    }
  }

  // ------------------------------------------------------------ events
  $('#btn-create').addEventListener('click', createRoom);
  $('#btn-join').addEventListener('click', joinRoom);
  $('#btn-copy').addEventListener('click', copyInvite);
  document.querySelectorAll('.js-leave').forEach((b) => b.addEventListener('click', leave));

  $('#name-input').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    if ($('#code-input').value.trim()) joinRoom();
    else createRoom();
  });
  $('#code-input').addEventListener('input', (e) => {
    e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  });
  $('#code-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') joinRoom();
  });

  // setup board
  $('#setup-grid').addEventListener('click', (e) => {
    const btn = e.target.closest('.cell');
    if (!btn || !state || state.phase !== 'setup' || state.me.ready) return;
    const i = Number(btn.dataset.i);
    if (draft[i]) draft[i] = 0;
    else {
      const n = nextNumber();
      if (n) draft[i] = n;
    }
    renderSetup();
  });
  $('#btn-random').addEventListener('click', () => {
    draft = shuffled();
    renderSetup();
  });
  $('#btn-clear').addEventListener('click', () => {
    draft = new Array(CELLS).fill(0);
    renderSetup();
  });
  $('#btn-ready').addEventListener('click', () => act('ready', { board: draft }));
  $('#btn-unready').addEventListener('click', () => act('unready'));

  // game board
  $('#game-grid').addEventListener('click', (e) => {
    const btn = e.target.closest('.cell');
    if (!btn || btn.disabled || !state || state.phase !== 'playing' || state.turn !== state.you) return;
    pickNumber(Number(btn.dataset.n));
  });

  // result overlay
  $('#btn-rematch').addEventListener('click', () => act('rematch'));
  $('#btn-view-board').addEventListener('click', () => {
    overlayDismissed = true;
    render();
  });
  $('#btn-show-result').addEventListener('click', () => {
    overlayDismissed = false;
    render();
  });

  // ------------------------------------------------------------ boot
  const params = new URLSearchParams(location.search);
  const roomParam = (params.get('room') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5);
  $('#name-input').value = store.loadName();
  if (roomParam) $('#code-input').value = roomParam;

  if (session && (!roomParam || roomParam === session.code)) {
    show('loading');
    connect();
  } else {
    if (session) {
      store.clearSession();
      session = null;
    }
    show('home');
    if (roomParam) $('#name-input').focus();
  }
})();
