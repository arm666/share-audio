// Player page (web version): plays a local video and streams its sound to
// listeners over WebRTC. PeerJS's free public server introduces the devices to
// each other; the audio then goes directly between them.
//
// Audio graph:
//   <video> ─► MediaElementSource ─► elementGain ─┐
//   live decoder (live-audio.js) ─────────────────┴► mix ─┬─► monitor gain ─► speakers (optional)
//                                                         ├─► MediaStreamDestination ─► WebRTC
//                                                         └─► Analyser ─► level meter
// elementGain is 0 while the live decoder supplies the sound.
//
// The local server version (npm start) adds a second way for listeners to
// connect, over its own WebSocket (public/lan.js). It plugs in through
// `transports`, `peerStatus` and `inviteUrl` below.

const $ = (id) => document.getElementById(id);
const video = $('video');

// ---------- Audio graph ----------
let ctx, source, elementGain, mix, monitorGain, streamDest, analyser;

// Extra listener connections: { roster() -> [{ name, state, label }], sendMeta(msg), onAudio(ctx, mix), onRoom(code) }
const transports = [];
function addTransport(t) {
  transports.push(t);
  if (ctx) t.onAudio?.(ctx, mix);
}

function ensureAudio() {
  if (ctx) return;
  ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
  source = ctx.createMediaElementSource(video);
  elementGain = ctx.createGain();
  mix = ctx.createGain();
  source.connect(elementGain).connect(mix);

  monitorGain = ctx.createGain();
  applyMonitorGain();
  mix.connect(monitorGain).connect(ctx.destination);

  streamDest = ctx.createMediaStreamDestination();
  streamDest.channelCount = 2;
  mix.connect(streamDest);

  analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  mix.connect(analyser);
  drawMeter();
  for (const t of transports) t.onAudio?.(ctx, mix);
}

function resumeAudio() {
  ensureAudio();
  if (ctx.state !== 'running') ctx.resume().catch(() => {});
}

// Used by player.js to plug in the live decoder.
function audioGraph() {
  ensureAudio();
  return { ctx, mix, elementGain };
}

const meterBuf = new Float32Array(1024);
function drawMeter() {
  analyser.getFloatTimeDomainData(meterBuf);
  let peak = 0;
  for (let i = 0; i < meterBuf.length; i++) peak = Math.max(peak, Math.abs(meterBuf[i]));
  $('meter').style.width = Math.min(100, peak * 100) + '%';
  requestAnimationFrame(drawMeter);
}

// Local volume only changes what this device plays. The <video> element stays at
// full volume, because its volume also scales what listeners receive.
let localVolume = Math.min(1, Math.max(0, Number(store.get('volume') ?? 1)));
let localMuted = false;

function applyMonitorGain() {
  if (monitorGain) monitorGain.gain.value = $('monitor').checked && !localMuted ? localVolume : 0;
}
$('monitor').addEventListener('change', applyMonitorGain);

video.addEventListener('volumechange', () => {
  if (video.volume !== 1) video.volume = 1;
  if (video.muted) video.muted = false;
});

// Browsers only let audio start after a user gesture.
document.addEventListener('pointerdown', resumeAudio);
document.addEventListener('keydown', resumeAudio);
video.addEventListener('play', () => { resumeAudio(); sendMeta(); });
video.addEventListener('pause', sendMeta);
video.addEventListener('ended', sendMeta);

// ---------- Player code ----------
// Each browser has its own code, kept in localStorage, so a link or QR code
// shared once keeps working. Listeners find this player under PEER_PREFIX + code.
const PEER_PREFIX = 'share-audio-v1-';
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // no 0/O or 1/I
const makeCode = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => CODE_CHARS[b % CODE_CHARS.length]).join('');

let room = store.get('room');
if (!room) { room = makeCode(); store.set('room', room); }

function deviceName() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? 'Android phone' : 'Android tablet';
  if (/Mac/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'Windows PC';
  if (/Linux/.test(ua)) return 'Linux PC';
  return 'Player';
}
let myName = deviceName();   // the local server replaces it with the computer's name

// ---------- Connections ----------
let peer = null;
let restartTimer = null;
const listeners = new Map();   // peer id -> { conn, call, name }

function setConn(state, text) {
  $('connDot').className = 'dot ' + state;
  $('connText').textContent = text;
  $('connPill').title = text;
}
// Where the PeerJS connection state is shown (the local server shows it elsewhere).
let peerStatus = setConn;
// Put before "Listening" in the roster (the local server marks these "Code · ").
let codeTag = '';

