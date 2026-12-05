// Listener page: receives the host's audio over WebRTC, or over WebSocket as
// raw PCM when WebRTC can't connect (some networks/browsers block it).

const $ = (id) => document.getElementById(id);
const audio = $('audio');

let ws = null;
let pc = null;
let listening = false;
let transport = null;        // 'webrtc' | 'ws' – what we are actually using
let fallbackTimer = null;
let hostOnline = false;

// Which server to listen to. null = the one this page came from. Players found
// on the network can be picked from the list; the choice is remembered.
// target = { serverId, self, address, port, hostKey, name }; null = let the server pick.
let target = null;
try { target = JSON.parse(localStorage.getItem('player') || 'null'); } catch {}
// A QR code / shared link names the player: /listen?host=<key>
const linkHost = new URLSearchParams(location.search).get('host');
if (linkHost) target = { self: true, serverId: null, hostKey: linkHost, name: '' };
let currentHost = null;      // { key, name } the server connected us to
let serverName = '';
let peerList = [];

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

function targetWsUrl() {
  return target && !target.self ? `ws://${target.address}:${target.port}` : wsUrl();
}
function sendJSON(msg) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); }

// ---------- Start / stop ----------
$('startBtn').onclick = () => (listening ? stop() : start());

function start() {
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

  connect();
}

function stop() {
  listening = false;
  NowPlaying.stop();
  $('startLabel').textContent = 'Start listening';
  $('startBtn').classList.remove('on');
  $('hero').classList.remove('live');
  document.body.classList.remove('is-listening');
  clearTimeout(fallbackTimer);
  closePeer();
  stopPcm();
  if (ws) { ws.onclose = null; ws.close(); ws = null; }
  transport = null;
  setConn('', 'Not connected');
  setStatus('Stopped.');
  renderPlayers();
}

// Switch to another player (also starts listening, since this runs from a tap).
function connectTo(p) {
  target = { serverId: p.serverId, self: p.self, address: p.address, port: p.port, hostKey: p.hostKey, name: p.name };
  localStorage.setItem('player', JSON.stringify(target));
  currentHost = null;
  $('np').textContent = '—';
  $('npFrom').textContent = `from ${p.name}`;
  if (!listening) { start(); return; }
  clearTimeout(fallbackTimer);
  closePeer();
  stopPcm();
  if (ws) { ws.onclose = null; ws.close(); ws = null; }
  transport = null;
  connect();
}

function wantedTransport() {
  return $('mode').value === 'ws' ? 'ws' : 'webrtc';
}

$('mode').onchange = () => {
  if (!listening) return;
  switchTransport(wantedTransport());
};

$('volume').oninput = () => {
  const v = Number($('volume').value);
  audio.volume = v;                 // WebRTC path (iOS ignores this; use hardware buttons)
  if (pcmGain) pcmGain.gain.value = v;
};

// ---------- WebSocket ----------
function connect() {
  setConn('warn', 'Connecting…');
  ws = new WebSocket(targetWsUrl());
  ws.binaryType = 'arraybuffer';

  ws.onopen = () => {
    transport = wantedTransport();
    sendJSON({ type: 'join-listener', name: deviceName(), mode: transport, hostKey: target?.hostKey || null });
    if (transport === 'ws') startPcm();
  };

  ws.onclose = () => {
    closePeer();
    stopPcm();
    if (!listening) return;
    setConn('bad', 'Lost connection – retrying…');
    setStatus(`Can't reach ${serverName || 'the player'}. Retrying…`);
    setTimeout(() => listening && connect(), 2000);
  };

  ws.onmessage = (e) => {
    if (typeof e.data !== 'string') { onPcmChunk(e.data); return; }
    const msg = JSON.parse(e.data);
    switch (msg.type) {
      case 'welcome':
        serverName = msg.server?.name || '';
        if (msg.server?.id) currentServerId = msg.server.id;
        break;
      case 'host-status':
        currentHost = msg.host;
        if (msg.host) $('npFrom').textContent = msg.host.name === serverName ? `from ${msg.host.name}` : `from ${msg.host.name} · via ${serverName}`;
        setHostOnline(msg.online);
        renderPlayers();
        break;
      case 'meta':
        renderTracks(msg);
        $('np').textContent = msg.title || '—';
        $('npLabelText').textContent = msg.title ? (msg.playing ? 'Now playing' : 'Paused') : 'Nothing playing';
        $('npLabel').classList.toggle('playing', !!(msg.title && msg.playing));
        break;
      case 'pcm-format':
        pcmRate = msg.sampleRate;
        break;
      case 'signal':
        onSignal(msg.data);
        break;
    }
  };
}

