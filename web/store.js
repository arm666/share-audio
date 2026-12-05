// Everything the web version remembers lives in localStorage, under one prefix.
// All of a user's GitHub Pages projects share one origin (<user>.github.io), so
// "Clear" removes only this app's keys and leaves other sites' data alone.
//
// Keys (after the prefix):
//   room              this browser's player code (kept by Clear, so shared links keep working)
//   hostKey           local server version only: this player's id on the server (also kept)
//   volume, subStyle  local volume, subtitle appearance
//   lib               recently played files [{ id, name, size, duration, at }]
//   info:<id>         track list of a file (from ffmpeg)
//   pos:<id>          resume position
//   audio:<id>        chosen audio track
//   sub:<id>          chosen subtitle track, or "off"
//   vtt:<id>:<n>      subtitle track <n> as WebVTT text
//   recent, lastRoom  players a listener connected to [{ room, name, at }], and the last one

window.STORE_PREFIX = 'sa:';

const store = {
  get(k, def = null) {
    const v = localStorage.getItem(STORE_PREFIX + k);
    return v === null ? def : v;
  },
  // Returns false when the browser's storage is full.
  set(k, v) {
    try { localStorage.setItem(STORE_PREFIX + k, v); return true; } catch { return false; }
  },
  remove(k) { localStorage.removeItem(STORE_PREFIX + k); },
  getJSON(k, def = null) {
    try { const v = store.get(k); return v === null ? def : JSON.parse(v); } catch { return def; }
  },
  setJSON(k, v) { return store.set(k, JSON.stringify(v)); },
  keys(prefix = '') {
    const out = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(STORE_PREFIX + prefix)) out.push(k.slice(STORE_PREFIX.length));
    }
    return out;
  },
  // Approximate size in bytes (localStorage keeps UTF-16 strings).
  bytes(prefix = '') {
    let n = 0;
    for (const k of store.keys(prefix)) n += (k.length + (store.get(k) || '').length) * 2;
    return n;
  },
  clear({ keep = [] } = {}) {
    for (const k of store.keys()) if (!keep.includes(k)) store.remove(k);
  },
};
