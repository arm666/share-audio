// Host page: plays a local video file and streams its audio to listeners.
//
// Audio graph:
//   <video> ─► MediaElementSource ─┬─► monitor gain ─► speakers (optional)
//                                  ├─► MediaStreamDestination ─► WebRTC peers
//                                  ├─► ScriptProcessor ─► PCM over WebSocket (fallback)
//                                  └─► Analyser ─► level meter

const $ = (id) => document.getElementById(id);
const video = $('video');

// ---------- Audio graph ----------
let ctx, source, monitorGain, streamDest, analyser, pcmTap;

function ensureAudio() {
  if (ctx) return;
  ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
  source = ctx.createMediaElementSource(video);

  monitorGain = ctx.createGain();
  applyMonitorGain();
  source.connect(monitorGain).connect(ctx.destination);

  streamDest = ctx.createMediaStreamDestination();
  streamDest.channelCount = 2;
  source.connect(streamDest);

  analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  source.connect(analyser);

  // PCM tap for WebSocket listeners. Must reach the destination to keep running,
  // so route it through a muted gain.
  pcmTap = ctx.createScriptProcessor(2048, 2, 2);
  const mute = ctx.createGain();
  mute.gain.value = 0;
  source.connect(pcmTap);
  pcmTap.connect(mute).connect(ctx.destination);
  pcmTap.onaudioprocess = onPcm;

  sendJSON({ type: 'pcm-format', sampleRate: ctx.sampleRate, channels: 2 });
  drawMeter();
}

function resumeAudio() {
  ensureAudio();
  if (ctx.state !== 'running') ctx.resume().catch(() => {});
}

function onPcm(e) {
  if (wsListeners === 0 || video.paused || !ws || ws.readyState !== 1) return;
  if (ws.bufferedAmount > 512 * 1024) return; // don't pile up if the network stalls
  const L = e.inputBuffer.getChannelData(0);
  const R = e.inputBuffer.numberOfChannels > 1 ? e.inputBuffer.getChannelData(1) : L;
  const out = new Int16Array(L.length * 2);
  for (let i = 0, j = 0; i < L.length; i++) {
    const l = Math.max(-1, Math.min(1, L[i]));
    const r = Math.max(-1, Math.min(1, R[i]));
    out[j++] = l < 0 ? l * 0x8000 : l * 0x7fff;
    out[j++] = r < 0 ? r * 0x8000 : r * 0x7fff;
  }
  ws.send(out.buffer);
}

const meterBuf = new Float32Array(1024);
function drawMeter() {
  analyser.getFloatTimeDomainData(meterBuf);
  let peak = 0;
  for (let i = 0; i < meterBuf.length; i++) peak = Math.max(peak, Math.abs(meterBuf[i]));
  $('meter').style.width = Math.min(100, peak * 100) + '%';
  requestAnimationFrame(drawMeter);
}

// Local volume only changes what this computer plays. The <video> element itself
// stays at full volume, because its volume also scales what listeners receive.
let localVolume = Math.min(1, Math.max(0, Number(localStorage.getItem('volume') ?? 1)));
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

// ---------- Player identity ----------
// Each browser that opens this page is its own player, with a key that survives
// reloads, so listeners who picked it find it again.
let hostKey = localStorage.getItem('hostKey');
if (!hostKey) {
  hostKey = Math.random().toString(36).slice(2, 10);
  localStorage.setItem('hostKey', hostKey);
}
let myName = '';

function deviceName() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? 'Android phone' : 'Android tablet';
  if (/Mac/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'Windows PC';
  return 'Player';
}

// ---------- Signaling / peers ----------
let ws;
let wsListeners = 0;
const peers = new Map();   // listenerId -> RTCPeerConnection
let roster = [];

function sendJSON(msg) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function sendMeta() {
  sendJSON({ type: 'meta', title: currentTitle, playing: !video.paused && !!video.src });
}

function setConn(state, text) {
  $('connDot').className = 'dot ' + state;
  $('connText').textContent = text;
  $('connPill').title = text;
}