function setHostOnline(online) {
  hostOnline = online;
  if (online && wanted) sendTrack();
  if (!online) {
    closePeer();
    setConn('warn', 'Waiting for player');
    setStatus(`Connected. Waiting for ${target?.name || 'a player'} to open a video…`);
    return;
  }
  if (transport === 'ws') {
    setConn('ok', 'Listening · WebSocket');
    setStatus('');
  } else {
    setConn('warn', 'Connecting audio…');
    setStatus('Setting up WebRTC…');
    armFallback();
  }
}

// In Auto mode, drop to WebSocket if WebRTC hasn't connected within a few seconds.
function armFallback() {
  clearTimeout(fallbackTimer);
  if ($('mode').value !== 'auto') return;
  fallbackTimer = setTimeout(() => {
    if (transport === 'webrtc' && pc?.connectionState !== 'connected') {
      console.warn('WebRTC did not connect, falling back to WebSocket');
      switchTransport('ws');
    }
  }, 8000);
}

function switchTransport(mode) {
  if (mode === transport) return;
  transport = mode;
  showTrackRow();
  clearTimeout(fallbackTimer);
  sendJSON({ type: 'set-mode', mode });
  if (mode === 'ws') {
    closePeer();
    startPcm();
    if (hostOnline) {
      setConn('ok', 'Listening · WebSocket');
      setStatus('');
    }
  } else {
    stopPcm();
    if (hostOnline) setHostOnline(true);
  }
}

// ---------- WebRTC ----------
async function onSignal(data) {
  if (transport !== 'webrtc') return;
  try {
    if (data.sdp && data.sdp.type === 'offer') {
      closePeer();             // a new offer always means a fresh connection
      pc = new RTCPeerConnection(RTC_CONFIG);
      pc.onicecandidate = (e) => {
        if (e.candidate) sendJSON({ type: 'signal', data: { candidate: e.candidate } });
      };
      pc.ontrack = (e) => {
        audio.srcObject = e.streams[0] || new MediaStream([e.track]);
        tapLevel(audio.srcObject);
        audio.play().catch(() => {
          setStatus('Tap "Stop" then "Start listening" again to allow audio.');
        });
      };
      pc.onconnectionstatechange = () => {
        const s = pc?.connectionState;
        if (s === 'connected') {
          clearTimeout(fallbackTimer);
          setConn('ok', 'Listening · WebRTC');
          setStatus('');
        } else if (s === 'failed') {
          if ($('mode').value === 'auto') switchTransport('ws');
          else { setConn('bad', 'WebRTC failed'); setStatus('WebRTC failed. Try the WebSocket transport.'); }
        } else if (s === 'disconnected') {
          setConn('warn', 'Reconnecting…');
        }
      };
      await pc.setRemoteDescription(data.sdp);
      const answer = await pc.createAnswer();
      answer.sdp = tuneOpus(answer.sdp);
      await pc.setLocalDescription(answer);
      sendJSON({ type: 'signal', data: { sdp: pc.localDescription } });
      armFallback();
    } else if (data.candidate && pc) {
      await pc.addIceCandidate(data.candidate);
    }
  } catch (err) {
    console.warn('signal error', err);
  }
}

function closePeer() {
  if (pc) { pc.close(); pc = null; }
  if (audio.srcObject) audio.srcObject = new MediaStream();
}

// ---------- WebSocket PCM player ----------
// Int16 stereo interleaved frames go into a ring buffer; a ScriptProcessor
// pulls from it with a small jitter buffer. (AudioWorklet would be nicer but
// needs HTTPS, and this page is served over plain http on the LAN.)
let ctx = null, pcmNode = null, pcmGain = null;
let pcmRate = 48000;
let ringL, ringR, ringSize = 0, writePos = 0, readPos = 0, buffering = true;
let rsT = 0, rsPrevL = 0, rsPrevR = 0;   // resampler state

