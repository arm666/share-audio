// Media conversion, subtitles and history.
//
// Browsers can't decode most movie audio (AC3, E-AC3, DTS, TrueHD…) or read
// MKV subtitles. The host page sends the file to this server over loopback and
// ffmpeg produces:
//   cache/<id>-<audioStream>.mp4   video (copied when possible) + stereo AAC
//   cache/<id>-s<subStream>.vtt    each text subtitle track as WebVTT
//   cache/<id>.json                probe info + name/date, used for History
// Converted files stay in cache/, so a movie is only converted once.
//
// Endpoints (loopback only – only the host computer can use them).
// Each takes ?key=<name|size|lastModified> or ?id=<16 hex chars>:
//   GET    /api/media/status          ffmpeg availability, probe info, ready outputs
//   PUT    /api/media/probe-head      body = first MB of the file, quick track listing
//   PUT    /api/media/upload          body = the whole file
//   POST   /api/media/convert&stream= convert using that audio stream
//   POST   /api/media/subs            extract all text subtitle tracks
//   GET    /api/media/job&stream=     progress (stream=<n> or stream=subs)
//   GET    /api/media/history         converted movies
//   DELETE /api/media/history         remove one movie's converted files
//   GET    /media/<id>-<n>.mp4 | /media/<id>-s<n>.vtt

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const CACHE = path.join(__dirname, 'cache');
fs.mkdirSync(CACHE, { recursive: true });

const isTemp = (f) => /\.(src|part|head)$/.test(f);
for (const f of fs.readdirSync(CACHE)) if (isTemp(f)) fs.rmSync(path.join(CACHE, f), { force: true });

// ---------- ffmpeg discovery (re-checked lazily so it can be installed while running) ----------
let ffmpeg = null;
let encoders = '';
function findFfmpeg() {
  if (ffmpeg) return ffmpeg;
  const candidates = [process.env.FFMPEG_PATH, 'ffmpeg', '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'];
  for (const c of candidates.filter(Boolean)) {
    const r = spawnSync(c, ['-hide_banner', '-version'], { encoding: 'utf8' });
    if (r.status === 0) {
      ffmpeg = c;
      encoders = spawnSync(c, ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout || '';
      return ffmpeg;
    }
  }
  return null;
}

// ---------- paths ----------
const idOf = (key) => crypto.createHash('sha1').update(String(key)).digest('hex').slice(0, 16);
const srcPath = (id) => path.join(CACHE, `${id}.src`);
const infoPath = (id) => path.join(CACHE, `${id}.json`);
const outPath = (id, stream) => path.join(CACHE, `${id}-${stream}.mp4`);
const outUrl = (id, stream) => `/media/${id}-${stream}.mp4`;
const subPath = (id, stream) => path.join(CACHE, `${id}-s${stream}.vtt`);
const subUrl = (id, stream) => `/media/${id}-s${stream}.vtt`;

const jobs = new Map();       // `${id}-${stream}` or `${id}-subs` -> job
const haveSource = new Set(); // ids whose original file is in cache this run

function readInfo(id) {
  try { return JSON.parse(fs.readFileSync(infoPath(id), 'utf8')); } catch { return null; }
}

// ---------- probing ----------
function probe(file) {
  const r = spawnSync(findFfmpeg(), ['-hide_banner', '-i', file], { encoding: 'utf8' });
  return parseProbe(r.stderr || '');
}

// Text subtitle formats ffmpeg can turn into WebVTT. Bitmap formats (PGS, VobSub,
// DVB) would need the video re-encoded with the subtitles burned in.
const TEXT_SUBS = new Set(['subrip', 'srt', 'ass', 'ssa', 'webvtt', 'mov_text', 'text', 'microdvd', 'subviewer', 'subviewer1', 'sami', 'realtext', 'stl', 'mpl2', 'jacosub', 'vplayer', 'pjs']);

function parseProbe(text) {
  const d = text.match(/Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/);
  const duration = d ? +d[1] * 3600 + +d[2] * 60 + +d[3] : 0;

  let video = null;
  const audio = [];
  const subs = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/Stream #0:(\d+)(?:\[[^\]]*\])?(?:\((\w+)\))?: (Video|Audio|Subtitle): (.*)/);
    if (!m) continue;
    const [, index, lang, kind, desc] = m;
    const codec = desc.split(/[\s,]/)[0];
    if (kind === 'Video') {
      if (!video && !/attached pic/.test(desc)) video = { index: +index, codec };
      continue;
    }
    // Look ahead for a "title" metadata line belonging to this stream.
    let title = '';
    for (let j = i + 1; j < lines.length && !/Stream #/.test(lines[j]); j++) {
      const t = lines[j].match(/^\s+title\s*:\s*(.*)$/);
      if (t) { title = t[1].trim(); break; }
    }
    const base = {
      index: +index,
      codec,
      lang: lang && lang !== 'und' ? lang : '',
      title,
      default: /\(default\)/.test(desc),
    };
    if (kind === 'Audio') {
      const parts = desc.split(',').map((s) => s.trim());
      audio.push({ ...base, layout: (parts[2] || '').replace(/\(.*\)/, '') });
    } else {
      subs.push({ ...base, forced: /\(forced\)/.test(desc), text: TEXT_SUBS.has(codec) });
    }
  }
  return { duration, video, audio, subs };
}

