// Finds other Share Audio servers on the local network.
//
// Every server broadcasts a small UDP beacon every few seconds and listens for
// everyone else's. Nothing to configure: start the server on two computers on
// the same Wi-Fi and each one lists the other (the listen page shows them all
// with a Connect button).

const dgram = require('dgram');
const os = require('os');
const crypto = require('crypto');

const DISCOVERY_PORT = Number(process.env.DISCOVERY_PORT) || 41820;
const BEACON_MS = 3000;
const EXPIRE_MS = 10000;

function broadcastAddresses() {
  const out = new Set(['255.255.255.255']);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal || !a.netmask) continue;
      const ip = a.address.split('.').map(Number);
      const mask = a.netmask.split('.').map(Number);
      out.add(ip.map((b, i) => (b & mask[i]) | (~mask[i] & 255)).join('.'));
    }
  }
  return [...out];
}

const isLoopback = (ip) => ip.startsWith('127.');

function startDiscovery({ port, name, getState, onFound }) {
  const id = crypto.randomBytes(6).toString('hex');
  const peers = new Map();
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });

  function announce(hello = false) {
    const msg = Buffer.from(JSON.stringify({ app: 'share-audio', v: 1, id, name, port, hello, ...getState() }));
    for (const addr of broadcastAddresses()) sock.send(msg, DISCOVERY_PORT, addr, () => {});
  }

  sock.on('error', (err) => console.warn('  discovery:', err.message));
  sock.on('message', (buf, rinfo) => {
    let m;
    try { m = JSON.parse(buf.toString()); } catch { return; }
    if (m.app !== 'share-audio' || m.id === id || !m.port) return;
    const prev = peers.get(m.id);
    // A server on this same computer can arrive via loopback; keep a LAN address if we have one.
    const address = prev && isLoopback(rinfo.address) && !isLoopback(prev.address) ? prev.address : rinfo.address;
    peers.set(m.id, {
      id: m.id,
      name: String(m.name || 'Share Audio').slice(0, 60),
      address,
      port: Number(m.port),
      hosts: (Array.isArray(m.hosts) ? m.hosts : []).slice(0, 20).map((h) => ({
        key: String(h.key || '').slice(0, 40),
        name: String(h.name || 'Player').slice(0, 40),
        room: String(h.room || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6) || null,
        title: String(h.title || '').slice(0, 200),
        playing: !!h.playing,
        listeners: Number(h.listeners) || 0,
      })),
      lastSeen: Date.now(),
    });
    if (!prev) onFound?.(peers.get(m.id));
    if (m.hello) announce();     // answer a newcomer right away instead of after the next beacon
  });

  sock.bind(DISCOVERY_PORT, () => {
    try { sock.setBroadcast(true); } catch {}
    announce(true);
    setInterval(() => announce(), BEACON_MS).unref();
  });

  return {
    id,
    announce,
    list() {
      const now = Date.now();
      for (const [k, p] of peers) if (now - p.lastSeen > EXPIRE_MS) peers.delete(k);
      return [...peers.values()].sort((a, b) => a.name.localeCompare(b.name));
    },
    close() { try { sock.close(); } catch {} },
  };
}

module.exports = { startDiscovery, DISCOVERY_PORT };
