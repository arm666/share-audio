// Shared helpers for host and listener pages.

// Ask Opus for stereo and a high bitrate. Applied to both offer and answer,
// because each side's fmtp line tells the other side what it can receive.
function tuneOpus(sdp) {
  const m = sdp.match(/a=rtpmap:(\d+) opus\/48000\/2/i);
  if (!m) return sdp;
  const pt = m[1];
  const extra = { stereo: '1', 'sprop-stereo': '1', maxaveragebitrate: '256000', useinbandfec: '1' };
  return sdp.replace(new RegExp(`a=fmtp:${pt} ([^\\r\\n]*)`), (line, params) => {
    const map = new Map(params.split(';').filter(Boolean).map((p) => p.trim().split('=')));
    for (const [k, v] of Object.entries(extra)) map.set(k, v);
    return `a=fmtp:${pt} ` + [...map].map(([k, v]) => `${k}=${v}`).join(';');
  });
}

function wsUrl() {
  return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host;
}

// LAN only: no STUN/TURN needed, host candidates are enough.
const RTC_CONFIG = { iceServers: [] };

// ---------- Readable titles ----------
// "Wicker (2026) (1080p AMZN WEB-DL x265 Ghost).mkv" -> "Wicker (2026)",
// "Street.Fighter.2026.1080p.WEB-DL.mkv" -> "Street Fighter (2026)",
// "Show.S01E02.720p.mkv" -> "Show S01E02". The full name stays in tooltips.
const RELEASE_TAG = /\b(\d{3,4}p|[48]k|x26[45]|h\.?26[45]|hevc|web-?(dl|rip)|blu-?ray|bdrip|brrip|hdrip|dvdrip|hdtv|remux|hdr(10)?|10bit|ddp?\d(\.\d)?|truehd|atmos|amzn|dsnp|hmax)\b/i;
function prettyTitle(name) {
  const full = String(name || '');
  let t = full.replace(/\.[a-z0-9]{2,4}$/i, '');
  if (!/\s/.test(t) && /[._]/.test(t)) t = t.replace(/[._]+/g, ' ');
  t = t.replace(/\[[^\]]*\]/g, ' ')                                         // [YTS] [1080p]
    .replace(/\([^)]*\)/g, (m) => (RELEASE_TAG.test(m) ? ' ' : m));       // (1080p WEB-DL …)
  const cut = t.search(RELEASE_TAG);
  if (cut > 0) {                                                            // "Title 2026 1080p WEB-DL …"
    let head = t.slice(0, cut);
    const ep = head.match(/^(.*?\bS\d{1,2}E\d{1,3}\b)/i);
    if (ep) head = ep[1];
    else {
      const year = [...head.matchAll(/\(?\b((?:19|20)\d\d)\b\)?/g)].filter((m) => m.index > 0).pop();
      if (year) head = `${head.slice(0, year.index).trim()} (${year[1]})`;
    }
    t = head;
  }
  t = t.replace(/[\s\-–]+$/, '').replace(/\s{2,}/g, ' ').trim();
  return t || full;
}

// ---------- Accordions ----------
// <details data-acc="name"> sections remember whether they are open.
for (const d of document.querySelectorAll('details[data-acc]')) {
  const key = 'sa:acc:' + d.dataset.acc;
  const saved = localStorage.getItem(key);
  if (saved !== null) d.open = saved === '1';
  d.addEventListener('toggle', () => localStorage.setItem(key, d.open ? '1' : '0'));
}

// Open a section and bring it into view.
function openSection(id) {
  const el = document.getElementById(id);
  if (!el) return;
  if (el.tagName === 'DETAILS') el.open = true;
  el.scrollIntoView({ behavior: 'smooth', block: 'start' });
}
for (const a of document.querySelectorAll('a[data-open]')) {
  a.addEventListener('click', (e) => { e.preventDefault(); openSection(a.getAttribute('href').slice(1)); });
}