// ---------- jobs ----------
function runFfmpeg(job, args, duration, onDone) {
  const proc = spawn(findFfmpeg(), ['-hide_banner', '-nostats', '-y', ...args, '-progress', 'pipe:1'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  job.proc = proc;
  let errTail = '';
  proc.stdout.on('data', (buf) => {
    const m = String(buf).match(/out_time_us=(\d+)/g);
    if (m && duration) {
      const us = +m[m.length - 1].split('=')[1];
      job.progress = Math.max(job.progress, Math.min(0.99, us / 1e6 / duration));
    }
  });
  proc.stderr.on('data', (buf) => { errTail = (errTail + buf).slice(-2000); });
  proc.on('close', (code) => {
    delete job.proc;
    if (code === 0) {
      onDone();
      job.state = 'done';
      job.progress = 1;
    } else {
      job.onFail?.();
      job.state = 'error';
      job.error = errTail.trim().split('\n').pop() || `ffmpeg exited with code ${code}`;
      console.warn('[media] ffmpeg failed:', errTail);
    }
  });
}

// Codecs Chrome/Safari can play inside MP4 without re-encoding.
const COPYABLE_VIDEO = new Set(['h264', 'hevc', 'av1', 'vp9']);

function convert(id, stream) {
  const key = `${id}-${stream}`;
  const existing = jobs.get(key);
  if (existing && existing.state === 'running') return existing;
  if (fs.existsSync(outPath(id, stream))) {
    const done = { state: 'done', progress: 1, url: outUrl(id, stream) };
    jobs.set(key, done);
    return done;
  }

  const info = readInfo(id);
  const job = { state: 'running', progress: 0, error: '' };
  jobs.set(key, job);

  const args = ['-i', srcPath(id)];
  if (info.video) args.push('-map', `0:${info.video.index}`);
  args.push('-map', `0:${stream}`, '-sn', '-dn');

  if (!info.video) {
    // audio only
  } else if (COPYABLE_VIDEO.has(info.video.codec)) {
    args.push('-c:v', 'copy');
    if (info.video.codec === 'hevc') args.push('-tag:v', 'hvc1');
  } else if (encoders.includes('h264_videotoolbox')) {
    args.push('-c:v', 'h264_videotoolbox', '-b:v', '8M', '-pix_fmt', 'yuv420p');
  } else {
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p');
  }

  // Stereo AAC: every browser plays it, and the stream to listeners is stereo anyway.
  args.push('-c:a', 'aac', '-b:a', '256k', '-ac', '2', '-movflags', '+faststart', '-f', 'mp4');
  const part = outPath(id, stream) + '.part';
  args.push(part);

  runFfmpeg(job, args, info.duration, () => {
    fs.renameSync(part, outPath(id, stream));
    job.url = outUrl(id, stream);
  });
  job.onFail = () => fs.rmSync(part, { force: true });
  return job;
}

function subsReady(id, info) {
  const ready = {};
  for (const s of info?.subs || []) if (fs.existsSync(subPath(id, s.index))) ready[s.index] = subUrl(id, s.index);
  return ready;
}

// Extract every text subtitle track in one pass over the file.
function extractSubs(id) {
  const key = `${id}-subs`;
  const existing = jobs.get(key);
  if (existing && existing.state === 'running') return existing;

  const info = readInfo(id);
  const todo = (info?.subs || []).filter((s) => s.text && !fs.existsSync(subPath(id, s.index)));
  if (!todo.length) {
    const done = { state: 'done', progress: 1 };
    jobs.set(key, done);
    return done;
  }
  if (!haveSource.has(id)) return { state: 'error', error: 'Upload the file first.' };

  const job = { state: 'running', progress: 0, error: '' };
  jobs.set(key, job);
  const args = ['-i', srcPath(id)];
  for (const s of todo) {
    args.push('-map', `0:${s.index}`, '-c:s', 'webvtt', '-f', 'webvtt', subPath(id, s.index) + '.part');
  }
  runFfmpeg(job, args, info.duration, () => {
    for (const s of todo) {
      const part = subPath(id, s.index) + '.part';
      if (fs.existsSync(part)) fs.renameSync(part, subPath(id, s.index));
    }
  });
  job.onFail = () => { for (const s of todo) fs.rmSync(subPath(id, s.index) + '.part', { force: true }); };
  return job;
}

function publicJob(j) {
  if (!j) return { state: 'none' };
  return { state: j.state, progress: j.progress, url: j.url, error: j.error };
}

// ---------- history ----------
function history() {
  const items = [];
  for (const f of fs.readdirSync(CACHE)) {
    const m = f.match(/^([0-9a-f]{16})\.json$/);
    if (!m) continue;
    const id = m[1];
    const info = readInfo(id);
    if (!info) continue;
    const tracks = info.audio.filter((a) => fs.existsSync(outPath(id, a.index)));
    if (!tracks.length) continue;
    let bytes = 0;
    for (const g of fs.readdirSync(CACHE)) {
      if (g.startsWith(id + '-') && !isTemp(g)) bytes += fs.statSync(path.join(CACHE, g)).size;
    }
    items.push({
      id,
      name: info.name || 'Untitled',
      createdAt: info.createdAt || 0,
      duration: info.duration,
      bytes,
      audioTracks: tracks.length,
      subtitles: Object.keys(subsReady(id, info)).length,
    });
  }
  return items.sort((a, b) => b.createdAt - a.createdAt);
}

function removeFromHistory(id) {
  for (const [k, j] of jobs) {
    if (k.startsWith(id + '-')) { j.proc?.kill('SIGKILL'); jobs.delete(k); }
  }
  haveSource.delete(id);
  for (const f of fs.readdirSync(CACHE)) {
    if (f.startsWith(id)) fs.rmSync(path.join(CACHE, f), { force: true });
  }
}

// ---------- HTTP helpers ----------
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function isLoopback(req) {
  const a = req.socket.remoteAddress || '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

// Save a request body to `dest`, then call done().
function receive(req, res, dest, done) {
  const tmp = dest + '.part';
  const out = fs.createWriteStream(tmp);
  req.pipe(out);
  req.on('aborted', () => { out.destroy(); fs.rmSync(tmp, { force: true }); });
  out.on('error', (e) => {
    fs.rmSync(tmp, { force: true });
    json(res, 500, { error: 'Could not save the file: ' + e.message });
  });
  out.on('finish', () => { fs.renameSync(tmp, dest); done(); });
}

function serveFile(req, res, file, type) {
  fs.stat(file, (err, st) => {
    if (err) { res.writeHead(404).end(); return; }
    const range = req.headers.range && req.headers.range.match(/bytes=(\d*)-(\d*)/);
    if (range) {
      const start = range[1] === '' ? st.size - +range[2] : +range[1];
      const end = range[1] !== '' && range[2] !== '' ? Math.min(+range[2], st.size - 1) : st.size - 1;
      if (start >= st.size || start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }).end();
        return;
      }
      res.writeHead(206, {
        'Content-Type': type,
        'Content-Length': end - start + 1,
        'Content-Range': `bytes ${start}-${end}/${st.size}`,
        'Accept-Ranges': 'bytes',
      });
      fs.createReadStream(file, { start, end }).pipe(res);
    } else {
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'Accept-Ranges': 'bytes' });
      fs.createReadStream(file).pipe(res);
    }
  });
}

