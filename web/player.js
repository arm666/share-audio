// Player (web version): opening files, live decoding of audio the browser
// can't play, audio-track and subtitle pickers, "Recently played", resume
// position, and clearing what's saved. host.js owns the audio graph and the
// connections to listeners.
//
// Nothing is uploaded or converted. Files are read in place; the only things
// saved are small notes in localStorage (see store.js).

let currentTitle = '';        // read by host.js for "now playing"
let token = 0;                // bumps whenever a new file loads; stale async work stops
let audioCheckFrom = null;    // currentTime when we started watching for decoded audio

// The file being played:
// { file, key, id, url, info, live, converted, audioStream, subStream, subUrls{stream:blobUrl} }
// `converted` is set by the local server version (public/convert.js) while it
// plays a converted copy instead of the file itself.
let cur = null;

const decoder = new FileDecoder();   // live audio + track listing
const live = new LiveAudio(video);

// Containers whose track list we read up front. Others (MP4, WebM…) are only
// examined if they play without sound, so they don't need the ffmpeg download.
const PROBE_FIRST = /\.(mkv|mka|avi|ts|m2ts|mts|wmv|flv|vob|mpg|mpeg|dts|ac3|eac3|thd)$/i;

const LOADING_DECODER = 'Loading the audio decoder (about 30 MB, only the first time)…';

function fmtTime(s) {
  s = Math.round(s || 0);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
}
function fmtDuration(s) {
  const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60);
  return h ? `${h}h ${m}m` : `${m}m`;
}
function fmtBytes(b) {
  return b >= 1e9 ? (b / 1e9).toFixed(1) + ' GB' : b >= 1e6 ? (b / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1e3)) + ' KB';
}

// Short stable id for a file: name, size and date, hashed (FNV-1a, two seeds).
function fileId(key) {
  let a = 0x811c9dc5, b = 0x01000193 ^ 0x5bd1e995;
  for (let i = 0; i < key.length; i++) {
    const c = key.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c, 0x5bd1e995) >>> 0;
  }
  return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0');
}

// ---------- Notices ----------
function showNotice(kind, text, progress, html = false) {
  const n = $('notice');
  n.hidden = false;
  n.className = 'notice ' + (kind || '');
  $('noticeText')[html ? 'innerHTML' : 'textContent'] = text;
  $('noticeMeter').hidden = progress == null;
  if (progress != null) $('noticeBar').style.width = Math.round(progress * 100) + '%';
}
function hideNotice() { $('notice').hidden = true; }
function flashNotice(text, html = false) {
  showNotice('ok', text, null, html);
  const mine = $('noticeText').innerHTML;
  setTimeout(() => { if ($('noticeText').innerHTML === mine) hideNotice(); }, 6000);
}

// ---------- Opening a file ----------
function resetItem() {
  token++;
  live.stop();
  stopListenerTracks();
  if (elementGain) elementGain.gain.value = 1;
  if (cur?.url) URL.revokeObjectURL(cur.url);
  clearSubtitles();
  for (const u of Object.values(cur?.subUrls || {})) URL.revokeObjectURL(u);
  hideNotice();
  audioCheckFrom = null;
  $('trackSel').hidden = $('subSel').hidden = $('fixBtn').hidden = true;
  $('drop').classList.add('hidden');
  document.body.classList.add('has-file');
}

function setTitle(t) {
  currentTitle = prettyTitle(t);
  $('title').textContent = currentTitle;
  $('title').title = t;
  sendMeta();
  retrackListeners();   // a new file: everyone back to its main track
}

async function loadFile(file) {
  if (!file) return;
  resumeAudio();
  resetItem();
  const t = token;
  const key = `${file.name}|${file.size}|${file.lastModified}`;
  const id = fileId(key);
  cur = { file, key, id, url: URL.createObjectURL(file), info: store.getJSON('info:' + id), live: false,
    audioStream: null, subStream: null, subUrls: {} };
  setTitle(file.name);
  remember();

  video.src = cur.url;
  resumeOnLoad();
  video.play().catch(() => {});
  renderPickers();

  if (cur.info) chooseAudio(t);
  else if (PROBE_FIRST.test(file.name)) await probe(t);
}

