// Listener page (web version): finds a player by its code through PeerJS's
// public server and receives its sound over WebRTC.

const $ = (id) => document.getElementById(id);
const audio = $('audio');

const PEER_PREFIX = 'share-audio-v1-';
const cleanCode = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
const showCode = (c) => c.slice(0, 3) + ' ' + c.slice(3);

// Which player: ?room=CODE from a link or QR code, else the last one used.
const params = new URLSearchParams(location.search);
let room = cleanCode(params.get('room') || location.hash.slice(1)) || store.get('lastRoom') || '';
let playerName = '';

let peer = null;
let conn = null;
let call = null;
let listening = false;
let retryTimer = null;
let audioTimer = null;

function deviceName() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
  if (/Android/.test(ua)) return 'Android';
  if (/Mac/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'Windows PC';
  if (/Linux/.test(ua)) return 'Linux';
  return 'Device';
}

function setConn(state, text) {
  $('connDot').className = 'dot ' + state;
  $('connText').textContent = text;
}
function setStatus(text) { $('status').textContent = text; }

function setMeta(msg) {
  renderTracks(msg);
  $('np').textContent = msg.title || '—';
  $('npLabelText').textContent = msg.title ? (msg.playing ? 'Now playing' : 'Paused') : 'Nothing playing';
  $('npLabel').classList.toggle('playing', !!(msg.title && msg.playing));
}

function renderTarget() {
  $('codeInput').value = room ? showCode(room) : '';
  $('npFrom').textContent = room ? `from ${playerName || 'player ' + showCode(room)}` : '';
  if (!listening) setStatus(room ? '' : 'Enter a player code');
  if (!room) $('codeCard').open = true;
}

// ---------- Start / stop ----------
$('startBtn').onclick = () => (listening ? stop() : start());

function start() {
  if (!room) {
    setStatus('Enter a player code');
    openSection('codeCard');
    $('codeInput').focus();
    return;
  }
  listening = true;
  $('startLabel').textContent = 'Stop';
  $('startBtn').classList.add('on');
  $('hero').classList.add('live');
  document.body.classList.add('is-listening');

  // Unlock audio while we're inside the tap (required on iOS / mobile).
  ensureCtx();
  ctx.resume();
  audio.srcObject = new MediaStream();
  audio.play().catch(() => {});
  NowPlaying.start();   // notification / lock screen: title and connection state

  store.set('lastRoom', room);
  connect();
}

function stop() {
  listening = false;
  NowPlaying.stop();
  $('startLabel').textContent = 'Start listening';
  $('startBtn').classList.remove('on');
  $('hero').classList.remove('live');
  document.body.classList.remove('is-listening');
  disconnect();
  peer?.destroy();
  peer = null;
  setConn('', 'Not connected');
  setStatus('Stopped.');
}

function disconnect() {
  clearTimeout(retryTimer);
  clearTimeout(audioTimer);
  call?.close();
  call = null;
  if (conn) { conn.removeAllListeners(); conn.close(); conn = null; }
  if (audio.srcObject) audio.srcObject = new MediaStream();
}

function switchTo(code) {
  code = cleanCode(code);
  if (code.length !== 6) { setStatus('A player code has 6 letters and numbers.'); return; }
  if (code !== room) {
    room = code;
    playerName = '';
    setMeta({});
    history.replaceState(null, '', `?room=${room}`);
  }
  renderTarget();
  if (listening) { disconnect(); store.set('lastRoom', room); connect(); }
  else start();
}

$('codeForm').onsubmit = (e) => {
  e.preventDefault();
  switchTo($('codeInput').value);
};

$('volume').oninput = () => { audio.volume = Number($('volume').value); };   // iOS ignores this; use the hardware buttons

