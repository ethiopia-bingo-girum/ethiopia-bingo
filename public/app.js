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
let lastGameId = null;
let announcedWinnerGameId = null;
let countdownTimer = null;
let winnerTimer = null;
let winnerOverlayKey = null; // gameId+board currently shown in front
let selectedBoards = [];    // boards tapped in the picker (up to 2, both stay selected)
const boardCardCache = new Map();
let pickerTakenKey = '';    // avoid rebuilding the 600-button grid needlessly
let pickerMode = null;      // null | 'add' | 'change' (picker opened on purpose)
let autoPlayInFlight = false;
let autoClaimedGameId = null;
let readyDismissedKey = null; // "Ready ✓" tapped for this choosing round
let confirmInFlight = false;
let clockOffsetMs = 0; // serverNow - phone clock, for true countdown display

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
// Voice calls are pre-recorded audio served by the game itself:
// speechSynthesis does not speak inside Telegram's Android web view,
// so we never rely on it. Each sprite holds 76 fixed 2.4s slots:
// slot n-1 calls ball n, and slot 75 says "Bingo!" (English in both).
// Amharic is the default voice (public/audio/calls-am.mp3, e.g.
// slot 38 = "ኤን ሠላሳ ዘጠኝ"); the EN/አማ toggle switches to the English
// sprite (public/audio/calls.mp3, e.g. "N thirty-nine").
const CALL_SLOT_SECONDS = 2.4;
const BINGO_SLOT = 75;
const VOICE_FILES = { am: '/audio/calls-am.mp3', en: '/audio/calls.mp3' };
let voiceLang = localStorage.getItem('gb_voice_lang') === 'en' ? 'en' : 'am';
let audioCtx = null;
const callsBuffers = {};   // lang -> decoded sprite
const callsLoadings = {};  // lang -> in-flight load promise
const callsFailedLangs = {};
let currentVoiceSource = null;