// List the file's audio and subtitle tracks (reads only the start of the file).
async function probe(t) {
  if (cur.info) return cur.info;
  try {
    const loadingNote = !decoder.loaded;
    if (loadingNote) showNotice('', LOADING_DECODER);
    await decoder.open(cur.file);
    const info = await decoder.probe();
    if (t !== token) return null;
    cur.info = info;
    if (info.audio.length || info.subs.length) store.setJSON('info:' + cur.id, info);
    sendMeta();   // listeners can now choose among the tracks
    remember();
    if (loadingNote && $('noticeText').textContent === LOADING_DECODER) hideNotice();
    renderPickers();
    chooseAudio(t);
    return info;
  } catch (err) {
    if (t !== token) return null;
    console.warn('probe failed', err);
    showNotice('error', 'Could not read this file\'s tracks: ' + err.message);
    return null;
  }
}

// ---------- Audio: native or decoded live ----------
// The track the browser plays by itself: the default one, else the first.
function nativeTrack() {
  const audio = cur?.info?.audio || [];
  return audio.find((a) => a.default) || audio[0] || null;
}

function preferredAudio() {
  const audio = cur?.info?.audio || [];
  if (!audio.length) return null;
  const saved = Number(store.get('audio:' + cur.id));
  if (audio.some((a) => a.index === saved)) return saved;
  return nativeTrack().index;
}

function chooseAudio(t) {
  const stream = preferredAudio();
  if (stream == null) return;
  setAudioTrack(stream, t);
}

async function setAudioTrack(stream, t = token) {
  const track = cur.info.audio.find((a) => a.index === stream);
  cur.audioStream = stream;
  store.set('audio:' + cur.id, stream);
  renderPickers();
  sendMeta();
  retrackListeners();   // listeners on "same as player" follow; others may now share this stream
  if (cur.converted && window.convertTrack) return convertTrack(stream);
  const native = nativeTrack();
  if (track === native && NATIVE_AUDIO.has(track.codec)) {
    stopLive();
    return;
  }
  await startLive(stream, t);
}

async function startLive(stream, t) {
  $('fixBtn').hidden = true;
  try {
    if (!decoder.loaded) showNotice('', LOADING_DECODER);
    await decoder.open(cur.file);
    if (t !== token) return;
    const { ctx, mix, elementGain } = audioGraph();
    elementGain.gain.value = 0;      // silence whatever the browser itself decodes
    live.start({ ctx, output: mix, decoder, stream, duration: cur.info?.duration || video.duration || 0 });
    cur.live = true;
    audioCheckFrom = false;
    if ($('noticeText').textContent === LOADING_DECODER) hideNotice();
  } catch (err) {
    if (t !== token) return;
    showNotice('error', 'Could not start the audio decoder: ' + err.message);
    $('fixBtn').hidden = false;
  }
}

function stopLive() {
  if (!cur?.live) return;
  live.stop();
  cur.live = false;
  if (elementGain) elementGain.gain.value = 1;
}

live.onError = (err) => {
  console.warn('live audio failed', err);
  showNotice('error', 'Audio decoding stopped: ' + err.message);
  $('fixBtn').hidden = false;
};

// Chrome shows the picture of e.g. an MKV with AC3/DTS audio but decodes no
// sound. After ~1.5 s of playback, if video was decoded but audio wasn't,
// read the tracks and decode the audio live.
video.addEventListener('timeupdate', () => {
  if (!cur || cur.live || audioCheckFrom === false) return;
  if (typeof video.webkitAudioDecodedByteCount !== 'number') { audioCheckFrom = false; return; }
  if (audioCheckFrom == null) { audioCheckFrom = video.currentTime; return; }
  if (video.currentTime - audioCheckFrom < 1.5) return;
  audioCheckFrom = false;
  if (video.webkitAudioDecodedByteCount === 0 && video.webkitVideoDecodedByteCount > 0) fixAudio();
});

async function fixAudio() {
  const t = token;
  const info = await probe(t);
  if (t !== token || !info) return;
  if (!info.audio.length) { showNotice('error', 'This file has no audio track.'); return; }
  if (!cur.live) await startLive(cur.audioStream ?? preferredAudio(), t);
}
$('fixBtn').onclick = fixAudio;

video.addEventListener('error', () => {
  if (!cur || video.src !== cur.url) return;
  if (window.convertFallback?.()) return;   // local server: offer to convert a copy
  showNotice('error', "This browser can't show this video's format. Open the page in Chrome or Edge, " +
    'which play MKV, or use an MP4 file.');
});

$('trackSel').onchange = () => setAudioTrack(Number($('trackSel').value));

// When a file plays fine, offer "Fix audio" in case there's still no sound
// (browsers without the decoded-bytes counter, e.g. Safari).
video.addEventListener('playing', () => {
  if (cur && !cur.live && !cur.converted && typeof video.webkitAudioDecodedByteCount !== 'number') $('fixBtn').hidden = false;
});

