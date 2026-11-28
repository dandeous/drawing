(() => {
'use strict';

/* =====================================================================
   Doodle Dash - drawing & guessing game on Supabase Realtime (Broadcast + Presence)

   Roles
   - Host client  : runs the clock, turn order and scores (authoritative state).
   - Drawer client: secretly picks the word, checks guesses, awards points.
   - Everyone else: guesses in the chat.
   No database tables are needed; everything travels over a Realtime channel.
   ===================================================================== */

const CFG = window.APP_CONFIG || {};
const W = 800, H = 600;
const MAX_PLAYERS = 40;
const REVEAL_MS = 7000;
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const clamp = (n, a, b) => Math.max(a, Math.min(b, n));

const lsGet = (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch (e) {} };
const lsDel = (k) => { try { localStorage.removeItem(k); } catch (e) {} };
const ssGet = (k) => { try { return sessionStorage.getItem(k); } catch (e) { return null; } };
const ssSet = (k, v) => { try { sessionStorage.setItem(k, v); } catch (e) {} };

let myId = ssGet('dg_pid');
if (!myId) {
  myId = 'p' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
  ssSet('dg_pid', myId);
}

const S = {
  me: { id: myId, name: lsGet('dg_name') || '' },
  sb: null, ch: null, code: '', isHost: false,
  players: [],            // from presence
  G: null,                // public game state (from host)
  offset: 0,              // hostClock - myClock
  turn: null,             // drawer-only secret turn data
  hint: null,             // {turnId, pattern}
  revealWord: null,       // {turnId, word}
  guessedMe: null,        // points if I guessed this turn
  synced: false, hostGone: false, needCanvas: false,
  lastChat: 0,
};
let HS = null;            // host authoritative state
let turnTimer = null, revealTimer = null, stateTimer = null, drawerTimer = null, hostGoneTimer = null;

/* =====================================================================
   Pixel avatars: a unique little 8x8 face generated from a name / id
   ===================================================================== */
const AV_COLOURS = ['#ff4fa3','#29d3ff','#ffd93d','#3ddc84','#ff8a3d','#8a5cff','#ff6b6b','#4dd0e1','#b2f05a','#f78fb3'];
function hashStr(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
function avatar(key) {
  let seed = hashStr(String(key));
  const rnd = () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const skin = AV_COLOURS[Math.floor(rnd() * AV_COLOURS.length)];
  let hair = AV_COLOURS[Math.floor(rnd() * AV_COLOURS.length)];
  if (hair === skin) hair = '#1b1147';
  const ink = '#1b1147';
  let r = '';
  const px = (x, y, c) => { r += `<rect x="${x}" y="${y}" width="1" height="1" fill="${c}"/>`; };
  const mirror = (x, y, c) => { px(x, y, c); px(7 - x, y, c); };
  for (let y = 2; y <= 7; y++) for (let x = 1; x <= 3; x++) mirror(x, y, skin);   // face
  for (let x = 1; x <= 3; x++) mirror(x, 1, skin);
  const style = Math.floor(rnd() * 4);                                              // hair / hat
  for (let x = 1; x <= 3; x++) mirror(x, 1, hair);
  if (style >= 1) for (let x = 2; x <= 3; x++) mirror(x, 0, hair);
  if (style === 2) { mirror(0, 2, hair); mirror(0, 3, hair); }
  if (style === 3) { mirror(0, 1, hair); mirror(1, 0, hair); }
  mirror(2, 4, ink);                                                                // eyes
  const mouth = Math.floor(rnd() * 3);
  if (mouth === 0) { px(3, 6, ink); px(4, 6, ink); }
  else if (mouth === 1) { px(2, 6, ink); px(3, 6, '#fff'); px(4, 6, '#fff'); px(5, 6, ink); }
  else { px(3, 6, ink); px(4, 6, ink); px(2, 5, ink); px(5, 5, ink); }
  if (rnd() < 0.35) { mirror(1, 5, '#ff9fb8'); }                                    // blush
  return `<svg class="av" viewBox="0 0 8 8" shape-rendering="crispEdges" width="32" height="32" aria-hidden="true">${r}</svg>`;
}

/* =====================================================================
   Guess matching (lenient)
   ===================================================================== */
function norm(s) {
  return String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' and ').replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
}
function compact(s) { return norm(s).replace(/^(a|an|the) /, '').replace(/ /g, ''); }
function lev(a, b) {
  const al = a.length, bl = b.length;
  if (!al) return bl; if (!bl) return al;
  const d = [];
  for (let i = 0; i <= al; i++) d[i] = [i];
  for (let j = 1; j <= bl; j++) d[0][j] = j;
  for (let i = 1; i <= al; i++) {
    for (let j = 1; j <= bl; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[al][bl];
}
// returns 'yes' | 'close' | 'no'
function judge(guess, terms) {
  const g = compact(guess);
  if (g.length < 2) return 'no';
  let close = false;
  for (const term of terms) {
    const t = compact(term);
    if (!t) continue;
    const forms = new Set([t, t + 's', t + 'es']);
    if (t.endsWith('y')) forms.add(t.slice(0, -1) + 'ies');
    if (t.endsWith('s')) forms.add(t.slice(0, -1));
    const tol = t.length <= 4 ? 0 : t.length <= 8 ? 1 : 2;
    for (const f of forms) {
      if (g === f) return 'yes';
      const d = lev(g, f);
      if (d <= tol && g[0] === f[0]) return 'yes';   // typo, same first letter
      if (d <= tol + 1 && g.length >= 4) close = true;
    }
  }
  return close ? 'close' : 'no';
}
function makePattern(word) {
  return word.split('').map(ch => /[a-z0-9]/i.test(ch) ? '_' : ch).join(' ');
}

/* =====================================================================
   Canvas + drawing tools
   ===================================================================== */
const cv = $('#board');
const ctx = cv.getContext('2d', { willReadFrequently: true });
const D = { tool: 'brush', color: '#000000', size: 8 };
let stroke = null;

const PALETTE = ['#000000','#555555','#9e9e9e','#ffffff','#e53935','#ff7043','#ff9800','#ffd600','#cddc39','#43a047','#1b5e20','#26c6da','#1e88e5','#0d2a8a','#7e57c2','#ec407a','#8d5524','#f1c27d'];

function clearCanvas() { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H); }
clearCanvas();

function drawPoly(c, w, p) {
  ctx.strokeStyle = c; ctx.fillStyle = c; ctx.lineWidth = w;
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  if (p.length < 4) { ctx.beginPath(); ctx.arc(p[0], p[1], w / 2, 0, Math.PI * 2); ctx.fill(); return; }
  ctx.beginPath(); ctx.moveTo(p[0], p[1]);
  for (let i = 2; i < p.length; i += 2) ctx.lineTo(p[i], p[i + 1]);
  ctx.stroke();
}

function hexToRgb(hex) {
  const h = hex.replace('#', '');
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

function floodFill(sx, sy, hex) {
  sx = Math.floor(sx); sy = Math.floor(sy);
  if (sx < 0 || sy < 0 || sx >= W || sy >= H) return;
  const img = ctx.getImageData(0, 0, W, H), d = img.data;
  const [fr, fg, fb] = hexToRgb(hex);
  const si = (sy * W + sx) * 4;
  const tr = d[si], tg = d[si + 1], tb = d[si + 2];
  if (Math.abs(tr - fr) < 3 && Math.abs(tg - fg) < 3 && Math.abs(tb - fb) < 3) return;
  const tol = 70;
  const match = (i) => Math.abs(d[i] - tr) <= tol && Math.abs(d[i + 1] - tg) <= tol && Math.abs(d[i + 2] - tb) <= tol;
  const visited = new Uint8Array(W * H);
  const stack = [sx, sy];
  while (stack.length) {
    const y = stack.pop(); let x = stack.pop();
    let i = y * W + x;
    while (x >= 0 && !visited[i] && match(i * 4)) { x--; i--; }
    x++; i++;
    let up = false, down = false;
    while (x < W && !visited[i] && match(i * 4)) {
      visited[i] = 1;
      const k = i * 4; d[k] = fr; d[k + 1] = fg; d[k + 2] = fb; d[k + 3] = 255;
      if (y > 0) {
        const m = !visited[i - W] && match((i - W) * 4);
        if (m && !up) { stack.push(x, y - 1); up = true; } else if (!m) up = false;
      }
      if (y < H - 1) {
        const m = !visited[i + W] && match((i + W) * 4);
        if (m && !down) { stack.push(x, y + 1); down = true; } else if (!m) down = false;
      }
      x++; i++;
    }
  }
  ctx.putImageData(img, 0, 0);
}

function ptr(e) {
  const r = cv.getBoundingClientRect();
  return [Math.round((e.clientX - r.left) * W / r.width * 10) / 10, Math.round((e.clientY - r.top) * H / r.height * 10) / 10];
}
function flushStroke() {
  if (!stroke || !stroke.dirty) return;
  send('stroke', { turnId: S.G.turnId, from: myId, c: stroke.c, w: stroke.w, p: stroke.buf });
  stroke.buf = [stroke.last[0], stroke.last[1]];
  stroke.dirty = false;
}
function endStroke() {
  if (!stroke) return;
  flushStroke(); clearInterval(stroke.timer); stroke = null;
}
cv.addEventListener('pointerdown', (e) => {
  if (!canDraw()) return;
  e.preventDefault();
  const [x, y] = ptr(e);
  if (D.tool === 'fill') {
    floodFill(x, y, D.color);
    send('fill', { turnId: S.G.turnId, from: myId, x, y, c: D.color });
    return;
  }
  try { cv.setPointerCapture(e.pointerId); } catch (err) {}
  const c = D.tool === 'eraser' ? '#ffffff' : D.color;
  stroke = { c, w: D.size, buf: [x, y], last: [x, y], dirty: true, timer: setInterval(flushStroke, 100) };
  drawPoly(c, D.size, [x, y]);
});
cv.addEventListener('pointermove', (e) => {
  if (!stroke) return;
  const [x, y] = ptr(e);
  if (x === stroke.last[0] && y === stroke.last[1]) return;
  drawPoly(stroke.c, stroke.w, [stroke.last[0], stroke.last[1], x, y]);
  stroke.buf.push(x, y); stroke.last = [x, y]; stroke.dirty = true;
});
['pointerup', 'pointercancel', 'lostpointercapture'].forEach(ev => cv.addEventListener(ev, endStroke));

function buildTools() {
  const pal = $('#palette');
  PALETTE.forEach(c => {
    const b = document.createElement('button');
    b.className = 'swatch'; b.style.background = c; b.title = c; b.type = 'button';
    b.addEventListener('click', () => { setColor(c); if (D.tool === 'eraser') setTool('brush'); });
    pal.appendChild(b);
  });
  $('#customColor').addEventListener('input', (e) => { setColor(e.target.value); if (D.tool === 'eraser') setTool('brush'); });
  document.querySelectorAll('.tool').forEach(b => b.addEventListener('click', () => setTool(b.dataset.tool)));
  $('#size').addEventListener('input', (e) => { D.size = +e.target.value; updateSizePreview(); });
  $('#btn-clear').addEventListener('click', () => {
    if (!canDraw()) return;
    clearCanvas(); send('clear', { turnId: S.G.turnId, from: myId });
  });
  $('#btn-swap').addEventListener('click', () => {
    if (!canDraw() || !S.turn || S.turn.swaps >= 2 || S.turn.correct.size > 0) return;
    pickWord(true); renderAll();
  });
  setColor('#000000'); updateSizePreview();
}
function setColor(c) {
  D.color = c;
  document.querySelectorAll('.swatch').forEach(b => b.classList.toggle('active', b.title.toLowerCase() === c.toLowerCase()));
  updateSizePreview();
}
function setTool(t) {
  D.tool = t;
  document.querySelectorAll('.tool').forEach(b => b.classList.toggle('active', b.dataset.tool === t));
  updateSizePreview();
}
function updateSizePreview() {
  const s = Math.min(D.size, 60);
  const col = D.tool === 'eraser' ? '#ffffff' : D.color;
  $('#sizeprev').innerHTML = `<i style="width:${s}px;height:${s}px;background:${col};box-shadow:0 0 0 1px #bbb"></i>`;
}

/* =====================================================================
   Networking
   ===================================================================== */
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
function makeCode() { let s = ''; for (let i = 0; i < 4; i++) s += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]; return s; }

function send(event, payload) {
  if (!S.ch) return;
  try { S.ch.send({ type: 'broadcast', event, payload }); } catch (e) {}
}

function getClient() {
  if (S.sb) return S.sb;
  if (!window.supabase || !CFG.SUPABASE_URL || CFG.SUPABASE_URL.includes('YOUR-PROJECT') || CFG.SUPABASE_ANON_KEY.includes('YOUR-ANON')) {
    throw new Error('Add your Supabase URL and anon key to config.js first.');
  }
  S.sb = window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY, { realtime: { params: { eventsPerSecond: 30 } } });
  return S.sb;
}

const HANDLERS = {
  state: onState, hello: () => { if (S.isHost) scheduleState(); },
  hint: (p) => { S.hint = { turnId: p.turnId, pattern: p.pattern }; renderTop(); },
  stroke: (p) => { if (p.from === myId || !S.G || p.turnId !== S.G.turnId) return; drawPoly(p.c, p.w, p.p); },
  fill: (p) => { if (p.from === myId || !S.G || p.turnId !== S.G.turnId) return; floodFill(p.x, p.y, p.c); },
  clear: (p) => { if (p.from === myId || !S.G || p.turnId !== S.G.turnId) return; clearCanvas(); },
  guess: onGuess, chat: (p) => addChat('msg', p.name, p.text),
  correct: onCorrect,
  close: (p) => { if (p.to === myId) addChat('sys', '🔥 So close! Check your spelling.'); },
  answer: onAnswer, 'need-canvas': onNeedCanvas, canvas: onCanvas,
};

async function joinRoom(code, asHost, snap) {
  let sb;
  try { sb = getClient(); } catch (e) { homeMsg(e.message); return; }
  S.code = code; S.isHost = asHost; S.synced = false; S.G = null; S.turn = null; S.hint = null;
  S.revealWord = null; S.guessedMe = null; S.hostGone = false; S.players = [];
  clearCanvas();
  $('#chat').innerHTML = '';
  if (asHost) initHost(snap);
  $('#roomcode').textContent = code;
  $('#screen-home').classList.add('hidden');
  $('#screen-game').classList.remove('hidden');
  $('#btn-copy').classList.toggle('hidden', false);

  const ch = sb.channel('dg-' + code, { config: { broadcast: { self: true }, presence: { key: myId } } });
  S.ch = ch;
  ch.on('presence', { event: 'sync' }, onPresence);
  Object.keys(HANDLERS).forEach(ev => ch.on('broadcast', { event: ev }, ({ payload }) => { try { HANDLERS[ev](payload || {}); } catch (e) { console.error(ev, e); } }));
  ch.subscribe(async (status) => {
    if (status === 'SUBSCRIBED') {
      S.joinedAt = Date.now();
      await ch.track({ id: myId, name: S.me.name, isHost: asHost, joinedAt: S.joinedAt });
      if (asHost) {
        broadcastState();
        if (snap && (HS.phase === 'reveal')) revealTimer = setTimeout(nextTurn, 5000);
      } else {
        send('hello', { id: myId });
        setTimeout(() => checkJoined(0), 4000);
      }
    } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
      leaveRoom('Could not connect to the game server. Check your Supabase settings and try again.');
    }
  });
}

function checkJoined(attempt) {
  if (S.G || !S.ch || S.isHost) return;
  const hostHere = S.players.some(p => p.isHost);
  if (!hostHere) return leaveRoom('Room not found, or the host is not online.');
  if (attempt >= 2) return leaveRoom('Could not get the game state from the host. Try again.');
  send('hello', { id: myId });
  setTimeout(() => checkJoined(attempt + 1), 3000);
}

function leaveRoom(msg) {
  try { if (S.ch) { S.ch.untrack(); S.sb.removeChannel(S.ch); } } catch (e) {}
  S.ch = null; S.G = null; HS = null;
  [turnTimer, revealTimer, stateTimer, drawerTimer, hostGoneTimer].forEach(clearTimeout);
  endStroke();
  $('#screen-game').classList.add('hidden');
  $('#screen-home').classList.remove('hidden');
  homeMsg(msg || '');
  initHome();
}

function onPresence() {
  const st = S.ch.presenceState();
  const list = [];
  Object.values(st).forEach(arr => { const m = arr[arr.length - 1]; if (m && m.id) list.push(m); });
  list.sort((a, b) => (a.joinedAt - b.joinedAt) || (a.id < b.id ? -1 : 1));
  S.players = list;

  if (!S.synced) {
    S.synced = true;
    if (S.isHost) {
      const other = list.find(p => p.isHost && p.id !== myId);
      if (other && !HS.resumed) {            // room code collision: pick another code
        try { S.ch.untrack(); S.sb.removeChannel(S.ch); } catch (e) {}
        S.ch = null;
        return joinRoom(makeCode(), true, null);
      }
    } else {
      const others = list.filter(p => p.id !== myId);
      if (others.length >= MAX_PLAYERS) return leaveRoom('This room is full (40 players).');
      let name = S.me.name, n = 2;
      const taken = (nm) => others.some(p => p.name.toLowerCase() === nm.toLowerCase() && p.joinedAt <= S.joinedAt);
      while (taken(name)) name = S.me.name + ' ' + (n++);
      if (name !== S.me.name) {
        S.me.name = name;
        S.ch.track({ id: myId, name, isHost: false, joinedAt: S.joinedAt });
      }
    }
  }

  if (S.isHost) {
    hostTouchPlayers();
    if (HS.phase === 'drawing' && !isPresent(HS.drawerId)) {
      clearTimeout(drawerTimer);
      drawerTimer = setTimeout(() => { if (HS && HS.phase === 'drawing' && !isPresent(HS.drawerId)) endTurn('left'); }, 6000);
    }
    scheduleState();
  } else {
    const hostHere = list.some(p => p.isHost);
    if (hostHere) { clearTimeout(hostGoneTimer); hostGoneTimer = null; if (S.hostGone) { S.hostGone = false; } }
    else if (!hostGoneTimer && S.G) hostGoneTimer = setTimeout(() => { S.hostGone = true; hostGoneTimer = null; renderAll(); }, 8000);
  }
  renderAll();
}

const isPresent = (id) => S.players.some(p => p.id === id);

/* =====================================================================
   Host: authoritative game flow
   ===================================================================== */
function initHost(snap) {
  if (snap) {
    HS = snap;
    const old = HS.hostId;
    if (old !== myId) {
      const swap = (o) => { if (o && old in o) { o[myId] = o[old]; delete o[old]; } };
      swap(HS.scores); swap(HS.names);
      HS.queue = HS.queue.map(i => i === old ? myId : i);
      HS.correct = HS.correct.map(i => i === old ? myId : i);
      if (HS.drawerId === old) HS.drawerId = myId;
      HS.hostId = myId;
    }
    HS.resumed = true;
    if (HS.phase === 'drawing') { HS.phase = 'reveal'; HS.lastWord = null; HS.lastReason = 'resumed'; HS.revealEndsAt = Date.now() + 5000; }
  } else {
    HS = {
      phase: 'lobby', roundNo: 0, totalRounds: 2, turnId: 0, drawerId: null,
      startAt: 0, endsAt: 0, duration: 60, revealEndsAt: 0,
      names: {}, scores: {}, correct: [], used: [],
      settings: { hostPlays: true, guestsSee: true },
      lastWord: null, lastDrawerPts: 0, lastReason: '', guessersCount: 0,
      hostId: myId, queue: [], now: 0,
    };
  }
  lsSet('dg_host_active', S.code);
}

function broadcastState() {
  if (!HS) return;
  clearTimeout(stateTimer);
  HS.now = Date.now();
  lsSet('dg_host_' + S.code, JSON.stringify(HS));
  lsSet('dg_host_active', S.code);
  send('state', HS);
}
function scheduleState() { clearTimeout(stateTimer); stateTimer = setTimeout(broadcastState, 300); }

const eligiblePresent = () => S.players.filter(p => p.id !== HS.hostId || HS.settings.hostPlays);
function hostTouchPlayers() {
  S.players.forEach(p => {
    HS.names[p.id] = p.name;
    if (p.id === HS.hostId && !HS.settings.hostPlays && HS.phase !== 'lobby') return;
    if (!(p.id in HS.scores)) HS.scores[p.id] = 0;
  });
}
function buildQueue() { HS.queue = eligiblePresent().map(p => p.id); }

function hostStart() {
  const rounds = clamp(parseInt($('#set-rounds').value, 10) || 1, 1, 10);
  const secs = clamp(parseInt($('#set-time').value, 10) || 60, 20, 180);
  HS.totalRounds = rounds; HS.duration = secs;
  HS.settings.hostPlays = $('#set-hostplays').checked;
  HS.settings.guestsSee = $('#set-guestsee').checked;
  if (eligiblePresent().length < 2) { toast('You need at least 2 players to start.'); return; }
  HS.scores = {}; HS.names = {};
  S.players.forEach(p => { HS.names[p.id] = p.name; if (p.id !== HS.hostId || HS.settings.hostPlays) HS.scores[p.id] = 0; });
  HS.roundNo = 1; HS.used = []; HS.turnId = 0;
  buildQueue();
  nextTurn();
}

function nextTurn() {
  if (!HS) return;
  clearTimeout(turnTimer); clearTimeout(revealTimer);
  for (;;) {
    while (HS.queue.length && !isPresent(HS.queue[0])) HS.queue.shift();
    if (HS.queue.length) break;
    if (HS.roundNo >= HS.totalRounds) return endGame();
    HS.roundNo++; buildQueue();
    if (!HS.queue.length) return endGame();
  }
  const drawer = HS.queue.shift();
  const guessers = eligiblePresent().filter(p => p.id !== drawer);
  if (!guessers.length) return endGame();
  hostTouchPlayers();
  HS.turnId++; HS.phase = 'drawing'; HS.drawerId = drawer; HS.guessersCount = guessers.length;
  const now = Date.now();
  HS.startAt = now; HS.endsAt = now + HS.duration * 1000;
  HS.correct = []; HS.lastWord = null; HS.lastDrawerPts = 0; HS.lastReason = '';
  broadcastState();
  turnTimer = setTimeout(() => endTurn('time'), HS.duration * 1000 + 300);
}

function endTurn(reason) {
  if (!HS || HS.phase !== 'drawing') return;
  clearTimeout(turnTimer); clearTimeout(drawerTimer);
  // Drawer scores a 500 base plus 100 for every player who guessed it correctly
  const pts = reason === 'left' ? 0 : 500 + 100 * HS.correct.length;
  HS.scores[HS.drawerId] = (HS.scores[HS.drawerId] || 0) + pts;
  HS.lastDrawerPts = pts; HS.lastReason = reason; HS.phase = 'reveal';
  HS.revealEndsAt = Date.now() + REVEAL_MS;
  broadcastState();
  revealTimer = setTimeout(nextTurn, REVEAL_MS);
}

function endGame() {
  if (!HS) return;
  clearTimeout(turnTimer); clearTimeout(revealTimer);
  HS.phase = 'end'; HS.drawerId = null;
  broadcastState();
}

function hostCorrect(p) {
  if (!HS || HS.phase !== 'drawing' || p.turnId !== HS.turnId) return;
  if (p.id === HS.drawerId || HS.correct.includes(p.id)) return;
  HS.correct.push(p.id);
  HS.scores[p.id] = (HS.scores[p.id] || 0) + clamp(Math.round(p.points), 0, 1000);
  broadcastState();
  if (HS.correct.length >= HS.guessersCount) endTurn('all');
}

/* =====================================================================
   Client: reacting to state
   ===================================================================== */
function onState(p) {
  const prev = S.G;
  S.G = p;
  S.offset = p.now - Date.now();
  const newTurn = p.phase === 'drawing' && (!prev || prev.turnId !== p.turnId);

  if (newTurn) {
    clearCanvas(); endStroke();
    S.guessedMe = null; S.revealWord = null; S.turn = null;
    if (!S.hint || S.hint.turnId !== p.turnId) S.hint = null;
    addChat('sys', `${nameOf(p.drawerId)} is drawing!`);
    if (p.drawerId === myId) pickWord(false);
    else if (!prev || (Date.now() + S.offset - p.startAt) > 1500) { S.needCanvas = true; send('need-canvas', { turnId: p.turnId }); }
  }
  if (p.phase === 'lobby' && prev && prev.phase !== 'lobby') { clearCanvas(); S.hint = null; S.revealWord = null; }
  if (p.phase === 'end' && prev && prev.phase !== 'end') addChat('sys', '🏁 Game over!');
  if (p.phase === 'reveal' && prev && prev.phase === 'drawing' && S.turn && S.turn.turnId === p.turnId && !S.turn.answered) {
    S.turn.answered = true;
    send('answer', { turnId: p.turnId, word: S.turn.display, idx: S.turn.idx });
  }
  renderAll();
}

function pickWord(swap) {
  const used = new Set(S.G.used || []);
  const tried = swap && S.turn ? S.turn.tried : new Set();
  let pool = [];
  WORDS.forEach((w, i) => { if (!used.has(i) && !tried.has(i)) pool.push(i); });
  if (!pool.length) WORDS.forEach((w, i) => { if (!tried.has(i)) pool.push(i); });
  if (!pool.length) { tried.clear(); WORDS.forEach((w, i) => pool.push(i)); }
  const idx = pool[Math.floor(Math.random() * pool.length)];
  tried.add(idx);
  const parts = WORDS[idx].split('|').map(s => s.trim()).filter(Boolean);
  S.turn = {
    turnId: S.G.turnId, idx, display: parts[0], entry: parts,
    correct: swap && S.turn ? S.turn.correct : new Set(),
    swaps: swap && S.turn ? S.turn.swaps + 1 : 0, tried, answered: false, lastCanvasReply: 0,
  };
  const pattern = makePattern(parts[0]);
  S.hint = { turnId: S.G.turnId, pattern };
  send('hint', { turnId: S.G.turnId, pattern });
}

function onGuess(p) {
  const G = S.G;
  if (!G || G.phase !== 'drawing' || G.drawerId !== myId || !S.turn || p.turnId !== G.turnId) return;
  if (p.from === G.drawerId) return;
  if (p.from === G.hostId && !G.settings.hostPlays) return;
  const text = String(p.text || '').slice(0, 60);
  const res = judge(text, S.turn.entry);
  if (S.turn.correct.has(p.from)) {
    if (res === 'yes') return;                       // never leak the answer
    send('chat', { name: p.name, text });
    return;
  }
  if (res === 'yes') {
    const elapsed = clamp((Number(p.sentAt) || (Date.now() + S.offset)) - G.startAt, 0, G.duration * 1000);
    const points = Math.max(0, Math.round(1000 * (1 - elapsed / (G.duration * 1000))));
    S.turn.correct.add(p.from);
    send('correct', { turnId: G.turnId, id: p.from, name: p.name, points });
  } else {
    send('chat', { name: p.name, text });
    if (res === 'close') send('close', { to: p.from });
  }
}

function onCorrect(p) {
  if (!S.G || p.turnId !== S.G.turnId) return;
  addChat('good', '', `✅ ${p.name} guessed correctly!`);
  if (p.id === myId) S.guessedMe = p.points;
  if (S.isHost) hostCorrect(p);
  renderAll();
}

function onAnswer(p) {
  if (!S.G || p.turnId !== S.G.turnId) return;
  S.revealWord = { turnId: p.turnId, word: p.word };
  addChat('sys', `The word was “${p.word}”`);
  if (S.isHost && HS && HS.turnId === p.turnId && HS.lastWord == null) {
    HS.lastWord = p.word;
    if (typeof p.idx === 'number' && !HS.used.includes(p.idx)) HS.used.push(p.idx);
    broadcastState();
  }
  renderAll();
}

function onNeedCanvas(p) {
  const G = S.G;
  if (!G || G.drawerId !== myId || !S.turn || p.turnId !== G.turnId) return;
  if (Date.now() - S.turn.lastCanvasReply < 2500) return;
  S.turn.lastCanvasReply = Date.now();
  let img = cv.toDataURL('image/jpeg', 0.55);
  if (img.length > 180000) img = cv.toDataURL('image/jpeg', 0.3);
  send('canvas', { turnId: G.turnId, img, pattern: makePattern(S.turn.display) });
}
function onCanvas(p) {
  if (!S.needCanvas || !S.G || p.turnId !== S.G.turnId || S.G.drawerId === myId) return;
  S.needCanvas = false;
  S.hint = { turnId: p.turnId, pattern: p.pattern };
  const im = new Image();
  im.onload = () => { ctx.drawImage(im, 0, 0, W, H); };
  im.src = p.img;
  renderTop();
}

/* =====================================================================
   Chat
   ===================================================================== */
function addChat(kind, name, text) {
  const box = $('#chat');
  const near = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  const d = document.createElement('div');
  d.className = kind === 'msg' ? 'm' : kind;
  if (kind === 'msg') d.innerHTML = `<b>${esc(name)}:</b> ${esc(text)}`;
  else d.textContent = text;
  box.appendChild(d);
  while (box.children.length > 150) box.removeChild(box.firstChild);
  if (near) box.scrollTop = box.scrollHeight;
}

$('#chatform').addEventListener('submit', (e) => {
  e.preventDefault();
  const inp = $('#chatinput');
  const text = inp.value.trim().slice(0, 60);
  if (!text || inp.disabled || !S.G) return;
  if (Date.now() - S.lastChat < 400) return;
  S.lastChat = Date.now();
  inp.value = '';
  const G = S.G;
  if (G.phase === 'drawing' && !amDrawer() && eligible(myId)) {
    send('guess', { turnId: G.turnId, from: myId, name: S.me.name, text, sentAt: Date.now() + S.offset });
  } else {
    send('chat', { name: S.me.name, text });
  }
});

/* =====================================================================
   Rendering
   ===================================================================== */
const amDrawer = () => !!(S.G && S.G.phase === 'drawing' && S.G.drawerId === myId);
const eligible = (id) => !S.G || id !== S.G.hostId || S.G.settings.hostPlays;
const canDraw = () => amDrawer() && !!S.turn && S.turn.turnId === S.G.turnId;
function nameOf(id) {
  if (S.G && S.G.names && S.G.names[id]) return S.G.names[id];
  const p = S.players.find(x => x.id === id);
  return p ? p.name : 'Someone';
}
function shownWord() {
  const G = S.G; if (!G) return null;
  if (G.lastWord) return G.lastWord;
  if (S.revealWord && S.revealWord.turnId === G.turnId) return S.revealWord.word;
  return null;
}

function renderTop() {
  const G = S.G, h = $('#hint');
  if (!G) { h.textContent = ''; $('#roundinfo').textContent = ''; return; }
  $('#roundinfo').textContent = G.phase === 'lobby' ? '' : `Round ${Math.max(1, G.roundNo)}/${G.totalRounds}`;
  if (G.phase === 'drawing') {
    if (amDrawer()) h.textContent = S.turn ? S.turn.display.toUpperCase() : '';
    else h.textContent = (S.hint && S.hint.turnId === G.turnId) ? S.hint.pattern : '…';
  } else if (G.phase === 'reveal') {
    const w = shownWord(); h.textContent = w ? w.toUpperCase() : '';
  } else if (G.phase === 'lobby') h.textContent = 'Waiting to start…';
  else h.textContent = '';
}

function renderBanner() {
  const G = S.G, b = $('#banner');
  b.className = 'banner'; b.textContent = '';
  if (!G) return;
  if (S.hostGone && !S.isHost) { b.classList.add('warn'); b.textContent = 'The host has disconnected. Waiting for them to come back…'; return; }
  if (G.phase === 'drawing') {
    if (amDrawer()) {
      b.classList.add('me');
      b.innerHTML = '🎨 Your turn to draw: <span class="word">' + esc(S.turn ? S.turn.display.toUpperCase() : '…') + '</span>';
    } else if (!eligible(myId)) {
      b.textContent = `👀 ${nameOf(G.drawerId)} is drawing. You're hosting.`;
    } else if (S.guessedMe != null) {
      b.classList.add('good'); b.textContent = `✅ You got it! +${S.guessedMe} points. Keep chatting while others guess.`;
    } else {
      b.textContent = `${nameOf(G.drawerId)} is drawing. Type your guess in the chat!`;
    }
  } else if (G.phase === 'reveal') {
    const w = shownWord(), dn = nameOf(G.drawerId);
    let t = w ? `The word was “${w}”.` : (G.lastReason === 'left' ? `${dn} left the game.` : G.lastReason === 'resumed' ? 'Game resumed.' : 'Time’s up!');
    if (G.lastReason !== 'resumed') t += ` ${dn} earned ${G.lastDrawerPts} pts (${G.correct.length}/${G.guessersCount} guessed it).`;
    b.textContent = t;
  }
}

function renderScores() {
  const G = S.G, ol = $('#scores');
  ol.innerHTML = '';
  if (!G) return;
  const ids = new Set(Object.keys(G.scores));
  S.players.forEach(p => { if (p.id !== G.hostId || G.settings.hostPlays) ids.add(p.id); });
  const rows = [...ids].map(id => ({ id, name: nameOf(id), score: G.scores[id] || 0, present: isPresent(id) }));
  rows.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  rows.forEach(r => {
    const li = document.createElement('li');
    if (!r.present) li.classList.add('absent');
    if (G.phase === 'drawing' && G.drawerId === r.id) li.classList.add('drawer');
    if (r.id === myId) li.classList.add('me');
    const marks = (G.phase === 'drawing' && G.drawerId === r.id ? '✏️ ' : '') +
                  (G.phase !== 'lobby' && G.correct.includes(r.id) ? '✅ ' : '') +
                  (r.id === G.hostId ? '⭐ ' : '');
    if (G.phase === 'drawing' && G.correct.includes(r.id)) li.classList.add('guessed');
    li.innerHTML = `<span class="who">${avatar(r.id)}<span class="nm">${marks}${esc(r.name)}</span></span><b>${r.score}</b>`;
    ol.appendChild(li);
  });
}

function renderOverlay() {
  const o = $('#overlay'), G = S.G;
  const mode = !G ? 'connect' : G.phase === 'lobby' ? 'lobby' : G.phase === 'end' ? 'end' : 'none';
  if (mode === 'none') { o.classList.add('hidden'); o.dataset.mode = 'none'; return; }
  o.classList.remove('hidden');
  const key = mode + (S.isHost ? '-h' : '');
  if (mode === 'connect') { o.dataset.mode = key; o.innerHTML = '<div class="ov-card"><h2>Connecting…</h2></div>'; return; }

  if (mode === 'lobby') {
    if (o.dataset.mode !== key) {
      o.dataset.mode = key;
      o.innerHTML = `<div class="ov-card">
        <h2>Lobby</h2>
        <div class="muted">Room code</div>
        <div class="bigcode">${esc(S.code)}</div>
        <div class="muted">Players: <span id="lobbyCount"></span> / ${MAX_PLAYERS}</div>
        <div id="lobbyPlayers" class="chips"></div>
        ${S.isHost ? `
        <div class="settings">
          <label for="set-rounds">Rounds (everyone draws once per round)</label>
          <select id="set-rounds">${[1,2,3,4,5,6].map(n => `<option value="${n}"${n === 2 ? ' selected' : ''}>${n}</option>`).join('')}</select>
          <label for="set-time">Drawing time</label>
          <select id="set-time">${[30,45,60,90,120].map(n => `<option value="${n}"${n === 60 ? ' selected' : ''}>${n} seconds</option>`).join('')}</select>
          <label class="full"><input type="checkbox" id="set-hostplays" checked> I want to play too (draw &amp; guess)</label>
          <label class="full"><input type="checkbox" id="set-guestsee" checked> Players see the drawing on their own screen</label>
        </div>
        <button id="btn-start" class="primary">Start game</button>` : '<p>Waiting for the host to start the game…</p>'}
      </div>`;
      if (S.isHost) $('#btn-start').addEventListener('click', hostStart);
    }
    $('#lobbyCount').textContent = S.players.length;
    $('#lobbyPlayers').innerHTML = S.players.map(p => `<span class="chip">${avatar(p.id)}${p.isHost ? '⭐ ' : ''}${esc(p.name)}</span>`).join('');
    return;
  }

  // end screen
  o.dataset.mode = key;
  const ids = Object.keys(G.scores);
  const rows = ids.map(id => ({ id, name: nameOf(id), score: G.scores[id] || 0 })).sort((a, b) => b.score - a.score);
  const medals = ['🥇', '🥈', '🥉'];
  o.innerHTML = `<div class="ov-card"><h2>🏆 Final scores</h2>
    <div class="podium">${rows.map((r, i) => `<div class="pr${i === 0 ? ' first' : ''}"><span>${medals[i] || (i + 1) + '.'} ${avatar(r.id)} ${esc(r.name)}</span><b>${r.score}</b></div>`).join('')}</div>
    ${S.isHost ? '<button id="btn-again" class="primary">Back to lobby</button>' : '<p class="muted">Waiting for the host…</p>'}</div>`;
  if (S.isHost) $('#btn-again').addEventListener('click', () => { HS.phase = 'lobby'; HS.drawerId = null; HS.correct = []; broadcastState(); });
}

function renderTools() {
  const show = canDraw();
  $('#tools').classList.toggle('hidden', !show);
  cv.classList.toggle('drawable', show);
  if (show && S.turn) {
    const left = 2 - S.turn.swaps;
    const sw = $('#btn-swap');
    sw.disabled = left <= 0 || S.turn.correct.size > 0;
    sw.textContent = `🔄 New word (${Math.max(0, left)} left)`;
  }
}

function renderCover() {
  const G = S.G, c = $('#cover');
  const hide = !!(G && G.phase === 'drawing' && !G.settings.guestsSee && !S.isHost && !amDrawer());
  c.classList.toggle('hidden', !hide);
  c.textContent = hide ? '👀 Watch the host’s screen to see the drawing!' : '';
  cv.style.visibility = hide ? 'hidden' : 'visible';
}

function renderChatInput() {
  const inp = $('#chatinput'), G = S.G;
  let dis = false, ph = 'Type your guess…';
  if (!G) { dis = true; ph = 'Connecting…'; }
  else if (G.phase === 'drawing') {
    if (amDrawer()) { dis = true; ph = 'You’re the artist!'; }
    else if (!eligible(myId)) { dis = true; ph = 'You’re hosting'; }
  } else ph = 'Chat…';
  inp.disabled = dis; inp.placeholder = ph;
}

function renderHostButtons() {
  const G = S.G;
  $('#btn-skip').classList.toggle('hidden', !(S.isHost && G && G.phase === 'drawing'));
  $('#btn-endgame').classList.toggle('hidden', !(S.isHost && G && (G.phase === 'drawing' || G.phase === 'reveal')));
}

function renderAll() {
  renderTop(); renderBanner(); renderScores(); renderOverlay();
  renderTools(); renderCover(); renderChatInput(); renderHostButtons();
}

function tick() {
  const G = S.G, t = $('#timer');
  if (!G) { t.textContent = ''; return; }
  const now = Date.now() + S.offset;
  if (G.phase === 'drawing') {
    const left = Math.max(0, Math.ceil((G.endsAt - now) / 1000));
    t.textContent = left + 's'; t.classList.toggle('low', left <= 10);
  } else if (G.phase === 'reveal') {
    t.textContent = 'Next ' + Math.max(0, Math.ceil((G.revealEndsAt - now) / 1000)) + 's'; t.classList.remove('low');
  } else { t.textContent = ''; t.classList.remove('low'); }
  if (stroke && !canDraw()) endStroke();
}
setInterval(tick, 250);

let toastTimer = null;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
}

