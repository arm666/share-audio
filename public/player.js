// Player: file loading, codec conversion, audio-track and subtitle pickers,
// history of converted movies, and resume position.
// (host.js owns the audio graph and streaming to listeners.)

let currentTitle = '';        // read by host.js for "now playing"
let currentUrl = null;        // blob: URL of the original file, if playing it
let ffmpegOk = false;
let token = 0;                // bumps whenever a new item loads; stale async work stops
let uploadXhr = null;
let audioCheckFrom = null;    // currentTime when we started watching for decoded audio

// The item being played.
// { key, file, id, info, ready{stream:url}, subsReady{stream:url}, haveSource, converted, audioStream, subStream }
let cur = null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(url, opts) {
  const r = await fetch(url, opts);
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
  return body;
}

function q() {
  return cur.id ? 'id=' + cur.id : 'key=' + encodeURIComponent(cur.key);
}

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
  return b > 1e9 ? (b / 1e9).toFixed(1) + ' GB' : Math.round(b / 1e6) + ' MB';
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
// Phones and other devices can be players too, but converting (ffmpeg) and the
// Library only work on the computer running the server.
const REMOTE_DEVICE = !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
const INSTALL_FFMPEG = 'To fix it, install ffmpeg on this computer with <code>brew install ffmpeg</code>, then press <b>Fix audio</b>.';

// ---------- Starting a new item ----------
function resetItem() {
  token++;
  if (uploadXhr) { uploadXhr.abort(); uploadXhr = null; }
  if (currentUrl) { URL.revokeObjectURL(currentUrl); currentUrl = null; }
  hideNotice();
  clearSubtitles();
  audioCheckFrom = null;
  $('trackSel').hidden = $('subSel').hidden = $('fixBtn').hidden = true;
  $('drop').classList.add('hidden');
}

function setTitle(t) {
  currentTitle = t;
  $('title').textContent = t;
  sendMeta();
}

function applyStatus(st) {
  if (!st) return;
  cur.id = st.id || cur.id;
  cur.haveSource = !!st.haveSource;
  if (st.info) {
    // keep subtitle info from a quick probe if the saved entry predates it
    if (!st.info.subs && cur.info?.subs) st.info.subs = cur.info.subs;
    cur.info = st.info;
  }
  cur.ready = st.ready || {};
  cur.subsReady = st.subsReady || {};
}

async function loadFile(file) {
  if (!file) return;
  resumeAudio();
  resetItem();
  const t = token;
  cur = {
    key: `${file.name}|${file.size}|${file.lastModified}`, file, id: null, info: null,
    ready: {}, subsReady: {}, haveSource: false, converted: false, audioStream: null, subStream: null,
  };
  setTitle(file.name);

  let st = null;
  try { st = await api('/api/media/status?key=' + encodeURIComponent(cur.key)); } catch {}
  if (t !== token) return;
  ffmpegOk = !!st?.ffmpeg;
  applyStatus(st);

  // Converted before? Play the saved copy straight away.
  const stream = preferredAudio();
  if (stream != null && cur.ready[stream]) {
    playConverted(stream, { resume: true });
    renderPickers();
    if (ffmpegOk && !cur.info.subs) quickProbe(t);
    refreshHistory();
    return;
  }

  currentUrl = URL.createObjectURL(file);
  video.src = currentUrl;
  resumeOnLoad();
  video.play().catch(() => {});
  $('fixBtn').hidden = REMOTE_DEVICE;
  renderPickers();
  if (ffmpegOk && (!cur.info || !cur.info.subs)) quickProbe(t);
}

async function playFromHistory(id) {
  resumeAudio();
  resetItem();
  const t = token;
  cur = {
    key: null, file: null, id, info: null,
    ready: {}, subsReady: {}, haveSource: false, converted: true, audioStream: null, subStream: null,
  };
  try {
    applyStatus(await api('/api/media/status?id=' + id));
  } catch (err) {
    showNotice('error', 'Could not open: ' + err.message);
    return;
  }
  if (t !== token) return;
  const stream = preferredAudio();
  if (stream == null || !cur.ready[stream]) {
    showNotice('error', 'This movie is no longer in the history.');
    refreshHistory();
    return;
  }
  setTitle(cur.info.name || 'Untitled');
  playConverted(stream, { resume: true });
  renderPickers();
  refreshHistory();
}

// Read the first part of the file to list its audio and subtitle tracks
// without waiting for the whole file.
async function quickProbe(t) {
  try {
    const head = cur.file.slice(0, 32 * 1024 * 1024);
    const { info } = await api(`/api/media/probe-head?key=${encodeURIComponent(cur.key)}`, { method: 'PUT', body: head });
    if (t !== token) return;
    if (!cur.info) cur.info = info;
    else if (!cur.info.subs) cur.info.subs = info.subs;
    renderPickers();
  } catch (err) {
    console.warn('quick probe failed', err);
  }
}

