// Decoding audio the browser can't play (AC3, E-AC3, DTS, TrueHD…) live, in
// the browser, with ffmpeg.wasm. Nothing is converted or saved: the <video>
// element shows the picture from the original file, and this file decodes the
// sound a few seconds at a time, just ahead of the playback position, and
// schedules it on the Web Audio clock in step with the video.
//
//   FileDecoder  one ffmpeg.wasm instance with the chosen file mounted (read in
//                place through WORKERFS, never copied into memory)
//   LiveAudio    keeps decoded audio in sync with the <video> element

const NATIVE_AUDIO = new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac', 'pcm_s16le', 'pcm_s24le', 'pcm_f32le', 'pcm_u8']);

// Text subtitle formats ffmpeg can turn into WebVTT. Picture-based ones (PGS,
// VobSub, DVB) would need the video re-encoded.
const TEXT_SUBS = new Set(['subrip', 'srt', 'ass', 'ssa', 'webvtt', 'mov_text', 'text', 'microdvd', 'subviewer', 'subviewer1', 'sami', 'realtext', 'stl', 'mpl2', 'jacosub', 'vplayer', 'pjs']);

// Reads ffmpeg's "-i" report (same parser as the Node version's media.js).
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
    let title = '';
    for (let j = i + 1; j < lines.length && !/Stream #/.test(lines[j]); j++) {
      const t = lines[j].match(/^\s+title\s*:\s*(.*)$/);
      if (t) { title = t[1].trim(); break; }
    }
    const base = { index: +index, codec, lang: lang && lang !== 'und' ? lang : '', title, default: /\(default\)/.test(desc) };
    if (kind === 'Audio') {
      const parts = desc.split(',').map((s) => s.trim());
      audio.push({ ...base, layout: (parts[2] || '').replace(/\(.*\)/, '') });
    } else {
      subs.push({ ...base, forced: /\(forced\)/.test(desc), text: TEXT_SUBS.has(codec) });
    }
  }
  return { duration, video, audio, subs };
}

// ---------- ffmpeg.wasm ----------
const VENDOR = new URL('vendor/', document.baseURI).href;
let ffmpegModule = null;

async function createFFmpeg() {
  ffmpegModule ||= import(VENDOR + 'ffmpeg/index.js');
  const { FFmpeg } = await ffmpegModule;
  const ff = new FFmpeg();
  await ff.load({
    coreURL: VENDOR + 'ffmpeg-core/ffmpeg-core.js',
    wasmURL: VENDOR + 'ffmpeg-core/ffmpeg-core.wasm',
  });
  return ff;
}

class FileDecoder {
  constructor() {
    this.ff = null;
    this.loading = null;
    this.file = null;
    this.path = null;
    this.queue = Promise.resolve();   // ffmpeg runs one command at a time
    this.log = null;                  // lines collected for the running command
    this.onProgress = null;
  }

  get loaded() { return !!this.ff; }

  load() {
    this.loading ||= createFFmpeg().then((ff) => {
      ff.on('log', ({ message }) => this.log?.push(message));
      ff.on('progress', (p) => this.onProgress?.(p));
      this.ff = ff;
    }).catch((err) => { this.loading = null; throw err; });
    return this.loading;
  }

  // Run fn after everything queued before it, even if that failed.
  serial(fn) {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  async open(file) {
    await this.load();
    if (this.file === file) return;
    return this.serial(async () => {
      if (this.file) await this.ff.unmount('/in').catch(() => {});
      else await this.ff.createDir('/in').catch(() => {});
      await this.ff.mount('WORKERFS', { files: [file] }, '/in');
      this.file = file;
      this.path = '/in/' + file.name;
    });
  }

  async exec(args) {
    this.log = [];
    const code = await this.ff.exec(args);
    const log = this.log;
    this.log = null;
    return { code, log };
  }

  probe() {
    return this.serial(async () => {
      const { log } = await this.exec(['-hide_banner', '-i', this.path]);   // "no output file" error is expected
      return parseProbe(log.join('\n'));
    });
  }

  // Stereo float samples (interleaved L R L R…) of one audio stream from
  // `start` for `dur` seconds, at `rate` Hz.
  decode(stream, start, dur, rate) {
    return this.serial(async () => {
      const out = '/pcm.raw';
      const args = ['-hide_banner', '-loglevel', 'error'];
      if (start > 0) args.push('-ss', start.toFixed(3));
      args.push('-i', this.path, '-t', dur.toFixed(3), '-map', `0:${stream}`, '-vn', '-sn', '-dn',
        '-ac', '2', '-ar', String(rate), '-f', 'f32le', '-y', out);
      const { code, log } = await this.exec(args);
      let bytes = null;
      try { bytes = await this.ff.readFile(out); } catch {}
      await this.ff.deleteFile(out).catch(() => {});
      if (code !== 0 && !bytes?.length) throw new Error(log.pop() || `ffmpeg exited with code ${code}`);
      if (!bytes) return new Float32Array(0);
      return bytes.byteOffset % 4 === 0
        ? new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 2)
        : new Float32Array(bytes.slice().buffer);
    });
  }

  // WebVTT text of each listed subtitle stream, in one pass over the file.
  subtitles(streams, onProgress) {
    return this.serial(async () => {
      const args = ['-hide_banner', '-loglevel', 'error', '-i', this.path];
      for (const s of streams) args.push('-map', `0:${s}`, '-c:s', 'webvtt', '-f', 'webvtt', '-y', `/sub${s}.vtt`);
      this.onProgress = onProgress;
      let result;
      try { result = await this.exec(args); } finally { this.onProgress = null; }
      const vtt = {};
      for (const s of streams) {
        try {
          vtt[s] = await this.ff.readFile(`/sub${s}.vtt`, 'utf8');
          await this.ff.deleteFile(`/sub${s}.vtt`);
        } catch {}
      }
      if (!Object.keys(vtt).length) throw new Error(result.log.pop() || 'Could not read the subtitles.');
      return vtt;
    });
  }