/* =====================================================================
   Home screen + buttons
   ===================================================================== */
function homeMsg(m) { $('#home-msg').textContent = m || ''; }
function readName() {
  const n = $('#inp-name').value.trim().slice(0, 16);
  if (!n) { homeMsg('Please enter your name first.'); $('#inp-name').focus(); return null; }
  S.me.name = n; lsSet('dg_name', n);
  return n;
}

function renderHomeAvatars() {
  const row = $('#avatar-row');
  const seeds = [myId, 'a1', 'b2', 'c3', 'd4'];
  row.innerHTML = seeds.map(s => avatar(s)).join('');
}
function initHome() {
  renderHomeAvatars();
  $('#inp-name').value = S.me.name;
  const q = new URLSearchParams(location.search).get('room');
  if (q) $('#inp-code').value = q.toUpperCase().slice(0, 6);
  const btn = $('#btn-resume');
  btn.classList.add('hidden');
  const act = lsGet('dg_host_active');
  if (act) {
    try {
      const snap = JSON.parse(lsGet('dg_host_' + act));
      if (snap && Date.now() - snap.now < 4 * 3600 * 1000) {
        btn.textContent = `Resume hosting room ${act}`;
        btn.classList.remove('hidden');
        btn.onclick = () => { if (readName()) joinRoom(act, true, snap); };
      }
    } catch (e) {}
  }
}

