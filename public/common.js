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