// tracks: the audio tracks listeners can choose from; track: the one playing here.
function metaMsg() {
  return { type: 'meta', title: currentTitle, playing: !video.paused && !!video.currentSrc, name: myName,
    tracks: listenerTracks(), track: playerTrack() };
}
function sendMeta() {
  const msg = metaMsg();
  for (const l of listeners.values()) if (l.conn.open) l.conn.send(msg);
  for (const t of transports) t.sendMeta?.(msg);
}

function startPeer(attempt = 0) {
  clearTimeout(restartTimer);
  peer?.destroy();
  peerStatus('warn', 'Connecting…');
  const p = (peer = new Peer(PEER_PREFIX + room, { debug: 1 }));

  p.on('open', () => peerStatus('ok', 'Online'));
  p.on('connection', onListener);
  p.on('disconnected', () => {
    if (p !== peer || p.destroyed) return;
    peerStatus('warn', 'Reconnecting…');
    restartTimer = setTimeout(() => { if (p === peer && !p.destroyed) p.reconnect(); }, 2000);
  });
  p.on('error', (err) => {
    if (p !== peer) return;
    if (err.type === 'unavailable-id') {
      // Usually this page's previous copy (a reload) that the server hasn't let go of yet.
      if (attempt < 4) {
        peerStatus('warn', 'Connecting…');
        restartTimer = setTimeout(() => startPeer(attempt + 1), 2500);
      } else {
        // Really open in another tab: use a different code in this one.
        room = makeCode();
        renderInvite();
        flashNotice('This player is already open in another tab, so this tab got its own code.');
        startPeer();
      }
    } else if (['network', 'server-error', 'socket-error', 'socket-closed', 'browser-incompatible'].includes(err.type)) {
      peerStatus('bad', 'Offline – retrying…');
      restartTimer = setTimeout(() => startPeer(), 4000);
    } else if (err.type !== 'peer-unavailable') {
      console.warn('peer error', err.type, err);
    }
  });
}

function onListener(conn) {
  conn.on('open', () => {
    const name = String(conn.metadata?.name || 'Device').slice(0, 40);
    listeners.set(conn.peer, { conn, call: null, name, track: null });
    conn.send(metaMsg());
    callListener(conn.peer);
    renderRoster();
  });
  conn.on('data', (msg) => {
    if (msg?.type === 'reconnect') callListener(conn.peer);   // listener asks for a fresh audio connection
    if (msg?.type === 'track') {                                // listener picks an audio track (null = same as here)
      const l = listeners.get(conn.peer);
      if (!l) return;
      l.track = Number.isInteger(msg.stream) ? msg.stream : null;
      retrackListeners();
    }
  });
  const drop = () => {
    const l = listeners.get(conn.peer);
    if (!l || l.conn !== conn) return;
    l.call?.close();
    listeners.delete(conn.peer);
    renderRoster();
  };
  conn.on('close', drop);
  conn.on('error', drop);
}

function callListener(id) {
  const l = listeners.get(id);
  if (!l) return;
  ensureAudio();   // the stream track exists even while the context waits for a gesture
  l.call?.close();
  const call = peer.call(id, streamDest.stream, { sdpTransform: tuneOpus });
  l.call = call;
  call.peerConnection?.addEventListener('connectionstatechange', renderRoster);
  call.on('close', renderRoster);
  call.on('error', renderRoster);
  renderRoster();
  if (l.track != null) retrackListeners();
}

// ---------- Audio track per listener ----------
// Every connection starts with the sound playing here; a listener who picked
// another track gets that track's stream swapped in (no reconnecting needed).
async function giveTrack(pc, wanted) {
  const sender = pc?.getSenders().find((s) => !s.track || s.track.kind === 'audio');
  if (!sender) return;
  const track = (await streamForTrack(wanted)).getAudioTracks()[0];
  if (track && sender.track !== track) await sender.replaceTrack(track).catch(() => {});
}

let retracking = Promise.resolve();
function retrackListeners() {
  retracking = retracking.then(async () => {
    const wants = new Set();
    const all = [...listeners.values()].map((l) => [l.call?.peerConnection, l.track])
      .concat(transports.flatMap((t) => t.peers?.() || []));
    for (const [pc, wanted] of all) {
      if (wanted != null) wants.add(wanted);
      await giveTrack(pc, wanted);
    }
    pruneListenerTracks(wants);
  }).catch((err) => console.warn('audio track switch failed', err));
  return retracking;
}