function connect() {
  ws = new WebSocket(wsUrl());
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => {
    setConn('ok', 'Server connected');
    sendJSON({ type: 'join-host', key: hostKey, name: deviceName() });
    if (ctx) sendJSON({ type: 'pcm-format', sampleRate: ctx.sampleRate, channels: 2 });
    sendMeta();
  };
  ws.onclose = () => {
    setConn('bad', 'Disconnected – retrying…');
    for (const pc of peers.values()) pc.close();
    peers.clear();
    setTimeout(connect, 2000);
  };
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    switch (msg.type) {
      case 'listener-joined':
        if (msg.mode === 'webrtc') callListener(msg.id);
        break;
      case 'listener-mode':
        if (msg.mode === 'webrtc') callListener(msg.id);
        else closePeer(msg.id);
        break;
      case 'listener-left':
        closePeer(msg.id);
        break;
      case 'signal':
        onSignal(msg.from, msg.data);
        break;
      case 'roster':
        roster = msg.listeners;
        wsListeners = msg.wsListeners;
        renderRoster();
        break;
      case 'host-welcome':
        myName = msg.name;
        $('serverName').textContent = msg.name === msg.server ? msg.name : `${msg.name} · via ${msg.server}`;
        document.title = `Share Audio – ${msg.name}`;
        if (qrUrl) showQr(qrUrl);
        refreshNearby();
        break;
      case 'replaced':
        setConn('warn', 'Opened in another tab');
        ws.onclose = null;
        break;
    }
  };
}

async function callListener(id) {
  ensureAudio(); // the stream track exists even while the context waits for a gesture
  closePeer(id);
  const pc = new RTCPeerConnection(RTC_CONFIG);
  peers.set(id, pc);

  const track = streamDest.stream.getAudioTracks()[0];
  pc.addTrack(track, streamDest.stream);

  pc.onicecandidate = (e) => {
    if (e.candidate) sendJSON({ type: 'signal', to: id, data: { candidate: e.candidate } });
  };
  pc.onconnectionstatechange = renderRoster;

  const offer = await pc.createOffer();
  offer.sdp = tuneOpus(offer.sdp);
  await pc.setLocalDescription(offer);
  sendJSON({ type: 'signal', to: id, data: { sdp: pc.localDescription } });
}

async function onSignal(id, data) {
  const pc = peers.get(id);
  if (!pc) return;
  try {
    if (data.sdp) await pc.setRemoteDescription(data.sdp);
    else if (data.candidate) await pc.addIceCandidate(data.candidate);
  } catch (err) {
    console.warn('signal error', id, err);
  }
}

function closePeer(id) {
  const pc = peers.get(id);
  if (pc) { pc.close(); peers.delete(id); }
  renderRoster();
}

const icon = (name) => `<svg class="i" aria-hidden="true"><use href="/icons.svg#${name}"/></svg>`;
const deviceIcon = (name) => (/iphone|android|phone/i.test(name) ? 'phone' : /ipad/i.test(name) ? 'phone' : 'laptop');