$('#btn-host').addEventListener('click', () => { if (readName()) joinRoom(makeCode(), true, null); });
$('#btn-join').addEventListener('click', () => {
  if (!readName()) return;
  const code = $('#inp-code').value.trim().toUpperCase();
  if (code.length < 4) { homeMsg('Enter the room code from the host.'); return; }
  joinRoom(code, false, null);
});
$('#inp-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#btn-join').click(); });
$('#btn-copy').addEventListener('click', async () => {
  const url = location.origin + location.pathname + '?room=' + S.code;
  try { await navigator.clipboard.writeText(url); toast('Invite link copied!'); } catch (e) { toast(url); }
});
// In-page confirm box (the browser's confirm() is blocked when the game is embedded in another page)
function askConfirm(message, yesLabel) {
  return new Promise((resolve) => {
    const m = $('#modal');
    $('#modal-text').textContent = message;
    $('#modal-yes').textContent = yesLabel || 'Yes';
    m.classList.remove('hidden');
    const done = (v) => { m.classList.add('hidden'); $('#modal-yes').onclick = null; $('#modal-no').onclick = null; resolve(v); };
    $('#modal-yes').onclick = () => done(true);
    $('#modal-no').onclick = () => done(false);
  });
}
$('#btn-leave').addEventListener('click', async () => {
  if (S.isHost && !(await askConfirm('Leave and end the game for everyone?', 'Leave'))) return;
  const code = S.code;
  if (S.isHost) { lsDel('dg_host_active'); lsDel('dg_host_' + code); }
  try { leaveRoom(''); } catch (e) { console.error(e); }
  // Reload to a clean home screen so nothing from the old game is left behind
  setTimeout(() => { try { location.replace(location.pathname); } catch (e) { location.reload(); } }, 50);
});
$('#btn-skip').addEventListener('click', () => { if (S.isHost && HS && HS.phase === 'drawing') endTurn('skip'); });
$('#btn-endgame').addEventListener('click', async () => { if (S.isHost && await askConfirm('End the game now and show final scores?', 'End game')) endGame(); });

buildTools();
initHome();
renderAll();

})();