  terminate() {
    this.ff?.terminate();
    this.ff = null;
    this.loading = null;
    this.file = null;
  }
}

// ---------- Live playback in sync with the video ----------
const FIRST_CHUNK = 2;     // s: short first chunk so sound starts quickly
const CHUNK = 8;           // s
const AHEAD = 20;          // s of audio to keep decoded ahead of the video
const FADE = 0.03;         // s: chunks overlap by this much and crossfade
const MAX_DRIFT = 0.15;    // s: resync when audio and picture are further apart

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class LiveAudio {
  constructor(video) {
    this.video = video;
    this.on = false;
    this.gen = 0;              // bumps on every pause/seek; stale decodes are dropped
    this.sources = new Set();
    this.anchor = null;        // { ctx, media }: this media time plays at this context time
    this.resyncTimer = null;
    this.onError = null;

    const v = video;
    const resync = () => this.on && !v.paused && this.resyncSoon();
    const halt = () => this.on && this.halt();
    v.addEventListener('playing', resync);
    v.addEventListener('seeked', resync);
    v.addEventListener('ratechange', resync);
    v.addEventListener('pause', halt);
    v.addEventListener('seeking', halt);
    v.addEventListener('waiting', halt);
    v.addEventListener('ended', halt);
    v.addEventListener('emptied', halt);
    v.addEventListener('timeupdate', () => this.checkDrift());
  }

  // ctx/output: where decoded audio goes. decoder: a FileDecoder with the file open.
  start({ ctx, output, decoder, stream, duration }) {
    this.stop();
    Object.assign(this, { ctx, output, decoder, stream, duration, on: true });
    if (!this.video.paused) this.resyncSoon();
  }

  setStream(stream) {
    this.stream = stream;
    if (this.on && !this.video.paused) this.resyncSoon();
  }

  stop() {
    this.on = false;
    this.halt();
  }

  halt() {
    this.gen++;
    this.anchor = null;
    clearTimeout(this.resyncTimer);
    for (const s of this.sources) { try { s.stop(); } catch {} }
    this.sources.clear();
  }

  // 'seeked' and 'playing' often fire together; resync once.
  resyncSoon() {
    clearTimeout(this.resyncTimer);
    this.resyncTimer = setTimeout(() => this.resync(), 30);
  }

  resync() {
    this.halt();
    if (!this.on || this.video.paused) return;
    this.pump(this.gen, this.video.currentTime);
  }

  latency() {
    return (this.ctx.outputLatency || 0) + (this.ctx.baseLatency || 0);
  }

  async pump(gen, from) {
    const v = this.video;
    let first = true;
    let next = from;
    while (gen === this.gen) {
      if (this.duration && next >= this.duration - 0.05) return;
      if (!first && next - v.currentTime > AHEAD) { await sleep(300); continue; }

      const len = first ? FIRST_CHUNK : CHUNK;
      const start = first ? next : Math.max(0, next - FADE);
      let pcm;
      try {
        pcm = await this.decoder.decode(this.stream, start, len + (next - start), this.ctx.sampleRate);
      } catch (err) {
        if (gen === this.gen) this.onError?.(err);
        return;
      }
      if (gen !== this.gen) return;
      if (!pcm.length) return;                       // end of the file

      if (!this.schedule(pcm, start)) {
        // Too late (decoding took longer than the chunk lasts): start again a bit ahead.
        next = v.currentTime + 1;
        first = true;
        this.anchor = null;
        continue;
      }
      first = false;
      next += len;
    }
  }

  // Returns false if the chunk is already entirely in the past.
  schedule(pcm, start) {
    const { ctx } = this;
    const rate = this.video.playbackRate || 1;
    const frames = pcm.length >> 1;
    const dur = frames / ctx.sampleRate;
    const fade = Math.min(Math.round(FADE * ctx.sampleRate), frames >> 2);

    const buf = ctx.createBuffer(2, frames, ctx.sampleRate);
    const L = buf.getChannelData(0), R = buf.getChannelData(1);
    for (let i = 0, j = 0; i < frames; i++, j += 2) { L[i] = pcm[j]; R[i] = pcm[j + 1]; }
    // Linear fades over the overlap: the two copies of it add up to the original.
    for (let i = 0; i < fade; i++) {
      const g = i / fade, k = frames - 1 - i;
      L[i] *= g; R[i] *= g;
      L[k] *= g; R[k] *= g;
    }

    if (!this.anchor) {
      const lead = 0.05;
      this.anchor = {
        ctx: ctx.currentTime + lead,
        media: this.video.currentTime + (lead + this.latency()) * rate,
        rate,
      };
    }
    let when = this.anchor.ctx + (start - this.anchor.media) / rate;
    let offset = 0;
    const soonest = ctx.currentTime + 0.02;
    if (when < soonest) { offset = (soonest - when) * rate; when = soonest; }
    if (offset >= dur - FADE) return false;

    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = rate;
    src.connect(this.output);
    src.onended = () => this.sources.delete(src);
    src.start(when, offset);
    this.sources.add(src);
    return true;
  }

  checkDrift() {
    const v = this.video;
    if (!this.on || !this.anchor || v.paused || this.ctx.state !== 'running') return;
    const a = this.anchor;
    const heard = a.media + (this.ctx.currentTime - a.ctx - this.latency()) * a.rate;
    if (Math.abs(heard - v.currentTime) > MAX_DRIFT) {
      console.info(`[live audio] resync, drift ${(heard - v.currentTime).toFixed(3)} s`);
      this.resyncSoon();
    }
  }
}