function statusFor(id) {
  const info = readInfo(id);
  const status = { ffmpeg: !!findFfmpeg(), id, haveSource: haveSource.has(id), info, ready: {}, subsReady: {} };
  if (info) {
    for (const a of info.audio) if (fs.existsSync(outPath(id, a.index))) status.ready[a.index] = outUrl(id, a.index);
    status.subsReady = subsReady(id, info);
  }
  return status;
}

// ---------- Router ----------
function handle(req, res, url) {
  if (!isLoopback(req)) {
    json(res, 403, { error: 'Conversion is only available on the host computer.' });
    return;
  }
  const p = url.pathname;

  if (p.startsWith('/media/')) {
    const name = path.basename(p);
    if (/^[0-9a-f]{16}-\d+\.mp4$/.test(name)) serveFile(req, res, path.join(CACHE, name), 'video/mp4');
    else if (/^[0-9a-f]{16}-s\d+\.vtt$/.test(name)) serveFile(req, res, path.join(CACHE, name), 'text/vtt; charset=utf-8');
    else res.writeHead(404).end();
    return;
  }

  if (p === '/api/media/history' && req.method === 'GET') {
    json(res, 200, { items: history() });
    return;
  }

  const key = url.searchParams.get('key');
  const rawId = url.searchParams.get('id');
  const id = rawId && /^[0-9a-f]{16}$/.test(rawId) ? rawId : key ? idOf(key) : null;

  if (p === '/api/media/status') {
    // Entries made by older versions have no name; fill it in from the key.
    const info = id && key && readInfo(id);
    if (info && !info.name) {
      info.name = key.split('|')[0];
      info.createdAt = info.createdAt || Date.now();
      fs.writeFileSync(infoPath(id), JSON.stringify(info));
    }
    json(res, 200, id ? statusFor(id) : { ffmpeg: !!findFfmpeg() });
    return;
  }
  if (!id) { json(res, 400, { error: 'Missing key or id.' }); return; }

  if (p === '/api/media/history' && req.method === 'DELETE') {
    removeFromHistory(id);
    json(res, 200, { ok: true });
    return;
  }

  if (!findFfmpeg()) {
    json(res, 503, { error: 'ffmpeg is not installed on the host computer. Run: brew install ffmpeg' });
    return;
  }

  // Quick look at the track list from the start of the file (works for MKV/WebM
  // and MP4s with the index at the front).
  if (p === '/api/media/probe-head' && req.method === 'PUT') {
    const head = path.join(CACHE, `${id}.head`);
    receive(req, res, head, () => {
      const info = probe(head);
      fs.rmSync(head, { force: true });
      // Entries made by older versions didn't record subtitle tracks.
      const saved = readInfo(id);
      if (saved && !saved.subs) {
        saved.subs = info.subs;
        fs.writeFileSync(infoPath(id), JSON.stringify(saved));
      }
      json(res, 200, { info });
    });
    return;
  }

  if (p === '/api/media/upload' && req.method === 'PUT') {
    receive(req, res, srcPath(id), () => {
      const info = probe(srcPath(id));
      const prev = readInfo(id);
      info.name = String(key || '').split('|')[0] || prev?.name || 'Untitled';
      info.createdAt = prev?.createdAt || Date.now();
      fs.writeFileSync(infoPath(id), JSON.stringify(info));
      haveSource.add(id);
      json(res, 200, statusFor(id));
    });
    return;
  }

  if (p === '/api/media/convert' && req.method === 'POST') {
    const stream = Number(url.searchParams.get('stream'));
    const info = readInfo(id);
    const cached = fs.existsSync(outPath(id, stream));
    if (!cached && !haveSource.has(id)) { json(res, 409, { error: 'Open the original file again to convert this track.' }); return; }
    if (!cached && !info.audio.some((a) => a.index === stream)) { json(res, 400, { error: 'No such audio track.' }); return; }
    json(res, 200, publicJob(convert(id, stream)));
    return;
  }

  if (p === '/api/media/subs' && req.method === 'POST') {
    json(res, 200, publicJob(extractSubs(id)));
    return;
  }

  if (p === '/api/media/job') {
    const s = url.searchParams.get('stream');
    json(res, 200, publicJob(jobs.get(s === 'subs' ? `${id}-subs` : `${id}-${s}`)));
    return;
  }

  json(res, 404, { error: 'Not found' });
}

function shutdown() {
  for (const j of jobs.values()) j.proc?.kill('SIGKILL');
  for (const f of fs.readdirSync(CACHE)) if (isTemp(f)) fs.rmSync(path.join(CACHE, f), { force: true });
}

module.exports = { handle, findFfmpeg, shutdown, parseProbe };
