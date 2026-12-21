'use strict';
/* Girum Bingo Mini App client. Fake demo points only. */

const $ = (id) => document.getElementById(id);
const LETTERS = ['B', 'I', 'N', 'G', 'O'];
const STAKE_CLASSES = ['stake-teal', 'stake-orange', 'stake-purple'];

// ---- identity: Telegram user when inside Telegram, guest otherwise ----
const tg = window.Telegram && window.Telegram.WebApp;
let playerId;
let playerName;
if (tg && tg.initDataUnsafe && tg.initDataUnsafe.user) {
  const u = tg.initDataUnsafe.user;
  playerId = `tg:${u.id}`;
  playerName = [u.first_name, u.last_name].filter(Boolean).join(' ') || u.username || 'Player';
  tg.ready();
  tg.expand();
} else {
  playerId = localStorage.getItem('gb_guest_id');
  if (!playerId) {
    playerId = `guest:${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
    localStorage.setItem('gb_guest_id', playerId);
  }
  playerName = localStorage.getItem('gb_guest_name');
  if (!playerName) {
    playerName = (window.prompt('Welcome to Girum Bingo! What is your name?') || 'Guest').trim() || 'Guest';
    localStorage.setItem('gb_guest_name', playerName);
  }
}

// ---- local UI state ----
let lobby = null;
let roomState = null;
let currentRoomId = null;
let eventSource = null;
let mode = 'manual'; // manual by default, like the real game
let soundOn = true;
let balanceHidden = localStorage.getItem('gb_hide_balance') === '1';
let lastCalledCount = 0;
let announcedWinnerGameId = null;
let countdownTimer = null;
let selectedBoard = null;   // board shown in the picker preview
let pickerTakenKey = '';    // avoid rebuilding the 600-button grid needlessly

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

let toastTimer = null;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3600);
}

async function api(path, body) {
  const opts = body
    ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    : {};
  const res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}
const me = () => ({ playerId, name: playerName });

// ---- sound ----
// Voice calls are pre-recorded audio served by the game itself
// (public/audio/calls.mp3): speechSynthesis does not speak inside
// Telegram's Android web view, so we never rely on it. The sprite holds
// 76 fixed 2.4s slots: slot n-1 says e.g. "N thirty-nine" for ball n,
// and slot 75 says "Bingo!".
const CALL_SLOT_SECONDS = 2.4;
const BINGO_SLOT = 75;
let audioCtx = null;
let callsBuffer = null;
let callsLoading = null;
let callsFailed = false;
let currentVoiceSource = null;

function loadCalls() {
  if (callsBuffer || callsFailed) return Promise.resolve(callsBuffer);
  if (!callsLoading) {
    callsLoading = fetch('/audio/calls.mp3')
      .then((res) => {
        if (!res.ok) throw new Error(`calls.mp3 ${res.status}`);
        return res.arrayBuffer();
      })
      .then((bytes) => audioCtx.decodeAudioData(bytes))
      .then((buffer) => { callsBuffer = buffer; return buffer; })
      .catch(() => { callsFailed = true; return null; });
  }
  return callsLoading;
}

// Browsers (including Telegram's web view) keep audio locked until the
// player taps something, so unlock on the first tap, resume as needed,
// and preload the voice sprite so the first call is not delayed.
function unlockAudio() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    loadCalls();
  } catch (_) { /* sound is optional */ }
}
document.addEventListener('pointerdown', unlockAudio);
document.addEventListener('touchstart', unlockAudio, { passive: true });

function beep() {
  if (!soundOn) return;
  try {
    unlockAudio();
    if (!audioCtx) return;
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.frequency.value = 880;
    g.gain.setValueAtTime(0.05, audioCtx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.12);
    o.connect(g).connect(audioCtx.destination);
    o.start();
    o.stop(audioCtx.currentTime + 0.12);
  } catch (_) { /* sound is optional */ }
}

function playSlot(slot) {
  const source = audioCtx.createBufferSource();
  source.buffer = callsBuffer;
  source.connect(audioCtx.destination);
  if (currentVoiceSource) {
    try { currentVoiceSource.stop(); } catch (_) { /* already ended */ }
  }
  currentVoiceSource = source;
  source.start(0, slot * CALL_SLOT_SECONDS, CALL_SLOT_SECONDS);
}

// Last-resort fallback only if the recorded sprite cannot load.
function speakFallback(text) {
  try {
    if (!window.speechSynthesis) return;
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = 'en-US';
    utter.rate = 0.9;
    utter.volume = 1;
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(utter);
  } catch (_) { /* voice is optional */ }
}

// Announce each called ball out loud, like a real bingo caller:
// ball 39 -> "N thirty-nine".
function announceCall(n) {
  if (!soundOn || !n) return;
  announceSlot(n - 1, `${LETTERS[Math.floor((n - 1) / 15)]} ${n}`);
}

function announceBingo() {
  if (!soundOn) return;
  announceSlot(BINGO_SLOT, 'Bingo!');
}

function announceSlot(slot, fallbackText) {
  try {
    unlockAudio();
    if (!audioCtx) { speakFallback(fallbackText); return; }
    if (callsBuffer) { playSlot(slot); return; }
    if (callsFailed) { beep(); speakFallback(fallbackText); return; }
    // Sprite still loading: play as soon as it is ready.
    loadCalls().then((buffer) => {
      if (!soundOn) return;
      if (buffer) playSlot(slot);
      else { beep(); speakFallback(fallbackText); }
    });
  } catch (_) {
    speakFallback(fallbackText);
  }
}

// ---- lobby / tabs ----
async function loadLobby() {
  lobby = await api(`/api/lobby?playerId=${encodeURIComponent(playerId)}&name=${encodeURIComponent(playerName)}`);
  renderLobby();
}

function renderBalance() {
  const bal = lobby ? lobby.balance : null;
  $('balance-value').textContent = balanceHidden ? '••••' : bal === null ? '…' : bal.toLocaleString();
  $('balance-eye').textContent = balanceHidden ? '🙈' : '👁';
  $('wallet-balance').textContent = bal === null ? '…' : `${bal.toLocaleString()} pts`;
}

function renderLobby() {
  if (!lobby) return;
  renderBalance();
  $('welcome-name').textContent = `👋 ${playerName} · demo points only`;
  $('stake-buttons').innerHTML = lobby.rooms.map((r, i) => `
    <button type="button" class="stake-btn ${STAKE_CLASSES[i % 3]}" data-room="${r.id}">
      <span class="stake-play">▶</span><span class="stake-name">Play ${r.label}</span>
      <span class="room-meta">${r.players} playing${r.waiting ? ` · ${r.waiting} waiting` : ''}<br>${r.phase === 'playing' ? 'game running' : 'join now'}</span>
    </button>`).join('');
  document.querySelectorAll('[data-room]').forEach((btn) => {
    btn.addEventListener('click', () => joinRoom(btn.dataset.room));
  });

  $('history-list').innerHTML = lobby.history.length
    ? lobby.history.map((h) => `
      <div class="history-row">
        <div><b>${esc(h.room)}</b> · stake ${h.stake}<br>
        <small>${new Date(h.at).toLocaleString()} · ${esc(h.result)}</small></div>
        <div class="history-delta ${h.delta > 0 ? 'pos' : h.delta < 0 ? 'neg' : ''}">${h.delta > 0 ? '+' : ''}${h.delta} pts</div>
      </div>`).join('')
    : '<p class="hint">No games yet. Play your first game!</p>';

  const canTopup = lobby.balance < lobby.topupThreshold;
  $('topup-btn').disabled = !canTopup;
  $('topup-btn').style.opacity = canTopup ? '1' : '.45';
  $('topup-btn').textContent = `Free top-up +${lobby.topupAmount} pts`;
  $('topup-hint').textContent = canTopup
    ? 'Your balance is low — take free demo points.'
    : `Free top-up is available when your balance is below ${lobby.topupThreshold} pts.`;

  $('profile-card').innerHTML = `
    <div class="player-row"><span>Name</span><b>${esc(lobby.profile.name)}</b></div>
    <div class="player-row"><span>Balance</span><b>${lobby.balance.toLocaleString()} demo pts</b></div>
    <div class="player-row"><span>Games played</span><b>${lobby.profile.games}</b></div>
    <div class="player-row"><span>Wins</span><b>${lobby.profile.wins}</b></div>`;
}

document.querySelectorAll('.nav-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.view').forEach((v) =>
      v.classList.toggle('active', v.id === `view-${btn.dataset.view}`));
    if (btn.dataset.view !== 'game') loadLobby().catch((e) => toast(e.message));
  });
});

$('balance-pill').addEventListener('click', () => {
  balanceHidden = !balanceHidden;
  localStorage.setItem('gb_hide_balance', balanceHidden ? '1' : '0');
  renderBalance();
});

$('topup-btn').addEventListener('click', async () => {
  try {
    await api('/api/topup', me());
    toast('Free demo points added 🎉');
    await loadLobby();
  } catch (e) { toast(e.message); }
});

// ---- room ----
async function joinRoom(roomId) {
  try {
    const { state } = await api('/api/join', { ...me(), roomId });
    currentRoomId = roomId;
    lastCalledCount = 0;
    selectedBoard = null;
    pickerTakenKey = '';
    $('lobby').hidden = true;
    $('room').hidden = false;
    connectEvents(roomId);
    renderRoom(state);
    if (state.you.inWaiting) toast('A game is running — you are queued for the next game.');
    loadLobby().catch(() => {});
  } catch (e) {
    toast(e.message);
  }
}

function connectEvents(roomId) {
  if (eventSource) eventSource.close();
  eventSource = new EventSource(
    `/api/events?roomId=${encodeURIComponent(roomId)}&playerId=${encodeURIComponent(playerId)}`
  );
  eventSource.addEventListener('state', (ev) => {
    try { renderRoom(JSON.parse(ev.data)); } catch (_) { /* ignore bad frame */ }
  });
  eventSource.onerror = () => { /* browser auto-reconnects SSE */ };
}

function ballLabel(n) {
  return n ? `${LETTERS[Math.floor((n - 1) / 15)]}-${n}` : '–';
}
function ballClass(n) {
  return n ? `ball-${LETTERS[Math.floor((n - 1) / 15)].toLowerCase()}` : '';
}

function renderRoom(state) {
  roomState = state;
  const calledSet = new Set(state.called);
  const markedSet = new Set(state.you.marked);

  $('stat-game').textContent = state.gameId || '–';
  $('stat-pot').textContent = state.pot;
  $('stat-players').textContent = state.players.length;
  $('stat-stake').textContent = state.stake;
  $('stat-called').textContent = state.called.length;
  $('room-label').textContent = `Room ${state.label} · stake ${state.stake} pts`;

  const msg = $('room-message');
  if (state.message) { msg.textContent = state.message; msg.hidden = false; }
  else msg.hidden = true;

  // Board: 5 columns B I N G O, numbers running down each column.
  let boardHtml = LETTERS.map((l) => `<div class="board-col-head col-${l.toLowerCase()}">${l}</div>`).join('');
  for (let row = 0; row < 15; row++) {
    for (let col = 0; col < 5; col++) {
      const n = col * 15 + row + 1;
      const cls = `col-${LETTERS[col].toLowerCase()} ` + (n === state.currentCall ? 'current' : calledSet.has(n) ? 'called' : '');
      boardHtml += `<div class="board-cell ${cls}">${n}</div>`;
    }
  }
  $('board').innerHTML = boardHtml;

  $('current-ball').textContent = ballLabel(state.currentCall);
  $('current-ball').className = `ball ball-large ${ballClass(state.currentCall)}`;
  $('recent-balls').innerHTML = state.called.slice(-5).reverse()
    .map((n) => `<span class="ball ball-small ${ballClass(n)}">${ballLabel(n)}</span>`).join('');

  // Waiting / countdown text (with Amharic, like the example).
  updateWaitingText();
  clearInterval(countdownTimer);
  if (state.phase === 'countdown') {
    countdownTimer = setInterval(updateWaitingText, 500);
  }

  // Players, closest to bingo first.
  const sorted = state.players.slice().sort((a, b) =>
    (a.toBingo === null ? 99 : a.toBingo) - (b.toBingo === null ? 99 : b.toBingo));
  $('players-list').innerHTML = sorted.map((p) => `
    <div class="player-row ${p.isYou ? 'you' : ''}">
      <span>${esc(p.name)}${p.isYou ? ' (you)' : ''}${p.boardNumber ? ` · № ${p.boardNumber}` : ' · choosing…'}</span>
      <span class="player-needs ${p.toBingo !== null && p.toBingo <= 1 ? 'close' : ''}">${
        state.phase === 'playing' && p.toBingo !== null
          ? p.toBingo === 0 ? 'BINGO!' : `needs ${p.toBingo}`
          : ''}</span>
    </div>`).join('') ||
    '<p class="hint">No players yet.</p>';

  // My card.
  const winCells = new Set(
    state.winner && state.winner.id === playerId
      ? state.winner.line.map(([r, c]) => `${r},${c}`)
      : []
  );
  $('card-title').textContent = state.you.boardNumber
    ? `Your Card · Board № ${state.you.boardNumber}`
    : 'Your Card';
  if (state.you.card) {
    let html = LETTERS.map((l) => `<div class="card-col-head col-${l.toLowerCase()}">${l}</div>`).join('');
    state.you.card.forEach((row, r) => {
      row.forEach((v, c) => {
        if (v === 0) {
          html += `<button type="button" class="card-cell free ${winCells.has(`${r},${c}`) ? 'win-line' : ''}" disabled>FREE</button>`;
        } else {
          const cls = [
            markedSet.has(v) ? 'marked' : calledSet.has(v) ? 'called-unmarked' : '',
            winCells.has(`${r},${c}`) ? 'win-line' : '',
          ].join(' ');
          html += `<button type="button" class="card-cell ${cls}" data-number="${v}">${v}</button>`;
        }
      });
    });
    $('my-card').innerHTML = html;
    document.querySelectorAll('.card-cell[data-number]').forEach((cell) => {
      cell.addEventListener('click', () => onCardTap(Number(cell.dataset.number), cell));
    });
    $('card-hint').textContent =
      state.you.inWaiting && state.you.boardNumber
        ? `Board № ${state.you.boardNumber} is yours for the next game.`
        : state.phase === 'playing'
        ? mode === 'manual'
          ? 'Manual mode: tap a number when it is called.'
          : 'Automatic mode: your card marks itself.'
        : state.you.inWaiting
          ? 'You are queued for the next game.'
          : 'Your card is ready. The game starts soon.';
  } else {
    $('my-card').innerHTML = `<p class="hint" style="grid-column:1/-1;text-align:center">${
      state.you.needsBoard ? 'Choose your board number above (1–600).' : 'Join the game to get your card.'
    }</p>`;
    $('card-hint').textContent = state.you.inWaiting
      ? state.you.boardNumber
        ? `Board № ${state.you.boardNumber} is yours for the next game.`
        : 'A game is running — choose your board for the next game.'
      : '';
  }

  renderBoardPicker(state);

  $('join-next').hidden = !(state.phase === 'waiting' && !state.you.inGame && !state.you.inWaiting);
  $('bingo-btn').disabled = !(state.phase === 'playing' && state.you.inGame);

  // New ball called: sound + automatic marking.
  if (state.called.length > lastCalledCount) {
    if (lastCalledCount > 0 || state.phase === 'playing') {
      announceCall(state.called[state.called.length - 1]);
    }
    if (mode === 'automatic') autoMark(state);
  }
  lastCalledCount = state.called.length;

  if (state.winner && announcedWinnerGameId !== state.gameId) {
    announcedWinnerGameId = state.gameId;
    announceBingo();
  }

  if (state.you.balance !== null && lobby) {
    lobby.balance = state.you.balance;
    renderBalance();
  }
  if (state.phase === 'finished') loadLobby().catch(() => {});
}

function updateWaitingText() {
  if (!roomState) return;
  const el = $('waiting-text');
  const s = roomState;
  if (s.you.needsBoard) {
    el.textContent = 'ቦርድዎን ይምረጡ — Choose your board (1–600) to play.';
  } else if (s.phase === 'waiting') {
    el.textContent = `ሌሎች ተጫዋቾች እስኪገቡ እየጠበቅን ነው… (${s.confirmedPlayers}/${s.minPlayers} players ready)`;
  } else if (s.phase === 'countdown') {
    const secs = Math.max(0, Math.ceil((s.countdownEndsAt - Date.now()) / 1000));
    el.textContent = `ጨዋታው በ ${secs} ሰከንድ ይጀምራል… Game starts in ${secs}s`;
  } else if (s.phase === 'playing') {
    el.textContent = s.you.inWaiting ? 'Queued for the next game…' : 'Good luck! 🍀';
  } else {
    el.textContent = '';
  }
}

async function autoMark(state) {
  if (!state.you.card || state.phase !== 'playing') return;
  const marked = new Set(state.you.marked);
  const onCard = new Set(state.you.card.flat());
  for (const n of state.called) {
    if (onCard.has(n) && !marked.has(n)) {
      try {
        await api('/api/mark', { ...me(), roomId: currentRoomId, number: n });
      } catch (_) { /* state sync will correct us */ }
    }
  }
}

async function onCardTap(number, cell) {
  if (!roomState || roomState.phase !== 'playing') return;
  if (mode === 'automatic') { toast('Automatic mode is on — your card marks itself.'); return; }
  if (!roomState.called.includes(number)) {
    cell.classList.remove('shake');
    void cell.offsetWidth;
    cell.classList.add('shake');
    toast(`${ballLabel(number)} has not been called yet.`);
    return;
  }
  try {
    await api('/api/mark', { ...me(), roomId: currentRoomId, number });
  } catch (e) { toast(e.message); }
}


// ---- board picker (choose board 1-600) ----
function relevantTakenBoards(state) {
  return state.you.inWaiting && !state.you.inGame
    ? state.nextTakenBoards || []
    : state.takenBoards || [];
}

function renderBoardPicker(state) {
  const picker = $('board-picker');
  const show = state.you.needsBoard;
  picker.hidden = !show;
  if (!show) { selectedBoard = null; pickerTakenKey = ''; return; }
  $('picker-title').textContent = state.you.inWaiting
    ? 'Choose your board for the next game (1–600)'
    : 'Choose your board (1–600)';
  const taken = relevantTakenBoards(state);
  const key = `${state.you.inWaiting ? 'next' : 'now'}:${taken.join(',')}:${selectedBoard || ''}`;
  if (key === pickerTakenKey) return;
  pickerTakenKey = key;
  const takenSet = new Set(taken);
  let html = '';
  for (let n = 1; n <= (state.boardCount || 600); n++) {
    const cls = takenSet.has(n) ? 'taken' : n === selectedBoard ? 'selected' : '';
    html += `<button type="button" class="board-num ${cls}" data-board="${n}" ${takenSet.has(n) ? 'disabled' : ''}>${n}</button>`;
  }
  $('board-grid').innerHTML = html;
  document.querySelectorAll('[data-board]').forEach((btn) => {
    btn.addEventListener('click', () => previewBoard(Number(btn.dataset.board)));
  });
}

async function previewBoard(n) {
  if (!roomState) return;
  if (!Number.isInteger(n) || n < 1 || n > (roomState.boardCount || 600)) {
    toast('Board number must be from 1 to 600.');
    return;
  }
  if (relevantTakenBoards(roomState).includes(n)) {
    toast(`Board № ${n} is already taken. Please choose another board.`);
    return;
  }
  try {
    const { card } = await api(`/api/board?boardNumber=${n}`);
    selectedBoard = n;
    pickerTakenKey = ''; // re-render grid highlight
    $('preview-title').textContent = `Board № ${n}`;
    let html = LETTERS.map((l) => `<div class="card-col-head col-${l.toLowerCase()}">${l}</div>`).join('');
    card.forEach((row) => row.forEach((v) => {
      html += v === 0
        ? '<button type="button" class="card-cell free" disabled>FREE</button>'
        : `<button type="button" class="card-cell" disabled>${v}</button>`;
    }));
    $('preview-card').innerHTML = html;
    $('board-confirm').textContent = `Confirm Board № ${n} & play`;
    $('board-preview').hidden = false;
    renderBoardPicker(roomState);
    const btn = document.querySelector(`[data-board="${n}"]`);
    if (btn) btn.scrollIntoView({ block: 'nearest' });
  } catch (e) { toast(e.message); }
}

$('board-jump').addEventListener('click', () => previewBoard(Number($('board-search').value)));
$('board-search').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') previewBoard(Number($('board-search').value));
});
$('board-random').addEventListener('click', () => {
  if (!roomState) return;
  const taken = new Set(relevantTakenBoards(roomState));
  const free = [];
  for (let n = 1; n <= (roomState.boardCount || 600); n++) if (!taken.has(n)) free.push(n);
  if (!free.length) { toast('All boards are taken!'); return; }
  previewBoard(free[Math.floor(Math.random() * free.length)]);
});
$('board-confirm').addEventListener('click', async () => {
  if (!selectedBoard) return;
  try {
    const { state } = await api('/api/choose-board', {
      ...me(), roomId: currentRoomId, boardNumber: selectedBoard,
    });
    toast(`Board № ${selectedBoard} is yours. Good luck! 🍀`);
    selectedBoard = null;
    $('board-preview').hidden = true;
    renderRoom(state);
  } catch (e) {
    toast(e.message);
    // Someone may have taken it first: refresh so the grid is truthful.
    try {
      const state = await api(
        `/api/room?roomId=${encodeURIComponent(currentRoomId)}&playerId=${encodeURIComponent(playerId)}`
      );
      pickerTakenKey = '';
      renderRoom(state);
    } catch (_) { /* keep current view */ }
  }
});

function setMode(next) {
  mode = next;
  $('mode-manual').classList.toggle('active', mode === 'manual');
  $('mode-automatic').classList.toggle('active', mode === 'automatic');
  $('auto-toggle').textContent = mode === 'automatic' ? 'Auto ON' : 'Auto OFF';
  $('auto-toggle').classList.toggle('on', mode === 'automatic');
  $('automatic-btn').classList.toggle('off', mode !== 'automatic');
  $('automatic-btn').textContent = mode === 'automatic' ? 'Automatic ✓' : 'Automatic';
  if (roomState) {
    renderRoom(roomState);
    if (mode === 'automatic') autoMark(roomState);
  }
}
$('mode-manual').addEventListener('click', () => setMode('manual'));
$('mode-automatic').addEventListener('click', () => setMode('automatic'));
$('auto-toggle').addEventListener('click', () => setMode(mode === 'automatic' ? 'manual' : 'automatic'));
$('automatic-btn').addEventListener('click', () => setMode(mode === 'automatic' ? 'manual' : 'automatic'));

$('sound-toggle').addEventListener('click', () => {
  soundOn = !soundOn;
  $('sound-toggle').textContent = soundOn ? '🔊 Sound' : '🔇 Sound';
  $('sound-toggle').classList.toggle('on', soundOn);
  if (soundOn) beep();
});
$('sound-toggle').classList.add('on');

$('bingo-btn').addEventListener('click', async () => {
  try {
    const { state } = await api('/api/claim', { ...me(), roomId: currentRoomId });
    renderRoom(state);
    toast('🎉 BINGO! You win the demo points!');
    if (tg && tg.HapticFeedback) tg.HapticFeedback.notificationOccurred('success');
  } catch (e) {
    toast(e.message);
    if (tg && tg.HapticFeedback) tg.HapticFeedback.notificationOccurred('error');
  }
});

$('join-next').addEventListener('click', () => joinRoom(currentRoomId));

$('refresh-btn').addEventListener('click', async () => {
  try {
    const state = await api(
      `/api/room?roomId=${encodeURIComponent(currentRoomId)}&playerId=${encodeURIComponent(playerId)}`
    );
    renderRoom(state);
    await loadLobby();
    toast('Refreshed ✓');
  } catch (e) { toast(e.message); }
});

$('leave-btn').addEventListener('click', async () => {
  if (roomState && roomState.phase === 'playing' && roomState.you.inGame) {
    if (!window.confirm('Leave this game? Your stake stays in the prize pot.')) return;
  }
  try {
    await api('/api/leave', { ...me(), roomId: currentRoomId });
  } catch (_) { /* leaving locally regardless */ }
  if (eventSource) eventSource.close();
  eventSource = null;
  currentRoomId = null;
  roomState = null;
  selectedBoard = null;
  pickerTakenKey = '';
  $('room').hidden = true;
  $('lobby').hidden = false;
  loadLobby().catch((e) => toast(e.message));
});

setMode('manual');
loadLobby().catch((e) => toast(`Could not load: ${e.message}`));
