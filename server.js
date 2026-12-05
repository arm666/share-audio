// Share Audio – LAN server
// Serves the host (video player) and listener pages, relays WebRTC signaling
// over WebSocket, and relays raw PCM audio for listeners that can't use WebRTC.

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { WebSocketServer } = require('ws');
const media = require('./media');
const qr = require('./qr');
const { startDiscovery } = require('./discovery');

const PORT = Number(process.env.PORT) || 8080;
const PUBLIC = path.join(__dirname, 'public');
const WEB = path.join(__dirname, 'web');
const MODULES = path.join(__dirname, 'node_modules');

// The player page shares its player with the web version (web/), and uses
// PeerJS and ffmpeg.wasm from node_modules. /web/ serves the whole web
// version too (its listen page connects by player code).
const FROM_WEB = new Set(['store.js', 'live-audio.js', 'host.js', 'player.js', 'web.css']);
const SHARED = new Set(['style.css', 'icons.svg', 'common.js', 'shortcuts.js', 'subtitle-style.js', 'now-playing.js']);
const VENDOR = [
  ['vendor/peerjs.min.js', path.join(MODULES, 'peerjs/dist/peerjs.min.js')],
  ['vendor/ffmpeg/', path.join(MODULES, '@ffmpeg/ffmpeg/dist/esm/')],
  ['vendor/ffmpeg-core/', path.join(MODULES, '@ffmpeg/core/dist/esm/')],
];

// The QR code generator, wrapped for the browser.
const QR_JS = `(function(){const module={};${fs.readFileSync(path.join(__dirname, 'qr.js'), 'utf8')};window.QR=module.exports;})();`;

const inside = (dir, rel) => {
  const base = dir.endsWith(path.sep) ? dir : dir + path.sep;
  const f = path.normalize(path.join(base, rel));
  return f.startsWith(base) ? f : null;
};

// URL path (without the leading slash) -> file, or null.
function resolveStatic(rel) {
  for (const [prefix, target] of VENDOR) {
    if (rel === prefix) return target;
    if (prefix.endsWith('/') && rel.startsWith(prefix)) return inside(target, rel.slice(prefix.length));
  }
  if (rel.startsWith('web/')) {
    const r = rel.slice(4) || 'index.html';
    if (SHARED.has(r)) return path.join(PUBLIC, r);
    if (r.startsWith('vendor/')) return resolveStatic(r);
    return inside(WEB, r);
  }
  if (FROM_WEB.has(rel)) return path.join(WEB, rel);
  return inside(PUBLIC, rel);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.mp4': 'video/mp4',
};

// Private LAN ranges first (what phones on the same Wi-Fi can reach); VPN
// addresses such as Tailscale's 100.64/10 last.
function addressKind(ip) {
  const [a, b] = ip.split('.').map(Number);
  if (a === 192 && b === 168) return 'lan';
  if (a === 10 || (a === 172 && b >= 16 && b <= 31)) return 'lan';
  if (a === 100 && b >= 64 && b <= 127) return 'vpn';
  if (a === 169 && b === 254) return 'link-local';
  return 'other';
}
const KIND_ORDER = { lan: 0, other: 1, vpn: 2, 'link-local': 3 };

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal) out.push(a.address);
    }
  }
  return out.sort((x, y) => KIND_ORDER[addressKind(x)] - KIND_ORDER[addressKind(y)]);
}

function sh(cmd, args) {
  try { return require('child_process').execFileSync(cmd, args, { encoding: 'utf8', timeout: 2000 }).trim(); } catch { return ''; }
}

// "Arm's MacBook Pro" rather than "arms-MacBook-Pro.local".
const SERVER_NAME = (process.env.NAME ||
  (process.platform === 'darwin' && sh('scutil', ['--get', 'ComputerName'])) ||
  os.hostname().replace(/\.local$/, '').replace(/[-_]+/g, ' ')).slice(0, 60);

// Bonjour name (macOS answers <LocalHostName>.local on the LAN by itself).
const MDNS_HOST = process.platform === 'darwin' ? sh('scutil', ['--get', 'LocalHostName']) : '';

function listenUrls() {
  const urls = lanAddresses().map((ip) => ({ url: `http://${ip}:${PORT}/listen`, kind: addressKind(ip) }));
  if (MDNS_HOST) urls.push({ url: `http://${MDNS_HOST}.local:${PORT}/listen`, kind: 'mdns' });
  return urls;
}