function renderRoster() {
  const ul = $('listeners');
  $('count').textContent = roster.length || '';
  $('listenerCount').textContent = roster.length;
  $('listenerPill').classList.toggle('live', roster.length > 0);
  if (!roster.length) {
    ul.innerHTML = '<li class="empty">No one connected yet. Scan the QR code with a phone to start.</li>';
    return;
  }
  ul.innerHTML = '';
  for (const l of roster) {
    let state = 'ok', label = 'WebSocket';
    if (l.mode === 'webrtc') {
      const s = peers.get(l.id)?.connectionState || 'new';
      state = s === 'connected' ? 'ok' : s === 'failed' || s === 'disconnected' ? 'bad' : 'warn';
      label = s === 'connected' ? 'WebRTC' : s === 'new' || s === 'connecting' ? 'Connecting…' : `WebRTC · ${s}`;
    }
    const li = document.createElement('li');
    li.innerHTML = `<span class="avatar">${icon(deviceIcon(l.name))}</span>` +
      '<div class="li-text"><div class="li-name"></div></div><span class="tag"><i class="dot"></i><span></span></span>';
    li.querySelector('.li-name').textContent = l.name;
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

// ---------- Invite: listen URLs + QR code ----------
const KIND_LABEL = { lan: 'Wi-Fi', vpn: 'VPN', mdns: 'Name', other: '', 'link-local': '' };
let qrUrl = null;

// Links in the QR code and the Copy buttons open the listen page already set to this player.
const playerUrl = (url) => `${url}?host=${encodeURIComponent(hostKey)}`;

function showQr(url) {
  qrUrl = url;
  const full = playerUrl(url);
  $('qrBox').innerHTML = `<img alt="QR code for ${full}" src="/api/qr?text=${encodeURIComponent(full)}">`;
  for (const row of document.querySelectorAll('#urls .url')) row.classList.toggle('active', row.dataset.url === url);
}

fetch('/api/info').then((r) => r.json()).then(({ urls }) => {
  const box = $('urls');
  if (!urls.length) {
    box.innerHTML = '<div class="empty">No network address found. Connect this computer to Wi-Fi.</div>';
    return;
  }
  box.innerHTML = '';
  for (const { url, kind } of urls) {
    const row = document.createElement('div');
    row.className = 'url';
    row.dataset.url = url;
    row.title = `${url}\nClick to show its QR code`;
    row.innerHTML = '<span></span>' + (KIND_LABEL[kind] ? '<em class="tag"></em>' : '') +
      `<button class="icon-btn" aria-label="Copy address">${icon('copy')}</button>`;
    row.querySelector('span').textContent = url.replace(/^http:\/\//, '');
    if (KIND_LABEL[kind]) row.querySelector('.tag').textContent = KIND_LABEL[kind];
    row.onclick = () => showQr(url);
    const btn = row.querySelector('button');
    btn.onclick = (e) => {
      e.stopPropagation();
      navigator.clipboard?.writeText(playerUrl(url));
      btn.innerHTML = icon('check');
      btn.style.color = 'var(--ok)';
      setTimeout(() => { btn.innerHTML = icon('copy'); btn.style.color = ''; }, 1400);
    };
    box.appendChild(row);
  }
  showQr(urls[0].url);
}).catch(() => {});

$('inviteBtn').onclick = () => $('inviteCard').scrollIntoView({ behavior: 'smooth', block: 'start' });

// ---------- Other players on the network ----------
async function refreshNearby() {
  let data;
  try { data = await (await fetch('/api/peers')).json(); } catch { return; }
  // Everyone except this player itself (other players on this server included).
  const list = (data.players || []).filter((p) => !(p.self && (p.hostKey === hostKey || p.idle)));
  $('nearbyCard').hidden = list.length === 0;
  const ul = $('nearby');
  ul.innerHTML = '';
  for (const p of list) {
    const li = document.createElement('li');
    const origin = p.self ? location.origin : `http://${p.address}:${p.port}`;
    const dup = list.filter((o) => o.name === p.name).length > 1 || p.name === myName;
    li.innerHTML = `<span class="avatar">${icon(deviceIcon(p.name))}</span>` +
      '<div class="li-text"><div class="li-name"></div><div class="li-meta"></div></div>' +
      `<a class="btn sm" target="_blank" rel="noopener">${icon('headphones')}Listen</a>`;
    li.querySelector('.li-name').textContent = p.name;
    li.querySelector('.li-meta').textContent = (dup ? `Port ${p.port} · ` : '') + (p.idle ? 'Idle'
      : p.title ? `${p.playing ? 'Playing' : 'Paused'} · ${p.title}` : 'Ready');
    li.title = `${p.name} — on ${p.server}`;
    li.querySelector('a').href = origin + '/listen' + (p.hostKey ? `?host=${encodeURIComponent(p.hostKey)}` : '');
    ul.appendChild(li);
  }
}
refreshNearby();
setInterval(() => document.visibilityState === 'visible' && refreshNearby(), 4000);

connect();
