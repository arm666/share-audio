// VLC-style keyboard shortcuts, on-screen display and local volume control.
//
//   Space            play / pause
//   ← / →            back / forward 10 s
//   ⌥ + ← / →        back / forward 1 min
//   ⇧ + ← / →        back / forward 3 s
//   ↑ / ↓ (or ⌘)     volume up / down 5 %
//   M                mute this computer
//   F                fullscreen
//   V                next subtitle track (incl. off)
//   B                next audio track
//   [ / ] / =        slower / faster / normal speed
//   ?                show the shortcut list

const SEEK = { plain: 10, alt: 60, shift: 3 };
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// ---------- On-screen display ----------
let osdTimer;
function osd(text) {
  const el = $('osd');
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(osdTimer);
  osdTimer = setTimeout(() => el.classList.remove('show'), 1000);
}

const hasMedia = () => !!video.currentSrc && Number.isFinite(video.duration);

// ---------- Actions ----------
function seekBy(sec) {
  if (!hasMedia()) return;
  const t = clamp(video.currentTime + sec, 0, Math.max(0, video.duration - 0.25));
  video.currentTime = t;
  const step = Math.abs(sec) >= 60 ? `${Math.abs(sec) / 60} min` : `${Math.abs(sec)} s`;
  osd(`${sec > 0 ? '⏩ +' : '⏪ −'}${step}   ${fmtTime(t)} / ${fmtTime(video.duration)}`);
}

function togglePlay() {
  if (!video.currentSrc) return;
  if (video.paused) { video.play().catch(() => {}); osd('▶ Play'); }
  else { video.pause(); osd('⏸ Pause'); }
}

const SPEAKER = '<path d="M3 9v6h4l5 4V5L7 9H3z" fill="currentColor"/>';
const ICONS = {
  off: SPEAKER + '<path d="M16 9l5 6M21 9l-5 6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
  low: SPEAKER + '<path d="M15.5 9.5a3.5 3.5 0 010 5" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round"/>',
  high: SPEAKER + '<path d="M15.5 9.5a3.5 3.5 0 010 5M18 7a7 7 0 010 10" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round"/>',
};

function renderVolume() {
  $('volSlider').value = localVolume;
  const level = localMuted || localVolume === 0 ? 'off' : localVolume < 0.5 ? 'low' : 'high';
  $('muteBtn').innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">${ICONS[level]}</svg>`;
  applyMonitorGain();
}

function setVolume(v) {
  localVolume = Math.round(clamp(v, 0, 1) * 100) / 100;
  localMuted = false;
  localStorage.setItem((window.STORE_PREFIX || '') + 'volume', localVolume);
  renderVolume();
  osd(`Volume ${Math.round(localVolume * 100)}%`);
}

function toggleMute() {
  localMuted = !localMuted;
  renderVolume();
  osd(localMuted ? '🔇 Muted' : `Volume ${Math.round(localVolume * 100)}%`);
}

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else $('stage').requestFullscreen().catch(() => {});
}

function setSpeed(rate) {
  if (!video.currentSrc) return;
  video.playbackRate = clamp(Math.round(rate * 100) / 100, 0.25, 3);
  osd(`Speed ${video.playbackRate}×`);
}

// Move a <select> to its next enabled option and act on it, wrapping around.
function cycleSelect(sel, label) {
  if (sel.hidden) { osd(`No other ${label}`); return; }
  const opts = [...sel.options];
  const start = sel.selectedIndex;
  for (let i = 1; i <= opts.length; i++) {
    const o = opts[(start + i) % opts.length];
    if (!o.disabled) {
      if (o.index === start) break;
      sel.value = o.value;
      sel.dispatchEvent(new Event('change'));
      osd(`${label[0].toUpperCase() + label.slice(1)}: ${o.textContent}`);
      return;
    }
  }
  osd(`No other ${label}`);
}

// ---------- Keyboard ----------
// Capture phase + preventDefault, so the video's built-in key handling doesn't
// also seek/toggle (which would double every action).
window.addEventListener('keydown', (e) => {
  if (e.target.closest?.('#subPanel')) return;   // let the style panel's own controls use the keys
  const tag = e.target.tagName;
  if (tag === 'INPUT' && e.target.type !== 'range' && e.target.type !== 'checkbox') return;
  if (tag === 'TEXTAREA' || tag === 'SELECT' || e.target.isContentEditable) return;
  if (e.ctrlKey) return;
  // ⌘ is only used with ↑/↓ (VLC's Mac volume keys); leave ⌘+other keys to the browser.
  if (e.metaKey && e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;

  let handled = true;
  switch (e.key) {
    case ' ':
      if (tag === 'BUTTON') { handled = false; break; } // let Space press a focused button
      togglePlay();
      break;
    case 'ArrowRight':
    case 'ArrowLeft': {
      const step = e.altKey ? SEEK.alt : e.shiftKey ? SEEK.shift : SEEK.plain;
      seekBy(e.key === 'ArrowRight' ? step : -step);
      break;
    }
    case '?': toggleKeys(); break;
    case 'ArrowUp': setVolume(localVolume + 0.05); break;
    case 'ArrowDown': setVolume(localVolume - 0.05); break;
    default:
      if (e.altKey || e.metaKey) { handled = false; break; }
      switch (e.code) {
        case 'KeyM': toggleMute(); break;
        case 'KeyF': toggleFullscreen(); break;
        case 'KeyV': cycleSelect($('subSel'), 'subtitles'); break;
        case 'KeyB': cycleSelect($('trackSel'), 'audio track'); break;
        case 'BracketLeft': setSpeed(video.playbackRate - 0.25); break;
        case 'BracketRight': setSpeed(video.playbackRate + 0.25); break;
        case 'Equal': setSpeed(1); break;
        default: handled = false;
      }
  }
  if (handled) {
    e.preventDefault();
    e.stopPropagation();
  }
}, true);

// ---------- Shortcut list ----------
function toggleKeys() {
  const d = $('keysDialog');
  if (d.open) d.close(); else d.showModal();
}
$('keysBtn').onclick = toggleKeys;
$('keysClose').onclick = () => $('keysDialog').close();
$('keysDialog').addEventListener('click', (e) => { if (e.target === $('keysDialog')) $('keysDialog').close(); });

// ---------- Mouse ----------
$('volSlider').addEventListener('input', () => setVolume(Number($('volSlider').value)));
$('muteBtn').addEventListener('click', toggleMute);

// Keep keyboard focus off the video and controls after a click, so there's no
// focus ring and Space/arrows always reach the shortcuts above.
for (const el of [video, $('muteBtn'), $('volSlider'), $('monitor')]) {
  el.addEventListener('mouseup', () => setTimeout(() => el.blur(), 0));
}

// Double-click the picture for fullscreen of the whole stage (keeps the OSD).
video.addEventListener('dblclick', (e) => { e.preventDefault(); toggleFullscreen(); });

renderVolume();
