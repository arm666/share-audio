// Listener pages: show "Now playing" in the phone's notifications and lock
// screen (and in Chrome's media controls on a computer), with the movie title
// and whether this device is connected. Pause there stops listening; play
// starts again.
//
// Browsers only show this for "real" media, and often not for WebRTC call
// audio. So while listening, a silent sound loops in a second <audio>
// element; the notification belongs to it.
//
// The text comes from the page itself: #np (title), #npFrom ("from …") and
// #connText (connection state), so both listen pages work unchanged.

const NowPlaying = (() => {
  const ms = 'mediaSession' in navigator ? navigator.mediaSession : null;
  const el = (id) => document.getElementById(id);
  let keepAlive = null;
  let artwork = [];
  let active = false;

  // 10 s of silence (8 kHz, 8-bit mono WAV). Short sounds (under ~5 s) get no notification.
  function silence() {
    const rate = 8000, n = rate * 10;
    const buf = new ArrayBuffer(44 + n), v = new DataView(buf);
    const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); v.setUint32(4, 36 + n, true); str(8, 'WAVE');
    str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, rate, true); v.setUint32(28, rate, true); v.setUint16(32, 1, true); v.setUint16(34, 8, true);
    str(36, 'data'); v.setUint32(40, n, true);
    new Uint8Array(buf, 44).fill(128);   // 8-bit silence
    return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
  }

  // The app icon, drawn once as a PNG (notifications need a bitmap).
  function drawArtwork() {
    const c = document.createElement('canvas');
    c.width = c.height = 512;
    const g = c.getContext('2d');
    g.fillStyle = '#e11d48';
    g.beginPath();
    if (g.roundRect) g.roundRect(0, 0, 512, 512, 128); else g.rect(0, 0, 512, 512);
    g.fill();
    g.fillStyle = g.strokeStyle = '#fff';
    g.beginPath(); g.arc(256, 256, 48, 0, Math.PI * 2); g.fill();
    g.lineWidth = 38; g.lineCap = 'round';
    for (const [r, from, to] of [[136, 0.72, 1.28], [136, -0.28, 0.28]]) {
      g.beginPath(); g.arc(256, 256, r, from * Math.PI, to * Math.PI); g.stroke();
    }
    c.toBlob((b) => {
      if (!b) return;
      artwork = [{ src: URL.createObjectURL(b), sizes: '512x512', type: 'image/png' }];
      refresh();
    }, 'image/png');
  }

  function refresh() {
    if (!ms || !active) return;
    const title = el('np')?.textContent.trim();
    const state = el('connText')?.textContent.trim() || '';
    const from = el('npFrom')?.textContent.trim().replace(/^from /, '') || '';
    ms.metadata = new MediaMetadata({
      title: title && title !== '—' ? title : 'Share Audio',
      artist: [state, from].filter(Boolean).join(' · '),
      album: 'Share Audio',
      artwork,
    });
  }

  function setHandlers() {
    const btn = () => el('startBtn');
    const listening = () => btn()?.classList.contains('on');
    const handlers = {
      play: () => { if (!listening()) btn().click(); },
      pause: () => { if (listening()) btn().click(); },
      stop: () => { if (listening()) btn().click(); },
    };
    for (const [action, fn] of Object.entries(handlers)) {
      try { ms.setActionHandler(action, fn); } catch {}
    }
    // Seeking makes no sense for a live stream.
    for (const action of ['seekbackward', 'seekforward', 'seekto', 'previoustrack', 'nexttrack']) {
      try { ms.setActionHandler(action, null); } catch {}
    }
  }

  // Follow the page's own text.
  const watch = () => {
    const obs = new MutationObserver(refresh);
    for (const id of ['np', 'npFrom', 'connText']) {
      if (el(id)) obs.observe(el(id), { childList: true, characterData: true, subtree: true });
    }
  };

  return {
    // Call from the tap that starts listening (browsers need a tap to play sound).
    start() {
      if (!ms) return;
      if (!keepAlive) {
        keepAlive = new Audio(silence());
        keepAlive.loop = true;
        keepAlive.setAttribute('playsinline', '');
        drawArtwork();
        setHandlers();
        watch();
      }
      active = true;
      keepAlive.play().catch(() => {});
      ms.playbackState = 'playing';
      refresh();
    },
    // Keep the notification, paused, so "play" there can start again.
    stop() {
      if (!ms || !keepAlive) return;
      keepAlive.pause();
      ms.playbackState = 'paused';
      refresh();
    },
  };
})();
