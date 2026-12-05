// Local server version only: converting a copy with the computer's ffmpeg,
// for files the browser can't show at all (for example MKV in Safari).
//
// Audio the browser can't play (AC3, DTS…) doesn't need this: player.js
// decodes it live. Converted copies are saved in cache/ and listed under
// "Converted copies", where they play without the original file.

let ffmpegOk = false;

(() => {
  const LOCAL = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let xhr = null;

  async function api(url, opts) {
    const r = await fetch(url, opts);
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
    return body;
  }
  const q = () => 'id=' + cur.serverId;

  // The browser rejected the file: play a saved copy, or offer to make one.
  window.convertFallback = () => {
    if (!ffmpegOk || !cur?.file) return false;
    const t = token;
    showNotice('error', "This browser can't show this video's format. " +
      '<a href="#" id="convertLink">Convert a copy on this computer</a> (saved in <code>cache/</code>, about the size of the movie), ' +
      'or open this page in Chrome or Edge, which play it directly.', null, true);
    $('convertLink').onclick = (e) => { e.preventDefault(); convertTrack(cur.audioStream ?? preferredAudio() ?? 0); };
    // Converted before? Play that straight away.
    api('/api/media/status?key=' + encodeURIComponent(cur.key)).then((st) => {
      if (t !== token) return;
      cur.serverId = st.id;
      cur.ready = st.ready || {};
      cur.info ||= st.info;
      const stream = cur.audioStream ?? preferredAudio();
      const have = cur.ready[stream] != null ? stream : Object.keys(cur.ready)[0];
      if (have != null) playCopy(Number(have), { resume: true });
    }).catch(() => {});
    return true;
  };

  // Play (converting first if needed) the copy with audio track `stream`.
  window.convertTrack = async (stream) => {
    const t = token;
    const url = cur.ready?.[stream];
    if (url && new URL(url, location.href).href === video.src) return;   // already playing it
    try {
      if (!url) {
        if (!cur.haveSource) {
          if (!cur.file) throw new Error('Open the original file again to convert this track.');
          const st = await upload(cur.file, cur.key, t);
          cur.serverId = st.id;
          cur.ready = st.ready || {};
          cur.haveSource = true;
        }
        if (!cur.ready[stream]) {
          let job = await api(`/api/media/convert?${q()}&stream=${stream}`, { method: 'POST' });
          while (job.state === 'running') {
            if (t !== token) return;
            showNotice('', `Converting… ${Math.round(job.progress * 100)}%`, job.progress);
            await sleep(600);
            job = await api(`/api/media/job?${q()}&stream=${stream}`);
          }
          if (job.state === 'error') throw new Error(job.error || 'ffmpeg failed');
          cur.ready[stream] = job.url;
        }
      }
      if (t !== token) return;
      playCopy(stream, { resume: !cur.converted });
      flashNotice('Playing a converted copy. It is listed under Converted copies.');
      refreshCopies();
    } catch (err) {
      if (t !== token || err.message === 'cancelled') return;
      showNotice('error', 'Conversion failed: ' + err.message);
    }
  };

  function upload(file, key, t) {
    return new Promise((resolve, reject) => {
      const x = (xhr = new XMLHttpRequest());
      x.open('PUT', '/api/media/upload?key=' + encodeURIComponent(key));
      x.upload.onprogress = (e) => {
        if (t !== token) { x.abort(); return; }
        if (e.lengthComputable) showNotice('', `Reading the file… ${Math.round((e.loaded / e.total) * 100)}%`, e.loaded / e.total);
      };
      x.onload = () => {
        xhr = null;
        let body = {};
        try { body = JSON.parse(x.responseText); } catch {}
        x.status === 200 ? resolve(body) : reject(new Error(body.error || `HTTP ${x.status}`));
      };
      x.onerror = () => { xhr = null; reject(new Error('Could not send the file to the server.')); };
      x.onabort = () => { xhr = null; reject(new Error('cancelled')); };
      x.send(file);
    });
  }

  function playCopy(stream, { resume }) {
    stopLive();
    const keepAt = resume ? null : video.currentTime;
    cur.converted = true;
    cur.audioStream = stream;
    $('fixBtn').hidden = true;
    video.src = cur.ready[stream];
    if (resume) resumeOnLoad();
    else video.addEventListener('loadedmetadata', () => { if (keepAt) video.currentTime = keepAt; }, { once: true });
    video.play().catch(() => {});
    renderPickers();
    sendMeta();
  }

  // ---------- Converted copies ----------
  async function openCopy(id) {
    let st;
    try { st = await api('/api/media/status?id=' + id); } catch (err) { showNotice('error', 'Could not open: ' + err.message); return; }
    const streams = Object.keys(st.ready || {}).map(Number);
    if (!streams.length) { refreshCopies(); return; }
    resumeAudio();
    resetItem();
    cur = { file: null, key: null, id: 'copy-' + id, serverId: id, url: null, info: st.info, live: false, converted: true,
      haveSource: st.haveSource, ready: st.ready, audioStream: null, subStream: null, subUrls: { ...st.subsReady } };
    setTitle(st.info?.name || 'Untitled');
    const saved = Number(store.get('audio:' + cur.id));
    playCopy(streams.includes(saved) ? saved : streams[0], { resume: true });
    refreshCopies();
  }

  async function refreshCopies() {
    if (!ffmpegOk) return;
    let items = [];
    try { items = (await api('/api/media/history')).items; } catch { return; }
    $('copiesCard').hidden = items.length === 0;
    const ul = $('copies');
    ul.innerHTML = '';
    for (const it of items) {
      const li = document.createElement('li');
      if (cur?.serverId === it.id && cur.converted) li.classList.add('active');
      li.innerHTML = `<span class="avatar">${icon('film')}</span>` +
        '<div class="li-text"><div class="li-name"></div><div class="li-meta"></div></div>' +
        `<button class="icon-btn sm h-del" aria-label="Delete converted copy">${icon('trash')}</button>`;
      li.querySelector('.li-name').textContent = prettyTitle(it.name);
      li.querySelector('.li-name').title = it.name;
      li.querySelector('.li-meta').textContent = [it.duration && fmtDuration(it.duration), fmtBytes(it.bytes)].filter(Boolean).join(' · ');
      li.onclick = () => openCopy(it.id);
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
        if (cur?.serverId === it.id && cur.converted) {
          resetItem();
          cur = null;
          video.removeAttribute('src');
          video.load();
          setTitle('');
          $('drop').classList.remove('hidden');
          document.body.classList.remove('has-file');
        }
        await api('/api/media/history?id=' + it.id, { method: 'DELETE' }).catch(() => {});
        refreshCopies();
      };
      ul.appendChild(li);
    }
  }

  // A new file stops an upload in progress.
  $('file').addEventListener('change', () => xhr?.abort());

  if (LOCAL) {
    api('/api/media/status').then((st) => {
      ffmpegOk = !!st.ffmpeg;
      refreshCopies();
    }).catch(() => {});
  }
})();