// ---------- Audio tracks for listeners ----------
// Each listener can pick another audio track (language) than the one playing
// here. Every extra track is decoded live into its own stream, in sync with
// the picture, and only while someone listens to it.
const extraTracks = new Map();   // stream index -> { live, dest }
const idleLives = [];            // LiveAudio objects to reuse (each one watches the video)

const LANG = (() => { try { return new Intl.DisplayNames(['en'], { type: 'language' }); } catch { return null; } })();
function langName(code) {
  if (!code || code === 'und') return '';
  try { const n = LANG?.of(code); if (n && n.toLowerCase() !== code.toLowerCase()) return n; } catch {}
  return code.toUpperCase();
}

// "English – Commentary"; tracks with the same name get their format: "English (5.1)".
function trackLabels() {
  const audio = cur?.info?.audio || [];
  const base = audio.map((a, i) => [langName(a.lang), a.title].filter(Boolean).join(' – ') || `Track ${i + 1}`);
  return audio.map((a, i) => (base.filter((b) => b === base[i]).length > 1 ? `${base[i]} (${a.layout || a.codec.toUpperCase()})` : base[i]));
}

// What listeners can choose from: [{ index, label }], or [] when there's no choice.
function listenerTracks() {
  const audio = cur?.file && cur.info?.audio || [];
  if (audio.length < 2) return [];
  const labels = trackLabels();
  return audio.map((a, i) => ({ index: a.index, label: labels[i] }));
}

function playerTrack() {
  return cur?.info?.audio?.length ? cur.audioStream ?? preferredAudio() : null;
}

// The stream a listener who wants track `wanted` should get (null = same as the player).
async function streamForTrack(wanted) {
  const main = audioGraph() && streamDest.stream;
  if (wanted == null || wanted === playerTrack() || !listenerTracks().some((t) => t.index === wanted)) return main;
  let x = extraTracks.get(wanted);
  if (!x) {
    const t = token;
    await decoder.open(cur.file);
    if (t !== token) return main;
    const { ctx } = audioGraph();
    const dest = ctx.createMediaStreamDestination();
    dest.channelCount = 2;
    const lv = idleLives.pop() || new LiveAudio(video);
    lv.onError = (err) => console.warn('listener track failed', wanted, err);
    lv.start({ ctx, output: dest, decoder, stream: wanted, duration: cur.info?.duration || video.duration || 0 });
    extraTracks.set(wanted, (x = { live: lv, dest }));
  }
  return x.dest.stream;
}

// Stop decoding tracks nobody listens to any more.
function pruneListenerTracks(inUse) {
  for (const [s, x] of extraTracks) {
    if (inUse.has(s) && s !== playerTrack()) continue;
    x.live.stop();
    idleLives.push(x.live);
    extraTracks.delete(s);
  }
}
function stopListenerTracks() { pruneListenerTracks(new Set()); }

// ---------- Resume position ----------
let lastSave = 0;
video.addEventListener('timeupdate', () => {
  if (!cur || Date.now() - lastSave < 3000) return;
  lastSave = Date.now();
  store.set('pos:' + cur.id, video.currentTime.toFixed(1));
});
video.addEventListener('ended', () => { if (cur) store.remove('pos:' + cur.id); });

function resumeOnLoad() {
  video.addEventListener('loadedmetadata', () => {
    if (!cur) return;
    if (!cur.info?.duration && video.duration) remember({ duration: video.duration });
    const pos = Number(store.get('pos:' + cur.id));
    if (pos > 10 && pos < video.duration - 20) {
      video.currentTime = pos;
      flashNotice(`Resumed at ${fmtTime(pos)} · <a href="#" id="restartLink">Start from the beginning</a>`, true);
      $('restartLink').onclick = (e) => { e.preventDefault(); video.currentTime = 0; hideNotice(); };
    }
  }, { once: true });
}

// ---------- Subtitles ----------
function subLabel(s) {
  const lang = s.lang ? s.lang.toUpperCase() : '';
  const bits = [lang, s.title, s.forced && '(forced)'].filter(Boolean);
  return bits.join(' – ') || `Track ${s.index}`;
}

function clearSubtitles() {
  for (const el of video.querySelectorAll('track')) el.remove();
  if (cur) cur.subStream = null;
}

function subUrl(stream) {
  if (cur.subUrls[stream]) return cur.subUrls[stream];
  const vtt = store.get(`vtt:${cur.id}:${stream}`);
  if (!vtt) return null;
  return (cur.subUrls[stream] = URL.createObjectURL(new Blob([vtt], { type: 'text/vtt' })));
}