function ensureCtx() {
  if (ctx) return;
  ctx = new (window.AudioContext || window.webkitAudioContext)();
  ringSize = ctx.sampleRate * 4;          // 4 s ring
  ringL = new Float32Array(ringSize);
  ringR = new Float32Array(ringSize);
  pcmGain = ctx.createGain();
  pcmGain.gain.value = Number($('volume').value);
  pcmGain.connect(ctx.destination);
  levelAn = ctx.createAnalyser();
  levelAn.fftSize = 512;
  pcmGain.connect(levelAn);
  drawLevel();
}

// ---------- Level ring around the button ----------
let levelAn = null, rtcSrc = null;
const levelBuf = new Float32Array(512);
let smooth = 0;

function tapLevel(stream) {
  if (!ctx) return;
  try {
    rtcSrc?.disconnect();
    rtcSrc = ctx.createMediaStreamSource(stream);
    rtcSrc.connect(levelAn);
  } catch {}
}

function drawLevel() {
  let peak = 0;
  if (listening) {
    levelAn.getFloatTimeDomainData(levelBuf);
    for (let i = 0; i < levelBuf.length; i++) peak = Math.max(peak, Math.abs(levelBuf[i]));
  }
  smooth = Math.max(peak, smooth * 0.9);
  $('bigWrap').style.setProperty('--lvl', Math.min(1, Math.sqrt(smooth) * 1.1).toFixed(3));  // perceptual
  requestAnimationFrame(drawLevel);
}

function startPcm() {
  ensureCtx();
  ctx.resume();
  if (pcmNode) return;
  writePos = readPos = 0;
  buffering = true;
  rsT = 0;
  pcmNode = ctx.createScriptProcessor(4096, 1, 2);
  pcmNode.onaudioprocess = pullPcm;
  pcmNode.connect(pcmGain);
}

function stopPcm() {
  if (!pcmNode) return;
  pcmNode.onaudioprocess = null;
  pcmNode.disconnect();
  pcmNode = null;
}

function onPcmChunk(buf) {
  if (!pcmNode) return;
  const pcm = new Int16Array(buf);
  const frames = pcm.length >> 1;
  const step = pcmRate / ctx.sampleRate;

  const getL = (i) => (i < 0 ? rsPrevL : pcm[i * 2] / 32768);
  const getR = (i) => (i < 0 ? rsPrevR : pcm[i * 2 + 1] / 32768);

  if (step === 1) {
    for (let i = 0; i < frames; i++) {
      const p = writePos++ % ringSize;
      ringL[p] = pcm[i * 2] / 32768;
      ringR[p] = pcm[i * 2 + 1] / 32768;
    }
  } else {
    // linear resample, carrying position across chunks
    let t = rsT;
    while (t < frames - 1) {
      const i = Math.floor(t), f = t - i;
      const p = writePos++ % ringSize;
      ringL[p] = getL(i) + (getL(i + 1) - getL(i)) * f;
      ringR[p] = getR(i) + (getR(i + 1) - getR(i)) * f;
      t += step;
    }
    rsT = t - frames;
    rsPrevL = getL(frames - 1);
    rsPrevR = getR(frames - 1);
  }
  if (writePos - readPos > ringSize) readPos = writePos - ringSize;
}