// ---------- Playback of converted copies ----------
function preferredAudio() {
  const audio = cur?.info?.audio || [];
  if (!audio.length) return null;
  const saved = Number(localStorage.getItem('audio:' + cur.id));
  if (audio.some((a) => a.index === saved)) {
    // prefer the saved choice only if it's playable right now
    if (cur.ready[saved] || cur.haveSource || cur.file) return saved;
  }
  const readyOne = audio.find((a) => cur.ready[a.index]);
  return (audio.find((a) => a.default) || readyOne || audio[0]).index;
}

function playConverted(stream, { resume = false } = {}) {
  const keepAt = resume ? null : video.currentTime;
  cur.converted = true;
  cur.audioStream = stream;
  localStorage.setItem('audio:' + cur.id, stream);
  if (currentUrl) { URL.revokeObjectURL(currentUrl); currentUrl = null; }
  $('fixBtn').hidden = true;
  video.src = cur.ready[stream];
  if (resume) resumeOnLoad();
  else {
    video.addEventListener('loadedmetadata', () => {
      if (keepAt) video.currentTime = keepAt;
    }, { once: true });
  }
  video.play().catch(() => {});
  sendMeta();
}

// ---------- Resume position ----------
let lastSave = 0;
video.addEventListener('timeupdate', () => {
  if (!cur?.id || Date.now() - lastSave < 3000) return;
  lastSave = Date.now();
  localStorage.setItem('pos:' + cur.id, video.currentTime.toFixed(1));
});
video.addEventListener('ended', () => { if (cur?.id) localStorage.removeItem('pos:' + cur.id); });

function resumeOnLoad() {
  video.addEventListener('loadedmetadata', () => {
    if (!cur?.id) return;
    const pos = Number(localStorage.getItem('pos:' + cur.id));
    if (pos > 10 && pos < video.duration - 20) {
      video.currentTime = pos;
      flashNotice(`Resumed at ${fmtTime(pos)} · <a href="#" id="restartLink">Start from the beginning</a>`, true);
      $('restartLink').onclick = (e) => { e.preventDefault(); video.currentTime = 0; hideNotice(); };
    }
  }, { once: true });
}

// ---------- Detecting audio the browser can't decode ----------
// Chrome plays the picture of e.g. an MKV with AC3/DTS audio but decodes no
// sound. After ~1.5 s of playback, if video was decoded but no audio was, convert.
video.addEventListener('timeupdate', () => {
  if (!cur || cur.converted || !cur.file || audioCheckFrom === false) return;
  if (typeof video.webkitAudioDecodedByteCount !== 'number') { audioCheckFrom = false; return; }
  if (audioCheckFrom == null) { audioCheckFrom = video.currentTime; return; }
  if (video.currentTime - audioCheckFrom < 1.5) return;
  audioCheckFrom = false;
  if (video.webkitAudioDecodedByteCount === 0 && video.webkitVideoDecodedByteCount > 0) {
    convertAudio(null, "The browser can't decode this file's audio (probably AC3, DTS or TrueHD).");
  }
});

video.addEventListener('error', () => {
  if (cur?.file && !cur.converted && video.src === currentUrl) convertAudio(null, "The browser can't play this file format.");
});

$('fixBtn').onclick = () => convertAudio(null, 'Converting for browser playback.');

// ---------- Getting the whole file to the server ----------
function upload(file, onProgress) {
  return new Promise((resolve, reject) => {
    const x = (uploadXhr = new XMLHttpRequest());
    x.open('PUT', '/api/media/upload?key=' + encodeURIComponent(cur.key));
    x.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    x.onload = () => {
      uploadXhr = null;
      let body = {};
      try { body = JSON.parse(x.responseText); } catch {}
      x.status === 200 ? resolve(body) : reject(new Error(body.error || `HTTP ${x.status}`));
    };
    x.onerror = () => { uploadXhr = null; reject(new Error('Could not send the file to the server.')); };
    x.onabort = () => { uploadXhr = null; reject(new Error('cancelled')); };
    x.send(file);
  });
}

async function ensureSource(reason, t) {
  if (cur.haveSource) return;
  if (!cur.file) throw new Error('Open the original file again to do this.');
  showNotice('', `${reason} Reading the file…`, 0);
  const st = await upload(cur.file, (p) => {
    if (t === token) showNotice('', `${reason} Reading the file… ${Math.round(p * 100)}%`, p);
  });
  if (t !== token) throw new Error('cancelled');
  applyStatus(st);
  renderPickers();
}