function showSubtitle(stream) {
  clearSubtitles();
  const url = subUrl(stream);
  if (!url) return;
  const s = cur.info.subs.find((x) => x.index === stream);
  const el = document.createElement('track');
  el.kind = 'subtitles';
  el.label = s ? subLabel(s) : 'Subtitles';
  el.srclang = (s?.lang || 'en').slice(0, 2);
  el.src = url;
  el.default = true;
  video.appendChild(el);
  el.track.mode = 'showing';
  cur.subStream = stream;
  store.set('sub:' + cur.id, stream);
}

// Save subtitles in localStorage. When it's full, drop the oldest movie's.
function saveVtt(id, stream, text) {
  for (let tries = 0; tries < 20; tries++) {
    if (store.set(`vtt:${id}:${stream}`, text)) return true;
    const lib = store.getJSON('lib', []);
    const victim = [...lib].reverse().find((m) => m.id !== id && store.keys(`vtt:${m.id}:`).length);
    if (!victim) return false;
    for (const k of store.keys(`vtt:${victim.id}:`)) store.remove(k);
  }
  return false;
}

// Reads the whole file once, so it takes a while for a full movie.
let subsRunning = null;
async function extractSubtitles(t) {
  if (!cur?.file) return;   // a converted copy without its original file
  const todo = (cur.info?.subs || []).filter((s) => s.text && !store.get(`vtt:${cur.id}:${s.index}`)).map((s) => s.index);
  if (!todo.length) return;
  if (subsRunning) return subsRunning;
  const { id, file } = cur;
  const worker = new FileDecoder();   // separate instance, so the sound keeps playing meanwhile
  subsRunning = (async () => {
    try {
      showNotice('', 'Reading subtitles…', 0);
      await worker.open(file);
      const vtt = await worker.subtitles(todo, ({ progress }) => {
        if (t === token && progress > 0 && progress <= 1) showNotice('', `Reading subtitles… ${Math.round(progress * 100)}%`, progress);
      });
      let unsaved = 0;
      for (const [s, text] of Object.entries(vtt)) {
        if (!saveVtt(id, s, text)) unsaved++;
        if (t === token) cur.subUrls[s] ||= URL.createObjectURL(new Blob([text], { type: 'text/vtt' }));
      }
      if (t === token) {
        if (unsaved) flashNotice('Subtitles loaded. Some could not be saved, because this browser\'s storage is full.');
        else hideNotice();
      }
      remember();
    } catch (err) {
      if (t === token) showNotice('error', 'Could not load subtitles: ' + err.message);
    } finally {
      worker.terminate();
      subsRunning = null;
    }
  })();
  return subsRunning;
}

$('subSel').onchange = async () => {
  const v = $('subSel').value;
  if (v === 'off') {
    clearSubtitles();
    store.set('sub:' + cur.id, 'off');
    return;
  }
  const stream = Number(v);
  const t = token;
  if (!subUrl(stream) && !cur.subUrls[stream]) await extractSubtitles(t);
  if (t !== token) return;
  if (cur.subUrls[stream] || subUrl(stream)) showSubtitle(stream);
  else renderPickers();
};

// ---------- Pickers ----------
function renderPickers() {
  if (!cur) return;
  const info = cur.info;

  const tsel = $('trackSel');
  tsel.innerHTML = '';
  (info?.audio || []).forEach((a, i) => {
    const o = document.createElement('option');
    o.value = a.index;
    o.textContent = trackLabels()[i];
    tsel.appendChild(o);
  });
  tsel.value = cur.audioStream ?? preferredAudio() ?? '';
  tsel.hidden = (info?.audio || []).length < 2;

  const ssel = $('subSel');
  const subs = info?.subs || [];
  ssel.innerHTML = '<option value="off">Subtitles: off</option>';
  for (const s of subs) {
    const o = document.createElement('option');
    o.value = s.index;
    o.textContent = subLabel(s) + (s.text ? '' : ' (picture subtitles – not supported)');
    o.disabled = !s.text;
    ssel.appendChild(o);
  }
  ssel.value = cur.subStream ?? 'off';
  ssel.hidden = subs.length === 0;

  // Turn on the subtitles chosen last time for this movie.
  if (cur.subStream == null) {
    const saved = store.get('sub:' + cur.id);
    if (saved && saved !== 'off' && subs.some((s) => s.index === Number(saved) && s.text)) {
      if (subUrl(Number(saved))) { showSubtitle(Number(saved)); ssel.value = saved; }
      else {
        const t = token;
        extractSubtitles(t).then(() => {
          if (t === token && cur.subStream == null && (cur.subUrls[saved] || subUrl(Number(saved)))) {
            showSubtitle(Number(saved));
            $('subSel').value = saved;
          }
        });
      }
    }
  }
}