function loadCalls(lang = voiceLang) {
  if (callsBuffers[lang] || callsFailedLangs[lang]) {
    return Promise.resolve(callsBuffers[lang] || null);
  }
  if (!callsLoadings[lang]) {
    callsLoadings[lang] = fetch(VOICE_FILES[lang])
      .then((res) => {
        if (!res.ok) throw new Error(`${VOICE_FILES[lang]} ${res.status}`);
        return res.arrayBuffer();
      })
      .then((bytes) => audioCtx.decodeAudioData(bytes))
      .then((buffer) => { callsBuffers[lang] = buffer; return buffer; })
      .catch(() => { callsFailedLangs[lang] = true; return null; });
  }
  return callsLoadings[lang];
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

function playSlot(slot, lang = voiceLang) {
  const source = audioCtx.createBufferSource();
  source.buffer = callsBuffers[lang];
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
    utter.lang = voiceLang === 'am' ? 'am-ET' : 'en-US';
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
  const lang = voiceLang;
  try {
    unlockAudio();
    if (!audioCtx) { speakFallback(fallbackText); return; }
    if (callsBuffers[lang]) { playSlot(slot, lang); return; }
    if (callsFailedLangs[lang]) { beep(); speakFallback(fallbackText); return; }
    // Sprite still loading: play as soon as it is ready.
    loadCalls(lang).then((buffer) => {
      if (!soundOn) return;
      if (buffer) playSlot(slot, lang);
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
        <div><b>${esc(h.room)}</b> · stake ${h.stake}${h.boardNumbers && h.boardNumbers.length ? ` · board${h.boardNumbers.length > 1 ? 's' : ''} ${h.boardNumbers.map((n) => `№ ${n}`).join(', ')}` : ''}<br>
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
    lastGameId = null;
    autoClaimedGameId = null;
    selectedBoards = [];
    pickerMode = null;
    pickerTakenKey = '';
    $('lobby').hidden = true;
    $('room').hidden = false;
    document.body.classList.add('in-room');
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

/**
 * Winner display in front: when someone wins, every player's screen
 * shows the winning board big — name, board number, the full card
 * with the winning line glowing, and the prize — for the winner
 * period, then it dismisses itself as next-game choosing opens.
 */
function renderWinnerOverlay(state) {
  const overlay = $('winner-overlay');
  const w = state.phase === 'finished' ? state.winner : null;
  if (!w || !w.card) {
    overlay.hidden = true;
    winnerOverlayKey = null;
    clearInterval(winnerTimer);
    winnerTimer = null;
    return;
  }
  const key = `${state.gameId}:${w.id}:${w.boardNumber}`;
  if (winnerOverlayKey !== key) {
    winnerOverlayKey = key;
    const marked = new Set(w.marked || []);
    const called = new Set(w.called || state.called || []);
    const lineCells = new Set((w.line || []).map(([r, c]) => `${r},${c}`));
    $('winner-name').textContent = w.id === playerId ? `${w.name} (you) wins!` : `${w.name} wins!`;
    $('winner-board').textContent = `Board № ${w.boardNumber}`;
    let html = LETTERS.map((l) => `<div class="card-col-head col-${l.toLowerCase()}">${l}</div>`).join('');
    w.card.forEach((row, r) => {
      row.forEach((v, c) => {
        const line = lineCells.has(`${r},${c}`) ? ' win-line' : '';
        if (v === 0) {
          html += `<div class="winner-cell free${line}">FREE</div>`;
        } else {
          const cls = marked.has(v) ? ' marked' : called.has(v) ? ' called' : '';
          html += `<div class="winner-cell${cls}${line}">${v}</div>`;
        }
      });
    });
    $('winner-card').innerHTML = html;
    $('winner-prize').textContent = `Prize: ${w.prize} demo points`;
  }
  overlay.hidden = false;
  const updateNext = () => {
    if (!roomState || !roomState.winner || roomState.phase !== 'finished') return;
    const endsAt = roomState.winner.displayEndsAt;
    const secs = endsAt
      ? Math.max(0, Math.ceil((endsAt - (Date.now() + clockOffsetMs)) / 1000))
      : roomState.winner.displaySeconds || 5;
    $('winner-next').textContent =
      `Next game: board choosing opens in ${secs}s…`;
  };
  updateNext();
  clearInterval(winnerTimer);
  winnerTimer = setInterval(updateNext, 250);
}

function renderRoom(state) {
  roomState = state;
  document.body.classList.add('in-room');
  document.body.dataset.phase = state.phase;
  for (const ph of ['waiting', 'countdown', 'playing', 'finished']) {
    document.body.classList.toggle(`phase-${ph}`, state.phase === ph);
  }
  // "Good luck" line would steal card height during play.
  $('waiting-text').hidden = state.phase === 'playing' && !state.you.inWaiting;
  if (state.serverNow) clockOffsetMs = state.serverNow - Date.now();
  const calledSet = new Set(state.called);

  $('stat-game').textContent = state.gameId || '–';
  $('stat-pot').textContent = state.pot;
  $('stat-players').textContent = state.players.length;
  $('stat-stake').textContent = state.stake;
  $('stat-called').textContent = state.called.length;
  $('room-label').textContent = `Room ${state.label} · stake ${state.stake} pts`;

  const msg = $('room-message');
  if (state.message) { msg.textContent = state.message; msg.hidden = false; }
  else msg.hidden = true;

  renderWinnerOverlay(state);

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
      <span>${esc(p.name)}${p.isYou ? ' (you)' : ''}${p.sitOut ? ' · sitting out' : p.boardNumbers && p.boardNumbers.length ? ` · ${p.boardNumbers.map((n) => `№ ${n}`).join(', ')}` : ' · choosing…'}</span>
      <span class="player-needs ${p.toBingo !== null && p.toBingo <= 1 ? 'close' : ''}">${
        state.phase === 'playing' && p.toBingo !== null
          ? p.toBingo === 0 ? 'BINGO!' : `needs ${p.toBingo}`
          : ''}</span>
    </div>`).join('') ||
    '<p class="hint">No players yet.</p>';

  // My card(s): one or two boards, stacked in the side column.
  const myBoards = state.you.boards || [];
  $('card-title').textContent = myBoards.length
    ? `Your Card${myBoards.length > 1 ? 's' : ''} · ${myBoards.map((b) => `Board № ${b.boardNumber}`).join(' + ')}`
    : 'Your Card';
  if (myBoards.length) {
    $('my-cards').innerHTML = myBoards.map((board) => {
      const boardMarked = new Set(board.marked || []);
      const winCells = new Set(
        state.winner && state.winner.id === playerId && state.winner.boardNumber === board.boardNumber
          ? state.winner.line.map(([r, c]) => `${r},${c}`)
          : []
      );
      let html = LETTERS.map((l) => `<div class="card-col-head col-${l.toLowerCase()}">${l}</div>`).join('');
      board.card.forEach((row, r) => {
        row.forEach((v, c) => {
          if (v === 0) {
            html += `<button type="button" class="card-cell free ${winCells.has(`${r},${c}`) ? 'win-line' : ''}" disabled>FREE</button>`;
          } else {
            const cls = [
              boardMarked.has(v) ? 'marked' : calledSet.has(v) ? 'called-unmarked' : '',
              winCells.has(`${r},${c}`) ? 'win-line' : '',
            ].join(' ');
            html += `<button type="button" class="card-cell ${cls}" data-number="${v}">${v}</button>`;
          }
        });
      });
      const canRemove = state.you.canChooseBoards && myBoards.length > 1;
      return `<div class="card-block">
        <div class="card-block-head"><span>Board № ${board.boardNumber}</span>${
          canRemove ? `<button type="button" class="remove-board-btn" data-remove-board="${board.boardNumber}" title="Remove this board (stake refunded)">✕ remove</button>` : ''
        }</div>
        <div class="my-card">${html}</div>
      </div>`;
    }).join('');
    document.querySelectorAll('#my-cards .card-cell[data-number]').forEach((cell) => {
      cell.addEventListener('click', () => onCardTap(Number(cell.dataset.number), cell));
    });
    document.querySelectorAll('[data-remove-board]').forEach((btn) => {
      btn.addEventListener('click', () => removeBoard(Number(btn.dataset.removeBoard)));
    });
    $('card-hint').textContent =
      state.you.inWaiting
        ? `${myBoards.map((b) => `Board № ${b.boardNumber}`).join(' and ')} ${myBoards.length > 1 ? 'are' : 'is'} yours for the next game.`
        : state.phase === 'playing'
          ? mode === 'manual'
            ? 'Manual mode: tap your numbers, then press BINGO!'
            : 'Automatic mode: your cards mark themselves and BINGO is claimed for you.'
          : state.phase === 'finished'
            ? 'Next game starting soon — you will choose boards again.'
            : myBoards.length === 1
              ? `Board № ${myBoards[0].boardNumber} confirmed. You can add a second board below.`
              : 'Both boards confirmed. Good luck! 🍀';
  } else {
    $('my-cards').innerHTML = `<p class="hint" style="text-align:center">${
      state.you.sitOut
        ? 'You are sitting out: not enough demo points for the stake. Use the free top-up in Wallet, then tap Join next game.'
        : state.you.needsBoard
          ? 'Choose your board number above (1–600).'
          : 'Join the game to get your card.'
    }</p>`;
    $('card-hint').textContent = state.you.inWaiting
      ? 'A game is running — choose your board(s) for the next game.'
      : '';
  }

  // Add/change board actions while choosing is open.
  const showActions = state.you.canChooseBoards && myBoards.length >= 1 && !pickerMode;
  $('board-actions').hidden = !showActions;
  $('add-board-btn').hidden = !(state.you.canAddBoard);
  $('add-board-btn').textContent = `➕ Add second board (+${state.stake} pts)`;
  $('change-board-btn').hidden = myBoards.length !== 1;

  renderBoardPicker(state);
  renderActionBar(state);

  $('join-next').hidden = !(
    (state.phase === 'waiting' || state.phase === 'countdown') &&
    !state.you.inGame && !state.you.inWaiting
  );
  $('join-next').textContent = state.you.sitOut ? 'Join next game (after top-up)' : 'Join next game';
  $('bingo-btn').disabled = !(state.phase === 'playing' && state.you.inGame);

  // Round change: reset per-round client state so voice/auto-claim
  // work from the first ball of the new game.
  if (lastGameId !== null && state.gameId !== lastGameId) {
    lastCalledCount = 0;
    autoClaimedGameId = null;
  }
  if (state.called.length < lastCalledCount) lastCalledCount = 0;
  lastGameId = state.gameId;

  // New ball called: sound + automatic marking/claiming.
  if (state.called.length > lastCalledCount && state.phase === 'playing') {
    announceCall(state.called[state.called.length - 1]);
  }
  lastCalledCount = state.called.length;
  if (mode === 'automatic') automaticPlay(state);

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
  if (s.phase === 'countdown' && s.countdownEndsAt) {
    // Server-synced 30-second board-choosing countdown. Use the
    // server clock offset so a skewed phone clock cannot make it
    // look like a short looping countdown.
    const remaining = Math.ceil((s.countdownEndsAt - (Date.now() + clockOffsetMs)) / 1000);
    const secs = Math.min(s.countdownSeconds || 30, Math.max(0, remaining));
    el.textContent = s.you.needsBoard
      ? `ቦርድዎን ይምረጡ! Choose your board(s) — game starts in ${secs}s (or a board is chosen for you)`
      : `ጨዋታው በ ${secs} ሰከንድ ይጀምራል… Game starts in ${secs}s (${s.confirmedPlayers} ready — you can still add/change boards)`;
  } else if (s.you.sitOut) {
    el.textContent = 'Sitting out — top up in Wallet, then join the next game.';
  } else if (s.phase === 'waiting') {
    // Fewer than minPlayers present: no countdown, just waiting.
    const present = s.activePlayers ?? s.confirmedPlayers;
    el.textContent = s.you.needsBoard
      ? `ሌሎች ተጫዋቾች እስኪገቡ እየጠበቅን ነው… Waiting for players (${present}/${s.minPlayers}) — choose your board (1–600) meanwhile`
      : `ሌሎች ተጫዋቾች እስኪገቡ እየጠበቅን ነው… Waiting for players (${present}/${s.minPlayers} ready)`;
  } else if (s.you.needsBoard) {
    el.textContent = 'ቦርድዎን ይምረጡ — Choose your board (1–600) to play.';
  } else if (s.phase === 'playing') {
    el.textContent = s.you.inWaiting ? 'Queued for the next game — choose your board(s)…' : 'Good luck! 🍀';
  } else if (s.phase === 'finished') {
    el.textContent = 'Next game soon — board choosing opens in a few seconds…';
  } else {
    el.textContent = '';
  }
}

async function autoMark(state) {
  const boards = state.you.boards || [];
  if (!boards.length || state.phase !== 'playing') return;
  const onCards = new Set(boards.flatMap((b) => b.card.flat()));
  const markedEverywhere = new Set(
    state.called.filter((n) =>
      boards.every((b) => !b.card.flat().includes(n) || (b.marked || []).includes(n)))
  );
  for (const n of state.called) {
    if (onCards.has(n) && !markedEverywhere.has(n)) {
      try {
        await api('/api/mark', { ...me(), roomId: currentRoomId, number: n });
      } catch (_) { /* state sync will correct us */ }
    }
  }
}

/** Does any of my boards have a complete called-and-marked line? */
function hasCompleteLine(state) {
  const called = new Set(state.called);
  const lines = [];
  for (let r = 0; r < 5; r++) lines.push([0, 1, 2, 3, 4].map((c) => [r, c]));
  for (let c = 0; c < 5; c++) lines.push([0, 1, 2, 3, 4].map((r) => [r, c]));
  lines.push([0, 1, 2, 3, 4].map((i) => [i, i]));
  lines.push([0, 1, 2, 3, 4].map((i) => [i, 4 - i]));
  return (state.you.boards || []).some((board) => {
    const marked = new Set(board.marked || []);
    return lines.some((line) =>
      line.every(([r, c]) => {
        const v = board.card[r][c];
        return v === 0 || (called.has(v) && marked.has(v));
      }));
  });
}

function needsAutomaticAction(state) {
  if (!state || mode !== 'automatic' || state.phase !== 'playing' || !state.you.inGame) {
    return false;
  }
  if (hasCompleteLine(state)) return autoClaimedGameId !== state.gameId;
  const boards = state.you.boards || [];
  return state.called.some((n) =>
    boards.some((b) => b.card.flat().includes(n) && !(b.marked || []).includes(n)));
}

/**
 * Automatic mode: mark called numbers on both boards, and the moment
 * a line is complete, claim BINGO automatically (server-validated;
 * first claim wins if several players complete on the same call).
 */
async function automaticPlay(state) {
  if (autoPlayInFlight || !needsAutomaticAction(state)) return;
  autoPlayInFlight = true;
  try {
    await autoMark(state);
    // Fresh state after marking, so the claim check is truthful.
    const fresh = await api(
      `/api/room?roomId=${encodeURIComponent(currentRoomId)}&playerId=${encodeURIComponent(playerId)}`
    );
    if (
      mode === 'automatic' && fresh.phase === 'playing' && fresh.you.inGame &&
      hasCompleteLine(fresh) && autoClaimedGameId !== fresh.gameId
    ) {
      autoClaimedGameId = fresh.gameId;
      try {
        const { state: after } = await api('/api/claim', { ...me(), roomId: currentRoomId });
        renderRoom(after);
        toast('🎉 BINGO! Automatic claim — you win the demo points!');
        if (tg && tg.HapticFeedback) tg.HapticFeedback.notificationOccurred('success');
        return;
      } catch (_) {
        // Someone else claimed first, or the game just ended: sync.
        const synced = await api(
          `/api/room?roomId=${encodeURIComponent(currentRoomId)}&playerId=${encodeURIComponent(playerId)}`
        ).catch(() => null);
        if (synced) renderRoom(synced);
        return;
      }
    }
    renderRoom(fresh);
  } catch (_) {
    /* SSE state sync will correct us */
  } finally {
    autoPlayInFlight = false;
    // A ball may have been called while we were marking.
    if (needsAutomaticAction(roomState)) {
      setTimeout(() => automaticPlay(roomState), 0);
    }
  }
}

async function removeBoard(boardNumber) {
  try {
    const { state } = await api('/api/remove-board', {
      ...me(), roomId: currentRoomId, boardNumber,
    });
    toast(`Board № ${boardNumber} removed.`);
    renderRoom(state);
  } catch (e) { toast(e.message); }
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


// ---- board picker (choose board 1-600, multi-select up to 2) ----
// Like the original game: tap TWO board numbers, both stay selected
// (gold, with 1/2 badges), then confirm both together with one button.
function relevantTakenBoards(state) {
  return state.you.inWaiting && !state.you.inGame
    ? state.nextTakenBoards || []
    : state.takenBoards || [];
}

/** How many boards can be tapped right now (2 fresh, 1 when adding). */
function maxSelectable(state) {
  if (pickerMode === 'change') return 1;
  const existing = (state.you.boardNumbers || []).length;
  return Math.max(0, (state.maxBoards || 2) - existing);
}

function confirmLabel(state) {
  const k = selectedBoards.length;
  const list = selectedBoards.map((n) => `№ ${n}`).join(' + ');
  if (pickerMode === 'change') return `✓ Change to Board ${list}`;
  if (pickerMode === 'add') return `✓ Add Board ${list} (+${state.stake * k} pts)`;
  return `✓ Confirm ${k} board${k > 1 ? 's' : ''} ${list} (${state.stake * k} pts)`;
}

function renderBoardPicker(state) {
  const picker = $('board-picker');
  const show = state.you.needsBoard || (pickerMode && state.you.canChooseBoards);
  picker.hidden = !show;
  document.body.classList.toggle('picker-open', !!show);
  if (!show) { selectedBoards = []; pickerMode = null; pickerTakenKey = ''; return; }
  // If a board I selected was just taken by someone else, drop it from
  // the selection so Confirm never points at a dead board.
  const stillFree = selectedBoards.filter((n) =>
    !relevantTakenBoards(state).includes(n) &&
    !(state.you.boardNumbers || []).includes(n));
  if (stillFree.length !== selectedBoards.length) {
    selectedBoards = stillFree;
    renderPreviews();
  }
  const boardCount = (state.you.boardNumbers || []).length;
  const maxBoards = state.maxBoards || 2;
  $('picker-title').textContent =
    (pickerMode === 'add'
      ? `Choose your SECOND board (1–600) — +${state.stake} pts`
      : pickerMode === 'change'
        ? 'Change your board (1–600) — free'
        : state.you.inWaiting
          ? 'Choose your boards for the next game (1–600)'
          : 'Choose your boards (1–600)') +
    ` · Boards: ${boardCount} of ${maxBoards}`;
  $('picker-hint').textContent = pickerMode === 'change'
    ? 'Tap a free board number, then Confirm. Taken boards are grey.'
    : `Tap 1 or 2 board numbers — both stay selected — then Confirm. Each board costs ${state.stake} pts. Taken boards are grey.`;
  const taken = relevantTakenBoards(state);
  const mine = state.you.boardNumbers || [];
  const key = `${state.you.inWaiting ? 'next' : 'now'}:${pickerMode || ''}:${taken.join(',')}:${mine.join(',')}:${selectedBoards.join(',')}`;
  if (key === pickerTakenKey) return;
  pickerTakenKey = key;
  const takenSet = new Set(taken);
  const mineSet = new Set(mine);
  let html = '';
  for (let n = 1; n <= (state.boardCount || 600); n++) {
    const selIdx = selectedBoards.indexOf(n);
    const cls = mineSet.has(n) ? 'mine' : takenSet.has(n) ? 'taken' : selIdx >= 0 ? 'selected' : '';
    const disabled = takenSet.has(n) || mineSet.has(n);
    const badge = selIdx >= 0 ? `<span class="sel-badge">${selIdx + 1}</span>` : '';
    html += `<button type="button" class="board-num ${cls}" data-board="${n}" ${disabled ? 'disabled' : ''}>${n}${badge}</button>`;
  }
  $('board-grid').innerHTML = html;
  document.querySelectorAll('[data-board]').forEach((btn) => {
    btn.addEventListener('click', () => toggleBoard(Number(btn.dataset.board)));
  });
}

async function boardCard(n) {
  if (!boardCardCache.has(n)) {
    const { card } = await api(`/api/board?boardNumber=${n}`);
    boardCardCache.set(n, card);
  }
  return boardCardCache.get(n);
}

/** Show preview cards for every selected board (1 or 2). */
async function renderPreviews() {
  const box = $('board-preview');
  if (!selectedBoards.length || !roomState) { box.hidden = true; return; }
  const cards = await Promise.all(selectedBoards.map(boardCard));
  // Selection may have changed while fetching.
  if (!selectedBoards.length) { box.hidden = true; return; }
  $('preview-title').textContent =
    `Selected: ${selectedBoards.map((n) => `Board № ${n}`).join('  +  ')}`;
  $('preview-card').innerHTML = selectedBoards.map((n, i) => {
    let html = LETTERS.map((l) => `<div class="card-col-head col-${l.toLowerCase()}">${l}</div>`).join('');
    cards[i].forEach((row) => row.forEach((v) => {
      html += v === 0
        ? '<button type="button" class="card-cell free" disabled>FREE</button>'
        : `<button type="button" class="card-cell" disabled>${v}</button>`;
    }));
    return `<div class="preview-one"><div class="preview-one-title">Board № ${n}</div><div class="my-card preview-card">${html}</div></div>`;
  }).join('');
  $('board-confirm').textContent = confirmLabel(roomState);
  box.hidden = false;
}

/** Tap a board number: select it (first stays selected), tap again to unselect. */
function toggleBoard(n) {
  if (!roomState) return;
  if (!Number.isInteger(n) || n < 1 || n > (roomState.boardCount || 600)) {
    toast('Board number must be from 1 to 600.');
    return;
  }
  if ((roomState.you.boardNumbers || []).includes(n)) {
    toast(`Board № ${n} is already yours.`);
    return;
  }
  if (relevantTakenBoards(roomState).includes(n)) {
    toast(`Board № ${n} is already taken. Please choose another board.`);
    return;
  }
  const idx = selectedBoards.indexOf(n);
  if (idx >= 0) {
    selectedBoards.splice(idx, 1);
  } else if (selectedBoards.length >= maxSelectable(roomState)) {
    toast(`You can choose ${roomState.maxBoards || 2} boards. Tap a selected board to unselect it first.`);
    return;
  } else {
    selectedBoards.push(n);
  }
  pickerTakenKey = ''; // re-render grid highlights/badges
  renderBoardPicker(roomState);
  renderPreviews().catch((e) => toast(e.message));
  // Big sticky Confirm button above the bottom nav: no scrolling needed.
  renderActionBar(roomState);
}

$('board-jump').addEventListener('click', () => toggleBoard(Number($('board-search').value)));
$('board-search').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') toggleBoard(Number($('board-search').value));
});
$('board-random').addEventListener('click', () => {
  if (!roomState) return;
  const taken = new Set([...relevantTakenBoards(roomState), ...selectedBoards,
    ...(roomState.you.boardNumbers || [])]);
  const free = [];
  for (let n = 1; n <= (roomState.boardCount || 600); n++) if (!taken.has(n)) free.push(n);
  if (!free.length) { toast('All boards are taken!'); return; }
  toggleBoard(free[Math.floor(Math.random() * free.length)]);
});

async function confirmSelectedBoards() {
  if (!selectedBoards.length || confirmInFlight) return;
  confirmInFlight = true;
  $('board-confirm').disabled = true;
  $('action-confirm').disabled = true;
  const chosen = selectedBoards.slice();
  const chosenMode = pickerMode;
  try {
    // Atomic: both boards are taken+charged together, or neither.
    const { state } = await api('/api/choose-boards', {
      ...me(), roomId: currentRoomId, boardNumbers: chosen,
      ...(chosenMode ? { mode: chosenMode } : {}),
    });
    selectedBoards = [];
    pickerMode = null;
    pickerTakenKey = '';
    $('board-preview').hidden = true;
    renderRoom(state);
    toast(
      `Board${state.you.boardNumbers.length > 1 ? 's' : ''} ` +
      `${state.you.boardNumbers.map((n) => `№ ${n}`).join(' + ')} ` +
      `${state.you.boardNumbers.length > 1 ? 'are' : 'is'} yours. Good luck! 🍀`
    );
  } catch (e) {
    toast(e.message);
    // One may have been taken first: refresh so the grid is truthful
    // (the stale selection is dropped, the other stays selected).
    try {
      const state = await api(
        `/api/room?roomId=${encodeURIComponent(currentRoomId)}&playerId=${encodeURIComponent(playerId)}`
      );
      pickerTakenKey = '';
      renderRoom(state);
    } catch (_) { /* keep current view */ }
  } finally {
    confirmInFlight = false;
    $('board-confirm').disabled = false;
    $('action-confirm').disabled = false;
    if (roomState) renderActionBar(roomState);
  }
}
$('board-confirm').addEventListener('click', confirmSelectedBoards);
$('action-confirm').addEventListener('click', confirmSelectedBoards);

/**
 * Sticky choosing action bar, fixed above the bottom nav so the next
 * step is always visible on a phone without scrolling:
 *   tap numbers -> big Confirm -> big Add second board / Ready.
 */
function renderActionBar(state) {
  const bar = $('action-bar');
  const hide = () => {
    bar.hidden = true;
    document.body.classList.remove('action-open');
  };
  if (!state || (!state.you.inGame && !state.you.inWaiting)) return hide();
  const count = (state.you.boardNumbers || []).length;
  const max = state.maxBoards || 2;
  const boardsLabel = `Boards: ${count} of ${max}`;
  const pickerOpen = state.you.needsBoard || (pickerMode && state.you.canChooseBoards);
  const readyKey =
    `${state.gameId}:${state.you.inWaiting ? 'next' : 'now'}:${(state.you.boardNumbers || []).join(',')}`;

  $('action-confirm').hidden = true;
  $('action-add').hidden = true;
  $('action-ready').hidden = true;
  $('action-cancel').hidden = true;

  if (selectedBoards.length && pickerOpen) {
    $('action-text').textContent =
      `Selected ${selectedBoards.map((n) => `№ ${n}`).join(' + ')} · ${boardsLabel}` +
      (selectedBoards.length < maxSelectable(state) && pickerMode !== 'change'
        ? ' — tap one more, or Confirm' : '');
    $('action-confirm').textContent = confirmLabel(state);
    $('action-confirm').hidden = false;
    $('action-cancel').hidden = false;
  } else if (pickerMode && state.you.canChooseBoards) {
    $('action-text').textContent =
      (pickerMode === 'add' ? '👇 Tap a number for your SECOND board' : '👇 Tap a new board number') +
      ` · ${boardsLabel}`;
    $('action-cancel').hidden = false;
  } else if (state.you.needsBoard) {
    $('action-text').textContent =
      `👇 Tap 1 or 2 board numbers above, then Confirm · ${boardsLabel}`;
  } else if (state.you.canChooseBoards && count === 1 && state.you.canAddBoard &&
             readyDismissedKey !== readyKey) {
    $('action-text').textContent =
      `Board № ${state.you.boardNumbers[0]} ✓ · ${boardsLabel} — add one more?`;
    $('action-add').textContent = `➕ Add second board (+${state.stake} pts)`;
    $('action-add').hidden = false;
    $('action-ready').hidden = false;
  } else if (state.you.canChooseBoards && count >= max) {
    $('action-text').textContent = `${boardsLabel} ✓ Ready — good luck! 🍀`;
  } else {
    return hide();
  }
  bar.hidden = false;
  document.body.classList.add('action-open');
}

function openPicker(mode) {
  pickerMode = mode;
  selectedBoards = [];
  pickerTakenKey = '';
  $('board-preview').hidden = true;
  if (roomState) renderRoom(roomState);
  $('board-picker').scrollIntoView({ block: 'start' });
}
function cancelPicker() {
  pickerMode = null;
  selectedBoards = [];
  pickerTakenKey = '';
  $('board-preview').hidden = true;
  if (roomState) renderRoom(roomState);
}
$('action-add').addEventListener('click', () => openPicker('add'));
$('action-cancel').addEventListener('click', cancelPicker);
$('action-ready').addEventListener('click', () => {
  if (!roomState) return;
  readyDismissedKey =
    `${roomState.gameId}:${roomState.you.inWaiting ? 'next' : 'now'}:${(roomState.you.boardNumbers || []).join(',')}`;
  renderActionBar(roomState);
  toast('Ready ✓ Waiting for the game to start.');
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
    // Switching to Automatic mid-game marks called numbers at once
    // and claims immediately if a line is already complete.
    if (mode === 'automatic') automaticPlay(roomState);
  }
}
$('add-board-btn').addEventListener('click', () => openPicker('add'));
$('change-board-btn').addEventListener('click', () => openPicker('change'));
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

// Voice language: Amharic calls by default, tap to switch EN/አማ.
// The winning "Bingo!" stays in English in both voices.
function renderVoiceToggle() {
  $('voice-toggle').textContent = voiceLang === 'am' ? '🗣 አማ' : '🗣 EN';
  $('voice-toggle').classList.add('on');
  $('voice-toggle').title = voiceLang === 'am'
    ? 'Voice: Amharic — tap for English' : 'Voice: English — tap for Amharic';
}
$('voice-toggle').addEventListener('click', () => {
  voiceLang = voiceLang === 'am' ? 'en' : 'am';
  localStorage.setItem('gb_voice_lang', voiceLang);
  renderVoiceToggle();
  unlockAudio(); // preload the newly chosen sprite
  toast(voiceLang === 'am' ? '🗣 የድምፅ ቋንቋ: አማርኛ' : '🗣 Voice language: English');
});
renderVoiceToggle();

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
  $('action-bar').hidden = true;
  $('winner-overlay').hidden = true;
  winnerOverlayKey = null;
  clearInterval(winnerTimer);
  winnerTimer = null;
  document.body.classList.remove(
    'in-room', 'picker-open', 'action-open',
    'phase-waiting', 'phase-countdown', 'phase-playing', 'phase-finished'
  );
  delete document.body.dataset.phase;
  selectedBoards = [];
  pickerMode = null;
  pickerTakenKey = '';
  $('room').hidden = true;
  $('lobby').hidden = false;
  loadLobby().catch((e) => toast(e.message));
});

setMode('manual');
loadLobby().catch((e) => toast(`Could not load: ${e.message}`));