const json = (res, obj, status = 200) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
};

// ---------- HTTP ----------
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  let p = url.pathname;

  if (p === '/api/info') {
    json(res, { id: discovery.id, name: SERVER_NAME, port: PORT, urls: listenUrls() });
    return;
  }

  // Every player on this server and on every other Share Audio server seen on
  // the network. A server with no player open is listed once as idle.
  if (p === '/api/peers') {
    const servers = [
      { id: discovery.id, name: SERVER_NAME, address: null, port: PORT, self: true, ...serverState() },
      ...discovery.list(),
    ];
    const players = [];
    for (const sv of servers) {
      const base = { serverId: sv.id, server: sv.name, address: sv.address, port: sv.port, self: !!sv.self };
      if (!sv.hosts?.length) {
        players.push({ ...base, id: sv.id, hostKey: null, name: sv.name, idle: true, title: '', playing: false, listeners: 0 });
      }
      for (const h of sv.hosts || []) {
        players.push({ ...base, id: `${sv.id}:${h.key}`, hostKey: h.key, room: h.room || null, name: h.name, idle: false,
          title: h.title || '', playing: !!h.playing, listeners: h.listeners || 0 });
      }
    }
    json(res, { serverId: discovery.id, serverName: SERVER_NAME, players });
    return;
  }

  if (p === '/api/qr') {
    const text = url.searchParams.get('text') || '';
    if (!text || text.length > 200) { res.writeHead(400).end(); return; }
    let svg;
    try { svg = qr.toSvg(text); } catch { res.writeHead(400).end(); return; }
    res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'max-age=3600' });
    res.end(svg);
    return;
  }

  if (p.startsWith('/api/media') || p.startsWith('/media/')) {
    media.handle(req, res, url);
    return;
  }

  if (p === '/qr.js' || p === '/web/qr.js') {
    res.writeHead(200, { 'Content-Type': MIME['.js'], 'Cache-Control': 'no-store' });
    res.end(QR_JS);
    return;
  }
  if (p === '/web') { res.writeHead(301, { Location: '/web/' }).end(); return; }
  if (p === '/') p = '/host.html';
  if (p === '/listen') p = '/listen.html';

  let file = null;
  try { file = resolveStatic(decodeURIComponent(p).slice(1)); } catch {}
  if (!file) {
    res.writeHead(403).end();
    return;
  }
  // ffmpeg.wasm is large and never changes: let the browser keep it.
  const cache = file.startsWith(MODULES) ? 'max-age=86400' : 'no-store';
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': cache,
    });
    res.end(data);
  });
});

// ---------- WebSocket (signaling + PCM fallback relay) ----------
// Any number of devices can be a player ("host") at once: this computer, a
// phone, a tablet… Each player has a stable key (kept in that browser's
// localStorage) and its own listeners. A listener picks a player by key, or
// gets the best available one.
const wss = new WebSocketServer({ server, maxPayload: 4 * 1024 * 1024 });

const hosts = new Map();       // key -> { ws, key, name, meta, format, since }
const listeners = new Map();   // id  -> { ws, name, mode, hostKey, explicit }
let nextId = 1;

// A player's code (see web/host.js), so the listen page can find it here by code.
const cleanRoom = (r) => String(r || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6) || null;

const isLoopbackAddr = (a) => /^(::1|127\.|::ffff:127\.)/.test(a || '');

const send = (ws, msg) => {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
};

function hostInfo(h) {
  return {
    key: h.key,
    name: h.name,
    room: h.room,
    title: h.meta.title,
    playing: h.meta.playing,
    listeners: [...listeners.values()].filter((l) => l.hostKey === h.key).length,
  };
}

function serverState() {
  return { hosts: [...hosts.values()].map(hostInfo) };
}

// Tell the network promptly when something visible changes (debounced).
let announceTimer = null;
function announceSoon() {
  clearTimeout(announceTimer);
  announceTimer = setTimeout(() => discovery.announce(), 300);
}

function listenersOf(key) {
  return [...listeners.entries()].filter(([, l]) => l.hostKey === key);
}

function sendRoster(key) {
  announceSoon();
  const h = hosts.get(key);
  if (!h) return;
  const mine = listenersOf(key);
  send(h.ws, {
    type: 'roster',
    listeners: mine.map(([id, l]) => ({ id, name: l.name, mode: l.mode })),
    wsListeners: mine.filter(([, l]) => l.mode === 'ws').length,
  });
}

