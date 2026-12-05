// Builds the static (GitHub Pages) version into dist-web/.
//
//   public/   shared look and behaviour (styles, icons, shortcuts, subtitle style)
//   web/      the static pages and scripts (override public/ files of the same name)
//   qr.js     wrapped so it runs in the browser
//   vendor/   PeerJS and ffmpeg.wasm, copied from node_modules
//
// Usage: npm run build:web

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'dist-web');
const nm = (p) => path.join(ROOT, 'node_modules', p);

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

const copy = (from, to) => {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
};

// Shared files from the Node version.
for (const f of ['style.css', 'icons.svg', 'common.js', 'shortcuts.js', 'subtitle-style.js', 'now-playing.js']) {
  copy(path.join(ROOT, 'public', f), path.join(OUT, f));
}

// The static pages.
for (const f of fs.readdirSync(path.join(ROOT, 'web'))) {
  copy(path.join(ROOT, 'web', f), path.join(OUT, f));
}

// QR generator: a CommonJS module on the server, a global (QR) in the browser.
const qr = fs.readFileSync(path.join(ROOT, 'qr.js'), 'utf8');
fs.writeFileSync(path.join(OUT, 'qr.js'),
  `// Generated from ../qr.js by scripts/build-web.js\n(function () {\nconst module = {};\n${qr}\nwindow.QR = module.exports;\n})();\n`);

// Libraries.
copy(nm('peerjs/dist/peerjs.min.js'), path.join(OUT, 'vendor/peerjs.min.js'));
const ffEsm = nm('@ffmpeg/ffmpeg/dist/esm');
for (const f of fs.readdirSync(ffEsm)) if (f.endsWith('.js')) copy(path.join(ffEsm, f), path.join(OUT, 'vendor/ffmpeg', f));
for (const f of ['ffmpeg-core.js', 'ffmpeg-core.wasm']) {
  copy(nm('@ffmpeg/core/dist/esm/' + f), path.join(OUT, 'vendor/ffmpeg-core', f));
}

// GitHub Pages: serve files as they are (no Jekyll processing).
fs.writeFileSync(path.join(OUT, '.nojekyll'), '');

let bytes = 0;
const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); e.isDirectory() ? walk(p) : (bytes += fs.statSync(p).size); } };
walk(OUT);
console.log(`Built dist-web/ (${(bytes / 1e6).toFixed(1)} MB)`);