// ---------- Connection ----------
function ensurePeer() {
  if (peer && !peer.destroyed) return Promise.resolve(peer);
  return new Promise((resolve, reject) => {
    const p = (peer = new Peer({ debug: 1 }));
    p.on('open', () => resolve(p));
    p.on('call', onCall);
    p.on('disconnected', () => { if (p === peer && !p.destroyed) setTimeout(() => !p.destroyed && p.reconnect(), 2000); });
    p.on('error', (err) => {
      if (p !== peer) return;
      if (err.type === 'peer-unavailable') {
        setConn('warn', 'Waiting for player');
        setStatus(`Player ${showCode(room)} isn't open right now. Waiting for it…`);
        retry(3000);
      } else if (['network', 'server-error', 'socket-error', 'socket-closed'].includes(err.type)) {
        setConn('bad', 'Offline – retrying…');
        setStatus("Can't reach the connection service. Check this device's internet connection.");
        p.destroy();
        peer = null;
        retry(4000);
      } else {
        console.warn('peer error', err.type, err);
      }
      reject(err);
    });
  });
}

function retry(ms) {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => { if (listening) { disconnect(); connect(); } }, ms);
}

async function connect() {
  setConn('warn', 'Connecting…');
  setStatus(`Looking for player ${showCode(room)}…`);
  const target = room;
  try { await ensurePeer(); } catch { return; }
  if (!listening || target !== room) return;

  const c = (conn = peer.connect(PEER_PREFIX + room, { metadata: { name: deviceName() }, serialization: 'json', reliable: true }));
  c.on('open', () => {
    setConn('warn', 'Connecting audio…');
    setStatus('Found the player. Setting up audio…');
    armAudioTimeout();
    if (wanted) sendTrack();
  });
  c.on('data', (msg) => {
    if (msg?.type !== 'meta') return;
    setMeta(msg);
    if (msg.name && msg.name !== playerName) {
      playerName = msg.name;
      renderTarget();
      rememberPlayer();
    }
  });
  c.on('close', () => {
    if (c !== conn || !listening) return;
    call?.close();
    call = null;
    setConn('warn', 'Waiting for player');
    setStatus(`${playerName || 'The player'} closed. Waiting for it to come back…`);
    setMeta({});
    retry(3000);
  });
}

// If audio doesn't connect, ask the player for a new attempt, then explain.
function armAudioTimeout() {
  clearTimeout(audioTimer);
  audioTimer = setTimeout(() => {
    if (!listening || call?.peerConnection?.connectionState === 'connected') return;
    conn?.open && conn.send({ type: 'reconnect' });
    audioTimer = setTimeout(() => {
      if (!listening || call?.peerConnection?.connectionState === 'connected') return;
      setConn('bad', 'No audio connection');
      setStatus("Found the player but couldn't connect the audio. A strict network (work, school, some mobile data) may be blocking it. Try another network.");
    }, 12000);
  }, 10000);
}

function onCall(c) {
  if (!listening || !conn || c.peer !== conn.peer) { c.close(); return; }
  call?.close();
  call = c;
  c.answer(undefined, { sdpTransform: tuneOpus });
  c.on('stream', (stream) => {
    audio.srcObject = stream;
    tapLevel(stream);
    audio.play().catch(() => setStatus('Tap "Stop" then "Start listening" again to allow audio.'));
  });
  const pc = c.peerConnection;
  pc?.addEventListener('connectionstatechange', () => {
    if (c !== call) return;
    const s = pc.connectionState;
    if (s === 'connected') {
      clearTimeout(audioTimer);
      setConn('ok', 'Listening');
      setStatus('');
    } else if (s === 'disconnected') {
      setConn('warn', 'Reconnecting…');
    } else if (s === 'failed') {
      setConn('warn', 'Reconnecting…');
      conn?.open && conn.send({ type: 'reconnect' });
      armAudioTimeout();
    }
  });
}

// ---------- Audio track (language) ----------
// The player lists the movie's audio tracks; this device can hear another one
// than the player. The choice follows the track's name, so "Hindi" stays
// Hindi when the next episode starts.
let trackList = [];
let wanted = null;          // { index, label } or null = same as the player