function pullPcm(e) {
  const L = e.outputBuffer.getChannelData(0);
  const R = e.outputBuffer.getChannelData(1);
  const n = L.length;
  const target = Math.round(ctx.sampleRate * 0.25);   // jitter buffer
  const maxLag = Math.round(ctx.sampleRate * 0.9);    // drop latency beyond this

  let fill = writePos - readPos;
  if (fill > maxLag) { readPos = writePos - target; fill = target; }
  if (buffering && fill >= target) buffering = false;

  if (buffering || fill < n) {
    L.fill(0); R.fill(0);
    buffering = true;
    return;
  }
  for (let i = 0; i < n; i++) {
    const p = readPos++ % ringSize;
    L[i] = ringL[p];
    R[i] = ringR[p];
  }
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

function sendTrack() { sendJSON({ type: 'track', stream: wanted ? wanted.index : null }); }
// Over WebSocket the sound is always the player's own track.
function showTrackRow() { $('trackRow').hidden = trackList.length < 2 || transport === 'ws'; }

// ---------- Players on the network ----------
let currentServerId = null;
let selfServerId = null;
const icon = (name) => `<svg class="i" aria-hidden="true"><use href="/icons.svg#${name}"/></svg>`;
const deviceIcon = (name) => (/iphone|android|phone|ipad/i.test(name) ? 'phone' : 'laptop');
const sameServer = (p, t) => (t.self ? p.self : p.serverId === t.serverId);

async function refreshPlayers() {
  try {
    const data = await (await fetch('/api/peers', { cache: 'no-store' })).json();
    selfServerId = data.serverId;
    peerList = data.players || [];

  } catch {

  }
  // Forget a remembered player whose computer has gone away.
  if (target && !listening && !target.self && !peerList.some((p) => p.serverId === target.serverId)) target = null;
  if (!listening) {
    // Preview what the selected player is doing before connecting.
    const p = peerList.find(isCurrent);
    if (p) {
      $('np').textContent = p.title ? prettyTitle(p.title) : '—';
      $('npFrom').textContent = `from ${p.name}`;
      $('npLabelText').textContent = p.idle ? 'Idle' : p.title ? (p.playing ? 'Now playing' : 'Paused') : 'Nothing playing';
      $('npLabel').classList.toggle('playing', !!(p.title && p.playing));
    }
  }
  renderPlayers();
}

// The player we are (or would be) listening to.
function isCurrent(p) {
  if (listening && currentHost) {
    const srv = target && !target.self ? target.serverId : selfServerId;
    return p.serverId === srv && p.hostKey === currentHost.key;
  }
  if (target) return sameServer(p, target) && (p.hostKey === target.hostKey || (p.idle && !target.hostKey));
  // Nothing chosen yet: the server would pick a playing player on it, else its newest.
  const mine = peerList.filter((x) => x.self);
  return p === (mine.find((x) => x.playing) || mine[mine.length - 1]);
}

function renderPlayers() {
  const ul = $('players');
  if (!peerList.length) return;
  ul.innerHTML = '';
  for (const p of peerList) {
    const cur = isCurrent(p);
    const li = document.createElement('li');
    if (cur) li.classList.add('current');
    li.innerHTML = `<span class="avatar">${icon(deviceIcon(p.name))}</span>` +
      '<div class="li-text"><div class="li-name"></div><div class="li-meta"></div></div><button class="btn sm"></button>';
    li.querySelector('.li-name').textContent = p.name;
    li.title = `${p.name} — on ${p.server}`;
    const meta = li.querySelector('.li-meta');
    if (p.idle) meta.textContent = 'Idle · no player open';
    else if (p.title) {
      meta.innerHTML = `<span class="${p.playing ? 'live' : ''}"></span>`;
      meta.firstChild.textContent = `${p.playing ? 'Playing' : 'Paused'} · ${prettyTitle(p.title)}`;
    } else meta.textContent = 'Ready';
    if (p.room) {
      const code = document.createElement('span');
      code.className = 'code';
      code.textContent = ` · ${p.room.slice(0, 3)} ${p.room.slice(3)}`;
      meta.append(code);
    }
    const dup = peerList.filter((o) => o.name === p.name).length > 1;
    if (dup) meta.prepend(`Port ${p.port} · `);

    const btn = li.querySelector('button');
    if (cur && listening) {
      btn.innerHTML = icon('check') + 'Connected';
      btn.classList.add('on');
      btn.disabled = true;
    } else {
      btn.innerHTML = icon('play') + (listening ? 'Switch' : 'Connect');
      if (!listening && cur) btn.classList.add('primary');
      btn.onclick = () => connectTo(p);
    }
    ul.appendChild(li);
  }
}

// ---------- Player code ----------
// A player on this network is reached through this server; any other one
// through the web version's listen page, which connects by code over the internet.
const cleanCode = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
const linkRoom = cleanCode(new URLSearchParams(location.search).get('room'));
if (linkRoom) $('codeInput').value = `${linkRoom.slice(0, 3)} ${linkRoom.slice(3)}`;

$('codeForm').onsubmit = async (e) => {
  e.preventDefault();
  const code = cleanCode($('codeInput').value);
  if (code.length !== 6) { setStatus('A player code has 6 letters and numbers.'); return; }
  // Look in the list we have first, so audio can start within this tap (iOS).
  let p = peerList.find((x) => x.room === code);
  if (!p) { await refreshPlayers(); p = peerList.find((x) => x.room === code); }
  if (p) connectTo(p);
  else location.href = `/web/listen.html?room=${code}`;
};

if (target?.name) $('npFrom').textContent = `from ${target.name}`;
refreshPlayers();
setInterval(() => document.visibilityState === 'visible' && refreshPlayers(), 3000);
