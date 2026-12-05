// Local server version only: what the Node server adds to the player page.
//
// - Listeners on the same Wi-Fi connect through this server (WebSocket
//   signaling, no internet needed), with raw PCM over WebSocket as a fallback
//   when WebRTC can't connect.
// - The invite card lists this computer's addresses; clicking one shows its QR code.
// - Other players on the network are listed under "Other players nearby".
//
// The player code (PeerJS, host.js) keeps working alongside, for listeners on
// other networks.

(() => {
  // A stable id on the server for this browser's player, so listeners who
  // picked it find it again after a reload.
  let hostKey = store.get('hostKey');
  if (!hostKey) {
    hostKey = Math.random().toString(36).slice(2, 10);
    store.set('hostKey', hostKey);
  }

  let ws = null;
  let wsListeners = 0;
  let roster = [];                // [{ id, name, mode }] from the server
  const rtc = new Map();          // listener id -> RTCPeerConnection
  const wants = new Map();        // listener id -> audio track it asked for
  let pcmTap = null;
  let audioRate = 0;

  const sendJSON = (msg) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); };
  const playing = () => !video.paused && !!video.currentSrc;

  addTransport({
    roster: () => roster.map((l) => {
      if (l.mode !== 'webrtc') return { name: l.name, state: 'ok', label: 'Listening' };
      const s = rtc.get(l.id)?.connectionState || 'new';
      return {
        name: l.name,
        state: s === 'connected' ? 'ok' : s === 'failed' || s === 'disconnected' ? 'bad' : 'warn',
        label: s === 'connected' ? 'Listening' : s === 'new' || s === 'connecting' ? 'Connecting…' : `WebRTC · ${s}`,
      };
    }),
    sendMeta: (msg) => sendJSON({ type: 'meta', title: msg.title, playing: msg.playing, tracks: msg.tracks, track: msg.track }),
    peers: () => [...rtc].map(([id, pc]) => [pc, wants.get(id) ?? null]),
    onRoom: (code) => sendJSON({ type: 'room', room: code }),
    onAudio: (ctx, mix) => {
      // PCM for WebSocket listeners. A ScriptProcessor only runs while it
      // reaches the speakers, so route it through a muted gain.
      pcmTap = ctx.createScriptProcessor(2048, 2, 2);
      const mute = ctx.createGain();
      mute.gain.value = 0;
      mix.connect(pcmTap);
      pcmTap.connect(mute).connect(ctx.destination);
      pcmTap.onaudioprocess = onPcm;
      audioRate = ctx.sampleRate;
      sendJSON({ type: 'pcm-format', sampleRate: audioRate, channels: 2 });
    },
  });

  function onPcm(e) {
    if (wsListeners === 0 || video.paused || !ws || ws.readyState !== 1) return;
    if (ws.bufferedAmount > 512 * 1024) return;   // don't pile up if the network stalls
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

  // ---------- Connection to this server ----------
  // The pill at the top shows this connection; the player code's state is
  // shown under the code instead.
  peerStatus = (state) => {
    const el = $('codeDot');
    el.className = 'dot ' + state;
    el.title = state === 'ok' ? 'Code works on any network'
      : state === 'bad' ? 'No internet: the code works again when it\'s back' : 'Connecting…';
  };
  peerStatus(peer?.open ? 'ok' : 'warn');

  function connect() {
    ws = new WebSocket(wsUrl());
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      setConn('ok', 'Server connected');
      sendJSON({ type: 'join-host', key: hostKey, name: myName, room });
      if (audioRate) sendJSON({ type: 'pcm-format', sampleRate: audioRate, channels: 2 });
      sendMeta();
    };
    ws.onclose = () => {
      setConn('bad', 'Server disconnected – retrying…');
      for (const pc of rtc.values()) pc.close();
      rtc.clear();
      roster = [];
      renderRoster();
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
          wants.delete(msg.id);
          break;
        case 'listener-track':
          wants.set(msg.id, Number.isInteger(msg.stream) ? msg.stream : null);
          retrackListeners();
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
          myName = msg.name;   // listeners who use the code see this name too
          sendMeta();
          $('serverName').textContent = msg.name === msg.server ? msg.name : `${msg.name} · via ${msg.server}`;
          document.title = `Share Audio – ${msg.name}`;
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
    audioGraph();   // the stream track exists even while the context waits for a gesture
    closePeer(id);
    const pc = new RTCPeerConnection(RTC_CONFIG);
    rtc.set(id, pc);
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
    if (wants.get(id) != null) retrackListeners();
  }

  async function onSignal(id, data) {
    const pc = rtc.get(id);
    if (!pc) return;
    try {
      if (data.sdp) await pc.setRemoteDescription(data.sdp);
      else if (data.candidate) await pc.addIceCandidate(data.candidate);
    } catch (err) {
      console.warn('signal error', id, err);
    }
  }

  function closePeer(id) {
    const pc = rtc.get(id);
    if (pc) { pc.close(); rtc.delete(id); }
    renderRoster();
  }

  // ---------- Invite: this computer's addresses ----------
  const KIND_LABEL = { lan: 'Wi-Fi', vpn: 'VPN', mdns: 'Name', other: '', 'link-local': '' };
  let address = `${location.origin}/listen`;
  // The QR code and Copy buttons open the listen page already set to this player.
  const linkFor = (url) => `${url}?host=${encodeURIComponent(hostKey)}`;
  inviteUrl = () => linkFor(address);

  function choose(url) {
    address = url;
    renderInvite();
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
      row.onclick = () => choose(url);
      const btn = row.querySelector('button');
      btn.onclick = (e) => {
        e.stopPropagation();
        navigator.clipboard?.writeText(linkFor(url));
        flashCopied(btn);
      };
      box.appendChild(row);
    }
    choose(urls[0].url);
  }).catch(() => {});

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
      const dup = list.filter((o) => o.name === p.name).length > 1;
      li.innerHTML = `<span class="avatar">${icon(deviceIcon(p.name))}</span>` +
        '<div class="li-text"><div class="li-name"></div><div class="li-meta"></div></div>' +
        `<a class="btn sm" target="_blank" rel="noopener">${icon('headphones')}Listen</a>`;
      li.querySelector('.li-name').textContent = p.name;
      li.querySelector('.li-meta').textContent = (dup ? `Port ${p.port} · ` : '') + (p.idle ? 'Idle'
        : p.title ? `${p.playing ? 'Playing' : 'Paused'} · ${prettyTitle(p.title)}` : 'Ready');
      li.title = `${p.name} — on ${p.server}`;
      li.querySelector('a').href = origin + '/listen' + (p.hostKey ? `?host=${encodeURIComponent(p.hostKey)}` : '');
      ul.appendChild(li);
    }
  }
  refreshNearby();
  setInterval(() => document.visibilityState === 'visible' && refreshNearby(), 4000);

  renderInvite();
  connect();
})();