function renderTracks(msg) {
  const tracks = Array.isArray(msg.tracks) ? msg.tracks : [];
  if (wanted && tracks.length) {   // keep the choice while the player is away
    const same = tracks.find((t) => t.label === wanted.label);
    if (!same) wanted = null;
    else if (same.index !== wanted.index) { wanted = same; sendTrack(); }
  }
  trackList = tracks;
  const sel = $('trackSel');
  const theirs = tracks.find((t) => t.index === msg.track);
  sel.innerHTML = '';
  sel.add(new Option(theirs ? `Same as player (${theirs.label})` : 'Same as player', ''));
  for (const t of tracks) sel.add(new Option(t.label, t.index));
  sel.value = wanted ? String(wanted.index) : '';
  showTrackRow();
}

$('trackSel').onchange = () => {
  const v = $('trackSel').value;
  wanted = v === '' ? null : trackList.find((t) => t.index === Number(v)) || null;
  sendTrack();
};

function sendTrack() {
  if (conn?.open) conn.send({ type: 'track', stream: wanted ? wanted.index : null });
}
function showTrackRow() { $('trackRow').hidden = trackList.length < 2; }

// ---------- Level ring around the button ----------
let ctx = null, levelAn = null, levelSrc = null;
const levelBuf = new Float32Array(512);
let smooth = 0;

function ensureCtx() {
  if (ctx) return;
  ctx = new (window.AudioContext || window.webkitAudioContext)();
  levelAn = ctx.createAnalyser();
  levelAn.fftSize = 512;
  drawLevel();
}

function tapLevel(stream) {
  try {
    levelSrc?.disconnect();
    levelSrc = ctx.createMediaStreamSource(stream);
    levelSrc.connect(levelAn);   // analyser only; the <audio> element plays the sound
  } catch {}
}

function drawLevel() {
  let peak = 0;
  if (listening) {
    levelAn.getFloatTimeDomainData(levelBuf);
    for (let i = 0; i < levelBuf.length; i++) peak = Math.max(peak, Math.abs(levelBuf[i]));
  }
  smooth = Math.max(peak, smooth * 0.9);
  $('bigWrap').style.setProperty('--lvl', Math.min(1, Math.sqrt(smooth) * 1.1).toFixed(3));
  requestAnimationFrame(drawLevel);
}

// ---------- Recent players ----------
const icon = (name) => `<svg class="i" aria-hidden="true"><use href="icons.svg#${name}"/></svg>`;
const deviceIcon = (name) => (/iphone|android|phone|ipad/i.test(name) ? 'phone' : 'laptop');

function rememberPlayer() {
  const list = store.getJSON('recent', []).filter((p) => p.room !== room);
  list.unshift({ room, name: playerName, at: Date.now() });
  store.setJSON('recent', list.slice(0, 6));
  renderRecent();
}

function renderRecent() {
  const list = store.getJSON('recent', []);
  $('recentCard').hidden = list.length === 0;
  const ul = $('players');
  ul.innerHTML = '';
  for (const p of list) {
    const li = document.createElement('li');
    const current = p.room === room;
    if (current) li.classList.add('current');
    li.innerHTML = `<span class="avatar">${icon(deviceIcon(p.name || ''))}</span>` +
      '<div class="li-text"><div class="li-name"></div><div class="li-meta"></div></div><button class="btn sm"></button>';
    li.querySelector('.li-name').textContent = p.name || 'Player';
    li.querySelector('.li-meta').textContent = `Code ${showCode(p.room)}`;
    const btn = li.querySelector('button');
    if (current && listening) {
      btn.innerHTML = icon('check') + 'Current';
      btn.classList.add('on');
      btn.disabled = true;
    } else {
      btn.innerHTML = icon('play') + (listening ? 'Switch' : 'Connect');
      btn.onclick = () => { playerName = p.name || ''; switchTo(p.room); renderRecent(); };
    }
    ul.appendChild(li);
  }
}

$('startBtn').addEventListener('click', () => setTimeout(renderRecent, 0));
renderTarget();
renderRecent();