// Best player for someone who didn't ask for one: a playing one, else the newest.
function pickHost() {
  const all = [...hosts.values()];
  return (all.find((h) => h.meta.playing) || all.sort((a, b) => b.since - a.since)[0])?.key || null;
}

// Connect listener `id` to player `key` (or to nothing when key is null).
function attach(id, key) {
  const l = listeners.get(id);
  if (!l) return;
  const old = l.hostKey && hosts.get(l.hostKey);
  if (old && l.hostKey !== key) {
    send(old.ws, { type: 'listener-left', id });
    sendRoster(old.key);
  }
  l.hostKey = key;
  const h = key && hosts.get(key);
  send(l.ws, {
    type: 'host-status',
    online: !!h,
    host: h ? { key: h.key, name: h.name } : null,
  });
  send(l.ws, h ? h.meta : { type: 'meta', title: '', playing: false });
  if (h) {
    if (h.format) send(l.ws, h.format);
    send(h.ws, { type: 'listener-joined', id, name: l.name, mode: l.mode });
    sendRoster(key);
  }
  announceSoon();
}

wss.on('connection', (ws, req) => {
  let role = null;
  let id = null;        // listener id
  let hostKey = null;   // host key
  const remote = req.socket.remoteAddress;

  ws.on('message', (raw, isBinary) => {
    // Binary frames = PCM audio from a host -> its WebSocket-mode listeners
    if (isBinary) {
      if (role !== 'host') return;
      for (const [, l] of listenersOf(hostKey)) {
        if (l.mode === 'ws' && l.ws.readyState === 1 && l.ws.bufferedAmount < 1024 * 1024) {
          l.ws.send(raw, { binary: true });
        }
      }
      return;
    }

    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }

    switch (msg.type) {
      case 'join-host': {
        role = 'host';
        hostKey = String(msg.key || `h${nextId++}`).slice(0, 40);
        // The player page on the server computer is named after the computer;
        // other devices use the name they send ("iPhone", "Android"…).
        const name = isLoopbackAddr(remote) ? SERVER_NAME : String(msg.name || 'Player').slice(0, 40);
        const prev = hosts.get(hostKey);
        if (prev && prev.ws !== ws) {           // same browser opened the player again
          send(prev.ws, { type: 'replaced' });
          prev.ws.close();
        }
        hosts.set(hostKey, {
          ws, key: hostKey, name, since: Date.now(), room: cleanRoom(msg.room),
          meta: { type: 'meta', title: '', playing: false }, format: null,
        });
        send(ws, { type: 'host-welcome', key: hostKey, name, server: SERVER_NAME });
        // Bring in listeners waiting for this player, or for any player.
        for (const [lid, l] of listeners) {
          if (l.hostKey === hostKey || (!l.explicit && !hosts.has(l.hostKey))) attach(lid, hostKey);
        }
        sendRoster(hostKey);
        break;
      }

      case 'join-listener': {
        role = 'listener';
        id = String(nextId++);
        const mode = msg.mode === 'ws' ? 'ws' : 'webrtc';
        const wanted = msg.hostKey ? String(msg.hostKey) : null;
        listeners.set(id, {
          ws, mode, explicit: !!wanted, hostKey: null,
          name: String(msg.name || `Device ${id}`).slice(0, 40),
        });
        send(ws, { type: 'welcome', id, server: { id: discovery.id, name: SERVER_NAME } });
        attach(id, wanted || pickHost());
        break;
      }

      case 'set-mode': {
        if (role !== 'listener') return;
        const l = listeners.get(id);
        if (!l) return;
        l.mode = msg.mode === 'ws' ? 'ws' : 'webrtc';
        const h = hosts.get(l.hostKey);
        if (!h) return;
        if (l.mode === 'ws' && h.format) send(ws, h.format);
        send(h.ws, { type: 'listener-mode', id, mode: l.mode });
        sendRoster(h.key);
        break;
      }

      case 'signal': {
        // host <-> listener WebRTC signaling, only within one player's group
        if (role === 'host') {
          const l = listeners.get(String(msg.to));
          if (l && l.hostKey === hostKey) send(l.ws, { type: 'signal', data: msg.data });
        } else if (role === 'listener') {
          const h = hosts.get(listeners.get(id)?.hostKey);
          if (h) send(h.ws, { type: 'signal', from: id, data: msg.data });
        }
        break;
      }

      case 'room': {
        const h = role === 'host' && hosts.get(hostKey);
        if (!h || h.ws !== ws) return;
        h.room = cleanRoom(msg.room);
        announceSoon();
        break;
      }

      case 'meta': {
        const h = role === 'host' && hosts.get(hostKey);
        if (!h || h.ws !== ws) return;
        h.meta = {
          type: 'meta', title: String(msg.title || '').slice(0, 300), playing: !!msg.playing,
          // audio tracks listeners can pick, and the one the player uses
          tracks: (Array.isArray(msg.tracks) ? msg.tracks : []).slice(0, 20)
            .filter((t) => Number.isInteger(t?.index)).map((t) => ({ index: t.index, label: String(t.label || '').slice(0, 80) })),
          track: Number.isInteger(msg.track) ? msg.track : null,
        };
        for (const [, l] of listenersOf(hostKey)) send(l.ws, h.meta);
        announceSoon();
        break;
      }

      case 'pcm-format': {
        const h = role === 'host' && hosts.get(hostKey);
        if (!h || h.ws !== ws) return;
        h.format = { type: 'pcm-format', sampleRate: msg.sampleRate, channels: msg.channels };
        for (const [, l] of listenersOf(hostKey)) if (l.mode === 'ws') send(l.ws, h.format);
        break;
      }

      case 'track': {
        // listener picks an audio track (null = same as the player)
        const l = role === 'listener' && listeners.get(id);
        const h = l && hosts.get(l.hostKey);
        if (h) send(h.ws, { type: 'listener-track', id, stream: Number.isInteger(msg.stream) ? msg.stream : null });
        break;
      }

      case 'request-reconnect': {
        // listener asks its host for a fresh WebRTC offer
        const l = role === 'listener' && listeners.get(id);
        const h = l && hosts.get(l.hostKey);
        if (h) send(h.ws, { type: 'listener-joined', id, name: l.name, mode: l.mode });
        break;
      }
    }
  });

  ws.on('close', () => {
    if (role === 'host' && hosts.get(hostKey)?.ws === ws) {
      hosts.delete(hostKey);
      // Listeners who chose this player wait for it to come back; the rest
      // move to another player if there is one.
      const next = pickHost();
      for (const [lid, l] of listeners) {
        if (l.hostKey !== hostKey) continue;
        if (l.explicit || !next) {
          send(l.ws, { type: 'host-status', online: false, host: null });
          send(l.ws, { type: 'meta', title: '', playing: false });
        } else attach(lid, next);
      }
      announceSoon();
    } else if (role === 'listener' && id) {
      const l = listeners.get(id);
      listeners.delete(id);
      const h = l && hosts.get(l.hostKey);
      if (h) {
        send(h.ws, { type: 'listener-left', id });
        sendRoster(h.key);
      }
      announceSoon();
    }
  });
});