const icon = (name) => `<svg class="i" aria-hidden="true"><use href="icons.svg#${name}"/></svg>`;
const deviceIcon = (name) => (/iphone|android|phone|ipad/i.test(name) ? 'phone' : 'laptop');

function renderRoster() {
  const ul = $('listeners');
  const all = [...listeners.values()].map((l) => {
    const s = l.call?.peerConnection?.connectionState || 'new';
    return {
      name: l.name,
      state: s === 'connected' ? 'ok' : s === 'failed' || s === 'disconnected' || s === 'closed' ? 'bad' : 'warn',
      label: s === 'connected' ? codeTag + 'Listening' : s === 'new' || s === 'connecting' ? 'Connecting…' : s === 'failed' ? 'Audio failed' : s,
    };
  }).concat(transports.flatMap((t) => t.roster?.() || []));
  $('count').textContent = all.length || '';
  $('listenerCount').textContent = all.length;
  $('listenerPill').classList.toggle('live', all.length > 0);
  $('listenersCard').classList.toggle('has-listeners', all.length > 0);
  if (!all.length) {
    ul.innerHTML = '<li class="empty">No listeners yet</li>';
    return;
  }
  ul.innerHTML = '';
  for (const { name, state, label } of all) {
    const li = document.createElement('li');
    li.innerHTML = `<span class="avatar">${icon(deviceIcon(name))}</span>` +
      '<div class="li-text"><div class="li-name"></div></div><span class="tag"><i class="dot"></i><span></span></span>';
    li.querySelector('.li-name').textContent = name;
    li.querySelector('.tag .dot').classList.add(state);
    li.querySelector('.tag span').textContent = label;
    ul.appendChild(li);
  }
}

// "Now playing" line above the title.
function renderPlayState() {
  const has = !!video.currentSrc;
  const playing = has && !video.paused && !video.ended;
  $('npState').classList.toggle('playing', playing);
  $('npStateText').textContent = !has ? 'Nothing playing' : playing ? 'Now playing' : video.ended ? 'Finished' : 'Paused';
}
for (const ev of ['play', 'playing', 'pause', 'ended', 'emptied', 'loadeddata']) video.addEventListener(ev, renderPlayState);

// ---------- Invite: code, link and QR code ----------
// The link in the QR code (the local server points it at its own listen page).
let inviteUrl = () => new URL(`listen.html?room=${room}`, location.href).href;

function renderInvite() {
  const url = inviteUrl();
  $('roomCode').textContent = room.slice(0, 3) + ' ' + room.slice(3);
  if ($('linkText')) {
    $('linkText').textContent = url.replace(/^https?:\/\//, '');
    $('linkRow').title = url;
  }
  try { $('qrBox').innerHTML = QR.toSvg(url); } catch { $('qrBox').textContent = ''; }
  for (const t of transports) t.onRoom?.(room);
}

function flashCopied(btn) {
  btn.innerHTML = icon('check');
  btn.style.color = 'var(--ok)';
  setTimeout(() => { btn.innerHTML = icon('copy'); btn.style.color = ''; }, 1400);
}
if ($('copyBtn')) {
  $('copyBtn').onclick = (e) => {
    e.stopPropagation();
    navigator.clipboard?.writeText(inviteUrl());
    flashCopied($('copyBtn'));
  };
  $('linkRow').onclick = () => $('copyBtn').click();
}

// A new code stops old links and QR codes from reaching this player.
$('newCodeBtn').onclick = () => {
  const btn = $('newCodeBtn');
  if (!btn.classList.contains('confirm')) {
    btn.classList.add('confirm');
    btn.textContent = 'Old links stop working. Click again';
    setTimeout(() => { btn.classList.remove('confirm'); btn.textContent = 'New code'; }, 4000);
    return;
  }
  btn.classList.remove('confirm');
  btn.textContent = 'New code';
  for (const l of listeners.values()) { l.call?.close(); l.conn.close(); }
  listeners.clear();
  renderRoster();
  room = makeCode();
  store.set('room', room);
  renderInvite();
  startPeer();
};

$('inviteBtn').onclick = () => openSection('inviteCard');

$('serverName').textContent = myName;
document.title = `Share Audio – ${myName}`;
renderInvite();
startPeer();