// ---------- Recently played ----------
function remember(extra = {}) {
  if (!cur?.file) return;
  const lib = store.getJSON('lib', []).filter((m) => m.id !== cur.id);
  const prev = store.getJSON('lib', []).find((m) => m.id === cur.id) || {};
  lib.unshift({ ...prev, id: cur.id, name: cur.file.name, size: cur.file.size,
    duration: cur.info?.duration || prev.duration || 0, ...extra, at: Date.now() });
  for (const old of lib.splice(30)) forget(old.id);
  store.setJSON('lib', lib);
  renderLibrary();
}

function forget(id) {
  for (const k of [...store.keys(`vtt:${id}:`), 'info:' + id, 'pos:' + id, 'audio:' + id, 'sub:' + id]) store.remove(k);
}

let wantedName = null;   // file the user picked from "Recently played"

function renderLibrary() {
  const items = store.getJSON('lib', []);
  const ul = $('history');
  $('historyCount').textContent = items.length || '';
  $('clearBtn').hidden = !items.length;
  if (!items.length) {
    ul.innerHTML = '<li class="empty">Nothing played yet</li>';
    return;
  }
  ul.innerHTML = '';
  for (const it of items) {
    const li = document.createElement('li');
    if (cur?.id === it.id) li.classList.add('active');
    li.innerHTML = `<span class="avatar">${icon('film')}</span>` +
      '<div class="li-text"><div class="li-name"></div><div class="li-meta"></div></div>' +
      `<button class="icon-btn sm h-del" aria-label="Remove from the list">${icon('x')}</button>`;
    li.querySelector('.li-name').textContent = prettyTitle(it.name);
    li.querySelector('.li-name').title = it.name;
    const pos = Number(store.get('pos:' + it.id));
    const subs = store.keys(`vtt:${it.id}:`).length;
    li.querySelector('.li-meta').textContent = [
      it.duration && fmtDuration(it.duration),
      pos > 10 ? `stopped at ${fmtTime(pos)}` : it.size && fmtBytes(it.size),
      subs && `${subs} sub${subs > 1 ? 's' : ''} saved`,
    ].filter(Boolean).join(' · ');
    // A web page can't reopen a file by itself: ask for it, then resume.
    li.onclick = () => {
      if (cur?.id === it.id) return;
      wantedName = it.name;
      showNotice('', `Choose “${it.name}” to continue where you stopped.`);
      $('file').click();
    };
    const del = li.querySelector('.h-del');
    del.title = 'Remove from the list (your file is not touched)';
    del.onclick = (e) => {
      e.stopPropagation();
      forget(it.id);
      store.setJSON('lib', store.getJSON('lib', []).filter((m) => m.id !== it.id));
      renderLibrary();
    };
    ul.appendChild(li);
  }
}

// Clear everything this app saved here, except the player code (so links and
// QR codes already shared keep working).
$('clearBtn').onclick = (e) => {
  e.preventDefault();   // it sits in the section header: don't fold the section
  const btn = $('clearBtn');
  if (!btn.classList.contains('confirm')) {
    btn.classList.add('confirm');
    btn.textContent = 'Clear everything?';
    setTimeout(() => { btn.classList.remove('confirm'); btn.textContent = 'Clear'; }, 4000);
    return;
  }
  btn.classList.remove('confirm');
  btn.textContent = 'Clear';
  store.clear({ keep: ['room', 'hostKey'] });
  renderLibrary();
  flashNotice('Cleared: recently played, positions, track choices, subtitles and settings.');
};

// ---------- Opening files ----------
$('pickBtn').onclick = $('openBtn').onclick = () => { wantedName = null; $('file').click(); };
$('file').onchange = (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (wantedName && f && f.name !== wantedName) flashNotice(`That's “${f.name}”, not “${wantedName}”. Playing it anyway.`);
  wantedName = null;
  loadFile(f);
};

const stage = $('stage');
stage.addEventListener('dragover', (e) => { e.preventDefault(); stage.classList.add('dragging'); });
stage.addEventListener('dragleave', () => stage.classList.remove('dragging'));
stage.addEventListener('drop', (e) => {
  e.preventDefault();
  stage.classList.remove('dragging');
  loadFile(e.dataTransfer.files[0]);
});

renderLibrary();