async function pollJob(stream, t, label) {
  let job = await api(`/api/media/job?${q()}&stream=${stream}`);
  while (job.state === 'running') {
    if (t !== token) throw new Error('cancelled');
    showNotice('', `${label} ${Math.round(job.progress * 100)}%`, job.progress);
    await sleep(600);
    job = await api(`/api/media/job?${q()}&stream=${stream}`);
  }
  if (t !== token) throw new Error('cancelled');
  if (job.state === 'error') throw new Error(job.error || 'ffmpeg failed');
  return job;
}

// ---------- Audio conversion ----------
async function convertAudio(stream, reason) {
  if (!cur) return;
  const t = token;
  $('fixBtn').hidden = true;
  if (REMOTE_DEVICE) {
    showNotice('error', `${reason} This device can't convert it. Play this movie on the computer running Share Audio ` +
      '(it converts it automatically), or use a file with AAC or MP3 audio, such as most MP4s.');
    return;
  }
  try {
    if (!ffmpegOk) ffmpegOk = (await api('/api/media/status')).ffmpeg;
    if (!ffmpegOk) {
      showNotice('error', `${reason} ${INSTALL_FFMPEG}`, null, true);
      $('fixBtn').hidden = false;
      return;
    }
    if (stream != null && cur.ready[stream]) { playConverted(stream); renderPickers(); return; }

    await ensureSource(reason, t);
    if (!cur.info.audio.length) { showNotice('error', 'This file has no audio track.'); return; }
    if (stream == null || !cur.info.audio.some((a) => a.index === stream)) stream = preferredAudio();

    if (!cur.ready[stream]) {
      const job = await api(`/api/media/convert?${q()}&stream=${stream}`, { method: 'POST' });
      const done = job.state === 'done' ? job : await pollJob(stream, t, `${reason} Converting audio…`);
      cur.ready[stream] = done.url;
    }
    playConverted(stream);
    renderPickers();
    flashNotice('Converted and saved to History. It will play instantly next time.');
    refreshHistory();
    extractSubtitles(t, { quiet: true });   // keep subtitles with the saved copy too
  } catch (err) {
    if (err.message === 'cancelled' || t !== token) return;
    showNotice('error', 'Conversion failed: ' + err.message);
    if (cur.file && !cur.converted && !REMOTE_DEVICE) $('fixBtn').hidden = false;
  }
}

$('trackSel').onchange = () => convertAudio(Number($('trackSel').value), 'Switching audio track.');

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

function showSubtitle(stream) {
  clearSubtitles();
  if (stream == null) return;
  const s = cur.info.subs.find((x) => x.index === stream);
  const el = document.createElement('track');
  el.kind = 'subtitles';
  el.label = s ? subLabel(s) : 'Subtitles';
  el.srclang = (s?.lang || 'en').slice(0, 2);
  el.src = cur.subsReady[stream];
  el.default = true;
  video.appendChild(el);
  el.track.mode = 'showing';
  cur.subStream = stream;
  localStorage.setItem('sub:' + cur.id, stream);
}

async function extractSubtitles(t, { quiet = false } = {}) {
  const missing = (cur.info?.subs || []).some((s) => s.text && !cur.subsReady[s.index]);
  if (!missing) return;
  try {
    if (!quiet) await ensureSource('Preparing subtitles.', t);
    else if (!cur.haveSource) return;
    const job = await api(`/api/media/subs?${q()}`, { method: 'POST' });
    if (job.state === 'error') throw new Error(job.error);
    if (job.state === 'running') {
      if (quiet) {
        while ((await api(`/api/media/job?${q()}&stream=subs`)).state === 'running') {
          if (t !== token) return;
          await sleep(1000);
        }
      } else {
        await pollJob('subs', t, 'Extracting subtitles…');
        hideNotice();
      }
    }
    if (t !== token) return;
    applyStatus(await api('/api/media/status?' + q()));
    renderPickers();
    refreshHistory();
  } catch (err) {
    if (err.message === 'cancelled' || t !== token) return;
    if (!quiet) showNotice('error', 'Could not load subtitles: ' + err.message);
  }
}

$('subSel').onchange = async () => {
  const v = $('subSel').value;
  if (v === 'off') {
    clearSubtitles();
    localStorage.setItem('sub:' + cur.id, 'off');
    return;
  }
  const stream = Number(v);
  const t = token;
  if (!cur.subsReady[stream]) await extractSubtitles(t);
  if (t !== token) return;
  if (cur.subsReady[stream]) showSubtitle(stream);
  else renderPickers();
};