// keep-alive so idle phones/routers don't drop sockets
setInterval(() => {
  for (const c of wss.clients) if (c.readyState === 1) c.ping();
}, 20000);

const discovery = startDiscovery({
  port: PORT,
  name: SERVER_NAME,
  getState: serverState,
  onFound: (p) => console.log(`  Found "${p.name}" on the network: http://${p.address}:${p.port}/listen`),
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n  Share Audio is running as "${SERVER_NAME}"\n`);
  console.log(`  Host (video player):  http://localhost:${PORT}/`);
  const urls = listenUrls();
  if (urls.length) {
    console.log('  Listeners open:');
    for (const u of urls) console.log(`                        ${u.url}${u.kind === 'vpn' ? '   (VPN)' : ''}`);
  } else {
    console.log('  (No LAN address found – are you connected to Wi-Fi?)');
  }
  console.log('\n  Searching the network for other Share Audio players…');
  const ff = media.findFfmpeg();
  console.log(ff
    ? `\n  ffmpeg: ${ff} (converts files a browser can't show, such as MKV in Safari)`
    : '\n  ffmpeg: not found (optional: only needed to convert files a browser can\'t show, such as MKV in Safari)');
  console.log('  AC3, E-AC3, DTS and TrueHD audio is decoded in the browser while it plays.');
  console.log('');
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { media.shutdown(); discovery.close(); process.exit(0); });
}