// ---------- Pickers ----------
function renderPickers() {
  if (!cur) return;
  const info = cur.info;
  const canConvert = !!cur.file || cur.haveSource;

  // Audio tracks
  const tsel = $('trackSel');
  tsel.innerHTML = '';
  (info?.audio || []).forEach((a, i) => {
    const o = document.createElement('option');
    o.value = a.index;
    const name = [`${i + 1}.`, a.lang.toUpperCase(), a.codec.toUpperCase(), a.layout, a.title && `– ${a.title}`]
      .filter(Boolean).join(' ');
    const unavailable = !cur.ready[a.index] && !canConvert;
    o.textContent = name + (unavailable ? ' (open the file to convert)' : '');
    o.disabled = unavailable;
    tsel.appendChild(o);
  });
  tsel.value = cur.audioStream ?? preferredAudio() ?? '';
  tsel.hidden = (info?.audio || []).length < 2;

  // Subtitles
  const ssel = $('subSel');
  const subs = info?.subs || [];
  ssel.innerHTML = '<option value="off">Subtitles: off</option>';
  for (const s of subs) {
    const o = document.createElement('option');
    o.value = s.index;
    let note = '';
    if (!s.text) note = ' (picture subtitles – not supported)';
    else if (!cur.subsReady[s.index] && !canConvert) note = ' (open the file to load)';
    o.textContent = subLabel(s) + note;
    o.disabled = !!note;
    ssel.appendChild(o);
  }
  ssel.value = cur.subStream ?? 'off';
  ssel.hidden = subs.length === 0;

  // Re-enable the subtitle chosen last time for this movie, once it's available.
  if (cur.subStream == null && cur.id) {
    const saved = localStorage.getItem('sub:' + cur.id);
    if (saved && saved !== 'off' && cur.subsReady[Number(saved)]) {
      showSubtitle(Number(saved));
      ssel.value = saved;
    }
  }
}

// ---------- History ----------
async function refreshHistory() {
  let items = [];
  try { items = (await api('/api/media/history')).items; } catch { return; }
  const ul = $('history');
  if (!items.length) {
    ul.innerHTML = '<li class="empty">Converted movies appear here and play instantly next time.</li>';
    return;
  }
  ul.innerHTML = '';
  for (const it of items) {
    const li = document.createElement('li');
    if (cur?.id === it.id) li.classList.add('active');
    li.innerHTML = `<span class="avatar">${icon('film')}</span>` +
      '<div class="li-text"><div class="li-name"></div><div class="li-meta"></div></div>' +
      `<button class="icon-btn sm h-del" aria-label="Delete converted copy">${icon('trash')}</button>`;
    li.querySelector('.li-name').textContent = it.name;
    li.querySelector('.li-name').title = it.name;
    const pos = Number(localStorage.getItem('pos:' + it.id));
    const meta = [
      it.duration && fmtDuration(it.duration),
      fmtBytes(it.bytes),
      it.subtitles && `${it.subtitles} sub${it.subtitles > 1 ? 's' : ''}`,
      pos > 10 && `at ${fmtTime(pos)}`,
    ].filter(Boolean);
    li.querySelector('.li-meta').textContent = meta.join(' · ');
    li.onclick = () => playFromHistory(it.id);
    const del = li.querySelector('.h-del');
    del.title = 'Delete the converted copy (your original file is not touched)';
    del.onclick = async (e) => {
      e.stopPropagation();
      // Two-step delete: first click asks, second click within 4 s deletes.
      if (!del.classList.contains('confirm')) {
        del.classList.add('confirm');
        del.textContent = 'Delete';
        setTimeout(() => { if (del.isConnected && del.classList.contains('confirm')) { del.classList.remove('confirm'); del.innerHTML = icon('trash'); } }, 4000);
        return;
      }
      if (cur?.id === it.id && cur.converted) {
        resetItem();
        cur = null;
        video.removeAttribute('src');
        video.load();
        setTitle('');
        $('drop').classList.remove('hidden');
      }
      await api('/api/media/history?id=' + it.id, { method: 'DELETE' }).catch(() => {});
      for (const k of ['pos:', 'audio:', 'sub:']) localStorage.removeItem(k + it.id);
      refreshHistory();
    };
    ul.appendChild(li);
  }
}

// ---------- Opening files ----------
$('pickBtn').onclick = $('openBtn').onclick = () => $('file').click();
$('file').onchange = (e) => { loadFile(e.target.files[0]); e.target.value = ''; };

const stage = $('stage');
stage.addEventListener('dragover', (e) => { e.preventDefault(); stage.classList.add('dragging'); });
stage.addEventListener('dragleave', () => stage.classList.remove('dragging'));
stage.addEventListener('drop', (e) => {
  e.preventDefault();
  stage.classList.remove('dragging');
  loadFile(e.dataTransfer.files[0]);
});

if (REMOTE_DEVICE) {
  document.getElementById('history').closest('.card').hidden = true;
  document.querySelector('.drop-hint').textContent =
    'It plays on this device and its sound streams to every connected listener. MP4 files with AAC or MP3 audio work best here.';
}
else api('/api/media/status').then((st) => {
  ffmpegOk = st.ffmpeg;
  if (!st.ffmpeg) $('ffmpegHint').hidden = false;
}).catch(() => {});
refreshHistory();
